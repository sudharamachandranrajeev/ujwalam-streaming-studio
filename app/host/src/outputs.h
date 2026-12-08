// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: output graph (docs/plan/2026-10-26-output-graph.md, O1).
//
//   compositor (canvases H, V) -> encoder pool (rungs; audio encoded once) -> delivery pool (sinks bound to rungs)
//
// Sinks never own encoders: every sink is a libobs output bound to a shared rung encoder and the one shared AAC
// encoder. The graph arrives already resolved and validated against data/platforms/*.json by the caller
// (app/host/lib/outputs-plan.mjs uses services/outputs/validate.mjs); the host holds no platform limits.
//
// Delivery targets:
//   loopback (default): the host builds every URL itself from a port number, always 127.0.0.1
//     (rtmp://127.0.0.1:<port>/<app>/<stream | key from keyRef>, srt://127.0.0.1:<port>?mode=caller).
//   real (A0): { transport: rtmp|rtmps, url | urlRef, keyRef }. Refused (rpc FORBIDDEN) unless the host was started
//     with --allow-live. The url comes from data/platforms ingest data via the plan; urlRef/keyRef name Windows
//     Credential Manager targets (^Ujwalam/stream/[a-z0-9-]{1,32}$) the host reads in-process (stream_keys.h).
//     No field ever takes a stream key; outputs.status shows keyRef and keyPresent only.
//   Twitch bandwidth test (--twitch-bandwidth-test, runtime only): every keyed stream sink whose platform is "twitch"
//     connects with "?bandwidthtest=true" appended to the key read from Credential Manager (Twitch: the stream is
//     received but not broadcast). The suffix is added on the connect thread in the service's own key buffer; the
//     stored credential is never changed and the suffix is never in obs_data, a log or a status (outputs.status shows
//     bandwidthTest: true on those sinks). It is a process flag, not a configure field, so no later configure (UI,
//     reload after a project load, a crash restart with the same argv) can drop it while the host runs.
//   file: only inside the recordings dir; .mkv unless the target sets unsafeContainer: true (crash safety).
//
// Per sink: libobs keeps a per-output packet buffer; the drop policy is explicit (rtmp drop_threshold_ms /
// pframe_drop_threshold_ms). Reconnect is owned by the host supervisor (libobs reconnect is off): exponential
// backoff with jitter, for both connect failures and disconnects, and one sink's failure never stops another.
//
// Replay buffer (A0 day 2, replay.cpp): one libobs replay_buffer output per canvas (H, V), memory only until saved.
// It binds to an existing rung of that canvas like a sink (no extra encoder; the largest created rung, then the
// highest bitrate) and to the shared AAC encoder. When a canvas has no created rung (outputs not configured, or no
// rung on that canvas) the replay gets its own record-less fallback rung: one NVENC (x264 if NVENC is missing) H.264
// CBR encoder at the canvas size, plus one fallback AAC shared by the fallback replays. Every graph change
// (configure, clear, project load) detaches the replays first and re-attaches them after, so a replay always
// follows the current graph; the memory buffer restarts empty then. Saves write .mkv (crash-safe container).
// On-air only (host config replay.onAirOnly, idle load 2026-11-18): an armed replay buffer (autoStart) attaches only
// while some sink is wanted (a stream or a recording started and not stopped; a stream that is retrying counts) and
// detaches when the last one ends, so off air no replay encoder or memory buffer runs. An explicit replay.start is a
// manual start: it runs at once and stays on until replay.stop, whatever the sinks do.
//
// Clean gameplay recording (D413 item 1; host config cleanGameplay, RPC outputs.clean): the capture-card source alone
// (no overlays, no face cam, its full frame fitted into the H canvas size) recorded next to the H recording, for
// montages. In the graph:
//   compositor:    a private canvas "G" (obs_canvas, no audio mix) whose channel 0 is a private scene holding only the
//                  shared source of the project's capture-card layer (Studio::game_source_ref), fitted inside the
//                  canvas (16:9 at the H canvas size and fps);
//   encoder pool:  its own rung "clean" on canvas G (NVENC H.264 CBR, cleanGameplay.kbps). It is one more NVENC
//                  session, so the build probes the live rungs' sessions plus one at once (never assumed); no NVENC, or
//                  no free session = no clean track;
//   delivery pool: one record sink "record-clean" bound to that rung and to the shared AAC encoder (audio encoded once).
// It follows the H record sink (the first record sink on an H rung): started right after it in the same call
// (start_pair) with the same file stamp (<H base>-g-<stamp>.mkv; an H base <x>-h gives <x>-g-<stamp>.mkv), stopped
// with it, and stopped when it stops on its own. The two files do not start at the same instant (an H recording that
// joins an encoder already running for the stream starts at its next keyframe, up to one keyframe interval later):
// the first video packet of each is timed (obs_output_add_packet_callback) and <G file>.sync.json says how far apart
// their time bases are (the clip maker applies it, or uses the H recording when it is missing).
// It is best effort and gives way: a clean track that cannot be built (no capture-card layer, no session, an error) or
// started (switched off, the card not connected, the layer gone, low disk) is logged and shown in outputs.status
// "clean" (never as a failed record sink); while it records it is stopped at once when switched off, when its capture
// layer is removed, when the stream and recording encoders skip frames or the compositor lags (cleanGameplay.shed),
// or when the recordings drive runs low (cleanGameplay.minFreeGb). Its own NVENC session and encode still add GPU
// load next to the live rungs until then. Switching it on while something runs is applied once everything stops.
#pragma once

#include "json.h"

#include <obs.h>

#include <atomic>
#include <functional>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

class Studio;

class Outputs {
public:
	Outputs(Studio &studio, std::string recordings_dir, bool allow_live = false, bool twitch_bandwidth_test = false,
		std::string replay_dir = "");
	~Outputs();

	json::Value configure(const json::Value &params); // refused while any sink is active
	json::Value clear();                              // releases the graph; refused while active
	// Encoders bind to a canvas video_t on creation; a project load recreates canvases. Call release_for_reload()
	// before Studio::load and reconfigure() after it: the graph is rebuilt from the last configure params.
	bool release_for_reload(); // false if active (caller refuses the load)
	json::Value reconfigure(); // null if nothing was configured; throws rpc::Error on failure
	// --defer-outputs (opening delay, 2026-11-13): the boot plan is kept as the last configure params without building a
	// graph (no NVENC probe, no encoders) for the throwaway test card; the project.load that follows builds it once.
	void defer_configure(const json::Value &params);
	// kind: "", "stream", "record". bandwidth_test (D486): a Twitch speed test (keyed Twitch stream sinks only, nothing
	// streaming); every start sets each stream sink's test mode again (--twitch-bandwidth-test or this call).
	json::Value start(const std::vector<std::string> &sinks, const std::string &kind, bool bandwidth_test = false);
	json::Value stop(const std::vector<std::string> &sinks, const std::string &kind);
	json::Value status() const;
	json::Value probe_sessions(const std::string &codec, int max);
	void stop_all(int wait_ms);

	bool any_active() const;
	bool idle_soon(int wait_ms) const; // true once nothing is active (waits only if nothing is meant to run)
	bool configured() const;
	bool live() const;      // any network sink starting/live/retrying
	bool recording() const; // any file sink live
	void totals(uint64_t &frames, uint64_t &dropped) const;

	// Clocks for markers: ms since the first stream sink went live in the current streaming period (any stream sink
	// wanted or running), and since the current recording started; -1 when not streaming / not recording.
	void clocks(int64_t &stream_ms, int64_t &record_ms) const;

	// ---- replay buffer (replay.cpp)
	struct ReplayConfig {
		int seconds = 30;                // 5..600
		uint32_t fallback_kbps_h = 12000; // fallback rung bitrate per canvas (local memory clip, not a platform limit)
		uint32_t fallback_kbps_v = 8000;
		bool on_air_only = false;         // autostart runs the buffer only while a stream or recording is wanted
	};
	void set_replay_config(const ReplayConfig &c); // before replay_start; seconds can also come with replay_start
	// 0 = keep the configured length. manual (replay.start): runs now and ignores on_air_only; false (autostart):
	// armed, and with on_air_only it runs only while a stream or recording is wanted.
	json::Value replay_start(int seconds, bool manual = true);
	void replay_defer(); // --defer-outputs: the replay buffer is wanted; it attaches at the next graph change (project.load)
	json::Value replay_stop();
	void replay_resume(); // re-attaches after a failed project load (no-op unless wanted)
	json::Value replay_status() const;
	bool replay_running(const std::string &canvas) const;
	// Saves the buffered seconds of each running replay (canvas "" = every running one) into dir as
	// <name_fmt>.mkv (libobs os_generate_formatted_filename specifiers allowed; {canvas} is replaced by H or V; when
	// that file exists already, -2, -3 ... is appended: libobs itself would overwrite it).
	// Waits up to timeout_ms per save for libobs's "saved" signal. Never holds the graph lock while waiting.
	// {saved: [{canvas, path, bytes, rung, fallback}], errors: [{canvas, error}]}
	json::Value replay_save(const std::string &canvas, const std::string &dir, const std::string &name_fmt,
				int timeout_ms);
	std::string replay_dir() const;

	// ---- clean gameplay recording (D413; see the header comment)
	struct CleanConfig {
		bool on = false;       // host default off (a bare host stays as it was); the studio launcher turns it on
		uint32_t kbps = 10000; // video bitrate of the clean rung (data/live/clean-gameplay.json)
		// Load shedding (data/live/clean-gameplay.json shed): the clean recording stops when, within window_s, the
		// other encoders skipped skipped_frames or more frames or the compositor lagged lagged_frames or more,
		// counted from grace_s after it started (0 = that check off). It is not started again until all stop.
		uint32_t shed_window_s = 10, shed_skipped = 6, shed_lagged = 12, shed_grace_s = 3;
		double min_free_gb = 44; // below this free space on the recordings drive it stops (or does not start)
		// D488 b: paused while a stream runs (one video encoder less on air); record-only sessions still record it
		bool pause_live = true;
	};
	void set_clean_config(const CleanConfig &c); // before the first configure (host config cleanGameplay)
	// outputs.clean {on}: applied now when nothing runs (the clean part only is rebuilt, with its own session probe);
	// otherwise kept and applied at the next idle configure or start. Returns clean_status().
	json::Value clean_set(bool on);
	// outputs.clean {pauseWhileLive} (D488 b): applied now; on while a stream runs stops a running clean recording.
	json::Value clean_pause_set(bool pause);
	json::Value clean_status() const;
	// The clean file's base from the H record sink's: "alpha" -> "alpha-g", "practice-h" -> "practice-g".
	static std::string clean_file_base(const std::string &h_base);
	// Test hooks only (outputs.cleanTestProbe): the session probe answer the clean-track decision uses instead of the
	// real one (started < 0: the real probe again). The main graph's own check always uses the real probe.
	void set_clean_test_probe(int started, bool available, int hold_ms = 0);
	// Test hooks only (outputs.cleanTestLoad): skipped frames added to the load check, and the free space it sees
	// (free_gb < 0: the real drive).
	void set_clean_test_load(uint64_t skipped, double free_gb, int disk_delay_ms, int busy, int disk_stuck_ms = 0);

	static void register_loopback_service(); // call once after module load (registers ujwalam_loopback + ujwalam_live)
	static bool valid_live_url(const std::string &url, const std::string &transport);
	bool allow_live() const { return allow_live_; }
	bool twitch_bandwidth_test() const { return twitch_bw_test_; }
	// --test-no-nvenc (needs --test-hooks; tests only): configure treats NVENC as missing, so h264 rungs take the D1
	// x264 fallback. Before the first configure.
	void set_test_no_nvenc(bool on) { test_no_nvenc_ = on; }

	struct Sink;   // internal
	struct Replay; // internal (replay.cpp)

private:
	struct Rung {
		std::string id, canvas, codec, encoder_id, rc;
		uint32_t w = 0, h = 0, fps = 0, bitrate = 0;
		double gop = 2;
		obs_encoder_t *enc = nullptr;
		std::vector<std::string> sinks;
	};

	struct Policy {
		int drop_threshold_ms = 700;        // rtmp_output: drop B-frames past this buffer duration
		int pframe_drop_threshold_ms = 900; // rtmp_output: drop P-frames past this buffer duration
		int retry_base_ms = 1000;
		int retry_cap_ms = 30000;
		int retry_max = 0;           // consecutive failed attempts before "failed"; 0 = keep retrying
		int retry_reset_live_ms = 30000; // a sink live this long resets its backoff
	};

	Studio &studio_;
	std::string rec_dir_;
	std::string replay_dir_;
	bool allow_live_ = false; // --allow-live: real targets may be configured and started
	bool twitch_bw_test_ = false; // --twitch-bandwidth-test: twitch sinks connect with the bandwidth-test suffix
	bool test_no_nvenc_ = false; // --test-no-nvenc (tests only): NVENC treated as missing in configure
	Policy policy_;
	std::mutex op_m_;  // serialises libobs output start/stop/configure; never taken in signal handlers
	std::atomic<int> op_waiters_{0}; // D413 second review N2: user actions waiting for op_m_ (a clean probe gives way)
	// D413 third review 3: op_m_ for every entry point a user action drives (start, stop, configure, project load,
	// replay, Settings switch): counted in op_waiters_ while it waits, so a clean set-up probe holding op_m_ stops early.
	// The supervisor's own passes take op_m_ directly (they never make a probe give way).
	struct OpLock {
		std::unique_lock<std::mutex> l;
		explicit OpLock(Outputs &o)
		{
			o.op_waiters_++;
			l = std::unique_lock<std::mutex>(o.op_m_);
			o.op_waiters_--;
		}
	};
	mutable std::mutex m_; // sink state; taken in signal handlers; never held across obs_output_start/stop/release
	std::vector<std::unique_ptr<Rung>> rungs_;
	std::vector<std::unique_ptr<Sink>> sinks_;
	obs_encoder_t *aac_ = nullptr;
	uint32_t audio_kbps_ = 0;
	json::Value last_probe_;
	json::Value config_;    // last accepted configure params (for reconfigure after a project load)
	std::string configured_at_;
	std::thread sup_;
	std::atomic<bool> sup_stop_{false};
	std::condition_variable sup_cv_;
	int64_t stream_since_ms_ = 0, record_since_ms_ = 0; // guarded by m_ (clocks())

	// replay buffer. op_m_ held for attach/detach; rp_m_ guards replays_ for status and save lookups.
	mutable std::mutex rp_m_;
	std::vector<std::shared_ptr<Replay>> replays_;
	std::atomic<bool> replay_want_{false};
	std::atomic<bool> replay_manual_{false};  // replay.start: on regardless of the sinks
	std::atomic<bool> replay_on_air_{false};  // copy of rcfg_.on_air_only, read by the supervisor without op_m_
	ReplayConfig rcfg_;
	obs_encoder_t *replay_aac_ = nullptr; // fallback AAC, only while a fallback replay needs it
	void replay_attach_locked();          // op_m_ held: one replay per existing canvas, if wanted and the gate is open
	void replay_detach_locked();          // op_m_ held: stops and releases every replay (and fallback encoders)
	bool replay_gate_open() const;        // manual, or not on-air-only, or some sink wanted
	bool replay_waiting() const;          // armed, on-air-only and nothing wanted (off air)
	void replay_sync_locked();            // op_m_ held: attach or detach to follow the gate
	bool any_sink_wanted() const;

	// clean gameplay recording. op_m_ held for all of these; clean_cfg_, clean_pending_ and the strings below are
	// written with m_ held too (outputs.status reads them under m_ only).
	CleanConfig clean_cfg_;
	bool clean_pending_ = false;            // a switch arrived while something ran
	int clean_test_started_ = -1;           // test hooks: probe override (see set_clean_test_probe)
	std::atomic<int> clean_test_probe_hold_ms_{0}; // test hooks: the set-up probe's hold (0: 300 ms)
	bool clean_test_available_ = false;
	std::string clean_state_ = "off";       // the build: off | ready | skipped | pending; guarded by m_ (status)
	std::string clean_reason_, clean_layer_; // guarded by m_
	// the recording itself: idle | recording | stopped | skipped | failed | shed (never a failed record sink, so the
	// live-test guard and the studio's failure checks never see it); guarded by m_
	std::string clean_run_ = "idle", clean_run_reason_;
	bool clean_shed_ = false;               // shed (load, disk) while something runs: not started again until idle
	obs_source_t *clean_src_ = nullptr;     // the capture-card source (our reference)
	obs_sceneitem_t *clean_item_ = nullptr; // it, in the private scene
	std::atomic<bool> clean_src_gone_{false}; // its "remove" signal fired (the layer was removed): the watch drops it
	bool clean_channel_ = false;            // canvas G draws the scene only while the clean recording runs
	obs_canvas_t *clean_vc_ = nullptr;      // canvas G
	obs_scene_t *clean_scene_ = nullptr;    // its private scene
	// time bases (D413 review H3): guarded by m_
	bool clean_sync_done_ = false;
	double clean_offset_s_ = 0;
	std::string clean_sync_file_;
	// load watch (supervisor, op_m_ held)
	struct LoadSample {
		int64_t t;
		uint64_t skipped, lagged;
	};
	std::vector<LoadSample> clean_load_;
	int64_t clean_disk_at_ = 0;
	// D413 third review 1: free space is read by its own thread (disk_), never under m_ or op_m_; status, the start
	// check and the watch read the last sample. Test hooks are atomics (written by an RPC thread, read under m_/op_m_).
	// Final review L-a: the sampler's state is shared (shared_ptr) with its thread, so a thread stuck in a read on a
	// hung drive can be detached at exit and still writes only to memory it keeps alive.
	struct DiskSampler {
		std::string dir;
		std::mutex m;
		std::condition_variable cv;
		bool stop = false, done = false;    // guarded by m
		std::atomic<double> free_gb{-1};
		std::atomic<int64_t> at_ms{0};      // when the last sample finished (0: none yet)
		std::atomic<int> delay_ms{0};       // test hooks: each sample waits this long first (a slow drive)
		std::atomic<int> stuck_ms{0};       // test hooks: each read blocks this long, deaf to stop (a hung drive)
	};
	std::shared_ptr<DiskSampler> disk_st_;
	std::thread disk_;
	static void disk_sampler(std::shared_ptr<DiskSampler> d); // the disk_ thread: a sample now, then every 5 s
	std::atomic<uint64_t> clean_test_skipped_{0};
	std::atomic<double> clean_test_free_gb_{-1};
	std::atomic<int> clean_test_busy_{0};           // test hooks: this many next Studio tries answer "busy"
	// D413 third review 2: the studio was busy at the H start: the supervisor tries the clean start again until this
	// time (ms, 0: not retrying)
	std::atomic<int64_t> clean_retry_until_{0}; // written under op_m_, read by the supervisor's wait
	// D488 b: start() is starting a stream sink in this call (op_m_ held): the clean track pauses whatever the order
	bool clean_start_streaming_ = false;
	bool stream_wanted() const; // a stream sink wanted, starting, live or retrying (takes m_)
	void clean_start_follow_locked(Sink &h, Sink &g); // starts g next to its running H (start_pair and the retry)
	int nvenc_need_locked() const;          // NVENC sessions the created rungs use (the clean rung not counted)
	void clean_build_locked(int free_sessions, bool nvenc); // graph built, nothing active; never throws
	void clean_release_locked();            // removes the clean sink, rung and canvas (nothing active)
	void clean_view_release();              // canvas G, its scene and the source reference (after the encoder)
	void clean_source_set_locked(obs_source_t *src, const std::string &layer); // swaps the scene's card source
	// on, not shed, disk, the card source current and connected; busy (optional): set when only the studio's lock failed
	bool clean_may_start_locked(std::string &why, bool *busy = nullptr);
	void clean_stop_locked(Sink &g, const char *run, const std::string &why); // stops the clean recording now
	void clean_watch();                     // supervisor: sync file, shedding, removed layer, pending switch
	double clean_free_gb() const;           // free GiB on the recordings drive: the last sample (or the test value); <0 unknown
	// rebuilds the clean part now (nothing active). Second review N2: its NVENC probe stops as soon as a start waits for
	// op_m_ (op_waiters_); the switch then stays pending and the supervisor applies it at the next idle.
	void clean_apply_locked();
	void clean_skip_locked(const std::string &why);
	json::Value clean_json_locked() const;  // m_ held
	Sink *clean_sink();                     // the clean record sink, or nullptr

	void update_clocks_locked(int64_t now); // m_ held
	void supervise();
	void release_graph(); // op_m_ held, nothing active
	json::Value build(const json::Value &params); // op_m_ held
	Sink *find(const std::string &id);
	void start_sink(Sink &s);
	// D485: op_m_ held, right before obs_output_start(out): waits (bounded) until each encoder of out is free or held by
	// an output that keeps running, never by one still ending its capture (see outputs.cpp)
	// Returns false when the cap ran out with an ending output still holding one.
	bool settle_shared_encoders(obs_output_t *out, const std::string &what);
	std::vector<obs_output_t *> replay_outputs() const; // rp_m_: the attached replay outputs libobs did not stop (replay.cpp)
	void start_pair(Sink &h, Sink &g); // D413: an H record sink, then its clean track
	void schedule_retry_locked(Sink &s, int64_t now);
	// cancel (optional): asked before each probe encoder starts; true = stop early ("cancelled": true in the answer)
	json::Value probe_locked(const std::string &codec, int max, const std::function<bool()> &cancel = {});
	json::Value sink_json(const Sink &s) const;
	std::vector<Sink *> select(const std::vector<std::string> &ids, const std::string &kind);
	void on_start(Sink &s);
	void on_stop(Sink &s, int code, const char *err);
	friend void on_sink_start(void *, calldata_t *);
	friend void on_sink_stop(void *, calldata_t *);
	friend void on_clean_src_remove(void *, calldata_t *);
	friend void on_sink_packet(obs_output_t *, struct encoder_packet *, struct encoder_packet_time *, void *);
};
