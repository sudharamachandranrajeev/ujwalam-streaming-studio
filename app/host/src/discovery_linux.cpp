// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: discovery file and owner-only secret files on Linux (D529). Same contract as discovery.cpp (see
// discovery.h): the temp file is created with mode 0600 (owner read/write only) and O_EXCL BEFORE any secret is
// written, its owner and mode are read back from the open descriptor and checked, the content is written and
// fsync'd, then it is renamed over the target. Fail closed: if the mode or owner is not right, nothing is written.
// Directories made here are 0700.
#include "discovery.h"
#include "json.h"

#include <cerrno>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <sstream>

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace fs = std::filesystem;

namespace discovery {

namespace {

// Owner-only: a regular file owned by this user with no group or other permission bits.
bool owner_only(const struct stat &st, std::string &err)
{
	if (!S_ISREG(st.st_mode)) {
		err = "not a regular file";
		return false;
	}
	if (st.st_uid != geteuid()) {
		err = "owned by another user";
		return false;
	}
	if (st.st_mode & (S_IRWXG | S_IRWXO)) {
		err = "group or other users have access";
		return false;
	}
	return true;
}

} // namespace

bool verify_owner_only(const std::string &path, std::string &err)
{
	struct stat st;
	if (lstat(path.c_str(), &st) != 0) {
		err = std::string("cannot read the file: ") + strerror(errno);
		return false;
	}
	return owner_only(st, err);
}

bool write_secret_file(const std::string &path, const std::string &text, std::string &err)
{
	const std::string tmp = path + ".tmp-" + std::to_string((long)getpid());
	unlink(tmp.c_str()); // a stale temp file of an earlier run with this pid
	const int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
	if (fd < 0) {
		err = std::string("cannot create the file: ") + strerror(errno);
		return false;
	}
	struct stat st;
	if (fstat(fd, &st) != 0 || !owner_only(st, err)) {
		if (err.empty())
			err = "cannot read back the file's mode";
		close(fd);
		unlink(tmp.c_str());
		return false;
	}
	size_t off = 0;
	bool ok = true;
	while (off < text.size()) {
		const ssize_t n = write(fd, text.data() + off, text.size() - off);
		if (n < 0 && errno == EINTR)
			continue;
		if (n <= 0) {
			ok = false;
			break;
		}
		off += (size_t)n;
	}
	ok = ok && fsync(fd) == 0;
	ok = close(fd) == 0 && ok;
	if (!ok) {
		err = "write failed";
		unlink(tmp.c_str());
		return false;
	}
	if (rename(tmp.c_str(), path.c_str()) != 0) {
		err = std::string("rename failed: ") + strerror(errno);
		unlink(tmp.c_str());
		return false;
	}
	return true;
}

void remove_if_ours(const std::string &path, unsigned long pid)
{
	std::ifstream f(fs::u8path(path), std::ios::binary);
	if (!f)
		return;
	std::stringstream ss;
	ss << f.rdbuf();
	f.close();
	json::ParseResult r = json::parse(ss.str());
	const json::Value *p = r.ok ? r.value.find("pid") : nullptr;
	if (p && p->is_int() && (unsigned long)p->as_int() == pid)
		unlink(path.c_str());
}

bool ensure_dir(const std::string &dir, std::string &err)
{
	fs::path p = fs::u8path(dir);
	std::error_code ec;
	if (fs::is_directory(p, ec))
		return true;
	if (p.has_parent_path() && !fs::is_directory(p.parent_path(), ec))
		fs::create_directories(p.parent_path(), ec);
	if (mkdir(p.c_str(), 0700) != 0 && errno != EEXIST) {
		err = std::string("cannot create directory: ") + strerror(errno);
		return false;
	}
	return true;
}

} // namespace discovery
