// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: stream keys from the Linux keyring (D529). Same contract as stream_keys.cpp (see stream_keys.h), with
// the freedesktop Secret Service (GNOME Keyring or KWallet; libsecret) in place of the Windows Credential Manager.
//
// An item is found by two attributes: app = "ujwalam" and target = the credential name (^Ujwalam/stream/...$). It is
// stored by `node services/event-core/cli.mjs credential set --target <name>` (secret-tool on Linux), so the name
// match is switched off (SECRET_SCHEMA_DONT_MATCH_NAME): items written by secret-tool carry its generic schema name.
// libsecret returns the value in non-pageable memory; it is copied straight into the caller's fixed buffer and freed
// with secret_password_free, which zeroes it. Nothing here logs a value or puts one in a std::string.
#include "stream_keys.h"

#include <libsecret/secret.h>

#include <cstring>
#include <regex>

namespace streamkeys {

namespace {

const SecretSchema *schema()
{
	static const SecretSchema s = {"org.ujwalam.Credential",
				       SECRET_SCHEMA_DONT_MATCH_NAME,
				       {{"app", SECRET_SCHEMA_ATTRIBUTE_STRING},
					{"target", SECRET_SCHEMA_ATTRIBUTE_STRING},
					{nullptr, SECRET_SCHEMA_ATTRIBUTE_STRING}},
				       0, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr};
	return &s;
}

bool blank(char c)
{
	return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

} // namespace

bool valid_ref(const std::string &ref)
{
	static const std::regex re("^Ujwalam/stream/[a-z0-9-]{1,32}$");
	return ref.size() <= 64 && std::regex_match(ref, re);
}

const char *read_name(Read r)
{
	switch (r) {
	case Read::Ok:
		return "ok";
	case Read::NotFound:
		return "not-found";
	case Read::BadRef:
		return "bad-target-name";
	case Read::BadValue:
		return "bad-value (empty, or not printable ASCII)";
	case Read::TooLong:
		return "too-long";
	case Read::Error:
		return "credential-read-error (is a keyring such as GNOME Keyring or KWallet running and unlocked?)";
	}
	return "?";
}

void wipe(void *p, size_t n)
{
	if (p && n)
		explicit_bzero(p, n);
}

Read read(const std::string &ref, char *out, size_t cap, size_t &len)
{
	len = 0;
	if (!out || cap < 2)
		return Read::Error;
	wipe(out, cap);
	if (!valid_ref(ref))
		return Read::BadRef;
	GError *err = nullptr;
	gchar *v = secret_password_lookup_nonpageable_sync(schema(), nullptr, &err, "app", "ujwalam", "target",
							   ref.c_str(), nullptr);
	if (err) {
		g_error_free(err);
		if (v)
			secret_password_free(v);
		return Read::Error;
	}
	if (!v)
		return Read::NotFound;
	Read r = Read::Ok;
	const size_t n = strlen(v);
	size_t b = 0, e = n;
	while (b < e && blank(v[b]))
		b++;
	while (e > b && blank(v[e - 1]))
		e--;
	if (e == b)
		r = Read::BadValue;
	else if (e - b >= cap)
		r = Read::TooLong;
	for (size_t i = b; r == Read::Ok && i < e; i++) {
		const unsigned char c = (unsigned char)v[i];
		if (c < 0x21 || c > 0x7e) {
			r = Read::BadValue;
			break;
		}
		out[len++] = (char)c;
	}
	secret_password_free(v); // zeroes the value before freeing it
	if (r != Read::Ok) {
		wipe(out, cap);
		len = 0;
	}
	return r;
}

Read check(const std::string &ref)
{
	char buf[kCap];
	size_t len = 0;
	Read r = read(ref, buf, sizeof(buf), len);
	wipe(buf, sizeof(buf));
	return r;
}

} // namespace streamkeys
