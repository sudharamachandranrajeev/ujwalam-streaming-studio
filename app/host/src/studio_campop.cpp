// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: camera pop in the studio (D487; timeline in campop.h, contract in studio.h). The overlay child decides
// when (chat, voice, random; effect guards), this file moves the camera layer: once per video frame, on the graphics
// thread, before the frame is drawn, so every step lands on a frame and the layout never jumps.
// D491 effects: grow, zoom punch + shake, flip + swing, neon frame + glow, voice bounce, squash and stretch, slide-in,
// voice rim, card tilt, the spotlight dim and the V takeover (campop.h). Size, centre offset and tilt are put on the
// scene item; the neon glow (neon, rim), the card tilt and the dim are ujw_pass filters on the item's own wrapper, added
// here outside the tick (campop_neon_sync) and only turned up and down by the tick. At rest every value is the
// placement's own.
// Fail-safe (D491 review fix): with no decider alive (the overlay child that pops the camera is gone, or there is no
// overlay at all, or it stopped sending its heartbeat: Overlay::campop_decider) the tick shows every target at its base
// look and ends the pop, whatever campop.set said.
#include "studio.h"
#include "platform_ids.h"
#include "effects.h"
#include "log.h"
#include "rpc_server.h"

#include <util/platform.h>

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <regex>

using rpc::Error;

namespace {

int64_t now_ms()
{
	return (int64_t)(os_gettime_ns() / 1000000ULL);
}

// Test seam (host tests only): UJWALAM_TEST_CAMPOP_RESTAGE_FAIL=1 with UJWALAM_HEADLESS=1 acts as if giving camera pop
// targets a wrapper of their own failed (D515 review), so the "no pop filter on a shared wrapper" guard can be tested.
// It only ever leaves a pop plainer.
bool test_campop_restage_fail()
{
	const char *h = std::getenv("UJWALAM_HEADLESS");
	const char *f = std::getenv("UJWALAM_TEST_CAMPOP_RESTAGE_FAIL");
	return h && f && std::strcmp(h, "1") == 0 && std::strcmp(f, "1") == 0;
}

double pnum(const json::Value &p, const char *k, double def)
{
	const json::Value *v = p.find(k);
	return v && v->is_number() && std::isfinite(v->as_double()) ? v->as_double() : def;
}

bool has_layer(const std::vector<std::string> &ls, const std::string &id)
{
	return std::find(ls.begin(), ls.end(), id) != ls.end();
}

const char *phase_name(char p)
{
	return p == 'i' ? "in" : p == 'h' ? "hold" : p == 'o' ? "out" : "rest";
}

double r4(double v)
{
	return std::round(v * 10000.0) / 10000.0;
}

void sample_json(json::Value &e, const campop::Sample &s)
{
	e.set("effect", campop::fx_name(s.fx));
	e.set("sx", r4(s.sx));
	e.set("sy", r4(s.sy));
	e.set("dx", r4(s.dx));
	e.set("dy", r4(s.dy));
	e.set("rot", r4(s.rot));
	e.set("glow", r4(s.glow));
	e.set("slide", r4(s.slide));
	e.set("dim", r4(s.dim));
	e.set("take", r4(s.take));
	e.set("yaw", r4(s.yaw));
	e.set("pitch", r4(s.pitch));
	e.set("sheen", r4(s.sheen));
	e.set("freeze", r4(s.freeze));
	e.set("zoom", r4(s.zoom));
}

// D491: masks the neon rim cannot follow (it is drawn on the rectangle's edge): such a camera gets no neon.
bool masked(const std::vector<model::Effect> &fx)
{
	for (auto &e : fx)
		if (e.type == "circleMask" || e.type == "roundMask" || e.type == "rounded" || e.type == "imageMask" ||
		    e.type == "gradientMask" || e.type == "cornerPin" || e.type == "blinds")
			return true;
	return false;
}

struct FirstShadow {
	obs_source_t *parent;
	int at = -1; // the largest array index of a ujw_shadow filter (the first one drawn)
};
void find_shadow(obs_source_t *parent, obs_source_t *f, void *p)
{
	auto *fs = static_cast<FirstShadow *>(p);
	const char *id = obs_source_get_unversioned_id(f);
	if (id && std::strcmp(id, "ujw_shadow") == 0)
		fs->at = std::max(fs->at, obs_source_filter_get_index(parent, f));
}

std::string filt_key(const char *kind, const std::string &canvas, const std::string &scene, const std::string &layer)
{
	return std::string(kind) + ":" + canvas + "/" + scene + "/" + layer;
}

// The base look of a layer's items: placement box, centre and rotation (as apply_placement sets them).
struct Base {
	double w, h, cx, cy, rot;
};
Base base_of(const json::Value &pl)
{
	const double w = std::max(pnum(pl, "width", 0), 1.0), h = std::max(pnum(pl, "height", 0), 1.0);
	return {w, h, pnum(pl, "x", 0) + pnum(pl, "width", 0) / 2, pnum(pl, "y", 0) + pnum(pl, "height", 0) / 2,
		std::clamp(pnum(pl, "rotation", 0), -360.0, 360.0)};
}

} // namespace

void Studio::campop_tick_cb(void *param, float)
{
	static_cast<Studio *>(param)->campop_tick();
}

void Studio::campop_unhook()
{
	bool hooked;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		hooked = cp_.hooked;
		cp_.hooked = false;
	}
	// After obs_remove_tick_callback returns no tick of ours runs (libobs calls tick callbacks under its own mutex;
	// the tick never waits for m_ or cp_m_ longer than the few lines below, so this cannot deadlock).
	if (hooked)
		obs_remove_tick_callback(campop_tick_cb, this);
}

void Studio::campop_rehook()
{
	bool hook = false;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		hook = cp_.wanted && !cp_.hooked;
		if (hook)
			cp_.hooked = true;
	}
	if (hook)
		obs_add_tick_callback(campop_tick_cb, this);
}

bool Studio::campop_audio_layer(const Layer &l)
{
	obs_source_t *src = l.src ? l.src->src : nullptr;
	if (!src || !(obs_source_get_output_flags(src) & OBS_SOURCE_AUDIO))
		return false;
	const char *id = obs_source_get_unversioned_id(src);
	if (!id || (strcmp(id, platids::kCamera) != 0 && strcmp(id, "ujw_test_capture") != 0))
		return true; // any other source with audio (media, browser): its sound is part of the layer
	// A capture: its device audio is off with a custom audio device and no device id (studio.cpp capture_audio_on).
	obs_data_t *st = obs_source_get_settings(src);
	const bool on = !obs_data_get_bool(st, "use_custom_audio_device") || *obs_data_get_string(st, "audio_device_id");
	obs_data_release(st);
	return on;
}

void Studio::campop_set_decider(std::function<bool()> fn)
{
	std::lock_guard<std::mutex> lk(cp_dm_);
	cp_decider_ = std::move(fn);
}

bool Studio::campop_alive() const
{
	const int o = cp_test_alive_.load();
	if (o >= 0)
		return o == 1;
	std::lock_guard<std::mutex> lk(cp_dm_);
	return cp_decider_ && cp_decider_();
}

json::Value Studio::campop_set(const json::Value &p)
{
	try {
		return campop_set_checked(p);
	} catch (...) {
		// D491 review fix: an "off" is never lost because another field was refused. The camera shows as the scene
		// says on the next frame; the refusal still goes back to the caller. D491 c: "camera always visible" the same
		// (it shows the camera at full size just like off).
		const json::Value *ov = p.is_object() ? p.find("on") : nullptr;
		const json::Value *av = p.is_object() ? p.find("alwaysVisible") : nullptr;
		const bool off = ov && ov->is_bool() && !ov->as_bool();
		const bool always = av && av->is_bool() && av->as_bool();
		if (off || always) {
			{
				std::lock_guard<std::recursive_mutex> ml(m_);
				std::vector<std::string> ls;
				{
					std::lock_guard<std::mutex> lk(cp_m_);
					if (off)
						cp_.on = false;
					if (always)
						cp_.always = true;
					cp_.tl.reset();
					cp_.gen++;
					ls = cp_.layers;
				}
				campop_apply_locked(campop::Sample{}, false, ls);
				campop_neon_sync();
			}
			hlog::warn("campop: %s (the rest of the call was refused)", off ? "off" : "camera always visible");
		}
		throw;
	}
}

json::Value Studio::campop_set_checked(const json::Value &p)
{
	rpc::Params q(p, {"on", "alwaysVisible", "layers", "motion", "key", "info", "fx"}); // info: for the overlay child (methods.cpp)
	const bool on = q.boolean("on");
	const bool always = q.bool_or("alwaysVisible", false);
	std::vector<std::string> layers;
	static const std::regex id_re("^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$");
	if (const json::Value *a = q.arr_opt("layers")) {
		if (a->size() > 16)
			throw Error(rpc::INVALID_PARAMS, "layers: at most 16");
		for (auto &x : a->as_array()) {
			if (!x.is_string() || !std::regex_match(x.as_string(), id_re))
				throw Error(rpc::INVALID_PARAMS, "layers: project layer ids only");
			if (!has_layer(layers, x.as_string()))
				layers.push_back(x.as_string());
		}
	}
	campop::Motion m;
	if (const json::Value *mo = q.obj_opt("motion")) {
		rpc::Params mq(*mo, {"fromScale", "steps", "inMs", "outMs", "anchor"});
		m.from = mq.num_or("fromScale", m.from, 0.05, 1.0);
		m.steps = (uint32_t)mq.int_or("steps", m.steps, 1, 60);
		m.in_ms = (uint32_t)mq.int_or("inMs", m.in_ms, 0, 2000);
		m.out_ms = (uint32_t)mq.int_or("outMs", m.out_ms, 0, 2000);
		if (mq.str_or("anchor", "centre", 16) != "centre")
			throw Error(rpc::INVALID_PARAMS, "motion.anchor: centre only");
	}
	// D491 effects. No fx (an older UI server): grow only, as in D487.
	campop::FxParams fp;
	std::vector<int> pool;
	std::vector<std::string> fx_on;
	bool seeded = false, spot_on = false, take_on = false, freeze_on = false;
	uint32_t seed = 0, color = 0x83a1dc;
	double rim = 1.2, glow = 4.0;
	std::string voice_src;
	std::vector<std::string> dim_layers, take_under, freeze_layers;
	auto ids = [](const json::Value *a, const char *what) {
		std::vector<std::string> out;
		if (!a)
			return out;
		if (a->size() > 16)
			throw Error(rpc::INVALID_PARAMS, std::string(what) + ": at most 16");
		for (auto &x : a->as_array()) {
			if (!x.is_string() || !std::regex_match(x.as_string(), id_re))
				throw Error(rpc::INVALID_PARAMS, std::string(what) + ": project layer ids only");
			if (!has_layer(out, x.as_string()))
				out.push_back(x.as_string());
		}
		return out;
	};
	if (const json::Value *f = q.obj_opt("fx")) {
		rpc::Params fq(*f, {"enabled", "seed", "weights", "punch", "flip", "neon", "bounce", "squash", "slide", "spotlight", "rim",
				    "tilt", "takeover", "freeze"});
		if (const json::Value *en = fq.arr_opt("enabled")) {
			if (en->size() > campop::FX_COUNT + 3)
				throw Error(rpc::INVALID_PARAMS, "fx.enabled: at most 12");
			for (auto &x : en->as_array()) {
				if (x.is_string() && x.as_string() == "spotlight") { // never picked: its own trigger adds it to a pop
					spot_on = true;
					continue;
				}
				if (x.is_string() && x.as_string() == "takeover") { // the same: the big-moment trigger adds it
					take_on = true;
					continue;
				}
				if (x.is_string() && x.as_string() == "freeze") { // D491 d: the same: a saved kill chain adds it
					freeze_on = true;
					continue;
				}
				const int id = x.is_string() ? campop::fx_id(x.as_string()) : -1;
				if (id < 0)
					throw Error(rpc::INVALID_PARAMS,
						    "fx.enabled: grow, punch, flip, neon, bounce, squash, slide, rim, tilt, spotlight, takeover or freeze");
				if (std::find(pool.begin(), pool.end(), id) == pool.end()) {
					pool.push_back(id);
					fx_on.push_back(campop::fx_name(id));
				}
			}
		}
		if (fq.has("seed")) {
			seeded = true;
			seed = (uint32_t)fq.integer("seed", 0, 0x7fffffff);
		}
		if (const json::Value *w = fq.obj_opt("weights")) {
			for (auto &m : w->members()) {
				const int id = campop::fx_id(m.first);
				if (id < 0 || !m.second.is_number() || !std::isfinite(m.second.as_double()) || m.second.as_double() < 0 ||
				    m.second.as_double() > 100)
					throw Error(rpc::INVALID_PARAMS, "fx.weights: {effect name: 0..100}");
				fp.weight[id] = m.second.as_double();
			}
		}
		if (const json::Value *pu = fq.obj_opt("punch")) {
			rpc::Params pq(*pu, {"inMs", "outMs", "overshoot", "peakAt", "shakePct", "shakeMs", "shakeHz"});
			fp.punch.in_ms = (uint32_t)pq.int_or("inMs", fp.punch.in_ms, 1, 2000);
			fp.punch.out_ms = (uint32_t)pq.int_or("outMs", fp.punch.out_ms, 0, 2000);
			fp.punch.over = pq.num_or("overshoot", fp.punch.over, 1.0, 1.25);
			fp.punch.peak_at = pq.num_or("peakAt", fp.punch.peak_at, 0.1, 0.9);
			fp.punch.shake_pct = pq.num_or("shakePct", fp.punch.shake_pct, 0, 6);
			fp.punch.shake_ms = (uint32_t)pq.int_or("shakeMs", fp.punch.shake_ms, 0, 2000);
			fp.punch.shake_hz = pq.num_or("shakeHz", fp.punch.shake_hz, 0, 30);
		}
		if (const json::Value *fl = fq.obj_opt("flip")) {
			rpc::Params lq(*fl, {"inMs", "outMs", "edge", "swingDeg", "swingMs", "decayMs"});
			fp.flip.in_ms = (uint32_t)lq.int_or("inMs", fp.flip.in_ms, 1, 2000);
			fp.flip.out_ms = (uint32_t)lq.int_or("outMs", fp.flip.out_ms, 0, 2000);
			fp.flip.edge = lq.num_or("edge", fp.flip.edge, 0.01, 1.0);
			fp.flip.swing_deg = lq.num_or("swingDeg", fp.flip.swing_deg, 0, 10);
			fp.flip.swing_ms = (uint32_t)lq.int_or("swingMs", fp.flip.swing_ms, 0, 5000);
			fp.flip.decay_ms = (uint32_t)lq.int_or("decayMs", fp.flip.decay_ms, 1, 20000);
		}
		if (const json::Value *ne = fq.obj_opt("neon")) {
			rpc::Params nq(*ne, {"color", "rimPct", "glowPct"});
			color = (uint32_t)nq.int_or("color", color, 0, 0xffffff);
			rim = nq.num_or("rimPct", rim, 0, 10);
			glow = nq.num_or("glowPct", glow, 0, 20);
		}
		if (const json::Value *bo = fq.obj_opt("bounce")) {
			rpc::Params bq(*bo, {"maxPct", "liftPct", "floor", "ceil", "attackMs", "releaseMs", "audioSource"});
			campop::Bounce &b = fp.bounce;
			b.max_pct = bq.num_or("maxPct", b.max_pct, 0, 10);
			b.lift_pct = bq.num_or("liftPct", b.lift_pct, 0, 5);
			b.floor = bq.num_or("floor", b.floor, 0, 1);
			b.ceil = bq.num_or("ceil", b.ceil, 0, 1);
			if (b.ceil <= b.floor)
				throw Error(rpc::INVALID_PARAMS, "fx.bounce: ceil must be above floor");
			b.attack_ms = (uint32_t)bq.int_or("attackMs", b.attack_ms, 1, 2000);
			b.release_ms = (uint32_t)bq.int_or("releaseMs", b.release_ms, 1, 5000);
			voice_src = bq.str_or("audioSource", "", 80);
			if (!voice_src.empty() && !std::regex_match(voice_src, id_re))
				throw Error(rpc::INVALID_PARAMS, "fx.bounce.audioSource: a project audio source id");
		}
		if (const json::Value *sq = fq.obj_opt("squash")) {
			rpc::Params uq(*sq, {"inMs", "outMs", "wobbleMs", "amount"});
			fp.squash.in_ms = (uint32_t)uq.int_or("inMs", fp.squash.in_ms, 1, 2000);
			fp.squash.out_ms = (uint32_t)uq.int_or("outMs", fp.squash.out_ms, 0, 2000);
			fp.squash.wobble_ms = (uint32_t)uq.int_or("wobbleMs", fp.squash.wobble_ms, 50, 2000);
			fp.squash.amount = uq.num_or("amount", fp.squash.amount, 0, 0.4);
		}
		if (const json::Value *sl = fq.obj_opt("slide")) {
			rpc::Params sq(*sl, {"inMs", "outMs", "maxGapPct"});
			fp.slide.in_ms = (uint32_t)sq.int_or("inMs", fp.slide.in_ms, 1, 2000);
			fp.slide.out_ms = (uint32_t)sq.int_or("outMs", fp.slide.out_ms, 0, 2000);
			fp.slide.max_gap_pct = sq.num_or("maxGapPct", fp.slide.max_gap_pct, 0, 50);
		}
		if (const json::Value *sp = fq.obj_opt("spotlight")) {
			rpc::Params pq(*sp, {"dim", "inMs", "outMs", "cooldownMs", "dimLayers"});
			fp.spot.dim = pq.num_or("dim", fp.spot.dim, 0, 0.8);
			fp.spot.in_ms = (uint32_t)pq.int_or("inMs", fp.spot.in_ms, 0, 2000);
			fp.spot.out_ms = (uint32_t)pq.int_or("outMs", fp.spot.out_ms, 0, 2000);
			fp.spot.cooldown_ms = (uint32_t)pq.int_or("cooldownMs", fp.spot.cooldown_ms, 0, 3600000);
			dim_layers = ids(pq.arr_opt("dimLayers"), "fx.spotlight.dimLayers");
		}
		if (const json::Value *ri = fq.obj_opt("rim")) {
			rpc::Params rq(*ri, {"min", "attackMs", "releaseMs"});
			fp.rim.min = rq.num_or("min", fp.rim.min, 0, 1);
			fp.rim.attack_ms = (uint32_t)rq.int_or("attackMs", fp.rim.attack_ms, 1, 2000);
			fp.rim.release_ms = (uint32_t)rq.int_or("releaseMs", fp.rim.release_ms, 1, 5000);
		}
		if (const json::Value *ti = fq.obj_opt("tilt")) {
			rpc::Params tq(*ti, {"inMs", "outMs", "yawDeg", "pitchDeg", "swayDeg", "swayMs", "sheen", "sheenMs", "sheenEveryMs"});
			campop::Tilt &u = fp.tilt;
			u.in_ms = (uint32_t)tq.int_or("inMs", u.in_ms, 1, 2000);
			u.out_ms = (uint32_t)tq.int_or("outMs", u.out_ms, 0, 2000);
			u.yaw_deg = tq.num_or("yawDeg", u.yaw_deg, 0, 30);
			u.pitch_deg = tq.num_or("pitchDeg", u.pitch_deg, 0, 15);
			u.sway_deg = tq.num_or("swayDeg", u.sway_deg, 0, 10);
			u.sway_ms = (uint32_t)tq.int_or("swayMs", u.sway_ms, 0, 10000);
			u.sheen = tq.num_or("sheen", u.sheen, 0, 0.6);
			u.sheen_ms = (uint32_t)tq.int_or("sheenMs", u.sheen_ms, 0, 3000);
			u.sheen_every_ms = (uint32_t)tq.int_or("sheenEveryMs", u.sheen_every_ms, 1000, 20000);
		}
		if (const json::Value *tk = fq.obj_opt("takeover")) {
			rpc::Params kq(*tk, {"maxPct", "inMs", "outMs", "holdMs", "cooldownMs", "underLayers"});
			campop::Take &u = fp.take;
			u.max_pct = kq.num_or("maxPct", u.max_pct * 100.0, 10, 100) / 100.0;
			u.in_ms = (uint32_t)kq.int_or("inMs", u.in_ms, 0, 2000);
			u.out_ms = (uint32_t)kq.int_or("outMs", u.out_ms, 0, 2000);
			u.hold_ms = (uint32_t)kq.int_or("holdMs", u.hold_ms, 0, 30000);
			u.cooldown_ms = (uint32_t)kq.int_or("cooldownMs", u.cooldown_ms, 0, 3600000);
			take_under = ids(kq.arr_opt("underLayers"), "fx.takeover.underLayers");
		}
		if (const json::Value *fz = fq.obj_opt("freeze")) { // D491 d freeze-zoom
			rpc::Params zq(*fz, {"zoom", "centerX", "centerY", "inMs", "outMs", "holdMs", "cooldownMs", "layers"});
			campop::Freeze &u = fp.freeze;
			u.zoom = zq.num_or("zoom", u.zoom, 1.0, 2.0);
			u.cx = zq.num_or("centerX", u.cx, 0.0, 1.0);
			u.cy = zq.num_or("centerY", u.cy, 0.0, 1.0);
			u.in_ms = (uint32_t)zq.int_or("inMs", u.in_ms, 0, 2000);
			u.out_ms = (uint32_t)zq.int_or("outMs", u.out_ms, 0, 2000);
			u.hold_ms = (uint32_t)zq.int_or("holdMs", u.hold_ms, 0, 10000);
			u.cooldown_ms = (uint32_t)zq.int_or("cooldownMs", u.cooldown_ms, 0, 3600000);
			freeze_layers = ids(zq.arr_opt("layers"), "fx.freeze.layers");
		}
	}
	const std::string key = q.str_or("key", "", 128);
	const size_t count = layers.size();
	bool hook = false;
	{
		// m_ before cp_m_ (the lock order). Holding m_ while the list changes and the dropped layers are put back means
		// no tick applies the old list after this: a tick that read it before checks cp_.gen under m_ and skips.
		std::lock_guard<std::recursive_mutex> ml(m_);
		std::vector<std::string> removed;
		{
			std::lock_guard<std::mutex> lk(cp_m_);
			for (auto &id : cp_.layers)
				if (!has_layer(layers, id))
					removed.push_back(id);
			// D491 d (L4): a switch turned off while its look shows on the pop that is up fades that look out (never a
			// one-frame snap) and its filter stays until the pop has ended. Off or "always visible" end the pop as before.
			const int64_t t = now_ms();
			const campop::Sample was = cp_.tl.at(t);
			const bool live = on && !always && was.up;
			const auto had = [&](const char *n) { return std::find(fx_on.begin(), fx_on.end(), n) != fx_on.end(); };
			const bool glow_fx = was.fx == campop::NEON || was.fx == campop::RIM;
			if (!live) // a second set during the same pop keeps what the first one left fading
				cp_.linger = {};
			if (live && glow_fx && !had(campop::fx_name(was.fx))) {
				cp_.tl.quiet(t);
				cp_.linger.neon = true;
			}
			if (live && was.fx == campop::TILT && !had("tilt")) {
				cp_.tl.quiet(t);
				cp_.linger.tilt = true;
			}
			if (live && !spot_on && was.dim > 0) {
				cp_.tl.spot_off(t);
				cp_.linger.dim = true;
			}
			if (live && !take_on && was.take > 0)
				cp_.tl.take_off(t); // the camera's own item: no filter to keep
			if (live && !freeze_on && was.freeze > 0) {
				cp_.tl.freeze_off(t);
				cp_.linger.freeze = true;
			}
			cp_.on = on;
			cp_.always = always;
			cp_.layers = std::move(layers);
			cp_.key = key;
			cp_.tl.set_motion(m);
			cp_.tl.set_params(fp);
			cp_.tl.set_pool(pool);
			if (seeded)
				cp_.tl.seed(seed);
			cp_.fx_on = fx_on;
			cp_.neon_color = color;
			cp_.neon_rim = rim;
			cp_.neon_glow = glow;
			cp_.spot_on = spot_on;
			cp_.dim_layers = std::move(dim_layers);
			cp_.take_on = take_on;
			cp_.take_under = std::move(take_under);
			cp_.freeze_on = freeze_on;
			if (!cp_.linger.freeze) // a freeze fading out keeps the layers it froze until its pop ends
				cp_.freeze_layers = std::move(freeze_layers);
			cp_.tilt_sheen = fp.tilt.sheen;
			if (cp_.voice_src != voice_src)
				cp_.voice = campop::Smooth{};
			cp_.voice_src = voice_src;
			if (!on || always)
				cp_.tl.reset(); // a pop that was up ends; the layers show at full size on the next frame
			cp_.gen++;
			cp_.wanted = true;
			hook = !cp_.hooked;
			cp_.hooked = true;
		}
		// A layer that is no longer a target goes back to what the scene says: its eye, full size.
		if (!removed.empty())
			campop_apply_locked(campop::Sample{}, false, removed, {}, false);
		campop_neon_sync(); // D491: the neon filters follow the layer list and the neon switch
	}
	if (hook)
		obs_add_tick_callback(campop_tick_cb, this);
	std::string fxs;
	for (auto &n : fx_on)
		fxs += (fxs.empty() ? "" : ",") + n;
	hlog::info("campop: %s%s, %zu layer(s), effects %s%s%s%s", on ? "on" : "off", always ? " (camera always visible)" : "", count,
		   fxs.empty() ? "grow" : fxs.c_str(), spot_on ? ", spotlight" : "", take_on ? ", takeover" : "", freeze_on ? ", freeze-zoom" : "");
	return campop_status(false);
}

json::Value Studio::campop_trigger(const std::string &phase, uint32_t duration_ms, const std::string &source)
{
	if (phase != "start" && phase != "extend")
		throw Error(rpc::INVALID_PARAMS, "phase: start or extend");
	if (duration_ms < 1 || duration_ms > 600000)
		throw Error(rpc::INVALID_PARAMS, "durationMs: 1..600000");
	const int64_t t = now_ms();
	// D491 d (L4): filters kept for a look that was switched off mid-pop go once that pop has ended (here, off the
	// graphics thread: campop_neon_sync takes m_ and changes filters). m_ before cp_m_: asked first, then synced.
	bool resync = false;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		if (cp_.linger.any() && !cp_.tl.up(t)) {
			cp_.linger = {};
			resync = true;
		}
	}
	if (resync)
		campop_neon_sync();
	std::lock_guard<std::mutex> lk(cp_m_);
	json::Value r = json::Value::object();
	if (!cp_.on || cp_.always) {
		r.set("phase", "ignored");
		r.set("up", false);
		return r;
	}
	// The tick may not have drawn the newest step yet: grow back from what is on screen (the last applied sample).
	const double shown = cp_.last_set && cp_.last.up ? cp_.last.level : -1.0;
	const bool fresh = cp_.tl.trigger(t, duration_ms, shown);
	// D491 b: a big moment (the overlay child's spotlight trigger: a chat message or a saved kill chain) dims the game
	// while this pop is up, at most once per cooldown; D491 c: and takes the V canvas over for a few seconds
	const bool big = source.rfind("campop-spotlight-", 0) == 0;
	const bool spot = cp_.spot_on && big && cp_.tl.spot(t);
	if (spot)
		cp_.spots++;
	const bool take = cp_.take_on && big && cp_.tl.take(t);
	if (take)
		cp_.takes++;
	// D491 d: a saved kill chain (with or without a spotlight) freezes the game frame and zooms into it
	const bool kill = source == "campop-spotlight-kill" || source == "campop-freeze-kill";
	const bool frz = cp_.freeze_on && kill && cp_.tl.freeze(t);
	if (frz)
		cp_.freezes++;
	if (fresh) {
		cp_.starts++;
		cp_.first_ms = t;
		cp_.trace.clear();
		cp_.ztrace.clear();
	} else {
		cp_.extends++;
	}
	cp_.source = source.substr(0, 48);
	if (cp_.trace.size() < kCamPopTrace) {
		json::Value e = json::Value::object();
		e.set("t", t - cp_.first_ms);
		e.set("event", fresh ? "start" : "extend");
		e.set("effect", campop::fx_name(cp_.tl.fx()));
		if (spot)
			e.set("spotlight", true);
		if (take)
			e.set("takeover", true);
		if (frz)
			e.set("freeze", true);
		e.set("ticks", (int64_t)cp_.ticks);
		e.set("busyTicks", (int64_t)cp_.busy);
		cp_.trace.push_back(std::move(e));
	}
	r.set("spotlight", spot);
	r.set("takeover", take);
	r.set("freeze", frz);
	r.set("phase", fresh ? "start" : "extend");
	r.set("effect", campop::fx_name(cp_.tl.fx()));
	r.set("up", true);
	r.set("endInMs", cp_.tl.end() - t);
	return r;
}

json::Value Studio::campop_status(bool with_trace, const std::string &probe_layer) const
{
	json::Value item;
	// D491 e: the last Sample the tick applied and its host time. With the item it is read under m_, so the two agree
	// (the tick applies and records under m_; it skips a frame while this holds m_).
	campop::Sample applied;
	int64_t applied_t = 0;
	bool applied_set = false;
	if (with_trace) { // m_ before cp_m_ (the lock order): what the first target item holds now
		std::vector<std::string> layers;
		{
			std::lock_guard<std::mutex> cl(cp_m_);
			layers = probe_layer.empty() ? cp_.layers : std::vector<std::string>{probe_layer};
		}
		std::lock_guard<std::recursive_mutex> ml(m_);
		item = campop_probe_locked(layers);
		std::lock_guard<std::mutex> cl(cp_m_);
		applied = cp_.last;
		applied_t = cp_.last_t;
		applied_set = cp_.last_set;
	}
	const int64_t t = now_ms();
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!with_trace) {
		applied = cp_.last;
		applied_t = cp_.last_t;
		applied_set = cp_.last_set;
	}
	json::Value r = json::Value::object();
	r.set("on", cp_.on);
	r.set("alwaysVisible", cp_.always);
	json::Value ls = json::Value::array();
	for (auto &l : cp_.layers)
		ls.push(l);
	r.set("layers", std::move(ls));
	r.set("key", cp_.key);
	const campop::Motion &m = cp_.tl.motion();
	json::Value mo = json::Value::object();
	mo.set("fromScale", m.from);
	mo.set("steps", (int64_t)m.steps);
	mo.set("inMs", (int64_t)m.in_ms);
	mo.set("outMs", (int64_t)m.out_ms);
	r.set("motion", std::move(mo));
	json::Value fxa = json::Value::array();
	for (auto &n : cp_.fx_on)
		fxa.push(n);
	r.set("fx", std::move(fxa));
	const campop::Sample s = cp_.tl.at(t);
	r.set("up", s.up);
	r.set("phase", phase_name(s.phase));
	r.set("step", (int64_t)s.step);
	r.set("scale", std::round(s.scale * 10000.0) / 10000.0);
	sample_json(r, s);
	r.set("endInMs", s.up ? cp_.tl.end() - t : (int64_t)0);
	r.set("starts", (int64_t)cp_.starts);
	r.set("extends", (int64_t)cp_.extends);
	r.set("ticks", (int64_t)cp_.ticks);
	r.set("busyTicks", (int64_t)cp_.busy);
	r.set("source", cp_.source);
	r.set("decider", cp_.alive);   // the last tick's answer (campop_alive)
	r.set("deadTicks", (int64_t)cp_.dead);
	r.set("spotlightOn", cp_.spot_on);
	r.set("spotlights", (int64_t)cp_.spots);
	r.set("takeoverOn", cp_.take_on);
	r.set("takeovers", (int64_t)cp_.takes);
	r.set("freezeOn", cp_.freeze_on);
	r.set("freezes", (int64_t)cp_.freezes);
	r.set("lingering", cp_.linger.any());
	r.set("voice", r4(cp_.voice.v));
	// D491 e: host times (now_ms, the same clock as the trace's t + firstMs) and the last applied Sample
	r.set("hostMs", t);
	r.set("firstMs", cp_.first_ms);
	if (applied_set) {
		json::Value a = json::Value::object();
		a.set("up", applied.up);
		a.set("phase", phase_name(applied.phase));
		sample_json(a, applied);
		r.set("applied", std::move(a));
		r.set("appliedMs", applied_t);
	}
	if (with_trace) {
		json::Value tr = json::Value::array();
		for (auto &e : cp_.trace)
			tr.push(e);
		r.set("trace", std::move(tr));
		json::Value zt = json::Value::array();
		for (auto &e : cp_.ztrace)
			zt.push(e);
		r.set("freezeTrace", std::move(zt));
		r.set("item", std::move(item));
	}
	return r;
}

bool Studio::campop_hides(const std::string &layer_id) const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!cp_.on || cp_.always || !cp_.alive || !has_layer(cp_.layers, layer_id))
		return false;
	return !cp_.tl.up(now_ms());
}

campop::Sample Studio::campop_look(const std::string &layer_id) const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!cp_.on || cp_.always || !cp_.alive || !has_layer(cp_.layers, layer_id))
		return campop::Sample{};
	const campop::Sample s = cp_.tl.at(now_ms());
	return s.up ? s : campop::Sample{};
}

json::Value Studio::campop_probe_locked(const std::vector<std::string> &layers) const
{
	for (auto &sc : scenes_)
		for (auto &l : sc.layers) {
			if (!l.item || l.placement.is_null() || !has_layer(layers, l.id))
				continue;
			const double w = std::max(pnum(l.placement, "width", 0), 1.0), h = std::max(pnum(l.placement, "height", 0), 1.0);
			const double out = l.fx ? fx::outset(l.effects) : 0;
			struct vec2 b, pos;
			obs_sceneitem_get_bounds(l.item, &b);
			obs_sceneitem_get_pos(l.item, &pos);
			json::Value probe = json::Value::object();
			probe.set("canvas", sc.canvas);
			probe.set("layer", l.id);
			probe.set("visible", obs_sceneitem_visible(l.item));
			probe.set("w", std::round(b.x * 100.0) / 100.0);
			probe.set("h", std::round(b.y * 100.0) / 100.0);
			probe.set("baseW", std::round((w + 2 * out) * 100.0) / 100.0);
			probe.set("baseH", std::round((h + 2 * out) * 100.0) / 100.0);
			probe.set("x", std::round(pos.x * 100.0) / 100.0);
			probe.set("y", std::round(pos.y * 100.0) / 100.0);
			probe.set("rot", std::round(obs_sceneitem_get_rot(l.item) * 100.0) / 100.0);
			const Base bs = base_of(l.placement);
			probe.set("baseX", std::round(bs.cx * 100.0) / 100.0);
			probe.set("baseY", std::round(bs.cy * 100.0) / 100.0);
			probe.set("baseRot", bs.rot);
			const auto nf = cp_filt_.find(filt_key("neon", sc.canvas, sc.id, l.id));
			probe.set("neonFilter", nf != cp_filt_.end() && nf->second.filter != nullptr);
			probe.set("glow", nf != cp_filt_.end() && nf->second.filter ? r4(fx::pass_get(nf->second.filter, 0)) : 0.0);
			const auto df = cp_filt_.find(filt_key("dim", sc.canvas, sc.id, l.id));
			probe.set("dimFilter", df != cp_filt_.end() && df->second.filter != nullptr);
			probe.set("dim", df != cp_filt_.end() && df->second.filter ? r4(fx::pass_get(df->second.filter, 0)) : 0.0);
			const auto tf = cp_filt_.find(filt_key("tilt", sc.canvas, sc.id, l.id));
			const bool tilt = tf != cp_filt_.end() && tf->second.filter != nullptr;
			probe.set("tiltFilter", tilt);
			probe.set("tiltOn", tilt ? r4(fx::pass_get(tf->second.filter, 0)) : 0.0);
			probe.set("yaw", tilt ? r4(fx::pass_get(tf->second.filter, 1)) : 0.0);
			probe.set("sheen", tilt ? r4(fx::pass_get(tf->second.filter, 3)) : -1.0);
			const auto zf = cp_filt_.find(filt_key("freeze", sc.canvas, sc.id, l.id));
			const bool frz = zf != cp_filt_.end() && zf->second.filter != nullptr;
			probe.set("freezeFilter", frz);
			probe.set("freeze", frz ? r4(fx::pass_get(zf->second.filter, 0)) : 0.0);
			probe.set("zoom", frz ? r4(fx::pass_get(zf->second.filter, 1)) : 1.0);
			probe.set("freezeBytes", frz ? (int64_t)fx::freeze_bytes(zf->second.filter) : (int64_t)0);
			probe.set("freezeIndex", frz && l.fx ? (int64_t)obs_source_filter_get_index(l.fx, zf->second.filter) : (int64_t)-1);
			probe.set("filters", (int64_t)(l.fx ? obs_source_filter_count(l.fx) : 0));
			probe.set("wrapped", l.fx != nullptr);
			probe.set("sharedFilters", (int64_t)(l.src && l.src->src ? obs_source_filter_count(l.src->src) : 0));
			probe.set("deviceAudio", campop_audio_layer(l)); // true: left alone, its sound is in the mix
			return probe;
		}
	return json::Value();
}

campop::Box Studio::campop_take_box_locked(const Scene &sc, const Layer &l, const campop::Sample &k, const std::vector<std::string> &cams,
					    const std::vector<std::string> &under, double pad)
{
	if (cp_take_id_ != k.take_id) { // a new takeover: the layout may have changed since the last one
		cp_take_.clear();
		cp_take_id_ = k.take_id;
	}
	const std::string key = filt_key("take", sc.canvas, sc.id, l.id);
	if (const auto it = cp_take_.find(key); it != cp_take_.end())
		return it->second;
	const Canvas *cv = canvas(sc.canvas);
	const double cw = cv ? cv->w : 1080, ch = cv ? cv->h : 1920;
	const Base b = base_of(l.placement);
	const campop::Box cam{b.cx - b.w / 2, b.cy - b.h / 2, b.w, b.h};
	std::vector<campop::Box> keep;
	for (auto &o : sc.layers) {
		if (&o == &l || !o.item || !o.visible || o.placement.is_null() || has_layer(cams, o.id) || has_layer(under, o.id))
			continue;
		const Base ob = base_of(o.placement);
		if (ob.w * ob.h >= 0.9 * cw * ch) // a full-canvas background, frame or effects page: not an info box
			continue;
		keep.push_back({ob.cx - ob.w / 2, ob.cy - ob.h / 2, ob.w, ob.h});
	}
	const campop::Box tb = campop::takeover_box(cam, cw, ch, keep, k.take_max, pad);
	hlog::info("campop: takeover %s/%s: %.0fx%.0f at %.0f,%.0f -> %.0fx%.0f at %.0f,%.0f (%zu info boxes kept clear, %.0f px outset)",
		   sc.canvas.c_str(), l.id.c_str(), cam.w, cam.h, cam.x, cam.y, tb.w, tb.h, tb.x, tb.y, keep.size(), pad);
	cp_take_[key] = tb;
	return tb;
}

void Studio::campop_apply_locked(const campop::Sample &s, bool active, const std::vector<std::string> &layers, const std::vector<std::string> &under,
				 bool filters)
{
	for (auto &sc : scenes_)
		for (auto &l : sc.layers) {
			if (!l.item || l.placement.is_null() || !has_layer(layers, l.id))
				continue;
			const bool act = active && !campop_audio_layer(l); // never hide a layer whose sound is in the mix
			const bool show = l.visible && (!act || s.up);
			const campop::Sample k = act && s.up ? s : campop::Sample{};
			// The placement's box (apply_placement): bounds = box + the effects' outset on each side, centred on the
			// box centre. Scaling the bounds about that centre is the legacy scaled() about the layer centre.
			Base b = base_of(l.placement);
			const double out = l.fx ? fx::outset(l.effects) : 0;
			// D491 c takeover (V only): the box moves from the camera's own towards the takeover box, by k.take
			const double u = k.take > 0 && sc.canvas == "V" ? std::clamp(k.take, 0.0, 1.0) : 0.0;
			if (u > 0) {
				// D491 e (review LOW 2): the way is checked with what the pop adds past the box on it too (its
				// overshoot and shake fade as (1 - take) below, on a box of at most the camera's size or half the
				// takeover's: (1 - u) x the blended size never exceeds the larger of the two)
				const Canvas *cv = canvas(sc.canvas);
				const double big = std::max({b.w + 2 * out, b.h + 2 * out, 0.5 * k.take_max * (cv ? std::max(cv->w, cv->h) : 1920) + out});
				const campop::Box tb = campop_take_box_locked(sc, l, k, layers, under, out + k.over * big);
				const double tcx = tb.x + tb.w / 2, tcy = tb.y + tb.h / 2;
				b.cx += (tcx - b.cx) * u;
				b.cy += (tcy - b.cy) * u;
				b.w += (tb.w - b.w) * u;
				b.h += (tb.h - b.h) * u;
			}
			// D491 slide: towards the item's nearest canvas edge, to just off screen at slide 1. Farther than edge_gap
			// of its width from every edge, it would cross other layers on the way: it grows from `from` instead.
			double sx = k.sx, sy = k.sy, ox = 0, oy = 0;
			if (k.slide > 0) {
				const Canvas *cv = canvas(sc.canvas);
				const double cw = cv ? cv->w : 1920, ch = cv ? cv->h : 1080;
				const double hw = b.w / 2 + out, hh = b.h / 2 + out;
				const double gl = b.cx - hw, gr = cw - (b.cx + hw), gt = b.cy - hh, gb = ch - (b.cy + hh);
				const double g = std::min(std::min(gl, gr), std::min(gt, gb));
				if (g <= k.edge_gap * b.w) {
					if (g == gl)
						ox = -(gl + 2 * hw) * k.slide;
					else if (g == gr)
						ox = (gr + 2 * hw) * k.slide;
					else if (g == gt)
						oy = -(gt + 2 * hh) * k.slide;
					else
						oy = (gb + 2 * hh) * k.slide;
				} else {
					sx = sy = k.grow_sx;
				}
			}
			// D491 d (L5): during a takeover the box (with the outset) stays inside the blend from the camera's box to
			// the takeover box, whose way takeover_box checked against the info layers: what the pop adds past that
			// box (an overshoot or the voice bounce above size 1, the shake, the slide) fades out as the takeover
			// comes in (x (1 - take): continuous, none at full size)
			double dx = k.dx, dy = k.dy;
			if (u > 0) {
				if (sx > 1)
					sx = 1 + (sx - 1) * (1 - u);
				if (sy > 1)
					sy = 1 + (sy - 1) * (1 - u);
				dx *= 1 - u;
				dy *= 1 - u;
				ox *= 1 - u;
				oy *= 1 - u;
			}
			struct vec2 want;
			vec2_set(&want, (float)((b.w + 2 * out) * sx), (float)((b.h + 2 * out) * sy));
			struct vec2 cur;
			obs_sceneitem_get_bounds(l.item, &cur);
			// Size before visibility: an item that appears this frame appears at the step's size.
			// libobs keeps bounds to half a pixel (330.3 reads back as 330), so closer than that is the same size.
			if (std::fabs(cur.x - want.x) > 0.3f || std::fabs(cur.y - want.y) > 0.3f)
				obs_sceneitem_set_bounds(l.item, &want);
			// D491: the shake moves the centre, the flip tilts it; at rest both are the placement's own.
			struct vec2 pos, wpos;
			obs_sceneitem_get_pos(l.item, &pos);
			vec2_set(&wpos, (float)(b.cx + dx * b.w + ox), (float)(b.cy + dy * b.h + oy));
			if (std::fabs(pos.x - wpos.x) > 0.05f || std::fabs(pos.y - wpos.y) > 0.05f)
				obs_sceneitem_set_pos(l.item, &wpos);
			const float wrot = (float)(b.rot + k.rot);
			if (std::fabs(obs_sceneitem_get_rot(l.item) - wrot) > 0.005f)
				obs_sceneitem_set_rot(l.item, wrot);
			const auto nf = cp_filt_.find(filt_key("neon", sc.canvas, sc.id, l.id));
			if (nf != cp_filt_.end() && nf->second.filter)
				fx::pass_set(nf->second.filter, 0, (float)k.glow);
			const auto tf = cp_filt_.find(filt_key("tilt", sc.canvas, sc.id, l.id));
			if (tf != cp_filt_.end() && tf->second.filter) { // D491 c card tilt: the angles first, then the switch
				fx::pass_set(tf->second.filter, 1, (float)k.yaw);
				fx::pass_set(tf->second.filter, 2, (float)k.pitch);
				fx::pass_set(tf->second.filter, 3, (float)k.sheen);
				fx::pass_set(tf->second.filter, 0, k.tilt ? 1.0f : 0.0f);
			}
			if (obs_sceneitem_visible(l.item) != show)
				obs_sceneitem_set_visible(l.item, show);
		}
	if (!filters)
		return;
	// D491 b: the spotlight dims the game items (never the camera, never an overlay: those items have no dim filter)
	const float dim = active && s.up ? (float)s.dim : 0.0f;
	for (auto &kv : cp_filt_)
		if (kv.second.filter && kv.second.kind == 'd')
			fx::pass_set(kv.second.filter, 0, dim);
	// D491 d freeze-zoom: the game items' freeze filters (0 = live; the filter frees its frame copy at 0). D491 e (review
	// LOW 3): only those of the scene on air per canvas when the freeze began. A scene switch, a transition or a preview
	// of another scene during it leaves the others at 0: no second copy, never another moment frozen.
	const bool frz = active && s.up && s.freeze > 0;
	if (!frz)
		cp_frz_scenes_.clear();
	else if (cp_frz_scenes_.empty())
		for (auto &c : canvases_)
			cp_frz_scenes_[c.id] = c.active;
	for (auto &sc : scenes_) {
		const auto on = cp_frz_scenes_.find(sc.canvas);
		const bool air = frz && on != cp_frz_scenes_.end() && on->second == sc.id;
		for (auto &l : sc.layers) {
			const auto zf = cp_filt_.find(filt_key("freeze", sc.canvas, sc.id, l.id));
			if (zf == cp_filt_.end() || !zf->second.filter)
				continue;
			// the zoom and its centre first, then the opacity that switches it on
			fx::pass_set(zf->second.filter, 1, air ? (float)s.zoom : 1.0f);
			fx::pass_set(zf->second.filter, 2, (float)s.zoom_cx);
			fx::pass_set(zf->second.filter, 3, (float)s.zoom_cy);
			fx::pass_set(zf->second.filter, 0, air ? (float)s.freeze : 0.0f);
		}
	}
}

void Studio::campop_tick()
{
	const int64_t t = now_ms();
	const bool alive = campop_alive(); // cp_dm_ is a leaf; asked before cp_m_ all the same
	campop::Sample s;
	bool active, record, lost = false, back = false;
	uint64_t gen;
	std::vector<std::string> layers, under;
	std::string vsrc;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		if (!cp_.hooked)
			return;
		cp_.ticks++;
		if (!alive) {
			cp_.dead++;
			if (cp_.tl.up(t))
				cp_.tl.reset(); // nothing could end it: the camera shows at its base look and stays there
		}
		lost = cp_.alive && !alive && cp_.on && !cp_.always;
		back = !cp_.alive && alive && cp_.on && !cp_.always;
		cp_.alive = alive;
		active = cp_.on && !cp_.always && alive;
		s = cp_.tl.at(t);
		gen = cp_.gen;
		layers = cp_.layers;
		if (s.take > 0)
			under = cp_.take_under;
		if (active && s.up && (s.fx == campop::BOUNCE || s.fx == campop::RIM))
			vsrc = cp_.voice_src.empty() && cp_test_voice_.load() >= 0 ? std::string("test") : cp_.voice_src;
		// D491: the punch's shake moves the picture in the hold too (a few hundred ms): those frames are traced as well;
		// D491 c: so are the takeover's start, full size, way back and end
		const bool take_edge = cp_.last_set && ((cp_.last.take > 0) != (s.take > 0) || (cp_.last.take >= 0.999) != (s.take >= 0.999));
		// D491 d: and the freeze's start, way out and end
		const bool freeze_edge = cp_.last_set && ((cp_.last.freeze > 0) != (s.freeze > 0) || (cp_.last.freeze >= 0.999) != (s.freeze >= 0.999));
		const bool changed = !cp_.last_set || cp_.last.up != s.up || cp_.last.phase != s.phase || cp_.last.step != s.step ||
				     cp_.last.fx != s.fx || (s.fx == campop::PUNCH && std::fabs(cp_.last.dx - s.dx) > 1e-4) || take_edge || freeze_edge;
		record = changed && (s.up || cp_.last.up) && cp_.trace.size() < kCamPopTrace;
	}
	if (lost)
		hlog::warn("campop: nothing can pop the camera now (no overlay child deciding): it shows as the scene says");
	if (back)
		hlog::info("campop: the overlay child decides camera pops again");
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock);
	if (!lk.owns_lock()) { // a load or edit holds the model: this frame keeps the last picture, the next one catches up
		std::lock_guard<std::mutex> cl(cp_m_);
		cp_.busy++;
		return;
	}
	float db = -INFINITY;
	const double tv = cp_test_voice_.load();
	const bool heard = !vsrc.empty() && (tv >= 0 || audio_peak_db(vsrc, db) == 1); // m_ is held (recursive): never busy
	if (tv >= 0)
		db = tv > 0 ? (float)(20.0 * std::log10(tv)) : -INFINITY;
	{
		std::lock_guard<std::mutex> cl(cp_m_);
		if (cp_.gen != gen) // campop.set ran in between (it holds m_ while it changes the list): next frame
			return;
		// D491 b voice bounce, D491 c voice rim: the mic meter's level, smoothed per tick (no level = falls back to rest).
		// Both map the level with the bounce's floor..ceil; the rim has its own (slower) smoothing: its glow is a light.
		if (!vsrc.empty()) {
			const double lv = heard && std::isfinite(db) ? std::pow(10.0, (double)db / 20.0) : 0.0;
			const campop::FxParams &fp = cp_.tl.params();
			const bool rim = s.fx == campop::RIM;
			const double dt = cp_.voice_t ? (double)(t - cp_.voice_t) : 0.0;
			cp_.tl.apply_voice(s, cp_.voice.step(campop::voice_share(lv, fp.bounce), dt, rim ? fp.rim.attack_ms : fp.bounce.attack_ms,
							     rim ? fp.rim.release_ms : fp.bounce.release_ms));
			cp_.voice_t = t;
		} else if (cp_.voice_t) {
			cp_.voice = campop::Smooth{};
			cp_.voice_t = 0;
		}
	}
	campop_apply_locked(s, active, layers, under);
	json::Value probe = record ? campop_probe_locked(layers) : json::Value(); // what the item holds for this frame
	// D491 e: m_ is still held (m_ before cp_m_), so the items and cp_.last always agree for campop.status
	std::lock_guard<std::mutex> cl(cp_m_);
	if (record) {
		json::Value e = json::Value::object();
		e.set("t", t - cp_.first_ms);
		e.set("phase", phase_name(s.phase));
		e.set("step", (int64_t)s.step);
		e.set("scale", std::round(s.scale * 10000.0) / 10000.0);
		sample_json(e, s);
		e.set("visible", s.up || !active);
		// D491 review fix: the tick count and the busy count at this frame, so a gap in the trace says whether frames
		// were not drawn (ticks barely moved) or the model lock was busy (busyTicks moved)
		e.set("ticks", (int64_t)cp_.ticks);
		e.set("busyTicks", (int64_t)cp_.busy);
		if (!probe.is_null())
			e.set("item", std::move(probe));
		cp_.trace.push_back(std::move(e));
	}
	// D491 e: every frame of a freeze-zoom, as applied to its filters, at the host's own time (tests)
	if ((s.freeze > 0 || (cp_.last_set && cp_.last.freeze > 0)) && cp_.ztrace.size() < kCamPopZTrace) {
		json::Value e = json::Value::object();
		e.set("t", t - cp_.first_ms);
		e.set("freeze", r4(active && s.up ? s.freeze : 0.0));
		e.set("zoom", r4(active && s.up && s.freeze > 0 ? s.zoom : 1.0));
		cp_.ztrace.push_back(std::move(e));
	}
	cp_.last = s;
	cp_.last_set = true;
	cp_.last_t = t;
}

void Studio::campop_neon_clear()
{
	std::lock_guard<std::recursive_mutex> ml(m_);
	for (auto &kv : cp_filt_) {
		if (obs_source_t *par = kv.second.parent ? obs_weak_source_get_source(kv.second.parent) : nullptr) {
			obs_source_filter_remove(par, kv.second.filter);
			obs_source_release(par);
		}
		obs_weak_source_release(kv.second.parent);
		obs_source_release(kv.second.filter);
	}
	cp_filt_.clear();
}

Studio::CamPopWant Studio::campop_want() const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	CamPopWant w;
	const bool on = cp_.on && !cp_.always;
	const auto has = [&](const char *n) { return std::find(cp_.fx_on.begin(), cp_.fx_on.end(), n) != cp_.fx_on.end(); };
	// D491 d (L4): a look switched off mid-pop keeps its filter while it fades (cp_.linger) until that pop has ended
	w.neon = on && (has("neon") || has("rim") || cp_.linger.neon); // the voice rim is the neon glow, turned up and down by the voice
	w.tilt = on && (has("tilt") || cp_.linger.tilt);
	w.sheen = cp_.tilt_sheen;
	w.spot = on && (cp_.spot_on || cp_.linger.dim) && !cp_.dim_layers.empty();
	w.freeze = on && (cp_.freeze_on || cp_.linger.freeze) && !cp_.freeze_layers.empty();
	w.layers = cp_.layers;
	w.dim_layers = cp_.dim_layers;
	w.freeze_layers = cp_.freeze_layers;
	return w;
}

bool Studio::campop_neon_target(const Layer &l, const std::vector<model::Effect> &fx, const CamPopWant &w) const
{
	return w.neon && !l.placement.is_null() && has_layer(w.layers, l.id) && !campop_audio_layer(l) && !masked(fx);
}

bool Studio::campop_tilt_target(const Layer &l, const CamPopWant &w) const
{
	// any camera shape: the tilt turns the item's finished picture (a mask included), inside its own box
	return w.tilt && !l.placement.is_null() && has_layer(w.layers, l.id) && !campop_audio_layer(l);
}

bool Studio::campop_dim_target(const Scene &sc, const Layer &l, const CamPopWant &w) const
{
	if (!w.spot || l.placement.is_null() || !has_layer(w.dim_layers, l.id) || has_layer(w.layers, l.id))
		return false;
	// only in a scene that shows the camera: the spotlight is on the camera
	return std::any_of(sc.layers.begin(), sc.layers.end(), [&](const Layer &x) { return has_layer(w.layers, x.id); });
}

bool Studio::campop_freeze_target(const Scene &sc, const Layer &l, const CamPopWant &w) const
{
	// D491 d: the game items the user picked (or the known game capture), never a camera, only in a scene that shows one
	if (!w.freeze || l.placement.is_null() || !has_layer(w.freeze_layers, l.id) || has_layer(w.layers, l.id))
		return false;
	return std::any_of(sc.layers.begin(), sc.layers.end(), [&](const Layer &x) { return has_layer(w.layers, x.id); });
}

void Studio::campop_neon_sync()
{
	std::lock_guard<std::recursive_mutex> ml(m_);
	const CamPopWant w = campop_want();
	uint32_t color;
	double rim, glow;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		color = cp_.neon_color;
		rim = cp_.neon_rim;
		glow = cp_.neon_glow;
	}
	// 1. A target with no wrapper of its own gets one (the D260 stage-and-commit swap: no frame shows a half-done change).
	// The filter then never reaches the shared source, so the other items of that source (the other canvas, another
	// scene, a duplicate) never glow or dim. D491 review fix: before, the filter went on the shared source.
	// D515: a target that shows a wrapper other items share (same source and effects in another scene) gets one of its
	// own too, so its pop filters never reach the other items; a shared-able wrapper only it shows is made its own.
	std::vector<Restage> todo;
	for (auto &sc : scenes_)
		for (auto &l : sc.layers) {
			if (!l.item || !l.src || !l.src->src || (l.fx && l.fx_key.empty()))
				continue;
			if (!(campop_neon_target(l, l.effects, w) || campop_tilt_target(l, w) || campop_dim_target(sc, l, w) ||
			      campop_freeze_target(sc, l, w)))
				continue;
			if (!l.fx || fx_users_locked(l.fx) > 1)
				todo.push_back({&sc, &l, l.effects, true, false});
			else
				l.fx_key.clear();
		}
	if (!todo.empty()) {
		try {
			if (test_campop_restage_fail())
				throw Error(rpc::INTERNAL, "test: UJWALAM_TEST_CAMPOP_RESTAGE_FAIL");
			restage_items_locked(todo);
			hlog::info("campop: %zu item(s) given a wrapper of their own (neon / tilt / spotlight / freeze)", todo.size());
		} catch (const std::exception &e) {
			hlog::warn("campop: no wrapper for the neon / tilt / spotlight / freeze filter (%s); those items get none", e.what());
		}
	}
	// 2. The filters follow the targets.
	// D515 review fix: a target still on a shareable wrapper (step 1 failed, all or nothing) gets no pop filter: the
	// filter would reach the other items that show that wrapper (another scene's item, or a later item with the same
	// key). After a good step 1 every target is on a wrapper of its own (its key is empty).
	struct Want {
		obs_source_t *wrap; // no reference
		char kind;          // 'n' neon, 'd' dim, 't' tilt, 'z' freeze
	};
	std::map<std::string, Want> targets;
	for (auto &sc : scenes_)
		for (auto &l : sc.layers) {
			if (!l.item || !l.fx)
				continue;
			if (!l.fx_key.empty()) {
				if (campop_neon_target(l, l.effects, w) || campop_tilt_target(l, w) || campop_dim_target(sc, l, w) ||
				    campop_freeze_target(sc, l, w))
					hlog::warn("campop: %s/%s/%s shows a wrapper %zu item(s) share; no pop filter on it", sc.canvas.c_str(),
						   sc.id.c_str(), l.id.c_str(), fx_users_locked(l.fx));
				continue;
			}
			if (campop_neon_target(l, l.effects, w))
				targets[filt_key("neon", sc.canvas, sc.id, l.id)] = {l.fx, 'n'};
			if (campop_tilt_target(l, w))
				targets[filt_key("tilt", sc.canvas, sc.id, l.id)] = {l.fx, 't'};
			if (campop_dim_target(sc, l, w))
				targets[filt_key("dim", sc.canvas, sc.id, l.id)] = {l.fx, 'd'};
			if (campop_freeze_target(sc, l, w))
				targets[filt_key("freeze", sc.canvas, sc.id, l.id)] = {l.fx, 'z'};
		}
	// the sheen colour: white at the sheen strength (the shader adds it as a screen blend)
	const uint32_t sv = (uint32_t)std::lround(std::clamp(w.sheen, 0.0, 1.0) * 255.0);
	const uint32_t sheen = (sv << 16) | (sv << 8) | sv;
	for (auto it = cp_filt_.begin(); it != cp_filt_.end();) { // gone, or on a wrapper the item no longer shows
		obs_source_t *par = it->second.parent ? obs_weak_source_get_source(it->second.parent) : nullptr;
		const auto t = targets.find(it->first);
		const bool keep = par && t != targets.end() && t->second.wrap == par && obs_filter_get_parent(it->second.filter) == par;
		if (keep && it->second.kind != 'd' && it->second.kind != 'z') {
			obs_data_t *st = obs_source_get_settings(it->second.filter);
			if (it->second.kind == 'n') {
				obs_data_set_int(st, "color", color);
				obs_data_set_double(st, "p1", rim);
				obs_data_set_double(st, "p2", glow);
			} else {
				obs_data_set_int(st, "color", sheen);
				obs_data_set_double(st, "p1", fx::pass_get(it->second.filter, 1));
				obs_data_set_double(st, "p2", fx::pass_get(it->second.filter, 2));
				obs_data_set_double(st, "p3", fx::pass_get(it->second.filter, 3));
			}
			obs_data_set_double(st, "p0", fx::pass_get(it->second.filter, 0)); // the tick's strength, kept: no dip
			obs_source_update(it->second.filter, st);
			obs_data_release(st);
		} else if (!keep && par && obs_filter_get_parent(it->second.filter) == par) {
			obs_source_filter_remove(par, it->second.filter);
		}
		if (par)
			obs_source_release(par);
		if (keep) {
			++it;
			continue;
		}
		obs_weak_source_release(it->second.parent);
		obs_source_release(it->second.filter);
		it = cp_filt_.erase(it);
	}
	for (auto &t : targets) {
		if (cp_filt_.count(t.first) || !t.second.wrap)
			continue;
		obs_data_t *st = obs_data_create();
		const char k = t.second.kind;
		obs_data_set_string(st, "kind", k == 'd' ? "dim" : k == 't' ? "tilt" : k == 'z' ? "freeze" : "neon");
		obs_data_set_double(st, "p0", 0.0);
		if (k == 'z')
			obs_data_set_double(st, "p1", 1.0);
		if (t.second.kind == 'n') {
			obs_data_set_double(st, "p1", rim);
			obs_data_set_double(st, "p2", glow);
			obs_data_set_int(st, "color", color);
		} else if (t.second.kind == 't') {
			obs_data_set_double(st, "p3", -1.0);
			obs_data_set_int(st, "color", sheen);
		}
		obs_source_t *f = obs_source_create_private("ujw_pass", ("ujw:campop:" + t.first).c_str(), st);
		obs_data_release(st);
		if (!f) {
			hlog::warn("campop: %s filter not available", t.first.c_str());
			continue;
		}
		obs_source_filter_add(t.second.wrap, f); // the tilt stays last: it turns the finished picture
		if (t.second.kind == 'n') { // drawn before a shadow or glow effect: the rim sits on the box edge, not on the shadow's
			FirstShadow fs{t.second.wrap};
			obs_source_enum_filters(t.second.wrap, find_shadow, &fs);
			if (fs.at >= 0)
				obs_source_filter_set_index(t.second.wrap, f, (size_t)fs.at);
		}
		cp_filt_[t.first] = {f, obs_source_get_weak_source(t.second.wrap), t.second.kind};
	}
	// 3. The tilt turns the finished picture (neon rim included): it stays the outermost filter (index 0 is drawn last),
	// also when a neon filter was added after it. D491 d: the freeze stays the innermost one (the last index, drawn
	// first): it copies the source's own frame, and the layer's effects and the spotlight dim go on over the frozen frame
	// as they do over the live one.
	for (auto &kv : cp_filt_) {
		if ((kv.second.kind != 't' && kv.second.kind != 'z') || !kv.second.parent)
			continue;
		if (obs_source_t *par = obs_weak_source_get_source(kv.second.parent)) {
			if (obs_filter_get_parent(kv.second.filter) == par) {
				const size_t n = obs_source_filter_count(par);
				const size_t want = kv.second.kind == 't' ? 0 : (n ? n - 1 : 0);
				if ((size_t)obs_source_filter_get_index(par, kv.second.filter) != want)
					obs_source_filter_set_index(par, kv.second.filter, want);
			}
			obs_source_release(par);
		}
	}
}
