// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: camera pop in the studio (D487; timeline in campop.h, contract in studio.h). The overlay child decides
// when (chat, voice, random; effect guards), this file moves the camera layer: once per video frame, on the graphics
// thread, before the frame is drawn, so every step lands on a frame and the layout never jumps.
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
	rpc::Params q(p, {"on", "alwaysVisible", "layers", "motion", "key", "info"}); // info: for the overlay child (methods.cpp)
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
	}
	if (hook)
		obs_add_tick_callback(campop_tick_cb, this);
	hlog::info("campop: %s%s, %zu layer(s)", on ? "on" : "off", always ? " (camera always visible)" : "", count);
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
		cp_.trace.push_back(std::move(e));
	}
	r.set("phase", fresh ? "start" : "extend");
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
	const campop::Sample s = cp_.tl.at(t);
	r.set("up", s.up);
	r.set("phase", phase_name(s.phase));
	r.set("step", (int64_t)s.step);
	r.set("scale", std::round(s.scale * 10000.0) / 10000.0);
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

double Studio::campop_scale(const std::string &layer_id) const
{
	std::lock_guard<std::mutex> lk(cp_m_);
	if (!cp_.on || cp_.always || !has_layer(cp_.layers, layer_id))
		return 1.0;
	const campop::Sample s = cp_.tl.at(now_ms());
	return s.up ? s.scale : 1.0;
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
			const double k = act && s.up ? s.scale : 1.0;
			// The placement's box (apply_placement): bounds = box + the effects' outset on each side, centred on the
			// box centre. Scaling the bounds about that centre is the legacy scaled() about the layer centre.
			const double w = std::max(pnum(l.placement, "width", 0), 1.0), h = std::max(pnum(l.placement, "height", 0), 1.0);
			const double out = l.fx ? fx::outset(l.effects) : 0;
			struct vec2 want;
			vec2_set(&want, (float)((w + 2 * out) * k), (float)((h + 2 * out) * k));
			struct vec2 cur;
			obs_sceneitem_get_bounds(l.item, &cur);
			// Size before visibility: an item that appears this frame appears at the step's size.
			// libobs keeps bounds to half a pixel (330.3 reads back as 330), so closer than that is the same size.
			if (std::fabs(cur.x - want.x) > 0.3f || std::fabs(cur.y - want.y) > 0.3f)
				obs_sceneitem_set_bounds(l.item, &want);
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
		const bool changed = !cp_.last_set || cp_.last.up != s.up || cp_.last.phase != s.phase || cp_.last.step != s.step;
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
		e.set("visible", s.up || !active);
		if (!probe.is_null())
			e.set("item", std::move(probe));
		cp_.trace.push_back(std::move(e));
	}
	cp_.last = s;
	cp_.last_set = true;
}
