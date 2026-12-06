// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: supervisor for the overlay server child (app/host/overlay/child.mjs, which runs Agent A's
// services/overlay-server). Started only with --allow-browser and --overlay-root.
//
//   - One child process: node <script> --root <dir> --port <p> --feed-port <f> [--events-url <url>], in a job object
//     that kills it with the host. No window. Only its three pipe handles are inherited.
//   - Environment: an allowlist of system variables only (no host token, no stream key, no profile values). The
//     event-core token (UJWALAM_EVENT_CORE_API_TOKEN, read and removed from the host's own environment at start, so
//     neither CEF nor any other child inherits it) is added only when --overlay-events-url is set.
//   - Restart on exit with backoff min(cap, base*2^(n-1))*(0.5+0.5*rand), base 500 ms, cap 15 s, reset after 30 s up.
//     After the first start the ports are pinned, so browser layer URLs stay valid across restarts.
//   - Control: JSON lines on the child's stdin/stdout (effect, stats). A child crash never stops the host, its
//     outputs or its scenes; effect.fire answers UNAVAILABLE until the child is back.
//   - Port 8093 (the real Streamer.bot) is refused for both servers.
//   - Mic feed for the cam-pop voice trigger: the child names the project audio source in its ready line
//     ("micSource", from data/effects/guards.json rules.campop.voice.audioSource). While the child is running and a
//     level provider is set (set_mic_level), a pump thread reads that source's meter peak every 50 ms and writes the
//     fire-and-forget line {"op":"mic","level":<0..1>} (10^(dB/20), clamped; non-finite = 0). It never waits: the
//     locks are only tried, and a line is written only when the stdin pipe has room for it plus a reserve for
//     effect/stats calls, so a hung child cannot make it block. A dead, restarting or busy child drops the sample.
//     The pump also keeps the last 30 s of levels it read (numbers only, never audio) for "Set from my voice" (D487).
//   - Heartbeat (D491 c): the child writes {"type":"beat"} every second; campop_decider() is false once none came for
//     5 s (a hung child cannot pop the camera, so the camera shows).
//   - Camera pop (D487): the child writes {"type":"campop","phase":"start"|"extend","source","durationMs"} when its
//     guards admitted a pop; the handler set with set_campop_handler gets it (called with no Overlay lock held). The
//     host's camera-pop info (voice threshold, camera rectangles; set_campop_info) is sent as {"op":"campop",...}
//     and sent again after each child start.
#pragma once

#include "json.h"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

class Overlay {
public:
	struct Config {
		std::string node, script, root, events_url, events_token;
		std::string data_dir; // D491: the event core's data dir, given to the child as --data-dir (feature switches)
		std::string replay_dir; // D493: <recordings>/replay, given as --replay-dir; the only folder replays are served from
		uint16_t port = 0, feed_port = 0;
	};
	explicit Overlay(Config c);
	~Overlay();
	Overlay(const Overlay &) = delete;
	Overlay &operator=(const Overlay &) = delete;

	void start();
	void stop(int timeout_ms = 3000);
	bool wait_ready(int timeout_ms);
	bool ports(uint16_t &static_port, uint16_t &feed_port) const; // true while the child is running
	json::Value status() const;
	// bridge.publishEffect(name, meta) in the child. Throws rpc::Error (UNAVAILABLE if the child is not running).
	json::Value effect(const std::string &name, const json::Value &meta);
	json::Value stats();
	// Level provider for the mic feed: fn(audio_id, peak_db) returns 1 found, 0 no such source, -1 busy (skip), and
	// must not block. nullptr clears it; the call returns only after any in-flight fn call has ended, so the caller
	// may then destroy what fn reads (Studio).
	using MicLevelFn = std::function<int(const std::string &audio_id, float &peak_db)>;
	void set_mic_level(MicLevelFn fn);
	// D487 camera pop. Handler: fn(phase, duration_ms, source); nullptr clears it and returns after any running call.
	using CamPopFn = std::function<void(const std::string &phase, uint32_t duration_ms, const std::string &source)>;
	void set_campop_handler(CamPopFn fn);
	// The object sent to the child as op "campop" (spikeLevel, rects, canvases); kept and sent again after a restart.
	void set_campop_info(const json::Value &info);
	// The mic levels the pump read in the last `ms` (<= 30000), oldest first: {source, periodMs, levels: [0..1]}.
	json::Value voice_levels(uint32_t ms) const;
	// D491: true while the child runs and said it can decide camera pops (its switches are readable and the cam-pop
	// rule is loaded). The UI server keeps the camera on screen while this is false: nothing could pop it in; so does
	// the host itself (Studio::campop_alive, D491 review fix): a closed launcher or a dead child never leaves it hidden.
	// Lock-free (an atomic set with every state change), so the camera pop tick may ask once per frame.
	// D491 c review fix: and only while the child's heartbeat ({"type":"beat"}, every kBeatMs) is fresh: a child that
	// still runs but hangs (no beat for kBeatDeadMs) counts as dead too, so the camera shows.
	bool campop_decider() const;
	static constexpr int64_t kBeatMs = 1000, kBeatDeadMs = 5000;
	// Tests only (--test-hooks): beats are dropped while on, as if the child had hung.
	void test_ignore_beats(bool on) { beat_ignore_ = on; }
	// D491 b spotlight: a big moment the host saw (kind "kill": the live clipper saved a kill chain) goes to the child as
	// {"op":"hype","kind":"kill"}; its cam-pop rule decides (switch, guards) and pops with source campop-spotlight-kill.
	void campop_hype(const std::string &kind);
	// D494 live gameplay event (game.event, checked there): {"op":"game",...} to the child, which sends it to the
	// overlay feeds as a bus frame of type "game". A moment, not a state: dropped when the child is not running.
	// false = not delivered (not running or no pipe room).
	bool game_event(const json::Value &ev);
	// D494 stream brake level (overlay.brake: 0 off, 1 background paused, 2 effects calmed too): {"op":"brake",...}
	// to the child (its effect guards and a bus frame of type "brake"). A state: kept and sent again after a restart.
	void set_brake(const json::Value &brake);
	// The brake level last set (0..2), for host-side effects (camera pop styles) that want to calm down too.
	int brake_level() const { return brake_level_.load(); }

private:
	std::atomic<int> brake_level_{0};
	Config cfg_;
	mutable std::mutex m_;
	std::condition_variable cv_;
	std::thread sup_;
	bool stopping_ = false;
	std::string state_ = "off"; // off | starting | running | backoff | stopped | failed
	uint16_t static_port_ = 0, feed_port_ = 0;
	unsigned long pid_ = 0;
	int restarts_ = 0, failures_ = 0;
	long last_exit_ = -1;
	std::string last_error_;
	json::Value child_env_ = json::Value::array(); // variable NAMES the child reported (never values)
	bool child_token_ = false;                     // the child reported an event-core token
	bool child_campop_ = false;                    // D491: the child's ready line said it can decide camera pops
	std::atomic<bool> decider_{false};             // state_ == "running" && child_campop_ (set_state_locked)
	std::atomic<int64_t> beat_ms_{0};              // steady ms of the child's last heartbeat (or its ready line)
	std::atomic<bool> beat_ignore_{false};
	void *job_ = nullptr, *proc_ = nullptr, *in_w_ = nullptr; // HANDLEs
	int64_t next_id_ = 0;
	std::map<int64_t, json::Value> replies_;
	uint64_t generation_ = 0;
	int stop_timeout_ms_ = 3000;
	std::mutex write_m_; // one writer on the child's stdin at a time

	// Mic feed (see the header comment). mic_source_ is under m_; mic_fn_ under mic_m_ (never held with m_).
	std::string mic_source_;
	std::mutex mic_m_;
	MicLevelFn mic_fn_;
	std::thread mic_;
	std::atomic<uint64_t> mic_sent_{0}, mic_skipped_{0};
	std::atomic<bool> mic_found_{false};
	// D487: levels ring (steady ms, level) under lv_m_; camera pop handler under cp_m_; info line under m_.
	mutable std::mutex lv_m_;
	std::vector<std::pair<int64_t, float>> levels_;
	size_t levels_at_ = 0;
	std::mutex cp_m_;
	CamPopFn campop_fn_;
	std::string campop_line_;
	std::string brake_line_; // D494, under m_

	void set_state_locked(const char *s); // m_ held (or before the threads start)
	void run();
	void mic_pump();
	bool post_line_locked(const std::string &line); // m_ held; fire-and-forget write; false = dropped, never blocks
	// Starts one child; on success fills the out-pipe read handles (closed by the caller after the readers end).
	bool spawn(void *&out_r, void *&err_r, std::string &err);
	void read_stdout(void *h, uint64_t gen);
	void read_stderr(void *h);
	json::Value call(const std::string &op, const json::Value &extra);
};
