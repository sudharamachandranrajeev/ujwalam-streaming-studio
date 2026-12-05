// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: camera pop in the studio (D487; timeline in campop.h, contract in studio.h). The overlay child decides
// when (chat, voice, random; effect guards), this file moves the camera layer: once per video frame, on the graphics
// thread, before the frame is drawn, so every step lands on a frame and the layout never jumps.
// D491 effects: grow, zoom punch + shake, flip + swing, neon frame + glow (campop.h). Size, centre offset and tilt are
// put on the scene item; the neon glow is a ujw_pass "neon" filter added here outside the tick (campop_neon_sync) and
// only turned up and down by the tick. At rest every value is the placement's own.
#include "studio.h"
#include "effects.h"
#include "log.h"
#include "rpc_server.h"

#include <util/platform.h>

#include <algorithm>
#include <cmath>
#include <cstring>
#include <regex>

using rpc::Error;

namespace {

int64_t now_ms()
{
	return (int64_t)(os_gettime_ns() / 1000000ULL);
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
	if (!id || (strcmp(id, "dshow_input") != 0 && strcmp(id, "ujw_test_capture") != 0))
		return true; // any other source with audio (media, browser): its sound is part of the layer
	// A capture: its device audio is off with a custom audio device and no device id (studio.cpp capture_audio_on).
	obs_data_t *st = obs_source_get_settings(src);
	const bool on = !obs_data_get_bool(st, "use_custom_audio_device") || *obs_data_get_string(st, "audio_device_id");
	obs_data_release(st);
	return on;
}

json::Value Studio::campop_set(const json::Value &p)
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
	bool seeded = false;
	uint32_t seed = 0, color = 0x83a1dc;
	double rim = 1.2, glow = 4.0;
	if (const json::Value *f = q.obj_opt("fx")) {
		rpc::Params fq(*f, {"enabled", "seed", "weights", "punch", "flip", "neon"});
		if (const json::Value *en = fq.arr_opt("enabled")) {
			if (en->size() > campop::FX_COUNT)
				throw Error(rpc::INVALID_PARAMS, "fx.enabled: at most 4");
			for (auto &x : en->as_array()) {
				const int id = x.is_string() ? campop::fx_id(x.as_string()) : -1;
				if (id < 0)
					throw Error(rpc::INVALID_PARAMS, "fx.enabled: grow, punch, flip or neon");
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
					throw Error(rpc::INVALID_PARAMS, "fx.weights: {grow|punch|flip|neon: 0..100}");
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
			if (!on || always)
				cp_.tl.reset(); // a pop that was up ends; the layers show at full size on the next frame
			cp_.gen++;
			cp_.wanted = true;
			hook = !cp_.hooked;
			cp_.hooked = true;
		}
		// A layer that is no longer a target goes back to what the scene says: its eye, full size.
		if (!removed.empty())
			campop_apply_locked(campop::Sample{}, false, removed);
		campop_neon_sync(); // D491: the neon filters follow the layer list and the neon switch
	}
	if (hook)
		obs_add_tick_callback(campop_tick_cb, this);
	std::string fxs;
	for (auto &n : fx_on)
		fxs += (fxs.empty() ? "" : ",") + n;
	hlog::info("campop: %s%s, %zu layer(s), effects %s", on ? "on" : "off", always ? " (camera always visible)" : "", count,
		   fxs.empty() ? "grow" : fxs.c_str());
	return campop_status(false);
}

json::Value Studio::campop_trigger(const std::string &phase, uint32_t duration_ms, const std::string &source)
{
	if (phase != "start" && phase != "extend")
		throw Error(rpc::INVALID_PARAMS, "phase: start or extend");
	if (duration_ms < 1 || duration_ms > 600000)
		throw Error(rpc::INVALID_PARAMS, "durationMs: 1..600000");
	const int64_t t = now_ms();
	std::lock_guard<std::mutex> lk(cp_m_);
	json::Value r = json::Value::object();
	if (!cp_.on || cp_.always) {
		r.set("phase", "ignored");
		r.set("up", false);
		return r;
	}
	// The tick may not have drawn the newest step yet: grow back from what is on screen (the last applied sample).
	const double shown = cp_.last_set && cp_.last.up ? cp_.last.scale : -1.0;
	const bool fresh = cp_.tl.trigger(t, duration_ms, shown);
	if (fresh) {
		cp_.starts++;
		cp_.first_ms = t;
		cp_.trace.clear();
	} else {
		cp_.extends++;
	}
	cp_.source = source.substr(0, 48);
	if (cp_.trace.size() < kCamPopTrace) {
		json::Value e = json::Value::object();
		e.set("t", t - cp_.first_ms);
		e.set("event", fresh ? "start" : "extend");
		e.set("effect", campop::fx_name(cp_.tl.fx()));
		cp_.trace.push_back(std::move(e));
	}
	r.set("phase", fresh ? "start" : "extend");
	r.set("effect", campop::fx_name(cp_.tl.fx()));
	r.set("up", true);
	r.set("endInMs", cp_.tl.end() - t);
	return r;
}

json::Value Studio::campop_status(bool with_trace, const std::string &probe_layer) const
{
	json::Value item;
	if (with_trace) { // m_ before cp_m_ (the lock order): what the first target item holds now
		std::vector<std::string> layers;
		{
			std::lock_guard<std::mutex> cl(cp_m_);
			layers = probe_layer.empty() ? cp_.layers : std::vector<std::string>{probe_layer};
		}
		std::lock_guard<std::recursive_mutex> ml(m_);
		item = campop_probe_locked(layers);
	}
	const int64_t t = now_ms();
	std::lock_guard<std::mutex> lk(cp_m_);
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
	if (with_trace) {
		json::Value tr = json::Value::array();
		for (auto &e : cp_.trace)
			tr.push(e);
		r.set("trace", std::move(tr));
		r.set("item", std::move(item));
	}
	return r;
}

bool Studio::campop_hides(const std::string &layer_id) const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!cp_.on || cp_.always || !has_layer(cp_.layers, layer_id))
		return false;
	return !cp_.tl.up(now_ms());
}

campop::Sample Studio::campop_look(const std::string &layer_id) const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!cp_.on || cp_.always || !has_layer(cp_.layers, layer_id))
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
			const auto nf = cp_neon_.find(sc.id + "/" + l.id);
			probe.set("neonFilter", nf != cp_neon_.end() && nf->second.filter != nullptr);
			probe.set("glow", nf != cp_neon_.end() && nf->second.filter ? r4(fx::pass_get(nf->second.filter, 0)) : 0.0);
			probe.set("deviceAudio", campop_audio_layer(l)); // true: left alone, its sound is in the mix
			return probe;
		}
	return json::Value();
}

void Studio::campop_apply_locked(const campop::Sample &s, bool active, const std::vector<std::string> &layers)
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
			const Base b = base_of(l.placement);
			const double out = l.fx ? fx::outset(l.effects) : 0;
			struct vec2 want;
			vec2_set(&want, (float)((b.w + 2 * out) * k.sx), (float)((b.h + 2 * out) * k.sy));
			struct vec2 cur;
			obs_sceneitem_get_bounds(l.item, &cur);
			// Size before visibility: an item that appears this frame appears at the step's size.
			// libobs keeps bounds to half a pixel (330.3 reads back as 330), so closer than that is the same size.
			if (std::fabs(cur.x - want.x) > 0.3f || std::fabs(cur.y - want.y) > 0.3f)
				obs_sceneitem_set_bounds(l.item, &want);
			// D491: the shake moves the centre, the flip tilts it; at rest both are the placement's own.
			struct vec2 pos, wpos;
			obs_sceneitem_get_pos(l.item, &pos);
			vec2_set(&wpos, (float)(b.cx + k.dx * b.w), (float)(b.cy + k.dy * b.h));
			if (std::fabs(pos.x - wpos.x) > 0.05f || std::fabs(pos.y - wpos.y) > 0.05f)
				obs_sceneitem_set_pos(l.item, &wpos);
			const float wrot = (float)(b.rot + k.rot);
			if (std::fabs(obs_sceneitem_get_rot(l.item) - wrot) > 0.005f)
				obs_sceneitem_set_rot(l.item, wrot);
			const auto nf = cp_neon_.find(sc.id + "/" + l.id);
			if (nf != cp_neon_.end() && nf->second.filter)
				fx::pass_set(nf->second.filter, 0, (float)k.glow);
			if (obs_sceneitem_visible(l.item) != show)
				obs_sceneitem_set_visible(l.item, show);
		}
}

void Studio::campop_tick()
{
	const int64_t t = now_ms();
	campop::Sample s;
	bool active, record;
	uint64_t gen;
	std::vector<std::string> layers;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		if (!cp_.hooked)
			return;
		cp_.ticks++;
		active = cp_.on && !cp_.always;
		s = cp_.tl.at(t);
		gen = cp_.gen;
		layers = cp_.layers;
		// D491: the punch's shake moves the picture in the hold too (a few hundred ms): those frames are traced as well
		const bool changed = !cp_.last_set || cp_.last.up != s.up || cp_.last.phase != s.phase || cp_.last.step != s.step ||
				     cp_.last.fx != s.fx || (s.fx == campop::PUNCH && std::fabs(cp_.last.dx - s.dx) > 1e-4);
		record = changed && (s.up || cp_.last.up) && cp_.trace.size() < kCamPopTrace;
	}
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock);
	if (!lk.owns_lock()) { // a load or edit holds the model: this frame keeps the last picture, the next one catches up
		std::lock_guard<std::mutex> cl(cp_m_);
		cp_.busy++;
		return;
	}
	{
		std::lock_guard<std::mutex> cl(cp_m_);
		if (cp_.gen != gen) // campop.set ran in between (it holds m_ while it changes the list): next frame
			return;
	}
	campop_apply_locked(s, active, layers);
	json::Value probe = record ? campop_probe_locked(layers) : json::Value(); // what the item holds for this frame
	lk.unlock();
	std::lock_guard<std::mutex> cl(cp_m_);
	if (record) {
		json::Value e = json::Value::object();
		e.set("t", t - cp_.first_ms);
		e.set("phase", phase_name(s.phase));
		e.set("step", (int64_t)s.step);
		e.set("scale", std::round(s.scale * 10000.0) / 10000.0);
		sample_json(e, s);
		e.set("visible", s.up || !active);
		if (!probe.is_null())
			e.set("item", std::move(probe));
		cp_.trace.push_back(std::move(e));
	}
	cp_.last = s;
	cp_.last_set = true;
}

void Studio::campop_neon_clear()
{
	std::lock_guard<std::recursive_mutex> ml(m_);
	for (auto &kv : cp_neon_) {
		if (obs_source_t *par = kv.second.parent ? obs_weak_source_get_source(kv.second.parent) : nullptr) {
			obs_source_filter_remove(par, kv.second.filter);
			obs_source_release(par);
		}
		obs_weak_source_release(kv.second.parent);
		obs_source_release(kv.second.filter);
	}
	cp_neon_.clear();
}

void Studio::campop_neon_sync()
{
	std::lock_guard<std::recursive_mutex> ml(m_);
	bool want;
	std::vector<std::string> layers;
	uint32_t color;
	double rim, glow;
	{
		std::lock_guard<std::mutex> lk(cp_m_);
		want = cp_.on && !cp_.always && std::find(cp_.fx_on.begin(), cp_.fx_on.end(), "neon") != cp_.fx_on.end();
		layers = cp_.layers;
		color = cp_.neon_color;
		rim = cp_.neon_rim;
		glow = cp_.neon_glow;
	}
	std::map<std::string, obs_source_t *> targets; // key -> the item's source now (no reference)
	if (want)
		for (auto &sc : scenes_)
			for (auto &l : sc.layers)
				if (l.item && !l.placement.is_null() && has_layer(layers, l.id) && !campop_audio_layer(l))
					targets[sc.id + "/" + l.id] = obs_sceneitem_get_source(l.item);
	for (auto it = cp_neon_.begin(); it != cp_neon_.end();) { // gone, or on a source the item no longer shows
		obs_source_t *par = it->second.parent ? obs_weak_source_get_source(it->second.parent) : nullptr;
		const auto t = targets.find(it->first);
		const bool keep = par && t != targets.end() && t->second == par && obs_filter_get_parent(it->second.filter) == par;
		if (keep) {
			obs_data_t *st = obs_source_get_settings(it->second.filter);
			obs_data_set_int(st, "color", color);
			obs_data_set_double(st, "p1", rim);
			obs_data_set_double(st, "p2", glow);
			obs_data_set_double(st, "p0", fx::pass_get(it->second.filter, 0)); // the tick's strength, kept: no dip
			obs_source_update(it->second.filter, st);
			obs_data_release(st);
		} else if (par && obs_filter_get_parent(it->second.filter) == par) {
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
		it = cp_neon_.erase(it);
	}
	for (auto &t : targets) {
		if (cp_neon_.count(t.first) || !t.second)
			continue;
		obs_data_t *st = obs_data_create();
		obs_data_set_string(st, "kind", "neon");
		obs_data_set_double(st, "p0", 0.0);
		obs_data_set_double(st, "p1", rim);
		obs_data_set_double(st, "p2", glow);
		obs_data_set_int(st, "color", color);
		obs_source_t *f = obs_source_create_private("ujw_pass", ("ujw:campop:neon:" + t.first).c_str(), st);
		obs_data_release(st);
		if (!f) {
			hlog::warn("campop: neon glow not available on %s", t.first.c_str());
			continue;
		}
		obs_source_filter_add(t.second, f);
		cp_neon_[t.first] = {f, obs_source_get_weak_source(t.second)};
	}
}
