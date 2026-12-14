// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: libobs startup and shutdown. Startup sequence and host facts from P1a
// (docs/evidence/2026-10-27-p1a-build.md): PATH (not SetDllDirectory) for the runtime bin dir, helper exes next to
// the host exe, module config under the host data dir.
#include "obs_runtime.h"
#include "platform_ids.h"
#include "startup_clock.h"
#include "audio_tools.h"
#include "scene_music.h"
#include "effects.h"
#include "voice_filter.h"
#include "shader_transition.h"
#include "log.h"

#include "compat_win32.h"

#ifndef _WIN32
#include <obs-nix-platform.h>
#include <X11/Xlib.h>
#endif

#include <filesystem>
#include <thread>

namespace fs = std::filesystem;

namespace obsrt {

static std::vector<std::string> g_disabled;
static std::vector<std::string> g_failed; // MV1: module load failures of this run (host.info, transitions.types why)
static uint32_t g_adapter = 0;
#ifndef _WIN32
// Linux (D529): no RTWQ. The host draws through X11 + EGL (XWayland on Hyprland), so its preview windows can sit
// inside the studio's X11 window (preview_linux.cpp); the display stays open for the process lifetime.
static void rtwq_startup() {}
static void rtwq_shutdown() {}
bool rtwq_held()
{
	return false;
}
static Display *g_xdisplay = nullptr;
void *x_display()
{
	return g_xdisplay;
}
#else
static HMODULE g_rtwq = nullptr; // RTWorkQ.dll while the RtwqStartup reference is held

// RtwqStartup/RtwqShutdown are reference counted per process. Taken before any module loads (win-wasapi checks
// GetModuleHandle(L"RTWorkQ.dll") when a source is created) and given back after obs_shutdown.
static void rtwq_startup()
{
	HMODULE m = LoadLibraryW(L"RTWorkQ.dll");
	if (!m) {
		hlog::warn("RTWorkQ.dll not loadable (error %lu): WASAPI capture uses its own threads", GetLastError());
		return;
	}
	using Fn = HRESULT(STDAPICALLTYPE *)();
	auto fn = reinterpret_cast<Fn>(GetProcAddress(m, "RtwqStartup"));
	HRESULT hr = fn ? fn() : E_NOTIMPL;
	if (FAILED(hr)) {
		hlog::warn("RtwqStartup failed (0x%08lX): the work queue platform is not held by the host", (unsigned long)hr);
		FreeLibrary(m);
		return;
	}
	g_rtwq = m;
	hlog::info("RTWQ platform held for the process lifetime (RtwqStartup)");
}

static void rtwq_shutdown()
{
	if (!g_rtwq)
		return;
	using Fn = HRESULT(STDAPICALLTYPE *)();
	if (auto fn = reinterpret_cast<Fn>(GetProcAddress(g_rtwq, "RtwqShutdown")))
		fn();
	FreeLibrary(g_rtwq);
	g_rtwq = nullptr;
}

bool rtwq_held()
{
	return g_rtwq != nullptr;
}
#endif

static std::string slash(const fs::path &p)
{
	std::string s = p.generic_string();
	if (!s.empty() && s.back() != '/')
		s += '/';
	return s;
}

// Modules not loaded by default, and why:
//   frontend-tools, decklink-output-ui, aja-output-ui: need the Qt OBS frontend.
//   obs-websocket: P15 (own API is used instead).
//   rtmp-services, win-capture: contact obsproject.com at startup (P1a); the host registers its own loopback service.
//     win-capture is loaded with --allow-screen-capture only (screen and window layers, D390 proposed); it then also
//     copies graphics-hook files under %ProgramData%\obs-studio-hook and runs get-graphics-offsets (no window).
//   obs-webrtc: WHIP output, not used in v1.
//   decklink, decklink-captions, aja: capture hardware. win-dshow, win-wasapi: devices (only with --allow-devices).
//   vlc-video: needs a VLC install. nv-filters: NVIDIA effects SDK, not used. obs-vst: not used.
//   obs-browser: CEF, only with --allow-browser.
static std::vector<std::string> disabled_for(const Options &o)
{
	std::vector<std::string> d = {"frontend-tools", "decklink-output-ui", "aja-output-ui", "obs-websocket",
				      "rtmp-services",  "obs-webrtc",         "decklink",      "decklink-captions",
				      "aja",            "vlc-video",          "nv-filters",    "obs-vst"};
#ifdef _WIN32
	if (!o.allow_screen)
		d.push_back("win-capture");
	if (!o.allow_devices) {
		d.push_back("win-dshow");
		d.push_back("win-wasapi");
	}
#else
	// Linux (D529): the same rules with the Linux module names. linux-capture (X11 screen grabs) is never used: on
	// Wayland only the PipeWire portal can see the screen.
	d.push_back("linux-capture");
	if (!o.allow_screen)
		d.push_back("linux-pipewire");
	if (!o.allow_devices) {
		d.push_back("linux-v4l2");
		d.push_back("linux-pulseaudio");
		d.push_back("linux-alsa");
		d.push_back("linux-jack");
	}
#endif
	if (!o.allow_browser)
		d.push_back("obs-browser");
	return d;
}

bool start(const Options &o, std::string &err)
{
	fs::path runtime = fs::absolute(fs::u8path(o.runtime));
#ifndef _WIN32
	// Linux (D529): the runtime is the prefix of the system libobs (the Arch obs-studio package: /usr). libobs is
	// linked normally; its data is <prefix>/share/obs, its modules <prefix>/lib/obs-modules/core (OBS 33) or lib/obs-plugins.
	if (!fs::exists(runtime / "share" / "obs" / "libobs")) {
		err = "libobs data not found under <runtime>/share/obs/libobs (is the obs-studio package installed?)";
		return false;
	}
	hlog::install_obs_handler();
	fs::create_directories(fs::u8path(o.config_dir));
	hlog::info("ujwalam-host | libobs %s | runtime=%s module-config=%s", obs_get_version_string(),
		   runtime.generic_string().c_str(), fs::u8path(o.config_dir).generic_string().c_str());
	XInitThreads();
	g_xdisplay = XOpenDisplay(nullptr);
	if (!g_xdisplay) {
		err = "no X11 display (DISPLAY is not set or XWayland is off): the studio needs XWayland on Wayland desktops";
		return false;
	}
	obs_set_nix_platform(OBS_NIX_PLATFORM_X11_EGL);
	obs_set_nix_platform_display(g_xdisplay);
	if (!obs_startup("en-US", fs::u8path(o.config_dir).generic_string().c_str(), nullptr)) {
		err = "obs_startup failed";
		return false;
	}
	startupclock::mark("obs-startup");
	obs_add_data_path(slash(runtime / "share" / "obs" / "libobs").c_str());
	// OBS 33 (Arch 33.0.3) keeps modules in lib/obs-modules/core and their data in share/obs/obs-modules/core/<module>;
	// older builds used lib/obs-plugins and share/obs/obs-plugins/<module>. Whichever exists is added.
	if (fs::exists(runtime / "lib" / "obs-modules" / "core"))
		obs_add_module_path(slash(runtime / "lib" / "obs-modules" / "core").c_str(),
				    (slash(runtime / "share" / "obs" / "obs-modules" / "core") + "%module%").c_str());
	if (fs::exists(runtime / "lib" / "obs-plugins"))
		obs_add_module_path(slash(runtime / "lib" / "obs-plugins").c_str(),
				    (slash(runtime / "share" / "obs" / "obs-plugins") + "%module%").c_str());
	for (auto &root : o.plugin_roots) {
		std::string r = fs::absolute(fs::u8path(root)).generic_string();
		obs_add_module_path((r + "/%module%/bin/64bit").c_str(), (r + "/%module%/data").c_str());
	}
#else
	fs::path bin = runtime / "bin" / "64bit";
	if (!fs::exists(bin / "obs.dll")) {
		err = "obs.dll not found under <runtime>/bin/64bit";
		return false;
	}
	// libobs, its graphics module and plugin dependencies live in <runtime>/bin/64bit. os_dlopen resets
	// SetDllDirectory after each module, so the process PATH is used instead.
	std::wstring path = bin.wstring() + L";";
	std::vector<wchar_t> old(32767);
	DWORD n = GetEnvironmentVariableW(L"PATH", old.data(), (DWORD)old.size());
	if (n && n < old.size())
		path += old.data();
	SetEnvironmentVariableW(L"PATH", path.c_str());

	hlog::install_obs_handler(); // first libobs call: triggers the delay-load of obs.dll
	fs::create_directories(fs::u8path(o.config_dir));
	hlog::info("ujwalam-host | libobs %s | runtime=%s module-config=%s", obs_get_version_string(),
		   runtime.generic_string().c_str(), fs::u8path(o.config_dir).generic_string().c_str());

	rtwq_startup();
	if (!obs_startup("en-US", fs::u8path(o.config_dir).generic_string().c_str(), nullptr)) {
		err = "obs_startup failed";
		return false;
	}
	startupclock::mark("obs-startup");
	obs_add_data_path(slash(runtime / "data" / "libobs").c_str());
	obs_add_module_path(slash(runtime / "obs-plugins" / "64bit").c_str(),
			    (slash(runtime / "data" / "obs-plugins") + "%module%").c_str());
	for (auto &root : o.plugin_roots) {
		std::string r = fs::absolute(fs::u8path(root)).generic_string();
		obs_add_module_path((r + "/%module%/bin/64bit").c_str(), (r + "/%module%/data").c_str());
	}
#endif
	g_disabled = disabled_for(o);
	for (auto &m : g_disabled) {
		obs_add_disabled_module(m.c_str());
		hlog::info("module disabled for this run: %s", m.c_str());
	}

	struct obs_video_info ovi = {};
	ovi.graphics_module = platids::kGraphicsModule;
	ovi.fps_num = o.fps;
	ovi.fps_den = 1;
	ovi.base_width = ovi.output_width = o.width;
	ovi.base_height = ovi.output_height = o.height;
	ovi.output_format = VIDEO_FORMAT_NV12;
	ovi.adapter = o.adapter;
	ovi.gpu_conversion = true;
	ovi.colorspace = VIDEO_CS_709;
	ovi.range = VIDEO_RANGE_PARTIAL;
	ovi.scale_type = OBS_SCALE_BICUBIC;
	g_adapter = o.adapter;
	int rc = obs_reset_video(&ovi);
	if (rc != OBS_VIDEO_SUCCESS) {
		err = "obs_reset_video failed rc=" + std::to_string(rc);
		return false;
	}
	startupclock::mark("video");
	struct obs_audio_info2 oai = {};
	oai.samples_per_sec = 48000;
	oai.speakers = SPEAKERS_STEREO;
	oai.max_buffering_ms = o.low_latency_audio ? 20 : 1000; // the values OBS uses for its low-latency mode
	oai.fixed_buffering = o.low_latency_audio;
	if (!obs_reset_audio2(&oai)) {
		err = "obs_reset_audio2 failed";
		return false;
	}
	hlog::info("audio buffering: %s", o.low_latency_audio ? "low latency (fixed 20 ms)" : "default (grows up to 1 s)");
	startupclock::mark("audio");
	g_failed.clear();
#if !defined(_WIN32) && LIBOBS_API_MAJOR_VER >= 33
	// OBS 33 (the Arch obs-studio package, D529): obs_load_all_modules2 skips the bundled modules as "legacy core
	// modules", and obs_load_core_modules looks for them only next to the running program (../lib/obs-modules) and
	// ignores the disabled list. So the host opens the modules found on its module paths itself, with the same rules
	// OBS 32's obs_load_all_modules2 used: disabled ones are skipped, open errors count as load failures, a module
	// whose init fails is logged by libobs. obs_load_all_modules2 below then loads only the --plugin-root plugins.
	obs_find_modules2(
		[](void *, const struct obs_module_info2 *info) {
			if (!info || !info->name || !info->bin_path)
				return;
			for (auto &d : g_disabled)
				if (d == info->name)
					return;
			if (obs_get_module(info->name))
				return;
			obs_module_t *m = nullptr;
			const int rc = obs_open_module(&m, info->bin_path, info->data_path);
			if (rc == MODULE_MISSING_EXPORTS)
				return; // a library next to the modules, not an OBS module
			if (rc != MODULE_SUCCESS) {
				hlog::warn("MODULE LOAD FAILURE: %s (open error %d)", info->name, rc);
				g_failed.push_back(info->name);
				return;
			}
			obs_init_module(m);
		},
		nullptr);
#endif
	struct obs_module_failure_info mfi = {};
	obs_load_all_modules2(&mfi);
	for (size_t i = 0; i < mfi.count; i++) {
		hlog::warn("MODULE LOAD FAILURE: %s", mfi.failed_modules[i]);
		g_failed.push_back(mfi.failed_modules[i]);
	}
	obs_module_failure_info_free(&mfi);
	obs_post_load_modules();
	obs_log_loaded_modules();
	startupclock::mark("modules");
	fx::register_types(); // host-owned effect sources (effects.h)
	voicefx::register_type(); // character voice filter (voice_filter.h, D458)
	shadertr::register_type(); // shader scene transitions (shader_transition.h)
	hlog::info("main video %ux%u@%u NV12 709 partial; audio 48000 Hz stereo; adapter %s", o.width, o.height, o.fps,
		   adapter_name().c_str());
	return true;
}

void shutdown(uint32_t guard_ms)
{
	// Guard: libobs destroys sources on one destruction thread and obs_shutdown waits for it. A source whose destroy
	// never returns (seen 2026-11-08: a WASAPI source left on a dead RTWQ queue waits forever in its Stop) would keep
	// the process alive with nothing to do. It starts before every cleanup step that can wait.
	HANDLE done = guard_ms ? CreateEventW(nullptr, TRUE, FALSE, nullptr) : nullptr;
	std::thread guard;
	if (done)
		guard = std::thread([done, guard_ms]() {
			if (WaitForSingleObject(done, guard_ms) == WAIT_OBJECT_0)
				return;
			hlog::error("obs_shutdown did not return in %u ms (a source's destroy is stuck); ending the process "
				    "with exit code %d",
				    guard_ms, kShutdownGuardExit);
			hlog::close_file();
			TerminateProcess(GetCurrentProcess(), kShutdownGuardExit);
		});
	scene_music::shutdown();           // MU2: no fade touches the music strip while sources are destroyed
	audio_tools::shutdown_playlists(); // no playlist step may open a file while sources are destroyed
	audio_tools::shutdown_ducks();     // no duck waits to be switched on while filters are destroyed
	obs_set_output_source(0, nullptr);
	hlog::info("obs_shutdown begin");
	obs_shutdown();
	if (done) {
		SetEvent(done);
		guard.join();
		CloseHandle(done);
	}
	hlog::info("obs_shutdown returned; leaks=%ld", bnum_allocs());
	rtwq_shutdown();
}

bool reset_main_video(uint32_t w, uint32_t h, uint32_t fps, std::string &err)
{
	struct obs_video_info ovi = {};
	obs_get_video_info(&ovi);
	if (ovi.base_width == w && ovi.base_height == h && ovi.fps_num == fps && ovi.fps_den == 1)
		return true;
	ovi.base_width = ovi.output_width = w;
	ovi.base_height = ovi.output_height = h;
	ovi.fps_num = fps;
	ovi.fps_den = 1;
	int rc = obs_reset_video(&ovi);
	if (rc != OBS_VIDEO_SUCCESS) {
		err = rc == OBS_VIDEO_CURRENTLY_ACTIVE ? "outputs active" : "obs_reset_video rc=" + std::to_string(rc);
		return false;
	}
	return true;
}

void main_video_info(uint32_t &w, uint32_t &h, uint32_t &fps_num, uint32_t &fps_den)
{
	struct obs_video_info ovi = {};
	obs_get_video_info(&ovi);
	w = ovi.base_width;
	h = ovi.base_height;
	fps_num = ovi.fps_num;
	fps_den = ovi.fps_den;
}

std::string adapter_name()
{
	struct Find {
		uint32_t want;
		std::string name;
	} f = {g_adapter, ""};
	obs_enter_graphics();
	gs_enum_adapters(
		[](void *p, const char *name, uint32_t id) {
			auto *f = static_cast<Find *>(p);
			if (id == f->want)
				f->name = name;
			return true;
		},
		&f);
	obs_leave_graphics();
	return f.name;
}

const std::vector<std::string> &disabled_modules()
{
	return g_disabled;
}

const std::vector<std::string> &failed_modules()
{
	return g_failed;
}

std::vector<std::string> loaded_modules()
{
	std::vector<std::string> v;
	obs_enum_modules(
		[](void *p, obs_module_t *m) { static_cast<std::vector<std::string> *>(p)->push_back(obs_get_module_file_name(m)); },
		&v);
	return v;
}

std::vector<std::string> encoder_types()
{
	std::vector<std::string> v;
	const char *id;
	for (size_t i = 0; obs_enum_encoder_types(i, &id); i++)
		v.push_back(id);
	return v;
}

bool has_encoder(const char *id)
{
	const char *t;
	for (size_t i = 0; obs_enum_encoder_types(i, &t); i++)
		if (strcmp(t, id) == 0)
			return true;
	return false;
}

uint32_t sample_rate()
{
	struct obs_audio_info oai = {};
	obs_get_audio_info(&oai);
	return oai.samples_per_sec;
}

} // namespace obsrt
