// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: device hot-plug watcher and the test capture source. See device_watch.h.
#include "device_watch.h"
#include "platform_ids.h"
#include "log.h"

#include "compat_win32.h"

#ifdef _WIN32
#include <cfgmgr32.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <sys/inotify.h>
#endif

#include <obs.h>
#include <util/platform.h>

#include <algorithm>
#include <map>
#include <set>

namespace devwatch {

namespace {

#ifdef _WIN32
// Interface classes (ks.h / ksmedia.h / mmdeviceapi.h values, written out so no extra header is needed).
const GUID kClasses[] = {
	{0x65E8773D, 0x8F56, 0x11D0, {0xA3, 0xB9, 0x00, 0xA0, 0xC9, 0x22, 0x31, 0x96}}, // KSCATEGORY_CAPTURE
	{0x6994AD05, 0x93EF, 0x11D0, {0xA3, 0xCC, 0x00, 0xA0, 0xC9, 0x22, 0x31, 0x96}}, // KSCATEGORY_VIDEO
	{0xE5323777, 0xF976, 0x4F5B, {0x9B, 0x55, 0xB9, 0x46, 0x99, 0xC4, 0x6E, 0x44}}, // KSCATEGORY_VIDEO_CAMERA
	{0x6994AD04, 0x93EF, 0x11D0, {0xA3, 0xCC, 0x00, 0xA0, 0xC9, 0x22, 0x31, 0x96}}, // KSCATEGORY_AUDIO
	{0x2EEF81BE, 0x33FA, 0x4800, {0x96, 0x70, 0x1C, 0xD4, 0x74, 0x97, 0x2C, 0x3F}}, // DEVINTERFACE_AUDIO_CAPTURE
	{0xE6327CAD, 0xDCEC, 0x4949, {0xAE, 0x8A, 0x99, 0x1E, 0x97, 0x6A, 0x79, 0xD2}}, // DEVINTERFACE_AUDIO_RENDER
};

std::string narrow(const wchar_t *w)
{
	if (!w || !*w)
		return std::string();
	int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, nullptr, 0, nullptr, nullptr);
	if (n <= 1)
		return std::string();
	std::string s((size_t)n - 1, '\0');
	WideCharToMultiByte(CP_UTF8, 0, w, -1, s.data(), n, nullptr, nullptr);
	return s;
}

DWORD CALLBACK cm_callback(HCMNOTIFICATION, PVOID ctx, CM_NOTIFY_ACTION action, PCM_NOTIFY_EVENT_DATA data, DWORD)
{
	// System thread pool: note the event and return. Never list, open or unregister here.
	if (action == CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL)
		static_cast<Watcher *>(ctx)->poke();
	else if (action == CM_NOTIFY_ACTION_DEVICEINTERFACEREMOVAL)
		static_cast<Watcher *>(ctx)->poke(data && data->FilterType == CM_NOTIFY_FILTER_TYPE_DEVICEINTERFACE
							  ? narrow(data->u.DeviceInterface.SymbolicLink)
							  : std::string());
	return ERROR_SUCCESS;
}
#endif

uint64_t now_ms()
{
	return GetTickCount64();
}

} // namespace

Watcher::Watcher(OnChange on_change, uint32_t quiet_ms, uint32_t max_wait_ms)
	: on_change_(std::move(on_change)), quiet_ms_(quiet_ms), max_wait_ms_(max_wait_ms)
{
	th_ = std::thread([this] { run(); });
#ifndef _WIN32
	// Linux (D529): /dev/video* nodes appear and disappear with USB capture cards and cameras. Sound devices are
	// followed by PipeWire itself (the pulse source reconnects on its own).
	inotify_fd_ = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
	if (inotify_fd_ < 0 || pipe2(wake_, O_CLOEXEC) != 0 || inotify_add_watch(inotify_fd_, "/dev", IN_CREATE | IN_DELETE) < 0) {
		error_ = std::string("inotify on /dev: ") + strerror(errno);
	} else {
		ino_th_ = std::thread([this] {
			SetThreadDescription(GetCurrentThread(), L"ujw: dev inotify");
			alignas(inotify_event) char buf[4096];
			pollfd fds[2] = {{inotify_fd_, POLLIN, 0}, {wake_[0], POLLIN, 0}};
			// Blocks in poll until /dev changes or stop() writes to the wake pipe.
			while ((poll(fds, 2, -1) >= 0 || errno == EINTR) && !fds[1].revents) {
				const ssize_t n = fds[0].revents ? read(inotify_fd_, buf, sizeof buf) : 0;
				for (ssize_t off = 0; n > 0 && off < n;) {
					auto *ev = reinterpret_cast<inotify_event *>(buf + off);
					if (ev->len && strncmp(ev->name, "video", 5) == 0) {
						if (ev->mask & IN_DELETE)
							poke(std::string("/dev/") + ev->name);
						else
							poke();
					}
					off += (ssize_t)sizeof(inotify_event) + ev->len;
				}
			}
		});
	}
	hlog::info("device watcher: /dev video nodes %s%s%s", ino_th_.joinable() ? "watched" : "not watched",
		   error_.empty() ? "" : "; ", error_.c_str());
#else
	for (const GUID &g : kClasses) {
		CM_NOTIFY_FILTER f = {};
		f.cbSize = sizeof f;
		f.FilterType = CM_NOTIFY_FILTER_TYPE_DEVICEINTERFACE;
		f.u.DeviceInterface.ClassGuid = g;
		HCMNOTIFICATION h = nullptr;
		CONFIGRET cr = CM_Register_Notification(&f, this, cm_callback, &h);
		if (cr == CR_SUCCESS && h) {
			regs_.push_back(h);
		} else if (error_.empty()) {
			char b[64];
			snprintf(b, sizeof b, "CM_Register_Notification: CONFIGRET %lu", (unsigned long)cr);
			error_ = b;
		}
	}
	hlog::info("device watcher: %zu of %zu interface classes watched%s%s", regs_.size(), std::size(kClasses),
		   error_.empty() ? "" : "; ", error_.c_str());
#endif
}

Watcher::~Watcher()
{
	stop();
}

void Watcher::stop()
{
	// Unregister first (waits for running callbacks; they only poke), then end the thread.
#ifdef _WIN32
	for (void *h : regs_)
		CM_Unregister_Notification((HCMNOTIFICATION)h);
#else
	if (wake_[1] >= 0) {
		const char c = 1;
		(void)!write(wake_[1], &c, 1);
	}
	if (ino_th_.joinable())
		ino_th_.join();
	for (int *fd : {&inotify_fd_, &wake_[0], &wake_[1]})
		if (*fd >= 0) {
			close(*fd);
			*fd = -1;
		}
#endif
	regs_.clear();
	{
		std::lock_guard<std::mutex> lk(m_);
		quit_ = true;
	}
	cv_.notify_all();
	if (th_.joinable())
		th_.join();
}

void Watcher::poke(const std::string &removed)
{
	notifications_++;
	{
		std::lock_guard<std::mutex> lk(m_);
		uint64_t t = now_ms();
		if (!pending_)
			first_ms_ = t;
		pending_ = true;
		last_ms_ = t;
		if (!removed.empty() && removed_.size() < 256 &&
		    std::find(removed_.begin(), removed_.end(), removed) == removed_.end())
			removed_.push_back(removed);
	}
	cv_.notify_all();
}

void Watcher::check_after(uint32_t ms)
{
	{
		std::lock_guard<std::mutex> lk(m_);
		uint64_t due = now_ms() + ms;
		if (check_ms_ == 0 || due < check_ms_)
			check_ms_ = due;
	}
	cv_.notify_all();
}

void Watcher::run()
{
	SetThreadDescription(GetCurrentThread(), L"ujw: device watcher");
	std::unique_lock<std::mutex> lk(m_);
	for (;;) {
		for (;;) { // a device event, or a check that is due
			if (quit_ || pending_ || (check_ms_ && now_ms() >= check_ms_))
				break;
			if (check_ms_)
				cv_.wait_for(lk, std::chrono::milliseconds(check_ms_ - now_ms()));
			else
				cv_.wait(lk);
		}
		if (quit_)
			return;
		// Debounce: quiet_ms after the last notification, at most max_wait_ms after the first.
		while (pending_) {
			uint64_t t = now_ms();
			uint64_t due = std::min(last_ms_ + quiet_ms_, first_ms_ + max_wait_ms_);
			if (t >= due)
				break;
			cv_.wait_for(lk, std::chrono::milliseconds(due - t), [this] { return quit_; });
			if (quit_)
				return;
		}
		const bool event = pending_;
		pending_ = false;
		check_ms_ = 0; // every pass also does the checks (the studio asks again for the next one)
		std::vector<std::string> removed;
		removed.swap(removed_);
		lk.unlock();
		try {
			on_change_(removed, event);
		} catch (const std::exception &e) {
			hlog::warn("device watcher: pass failed: %s", e.what());
		} catch (...) {
			hlog::warn("device watcher: pass failed");
		}
		passes_++;
		lk.lock();
	}
}

json::Value Watcher::status() const
{
	json::Value r = json::Value::object();
	std::lock_guard<std::mutex> lk(m_);
	r.set("watching", !regs_.empty());
	r.set("filters", (uint64_t)regs_.size());
	r.set("notifications", notifications_.load());
	r.set("passes", passes_.load());
	r.set("error", error_.empty() ? json::Value() : json::Value(error_));
	return r;
}

// ---- test capture source (--test-hooks only) ----

namespace {

std::mutex g_present_m;
std::set<std::string> g_present;          // obs_ids of the connected fake video devices
std::map<std::string, uint64_t> g_gen;    // removals per obs_id: a source activated before the last one is dead
std::map<std::string, int> g_fail;        // activations of that id still to fail
std::map<std::string, uint64_t> g_frames; // frames sent per obs_id
std::atomic<uint32_t> g_colour{0x00B000};  // 0xRRGGBB of the fake frames (set_test_colour)

struct FakeCapture {
	obs_source_t *src = nullptr;
	std::mutex m;
	std::string id;
	uint64_t gen = 0;  // g_gen[id] when activated
	bool dead = false; // this activation failed
	std::atomic<bool> quit{false};
	std::thread th;
};

// An activation (create or settings update), as win-dshow re-activates on obs_source_update.
void activate(FakeCapture *f, const std::string &id)
{
	std::lock_guard<std::mutex> g(g_present_m);
	f->id = id;
	f->gen = g_gen[id];
	f->dead = false;
	if (auto it = g_fail.find(id); it != g_fail.end() && it->second > 0) {
		it->second--;
		f->dead = true;
	}
}

bool alive(FakeCapture *f, std::string &id)
{
	std::lock_guard<std::mutex> lk(f->m);
	std::lock_guard<std::mutex> g(g_present_m);
	id = f->id;
	return !id.empty() && !f->dead && g_present.count(id) > 0 && g_gen[id] == f->gen;
}

constexpr uint32_t kW = 64, kH = 36;

void *cap_create(obs_data_t *s, obs_source_t *src)
{
	auto *f = new FakeCapture();
	f->src = src;
	{
		std::lock_guard<std::mutex> lk(f->m);
		activate(f, obs_data_get_string(s, platids::kCameraDeviceKey));
	}
	f->th = std::thread([f]() {
		SetThreadDescription(GetCurrentThread(), L"ujw: test capture");
		std::vector<uint8_t> px(kW * kH * 4, 0);
		uint32_t have = 0xFFFFFFFF;
		while (!f->quit) {
			if (const uint32_t c = g_colour.load(); c != have) { // opaque, BGRA (default green)
				have = c;
				for (size_t i = 0; i < px.size(); i += 4) {
					px[i] = (uint8_t)(c & 0xFF);
					px[i + 1] = (uint8_t)((c >> 8) & 0xFF);
					px[i + 2] = (uint8_t)((c >> 16) & 0xFF);
					px[i + 3] = 0xFF;
				}
			}
			std::string id;
			if (alive(f, id)) {
				obs_source_frame fr = {};
				fr.data[0] = px.data();
				fr.linesize[0] = kW * 4;
				fr.width = kW;
				fr.height = kH;
				fr.format = VIDEO_FORMAT_BGRA;
				fr.timestamp = os_gettime_ns();
				fr.full_range = true;
				obs_source_output_video(f->src, &fr);
				std::lock_guard<std::mutex> g(g_present_m);
				g_frames[id]++;
			}
			Sleep(50);
		}
	});
	return f;
}

void cap_destroy(void *p)
{
	auto *f = static_cast<FakeCapture *>(p);
	f->quit = true;
	if (f->th.joinable())
		f->th.join();
	delete f;
}

void cap_update(void *p, obs_data_t *s)
{
	auto *f = static_cast<FakeCapture *>(p);
	std::lock_guard<std::mutex> lk(f->m);
	activate(f, obs_data_get_string(s, platids::kCameraDeviceKey));
}

const char *cap_name(void *)
{
	return "Ujwalam test capture";
}

} // namespace

void set_test_present(const std::vector<std::string> &obs_ids)
{
	std::lock_guard<std::mutex> lk(g_present_m);
	g_present = std::set<std::string>(obs_ids.begin(), obs_ids.end());
}

void test_remove(const std::vector<std::string> &obs_ids)
{
	std::lock_guard<std::mutex> lk(g_present_m);
	for (auto &id : obs_ids)
		g_gen[id]++;
}

void test_fail_activations(const std::string &obs_id, int n)
{
	std::lock_guard<std::mutex> lk(g_present_m);
	g_fail[obs_id] = n;
}

void set_test_colour(uint32_t rgb)
{
	g_colour = rgb & 0xFFFFFF;
}

json::Value test_frames()
{
	std::lock_guard<std::mutex> lk(g_present_m);
	json::Value r = json::Value::object();
	for (auto &[id, n] : g_frames)
		r.set(id, n);
	return r;
}

void register_test_capture_type()
{
	static bool done = false;
	if (done)
		return;
	done = true;
	obs_source_info i = {};
	i.id = "ujw_test_capture";
	i.type = OBS_SOURCE_TYPE_INPUT;
	i.output_flags = OBS_SOURCE_ASYNC_VIDEO | OBS_SOURCE_AUDIO | OBS_SOURCE_DO_NOT_DUPLICATE; // as dshow_input
	i.get_name = cap_name;
	i.create = cap_create;
	i.destroy = cap_destroy;
	i.update = cap_update;
	obs_register_source(&i);
}

} // namespace devwatch
