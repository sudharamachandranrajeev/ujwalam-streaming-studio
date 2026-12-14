// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: output graph (O1). See outputs.h.
//
// configure params (built by app/host/lib/outputs-plan.mjs from an O0 output config that passed
// services/outputs/validate.mjs against data/platforms/*.json):
//   { "rungs": [ { "id", "canvas": "H"|"V", "codec": "h264"|"hevc"|"av1", "encoder": "nvenc"|"x264",
//                  "rc": "cbr"|"vbr"|"cqp", "w", "h", "fps", "bitrate" (kbps), "gopSec",
//                  "options": { "preset", "tune", "profile", "bf", "multipass", "lookahead", "psychoVisual" } } ],
//                  psychoVisual (D486, NVENC only): obs-nvenc "adaptive_quantization" (OBS: Psycho Visual Tuning); absent =
//                  the encoder default (on). D488 f: app/host/lib/outputs-plan.mjs sends false on every NVENC rung unless
//                  the plan's rung names it; the clean gameplay rung sets it off itself.
//     "audio": { "bitrate" (kbps), "sampleRate": 48000 },
//     "sinks": [ { "id", "rung", "platform", "proto", "priority",
//                  "target": { "transport": "rtmp", "port", "app", "stream" | "keyRef" }          (loopback)
//                          | { "transport": "rtmp"|"rtmps", "url" | "urlRef", "keyRef" }      (real; --allow-live)
//                          | { "transport": "srt", "port", "latencyMs" }
//                          | { "transport": "file", "name": "<base>.mkv", "unsafeContainer"?: true for .mp4|.flv|.ts } } ],
//     "policy": { "dropThresholdMs", "pframeDropThresholdMs", "retryBaseMs", "retryCapMs", "retryMax",
//                 "retryResetLiveMs" } }
//
// Locking: op_m_ serialises everything that calls into libobs outputs (configure, start, stop, supervisor
// retries, probe). m_ guards sink state and is the only lock the libobs signal handlers take. obs_output_start,
// obs_output_stop and releases are never called with m_ held, and never from a signal handler.
#include "scene_music.h"
#include "outputs.h"
#include "log.h"
#include "obs_runtime.h"
#include "rpc_server.h"
#include "stats.h"
#include "stream_keys.h"
#include "studio.h"

#include <util/platform.h>

#include "compat_win32.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <ctime>
#include <functional>
#include <filesystem>
#include <random>
#include <regex>
#include <set>
#include <stdexcept>
#include <thread>

namespace fs = std::filesystem;
using rpc::Error;

enum class SinkState { Idle, Starting, Live, Retrying, Stopping, Stopped, Failed };

static const char *state_name(SinkState s)
{
	switch (s) {
	case SinkState::Idle:
		return "idle";
	case SinkState::Starting:
		return "starting";
	case SinkState::Live:
		return "live";
	case SinkState::Retrying:
		return "retrying";
	case SinkState::Stopping:
		return "stopping";
	case SinkState::Stopped:
		return "stopped";
	case SinkState::Failed:
		return "failed";
	}
	return "?";
}

struct Outputs::Sink {
	Outputs *owner = nullptr;
	std::string id, kind, platform, proto, rung_id, transport;
	int priority = 0;
	std::string url;          // loopback: 127.0.0.1, built here; live: the validated ingest URL (public data)
	std::string stream_name;  // rtmp stream path segment (loopback only; not a secret)
	bool live_target = false; // a real ingest (--allow-live only)
	std::string key_ref;      // Credential Manager target holding the stream key (never the key)
	std::string url_ref;      // Credential Manager target holding a per-account ingest URL (live only)
	bool bandwidth_test = false; // twitch + keyRef + --twitch-bandwidth-test: key gets ?bandwidthtest=true at connect
	bool bw_run = false; // D486: this run is a Twitch speed test (stream.start bandwidthTest, or bandwidth_test); set at each start
	bool key_present = false, url_present = false; // last presence check (configure, each start attempt)
	std::string file_base, file_ext, path;
	std::string stamp;        // record: the stamp of the current file
	std::string preset_stamp; // D413: the stamp start_pair gave this start (H and its clean track share it)
	bool clean = false; // D413: the clean gameplay record sink
	std::string follow; // D413: the H record sink it starts and stops with
	// D413 review H3: the first video packet of the current file (on_sink_packet; H and clean sinks only): its system
	// time (os_gettime_ns / 1000, the packet's pts) and its pts in the file's libobs timeline, both microseconds
	// Second review N5: the system time is the frame's composition time (encoder_packet_time cts, the render tick both
	// canvases share), so the encoders' B-frame / reorder delays do not enter it; first_cts = it was there. Without it
	// (no timing entry for 30 packets) the packet's own system time is used: sys_dts_usec + (pts - dts), which is later
	// than the true frame time by the encoder's initial reorder delay. first_dts_wall_us keeps that figure for the log.
	std::atomic<bool> first_seen{false}, first_cts{false};
	std::atomic<int> first_tries{0};
	std::atomic<int64_t> first_wall_us{0}, first_pts_us{0}, first_dts_wall_us{0};
	Rung *rung = nullptr;
	obs_output_t *out = nullptr;
	obs_service_t *svc = nullptr;

	SinkState state = SinkState::Idle;
	bool want = false;        // the user asked for it to run (set only through set_want)
	bool held = false;        // MU2: holds the Listen gate (scene_music::hold) while wanted
	bool stop_pending = false; // went live after a stop request: the supervisor stops it
	bool encoder_lost = false; // D485: went live with an encoder libobs never connected: force-stopped and retried
	int attempts = 0;         // starts since configure
	int fails = 0;            // consecutive failures (backoff exponent)
	int retries = 0;          // retries since configure
	int last_code = 0;
	std::string last_error;
	int64_t live_since_ms = 0, next_retry_ms = 0, last_change_ms = 0;
	// bitrate sampling for status (guarded by m_)
	mutable uint64_t sample_bytes = 0;
	mutable int64_t sample_ms = 0;
	mutable double kbps = 0;
};

// MU2: a sink holds the Listen gate while it is wanted or may still send (Starting: rtmp connects on its own thread and
// obs_output_active() is false until then; Live; Stopping). It lets go only when it is wanted no more and its state
// says it has ended (Stopped, Failed, Idle, a cancelled retry), so a stop while Starting keeps the hold until the stop
// signal or the failed start. held makes take and release happen exactly once each.
static void sync_hold(Outputs::Sink &s)
{
	const bool need = s.want || s.state == SinkState::Starting || s.state == SinkState::Live || s.state == SinkState::Stopping;
	if (need && !s.held)
		scene_music::hold(true);
	else if (!need && s.held)
		scene_music::hold(false);
	s.held = need;
}
static void set_want(Outputs::Sink &s, bool w)
{
	s.want = w;
	sync_hold(s);
}

namespace {
const char *kCleanSink = "record-clean"; // D413: the clean gameplay record sink and its rung
const char *kCleanRung = "clean";
// D413 third review 2: how long the supervisor tries a clean start again after a busy studio at the H start (the clip
// maker's usable offset range, services/clip/clipper.py CLEAN_OFFSET_RANGE, covers this plus the encoder start)
constexpr int64_t kCleanRetryMs = 1500;
// D488 b: the reason the clean recording does not run while a stream runs (Settings > Clips switch, on by default)
const char *kCleanPausedLive = "paused while streaming, to save one video encoder (Settings > Clips)";
// D413 second review N6: bytes to the "GB" the readiness check and data/live/*.json use (readiness.mjs: 1024^3)
double clean_gib(uintmax_t bytes)
{
	return (double)bytes / (1024.0 * 1024.0 * 1024.0);
}
} // namespace

namespace {

int64_t now_ms()
{
	return (int64_t)(os_gettime_ns() / 1000000ULL);
}

const std::regex &id_re()
{
	static const std::regex re("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
	return re;
}

void only_keys(const json::Value &o, std::initializer_list<const char *> keys, const std::string &what)
{
	if (!o.is_object())
		throw Error(rpc::INVALID_PARAMS, what + " must be an object");
	for (auto &m : o.members()) {
		bool ok = false;
		for (const char *k : keys)
			if (m.first == k)
				ok = true;
		if (!ok)
			throw Error(rpc::INVALID_PARAMS, what + ": unknown field " + json::Value(m.first.substr(0, 32)).dump());
	}
}

std::string req_str(const json::Value &o, const char *k, const std::string &what, size_t max = 64)
{
	const json::Value *v = o.find(k);
	if (!v || !v->is_string() || v->as_string().empty() || v->as_string().size() > max)
		throw Error(rpc::INVALID_PARAMS, what + ": bad or missing " + k);
	return v->as_string();
}

std::string req_id(const json::Value &o, const char *k, const std::string &what)
{
	std::string s = req_str(o, k, what);
	if (!std::regex_match(s, id_re()))
		throw Error(rpc::INVALID_PARAMS, what + ": bad " + k);
	return s;
}

int64_t req_int(const json::Value &o, const char *k, int64_t lo, int64_t hi, const std::string &what)
{
	const json::Value *v = o.find(k);
	if (!v || !v->is_int() || v->as_int() < lo || v->as_int() > hi)
		throw Error(rpc::INVALID_PARAMS, what + ": bad or missing " + k);
	return v->as_int();
}

int64_t opt_int(const json::Value &o, const char *k, int64_t def, int64_t lo, int64_t hi, const std::string &what)
{
	if (!o.find(k))
		return def;
	return req_int(o, k, lo, hi, what);
}

std::string one_of(const std::string &v, std::initializer_list<const char *> allowed, const std::string &what)
{
	for (const char *a : allowed)
		if (v == a)
			return v;
	throw Error(rpc::INVALID_PARAMS, what + ": unsupported value");
}

std::string nvenc_id(const std::string &codec)
{
	if (codec == "h264")
		return "obs_nvenc_h264_tex";
	if (codec == "hevc")
		return "obs_nvenc_hevc_tex";
	return "obs_nvenc_av1_tex";
}

bool is_nvenc(const std::string &encoder_id)
{
	return encoder_id.rfind("obs_nvenc_", 0) == 0;
}

std::string stamp()
{
	SYSTEMTIME t;
	GetLocalTime(&t);
	char b[32];
	snprintf(b, sizeof(b), "%04u%02u%02u-%02u%02u%02u", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond);
	return b;
}

// ---- delivery services -----------------------------------------------------------------------------------
// Private libobs services; rtmp-services (which fetches from obsproject.com) stays disabled.
//   ujwalam_loopback: only ever hands out the URL the host built (127.0.0.1).
//   ujwalam_live:     a real ingest (rtmp:// or rtmps://), only when the host runs with --allow-live (A0).
// A stream key never enters obs_data settings: the service holds only the Credential Manager target name (keyRef,
// and urlRef for a per-account ingest URL). rtmp_output asks for the connect info on its connect thread
// (rtmp-stream.c init_connect); the service reads the credential into its own fixed buffer then, rtmp_output copies
// it, and the host wipes the buffer when the attempt ends (start or stop signal) or fails to start (svc_wipe).
std::atomic<bool> g_allow_live{false};

struct Svc {
	bool live = false;
	bool bw_test = false; // append kBwSuffix to the key on the connect thread (Twitch bandwidth test)
	std::string protocol, url, stream, key_ref, url_ref;
	std::mutex m;
	char key[streamkeys::kCap] = {};
	char rurl[streamkeys::kCap] = {};
};

void svc_wipe(Svc *s)
{
	if (!s)
		return;
	std::lock_guard<std::mutex> l(s->m);
	streamkeys::wipe(s->key, sizeof(s->key));
	streamkeys::wipe(s->rurl, sizeof(s->rurl));
}

const char *svc_name_loop(void *)
{
	return "Ujwalam loopback";
}

const char *svc_name_live(void *)
{
	return "Ujwalam live";
}

// Twitch bandwidth-test mode: appended to the stream key at connect time only (runtime, never stored).
constexpr char kBwSuffix[] = "?bandwidthtest=true";

// Appends kBwSuffix to key[0..len) in place. False (the caller wipes the key) when the key already carries a query or
// the result would not fit: never guess how to merge, never truncate.
bool append_bw_suffix(char *key, size_t cap, size_t len)
{
	constexpr size_t n = sizeof(kBwSuffix) - 1;
	if (len == 0 || memchr(key, '?', len) || len + n >= cap)
		return false;
	memcpy(key + len, kBwSuffix, n + 1);
	return true;
}

void svc_apply(Svc *s, obs_data_t *settings)
{
	s->protocol = obs_data_get_string(settings, "protocol");
	s->url = obs_data_get_string(settings, "server");
	s->stream = obs_data_get_string(settings, "stream");
	s->key_ref = obs_data_get_string(settings, "key_ref");
	s->url_ref = obs_data_get_string(settings, "url_ref");
	s->bw_test = obs_data_get_bool(settings, "bandwidth_test");
}

void *svc_create_loop(obs_data_t *settings, obs_service_t *)
{
	auto *s = new Svc;
	svc_apply(s, settings);
	return s;
}

void *svc_create_live(obs_data_t *settings, obs_service_t *)
{
	auto *s = new Svc;
	s->live = true;
	svc_apply(s, settings);
	return s;
}

void svc_destroy(void *d)
{
	auto *s = static_cast<Svc *>(d);
	svc_wipe(s);
	delete s;
}

void svc_update(void *d, obs_data_t *settings)
{
	auto *s = static_cast<Svc *>(d);
	std::lock_guard<std::mutex> l(s->m);
	svc_apply(s, settings);
}

const char *svc_protocol(void *d)
{
	return static_cast<Svc *>(d)->protocol.c_str();
}

const char *svc_output_type(void *d)
{
	return static_cast<Svc *>(d)->protocol == "SRT" ? "ffmpeg_mpegts_muxer" : "rtmp_output";
}

const char *svc_connect_info(void *d, uint32_t type)
{
	auto *s = static_cast<Svc *>(d);
	std::lock_guard<std::mutex> l(s->m);
	size_t len = 0;
	switch ((enum obs_service_connect_info)type) {
	case OBS_SERVICE_CONNECT_INFO_SERVER_URL:
		if (s->url_ref.empty())
			return s->url.c_str();
		// Per-account ingest URL (Kick): read now, checked again here (it is user data).
		if (streamkeys::read(s->url_ref, s->rurl, sizeof(s->rurl), len) != streamkeys::Read::Ok ||
		    !Outputs::valid_live_url(s->rurl, s->protocol == "RTMPS" ? "rtmps" : "rtmp")) {
			streamkeys::wipe(s->rurl, sizeof(s->rurl));
			return ""; // rtmp_output: "URL is empty", OBS_OUTPUT_BAD_PATH
		}
		return s->rurl;
	case OBS_SERVICE_CONNECT_INFO_STREAM_KEY: // rtmp stream path; for SRT this is the stream id (empty)
		if (s->protocol == "SRT")
			return "";
		if (s->key_ref.empty())
			return s->stream.c_str(); // loopback stream name (not a secret)
		if (streamkeys::read(s->key_ref, s->key, sizeof(s->key), len) != streamkeys::Read::Ok ||
		    (s->bw_test && !append_bw_suffix(s->key, sizeof(s->key), len)))
			streamkeys::wipe(s->key, sizeof(s->key)); // empty key: the connect fails (never a key without the suffix)
		return s->key;
	default:
		return nullptr;
	}
}

bool svc_can_connect_loop(void *d)
{
	auto *s = static_cast<Svc *>(d);
	// Belt and braces: whatever the settings say, only 127.0.0.1 URLs connect.
	return s->url.rfind("rtmp://127.0.0.1:", 0) == 0 || s->url.rfind("srt://127.0.0.1:", 0) == 0;
}

bool svc_can_connect_live(void *d)
{
	auto *s = static_cast<Svc *>(d);
	if (!g_allow_live.load() || s->key_ref.empty())
		return false;
	if (!s->url_ref.empty())
		return true; // read and checked on the connect thread
	return Outputs::valid_live_url(s->url, s->protocol == "RTMPS" ? "rtmps" : "rtmp");
}

const char *video_codecs[] = {"h264", "hevc", "av1", nullptr};
const char *audio_codecs[] = {"aac", nullptr};

const char **svc_video_codecs(void *)
{
	return video_codecs;
}

const char **svc_audio_codecs(void *)
{
	return audio_codecs;
}

} // namespace

void Outputs::register_loopback_service()
{
	struct obs_service_info si = {};
	si.id = "ujwalam_loopback";
	si.get_name = svc_name_loop;
	si.create = svc_create_loop;
	si.destroy = svc_destroy;
	si.update = svc_update;
	si.get_protocol = svc_protocol;
	si.get_output_type = svc_output_type;
	si.get_connect_info = svc_connect_info;
	si.can_try_to_connect = svc_can_connect_loop;
	si.get_supported_video_codecs = svc_video_codecs;
	si.get_supported_audio_codecs = svc_audio_codecs;
	obs_register_service(&si);

	struct obs_service_info li = si;
	li.id = "ujwalam_live";
	li.get_name = svc_name_live;
	li.create = svc_create_live;
	li.can_try_to_connect = svc_can_connect_live;
	obs_register_service(&li);
}

// rtmp[s]://<dns name with a dot, not an IP literal, not localhost>[:port][/path] -- no userinfo, query or fragment,
// so a key can never ride in the URL. The scheme must equal the target's transport.
bool Outputs::valid_live_url(const std::string &url, const std::string &transport)
{
	if (url.size() > 256)
		return false;
	static const std::regex re("^(rtmps?)://(([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+([a-z][a-z0-9-]{0,61}[a-z0-9]))"
				   "(:([0-9]{1,5}))?((/[A-Za-z0-9._~-]+)*/?)$",
				   std::regex::icase);
	std::smatch m;
	if (!std::regex_match(url, m, re))
		return false;
	std::string scheme = m[1];
	for (char &c : scheme)
		c = (char)tolower((unsigned char)c);
	if (scheme != transport)
		return false;
	if (m[7].matched) {
		long p = std::stol(m[7].str());
		if (p < 1 || p > 65535)
			return false;
	}
	return true;
}

// A per-account ingest URL stored in Credential Manager: present and well-formed (read into a scratch buffer, wiped).
static bool check_url_ref(const std::string &ref, const std::string &transport)
{
	char buf[streamkeys::kCap];
	size_t len = 0;
	bool ok = streamkeys::read(ref, buf, sizeof(buf), len) == streamkeys::Read::Ok &&
		  Outputs::valid_live_url(std::string(buf, len), transport);
	streamkeys::wipe(buf, sizeof(buf));
	return ok;
}

// ---- signals ---------------------------------------------------------------------------------------------

void on_sink_start(void *data, calldata_t *)
{
	auto *s = static_cast<Outputs::Sink *>(data);
	s->owner->on_start(*s);
}

void on_sink_stop(void *data, calldata_t *cd)
{
	auto *s = static_cast<Outputs::Sink *>(data);
	int code = (int)calldata_int(cd, "code");
	const char *err = calldata_string(cd, "last_error");
	s->owner->on_stop(*s, code, err);
}

// D413 review H3: the first video packet each H / clean recording file gets, in libobs's send path (keep it tiny).
// Its system time (the dts's, moved to its pts) and its pts in the file's timeline: the two files' time bases.
void on_sink_packet(obs_output_t *, struct encoder_packet *pkt, struct encoder_packet_time *ept, void *param)
{
	auto *s = static_cast<Outputs::Sink *>(param);
	if (!pkt || pkt->type != OBS_ENCODER_VIDEO || s->first_seen.load(std::memory_order_acquire) || pkt->timebase_den <= 0)
		return;
	const double us = 1e6 * (double)pkt->timebase_num / (double)pkt->timebase_den;
	const int64_t dts_wall = pkt->sys_dts_usec + (int64_t)((double)(pkt->pts - pkt->dts) * us);
	const int64_t pts_us = (int64_t)((double)pkt->pts * us);
	const bool cts = ept && ept->cts != 0 && ept->pts == pkt->pts;
	// zero = wall - pts is the same for every packet of the file, so a later packet with a timing entry serves as well
	if (!cts && s->first_tries.fetch_add(1, std::memory_order_relaxed) < 30)
		return;
	s->first_wall_us.store(cts ? (int64_t)(ept->cts / 1000) : dts_wall, std::memory_order_relaxed);
	s->first_dts_wall_us.store(dts_wall, std::memory_order_relaxed);
	s->first_pts_us.store(pts_us, std::memory_order_relaxed);
	s->first_cts.store(cts, std::memory_order_relaxed);
	s->first_seen.store(true, std::memory_order_release);
}

// D413 review M1: the capture-card source of canvas G is being removed (its layer was deleted or the project changes):
// the supervisor's watch stops the clean recording and lets the source (and its device) go.
void on_clean_src_remove(void *data, calldata_t *)
{
	auto *o = static_cast<Outputs *>(data);
	o->clean_src_gone_ = true;
	o->sup_cv_.notify_all();
}

// The connect attempt is over (rtmp_output copied the connect info before connecting): wipe the service's buffers.
static void wipe_sink_secrets(Outputs::Sink &s)
{
	if (s.svc)
		svc_wipe(static_cast<Svc *>(obs_obj_get_data(s.svc)));
}

// D485 review: "start" comes after libobs connected the output to its encoders (obs_output_begin_data_capture:
// hook_data_capture, then signal_start). An encoder that is not active then was shut down between this output's
// set-up (obs_output_initialize_encoders found it still running for another output) and its capture: the other output,
// ending, was its last user. rtmp_output sets up its encoders at the start and begins capture only once connected
// (0.5-3 s later), so a recording the user stops or a stream that drops meanwhile does this; settle_shared_encoders at
// the start cannot see it coming. Such a sink would be live with no audio (the shared AAC) or no video (a shared rung),
// and a recording would write nothing and never stop. So it is force-stopped (a graceful stop waits for packets that
// never come) and started again through the retry path, where the encoder is set up anew.
static std::string lost_encoder(obs_output_t *out)
{
	if (obs_encoder_t *v = obs_output_get_video_encoder(out); v && !obs_encoder_active(v))
		return obs_encoder_get_name(v) ? obs_encoder_get_name(v) : "video";
	for (size_t i = 0; i < MAX_AUDIO_MIXES; i++)
		if (obs_encoder_t *a = obs_output_get_audio_encoder(out, i); a && !obs_encoder_active(a))
			return obs_encoder_get_name(a) ? obs_encoder_get_name(a) : "audio";
	return "";
}

void Outputs::on_start(Sink &s)
{
	wipe_sink_secrets(s);
	const std::string lost = lost_encoder(s.out);
	std::lock_guard<std::mutex> l(m_);
	if (!lost.empty()) {
		s.encoder_lost = true;
		s.stop_pending = true; // the supervisor force-stops it; on_stop sends it to the retry path
		s.last_error = "encoder " + lost + " was shut down by another output as it started";
		hlog::warn("sink %s started without encoder %s (another output let go of it meanwhile): restarting", s.id.c_str(),
			   lost.c_str());
	}
	int64_t now = now_ms();
	s.state = SinkState::Live;
	sync_hold(s);
	s.live_since_ms = now;
	s.last_change_ms = now;
	s.sample_bytes = 0;
	s.sample_ms = now;
	s.kbps = 0;
	if (!s.want) // stop was requested while it was still connecting
		s.stop_pending = true;
	else if (s.clean) {
		clean_run_ = "recording";
		clean_run_reason_.clear();
	}
	update_clocks_locked(now);
	hlog::info("sink %s live (attempt %d)", s.id.c_str(), s.attempts);
	sup_cv_.notify_all();
}

// libobs's last_error can carry text a server sent back. If it ever contains the stream key, it is withheld from
// outputs.status (the key is read into a scratch buffer for the comparison and wiped).
static bool error_has_key(const Outputs::Sink &s, const char *err)
{
	if (!err || !*err || s.key_ref.empty())
		return false;
	char buf[streamkeys::kCap];
	size_t len = 0;
	bool hit = streamkeys::read(s.key_ref, buf, sizeof(buf), len) == streamkeys::Read::Ok && len >= 4 &&
		   strstr(err, buf) != nullptr;
	streamkeys::wipe(buf, sizeof(buf));
	return hit;
}

void Outputs::on_stop(Sink &s, int code, const char *err)
{
	wipe_sink_secrets(s);
	if (error_has_key(s, err))
		err = "output error text withheld (it contained the stream key)";
	std::lock_guard<std::mutex> l(m_);
	int64_t now = now_ms();
	int64_t live_for = s.state == SinkState::Live && s.live_since_ms ? now - s.live_since_ms : 0;
	if (live_for >= policy_.retry_reset_live_ms)
		s.fails = 0;
	s.last_code = code;
	if (err && *err)
		s.last_error = err;
	else if (code != OBS_OUTPUT_SUCCESS)
		s.last_error = "output stopped with code " + std::to_string(code);
	s.live_since_ms = 0;
	s.last_change_ms = now;
	s.stop_pending = false;
	const bool lost = s.encoder_lost; // D485 review: stopped by the supervisor because it started without an encoder
	s.encoder_lost = false;
	if (lost && s.want) {
		// started again through the retry path (a recording too: its file is empty, nothing is hidden). Its clean
		// track (which shares the lost AAC encoder) stops with it: it never records against another H file.
		for (auto &c : sinks_) {
			if (!c->clean || c->follow != s.id || !c->want)
				continue;
			set_want(*c, false);
			if (c->state == SinkState::Live)
				c->stop_pending = true;
			c->last_change_ms = now;
			clean_run_ = "stopped";
			clean_run_reason_ = "the H recording it goes with lost an encoder at its start";
		}
		hlog::warn("sink %s stopped (started without an encoder): retrying", s.id.c_str());
		schedule_retry_locked(s, now);
	} else if (!s.want) {
		s.state = SinkState::Stopped;
		sync_hold(s);
		if (s.clean && clean_run_ == "recording")
			clean_run_ = "stopped";
		hlog::info("sink %s stopped (code %d)", s.id.c_str(), code);
	} else if (s.kind == "record") {
		// A recording that stops on its own is not retried: a new file would hide the gap. D413: the clean track is
		// never a failed record sink (its own state says so), and it stops with its H recording (review M2).
		set_want(s, false);
		s.state = code == OBS_OUTPUT_SUCCESS || s.clean ? SinkState::Stopped : SinkState::Failed;
		sync_hold(s);
		if (s.clean) {
			clean_run_ = "failed";
			clean_run_reason_ = "it stopped on its own: " + (s.last_error.empty() ? std::string("no reason given") : s.last_error);
		}
		for (auto &c : sinks_) {
			if (!c->clean || c->follow != s.id || !c->want)
				continue;
			set_want(*c, false);
			if (c->state == SinkState::Live)
				c->stop_pending = true; // the supervisor stops it (Starting: on_start sees it is not wanted)
			c->last_change_ms = now;
			clean_run_ = "stopped";
			clean_run_reason_ = "the H recording it goes with stopped on its own";
			hlog::warn("sink %s stopping: its H recording %s stopped on its own", c->id.c_str(), s.id.c_str());
		}
		hlog::warn("record sink %s stopped unexpectedly (code %d)", s.id.c_str(), code);
	} else {
		hlog::warn("sink %s dropped (code %d, live %lld ms)", s.id.c_str(), code, (long long)live_for);
		schedule_retry_locked(s, now);
	}
	update_clocks_locked(now);
	sup_cv_.notify_all();
}

// Marker clocks. Streaming period: from the first stream sink going live while any stream sink is wanted or
// running (a reconnect keeps the clock), until none is. Recording: from a record sink going live until none runs.
void Outputs::update_clocks_locked(int64_t now)
{
	bool s_live = false, s_on = false, r_live = false, r_on = false;
	for (auto &x : sinks_) {
		bool live = x->state == SinkState::Live;
		bool on = x->want || live || x->state == SinkState::Starting || x->state == SinkState::Retrying;
		if (x->kind == "stream") {
			s_live = s_live || live;
			s_on = s_on || on;
		} else {
			r_live = r_live || live;
			r_on = r_on || on;
		}
	}
	if (s_live && !stream_since_ms_)
		stream_since_ms_ = now;
	if (!s_on)
		stream_since_ms_ = 0;
	if (r_live && !record_since_ms_)
		record_since_ms_ = now;
	if (!r_on)
		record_since_ms_ = 0;
}

void Outputs::clocks(int64_t &stream_ms, int64_t &record_ms) const
{
	std::lock_guard<std::mutex> l(m_);
	int64_t now = now_ms();
	stream_ms = stream_since_ms_ ? now - stream_since_ms_ : -1;
	record_ms = record_since_ms_ ? now - record_since_ms_ : -1;
}

void Outputs::schedule_retry_locked(Sink &s, int64_t now)
{
	static std::mt19937 rng{std::random_device{}()};
	s.fails++;
	if (policy_.retry_max > 0 && s.fails > policy_.retry_max) {
		s.state = SinkState::Failed;
		sync_hold(s);
		set_want(s, false);
		hlog::warn("sink %s failed after %d consecutive attempts", s.id.c_str(), s.fails);
		return;
	}
	double exp = std::min(30, s.fails - 1);
	double base = std::min((double)policy_.retry_cap_ms, policy_.retry_base_ms * std::pow(2.0, exp));
	double jitter = 0.5 + 0.5 * std::uniform_real_distribution<double>(0.0, 1.0)(rng);
	int64_t delay = std::max<int64_t>(100, (int64_t)(base * jitter));
	s.state = SinkState::Retrying;
	sync_hold(s);
	s.next_retry_ms = now + delay;
	s.last_change_ms = now;
	hlog::info("sink %s retry %d in %lld ms", s.id.c_str(), s.fails, (long long)delay);
}

// ---- lifecycle -------------------------------------------------------------------------------------------

Outputs::Outputs(Studio &studio, std::string recordings_dir, bool allow_live, bool twitch_bandwidth_test,
		 std::string replay_dir)
	: studio_(studio), rec_dir_(std::move(recordings_dir)), replay_dir_(std::move(replay_dir)),
	  allow_live_(allow_live), twitch_bw_test_(twitch_bandwidth_test)
{
	g_allow_live = allow_live;
	sup_ = std::thread([this] { supervise(); });
	disk_st_ = std::make_shared<DiskSampler>();
	disk_st_->dir = rec_dir_;
	disk_ = std::thread(&Outputs::disk_sampler, disk_st_);
}

Outputs::~Outputs()
{
	stop_all(5000);
	sup_stop_ = true;
	{
		std::lock_guard<std::mutex> l(m_);
		sup_cv_.notify_all();
	}
	if (sup_.joinable())
		sup_.join();
	if (disk_.joinable()) {
		// final review L-a: a read stuck on a hung drive never holds up the exit for more than 2 s; the detached
		// thread keeps its DiskSampler alive (shared_ptr) and touches nothing else
		std::unique_lock<std::mutex> l(disk_st_->m);
		disk_st_->stop = true;
		disk_st_->cv.notify_all();
		const bool done = disk_st_->cv.wait_for(l, std::chrono::seconds(2), [this] { return disk_st_->done; });
		l.unlock();
		if (done) {
			disk_.join();
		} else {
			hlog::warn("free-space read still running after 2 s at exit (a slow drive): left to finish on its own");
			disk_.detach();
		}
	}
	std::lock_guard<std::mutex> op(op_m_);
	release_graph();
}

// D413 third review 1: the recordings drive's free space, read here only (no lock of ours held: a slow or
// disconnected drive delays this thread, never a status call, a start or the libobs output thread).
void Outputs::disk_sampler(std::shared_ptr<DiskSampler> d)
{
	std::unique_lock<std::mutex> l(d->m);
	while (!d->stop) {
		if (const int ms = d->delay_ms.load(); ms > 0)
			d->cv.wait_for(l, std::chrono::milliseconds(ms), [&] { return d->stop; });
		if (d->stop)
			break;
		l.unlock();
		if (const int ms = d->stuck_ms.load(); ms > 0)
			Sleep((DWORD)ms); // test hooks: a read that hangs (stop is not seen during it)
		std::error_code ec;
		const fs::space_info si = fs::space(fs::u8path(d->dir), ec);
		d->free_gb = ec ? -1.0 : clean_gib(si.available); // second review N6: GiB
		d->at_ms = now_ms();
		l.lock();
		d->cv.wait_for(l, std::chrono::seconds(5), [&] { return d->stop; });
	}
	d->done = true;
	d->cv.notify_all();
}

void Outputs::supervise()
{
	while (!sup_stop_) {
		clean_watch(); // D413: the clean track's sync file, load and disk shedding, removed layer, pending switch
		// On-air-only replay buffer: a sink that ended on its own (record start failed, retries used up) leaves the
		// replays bound with nothing wanted; detach them here (checked at least once a second).
		if (replay_want_ && replay_on_air_ && !replay_manual_ && !any_sink_wanted()) {
			bool have = false;
			{
				std::lock_guard<std::mutex> l(rp_m_);
				have = !replays_.empty();
			}
			if (have) {
				std::lock_guard<std::mutex> op(op_m_);
				replay_sync_locked();
			}
		}
		std::vector<std::string> due_start, due_stop;
		{
			std::unique_lock<std::mutex> l(m_);
			int64_t now = now_ms();
			int64_t wake = now + (clean_retry_until_ > now ? 100 : 1000); // third review 2: retry passes 100 ms apart
			for (auto &s : sinks_) {
				if (s->state == SinkState::Retrying && s->want) {
					if (s->next_retry_ms <= now)
						due_start.push_back(s->id);
					else
						wake = std::min(wake, s->next_retry_ms);
				}
				if (s->stop_pending)
					due_stop.push_back(s->id);
			}
			if (due_start.empty() && due_stop.empty()) {
				sup_cv_.wait_for(l, std::chrono::milliseconds(std::max<int64_t>(10, wake - now)));
				continue;
			}
		}
		std::lock_guard<std::mutex> op(op_m_);
		for (auto &id : due_stop) {
			Sink *s = find(id);
			if (!s)
				continue;
			bool force = false;
			{
				std::lock_guard<std::mutex> l(m_);
				if (!s->stop_pending)
					continue;
				s->stop_pending = false;
				force = s->encoder_lost; // D485 review: a graceful stop would wait for packets that never come
				s->state = SinkState::Stopping;
				sync_hold(*s);
			}
			if (!force) {
				obs_output_stop(s->out);
			} else {
				obs_output_force_stop(s->out);
				// rtmp_output ends on the force stop (its send thread wakes on stop_event). ffmpeg_muxer only marks
				// itself stopping and ends at its next packet, and libobs's interleaver holds every packet until
				// the lost encoder sends one: it would never end (and its release would wait forever at exit). So
				// libobs's side of it is ended here; on_stop then sends the sink to the retry path. UNVERIFIED: the
				// muxer's helper process of that start keeps its pipe until the next start or the host's exit.
				const char *id = obs_output_get_id(s->out);
				if (!id || strcmp(id, "rtmp_output") != 0)
					obs_output_signal_stop(s->out, OBS_OUTPUT_ERROR);
			}
		}
		for (auto &id : due_start) {
			Sink *s = find(id);
			if (!s)
				continue;
			{
				std::lock_guard<std::mutex> l(m_);
				if (s->state != SinkState::Retrying || !s->want || s->next_retry_ms > now_ms())
					continue;
				s->retries++;
			}
			start_sink(*s);
		}
	}
}

Outputs::Sink *Outputs::find(const std::string &id)
{
	for (auto &s : sinks_)
		if (s->id == id)
			return s.get();
	return nullptr;
}

void Outputs::release_graph()
{
	replay_detach_locked(); // replays bind to the rungs and the AAC encoder released below
	std::vector<std::unique_ptr<Sink>> old;
	std::vector<std::unique_ptr<Rung>> old_rungs;
	obs_encoder_t *aac = nullptr;
	{
		std::lock_guard<std::mutex> l(m_);
		old.swap(sinks_);
		old_rungs.swap(rungs_);
		aac = aac_;
		aac_ = nullptr;
		audio_kbps_ = 0;
	}
	for (auto &s : old) {
		s->state = SinkState::Stopped; // MU2: a released sink lets go of the Listen gate (force-stopped below)
		set_want(*s, false);
		if (s->out) {
			signal_handler_t *sh = obs_output_get_signal_handler(s->out);
			signal_handler_disconnect(sh, "start", on_sink_start, s.get());
			signal_handler_disconnect(sh, "stop", on_sink_stop, s.get());
			if (obs_output_active(s->out))
				obs_output_force_stop(s->out);
			obs_output_release(s->out);
		}
		if (s->svc)
			obs_service_release(s->svc);
	}
	for (auto &r : old_rungs)
		if (r->enc)
			obs_encoder_release(r->enc);
	if (aac)
		obs_encoder_release(aac);
	clean_view_release(); // D413: canvas G goes after the clean rung's encoder that encoded it
	std::lock_guard<std::mutex> l(m_);
	if (clean_state_ == "ready")
		clean_state_ = "off";
}

bool Outputs::any_active() const
{
	std::lock_guard<std::mutex> l(m_);
	for (auto &s : sinks_)
		if (s->want || s->state == SinkState::Starting || s->state == SinkState::Live ||
		    s->state == SinkState::Stopping || s->state == SinkState::Retrying || obs_output_active(s->out))
			return true;
	return false;
}

// libobs emits the "stop" signal before its end-capture thread clears the active flag, so a sink can read
// "stopped" for a few ms while obs_output_active() is still true. Calls that need an idle graph wait for that
// (only when nothing is meant to run) instead of failing.
bool Outputs::idle_soon(int wait_ms) const
{
	int64_t until = now_ms() + wait_ms;
	for (;;) {
		bool wanted = false;
		{
			std::lock_guard<std::mutex> l(m_);
			for (auto &s : sinks_)
				if (s->want || s->state == SinkState::Starting || s->state == SinkState::Live ||
				    s->state == SinkState::Retrying)
					wanted = true;
		}
		if (wanted)
			return false;
		if (!any_active())
			return true;
		if (now_ms() >= until)
			return false;
		Sleep(20);
	}
}

// D485 (full CI 2026-12-05, docs/evidence/2026-12-05-host-crash-ci.md): libobs sends an output's "stop" from
// obs_output_end_data_capture_internal before its end_data_capture_thread lets go of the encoders: the video encoders
// first (an NVENC teardown, 0.1-0.4 s), then the audio encoder. All sinks share one AAC encoder (aac_) and the sinks of
// a rung its video encoder. A start of another output in that window finds the shared encoder still active, so
// obs_encoder_initialize does nothing; the ending output then removes the last connection and shuts the encoder down
// (context.data = NULL). The start then either read it (ffmpeg_mux_start -> build_command_line ->
// obs_encoder_get_priming_samples -> enc_initial_padding: access violation at 0x18, the CI crash) or connected to
// nothing (obs_encoder_start_internal returns on a NULL context: the new recording never gets audio, writes nothing and
// never stops, and the host hung at exit). So a start waits here until each of its encoders is free (inactive: the start
// creates it anew) or held by an output that keeps running. op_m_ held: no other start or stop of ours runs meanwhile;
// the ending output's thread takes no lock of ours but m_ (signal handlers). Bounded: after kSettleMs the start goes
// ahead as before, with a warning.
namespace {
constexpr int64_t kSettleMs = 3000;
bool output_uses(obs_output_t *o, obs_encoder_t *e)
{
	if (!o || !e)
		return false;
	if (obs_output_get_video_encoder(o) == e)
		return true;
	for (size_t i = 0; i < MAX_AUDIO_MIXES; i++)
		if (obs_output_get_audio_encoder(o, i) == e)
			return true;
	return false;
}
} // namespace

bool Outputs::settle_shared_encoders(obs_output_t *out, const std::string &what)
{
	if (!out)
		return true;
	std::vector<obs_encoder_t *> encs;
	if (obs_encoder_t *v = obs_output_get_video_encoder(out))
		encs.push_back(v);
	for (size_t i = 0; i < MAX_AUDIO_MIXES; i++)
		if (obs_encoder_t *a = obs_output_get_audio_encoder(out, i))
			encs.push_back(a);
	const std::vector<obs_output_t *> reps = replay_outputs(); // op_m_ held: attached and stable meanwhile
	const int64_t t0 = now_ms();
	std::string by, waited_for;
	for (;;) {
		by.clear();
		for (obs_encoder_t *e : encs) {
			if (!obs_encoder_active(e))
				continue; // free: initialized anew by this start
			bool kept = false;
			std::string ending;
			{
				std::lock_guard<std::mutex> l(m_);
				for (auto &o : sinks_) {
					if (!o->out || o->out == out || !output_uses(o->out, e) || !obs_output_active(o->out))
						continue;
					if (o->want && (o->state == SinkState::Starting || o->state == SinkState::Live) && !o->stop_pending &&
					    !o->encoder_lost)
						kept = true;
					else
						ending = o->id;
				}
			}
			for (obs_output_t *r : reps) // the host stops a replay buffer and waits for it inline (replay.cpp)
				if (r != out && output_uses(r, e) && obs_output_active(r))
					kept = true;
			if (!kept) {
				const char *en = obs_encoder_get_name(e);
				by = ending.empty() ? std::string("encoder ") + (en ? en : "?") : "sink " + ending;
				break;
			}
		}
		if (by.empty())
			break;
		if (now_ms() - t0 >= kSettleMs) {
			hlog::warn("%s start: %s still holds a shared encoder after %lld ms", what.c_str(), by.c_str(),
				   (long long)kSettleMs);
			return false; // the caller decides: a recording starts anyway, a stream is retried (start_sink)
		}
		waited_for = by;
		Sleep(5);
	}
	if (!waited_for.empty())
		hlog::info("%s start waited %lld ms for %s to let go of a shared encoder", what.c_str(),
			   (long long)(now_ms() - t0), waited_for.c_str());
	return true;
}

bool Outputs::any_sink_wanted() const // the on-air-only replay gate (replay.cpp)
{
	std::lock_guard<std::mutex> l(m_);
	for (auto &s : sinks_)
		if (s->want)
			return true;
	return false;
}

bool Outputs::configured() const
{
	std::lock_guard<std::mutex> l(m_);
	return !sinks_.empty();
}

bool Outputs::live() const
{
	std::lock_guard<std::mutex> l(m_);
	for (auto &s : sinks_)
		if (s->kind == "stream" && (s->state == SinkState::Starting || s->state == SinkState::Live ||
					    s->state == SinkState::Retrying))
			return true;
	return false;
}

// D488 b: a stream sink wanted or running (the clean recording pauses while streaming).
bool Outputs::stream_wanted() const
{
	std::lock_guard<std::mutex> l(m_);
	for (auto &s : sinks_)
		if (s->kind == "stream" && (s->want || s->state == SinkState::Starting || s->state == SinkState::Live ||
					    s->state == SinkState::Retrying))
			return true;
	return false;
}

bool Outputs::recording() const
{
	std::lock_guard<std::mutex> l(m_);
	for (auto &s : sinks_)
		if (s->kind == "record" && (s->state == SinkState::Starting || s->state == SinkState::Live))
			return true;
	return false;
}

void Outputs::totals(uint64_t &frames, uint64_t &dropped) const
{
	std::lock_guard<std::mutex> l(m_);
	frames = dropped = 0;
	for (auto &s : sinks_) {
		if (s->kind != "stream" || !s->out)
			continue;
		frames += (uint64_t)std::max(0, obs_output_get_total_frames(s->out));
		dropped += (uint64_t)std::max(0, obs_output_get_frames_dropped(s->out));
	}
}

// ---- configure -------------------------------------------------------------------------------------------

namespace {
// Re-attaches the replay buffers (if wanted) when a graph change ends, whether it succeeded or threw.
struct ReplayReattach {
	std::function<void()> fn;
	~ReplayReattach()
	{
		try {
			fn();
		} catch (...) {
		}
	}
};
} // namespace

json::Value Outputs::configure(const json::Value &params)
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	if (!idle_soon(3000))
		throw Error(rpc::CONFLICT, "outputs are active; stop them before configuring");
	ReplayReattach g{[this] { replay_attach_locked(); }};
	json::Value r = build(params);
	return r;
}

json::Value Outputs::clear()
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	if (!idle_soon(3000))
		throw Error(rpc::CONFLICT, "outputs are active; stop them before clearing");
	release_graph();
	config_ = json::Value();
	configured_at_.clear();
	replay_attach_locked(); // fallback rungs now
	json::Value r = json::Value::object();
	r.set("configured", false);
	return r;
}

bool Outputs::release_for_reload()
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	if (!idle_soon(3000))
		return false;
	release_graph(); // config_ is kept for reconfigure()
	return true;
}

void Outputs::defer_configure(const json::Value &params)
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	if (!params.is_object())
		throw Error(rpc::INVALID_PARAMS, "outputs.configure: params must be an object");
	config_ = params; // checked and built by reconfigure() after the project load
}

json::Value Outputs::reconfigure()
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	ReplayReattach g{[this] { replay_attach_locked(); }}; // after a project load: the new canvases
	if (config_.is_null())
		return json::Value();
	json::Value p = config_;
	return build(p);
}

json::Value Outputs::build(const json::Value &params)
{
	only_keys(params, {"rungs", "audio", "sinks", "policy", "name"}, "outputs.configure");
	const json::Value *rungs = params.find("rungs");
	const json::Value *audio = params.find("audio");
	const json::Value *sinks = params.find("sinks");
	if (!rungs || !rungs->is_array() || rungs->size() == 0 || rungs->size() > 16)
		throw Error(rpc::INVALID_PARAMS, "outputs.configure: rungs must be an array of 1..16");
	if (!sinks || !sinks->is_array() || sinks->size() == 0 || sinks->size() > 32)
		throw Error(rpc::INVALID_PARAMS, "outputs.configure: sinks must be an array of 1..32");
	if (!audio || !audio->is_object())
		throw Error(rpc::INVALID_PARAMS, "outputs.configure: audio is required");

	// -- policy
	Policy pol;
	if (const json::Value *p = params.find("policy")) {
		only_keys(*p,
			  {"dropThresholdMs", "pframeDropThresholdMs", "retryBaseMs", "retryCapMs", "retryMax",
			   "retryResetLiveMs"},
			  "policy");
		pol.drop_threshold_ms = (int)opt_int(*p, "dropThresholdMs", pol.drop_threshold_ms, 100, 10000, "policy");
		pol.pframe_drop_threshold_ms =
			(int)opt_int(*p, "pframeDropThresholdMs", pol.pframe_drop_threshold_ms, 100, 10000, "policy");
		pol.retry_base_ms = (int)opt_int(*p, "retryBaseMs", pol.retry_base_ms, 100, 60000, "policy");
		pol.retry_cap_ms = (int)opt_int(*p, "retryCapMs", pol.retry_cap_ms, 100, 600000, "policy");
		pol.retry_max = (int)opt_int(*p, "retryMax", pol.retry_max, 0, 1000, "policy");
		pol.retry_reset_live_ms = (int)opt_int(*p, "retryResetLiveMs", pol.retry_reset_live_ms, 1000, 600000, "policy");
		if (pol.pframe_drop_threshold_ms < pol.drop_threshold_ms)
			throw Error(rpc::INVALID_PARAMS, "policy: pframeDropThresholdMs must be >= dropThresholdMs");
		if (pol.retry_cap_ms < pol.retry_base_ms)
			throw Error(rpc::INVALID_PARAMS, "policy: retryCapMs must be >= retryBaseMs");
	}

	// -- audio: encoded once, shared by every sink
	only_keys(*audio, {"bitrate", "sampleRate"}, "audio");
	uint32_t a_kbps = (uint32_t)req_int(*audio, "bitrate", 32, 512, "audio");
	int64_t a_rate = req_int(*audio, "sampleRate", 8000, 192000, "audio");
	if ((uint32_t)a_rate != obsrt::sample_rate())
		throw Error(rpc::INVALID_PARAMS, "audio: sampleRate must equal the studio rate (" +
							 std::to_string(obsrt::sample_rate()) + ")");

	// -- rungs (parsed and checked before anything is created)
	std::vector<std::unique_ptr<Rung>> new_rungs;
	std::vector<json::Value> rung_opts;
	std::vector<std::string> warnings;
	std::set<std::string> ids;
	for (auto &rv : rungs->as_array()) {
		only_keys(rv, {"id", "canvas", "codec", "encoder", "rc", "w", "h", "fps", "bitrate", "gopSec", "options", "upscale"}, "rung");
		auto r = std::make_unique<Rung>();
		r->id = req_id(rv, "id", "rung");
		std::string what = "rung " + r->id;
		if (!ids.insert("r:" + r->id).second)
			throw Error(rpc::INVALID_PARAMS, what + ": duplicate id");
		r->canvas = Studio::norm_canvas(req_str(rv, "canvas", what));
		if (r->canvas.empty())
			throw Error(rpc::INVALID_PARAMS, what + ": canvas must be H or V");
		uint32_t cw = 0, ch = 0, cfps = 0;
		if (!studio_.canvas_size(r->canvas, cw, ch, cfps) || !studio_.canvas_video(r->canvas))
			throw Error(rpc::CONFLICT, what + ": canvas " + r->canvas + " is not in the loaded project");
		r->codec = one_of(req_str(rv, "codec", what), {"h264", "hevc", "av1"}, what + " codec");
		std::string enc = rv.find("encoder") ? req_str(rv, "encoder", what) : "nvenc";
		one_of(enc, {"nvenc", "x264"}, what + " encoder");
		r->rc = one_of(req_str(rv, "rc", what), {"cbr", "vbr", "cqp"}, what + " rc");
		r->w = (uint32_t)req_int(rv, "w", 16, 7680, what);
		r->h = (uint32_t)req_int(rv, "h", 16, 7680, what);
		r->fps = (uint32_t)opt_int(rv, "fps", cfps, 1, 240, what);
		r->bitrate = (uint32_t)req_int(rv, "bitrate", 100, 200000, what);
		r->gop = (double)req_int(rv, "gopSec", 1, 10, what);
		// A rung is never larger than its canvas unless the plan asks for it ("upscale": true, D378; Settings > Stream plans set it, D385):
		// the same GPU scaler (Lanczos) then scales up, e.g. a 1080p canvas sent as 1440p so YouTube gives it its
		// higher-quality encode. The aspect ratio must stay the canvas's (no stretching).
		const json::Value *up = rv.find("upscale");
		if (up && !up->is_bool())
			throw Error(rpc::INVALID_PARAMS, what + ": upscale must be true or false");
		const bool upscale = up && up->as_bool();
		if ((r->w > cw || r->h > ch) && !upscale)
			throw Error(rpc::INVALID_PARAMS, what + ": larger than canvas " + r->canvas + " (no upscaling)");
		if ((r->w > cw || r->h > ch) && (uint64_t)r->w * ch != (uint64_t)r->h * cw)
			throw Error(rpc::INVALID_PARAMS, what + ": an upscaled rung keeps the canvas aspect ratio (" + std::to_string(cw) + "x" + std::to_string(ch) + ")");
		if ((r->w & 1) || (r->h & 1))
			throw Error(rpc::INVALID_PARAMS, what + ": width and height must be even");
		if (r->fps > cfps || cfps % r->fps != 0)
			throw Error(rpc::INVALID_PARAMS, what + ": fps must divide the canvas fps (" + std::to_string(cfps) + ")");
		bool fell_back = false; // D1: asked for NVENC, got x264 (its NVENC-only options are dropped below)
		if (enc == "x264") {
			if (r->codec != "h264")
				throw Error(rpc::INVALID_PARAMS, what + ": x264 encodes h264 only");
			r->encoder_id = "obs_x264";
		} else {
			r->encoder_id = nvenc_id(r->codec);
			if (test_no_nvenc_ || !obsrt::has_encoder(r->encoder_id.c_str())) {
				if (r->codec != "h264")
					throw Error(rpc::CONFLICT, what + ": " + r->encoder_id + " is not available");
				warnings.push_back(what + ": NVENC not available, using x264 (D1 fallback)");
				r->encoder_id = "obs_x264";
				fell_back = true;
			}
		}
		if (!obsrt::has_encoder(r->encoder_id.c_str()))
			throw Error(rpc::CONFLICT, what + ": encoder " + r->encoder_id + " is not available");
		json::Value opts = json::Value::object();
		if (const json::Value *o = rv.find("options")) {
			only_keys(*o, {"preset", "tune", "profile", "bf", "multipass", "lookahead", "psychoVisual"}, what + " options");
			// Checked against the encoder the plan asked for: after a D1 fallback the plan is still an NVENC plan
			// (D488 review: psychoVisual false on every NVENC rung must not make the fallback refuse the plan).
			bool nv = is_nvenc(r->encoder_id) || fell_back;
			if (o->find("preset")) {
				std::string p = req_str(*o, "preset", what);
				if (nv)
					one_of(p, {"p1", "p2", "p3", "p4", "p5", "p6", "p7"}, what + " preset");
				else
					one_of(p, {"ultrafast", "superfast", "veryfast", "faster", "fast", "medium"}, what + " preset");
				opts.set("preset", p);
			}
			if (o->find("tune")) {
				std::string t = req_str(*o, "tune", what);
				one_of(t, nv ? std::initializer_list<const char *>{"hq", "ll", "ull"}
					     : std::initializer_list<const char *>{"film", "animation", "zerolatency"},
				       what + " tune");
				opts.set("tune", t);
			}
			if (o->find("profile"))
				opts.set("profile", one_of(req_str(*o, "profile", what), {"baseline", "main", "high", "main10"},
							   what + " profile"));
			if (o->find("bf"))
				opts.set("bf", req_int(*o, "bf", 0, 4, what));
			if (o->find("multipass")) {
				if (!nv)
					throw Error(rpc::INVALID_PARAMS, what + ": multipass is an NVENC option");
				opts.set("multipass", one_of(req_str(*o, "multipass", what), {"disabled", "qres", "fullres"},
							     what + " multipass"));
			}
			if (o->find("lookahead")) {
				const json::Value *la = o->find("lookahead");
				if (!la->is_bool() || !nv)
					throw Error(rpc::INVALID_PARAMS, what + ": bad lookahead");
				opts.set("lookahead", la->as_bool());
			}
			if (o->find("psychoVisual")) { // D486: Psycho Visual Tuning (obs-nvenc adaptive_quantization)
				const json::Value *pv = o->find("psychoVisual");
				if (!pv->is_bool() || !nv)
					throw Error(rpc::INVALID_PARAMS, what + ": bad psychoVisual");
				opts.set("psychoVisual", pv->as_bool());
			}
			if (fell_back) {
				// x264 has no NVENC preset, tune, multipass, lookahead or Psycho Visual Tuning, and h264 x264 no
				// main10: those are left out (x264 defaults), bf and the other profiles stay. Logged as a warning.
				json::Value kept = json::Value::object();
				std::string dropped;
				for (const auto &[k, v] : opts.members()) {
					bool nv_only = k == "preset" || k == "tune" || k == "multipass" || k == "lookahead" ||
						       k == "psychoVisual" || (k == "profile" && v.as_string() == "main10");
					if (nv_only)
						dropped += (dropped.empty() ? "" : ", ") + k;
					else
						kept.set(k, v);
				}
				if (!dropped.empty()) {
					warnings.push_back(what + ": x264 fallback ignores the NVENC options " + dropped);
					hlog::warn("%s: x264 fallback ignores the NVENC options %s", what.c_str(), dropped.c_str());
				}
				opts = std::move(kept);
			}
		}
		new_rungs.push_back(std::move(r));
		rung_opts.push_back(std::move(opts));
	}

	// -- sinks
	struct SinkDef {
		std::unique_ptr<Sink> s;
		int port = 0;
		std::string app;
		int latency_ms = 0;
	};
	std::vector<SinkDef> defs;
	std::set<std::string> rtmp_paths, files;
	for (auto &sv : sinks->as_array()) {
		only_keys(sv, {"id", "rung", "platform", "proto", "priority", "target"}, "sink");
		SinkDef d;
		d.s = std::make_unique<Sink>();
		Sink &s = *d.s;
		s.owner = this;
		s.id = req_id(sv, "id", "sink");
		std::string what = "sink " + s.id;
		if (!ids.insert("s:" + s.id).second)
			throw Error(rpc::INVALID_PARAMS, what + ": duplicate id");
		s.rung_id = req_id(sv, "rung", what);
		for (auto &r : new_rungs)
			if (r->id == s.rung_id)
				s.rung = r.get();
		if (!s.rung)
			throw Error(rpc::INVALID_PARAMS, what + ": unknown rung");
		s.platform = req_id(sv, "platform", what);
		s.proto = one_of(req_str(sv, "proto", what), {"rtmp", "rtmps", "srt", "whip", "file"}, what + " proto");
		s.priority = (int)opt_int(sv, "priority", 100, 0, 1000, what);
		const json::Value *t = sv.find("target");
		if (!t || !t->is_object())
			throw Error(rpc::INVALID_PARAMS, what + ": target is required");
		s.transport = one_of(req_str(*t, "transport", what), {"rtmp", "rtmps", "srt", "file"}, what + " transport");
		auto ref_field = [&](const char *k) {
			std::string v = req_str(*t, k, what, 64);
			if (!streamkeys::valid_ref(v))
				throw Error(rpc::INVALID_PARAMS, what + ": " + k + " must match ^Ujwalam/stream/[a-z0-9-]{1,32}$");
			return v;
		};
		bool live_form = t->find("url") || t->find("urlRef");
		if ((s.transport == "rtmp" || s.transport == "rtmps") && live_form) {
			// A0 real target: { transport, url | urlRef, keyRef }. The key itself is never a field.
			only_keys(*t, {"transport", "url", "urlRef", "keyRef"}, what + " target");
			if (t->find("url") && t->find("urlRef"))
				throw Error(rpc::INVALID_PARAMS, what + ": give url or urlRef, not both");
			if (!t->find("keyRef"))
				throw Error(rpc::INVALID_PARAMS, what + ": a real target needs keyRef (the key is read from the "
								 "Windows Credential Manager, never passed)");
			s.key_ref = ref_field("keyRef");
			if (t->find("url")) {
				s.url = req_str(*t, "url", what, 256);
				if (!valid_live_url(s.url, s.transport))
					throw Error(rpc::INVALID_PARAMS,
						    what + ": url must be " + s.transport +
							    "://<dns name>[:port][/path] (no IP, no localhost, no user, query or key)");
			} else {
				s.url_ref = ref_field("urlRef");
			}
			if (s.proto != s.transport)
				throw Error(rpc::INVALID_PARAMS, what + ": proto must equal the real target's transport");
			std::string dedupe = (s.url.empty() ? "ref:" + s.url_ref : s.url) + "#" + s.key_ref;
			if (!rtmp_paths.insert(dedupe).second)
				throw Error(rpc::INVALID_PARAMS, what + ": another sink uses the same ingest and key");
			s.live_target = true;
			s.kind = "stream";
		} else if (s.transport == "rtmps") {
			throw Error(rpc::INVALID_PARAMS, what + ": an rtmps target is a real target (url or urlRef, and keyRef)");
		} else if (s.transport == "rtmp") {
			// Loopback: { transport, port, app, stream | keyRef }. keyRef puts the stored key in the stream path
			// (tests the key path end to end without a real platform).
			only_keys(*t, {"transport", "port", "app", "stream", "keyRef"}, what + " target");
			d.port = (int)req_int(*t, "port", 1024, 65535, what);
			d.app = req_id(*t, "app", what);
			if (t->find("stream") && t->find("keyRef"))
				throw Error(rpc::INVALID_PARAMS, what + ": give stream or keyRef, not both");
			if (t->find("keyRef"))
				s.key_ref = ref_field("keyRef");
			else
				s.stream_name = req_id(*t, "stream", what);
			s.url = "rtmp://127.0.0.1:" + std::to_string(d.port) + "/" + d.app;
			if (!rtmp_paths.insert(s.url + "/" + (s.key_ref.empty() ? s.stream_name : "ref:" + s.key_ref)).second)
				throw Error(rpc::INVALID_PARAMS, what + ": another sink uses the same rtmp target");
			s.kind = "stream";
		} else if (s.transport == "srt") {
			only_keys(*t, {"transport", "port", "latencyMs"}, what + " target");
			d.port = (int)req_int(*t, "port", 1024, 65535, what);
			d.latency_ms = (int)opt_int(*t, "latencyMs", 120, 20, 8000, what);
			s.url = "srt://127.0.0.1:" + std::to_string(d.port) + "?mode=caller&latency=" +
				std::to_string((int64_t)d.latency_ms * 1000) + "&pkt_size=1316";
			s.kind = "stream";
		} else {
			only_keys(*t, {"transport", "name", "unsafeContainer"}, what + " target");
			std::string name = req_str(*t, "name", what, 80);
			static const std::regex fre("^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\\.(mkv|mp4|flv|ts)$");
			std::smatch m;
			if (!std::regex_match(name, m, fre))
				throw Error(rpc::INVALID_PARAMS, what + ": file name must be <base>.mkv|.mp4|.flv|.ts (no paths)");
			s.file_base = m[1];
			s.file_ext = m[2];
			// A0: recordings are crash-safe by default. An .mp4 cut off by a crash or power loss has no index (moov)
			// and does not play; .mkv stays playable up to the last written cluster.
			const json::Value *unsafe = t->find("unsafeContainer");
			if (unsafe && !unsafe->is_bool())
				throw Error(rpc::INVALID_PARAMS, what + ": unsafeContainer must be true or false");
			if (s.file_ext != "mkv" && !(unsafe && unsafe->as_bool()))
				throw Error(rpc::INVALID_PARAMS,
					    what + ": ." + s.file_ext +
						    " is refused for recordings because it is not crash-safe (a file cut off by a crash or "
						    "power loss may not play); use .mkv, or set target.unsafeContainer: true to accept that");
			if (!files.insert(s.file_base).second)
				throw Error(rpc::INVALID_PARAMS, what + ": another sink uses the same file name");
			s.kind = "record";
		}
		if (s.kind == "record" && s.proto != "file")
			throw Error(rpc::INVALID_PARAMS, what + ": a file target needs proto \"file\"");
		s.bandwidth_test = twitch_bw_test_ && s.kind == "stream" && s.platform == "twitch" && !s.key_ref.empty();
		if (s.kind == "stream" && s.proto == "file")
			throw Error(rpc::INVALID_PARAMS, what + ": proto \"file\" needs a file target");
		if (s.kind == "stream" && s.rung->codec != "h264" && (s.transport == "rtmp" || s.transport == "rtmps"))
			throw Error(rpc::INVALID_PARAMS, what + ": rtmp/rtmps carries h264 only (enhanced RTMP is not wired)");
		s.rung->sinks.push_back(s.id);
		defs.push_back(std::move(d));
	}
	// -- A0 gate: real targets only when the host was started with --allow-live (checked after the shape checks).
	for (auto &d : defs)
		if (d.s->live_target && !allow_live_)
			throw Error(rpc::FORBIDDEN, "sink " + d.s->id +
							    ": real (non-loopback) targets are refused; the host must be started with "
							    "--allow-live (after the user's Start stream click)");
	for (auto &d : defs) {
		Sink &s = *d.s;
		if (!s.key_ref.empty()) {
			s.key_present = streamkeys::check(s.key_ref) == streamkeys::Read::Ok;
			if (!s.key_present)
				warnings.push_back("sink " + s.id + ": no usable stream key in Credential Manager target " + s.key_ref);
		}
		if (!s.url_ref.empty()) {
			s.url_present = check_url_ref(s.url_ref, s.transport);
			if (!s.url_present)
				warnings.push_back("sink " + s.id + ": no usable " + s.transport + " ingest URL in Credential Manager target " +
						   s.url_ref);
		}
	}
	for (auto &r : new_rungs)
		if (r->sinks.empty())
			warnings.push_back("rung " + r->id + " has no sinks (not created)");

	// -- NVENC sessions: probed now, never assumed (CLAUDE.md). One session per NVENC rung that has sinks.
	int need = 0;
	for (auto &r : new_rungs)
		if (is_nvenc(r->encoder_id) && !r->sinks.empty())
			need++;
	release_graph();
	// D413: the clean gameplay track needs one more session next to these; it is probed in the same run (all at once,
	// as they would run together) but its shortfall never refuses the graph: the clean track is then skipped.
	bool clean_try = false;
	if (clean_cfg_.on)
		for (auto &d : defs)
			if (d.s->kind == "record" && d.s->rung && d.s->rung->canvas == "H")
				clean_try = true;
	int clean_free = 0;
	bool clean_nvenc = false;
	if (need > 0) {
		json::Value pr = probe_locked("h264", need + (clean_try ? 1 : 0));
		last_probe_ = pr;
		const json::Value *st = pr.find("started");
		int started = st ? (int)st->as_int() : 0;
		if (started < need) {
			config_ = json::Value();
			Error e(rpc::CONFLICT, "NVENC sessions available: " + std::to_string(started) + ", needed: " +
						       std::to_string(need) + " (see encoders.probe)");
			throw e;
		}
		const json::Value *av = pr.find("available");
		clean_nvenc = av && av->is_bool() && av->as_bool();
		clean_free = started - need;
	} else if (clean_try) {
		try { // no NVENC rung in the plan: the clean track alone needs one session
			json::Value pr = probe_locked("h264", 1);
			last_probe_ = pr;
			const json::Value *av = pr.find("available");
			const json::Value *st = pr.find("started");
			clean_nvenc = av && av->is_bool() && av->as_bool();
			clean_free = st ? (int)st->as_int() : 0;
		} catch (const std::exception &e) {
			hlog::warn("clean gameplay: session probe failed: %s", e.what());
		}
	}

	// -- create: shared AAC, one encoder per rung, one output per sink
	try {
		obs_data_t *as = obs_data_create();
		obs_data_set_int(as, "bitrate", a_kbps);
		obs_encoder_t *aac = obs_audio_encoder_create("ffmpeg_aac", "ujw:enc:audio", as, 0, nullptr);
		obs_data_release(as);
		if (!aac)
			throw Error(rpc::INTERNAL, "could not create the AAC encoder");
		obs_encoder_set_audio(aac, obs_get_audio());
		{
			std::lock_guard<std::mutex> l(m_);
			aac_ = aac;
			audio_kbps_ = a_kbps;
		}
		for (size_t i = 0; i < new_rungs.size(); i++) {
			Rung &r = *new_rungs[i];
			if (r.sinks.empty())
				continue;
			const json::Value &o = rung_opts[i];
			bool nv = is_nvenc(r.encoder_id);
			obs_data_t *es = obs_data_create();
			std::string rc = r.rc;
			if (!nv)
				rc = r.rc == "cqp" ? "CRF" : r.rc == "vbr" ? "VBR" : "CBR";
			obs_data_set_string(es, "rate_control", rc.c_str());
			obs_data_set_int(es, "bitrate", r.bitrate);
			if (r.rc == "vbr")
				obs_data_set_int(es, "max_bitrate", r.bitrate);
			obs_data_set_int(es, "keyint_sec", (int64_t)r.gop);
			auto s_opt = [&](const char *k, const char *def) {
				const json::Value *v = o.find(k);
				obs_data_set_string(es, k, v ? v->as_string().c_str() : def);
			};
			if (nv) {
				s_opt("preset", "p5");
				s_opt("tune", "hq");
				s_opt("profile", r.codec == "h264" ? "high" : "main");
				s_opt("multipass", "disabled"); // D454: one pass on live rungs (qres cost encode time per frame)
				obs_data_set_int(es, "bf", o.find("bf") ? o.find("bf")->as_int() : 2);
				if (const json::Value *la = o.find("lookahead"))
					obs_data_set_bool(es, "lookahead", la->as_bool());
				// D486: Psycho Visual Tuning, set only when the plan names it. obs-nvenc 32.1.2 reads
				// "adaptive_quantization" (nvenc-properties.c; "psycho_aq" is the old jim_nvenc name, nvenc-compat.c)
				if (const json::Value *pv = o.find("psychoVisual"))
					obs_data_set_bool(es, "adaptive_quantization", pv->as_bool());
			} else {
				s_opt("preset", "veryfast");
				s_opt("profile", "high");
				if (const json::Value *t = o.find("tune"))
					obs_data_set_string(es, "tune", t->as_string().c_str());
				if (const json::Value *bf = o.find("bf"))
					obs_data_set_string(es, "x264opts", ("bframes=" + std::to_string(bf->as_int())).c_str());
			}
			std::string name = "ujw:enc:" + r.id;
			r.enc = obs_video_encoder_create(r.encoder_id.c_str(), name.c_str(), es, nullptr);
			obs_data_release(es);
			if (!r.enc)
				throw Error(rpc::INTERNAL, "rung " + r.id + ": could not create " + r.encoder_id);
			uint32_t cw = 0, ch = 0, cfps = 0;
			studio_.canvas_size(r.canvas, cw, ch, cfps);
			if (r.w != cw || r.h != ch) {
				obs_encoder_set_scaled_size(r.enc, r.w, r.h);
				obs_encoder_set_gpu_scale_type(r.enc, OBS_SCALE_LANCZOS);
			}
			if (r.fps != cfps)
				obs_encoder_set_frame_rate_divisor(r.enc, cfps / r.fps);
			obs_encoder_set_video(r.enc, studio_.canvas_video(r.canvas));
		}
		for (auto &d : defs) {
			Sink &s = *d.s;
			obs_data_t *os = obs_data_create();
			const char *type = nullptr;
			if (s.transport == "rtmp" || s.transport == "rtmps") {
				type = "rtmp_output";
				obs_data_set_int(os, "drop_threshold_ms", pol.drop_threshold_ms);
				obs_data_set_int(os, "pframe_drop_threshold_ms", pol.pframe_drop_threshold_ms);
				// D485 review: a graceful stop flushes what is buffered. The drop thresholds bound that buffer (libobs
				// drops frames past them), so a flush on a working link needs at most about that long: 0.58 s on the
				// loopback on 2026-12-05 with the 900 ms default. libobs's default is 30 s: a stalled stop ran that
				// long, and every start sharing its encoders waited for it in settle_shared_encoders up to the 3 s cap,
				// holding op_m_ (user clicks, supervisor retries). Now: the P-frame threshold rounded up, plus 2 s (3 s by
				// default, up to 12 s with the 10 s maximum threshold).
				obs_data_set_int(os, "max_shutdown_time_sec", (pol.pframe_drop_threshold_ms + 999) / 1000 + 2);
			} else if (s.transport == "srt") {
				type = "ffmpeg_mpegts_muxer";
			} else {
				type = "ffmpeg_muxer";
				obs_data_set_string(os, "path", "");
				obs_data_set_string(os, "muxer_settings", "");
			}
			std::string name = "ujw:out:" + s.id;
			s.out = obs_output_create(type, name.c_str(), os, nullptr);
			obs_data_release(os);
			if (!s.out)
				throw Error(rpc::INTERNAL, "sink " + s.id + ": could not create " + type);
			if (s.kind == "stream") {
				// Settings hold target names only (key_ref/url_ref), never a key: see the service comment above.
				obs_data_t *ss = obs_data_create();
				obs_data_set_string(ss, "protocol",
						    s.transport == "srt" ? "SRT" : s.transport == "rtmps" ? "RTMPS" : "RTMP");
				obs_data_set_string(ss, "server", s.url.c_str());
				obs_data_set_string(ss, "stream", s.stream_name.c_str());
				obs_data_set_string(ss, "key_ref", s.key_ref.c_str());
				obs_data_set_string(ss, "url_ref", s.url_ref.c_str());
				obs_data_set_bool(ss, "bandwidth_test", s.bandwidth_test); // a flag only, never the suffixed key
				std::string sname = "ujw:svc:" + s.id;
				s.svc = obs_service_create_private(s.live_target ? "ujwalam_live" : "ujwalam_loopback",
								   sname.c_str(), ss);
				obs_data_release(ss);
				if (!s.svc)
					throw Error(rpc::INTERNAL, "sink " + s.id + ": could not create the delivery service");
				obs_output_set_service(s.out, s.svc);
				obs_output_set_reconnect_settings(s.out, 0, 0); // the host supervisor owns retries
			}
			obs_output_set_video_encoder(s.out, s.rung->enc);
			obs_output_set_audio_encoder(s.out, aac, 0);
			signal_handler_t *sh = obs_output_get_signal_handler(s.out);
			signal_handler_connect(sh, "start", on_sink_start, &s);
			signal_handler_connect(sh, "stop", on_sink_stop, &s);
		}
	} catch (...) {
		// Partially built: hand everything to the graph so release_graph frees it, then release.
		{
			std::lock_guard<std::mutex> l(m_);
			for (auto &r : new_rungs)
				rungs_.push_back(std::move(r));
			for (auto &d : defs)
				sinks_.push_back(std::move(d.s));
		}
		release_graph();
		throw;
	}
	{
		std::lock_guard<std::mutex> l(m_);
		policy_ = pol;
		for (auto &r : new_rungs)
			rungs_.push_back(std::move(r));
		for (auto &d : defs)
			sinks_.push_back(std::move(d.s));
	}
	config_ = params;
	configured_at_ = hlog::utc_now();
	{
		std::lock_guard<std::mutex> l(m_);
		clean_pending_ = false;
	}
	if (clean_test_started_ >= 0) { // test hooks: the decision with a given probe answer
		clean_nvenc = clean_test_available_;
		clean_free = clean_test_started_ - need;
	}
	if (clean_try)
		clean_build_locked(clean_free, clean_nvenc); // never throws: a clean track that fails is skipped
	else
		clean_skip_locked(clean_cfg_.on ? "no H recording is set up in this output plan" : "");
	hlog::info("outputs configured: %zu rungs, %zu sinks, audio %u kbps", rungs_.size(), sinks_.size(), a_kbps);
	json::Value r = status();
	json::Value w = json::Value::array();
	for (auto &s : warnings)
		w.push(s);
	{
		std::lock_guard<std::mutex> l(m_);
		if (clean_state_ == "skipped")
			w.push("clean gameplay recording skipped: " + clean_reason_);
	}
	r.set("warnings", std::move(w));
	return r;
}

// ---- start / stop ----------------------------------------------------------------------------------------

std::vector<Outputs::Sink *> Outputs::select(const std::vector<std::string> &ids, const std::string &kind)
{
	std::vector<Sink *> out;
	if (ids.empty()) {
		for (auto &s : sinks_)
			if (kind.empty() || s->kind == kind)
				out.push_back(s.get());
		return out;
	}
	for (auto &id : ids) {
		Sink *s = find(id);
		if (!s && id == kCleanSink)
			continue; // D413 review H1: the clean track may be skipped in this graph (a resume after a restart names it)
		if (!s)
			throw Error(rpc::INVALID_PARAMS, "unknown sink " + json::Value(id.substr(0, 64)).dump());
		if (!kind.empty() && s->kind != kind)
			throw Error(rpc::INVALID_PARAMS, "sink " + id + " is not a " + kind + " sink");
		out.push_back(s);
	}
	return out;
}

// D413: the clean track goes with its H recording: when the H record sink is selected, the clean sink is selected too
// (start: it is started right after it, start_pair; stop: stopped with it). A clean sink selected alone stays in the
// selection; its start refuses (it never records alone or later than its H recording).
static void add_clean(std::vector<Outputs::Sink *> &sel, const std::vector<std::unique_ptr<Outputs::Sink>> &all)
{
	for (auto &c : all) {
		if (!c->clean)
			continue;
		bool follow = false;
		for (Outputs::Sink *s : sel)
			follow = follow || s->id == c->follow;
		if (!follow)
			continue;
		sel.erase(std::remove(sel.begin(), sel.end(), c.get()), sel.end());
		sel.push_back(c.get());
	}
}

void Outputs::start_sink(Sink &s)
{
	// D413: the clean track starts only with its H recording (start_pair checked the card and gave the file stamp).
	// Otherwise it is not started (outputs.status clean.run "skipped" with the reason); nothing else changes.
	std::string clean_no;
	if (s.clean) {
		std::lock_guard<std::mutex> l(m_);
		if (s.preset_stamp.empty())
			clean_no = "it starts only together with the H recording";
	}
	{
		std::lock_guard<std::mutex> l(m_);
		if (!s.want) {
			s.preset_stamp.clear();
			return;
		}
		if (!clean_no.empty()) {
			s.preset_stamp.clear();
			set_want(s, false);
			s.state = SinkState::Stopped;
			sync_hold(s);
			s.last_change_ms = now_ms();
			clean_run_reason_ = clean_no;
			if (clean_no == kCleanPausedLive) { // D488 b review L-b: a pause by choice, not a failure
				clean_run_ = "paused";
				hlog::info("sink %s %s", s.id.c_str(), clean_no.c_str());
				return;
			}
			s.last_error = "clean gameplay recording not started: " + clean_no;
			clean_run_ = "skipped";
			hlog::warn("sink %s not started: %s", s.id.c_str(), clean_no.c_str());
			return;
		}
		s.state = SinkState::Starting;
		sync_hold(s);
		s.attempts++;
		s.last_change_ms = now_ms();
		if (s.kind == "record") {
			s.stamp = s.preset_stamp.empty() ? stamp() : s.preset_stamp;
			s.preset_stamp.clear();
			s.first_tries.store(0, std::memory_order_relaxed);
			s.first_seen.store(false, std::memory_order_release); // a new file: its first packet is timed again
			s.path = (fs::u8path(rec_dir_) / fs::u8path(s.file_base + "-" + s.stamp + "." + s.file_ext))
					 .generic_u8string();
		}
	}
	if (s.kind == "record") {
		obs_data_t *os = obs_data_create();
		obs_data_set_string(os, "path", s.path.c_str());
		obs_data_set_string(os, "muxer_settings", "");
		obs_output_update(s.out, os);
		obs_data_release(os);
	}
	// Keyed sinks: the key (and a per-account URL) must be in Credential Manager now. Missing is not retried: the
	// user has to store it (the message names the target and the command, never a value).
	std::string missing;
	if (s.live_target && !allow_live_)
		missing = "real targets need the host started with --allow-live";
	bool kp = s.key_ref.empty() || streamkeys::check(s.key_ref) == streamkeys::Read::Ok;
	bool up = s.url_ref.empty() || check_url_ref(s.url_ref, s.transport);
	if (missing.empty() && !kp)
		missing = "no usable stream key in Windows Credential Manager target " + s.key_ref +
			  " (store it: node services/event-core/cli.mjs credential set --target " + s.key_ref + ")";
	if (missing.empty() && !up)
		missing = "no usable " + s.transport + " ingest URL in Windows Credential Manager target " + s.url_ref +
			  " (store it: node services/event-core/cli.mjs credential set --target " + s.url_ref + ")";
	{
		std::lock_guard<std::mutex> l(m_);
		if (!s.key_ref.empty())
			s.key_present = kp;
		if (!s.url_ref.empty())
			s.url_present = up;
		if (!missing.empty()) {
			set_want(s, false);
			s.state = SinkState::Failed;
			sync_hold(s);
			s.last_error = missing;
			s.last_change_ms = now_ms();
			hlog::warn("sink %s not started: %s", s.id.c_str(), missing.c_str());
			return;
		}
	}
	// D485: never while a sibling still lets go of a shared encoder. Past the cap a stream goes to the retry path (the
	// supervisor starts it again after the backoff; op_m_ is let go in between, so user clicks are not held up again);
	// a recording starts anyway (its file begins with the user's click; on_start catches a lost encoder).
	if (!settle_shared_encoders(s.out, "sink " + s.id) && s.kind == "stream") {
		std::lock_guard<std::mutex> l(m_);
		if (s.state == SinkState::Starting && s.want) {
			s.last_error = "a shared encoder was still being released by another output";
			schedule_retry_locked(s, now_ms());
		} else if (s.state == SinkState::Starting) { // let go of meanwhile: never left in Starting
			s.state = SinkState::Stopped;
			sync_hold(s);
			s.last_change_ms = now_ms();
		}
		return;
	}
	bool ok = obs_output_start(s.out); // MU2: the sink holds the Listen gate since it was wanted (set_want)
	if (ok)
		return;
	wipe_sink_secrets(s); // no connect thread was started
	const char *e = obs_output_get_last_error(s.out);
	std::lock_guard<std::mutex> l(m_);
	if (s.state != SinkState::Starting)
		return; // a stop signal already handled it
	s.last_error = e && *e ? e : "start failed";
	if (s.kind == "record") {
		set_want(s, false);
		s.state = s.clean ? SinkState::Stopped : SinkState::Failed; // D413: the clean track has its own state
		sync_hold(s);
		if (s.clean) {
			clean_run_ = "failed";
			clean_run_reason_ = "it did not start: " + s.last_error;
		}
		hlog::warn("record sink %s did not start", s.id.c_str());
	} else {
		hlog::warn("sink %s did not start", s.id.c_str());
		schedule_retry_locked(s, now_ms());
	}
}

// D413: the H recording, then its clean gameplay track with the same file stamp, only when the H recording started and
// the clean track may start (clean_may_start_locked: switched on, not shed, disk, the card's current source,
// connected). The two files' time bases are measured from their first packets (on_sink_packet, clean_watch).
void Outputs::start_pair(Sink &h, Sink &g)
{
	std::string no;
	bool busy = false;
	bool go = clean_may_start_locked(no, &busy);
	clean_retry_until_ = 0;
	{
		std::lock_guard<std::mutex> l(m_);
		if (go && (g.want || g.state == SinkState::Live || g.state == SinkState::Starting ||
			   g.state == SinkState::Stopping)) {
			go = false; // still running from before (a stop on its way): left alone
			no = "the previous clean recording is still stopping";
		}
		h.preset_stamp = stamp();
		if (!go) {
			clean_run_ = no == kCleanPausedLive ? "paused" : "skipped";
			clean_run_reason_ = no;
			if (no != kCleanPausedLive && !g.want && g.state != SinkState::Live && g.state != SinkState::Starting &&
			    g.state != SinkState::Stopping)
				g.last_error = "clean gameplay recording not started: " + no;
		}
	}
	if (!go && no == kCleanPausedLive) // D488 b review L-b: a pause by choice is no warning
		hlog::info("clean gameplay recording %s; the H recording starts as usual", no.c_str());
	else if (!go)
		hlog::warn("clean gameplay recording not started: %s (the H recording starts as usual)", no.c_str());
	start_sink(h);
	if (!go) {
		if (busy && no != "the previous clean recording is still stopping") {
			// third review 2: tried again by the supervisor while H records (the sync file takes the later start)
			clean_retry_until_ = now_ms() + kCleanRetryMs;
			std::lock_guard<std::mutex> l(m_);
			clean_run_reason_ = "the studio was busy at the start: trying again";
			sup_cv_.notify_all();
		}
		return;
	}
	clean_start_follow_locked(h, g);
}

void Outputs::clean_start_follow_locked(Sink &h, Sink &g)
{
	{
		std::lock_guard<std::mutex> l(m_);
		if (!(h.state == SinkState::Starting || h.state == SinkState::Live)) {
			clean_run_ = "skipped";
			clean_run_reason_ = "the H recording did not start";
			return;
		}
		set_want(g, true);
		g.fails = 0;
		g.stop_pending = false;
		g.preset_stamp = h.stamp;
		clean_sync_done_ = false;
		clean_sync_file_.clear();
		clean_offset_s_ = 0;
	}
	clean_load_.clear();
	start_sink(g);
}

json::Value Outputs::start(const std::vector<std::string> &ids, const std::string &kind, bool bandwidth_test)
{
	OpLock op(*this); // second review N2 / third review 3: a clean set-up probe holding op_m_ stops early for this start
	if (sinks_.empty())
		throw Error(rpc::CONFLICT, "outputs are not configured (outputs.configure)");
	std::vector<Sink *> sel = select(ids, kind);
	if (sel.empty())
		throw Error(rpc::CONFLICT, "no " + (kind.empty() ? std::string("") : kind + " ") + "sinks are configured");
	if (bandwidth_test) {
		// D486 Twitch speed test (the user's click only): keyed Twitch stream sinks alone, while nothing streams.
		// Twitch takes the stream and shows it to no viewer (?bandwidthtest=true on the key at connect).
		if (kind != "stream" || ids.empty())
			throw Error(rpc::INVALID_PARAMS, "bandwidthTest needs stream.start with the Twitch sink ids");
		for (Sink *s : sel)
			if (s->kind != "stream" || s->platform != "twitch" || s->key_ref.empty())
				throw Error(rpc::CONFLICT, "a Twitch speed test runs on a Twitch output with a stream key only (" + s->id + ")");
		if (live())
			throw Error(rpc::CONFLICT, "a Twitch speed test runs only while nothing streams");
	} else {
		// D486 review H: a normal start never joins a running speed test (it would skip that sink as already
		// running and leave it in test mode on air). The studio ends the test first (stream-preset-routes.mjs
		// yieldToGoLive); this refusal is the guard if that did not happen. Nothing is started.
		std::lock_guard<std::mutex> l(m_);
		for (Sink *s : sel)
			if (s->bw_run && (s->want || s->state == SinkState::Starting || s->state == SinkState::Live ||
					  s->state == SinkState::Retrying || s->state == SinkState::Stopping))
				throw Error(rpc::CONFLICT, "the Twitch speed test is still running on " + s->id +
							   ": it must end before a normal start");
	}
	add_clean(sel, sinks_);
	// D488 b: a stream started in this call counts as streaming for the clean track, whatever the start order
	clean_start_streaming_ = false;
	for (Sink *s : sel)
		if (s->kind == "stream")
			clean_start_streaming_ = true;
	struct StreamingReset {
		bool &f;
		~StreamingReset() { f = false; }
	} streaming_reset{clean_start_streaming_};
	Sink *co = nullptr; // D413: the clean sink started together with its H record sink (start_pair)
	for (Sink *c : sel)
		for (Sink *f : sel)
			if (c->clean && f->id == c->follow)
				co = c;
	for (Sink *s : sel) {
		if (s == co)
			continue; // started with its H recording below
		{
			std::lock_guard<std::mutex> l(m_);
			if (s->want || s->state == SinkState::Live || s->state == SinkState::Starting ||
			    s->state == SinkState::Stopping)
				continue; // already running or on its way
			set_want(*s, true);
			s->fails = 0;
			s->stop_pending = false;
			s->bw_run = s->kind == "stream" && (s->bandwidth_test || bandwidth_test);
		}
		if (s->kind == "stream" && s->svc) {
			// D486: decided at each start, so a normal start after a speed test is never a test (and never the reverse)
			obs_data_t *ss = obs_service_get_settings(s->svc);
			obs_data_set_bool(ss, "bandwidth_test", s->bw_run); // a flag only, never the suffixed key
			obs_service_update(s->svc, ss);
			obs_data_release(ss);
		}
		if (co && s->id == co->follow)
			start_pair(*s, *co);
		else
			start_sink(*s);
	}
	replay_sync_locked(); // on-air-only replay buffer: starts with the first wanted stream or recording
	json::Value r = json::Value::object();
	json::Value a = json::Value::array();
	{
		std::lock_guard<std::mutex> l(m_);
		for (Sink *s : sel)
			a.push(sink_json(*s));
	}
	r.set("sinks", std::move(a));
	return r;
}

json::Value Outputs::stop(const std::vector<std::string> &ids, const std::string &kind)
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	std::vector<Sink *> sel = select(ids, kind);
	add_clean(sel, sinks_); // D413: the clean track stops with its H recording
	for (Sink *s : sel) {
		bool call_stop = false;
		{
			std::lock_guard<std::mutex> l(m_);
			set_want(*s, false);
			if (s->state == SinkState::Live) {
				s->state = SinkState::Stopping;
				sync_hold(*s);
				// D485 review: one that started without an encoder is force-stopped by the supervisor (stop_pending
				// is set); a graceful stop here would wait for packets that never come
				call_stop = !s->encoder_lost;
			} else if (s->state == SinkState::Retrying || s->state == SinkState::Idle) {
				s->state = SinkState::Stopped;
				sync_hold(*s);
			}
			// Starting: still connecting. It ends in a stop signal (connect failed) or a start signal, after which
			// the supervisor stops it (stop_pending).
			s->last_change_ms = now_ms();
			update_clocks_locked(s->last_change_ms);
		}
		if (call_stop)
			obs_output_stop(s->out);
	}
	replay_sync_locked(); // on-air-only replay buffer: stops when the last stream or recording ends
	json::Value r = json::Value::object();
	json::Value a = json::Value::array();
	{
		std::lock_guard<std::mutex> l(m_);
		for (Sink *s : sel)
			a.push(sink_json(*s));
	}
	r.set("sinks", std::move(a));
	return r;
}

void Outputs::stop_all(int wait_ms)
{
	try {
		stop({}, "");
	} catch (...) {
	}
	int64_t until = now_ms() + wait_ms;
	for (;;) {
		bool busy = false;
		{
			std::lock_guard<std::mutex> l(m_);
			for (auto &s : sinks_)
				if (obs_output_active(s->out) || s->state == SinkState::Starting ||
				    s->state == SinkState::Stopping)
					busy = true;
		}
		if (!busy || now_ms() >= until)
			break;
		Sleep(50);
	}
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	for (auto &s : sinks_) {
		if (s->out && obs_output_active(s->out)) {
			hlog::warn("sink %s did not stop in %d ms; forcing", s->id.c_str(), wait_ms);
			obs_output_force_stop(s->out);
		}
	}
}

// ---- status ----------------------------------------------------------------------------------------------

json::Value Outputs::sink_json(const Sink &s) const
{
	int64_t now = now_ms();
	json::Value o = json::Value::object();
	o.set("id", s.id);
	o.set("kind", s.kind);
	o.set("platform", s.platform);
	o.set("proto", s.proto);
	o.set("transport", s.transport);
	o.set("rung", s.rung_id);
	o.set("priority", s.priority);
	if (s.kind == "stream") {
		// Never a key: a keyed loopback path shows the app only; a per-account URL (urlRef) is not shown.
		if (s.live_target)
			o.set("url", s.url_ref.empty() ? json::Value(s.url) : json::Value());
		else if (s.transport == "rtmp")
			o.set("url", s.key_ref.empty() ? s.url + "/" + s.stream_name : s.url + "/");
		else
			o.set("url", s.url);
		o.set("target", s.live_target ? "live" : "loopback");
		o.set("keyRef", s.key_ref.empty() ? json::Value() : json::Value(s.key_ref));
		o.set("keyPresent", s.key_ref.empty() ? json::Value() : json::Value(s.key_present));
		o.set("bandwidthTest", s.bw_run || s.bandwidth_test);
		if (!s.url_ref.empty()) {
			o.set("urlRef", s.url_ref);
			o.set("urlPresent", s.url_present);
		}
	} else {
		o.set("path", s.path.empty() ? json::Value() : json::Value(s.path));
		o.set("container", s.file_ext);
		if (s.clean) { // D413: the clean gameplay track and the H recording it goes with
			o.set("clean", true);
			o.set("follows", s.follow);
		}
	}
	o.set("state", state_name(s.state));
	o.set("attempts", s.attempts);
	o.set("retries", s.retries);
	o.set("consecutiveFailures", s.fails);
	o.set("lastCode", s.last_code);
	o.set("lastError", s.last_error.empty() ? json::Value() : json::Value(s.last_error));
	o.set("nextRetryInMs", s.state == SinkState::Retrying ? json::Value(std::max<int64_t>(0, s.next_retry_ms - now))
							       : json::Value());
	o.set("liveForMs", s.live_since_ms ? json::Value(now - s.live_since_ms) : json::Value());
	if (s.out) {
		uint64_t bytes = obs_output_get_total_bytes(s.out);
		o.set("active", obs_output_active(s.out));
		o.set("totalFrames", obs_output_get_total_frames(s.out));
		o.set("droppedFrames", obs_output_get_frames_dropped(s.out));
		o.set("bytes", bytes);
		// Lost frames that never reach this output (live-test guard; cumulative, not reset per sink start):
		// encoder-skipped = the skipped-frame counter of the root video the sink's rung encodes from (libobs counts
		// frames the encoder could not take, including NVENC texture-encode skips, on the canvas root video); render-
		// lagged = compositor frames that missed their slot (host-wide).
		video_t *ev = s.rung && s.rung->enc ? obs_encoder_video(s.rung->enc) : nullptr;
		o.set("encoderSkippedFrames", ev ? json::Value((uint64_t)video_output_get_skipped_frames(ev)) : json::Value());
		o.set("encoderTotalFrames", ev ? json::Value((uint64_t)video_output_get_total_frames(ev)) : json::Value());
		o.set("renderLaggedFrames", (uint64_t)obs_get_lagged_frames());
		o.set("renderTotalFrames", (uint64_t)obs_get_total_frames());
		if (s.kind == "stream") {
			o.set("congestion", (double)obs_output_get_congestion(s.out));
			o.set("connectTimeMs", obs_output_get_connect_time_ms(s.out));
		}
		// Bitrate over the time since the previous status call (min 1 s window).
		if (s.state == SinkState::Live) {
			if (s.sample_ms && now - s.sample_ms >= 1000 && bytes >= s.sample_bytes) {
				s.kbps = (double)(bytes - s.sample_bytes) * 8.0 / (double)(now - s.sample_ms);
				s.sample_bytes = bytes;
				s.sample_ms = now;
			} else if (!s.sample_ms) {
				s.sample_bytes = bytes;
				s.sample_ms = now;
			}
			o.set("kbps", s.kbps);
		}
	}
	return o;
}

json::Value Outputs::status() const
{
	std::lock_guard<std::mutex> l(m_);
	json::Value r = json::Value::object();
	r.set("configured", !sinks_.empty());
	r.set("allowLive", allow_live_);
	r.set("twitchBandwidthTest", twitch_bw_test_);
	r.set("configuredAt", configured_at_.empty() ? json::Value() : json::Value(configured_at_));
	json::Value rungs = json::Value::array();
	for (auto &rp : rungs_) {
		const Rung &x = *rp;
		json::Value o = json::Value::object();
		o.set("id", x.id);
		o.set("canvas", x.canvas);
		o.set("codec", x.codec);
		o.set("encoderId", x.encoder_id);
		o.set("rc", x.rc);
		o.set("w", x.w);
		o.set("h", x.h);
		o.set("fps", x.fps);
		o.set("bitrate", x.bitrate);
		o.set("gopSec", x.gop);
		o.set("created", x.enc != nullptr);
		o.set("active", x.enc ? obs_encoder_active(x.enc) : false);
		// Scaled on the GPU from the canvas (O2: the Multi rung from a larger H canvas), never a decode.
		o.set("scaled", x.enc ? obs_encoder_scaling_enabled(x.enc) : false);
		o.set("gpuScaled", x.enc ? obs_encoder_gpu_scaling_enabled(x.enc) : false);
		o.set("encodeW", x.enc ? obs_encoder_get_width(x.enc) : 0u);
		o.set("encodeH", x.enc ? obs_encoder_get_height(x.enc) : 0u);
		if (x.enc) {
			// D486 review: the encoder's own settings read back from libobs (tests prove the plan reached it)
			obs_data_t *es = obs_encoder_get_settings(x.enc);
			json::Value st = json::Value::object();
			for (const char *k : {"preset", "tune", "profile", "multipass", "rate_control"})
				if (obs_data_has_user_value(es, k))
					st.set(k, std::string(obs_data_get_string(es, k)));
			for (const char *k : {"bf", "bitrate", "keyint_sec"})
				if (obs_data_has_user_value(es, k))
					st.set(k, (int64_t)obs_data_get_int(es, k));
			for (const char *k : {"lookahead", "adaptive_quantization"})
				if (obs_data_has_user_value(es, k))
					st.set(k, obs_data_get_bool(es, k));
			obs_data_release(es);
			o.set("settings", std::move(st));
		}
		json::Value sk = json::Value::array();
		for (auto &id : x.sinks)
			sk.push(id);
		o.set("sinks", std::move(sk));
		rungs.push(std::move(o));
	}
	r.set("rungs", std::move(rungs));
	json::Value audio = json::Value::object();
	audio.set("encoderId", aac_ ? json::Value("ffmpeg_aac") : json::Value());
	audio.set("bitrate", audio_kbps_);
	audio.set("sampleRate", obsrt::sample_rate());
	audio.set("encoders", aac_ ? 1 : 0);
	audio.set("active", aac_ ? obs_encoder_active(aac_) : false);
	r.set("audio", std::move(audio));
	json::Value sinks = json::Value::array();
	for (auto &s : sinks_)
		sinks.push(sink_json(*s));
	r.set("sinks", std::move(sinks));
	r.set("clean", clean_json_locked());
	r.set("probe", last_probe_);
	json::Value pol = json::Value::object();
	pol.set("dropThresholdMs", policy_.drop_threshold_ms);
	pol.set("pframeDropThresholdMs", policy_.pframe_drop_threshold_ms);
	pol.set("retryBaseMs", policy_.retry_base_ms);
	pol.set("retryCapMs", policy_.retry_cap_ms);
	pol.set("retryMax", policy_.retry_max);
	pol.set("retryResetLiveMs", policy_.retry_reset_live_ms);
	r.set("policy", std::move(pol));
	return r;
}

// ---- NVENC session probe ---------------------------------------------------------------------------------
// Opens up to `max` NVENC encoders (each its own session) on the H canvas (fastest preset) inside replay_buffer
// outputs (memory only, nothing is written) and counts how many start. Compared with NVML's session count.

json::Value Outputs::probe_sessions(const std::string &codec, int max)
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	if (!idle_soon(3000))
		throw Error(rpc::CONFLICT, "outputs are active; the probe would compete for sessions");
	json::Value r = probe_locked(codec, max);
	last_probe_ = r;
	return r;
}

json::Value Outputs::probe_locked(const std::string &codec, int max, const std::function<bool()> &cancel)
{
	one_of(codec, {"h264", "hevc", "av1"}, "probe codec");
	if (max < 1 || max > 32)
		throw Error(rpc::INVALID_PARAMS, "probe max must be 1..32");
	std::string id = nvenc_id(codec);
	json::Value r = json::Value::object();
	r.set("codec", codec);
	r.set("encoderId", id);
	r.set("requested", max);
	r.set("at", hlog::utc_now());
	if (!obsrt::has_encoder(id.c_str())) {
		r.set("available", false);
		r.set("started", 0);
		return r;
	}
	r.set("available", true);
	if (!obs_get_video())
		throw Error(rpc::CONFLICT, "no video (load a project first)");
	int64_t t0 = now_ms();
	int before = stats::encoder_sessions();
	obs_data_t *as = obs_data_create();
	obs_data_set_int(as, "bitrate", 64);
	obs_encoder_t *aac = obs_audio_encoder_create("ffmpeg_aac", "ujw:probe:audio", as, 0, nullptr);
	obs_data_release(as);
	obs_encoder_set_audio(aac, obs_get_audio());
	std::vector<std::pair<obs_encoder_t *, obs_output_t *>> made;
	int started = 0;
	std::string fail;
	bool cancelled = false;
	for (int i = 0; i < max; i++) {
		if (cancel && cancel()) {
			cancelled = true;
			fail = "cancelled: a start is waiting";
			break;
		}
		obs_data_t *es = obs_data_create();
		obs_data_set_string(es, "rate_control", "cbr");
		obs_data_set_int(es, "bitrate", 300);
		obs_data_set_int(es, "keyint_sec", 2);
		obs_data_set_string(es, "preset", "p1");
		obs_data_set_int(es, "bf", 0);
		std::string en = "ujw:probe:" + std::to_string(i);
		obs_encoder_t *e = obs_video_encoder_create(id.c_str(), en.c_str(), es, nullptr);
		obs_data_release(es);
		if (!e) {
			fail = "encoder create failed";
			break;
		}
		// Canvas size, no GPU scaling: a GPU-scaled encoder whose start fails (session limit) leaves its scaled
		// video mix behind in libobs 32.1.2 ("Number of remaining views: 1" at shutdown; evidence 2026-10-29).
		obs_encoder_set_video(e, obs_get_video());
		obs_data_t *os = obs_data_create();
		obs_data_set_int(os, "max_time_sec", 1);
		obs_data_set_int(os, "max_size_mb", 8);
		std::string on = "ujw:probe-out:" + std::to_string(i);
		obs_output_t *o = obs_output_create("replay_buffer", on.c_str(), os, nullptr);
		obs_data_release(os);
		if (!o) {
			obs_encoder_release(e);
			fail = "replay_buffer create failed";
			break;
		}
		obs_output_set_video_encoder(o, e);
		obs_output_set_audio_encoder(o, aac, 0);
		made.push_back({e, o});
		scene_music::Hold gate; // MU2: no Listen while the probe output starts (active afterwards)
		if (!obs_output_start(o)) {
			const char *le = obs_output_get_last_error(o);
			const char *ee = obs_encoder_get_last_error(e);
			fail = le && *le ? le : ee && *ee ? ee : "start failed";
			break;
		}
		started++;
	}
	const int hold = cancel && clean_test_probe_hold_ms_.load() > 0 ? clean_test_probe_hold_ms_.load() : 300;
	for (int t = 0; t < hold / 20 && !cancelled; t++) { // 300 ms with them all running; a waiting action cuts it short
		if (cancel && cancel())
			cancelled = true;
		else
			Sleep(20);
	}
	int during = stats::encoder_sessions();
	for (auto &m : made)
		if (obs_output_active(m.second)) {
			if (cancelled)
				obs_output_force_stop(m.second); // a start waits: no graceful replay-buffer stop
			else
				obs_output_stop(m.second);
		}
	int64_t until = now_ms() + 5000;
	for (auto &m : made) {
		while (obs_output_active(m.second) && now_ms() < until)
			Sleep(20);
		if (obs_output_active(m.second))
			obs_output_force_stop(m.second);
		obs_output_release(m.second);
		obs_encoder_release(m.first);
	}
	obs_encoder_release(aac);
	r.set("started", started);
	r.set("limitReached", !cancelled && started < max);
	r.set("cancelled", cancelled);
	r.set("firstFailure", fail.empty() ? json::Value() : json::Value(fail));
	r.set("nvmlSessionsBefore", before >= 0 ? json::Value(before) : json::Value());
	r.set("nvmlSessionsDuring", during >= 0 ? json::Value(during) : json::Value());
	r.set("durationMs", now_ms() - t0);
	hlog::info("nvenc probe %s: %d of %d started (nvml before %d, during %d)", codec.c_str(), started, max, before,
		   during);
	return r;
}

// ---- clean gameplay recording (D413; outputs.h header comment) ------------------------------------------------

void Outputs::set_clean_config(const CleanConfig &c)
{
	std::lock_guard<std::mutex> op(op_m_);
	std::lock_guard<std::mutex> l(m_);
	clean_cfg_ = c;
}

void Outputs::set_clean_test_probe(int started, bool available, int hold_ms)
{
	clean_test_probe_hold_ms_ = hold_ms;
	std::lock_guard<std::mutex> op(op_m_);
	clean_test_started_ = started;
	clean_test_available_ = available;
}

void Outputs::set_clean_test_load(uint64_t skipped, double free_gb, int disk_delay_ms, int busy, int disk_stuck_ms)
{
	disk_st_->stuck_ms = disk_stuck_ms;
	clean_test_skipped_ = skipped; // atomics (third review 1): no lock, and none of the readers' locks
	clean_test_free_gb_ = free_gb;
	disk_st_->delay_ms = disk_delay_ms;
	clean_test_busy_ = busy;
}

std::string Outputs::clean_file_base(const std::string &h_base)
{
	if (h_base.size() > 2 && h_base.compare(h_base.size() - 2, 2, "-h") == 0)
		return h_base.substr(0, h_base.size() - 2) + "-g";
	return h_base + "-g";
}

Outputs::Sink *Outputs::clean_sink()
{
	for (auto &s : sinks_)
		if (s->clean)
			return s.get();
	return nullptr;
}

json::Value Outputs::clean_json_locked() const
{
	json::Value o = json::Value::object();
	o.set("on", clean_cfg_.on);
	o.set("pauseWhileLive", clean_cfg_.pause_live);
	o.set("kbps", clean_cfg_.kbps);
	o.set("state", clean_state_);
	o.set("reason", clean_reason_.empty() ? json::Value() : json::Value(clean_reason_));
	o.set("layer", clean_layer_.empty() ? json::Value() : json::Value(clean_layer_));
	o.set("pending", clean_pending_);
	o.set("run", clean_run_);
	o.set("runReason", clean_run_reason_.empty() ? json::Value() : json::Value(clean_run_reason_));
	o.set("offsetSec", clean_sync_done_ ? json::Value(clean_offset_s_) : json::Value());
	o.set("syncFile", clean_sync_file_.empty() ? json::Value() : json::Value(clean_sync_file_));
	const double free_gb = clean_free_gb(); // second review N6 (GiB); third review 1: the last sample, no disk read
	o.set("freeGb", free_gb >= 0 ? json::Value(free_gb) : json::Value());
	o.set("minFreeGb", clean_cfg_.min_free_gb);
	const int64_t at = disk_st_->at_ms.load();
	o.set("freeGbAgeMs", at ? json::Value(now_ms() - at) : json::Value()); // how old the free-space sample is
	const Sink *cs = nullptr;
	for (auto &s : sinks_)
		if (s->clean)
			cs = s.get();
	o.set("sink", cs ? json::Value(cs->id) : json::Value());
	o.set("rung", cs ? json::Value(cs->rung_id) : json::Value());
	o.set("follows", cs ? json::Value(cs->follow) : json::Value());
	return o;
}

json::Value Outputs::clean_status() const
{
	std::lock_guard<std::mutex> l(m_);
	return clean_json_locked();
}

void Outputs::clean_skip_locked(const std::string &why)
{
	std::lock_guard<std::mutex> l(m_);
	clean_state_ = why.empty() ? "off" : "skipped";
	clean_reason_ = why;
	clean_layer_.clear();
	if (!why.empty())
		hlog::warn("clean gameplay recording skipped: %s (streams and recordings are not affected)", why.c_str());
}

int Outputs::nvenc_need_locked() const
{
	int n = 0;
	for (auto &r : rungs_)
		if (r->enc && is_nvenc(r->encoder_id) && r->canvas != "G")
			n++;
	return n;
}

// The capture-card source drawn on canvas G: swapped (a removed or re-added layer, review M1), or dropped (nullptr).
// The old source's "remove" signal is disconnected and our reference released, so its device is not held open.
void Outputs::clean_source_set_locked(obs_source_t *src, const std::string &layer)
{
	if (clean_item_) {
		// second review N1: our own reference (taken at obs_scene_add) keeps the item alive even when libobs already
		// pruned it from G's scene (its source was removed): remove is a no-op then, and the release frees it
		obs_sceneitem_remove(clean_item_);
		obs_sceneitem_release(clean_item_);
		clean_item_ = nullptr;
	}
	if (clean_src_) {
		signal_handler_disconnect(obs_source_get_signal_handler(clean_src_), "remove", on_clean_src_remove, this);
		obs_source_release(clean_src_);
		clean_src_ = nullptr;
	}
	clean_src_gone_ = false;
	{
		std::lock_guard<std::mutex> l(m_);
		clean_layer_ = src ? layer : std::string();
	}
	if (!src)
		return;
	clean_src_ = src;
	signal_handler_connect(obs_source_get_signal_handler(src), "remove", on_clean_src_remove, this);
	if (!clean_scene_)
		return;
	uint32_t cw = 0, ch = 0;
	if (clean_vc_) {
		struct obs_video_info ovi = {};
		obs_canvas_get_video_info(clean_vc_, &ovi);
		cw = ovi.base_width;
		ch = ovi.base_height;
	}
	obs_sceneitem_t *item = obs_scene_add(clean_scene_, src);
	if (!item)
		return;
	obs_sceneitem_addref(item); // second review N1: held until clean_source_set_locked lets it go
	// The whole capture frame, fitted inside the canvas and centred (a 16:9 card fills a 16:9 canvas exactly).
	obs_sceneitem_set_alignment(item, OBS_ALIGN_LEFT | OBS_ALIGN_TOP);
	struct vec2 pos;
	vec2_set(&pos, 0.0f, 0.0f);
	obs_sceneitem_set_pos(item, &pos);
	obs_sceneitem_set_bounds_type(item, OBS_BOUNDS_SCALE_INNER);
	struct vec2 b;
	vec2_set(&b, (float)cw, (float)ch);
	obs_sceneitem_set_bounds(item, &b);
	obs_sceneitem_set_bounds_alignment(item, 0);
	obs_sceneitem_set_visible(item, true);
	clean_item_ = item;
}

void Outputs::clean_view_release()
{
	if (clean_vc_)
		obs_canvas_set_channel(clean_vc_, 0, nullptr);
	clean_channel_ = false;
	clean_source_set_locked(nullptr, "");
	if (clean_scene_) {
		obs_source_remove(obs_scene_get_source(clean_scene_));
		obs_scene_release(clean_scene_);
		clean_scene_ = nullptr;
	}
	if (clean_vc_) {
		obs_canvas_remove(clean_vc_);
		obs_canvas_release(clean_vc_);
		clean_vc_ = nullptr;
	}
}

void Outputs::clean_release_locked()
{
	std::unique_ptr<Sink> cs;
	std::unique_ptr<Rung> cr;
	{
		std::lock_guard<std::mutex> l(m_);
		for (auto it = sinks_.begin(); it != sinks_.end(); ++it)
			if ((*it)->clean) {
				cs = std::move(*it);
				sinks_.erase(it);
				break;
			}
		for (auto it = rungs_.begin(); it != rungs_.end(); ++it)
			if ((*it)->canvas == "G") {
				cr = std::move(*it);
				rungs_.erase(it);
				break;
			}
	}
	if (cs) {
		if (Sink *h = find(cs->follow); h && h->out)
			obs_output_remove_packet_callback(h->out, on_sink_packet, h);
		cs->state = SinkState::Stopped;
		set_want(*cs, false);
		if (cs->out) {
			obs_output_remove_packet_callback(cs->out, on_sink_packet, cs.get());
			signal_handler_t *sh = obs_output_get_signal_handler(cs->out);
			signal_handler_disconnect(sh, "start", on_sink_start, cs.get());
			signal_handler_disconnect(sh, "stop", on_sink_stop, cs.get());
			if (obs_output_active(cs->out))
				obs_output_force_stop(cs->out);
			obs_output_release(cs->out);
		}
	}
	if (cr && cr->enc)
		obs_encoder_release(cr->enc);
	clean_view_release();
}

void Outputs::clean_build_locked(int free_sessions, bool nvenc)
{
	{
		std::lock_guard<std::mutex> l(m_);
		clean_run_ = "idle";
		clean_run_reason_.clear();
		clean_sync_done_ = false;
		clean_sync_file_.clear();
	}
	clean_shed_ = false;
	Sink *h = nullptr;
	for (auto &s : sinks_)
		if (!h && s->kind == "record" && !s->clean && s->rung && s->rung->canvas == "H")
			h = s.get();
	if (!h)
		return clean_skip_locked("no H recording is set up in this output plan");
	if (!aac_)
		return clean_skip_locked("the outputs have no audio encoder");
	if (!nvenc)
		return clean_skip_locked("NVENC is not available (the clean track never encodes on the CPU next to the game)");
	if (free_sessions < 1)
		return clean_skip_locked("no free NVENC session next to the stream and recording encoders (probed with one "
					 "more: see outputs.status probe)");
	for (auto &s : sinks_)
		if (s->id == kCleanSink)
			return clean_skip_locked(std::string("the output plan already has an output named ") + kCleanSink);
	for (auto &r : rungs_)
		if (r->id == kCleanRung)
			return clean_skip_locked(std::string("the output plan already has an encoder named ") + kCleanRung);
	const std::string gbase = clean_file_base(h->file_base);
	for (auto &s : sinks_) // review L2: its files would collide with another recording's
		if (s->kind == "record" && s->file_base == gbase)
			return clean_skip_locked("the output plan already records to files named " + gbase + "-<time>");
	std::string layer, why;
	obs_source_t *src = studio_.game_source_ref(layer, why);
	if (!src)
		return clean_skip_locked(why);
	uint32_t cw = 0, ch = 0, cfps = 0;
	const std::string enc_id = nvenc_id("h264");
	obs_encoder_t *enc = nullptr;
	obs_output_t *out = nullptr;
	try {
		if (!studio_.canvas_size("H", cw, ch, cfps)) {
			obs_source_release(src);
			throw std::runtime_error("the project has no H canvas");
		}
		struct obs_video_info ovi = {};
		obs_get_video_info(&ovi); // same graphics module/adapter/format as the main mix (as the V canvas)
		ovi.base_width = ovi.output_width = cw;
		ovi.base_height = ovi.output_height = ch;
		ovi.fps_num = cfps;
		ovi.fps_den = 1;
		// Review L4: canvas G exists while the clean track is set up (creating it at record start would add to the
		// start), but its channel holds the scene only while the clean recording runs (start_pair .. clean_watch), so
		// idle it draws nothing.
		clean_vc_ = obs_canvas_create("G", &ovi, ACTIVATE | EPHEMERAL); // no MIX_AUDIO: the main mix is the audio
		if (!clean_vc_ || !obs_canvas_has_video(clean_vc_)) {
			obs_source_release(src);
			throw std::runtime_error("canvas G could not be created");
		}
		clean_scene_ = obs_canvas_scene_create(clean_vc_, "ujw:G:clean");
		if (!clean_scene_) {
			obs_source_release(src);
			throw std::runtime_error("its scene could not be created");
		}
		clean_source_set_locked(src, layer); // takes our reference
		if (!clean_item_)
			throw std::runtime_error("the capture card could not be added to its scene");

		obs_data_t *es = obs_data_create();
		obs_data_set_string(es, "rate_control", "cbr"); // CBR: the disk use per hour is the bitrate (shown in Settings)
		obs_data_set_int(es, "bitrate", clean_cfg_.kbps);
		obs_data_set_int(es, "keyint_sec", 2);
		obs_data_set_string(es, "preset", "p4"); // lighter than the live rungs' p5: a local montage source
		obs_data_set_string(es, "tune", "hq");
		obs_data_set_string(es, "profile", "high");
		obs_data_set_string(es, "multipass", "disabled");
		obs_data_set_int(es, "bf", 2);
		obs_data_set_bool(es, "adaptive_quantization", false); // D488 f: Psycho Visual Tuning off, as on every rung
		enc = obs_video_encoder_create(enc_id.c_str(), "ujw:enc:clean", es, nullptr);
		obs_data_release(es);
		if (!enc)
			throw std::runtime_error("could not create " + enc_id);
		obs_encoder_set_video(enc, obs_canvas_get_video(clean_vc_));
		obs_data_t *os = obs_data_create();
		obs_data_set_string(os, "path", "");
		obs_data_set_string(os, "muxer_settings", "");
		out = obs_output_create("ffmpeg_muxer", "ujw:out:record-clean", os, nullptr);
		obs_data_release(os);
		if (!out)
			throw std::runtime_error("could not create its file output");
		obs_output_set_video_encoder(out, enc);
		obs_output_set_audio_encoder(out, aac_, 0); // audio encoded once: the shared AAC
	} catch (const std::exception &e) {
		if (out)
			obs_output_release(out);
		if (enc)
			obs_encoder_release(enc);
		clean_view_release();
		return clean_skip_locked(std::string("could not be built: ") + e.what());
	}
	auto r = std::make_unique<Rung>();
	r->id = kCleanRung;
	r->canvas = "G";
	r->codec = "h264";
	r->encoder_id = enc_id;
	r->rc = "cbr";
	r->w = cw;
	r->h = ch;
	r->fps = cfps;
	r->bitrate = clean_cfg_.kbps;
	r->gop = 2;
	r->enc = enc;
	r->sinks.push_back(kCleanSink);
	auto s = std::make_unique<Sink>();
	s->owner = this;
	s->id = kCleanSink;
	s->kind = "record";
	s->platform = "local";
	s->proto = "file";
	s->transport = "file";
	s->priority = std::min(1000, h->priority + 1);
	s->rung_id = kCleanRung;
	s->file_base = gbase;
	s->file_ext = "mkv"; // crash-safe
	s->clean = true;
	s->follow = h->id;
	s->rung = r.get();
	s->out = out;
	signal_handler_t *sh = obs_output_get_signal_handler(out);
	signal_handler_connect(sh, "start", on_sink_start, s.get());
	signal_handler_connect(sh, "stop", on_sink_stop, s.get());
	// review H3: the first video packet of both files is timed (their time bases differ when H joins a running encoder)
	obs_output_add_packet_callback(out, on_sink_packet, s.get());
	obs_output_add_packet_callback(h->out, on_sink_packet, h);
	{
		std::lock_guard<std::mutex> l(m_);
		rungs_.push_back(std::move(r));
		sinks_.push_back(std::move(s));
		clean_state_ = "ready";
		clean_reason_.clear();
	}
	hlog::info("clean gameplay recording ready: layer %s, %ux%u@%u, %u kbps, follows %s", layer.c_str(), cw, ch, cfps,
		   clean_cfg_.kbps, h->id.c_str());
}

void Outputs::clean_apply_locked()
{
	{
		std::lock_guard<std::mutex> l(m_);
		clean_pending_ = false;
	}
	if (!clean_cfg_.on || sinks_.empty()) {
		clean_release_locked();
		return clean_skip_locked(clean_cfg_.on ? "the outputs are not configured yet" : "");
	}
	const int need = nvenc_need_locked(); // the stream and recording rungs (canvas G's is not counted)
	bool nvenc = false;
	int free_sessions = 0;
	if (clean_test_started_ >= 0) { // test hooks: the decision with a given probe answer
		clean_release_locked();
		return clean_build_locked(clean_test_started_ - need, clean_test_available_);
	}
	// Second review N2: probed before the current clean part is let go (an idle encoder holds no session), and the
	// probe stops as soon as a start waits for op_m_: the start goes first with the clean part as it is, and the
	// switch stays pending for the supervisor's next idle pass.
	try {
		json::Value pr = probe_locked("h264", need + 1, [this] { return op_waiters_.load() > 0; });
		if (const json::Value *c = pr.find("cancelled"); c && c->is_bool() && c->as_bool()) {
			std::lock_guard<std::mutex> l(m_);
			clean_pending_ = true;
			hlog::info("clean gameplay recording: set-up probe gave way to a waiting action; tried again at the next idle");
			return;
		}
		last_probe_ = pr;
		const json::Value *av = pr.find("available");
		const json::Value *st = pr.find("started");
		nvenc = av && av->is_bool() && av->as_bool();
		free_sessions = (st ? (int)st->as_int() : 0) - need;
	} catch (const std::exception &e) {
		clean_release_locked();
		return clean_skip_locked(std::string("the NVENC session probe failed: ") + e.what());
	}
	clean_release_locked();
	clean_build_locked(free_sessions, nvenc);
}

double Outputs::clean_free_gb() const
{
	const double t = clean_test_free_gb_.load();
	if (t >= 0)
		return t;
	return disk_st_->free_gb.load(); // third review 1: the sampler's figure, no filesystem call here
}

// May the clean recording start now (op_m_ held, right before its H recording starts)? Review M4: switched on; not
// shed in this on-air period; M5: enough free disk; M1: the project's current capture-card source (a re-added layer
// gets its new source), connected. L3: Studio's lock is only tried (a busy studio means no clean file this time, never
// a slower H start). Sets canvas G's channel when it may.
bool Outputs::clean_may_start_locked(std::string &why, bool *busy)
{
	if (busy)
		*busy = false;
	if (!clean_cfg_.on) {
		why = "switched off in Settings";
		return false;
	}
	// D488 b: paused while a stream runs or starts in this same call (record-only sessions still record it)
	if (clean_cfg_.pause_live && (clean_start_streaming_ || stream_wanted())) {
		why = kCleanPausedLive;
		return false;
	}
	if (clean_shed_) {
		why = "it was stopped earlier to protect the stream; it starts again once everything has stopped";
		return false;
	}
	if (!clean_vc_ || !clean_scene_) {
		why = "it is not set up";
		return false;
	}
	const double free_gb = clean_free_gb();
	if (free_gb >= 0 && free_gb < clean_cfg_.min_free_gb) {
		char b[160];
		snprintf(b, sizeof(b), "only %.0f GB free on the recordings drive (it needs %.0f GB, kept for the stream recordings)",
			 free_gb, clean_cfg_.min_free_gb);
		why = b;
		return false;
	}
	obs_source_t *ref = nullptr;
	std::string layer;
	bool waiting = true;
	// second review L3: one try, no wait: the studio busy = not now, H starts at once; third review 2: the supervisor
	// tries again for a short while (clean_watch)
	int got = -1;
	if (clean_test_busy_.load() > 0)
		clean_test_busy_--; // test hooks: this try answers "busy"
	else
		got = studio_.game_source_try(ref, layer, waiting, why);
	if (got < 0) {
		why = "the studio was busy (the H recording was not held up for it)";
		if (busy)
			*busy = true;
		return false;
	}
	if (got == 0)
		return false; // why: no capture-card layer now
	if (ref != clean_src_)
		clean_source_set_locked(ref, layer); // takes the reference
	else
		obs_source_release(ref);
	if (!clean_item_) {
		why = "the capture card could not be added to its scene";
		return false;
	}
	if (waiting) {
		why = "the capture card is not connected";
		return false;
	}
	obs_canvas_set_channel(clean_vc_, 0, obs_scene_get_source(clean_scene_));
	clean_channel_ = true;
	return true;
}

void Outputs::clean_stop_locked(Sink &g, const char *run, const std::string &why)
{
	bool call = false;
	{
		std::lock_guard<std::mutex> l(m_);
		const bool running = g.want || g.state == SinkState::Starting || g.state == SinkState::Live;
		set_want(g, false);
		if (g.state == SinkState::Live) {
			g.state = SinkState::Stopping;
			sync_hold(g);
			call = true;
		}
		// Starting: on_start sees it is not wanted and the supervisor stops it
		if (!running)
			return;
		clean_run_ = run;
		clean_run_reason_ = why;
		g.last_change_ms = now_ms();
		update_clocks_locked(g.last_change_ms);
	}
	if (why == kCleanPausedLive) // D488 b review L-b: a pause by choice is no warning
		hlog::info("clean gameplay recording %s (the stream and the H/V recordings continue)", why.c_str());
	else
		hlog::warn("clean gameplay recording %s: %s (the stream and the H/V recordings continue)", run, why.c_str());
	if (call)
		obs_output_stop(g.out);
}

// The supervisor's clean-track watch (each pass, at least once a second). op_m_ is only tried: a busy graph is looked
// at on the next pass.
void Outputs::clean_watch()
{
	std::unique_lock<std::mutex> op(op_m_, std::try_to_lock);
	if (!op.owns_lock())
		return;
	Sink *g = clean_sink();
	if (clean_src_gone_.exchange(false)) { // review M1: the layer was removed
		if (g)
			clean_stop_locked(*g, "stopped", "its capture card layer was removed");
		clean_source_set_locked(nullptr, "");
	}
	SinkState gs = SinkState::Idle;
	int64_t live_since = 0;
	if (g) {
		std::lock_guard<std::mutex> l(m_);
		gs = g->state;
		live_since = g->live_since_ms;
	}
	const int64_t now = now_ms();
	if (const int64_t until = clean_retry_until_.load(); until) {
		// third review 2: the studio was busy at the H start: try the clean start again while H records
		Sink *h = g ? find(g->follow) : nullptr;
		bool h_on = false, g_idle = false;
		if (h) {
			std::lock_guard<std::mutex> l(m_);
			h_on = h->want && (h->state == SinkState::Starting || h->state == SinkState::Live);
			g_idle = !g->want && g->state != SinkState::Starting && g->state != SinkState::Live &&
				 g->state != SinkState::Stopping;
		}
		std::string no;
		bool busy = false;
		if (!h_on || !g_idle) {
			clean_retry_until_ = 0; // H stopped (or the clean sink runs): nothing to retry
		} else if (clean_may_start_locked(no, &busy)) {
			clean_retry_until_ = 0;
			hlog::info("clean gameplay recording: started %lld ms after its H recording (the studio was busy then)",
				   (long long)(now - (until - kCleanRetryMs)));
			clean_start_follow_locked(*h, *g);
			gs = SinkState::Starting;
		} else if (!busy || now >= until) {
			clean_retry_until_ = 0;
			if (busy)
				no = "the studio stayed busy for " + std::to_string(kCleanRetryMs / 1000.0).substr(0, 3) +
				     " s after the start (the H recording was not held up for it)";
			const bool paused = no == kCleanPausedLive; // D488 b review L-b: a pause by choice, logged as one
			{
				std::lock_guard<std::mutex> l(m_);
				clean_run_ = paused ? "paused" : "skipped";
				clean_run_reason_ = no;
				if (!paused)
					g->last_error = "clean gameplay recording not started: " + no;
			}
			if (paused)
				hlog::info("clean gameplay recording %s", no.c_str());
			else
				hlog::warn("clean gameplay recording not started: %s", no.c_str());
		}
	}
	if (g && (gs == SinkState::Live || gs == SinkState::Starting) && clean_cfg_.pause_live && stream_wanted()) {
		// D488 b: a stream started while the clean recording runs: it stops (one video encoder less while live); it
		// starts again with the next recording that starts while no stream runs
		clean_stop_locked(*g, "paused", kCleanPausedLive);
	} else if (g && gs == SinkState::Live) {
		// review H3: the two files' time bases, once both have their first video packet
		bool done = false;
		{
			std::lock_guard<std::mutex> l(m_);
			done = clean_sync_done_;
		}
		Sink *h = find(g->follow);
		if (!done && h && h->first_seen.load(std::memory_order_acquire) && g->first_seen.load(std::memory_order_acquire)) {
			const int64_t hz = h->first_wall_us.load() - h->first_pts_us.load();
			const int64_t gz = g->first_wall_us.load() - g->first_pts_us.load();
			const double off = (double)(hz - gz) / 1e6;
			// second review N5: the figure the first-review timing (packet system time) would give, for the log
			const double off_dts = (double)((h->first_dts_wall_us.load() - h->first_pts_us.load()) -
						       (g->first_dts_wall_us.load() - g->first_pts_us.load())) / 1e6;
			const bool hc = h->first_cts.load(), gc = g->first_cts.load();
			std::string gpath, hpath;
			{
				std::lock_guard<std::mutex> l(m_);
				gpath = g->path;
				hpath = h->path;
			}
			std::string sync = gpath;
			if (sync.size() > 4 && sync.compare(sync.size() - 4, 4, ".mkv") == 0)
				sync.resize(sync.size() - 4);
			sync += ".sync.json";
			json::Value d = json::Value::object();
			d.set("kind", "ujwalam-clean-gameplay-sync");
			d.set("version", 1);
			d.set("meaning", "zeroWallUs: the system time (microseconds) of time 0 of each file's timeline (a video "
					 "frame's render time minus its timestamp; timing 'packet' = the packet's system time, when "
					 "the render time was missing). The H file at timeline time t shows the same moment as this "
					 "clean file at t + offsetSec (correct each file's container start time).");
			json::Value jh = json::Value::object();
			jh.set("file", fs::u8path(hpath).filename().u8string());
			jh.set("zeroWallUs", hz);
			jh.set("timing", hc ? "render" : "packet");
			json::Value jg = json::Value::object();
			jg.set("file", fs::u8path(gpath).filename().u8string());
			jg.set("zeroWallUs", gz);
			jg.set("timing", gc ? "render" : "packet");
			d.set("h", std::move(jh));
			d.set("g", std::move(jg));
			d.set("offsetSec", off);
			bool ok = false;
			{
				const std::string tmp = sync + ".tmp";
				FILE *f = _wfopen(fs::u8path(tmp).wstring().c_str(), L"wb");
				if (f) {
					const std::string text = d.dump() + "\n";
					ok = fwrite(text.data(), 1, text.size(), f) == text.size();
					ok = fclose(f) == 0 && ok;
					std::error_code ec;
					if (ok)
						fs::rename(fs::u8path(tmp), fs::u8path(sync), ec);
					ok = ok && !ec;
					if (!ok)
						fs::remove(fs::u8path(tmp), ec);
				}
			}
			{
				std::lock_guard<std::mutex> l(m_);
				clean_sync_done_ = true;
				clean_offset_s_ = off;
				clean_sync_file_ = ok ? sync : std::string();
			}
			if (ok)
				hlog::info("clean gameplay recording: time bases %.3f s apart (H later by that much; timing H %s, G %s; "
					   "packet-time figure %.3f s), %s",
					   off, hc ? "render" : "packet", gc ? "render" : "packet", off_dts, sync.c_str());
			else
				hlog::warn("clean gameplay recording: could not write %s (the clip maker uses the H recording)", sync.c_str());
		}
		// review H4: the other encoders skipping frames or the compositor lagging = the clean recording stops
		const int64_t grace = (int64_t)clean_cfg_.shed_grace_s * 1000;
		if (live_since && now - live_since >= grace) {
			uint64_t sk = clean_test_skipped_;
			std::vector<video_t *> seen;
			for (auto &r : rungs_) {
				if (!r->enc || r->canvas == "G" || !obs_encoder_active(r->enc))
					continue;
				// second review N7: the counter lives on the root video (a frame-rate divisor view reads its parent's),
				// so rungs sharing that root are counted once; obs_encoder_parent_video is that root (encoder->media)
				video_t *v = obs_encoder_parent_video(r->enc);
				if (!v || std::find(seen.begin(), seen.end(), v) != seen.end())
					continue;
				seen.push_back(v);
				sk += (uint64_t)video_output_get_skipped_frames(v);
			}
			const uint64_t lg = (uint64_t)obs_get_lagged_frames();
			clean_load_.push_back({now, sk, lg});
			const int64_t win = (int64_t)std::max<uint32_t>(1, clean_cfg_.shed_window_s) * 1000;
			while (clean_load_.size() > 1 && now - clean_load_.front().t > win)
				clean_load_.erase(clean_load_.begin());
			const LoadSample &b = clean_load_.front();
			const uint64_t dsk = sk >= b.skipped ? sk - b.skipped : 0, dlg = lg >= b.lagged ? lg - b.lagged : 0;
			std::string why;
			if (clean_cfg_.shed_skipped && dsk >= clean_cfg_.shed_skipped)
				why = "the stream and recording encoders skipped " + std::to_string(dsk) + " frames";
			else if (clean_cfg_.shed_lagged && dlg >= clean_cfg_.shed_lagged)
				why = "the compositor missed " + std::to_string(dlg) + " frames";
			if (!why.empty()) {
				why += " in " + std::to_string((now - b.t + 500) / 1000) + " s: stopped to protect the stream";
				clean_shed_ = true;
				clean_stop_locked(*g, "shed", why);
			}
		}
		// review M5: the recordings drive running low (checked every 5 s)
		if (!clean_shed_ && now - clean_disk_at_ >= 5000) {
			clean_disk_at_ = now;
			const double free_gb = clean_free_gb();
			if (free_gb >= 0 && free_gb < clean_cfg_.min_free_gb) {
				char b[200];
				snprintf(b, sizeof(b), "only %.0f GB free on the recordings drive (below %.0f GB): stopped first to keep "
						       "room for the stream recordings", free_gb, clean_cfg_.min_free_gb);
				clean_shed_ = true;
				clean_stop_locked(*g, "shed", b);
			}
		}
	} else if (!(gs == SinkState::Starting || gs == SinkState::Stopping)) {
		clean_load_.clear();
		if (clean_channel_ && clean_vc_) { // review L4: idle, canvas G draws nothing
			obs_canvas_set_channel(clean_vc_, 0, nullptr);
			clean_channel_ = false;
		}
	}
	// Idle (nothing wanted or active): a shed clean track may start again, and a switch made while something ran is
	// applied now (review M3: never inside a start, so Go Live is never slowed by it).
	if (any_sink_wanted() || any_active())
		return;
	clean_shed_ = false;
	if (op_waiters_.load() > 0)
		return; // a start is waiting: it goes first
	bool pending = false;
	{
		std::lock_guard<std::mutex> l(m_);
		pending = clean_pending_ && !sinks_.empty();
	}
	if (pending) {
		ReplayReattach rr{[this] { replay_attach_locked(); }};
		replay_detach_locked(); // the probe counts free sessions with nothing of ours running
		clean_apply_locked();
	}
}

// outputs.clean {pauseWhileLive} (D488 b): set now. Paused while a stream runs: a running clean recording stops at once.
json::Value Outputs::clean_pause_set(bool pause)
{
	OpLock op(*this);
	{
		std::lock_guard<std::mutex> l(m_);
		clean_cfg_.pause_live = pause;
	}
	if (pause && stream_wanted())
		if (Sink *g = clean_sink())
			clean_stop_locked(*g, "paused", kCleanPausedLive);
	hlog::info("clean gameplay recording: pause while streaming %s", pause ? "on" : "off");
	std::lock_guard<std::mutex> l(m_);
	return clean_json_locked();
}

// outputs.clean {on}. Review M3: the same value with nothing pending changes nothing (no new probe). Idle: applied
// now. While something runs: review H4, switched off = the clean recording stops at once (its encoder and canvas go
// once everything stops); switched on = set up once everything stops.
json::Value Outputs::clean_set(bool on)
{
	OpLock op(*this); // third review 3: a user action (a clean set-up probe gives way)
	{
		std::lock_guard<std::mutex> l(m_);
		if (on == clean_cfg_.on && !clean_pending_)
			return clean_json_locked();
		clean_cfg_.on = on;
	}
	if (!any_sink_wanted() && !any_active()) {
		ReplayReattach g{[this] { replay_attach_locked(); }};
		replay_detach_locked(); // the probe counts free sessions with nothing of ours running
		clean_apply_locked();
	} else {
		if (Sink *g = clean_sink(); g && !on)
			clean_stop_locked(*g, "stopped", "switched off in Settings");
		std::lock_guard<std::mutex> l(m_);
		clean_pending_ = true;
		clean_state_ = on ? "pending" : "off";
		clean_reason_ = on ? "switched on while a stream or recording runs: it is set up once they all stop"
				   : "switched off: any clean recording stopped now; its encoder is removed once everything stops";
		hlog::info("clean gameplay recording: switched %s while something runs", on ? "on" : "off");
	}
	std::lock_guard<std::mutex> l(m_);
	return clean_json_locked();
}
