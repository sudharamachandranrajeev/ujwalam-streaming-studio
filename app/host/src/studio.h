// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: scene model on libobs. Canvases H (libobs main canvas) and V (obs_canvas_create), scenes per canvas,
// layers (one scene item each, on a source that may be shared), active scene per canvas, mixer state.
//
// Two input formats for project.load:
//   1. Project v1 (data/schemas/project.schema.json; Agent A's model). Mapped by model.h: one project scene becomes
//      one libobs scene on every project canvas, with the same scene id; one project layer becomes one source and
//      one item per placement; "duplicate" layers are extra items on the target's source.
//   2. Host test format, marked "format": "ujwalam-host-test" (generated test cards; no files, no devices):
//      { "format": "ujwalam-host-test", "version": 1, "name": "...",
//        "canvases": [ { "id": "H", "w": 1920, "h": 1080, "fps": 60 }, { "id": "V", "w": 1080, "h": 1920, "fps": 60 } ],
//        "scenes": [ { "id": "main", "canvas": "H", "name": "Main",
//                      "layers": [ { "id": "bars", "type": "test_pattern", "name": "Bars", "visible": true,
//                                    "settings": { ... }, "transform": { "fit": "inner", "x": 0, "y": 0, "w": 1920, "h": 1080 } } ] } ],
//        "active": { "H": "main", "V": "main-v" } }
//      Layer types: color, test_pattern, media, image; with --allow-devices also dshow_video, wasapi_input;
//      with --allow-browser also browser.
// Project v1 screen and window layers (D390 proposed) build only on a host started with --allow-screen-capture (which
// loads win-capture); otherwise they are listed unavailable ("forbidden"). Their targets come from the read-only RPC
// capture.listTargets -> { displays: [{id, name, width, height}], windows: [{id, title, exe}] } (screen_capture.h).
// Layers are listed bottom to top. Canvas ids are H and V (case-insensitive on input). A scene id may exist on both
// canvases; methods take an optional canvas and act on every canvas that has the scene when it is omitted (layers.list
// and layers.add need it when the scene is on both).
#pragma once

#include "campop.h"
#include "json.h"
#include "model.h"
#include "preview_edit.h"
#include "transition_ease.h"

#include <obs.h>

#include <atomic>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <vector>

class Studio {
public:
	struct Flags {
		bool allow_devices = false;
		bool allow_browser = false;
		bool allow_screen = false; // --allow-screen-capture: screen and window layers (D390 proposed)
	};
	struct LoadOptions {
		std::map<std::string, std::string> bases; // project v1 pathRef bases -> absolute directories
		bool skip_unavailable = false;            // build the rest when some layers cannot be built
		// Overlay browser layers: page URL per layer id (project v1 source.overlay; built by the Node caller with
		// feedQuery) and the relay page scope ("" none, "effects", "display"). The relay is one hidden browser
		// source (ujw:overlay-relay) that re-posts the overlay feed on BroadcastChannel 'rp-events' for pages such
		// as gg-burst. The ports are the host's own overlay server (set by the RPC layer, never by the caller).
		std::map<std::string, std::string> browser_urls;
		std::string relay_scope;
		uint16_t overlay_port = 0, overlay_feed_port = 0;
	};
	explicit Studio(Flags f) : flags_(f) {}
	~Studio();

	// Replaces the whole model. Refused (CONFLICT) while outputs_active. Throws rpc::Error.
	json::Value load(const json::Value &project, bool outputs_active, const LoadOptions &o);
	// No default argument above: GCC refuses "= {}" for a nested struct with member initializers inside its class.
	json::Value load(const json::Value &project, bool outputs_active) { return load(project, outputs_active, LoadOptions{}); }
	// Dry run for project v1: the build plan, device matches and what cannot be built. Creates nothing and opens no
	// device. Devices are listed (list-only; see devices.h) only with --allow-devices (D38).
	json::Value plan(const json::Value &project, const LoadOptions &o) const;
	json::Value get() const;
	void teardown();

	json::Value scenes_list(const std::string &canvas) const; // canvas "" = all
	json::Value scene_create(const json::Value &scene);
	json::Value scene_remove(const std::string &scene, const std::string &canvas);
	json::Value scene_activate(const std::string &scene, const std::string &canvas);
	// transitions.set / transitions.get (D239): per canvas {type: cut|fade, durationMs}.
	// type cut | fade (ms = duration) | stinger (file = pathRef {base, rel} of a video, resolved with the last load's
	// bases; point_ms = when the scene changes under it; the stinger's own length is the duration; D242; audio = its own
	// sound in the canvas mix, D244).
	// easing (D327 TR1): a curve id of transition_ease.h for a fade ("linear" = the plain libobs fade).
	// D391 (proposed), each over ms (0 = the switch cuts), libobs obs-transitions:
	//   slide     (slide_transition):         direction left|right|up|down
	//   swipe     (swipe_transition):         direction, swipe_in (the new scene swipes in over the old one)
	//   wipe      (wipe_transition, luma):    pattern = a luma image id (data/transitions/luma-wipes.json; the file
	//                                         <id>.png in obs-transitions' luma_wipes), softness 0..1, invert
	//   fadeColor (fade_to_color_transition): color #RRGGBB, point_pct 1..99 (where the scene changes, % of ms)
	// stinger and these four take the canvas's second transition object (st), swapped onto channel 0 like the stinger
	// and released when the type goes back to cut or fade. A type whose libobs transition is missing is refused
	// (UNAVAILABLE) and the canvas keeps what it had.
	struct TransitionSpec {
		std::string type = "cut";
		int64_t ms = 0;
		const json::Value *file = nullptr; // stinger
		int64_t point_ms = 0;              // stinger
		bool audio = true;                 // stinger
		std::string easing = "linear";     // fade
		std::string direction;             // slide, swipe
		bool swipe_in = false;             // swipe
		std::string pattern;               // wipe
		double softness = 0.03;            // wipe (OBS default)
		bool invert = false;               // wipe
		std::string color;                 // fadeColor
		int64_t point_pct = 50;            // fadeColor (OBS default)
		// move (MV1): any of moveEasing, moveFunction (choice ids), curve, zoom (numbers), checked against the Move
		// plugin's own properties (transitions.types move.settings); absent = the plugin's default
		json::Value move = json::Value::object();
	};
	json::Value transition_set(const std::string &canvas, const TransitionSpec &t);
	json::Value transitions() const;
	// transitions.types (D391 proposed): every type transitions.set takes, its fields, and whether this host can run it
	// now (its libobs transition is registered). { types: [{type, fields: [...], available}], wipes: [ids] } with the
	// luma image ids whose file is present.
	static json::Value transition_types();
	// transitions.forceComplete (D327 TR1): a running fade or stinger on that canvas jumps to its end scene now.
	// { canvas, completed } (completed false when nothing was running).
	json::Value transition_force_complete(const std::string &canvas);

	json::Value layers_list(const std::string &scene, const std::string &canvas) const;
	json::Value layer_add(const std::string &scene, const std::string &canvas, const json::Value &layer, int64_t index);
	json::Value layer_remove(const std::string &scene, const std::string &canvas, const std::string &layer);
	// Project v1 (D240): builds layer `layer` of scene `scene` from `doc` (the project after the change, as the UI server
	// saves it) with the options of the last load, on every canvas it has a placement on, sharing an existing source
	// (duplicates, the other canvas). The doc becomes the host's model document.
	// urls (optional): browserUrls/relayScope sent with layers.addFromProject, merged over the last load's.
	json::Value layer_add_model(const json::Value &doc, const std::string &scene, const std::string &layer,
				    const LoadOptions *urls = nullptr);
	json::Value layer_order_model(const json::Value &doc, const std::string &scene);
	// Mixer "Add audio" (D393 proposed): builds project audio source `audio` of `doc` (the project after the change)
	// like project.load does: a device source on the next free output channel, or the binding of a built layer's
	// source (volume, mute, tracks, monitoring). Refused with a plain sentence when the plan cannot build it; refused
	// when it is in the mixer already. The doc becomes the host's model document.
	json::Value audio_add_model(const json::Value &doc, const std::string &audio);
	// MU2 scene music. music.setScene: a scene's music {on, mood, volumeDb} (null = off) as the UI server saved it;
	// the active scene's bed follows at once (kEditFadeMs). music.status: what plays and why (scene_music::status plus
	// the scenes' settings and the library folder state).
	json::Value music_set_scene(const std::string &scene, const json::Value &music);
	json::Value music_status() const;
	json::Value music_preview(const std::string &mood); // MU2 Listen, "" stops
	// Mixer remove (D393 proposed): `doc` no longer has audio source `audio`. A device source leaves its channel and is
	// released (parked instead when the watchdog has it as missing: its destroy may never return); a layer's source is
	// unbound (no tracks, no monitoring) and stays metered. removed false when the host had not built it.
	json::Value audio_remove_model(const json::Value &doc, const std::string &audio);
	// AU2 strip tools: `doc` holds the changed `filters` of audio source `audio`; they are applied in place on the
	// source it is bound to (audio_tools::apply_filters: never a rebuild). Returns {audio, filters (as libobs holds them)}.
	json::Value audio_filters_model(const json::Value &doc, const std::string &audio);
	// --test-hooks: audio_tools::measure on the source bound to project audio source `audio` (blocks for skip+ms).
	json::Value audio_measure(const std::string &audio, uint32_t skip_ms, uint32_t ms, uint32_t bin_ms = 0);
	// R1 phase 6c (D458): character voice on project sound `audio` (voice_filter.h). chain null = Off. One call, no
	// rebuild; the filter crossfades. voice_status: {audio, on, label, latencyMs}.
	json::Value voice_apply(const std::string &audio, const json::Value &chain, const std::string &label);
	json::Value voice_status(const std::string &audio);
	json::Value layer_set_visible(const std::string &scene, const std::string &canvas, const std::string &layer, bool visible);
	json::Value layer_set_locked(const std::string &scene, const std::string &canvas, const std::string &layer, bool locked);
	// Effect editor (D260): replaces a layer's effects on every canvas (project v1 layers only).
	json::Value layer_set_effects(const std::string &scene, const std::string &layer, const json::Value &effects);
	// D517 L4b: items = [{layer, effects}] (1..kMaxEffectsMany, each layer once) of one scene; all change on the same
	// frame or none does (studio.cpp).
	static constexpr size_t kMaxEffectsMany = 64;
	json::Value layers_set_effects_many(const std::string &scene, const json::Value &items);
	json::Value layer_set_placement(const std::string &scene, const std::string &canvas, const std::string &layer,
					const json::Value &patch);
	json::Value layer_move(const std::string &scene, const std::string &canvas, const std::string &layer, int64_t index,
			       const std::string &dir);
	// Preview mouse editing (preview_edit.h): the visible layers of the canvas's active scene that have a project v1
	// placement, topmost first, as rectangles. false: no such canvas / scene, or not a project v1 model.
	bool preview_items(const std::string &canvas, std::string &scene, std::vector<pedit::Item> &top_first,
			   bool wait = true) const;
	// --test-hooks only (preview.editSim): forces non-blocking preview_items to return "busy" while true.
	void set_test_preview_busy(bool busy) { test_preview_busy_ = busy; }

	// Panic (panic.h): hides every visible browser layer (overlays and effect pages) on every scene of every canvas
	// and returns what it hid; restore_layers shows those again (skipping layers that no longer exist or were shown
	// meanwhile). The overlay relay is not a scene item and is left alone.
	struct LayerRef {
		std::string canvas, scene, layer;
	};
	std::vector<LayerRef> hide_browser_layers();
	size_t restore_layers(const std::vector<LayerRef> &refs);

	// ---- camera pop (D487, campop.h) ----
	// campop.set: {on, alwaysVisible, layers: [project layer ids], motion?: {fromScale, steps, inMs, outMs}, key?,
	//   fx?: {enabled: ["grow"|"punch"|"flip"|"neon"|"bounce"|"squash"|"slide"|"rim"|"tilt"|"spotlight"|"takeover"], seed?,
	//   weights?: {name: w}, punch?, flip?, neon?: {color: 0xRRGGBB, rimPct, glowPct}, bounce?: {..., audioSource}, squash?,
	//   slide?, rim?: {min, attackMs, releaseMs}, tilt?: {inMs, outMs, yawDeg, pitchDeg, swayDeg, swayMs, sheen, sheenMs,
	//   sheenEveryMs}, spotlight?: {dim, inMs, outMs, cooldownMs, dimLayers: [game layer ids]}, takeover?: {maxPct, inMs,
	//   outMs, holdMs, cooldownMs, underLayers: [game layer ids]}}} (D491; campop.h). Each new pop picks one of the
	//   enabled effects (spotlight and takeover are never picked: the big-moment trigger adds them to a pop). on:false and
	//   alwaysVisible:true are applied even when the rest of the call is refused (D491 review fixes: never lost).
	//   neon and the spotlight dim are ujw_pass filters ("neon" on each camera item, "dim" on each game item of a scene
	//   with a camera item) on the item's OWN wrapper (ujw_effects_wrap; one is made with the stage-and-commit swap when
	//   the layer has none), never on the shared source: other items of that source (the other canvas, another scene, a
	//   duplicate) are never touched. Added here, never on the tick; the tick only sets their strength, 0 at rest (the
	//   filter then draws nothing). A camera with a mask effect (circle, rounded, image, gradient, corner pin, blinds)
	//   gets no neon (the glow follows the rectangle); with a shadow or glow the neon goes before it, on the box edge.
	// While on and not alwaysVisible, every item of those layers (every scene, every canvas) is hidden at rest and
	// shown, grown, held, shrunk and hidden again by the pop timeline; the model's own visibility (the eye) is kept and
	// a layer the user hid stays hidden. Off or alwaysVisible: the layers show as the model says, at full size. The
	// item is changed once per video frame on the graphics thread (an obs tick callback that never waits for the model
	// lock: a busy frame is skipped and counted). The project file is never touched. Returns campop_status().
	json::Value campop_set(const json::Value &p);
	// A pop the overlay child's guards admitted ("start") or a trigger that lengthens the one that is up ("extend");
	// durationMs = effects.campop.durationMs. Any thread; never takes the model lock. Returns {phase, up, endInMs}.
	json::Value campop_trigger(const std::string &phase, uint32_t duration_ms, const std::string &source);
	// {on, alwaysVisible, layers, key, motion, fx, effect, up, phase, step, scale, starts, extends, busyTicks, ticks,
	//  trace?}
	// trace (with_trace): the last frames where the picture changed, ms after the first trigger of the pop (parity
	// evidence against the legacy step times).
	// probe_layer: with_trace, the item of this layer is read back instead of the first target (tests).
	json::Value campop_status(bool with_trace, const std::string &probe_layer = std::string()) const;
	// D491 review fix: the host's own fail-safe. fn returns true while something can decide pops (Overlay::campop_decider,
	// lock-free: it is asked once per frame). No fn (no overlay child) = nothing can. While nothing can, the camera
	// shows at its base look and a pop that was up ends, whatever campop.set said: a closed launcher or a dead overlay
	// child never leaves the camera hidden. campop_test_decider: tests only (-1 = no override, 0 dead, 1 alive).
	void campop_set_decider(std::function<bool()> fn);
	void campop_test_decider(int alive) { cp_test_alive_ = alive < 0 ? -1 : alive ? 1 : 0; }
	// Tests only: the voice bounce reads this mic level (0..1 linear peak) instead of the meter; < 0 = the meter again.
	void campop_test_voice(double level) { cp_test_voice_ = level; }

	// Latest meter peak (dBFS; -inf when silent or muted) of the source bound to project audio source `audio_id`
	// (a device global or a layer's audio). Never blocks: 1 found, 0 no such source, -1 the model is busy (another
	// thread holds it, e.g. project.load). For the cam-pop mic feed (overlay.h); any thread.
	int audio_peak_db(const std::string &audio_id, float &peak_db) const;
	// frames.grab (frames.h): a strong reference to the shared source behind layer `layer_id` (first match in any
	// scene on any canvas; a duplicate resolves to its target's source; a layer's effects wrapper is never returned).
	// The caller releases it. type = the layer type. Throws rpc::Error: no such layer, layer has no source / video.
	obs_source_t *layer_source_ref(const std::string &layer_id, std::string &type) const;
	// D413 clean gameplay recording (outputs.h): a new reference to the shared source of the project's capture-card
	// layer (a project v1 layer whose device has kind "capture-card"; the first one, H canvas scenes first). It is the
	// shared source itself, never a layer's effects wrapper, so no crop, effect or overlay reaches it. The caller
	// releases it. nullptr and `why` (plain words) when the project has none. `layer` = that layer's id.
	obs_source_t *game_source_ref(std::string &layer, std::string &why) const;
	// D413 review L3: game_source_ref without waiting for the studio's lock (the record start path): -1 = the lock is
	// busy, 0 = none (why), 1 = ref (a new reference), its layer and whether it waits for its device.
	int game_source_try(obs_source_t *&ref, std::string &layer, bool &waiting, std::string &why) const;
	// Audio health (D297 proposed; audio_health.h). no_data_ms: a source with no audio packet for this long is
	// "missing" (0 = not configured: receiving is reported as null). recreate: the watchdog replaces a missing device
	// audio source (a fresh libobs source, same type/settings/volume/mute/tracks/monitoring/sync offset/balance/flags/
	// filters, same output channel), at most max_recreates attempts per source per load, at most one attempt per
	// no_data_ms; the replaced one is parked, never destroyed while running. max_parked bounds the parked sources per
	// process (they survive project reloads); at the limit the watchdog stops restarting and says to restart Ujwalam.
	// A restarted source counts as recovered only once the new one delivers audio packets.
	struct AudioHealthCfg {
		uint32_t no_data_ms = 0;
		uint32_t max_recreates = 0;
		uint32_t max_parked = 0;
		uint32_t steady_reset_ms = 0; // D452: ok this long resets a source's restart count (0 = never)
		bool recreate = false;
	};
	void set_audio_health(const AudioHealthCfg &c);
	// The pre-stream / pre-recording readiness view: every project device audio source with state ok | starting |
	// missing | inactive | unknown, receiving, lastDataMs, recreates; warnings ("Game audio missing"); recent events.
	json::Value audio_health() const;
	void audio_watch_tick(); // one watchdog pass (the audio_health.h ticker thread calls it)
	// --test-hooks only (methods.cpp): a project-style device audio global on the next output channel backed by the
	// host's fake source type ujw_test_audio (audio_health.h); stall stops / restarts its packets (simulated dead device).
	json::Value test_audio_add(const std::string &id, const std::string &name);
	json::Value test_audio_stall(const std::string &id, bool stall);
	// --test-hooks: that test global's destroy will never return (audio_health.h hangDestroy; shutdown guard test).
	json::Value test_audio_hang_destroy(const std::string &id);
	// --test-hooks: the source-level settings the watchdog must carry over (sync offset, balance, flags, filters):
	// set them on a test global (any field present) and read them back.
	json::Value test_audio_config(const std::string &id, const json::Value &set);
	// mixer.list: every metered sound, then (2026-11-18, A2) one row per project device sound the host could not build
	// (its device was not connected at load, or never opened): {id: "audio:<id>", audioSource, name, waiting: true,
	// message, active false, no meter}. The studio shows it as "Waiting for <device>".
	json::Value mixer_list() const;
	// mixer.levels (B9, 2026-11-18): the meters only, {busy, levels: [{id, peakDb, magnitudeDb}]} with the ids of
	// mixer.list. Never waits for the model lock (busy true and no levels while a load holds it). peakDb is the highest
	// peak of the last ~300 ms (B8: a short peak between two reads is not lost), so every reader sees it.
	json::Value mixer_levels() const;
	json::Value mixer_set_volume(const std::string &id, const double *mul, const double *db);
	json::Value mixer_set_mute(const std::string &id, bool muted);
	json::Value mixer_set_cue(const std::string &id, bool cue);
	// Track routing (D273): the project audio.tracks this source goes to (bit n of its mixers = track n; every output
	// encodes track 1). Project v1 sources with an audio.sources entry only.
	json::Value mixer_set_tracks(const std::string &id, const std::vector<std::string> &tracks);

	// Canvas video for encoders: "H" -> obs_get_video(), "V" -> V canvas video. nullptr if absent.
	video_t *canvas_video(const std::string &canvas) const;
	bool canvas_size(const std::string &canvas, uint32_t &w, uint32_t &h, uint32_t &fps) const;
	json::Value canvases_json() const;

	static std::string norm_canvas(const std::string &c); // "h" -> "H"; "" if not H/V

	// ---- device hot-plug (D329; device_watch.h) ----
	// The device list every project build and the watcher use: the --test-hooks fake list when one is set
	// (devices.testSet), else devices::enumerate() with --allow-devices, else nothing (has = false; D38).
	devices::List list_devices(bool &has) const;
	// --test-hooks: replaces the device list with `l` (nullptr: back to the real one). Capture layers are then built on
	// ujw_test_capture and allowed without --allow-devices.
	void set_test_devices(const devices::List *l);
	bool test_devices() const;
	// After a device list change: true if some bound capture source's device is no longer listed (the watcher then
	// lists again after a short pause before it acts, so a glitch in one listing never unbinds a working source).
	bool device_loss_pending(const devices::List &l);
	// Reconciles every capture source with the list (devices::reconcile): binds waiting sources whose device arrived
	// (obs_source_update with the new video_device_id; only that source re-activates), marks sources whose device left
	// as waiting (their last frame is cleared; the device graph and every encoder and output are left alone). Bumps the
	// device seq. `removed`: interface paths the watcher saw leave since the last pass (a bound source whose device is
	// one of them is reactivated even when it is listed again, devices.h reconcile).
	// Codex review fix: a bind (or a build with a device) is only an attempt. The source is "connecting" until it
	// delivers a frame (its last frame is cleared before each attempt, so a picture means a new frame). Without a
	// frame after kConnectDelaysMs[attempt - 1] the same source is updated again (re-activation), with backoff, at
	// most kConnectAttempts times; then it stays "connecting" with a message until the device is plugged in again.
	// Encoders and outputs are never touched.
	// Returns {seq, changes:[{layer, device, action: bound | lost | retry, matchedBy?, attempt?, message?}]}.
	// `event` false (a connect check, no device event): the seq moves only when a source changed state.
	json::Value devices_changed(const devices::List &l, const char *why, const std::vector<std::string> &removed = {},
				    bool event = true);
	// host.status "devices": {seq, listed, waiting:[{layer, device, message}], connecting:[{layer, device, attempt,
	// message?}], connected:{deviceId: bool}} (no listing).
	json::Value devices_status() const;
	// Where connect checks are asked for (the device watcher's check_after; null: none).
	void set_check_scheduler(std::function<void(uint32_t)> f);
	static constexpr uint32_t kConnectAttempts = 5;
	// After the fast attempts a capture source without a picture is still tried, once a minute, for as long as it stays
	// without one (2026-11-18, A3: before, it gave up after about 75 s until the device was plugged in again).
	static constexpr uint32_t kSlowRetryMs = 60000;
	// devices.rescan ("Try again", 2026-11-18): every capture source without a picture is activated again now (its attempts
	// start over); device sounds that failed to open are tried again. Returns {retried}. The caller then runs a device
	// pass (binds what arrived) and rebuild_missing_files.
	json::Value devices_rescan();
	// Image and media layers whose file was missing at load (skipped as unavailable) are built now when their file is
	// there (layer_add_model with the host's model document; then the project order). Copies of them too. Returns the
	// number built. The model document and its saved state are not changed.
	uint32_t rebuild_missing_files();

private:
	obs_source_t *game_source_locked(std::string &layer, bool &waiting, std::string &why) const; // m_ held
	struct Meter;
	struct Src { // one libobs source; shared by every item that shows it (H, V, duplicates)
		obs_source_t *src = nullptr;
		std::shared_ptr<Meter> meter;
		std::string owner;    // layer id that owns it
		std::string audio_id; // project audio source id bound to it
		std::string audio_name; // its project name ("Mic", "Game"): the mixer row name
		uint64_t created_ns = 0; // os_gettime_ns at wrap (start-up grace for the audio watchdog)
		// Capture layers (D329): the project device id, the win-dshow id the source was given, and whether it waits for
		// its device (built without one, or the device was unplugged). Guarded by the studio mutex.
		std::string device, bound_id, problem, matched_by;
		std::string overlay_rel; // project v1 overlay file.rel when built from an overlay
		bool waiting = false;
		bool silent = false; // media layer built with the audio drop filter (no sound wanted)
		uint32_t binds = 0; // device binds after the build (arrivals)
		// Bound but no frame seen since the last activation attempt (Codex review fix): attempts made, and when the
		// last one was made (os_gettime_ns).
		bool connecting = false;
		uint32_t attempts = 0;
		uint64_t attempt_ns = 0;
		~Src();
	};
	struct Layer {
		std::string id, name, type;
		json::Value settings, transform; // host test format
		json::Value placement;           // project v1
		std::string dup_of;              // project v1 duplicate: target layer id
		bool visible = true;
		bool locked = false;
		std::shared_ptr<Src> src;
		// project v1 layer.effects: the item shows `fx` (a private ujw_effects_wrap over src->src, effects.h) instead
		// of the shared source; the placement crop is applied by the wrapper. `fx` is this layer's own strong reference.
		// D515: items of one canvas with the same source and the same wrapper state (effects, crop, and the box when a
		// shadow or glow needs it) show ONE wrapper (each item holds its own reference; libobs frees it with the last),
		// so the Move transition matches them across scenes like plain layers. fx_key is that state ("" = never shared:
		// a camera pop target, whose wrapper carries per-item filters).
		std::vector<model::Effect> effects;
		obs_source_t *fx = nullptr;
		std::string fx_key;
		obs_sceneitem_t *item = nullptr;
	};
	struct Scene {
		std::string id, name, canvas;
		obs_scene_t *scene = nullptr;
		std::vector<Layer> layers; // bottom to top
	};
	struct Canvas {
		std::string id;
		uint32_t w = 0, h = 0, fps = 0;
		obs_canvas_t *vc = nullptr; // V only; H is the main canvas
		std::string active;
		// Scene transition (D239): channel 0 holds a fade transition whose child is the active scene. type "cut"
		// (default) switches at once; "fade" over ms. The UI server sets it (transitions.set) from the project file
		// while flag `transitions` is on.
		obs_source_t *tr = nullptr; // fade (also used for cuts)
		obs_source_t *st = nullptr; // stinger or a D391 type (slide, swipe, wipe, fadeColor), while the type is one of them
		obs_source_t *routed = nullptr; // the transition on channel 0
		std::string tr_type = "cut";
		uint32_t tr_ms = 0;
		std::string tr_ease = "linear"; // fade or shader-style easing curve (D327 TR1)
		bool tr_fallback = false;       // a shader style whose shader failed: it runs as a fade on tr (no st)
		std::string st_ref; // "base:rel" of the stinger file
		uint32_t st_point = 0;
		bool st_audio = true; // the stinger's own sound in the canvas mix (Meld "audio" switch)
		std::string st_kind;  // libobs id of st
		json::Value st_info;  // D391: the type's own fields as transitions() reports them (object; null for a stinger)
	};
	struct Global { // project v1 audio device source on a main-canvas output channel
		std::shared_ptr<Src> src;
		uint32_t channel = 0;
		uint32_t recreates = 0; // audio watchdog restart attempts so far (failed creates count)
		uint64_t attempt_ns = 0; // os_gettime_ns of the last attempt (one attempt per no_data_ms)
		uint64_t ok_since_ns = 0; // D452: os_gettime_ns since the source has been ok without a break (0 = not ok)
		bool missing = false, gave_up = false;
	};

	// ---- camera pop (D487) ----
	struct CamPop {
		bool on = false, always = false;
		std::vector<std::string> layers;
		std::string key, source;
		campop::Timeline tl;
		bool hooked = false;
		uint64_t starts = 0, extends = 0, ticks = 0, busy = 0;
		int64_t first_ms = 0;    // first trigger of the pop that is up (trace times are after it)
		campop::Sample last;     // last sample applied by the tick
		bool last_set = false;
		int64_t last_t = 0;
		std::vector<json::Value> ztrace; // D491 e: every freeze-zoom frame of the last pop {t, freeze, zoom}      // D491 e: the host time (now_ms) of that tick (tests line the trace up with it)
		std::vector<json::Value> trace; // newest last, at most kTrace
		uint64_t gen = 0;        // campop.set count: a tick that read an older layer list applies nothing
		bool wanted = false;     // campop.set was called: a project load (teardown unhooks) hooks the tick again
		std::vector<std::string> fx_on; // D491: the effects switched on (names), for the status
		uint32_t neon_color = 0x83a1dc; // D491 neon: 0xRRGGBB, rim and glow in % of the shorter side
		double neon_rim = 1.2, neon_glow = 4.0;
		bool spot_on = false;            // D491 b: the spotlight switch
		std::vector<std::string> dim_layers; // the game layers the spotlight dims
		uint64_t spots = 0, dead = 0;    // spotlights started; ticks with no decider alive
		bool take_on = false;            // D491 c: the V takeover switch
		std::vector<std::string> take_under; // the layers a takeover may cover (the game)
		uint64_t takes = 0;              // takeovers started
		bool freeze_on = false;          // D491 d: the freeze-zoom switch
		std::vector<std::string> freeze_layers; // the game layers a freeze-zoom freezes
		uint64_t freezes = 0;            // freeze-zooms started
		// D491 d (L4): a switch turned off while its look still shows on the pop that is up keeps its filter (fading to
		// none) until that pop has ended; the next campop.set or a trigger after it then takes the filter away
		struct Linger {
			bool neon = false, tilt = false, dim = false, freeze = false;
			bool any() const { return neon || tilt || dim || freeze; }
		} linger;
		double tilt_sheen = 0.35;        // D491 c card tilt: the sheen strength (the tilt filter's colour)
		std::string voice_src;           // bounce: the project audio source id of the mic
		campop::Smooth voice;            // bounce: the smoothed voice share
		int64_t voice_t = 0;             // bounce: last tick that stepped it
		bool alive = true;               // the decider was alive on the last tick
	};
	// D491 filters (neon on camera items, dim on game items), under m_ (the tick sets their strength with m_ held).
	// key = kind ":" canvas "/" scene id "/" layer id (a scene id repeats on H and V).
	struct CamPopFilter {
		obs_source_t *filter = nullptr;      // our reference
		obs_weak_source_t *parent = nullptr; // the item's own wrapper it was added to
		char kind = 'n';                     // 'n' neon (neon, rim), 'd' spotlight dim, 't' card tilt (D491 c), 'z' freeze (D491 d)
	};
	std::map<std::string, CamPopFilter> cp_filt_;
	struct CamPopWant {
		bool neon = false, spot = false, tilt = false, freeze = false;
		double sheen = 0.35;
		std::vector<std::string> layers, dim_layers, freeze_layers;
	};
	CamPopWant campop_want() const; // cp_m_
	bool campop_neon_target(const Layer &l, const std::vector<model::Effect> &fx, const CamPopWant &w) const;
	bool campop_tilt_target(const Layer &l, const CamPopWant &w) const;
	bool campop_dim_target(const Scene &sc, const Layer &l, const CamPopWant &w) const;
	bool campop_freeze_target(const Scene &sc, const Layer &l, const CamPopWant &w) const;
	// D491 c takeover, m_ held: the takeover box of camera item l (scene sc), worked out once per takeover (k.take_id)
	// from the scene's other layers (campop::takeover_box) and kept in cp_take_ until the next one.
	// D491 d: pad = the item's effects outset (what it draws past its box): kept off the info layers too.
	campop::Box campop_take_box_locked(const Scene &sc, const Layer &l, const campop::Sample &k, const std::vector<std::string> &cams,
					   const std::vector<std::string> &under, double pad);
	std::map<std::string, campop::Box> cp_take_; // under m_
	uint64_t cp_take_id_ = 0;
	// D491 e (review LOW 3), under m_: the scene on air per canvas when the freeze-zoom began; only its freeze filters
	// draw the frozen frame (a scene switch, a transition or a preview of another scene never copies a second frame)
	std::map<std::string, std::string> cp_frz_scenes_;
	// Never on the graphics thread (takes m_): the wrappers and filters above follow the switches and the layer lists
	// (after campop.set, a project load, a layer add or remove and an effects swap). A layer that needs a wrapper and
	// has none gets one (restage_items_locked); a wrapper made for the camera pop stays until the next load (it only
	// draws its source). clear: every filter.
	void campop_neon_sync();
	void campop_neon_clear();
	// The stage-and-commit item swap of layer_set_effects (D260), for any list of layers: each gets a new item over a
	// new wrapper with `effects` (or none: wrap false and no effects), placed and hidden, then swapped in, in one scene
	// update per scene. Throws before the commit (nothing visible changed); the commit cannot fail.
	struct Restage {
		Scene *s;
		Layer *l;
		std::vector<model::Effect> effects;
		bool wrap;
		bool share = true; // D515: may show a wrapper another item of the canvas shows (false: a wrapper of its own)
	};
	void restage_items_locked(std::vector<Restage> &todo); // the entries name distinct layers
	void effects_todo_locked(const std::string &sid, const std::string &lid, const std::vector<model::Effect> &fxs,
				 std::vector<Restage> &todo);
	// D515 (m_ held). fx_share_key: the state a wrapper for layer l on canvas cv with effects fxs is shared by (source,
	// effects, crop, box when a shadow or glow uses it); "" without effects. fx_wrapper_locked: a new reference to the
	// wrapper an item with that state shows: an existing one of another item on the canvas when `share` and one matches,
	// else a new chain named `name`. key gets the share key ("" when not shared). fx_users_locked: how many items show w.
	std::string fx_share_key(const std::string &cv, const Layer &l, const std::vector<model::Effect> &fxs) const;
	obs_source_t *fx_wrapper_locked(const std::string &cv, const Layer &l, const std::vector<model::Effect> &fxs,
					const std::string &name, bool share, std::string &key);
	size_t fx_users_locked(const obs_source_t *w) const;
	mutable std::mutex cp_dm_; // the decider fn only; a leaf (the fn reads an atomic)
	std::function<bool()> cp_decider_;
	std::atomic<int> cp_test_alive_{-1};
	std::atomic<double> cp_test_voice_{-1.0};
	bool campop_alive() const;
	json::Value campop_set_checked(const json::Value &p); // campop_set without its "off is never lost" catch
	static constexpr size_t kCamPopTrace = 64;
	static constexpr size_t kCamPopZTrace = 400; // D491 e: freeze-zoom frames (a 2.2 s freeze at 60 fps is about 130)
	mutable std::mutex cp_m_; // CamPop only; taken alone or inside m_, never the other way (the tick only tries m_)
	CamPop cp_;
	static void campop_tick_cb(void *param, float seconds);
	void campop_tick();
	void campop_unhook();
	void campop_rehook(); // after a load: the tick again, when campop.set was called before
	// m_ held: true when the camera pop hides this layer's items right now; the look its items get (rest otherwise).
	bool campop_hides(const std::string &layer_id) const;
	campop::Sample campop_look(const std::string &layer_id) const;
	// m_ held: the item visibility a layer should have (its model visibility unless the camera pop hides it).
	// Only project v1 layers (with a placement) take part: the tick moves those alone.
	bool item_shown(const Layer &l) const { return l.visible && (l.placement.is_null() || campop_audio_layer(l) || !campop_hides(l.id)); }
	// A layer whose source carries its own device audio into the mix (a capture with device audio on). A hidden scene
	// item drops out of the audio mix, so the camera pop leaves such a layer alone (shown, full size) and reports it.
	static bool campop_audio_layer(const Layer &l);
	// m_ held: puts the pop's visibility, size, offset, tilt and glow on every item of the target layers (the tick's
	// work). At rest every value is the placement's own, so nothing is left behind.
	// under: the layers a takeover may cover (only read while s.take > 0).
	// filters: false = the items only (a layer dropped from the list mid-pop): the dim and freeze filters keep their values.
	void campop_apply_locked(const campop::Sample &s, bool active, const std::vector<std::string> &layers,
				 const std::vector<std::string> &under = {}, bool filters = true);
	// m_ held: what the first target item holds {canvas, layer, visible, w, h, baseW, baseH, x, y} (bounds and centre
	// in canvas px, read back from the item), or null when no item is a target. For the trace and campop.status.
	json::Value campop_probe_locked(const std::vector<std::string> &layers) const;

	Flags flags_;
	mutable std::mutex dev_m_;      // the device list state below (never held while calling into libobs)
	std::atomic<bool> test_preview_busy_{false};
	bool test_list_on_ = false;
	devices::List test_list_;
	mutable devices::List last_list_; // newest list seen (a build or a watcher pass); host.status reads it
	mutable bool have_list_ = false;
	std::atomic<uint64_t> dev_seq_{0};
	std::function<void(uint32_t)> check_; // guarded by dev_m_
	// Connect attempts (studio mutex held): counts one more attempt on `s`; with `update`, clears its last frame and
	// re-activates it (obs_source_update with video_device_id = obs_id); without, notes the build-time activation.
	void connect_attempt(Src &s, const std::string &obs_id, bool update);
	// Connect checks (studio mutex held): retries sources that are still without a frame; returns the retries as
	// changes and asks the scheduler for the next check.
	bool connect_checks(json::Value &changes, const char *why); // true: a source got a frame or was retried
	void schedule_connect_check();
	static bool has_frame(const Src &s);
	void note_list(const devices::List &l) const;
	std::vector<std::shared_ptr<Src>> capture_srcs() const;
	const json::Value *model_device(const std::string &id) const;
	// A2 (2026-11-18): project device sounds (microphone, audio-output) that are not built while their device is listed
	// are built now (the audio_add_model build). At most kAudioTries tries per sound while its device stays listed (a
	// device Windows will not open is not hammered); devices_rescan starts over. Studio mutex held.
	static constexpr uint32_t kAudioTries = 3;
	std::map<std::string, uint32_t> audio_tries_;
	// Layers the last load_model skipped as unavailable (rebuild_missing_files looks at their files again).
	std::set<std::string> unbuilt_layers_;
	void bind_waiting_audio(const devices::List &l, json::Value &changes, const char *why);
	// The project device sounds that are not built: {audio id, device id} (studio mutex held).
	std::vector<std::pair<std::string, std::string>> unbuilt_device_audio() const;
	// One mixer row per metered source, in mixer order (project device sounds, then layer sounds with a project entry,
	// then the rest); f(src, id, scene or null, layer or null).
	void each_mixer_src(const std::function<void(const Src &, const std::string &, const Scene *, const Layer *)> &f) const;
	AudioHealthCfg health_;
	std::vector<std::shared_ptr<Src>> parked_; // replaced device audio sources (released in ~Studio only)
	std::vector<json::Value> audio_events_;    // newest last, at most kAudioEvents
	uint64_t audio_seq_ = 0;
	void audio_event(const char *kind, const Global &g, const std::string &text);
	bool recreate_global(Global &g);
	std::string audio_state(const Global &g, uint64_t now, int64_t &last_ms) const;
	bool parked_full() const { return health_.max_parked && parked_.size() >= health_.max_parked; }
	mutable std::recursive_mutex m_;
	std::unique_ptr<ease::Easer> easer_; // created at the first eased fade; reset in teardown (before the transitions go)
	std::vector<Canvas> canvases_;
	std::vector<Scene> scenes_;
	std::vector<Global> globals_;
	obs_source_t *bound_audio_ref(const std::string &aid) const; // AU2: a new reference or null
	// D458: the last voice chosen per project sound, put back whenever that sound's source is built again (device
	// re-plug, project reload) and kept in place after strip tool changes.
	struct VoiceSet {
		json::Value chain;
		std::string label;
	};
	std::map<std::string, VoiceSet> voices_;
	void voice_reattach(obs_source_t *src, const std::string &aid);
	// AU3 ducking: the libobs name of the mixer source of project sound `aid` (a sidechain), or "" and a plain reason.
	std::string duck_name(const std::string &aid, std::string &why) const;
	// AU3: every strip's duck tool finds its sound again (after the mixer changed).
	void refresh_ducks();
	struct MusicCfg {
		bool on = false;
		std::string mood;
		double db = 0;
	};
	std::map<std::string, MusicCfg> music_cfg_; // MU2: scene id -> its music (from the project, music.setScene)
	void music_from_doc(const json::Value &doc);
	void music_from_plan(const model::Plan &p);
	// Cues the bed of `scene` (the main canvas's active scene) with out_ms / in_ms of fade.
	void music_cue(const std::string &scene, uint32_t out_ms, uint32_t in_ms);
	// AU3: every strip's duck tool that uses the source named `name` lets go of it (before that source is retired).
	void unbind_ducks(const std::string &name);
	std::string format_; // "project-v1" or "ujwalam-host-test"
	json::Value model_doc_;
	LoadOptions last_opts_; // of the last project v1 load (layer_add_model builds with them)
	bool dirty_ = false;
	obs_source_t *relay_ = nullptr; // overlay relay browser source (showing and active while it exists)
	std::string relay_scope_;
	void make_relay(const LoadOptions &o);
	void drop_relay();

	Canvas *canvas(const std::string &id);
	const Canvas *canvas(const std::string &id) const;
	Scene *scene(const std::string &id, const std::string &canvas);
	const Scene *scene(const std::string &id, const std::string &canvas) const;
	std::vector<Scene *> scenes_named(const std::string &id, const std::string &canvas);
	Scene *one_scene(const std::string &id, const std::string &canvas);
	void make_canvases(const std::vector<model::Canvas> &defs, const std::map<std::string, bool> &mix);
	Scene &new_scene(const std::string &id, const std::string &name, const std::string &canvas);
	Scene &make_scene(const json::Value &def);
	Layer make_layer(Scene &s, const json::Value &def);
	obs_source_t *create_source(const Scene &s, const std::string &layer_id, const std::string &type,
				    const json::Value &settings);
	std::shared_ptr<Src> wrap(obs_source_t *src, const std::string &owner);
	std::shared_ptr<Src> make_src(const model::Source &spec, const std::string &layer);
	std::shared_ptr<Src> find_src(const std::string &owner);
	void add_item(Scene &s, Layer &l);
	void apply_transform(const Scene &s, Layer &l);
	void apply_placement(Layer &l);
	void apply_order(Scene &s);
	void destroy_layer(Layer &l);
	void destroy_scene(Scene &s);
	void set_channel(Canvas &c, Scene *s, bool animate = false);
	json::Value load_model(const json::Value &doc, const LoadOptions &o);
	json::Value load_test_format(const json::Value &project, const LoadOptions &o);
	json::Value scene_json(const Scene &s) const;
	json::Value layer_json(const Scene &s, const Layer &l) const;
	std::shared_ptr<Src> find_audio(const std::string &id);
	model::Options model_options(const json::Value &doc, const LoadOptions &o, devices::List &list, bool list_devices) const;
};
