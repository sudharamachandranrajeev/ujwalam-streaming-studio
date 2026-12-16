// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: scene model on libobs. See studio.h.
#include "studio.h"
#include "platform_ids.h"
#include "audio_tools.h"
#include "checks.h"
#include "effects.h"
#include "shader_transition.h"
#include "log.h"
#include "obs_runtime.h"
#include "rpc_server.h"
#include "scene_music.h"
#include "screen_capture.h"
#include "voice_filter.h"

#include <obs-audio-controls.h>
#include <util/platform.h>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <regex>
#include <set>

namespace fs = std::filesystem;
using rpc::Error;
using chk::get_bool;
using chk::get_int;
using chk::get_num;
using chk::get_str;
using chk::only_keys;

namespace {

const char *TEST_FORMAT = "ujwalam-host-test";

const std::regex &id_re()
{
	static const std::regex re("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
	return re;
}

std::string check_id(const json::Value *v, const char *what)
{
	if (!v || !v->is_string() || !std::regex_match(v->as_string(), id_re()))
		throw Error(rpc::INVALID_PARAMS, std::string("bad ") + what + " id");
	return v->as_string();
}

// Host test format colours: "#RRGGBB" or "#AARRGGBB" (alpha first) -> libobs ABGR
uint32_t parse_color(const std::string &s)
{
	static const std::regex re("^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$");
	if (!std::regex_match(s, re))
		throw Error(rpc::INVALID_PARAMS, "color must be #RRGGBB or #AARRGGBB");
	uint32_t v = (uint32_t)std::stoul(s.substr(1), nullptr, 16);
	uint32_t a = s.size() == 9 ? (v >> 24) & 0xFF : 0xFF;
	uint32_t r = (v >> 16) & 0xFF, g = (v >> 8) & 0xFF, b = v & 0xFF;
	return (a << 24) | (b << 16) | (g << 8) | r;
}

std::string existing_file(const json::Value &o, const char *k, const char *what)
{
	std::string f = get_str(o, k, "", 1024, what);
	if (f.empty())
		throw Error(rpc::INVALID_PARAMS, std::string(what) + ": missing " + k);
	fs::path p = fs::u8path(f);
	std::error_code ec;
	if (!p.is_absolute() || !fs::is_regular_file(p, ec))
		throw Error(rpc::INVALID_PARAMS, std::string(what) + ": " + k + " must be an absolute path to an existing file");
	return p.generic_u8string();
}

enum obs_monitoring_type monitoring_type(const std::string &m)
{
	if (m == "monitor-only")
		return OBS_MONITORING_TYPE_MONITOR_ONLY;
	if (m == "monitor-and-output")
		return OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT;
	return OBS_MONITORING_TYPE_NONE;
}

// Project v1 audio.tracks as (id, name) in order: bit n of a source's mixers is track n. Empty for the test format.
std::vector<std::pair<std::string, std::string>> project_tracks(const json::Value &doc)
{
	std::vector<std::pair<std::string, std::string>> t;
	const json::Value *au = doc.find("audio");
	const json::Value *tr = au ? au->find("tracks") : nullptr;
	if (tr && tr->is_array())
		for (auto &x : tr->as_array()) {
			const json::Value *id = x.find("id"), *nm = x.find("name");
			if (id && id->is_string() && t.size() < 32)
				t.emplace_back(id->as_string(), nm && nm->is_string() ? nm->as_string() : id->as_string());
		}
	return t;
}

// D460: a media layer whose sound is not wanted drops its audio here. libobs puts every source with OBS_SOURCE_AUDIO
// on obs->data.first_audio_source (obs-source.c obs_source_init) and audio buffering looks at each of them that has
// sent audio (obs-audio.c find_min_ts / audio_buffer_insufficient need source->audio_ts), whatever its mixers, mute
// or audio_active flag. A filter's filter_audio returning NULL stops obs_source_output_audio before
// source_output_audio_data (obs-source.c filter_async_audio), so audio_ts stays 0 and the source never takes part.
constexpr const char *kAudioDropId = "ujw_audio_drop";
constexpr const char *kAudioDropName = "ujw:no-sound";

const char *drop_name(void *) { return "Ujwalam no sound"; }
void *drop_create(obs_data_t *, obs_source_t *src) { return src; } // non-null: an enabled filter (video passes through)
void drop_destroy(void *) {}
obs_audio_data *drop_audio(void *, obs_audio_data *) { return nullptr; }

void register_audio_drop()
{
	static bool done = false;
	if (done)
		return;
	done = true;
	obs_source_info i = {};
	i.id = kAudioDropId;
	i.type = OBS_SOURCE_TYPE_FILTER;
	i.output_flags = OBS_SOURCE_AUDIO | OBS_SOURCE_CAP_DISABLED; // never listed in a filter menu
	i.get_name = drop_name;
	i.create = drop_create;
	i.destroy = drop_destroy;
	i.filter_audio = drop_audio;
	obs_register_source(&i);
}

// on: the source's sound joins libobs audio (drop filter removed); off: it is dropped before mixing.
void set_layer_sound(obs_source_t *src, bool on)
{
	obs_source_t *f = obs_source_get_filter_by_name(src, kAudioDropName);
	if (on && f)
		obs_source_filter_remove(src, f);
	if (!on && !f) {
		register_audio_drop();
		obs_source_t *n = obs_source_create_private(kAudioDropId, kAudioDropName, nullptr);
		if (n) {
			obs_source_filter_add(src, n);
			obs_source_release(n);
		}
	}
	if (f)
		obs_source_release(f);
}

bool sound_dropped(obs_source_t *src)
{
	obs_source_t *f = obs_source_get_filter_by_name(src, kAudioDropName);
	if (f)
		obs_source_release(f);
	return f != nullptr;
}

} // namespace

// Per-source audio meter (libobs volmeter, log fader). Values in dBFS, max over channels. last_ns: os_gettime_ns of
// the newest audio packet the source delivered (libobs calls capture callbacks for every packet, muted or not; a
// healthy WASAPI source sends packets, silent ones included, about every 10 ms). 0 = none yet.
struct Studio::Meter {
	obs_volmeter_t *vm = nullptr;
	obs_source_t *src = nullptr;
	std::atomic<float> peak{-INFINITY}, magnitude{-INFINITY};
	std::atomic<uint64_t> last_ns{0};
	// Peak hold (B8, 2026-11-18): the highest peak of a short window, so a beat between two reads (the studio reads every
	// 250 ms, the volmeter calls about every 50 ms) still shows. A window, not reset-on-read: two studio windows read the
	// same meter. Written by the volmeter thread only; a reader may see the hold and its time from different calls, which
	// at worst shows one stale peak for one read.
	static constexpr uint64_t kHoldNs = 300ull * 1000000ull;
	std::atomic<float> hold{-INFINITY};
	std::atomic<uint64_t> hold_ns{0};
	float held_peak() const
	{
		const uint64_t t = hold_ns.load();
		return t && os_gettime_ns() - t <= kHoldNs ? hold.load() : peak.load();
	}
	static void on_audio(void *p, obs_source_t *, const struct audio_data *, bool)
	{
		static_cast<Meter *>(p)->last_ns = os_gettime_ns();
	}
	static void cb(void *p, const float mag[MAX_AUDIO_CHANNELS], const float pk[MAX_AUDIO_CHANNELS],
		       const float[MAX_AUDIO_CHANNELS])
	{
		auto *m = static_cast<Meter *>(p);
		float a = -INFINITY, b = -INFINITY;
		for (int i = 0; i < MAX_AUDIO_CHANNELS; i++) {
			a = std::max(a, mag[i]);
			b = std::max(b, pk[i]);
		}
		m->magnitude = a;
		m->peak = b;
		const uint64_t now = os_gettime_ns();
		if (!(b < m->hold.load()) || now - m->hold_ns.load() > kHoldNs) { // a higher peak, or the old one has aged out
			m->hold = b;
			m->hold_ns = now;
		}
	}
	explicit Meter(obs_source_t *s) : src(s)
	{
		vm = obs_volmeter_create(OBS_FADER_LOG);
		obs_volmeter_attach_source(vm, src);
		obs_volmeter_add_callback(vm, cb, this);
		obs_source_add_audio_capture_callback(src, on_audio, this);
	}
	~Meter()
	{
		obs_source_remove_audio_capture_callback(src, on_audio, this);
		obs_volmeter_remove_callback(vm, cb, this);
		obs_volmeter_detach_source(vm);
		obs_volmeter_destroy(vm);
	}
};

Studio::Src::~Src()
{
	meter.reset(); // detach the volmeter before the source goes
	if (src) {
		obs_source_remove(src);
		obs_source_release(src);
	}
}

std::string Studio::norm_canvas(const std::string &c)
{
	if (c == "H" || c == "h")
		return "H";
	if (c == "V" || c == "v")
		return "V";
	return "";
}

Studio::~Studio()
{
	teardown();
	// Device audio sources replaced by the audio watchdog go last: the destroy of one whose capture died can block
	// libobs's destruction thread (obs_runtime.h shutdown guard).
	parked_.clear();
}

Studio::Canvas *Studio::canvas(const std::string &id)
{
	std::string n = norm_canvas(id);
	for (auto &c : canvases_)
		if (c.id == n)
			return &c;
	return nullptr;
}

const Studio::Canvas *Studio::canvas(const std::string &id) const
{
	return const_cast<Studio *>(this)->canvas(id);
}

Studio::Scene *Studio::scene(const std::string &id, const std::string &cv)
{
	for (auto &s : scenes_)
		if (s.id == id && s.canvas == cv)
			return &s;
	return nullptr;
}

const Studio::Scene *Studio::scene(const std::string &id, const std::string &cv) const
{
	return const_cast<Studio *>(this)->scene(id, cv);
}

std::vector<Studio::Scene *> Studio::scenes_named(const std::string &id, const std::string &cv)
{
	std::string n = norm_canvas(cv);
	if (!cv.empty() && n.empty())
		throw Error(rpc::INVALID_PARAMS, "canvas must be H or V");
	std::vector<Scene *> r;
	for (auto &s : scenes_)
		if (s.id == id && (n.empty() || s.canvas == n))
			r.push_back(&s);
	if (r.empty())
		throw Error(rpc::INVALID_PARAMS, "no such scene");
	return r;
}

Studio::Scene *Studio::one_scene(const std::string &id, const std::string &cv)
{
	auto v = scenes_named(id, cv);
	if (v.size() > 1)
		throw Error(rpc::INVALID_PARAMS, "scene is on H and V: pass canvas");
	return v.front();
}

static void route_channel(const std::string &id, obs_canvas_t *vc, obs_source_t *src)
{
	if (id == "H")
		obs_set_output_source(0, src);
	else if (vc)
		obs_canvas_set_channel(vc, 0, src);
}

// Channel 0 of a canvas is its transition (created on first use, sized to the canvas); the scene is the transition's
// child. animate: a scene switch fades (fade with a duration) or plays the stinger (stinger); otherwise it cuts. The
// fade transition also does the cuts; while the type is stinger the stinger transition is on the channel instead
// (swapped with obs_transition_swap_begin/end, as the OBS frontend does). A transition that cannot be created (no
// obs-transitions module) falls back to routing the scene directly (cuts).
static void swap_to(const std::string &id, obs_canvas_t *vc, obs_source_t *&routed, obs_source_t *next)
{
	if (routed == next)
		return;
	if (routed && next) {
		obs_transition_swap_begin(next, routed);
		route_channel(id, vc, next);
		obs_transition_swap_end(next, routed);
	} else {
		route_channel(id, vc, next);
	}
	routed = next;
}

// Types that run on the canvas's second transition object (st): the stinger (D242) and the D391 types.
// A private transition source of `kind`, sized to the canvas; nullptr when it cannot run. libobs returns a source even
// for an unknown id or a failed create (obs-source.c obs_source_create_internal keeps it for the user's data, without
// plugin data); obs_obj_invalid tells those apart, and such a candidate is released before any canvas state changes.
static obs_source_t *create_transition(const char *kind, const std::string &name, obs_data_t *settings, uint32_t w, uint32_t h)
{
	obs_source_t *cand = obs_source_create_private(kind, name.c_str(), settings);
	if (cand && obs_obj_invalid(cand)) {
		obs_source_release(cand);
		cand = nullptr;
	}
	if (cand)
		obs_transition_set_size(cand, w, h);
	return cand;
}

// MV1 (D512): one property of a plugin's own obs_properties as JSON {key, label, kind, min, max, step, items, default}.
static json::Value prop_json(obs_property_t *p, obs_data_t *defs)
{
	json::Value o = json::Value::object();
	const char *key = obs_property_name(p);
	o.set("key", key ? key : "");
	const char *desc = obs_property_description(p);
	o.set("label", desc ? desc : "");
	switch (obs_property_get_type(p)) {
	case OBS_PROPERTY_BOOL:
		o.set("kind", "bool");
		o.set("default", obs_data_get_default_bool(defs, key));
		break;
	case OBS_PROPERTY_INT:
		o.set("kind", "int");
		o.set("min", (int64_t)obs_property_int_min(p));
		o.set("max", (int64_t)obs_property_int_max(p));
		o.set("step", (int64_t)obs_property_int_step(p));
		o.set("default", (int64_t)obs_data_get_default_int(defs, key));
		break;
	case OBS_PROPERTY_FLOAT:
		o.set("kind", "float");
		o.set("min", obs_property_float_min(p));
		o.set("max", obs_property_float_max(p));
		o.set("step", obs_property_float_step(p));
		o.set("default", obs_data_get_default_double(defs, key));
		break;
	case OBS_PROPERTY_LIST: {
		const enum obs_combo_format f = obs_property_list_format(p);
		o.set("kind", f == OBS_COMBO_FORMAT_INT ? "listInt" : f == OBS_COMBO_FORMAT_FLOAT ? "listFloat" : "listString");
		json::Value items = json::Value::array();
		const size_t n = obs_property_list_item_count(p);
		for (size_t i = 0; i < n; i++) {
			json::Value it = json::Value::object();
			const char *nm = obs_property_list_item_name(p, i);
			it.set("label", nm ? nm : "");
			if (f == OBS_COMBO_FORMAT_INT)
				it.set("value", (int64_t)obs_property_list_item_int(p, i));
			else if (f == OBS_COMBO_FORMAT_FLOAT)
				it.set("value", obs_property_list_item_float(p, i));
			else {
				const char *sv = obs_property_list_item_string(p, i);
				it.set("value", sv ? sv : "");
			}
			items.push(std::move(it));
		}
		o.set("items", std::move(items));
		if (f == OBS_COMBO_FORMAT_INT)
			o.set("default", (int64_t)obs_data_get_default_int(defs, key));
		else if (f == OBS_COMBO_FORMAT_FLOAT)
			o.set("default", obs_data_get_default_double(defs, key));
		else {
			const char *dv = obs_data_get_default_string(defs, key);
			o.set("default", dv ? dv : "");
		}
		break;
	}
	case OBS_PROPERTY_GROUP:
		o.set("kind", "group");
		break;
	default:
		o.set("kind", "other");
		break;
	}
	return o;
}

static void props_walk(obs_properties_t *ps, obs_data_t *defs, json::Value &out)
{
	for (obs_property_t *p = obs_properties_first(ps); p; obs_property_next(&p)) {
		out.push(prop_json(p, defs));
		if (obs_property_get_type(p) == OBS_PROPERTY_GROUP)
			if (obs_properties_t *g = obs_property_group_content(p))
				props_walk(g, defs, out);
	}
}

// Test seam (host tests only): UJWALAM_TEST_MOVE_CREATE_FAIL=1 with UJWALAM_HEADLESS=1 acts as if the loaded Move plugin
// could not make its transition (D515 review), so "broken" and the fade fallback can be tested. Only ever plainer.
static bool test_move_create_fail()
{
	const char *h = std::getenv("UJWALAM_HEADLESS");
	const char *f = std::getenv("UJWALAM_TEST_MOVE_CREATE_FAIL");
	return h && f && std::strcmp(h, "1") == 0 && std::strcmp(f, "1") == 0;
}

static obs_source_t *create_move(const std::string &name, obs_data_t *d, uint32_t w, uint32_t h)
{
	return test_move_create_fail() ? nullptr : create_transition("move_transition", name, d, w, h);
}

// Every property the Move transition lists (a private instance made and released for it: the plugin's properties
// callback reads its own data). made: false when no instance could be made (plugin not loaded, or its create failed).
static json::Value move_props_all(bool &made)
{
	json::Value out = json::Value::array();
	obs_source_t *t = create_move("ujw:move-schema", nullptr, 16, 16);
	made = t != nullptr;
	if (!t)
		return out;
	obs_data_t *defs = obs_get_source_defaults("move_transition");
	if (obs_properties_t *ps = obs_source_properties(t)) {
		props_walk(ps, defs, out);
		obs_properties_destroy(ps);
	}
	obs_data_release(defs);
	obs_source_release(t);
	return out;
}

// MV1 (D512): the Move settings Ujwalam offers, each wrapped from the plugin's own property (its list or its range, read
// at run time, never hardcoded): the easing and easing function of layers that are in both scenes (easing_match,
// easing_function_match), the bend of their path (curve_match), and the zoom of layers that appear or go (zoom_in and
// zoom_out, one value). Every other Move setting keeps the plugin's default. A field whose property the loaded plugin
// does not list is not offered (and refused).
static const std::vector<std::pair<const char *, int64_t>> kMoveEasing = {{"none", 0}, {"in", 1}, {"out", 2}, {"inOut", 3}};
static const std::vector<std::pair<const char *, int64_t>> kMoveFunction = {
	{"quadratic", 1}, {"cubic", 2}, {"quartic", 3}, {"quintic", 4}, {"sine", 5}, {"circular", 6},
	{"exponential", 7}, {"elastic", 8}, {"bounce", 9}, {"back", 10}};

static const json::Value *prop_by_key(const json::Value &all, const char *key)
{
	for (auto &p : all.as_array())
		if (const json::Value *k = p.find("key"); k && k->is_string() && k->as_string() == key)
			return &p;
	return nullptr;
}

static json::Value move_choice_field(const json::Value &all, const char *field, const char *key,
				     const std::vector<std::pair<const char *, int64_t>> &ids)
{
	const json::Value *p = prop_by_key(all, key);
	if (!p || p->find("kind")->as_string() != "listInt")
		return json::Value();
	json::Value choices = json::Value::array();
	std::string def;
	const int64_t dv = p->find("default")->as_int();
	for (auto &id : ids)
		for (auto &it : p->find("items")->as_array())
			if (it.find("value")->as_int() == id.second) {
				json::Value c = json::Value::object();
				c.set("id", id.first);
				c.set("label", it.find("label")->as_string());
				choices.push(std::move(c));
				if (id.second == dv)
					def = id.first;
			}
	if (choices.size() == 0)
		return json::Value();
	json::Value o = json::Value::object();
	o.set("field", field);
	o.set("key", key);
	o.set("label", p->find("label")->as_string());
	o.set("kind", "choice");
	o.set("choices", std::move(choices));
	o.set("default", def.empty() ? json::Value() : json::Value(def));
	return o;
}

static json::Value move_number_field(const json::Value &all, const char *field, std::vector<const char *> keys)
{
	double lo = -1e300, hi = 1e300, step = 0, def = 0;
	std::string label;
	json::Value ks = json::Value::array();
	for (const char *key : keys) {
		const json::Value *p = prop_by_key(all, key);
		if (!p || (p->find("kind")->as_string() != "float" && p->find("kind")->as_string() != "int"))
			return json::Value();
		lo = std::max(lo, p->find("min")->as_double());
		hi = std::min(hi, p->find("max")->as_double());
		step = std::max(step, p->find("step")->as_double());
		if (label.empty()) {
			label = p->find("label")->as_string();
			def = p->find("default")->as_double();
		}
		ks.push(key);
	}
	if (!(lo <= hi))
		return json::Value();
	json::Value o = json::Value::object();
	o.set("field", field);
	o.set("key", ks.size() == 1 ? ks.as_array().front() : ks);
	o.set("label", label);
	o.set("kind", "number");
	o.set("min", lo);
	o.set("max", hi);
	o.set("step", step);
	o.set("default", std::clamp(def, lo, hi));
	return o;
}

// {settings: [...]} for transitions.types; computed once per run (the plugin cannot load or go away while it runs).
// D515 review: only a good read is kept. When no Move instance could be made, the answer is empty and move_made()
// false; it is tried again at most every 30 s (each try may log the plugin's own error).
static std::mutex g_move_m;
static bool g_move_have = false;
static int64_t g_move_tried_ms = INT64_MIN;
static json::Value g_move_schema = json::Value::array(); // written once, under g_move_m, before g_move_have
static const json::Value g_move_none = json::Value::array();

static const json::Value &move_schema()
{
	std::lock_guard<std::mutex> lk(g_move_m);
	if (g_move_have)
		return g_move_schema;
	const int64_t now = (int64_t)(os_gettime_ns() / 1000000ULL);
	if (g_move_tried_ms != INT64_MIN && now - g_move_tried_ms < 30000)
		return g_move_none; // the last try failed
	g_move_tried_ms = now;
	bool made = false;
	const json::Value all = move_props_all(made);
	if (!made)
		return g_move_none;
	json::Value s = json::Value::array();
	for (json::Value f : {move_choice_field(all, "moveEasing", "easing_match", kMoveEasing),
			      move_choice_field(all, "moveFunction", "easing_function_match", kMoveFunction),
			      move_number_field(all, "curve", {"curve_match"}), move_number_field(all, "zoom", {"zoom_in", "zoom_out"})})
		if (f.is_object())
			s.push(std::move(f));
	g_move_schema = std::move(s);
	g_move_have = true;
	return g_move_schema;
}

// true once a Move instance was made (the plugin is loaded and makes its transition)
static bool move_made()
{
	move_schema();
	std::lock_guard<std::mutex> lk(g_move_m);
	return g_move_have;
}

static const json::Value *schema_field(const json::Value &schema, const std::string &field)
{
	for (auto &f : schema.as_array())
		if (f.find("field")->as_string() == field)
			return &f;
	return nullptr;
}

// Checks the given Move fields against the plugin's own schema and writes them into d (the plugin's keys); info gets
// what was set (transitions() reports it). Throws INVALID_PARAMS for a value outside the plugin's list or range, or a
// field the loaded plugin does not offer.
static void move_apply_fields(const json::Value &given, obs_data_t *d, json::Value &info)
{
	if (!given.is_object() || given.size() == 0)
		return;
	const json::Value &schema = move_schema();
	for (auto &kv : given.members()) {
		const json::Value *f = schema_field(schema, kv.first);
		if (!f)
			throw Error(rpc::INVALID_PARAMS, kv.first + " is not a setting of the loaded Move plugin");
		if (f->find("kind")->as_string() == "choice") {
			const auto &ids = kv.first == "moveEasing" ? kMoveEasing : kMoveFunction;
			const std::string want = kv.second.is_string() ? kv.second.as_string() : "";
			bool offered = false;
			for (auto &c : f->find("choices")->as_array())
				offered = offered || c.find("id")->as_string() == want;
			auto id = std::find_if(ids.begin(), ids.end(), [&](const auto &x) { return want == x.first; });
			if (!offered || id == ids.end())
				throw Error(rpc::INVALID_PARAMS, kv.first + " must be one of the Move plugin's choices");
			obs_data_set_int(d, f->find("key")->as_string().c_str(), id->second);
			info.set(kv.first, want);
		} else {
			const double lo = f->find("min")->as_double(), hi = f->find("max")->as_double();
			if (!kv.second.is_number() || !(kv.second.as_double() >= lo && kv.second.as_double() <= hi)) {
				char b[96];
				std::snprintf(b, sizeof b, " must be %g..%g (the Move plugin's range)", lo, hi);
				throw Error(rpc::INVALID_PARAMS, kv.first + b);
			}
			const double v = kv.second.as_double();
			const json::Value &key = *f->find("key");
			if (key.is_string())
				obs_data_set_double(d, key.as_string().c_str(), v);
			else
				for (auto &k : key.as_array())
					obs_data_set_double(d, k.as_string().c_str(), v);
			info.set(kv.first, v);
		}
	}
}

// Test seam (host tests only): UJWALAM_TEST_SHADER_FAIL=<style> with UJWALAM_HEADLESS=1 acts as if that style's shader
// did not compile, so the fade fallback can be tested. It only ever makes a transition plainer.
static bool test_shader_fail(const std::string &style)
{
	const char *h = std::getenv("UJWALAM_HEADLESS");
	const char *f = std::getenv("UJWALAM_TEST_SHADER_FAIL");
	return h && f && std::strcmp(h, "1") == 0 && style == f;
}

static bool uses_st(const std::string &t)
{
	return t == "stinger" || t == "slide" || t == "swipe" || t == "wipe" || t == "fadeColor" || t == "move" || shadertr::is_style(t);
}

// D391: project type -> libobs transition id (nullptr: not a type).
static const char *obs_transition_id(const std::string &t)
{
	if (t == "stinger")
		return "obs_stinger_transition";
	if (t == "slide")
		return "slide_transition";
	if (t == "swipe")
		return "swipe_transition";
	if (t == "wipe")
		return "wipe_transition";
	if (t == "fadeColor")
		return "fade_to_color_transition";
	if (t == "fade" || t == "cut")
		return "fade_transition";
	if (t == "move") // D512: Move plugin by Exeldro (data/plugins/move.json), an in-app download (not in the setup); absent -> runs as a fade
		return "move_transition";
	if (shadertr::is_style(t)) // 2026-11-28 shader styles (shader_transition.h)
		return shadertr::ID;
	return nullptr;
}

// D391: a luma wipe id (data/transitions/luma-wipes.json) is the image's file name without .png; true when
// obs-transitions ships that file (luma_wipes/<id>.png).
static bool luma_wipe_present(const std::string &id)
{
	static const std::regex re("^[a-z0-9]+(-[a-z0-9]+)*$");
	if (id.empty() || id.size() > 48 || !std::regex_match(id, re))
		return false;
	obs_module_t *m = obs_get_module("obs-transitions");
	if (!m)
		return false;
	char *f = obs_find_module_file(m, ("luma_wipes/" + id + ".png").c_str());
	bool ok = f != nullptr;
	bfree(f);
	return ok;
}

void Studio::set_channel(Canvas &c, Scene *s, bool animate)
{
	obs_source_t *src = s ? obs_scene_get_source(s->scene) : nullptr;
	if (!c.tr && src) {
		std::string name = "ujw:transition:" + c.id;
		c.tr = obs_source_create_private("fade_transition", name.c_str(), nullptr);
		if (c.tr)
			obs_transition_set_size(c.tr, c.w, c.h);
		else
			hlog::warn("canvas %s: fade_transition unavailable; scene switches cut", c.id.c_str());
	}
	if (!c.tr) {
		route_channel(c.id, c.vc, src);
		c.active = s ? s->id : "";
		return;
	}
	obs_source_t *want = uses_st(c.tr_type) && c.st ? c.st : c.tr;
	swap_to(c.id, c.vc, c.routed, want);
	bool change = animate && src && !c.active.empty() && (!s || c.active != s->id);
	if (easer_)
		easer_->end(c.id); // a new switch (or a cut) takes over from a running eased fade
	const bool fade_like = c.tr_type == "fade" || c.tr_fallback; // a failed shader style runs as a fade
	if (change && want == c.st && c.tr_type != "stinger" && c.tr_ms == 0) {
		obs_transition_set(c.st, src); // a D391 type with no duration: a cut
	} else if (change && want == c.st && shadertr::is_style(c.tr_type)) {
		// Shader styles always run in manual mode under the easer (linear included), so every style takes a curve.
		if (obs_transition_start(c.st, OBS_TRANSITION_MODE_MANUAL, c.tr_ms, src)) {
			if (!easer_)
				easer_ = std::make_unique<ease::Easer>();
			easer_->begin(c.id, c.st, c.tr_ms, c.tr_ease);
		} else {
			obs_transition_set(c.st, src);
		}
	} else if (change && want == c.st) {
		// stinger: tr_ms is 0 and its own length is the duration (fixed); D391 types run over tr_ms
		if (!obs_transition_start(c.st, OBS_TRANSITION_MODE_AUTO, c.tr_ms, src))
			obs_transition_set(c.st, src);
	} else if (change && fade_like && c.tr_ms > 0 && c.tr_ease != "linear") {
		// D327 TR1: eased fade = manual mode driven by the easer's tick callback (transition_ease.h).
		if (obs_transition_start(c.tr, OBS_TRANSITION_MODE_MANUAL, c.tr_ms, src)) {
			if (!easer_)
				easer_ = std::make_unique<ease::Easer>();
			easer_->begin(c.id, c.tr, c.tr_ms, c.tr_ease);
		} else {
			obs_transition_set(c.tr, src);
		}
	} else if (change && fade_like && c.tr_ms > 0) {
		if (!obs_transition_start(c.tr, OBS_TRANSITION_MODE_AUTO, c.tr_ms, src))
			obs_transition_set(c.tr, src);
	} else {
		obs_transition_set(want, src);
	}
	c.active = s ? s->id : "";
}

json::Value Studio::transition_set(const std::string &cv, const TransitionSpec &t)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const std::string &type = t.type;
	const json::Value *file = t.file;
	const int64_t point_ms = t.point_ms;
	const bool audio = t.audio;
	const std::string &easing = t.easing;
	if (!obs_transition_id(type))
		throw Error(rpc::INVALID_PARAMS, "type must be cut, fade, stinger, slide, swipe, wipe, fadeColor, move, blurZoom, "
						 "lightLeak, motionSwipe, glitch, heartbeat or pop");
	if (!ease::known(easing))
		throw Error(rpc::INVALID_PARAMS, "unknown easing curve");
	if (easing != "linear" && type != "fade" && !shadertr::is_style(type))
		throw Error(rpc::INVALID_PARAMS, "easing is for a fade or a shader style only");
	if (t.ms < 0 || t.ms > 10000)
		throw Error(rpc::INVALID_PARAMS, "durationMs must be 0..10000");
	Canvas *c = canvas(norm_canvas(cv));
	if (!c)
		throw Error(rpc::INVALID_PARAMS, "unknown canvas");
	obs_source_t *old_st = c->st; // released below once it is off the channel (a type change, or back to cut/fade)
	json::Value info;               // D391: the type's own fields as transitions() reports them
	bool fallback = false;
	if (shadertr::is_style(type)) {
		// 2026-11-28: a fresh ujw_shader_transition for the style (never an update of the one in use, as D391 below).
		std::string dirn = t.direction;
		if (type == "motionSwipe") {
			if (dirn.empty())
				dirn = "left";
			if (dirn != "left" && dirn != "right" && dirn != "up" && dirn != "down")
				throw Error(rpc::INVALID_PARAMS, "direction must be left, right, up or down");
		} else if (!dirn.empty()) {
			throw Error(rpc::INVALID_PARAMS, "direction is not a field of a " + type + " transition");
		}
		obs_data_t *d = obs_data_create();
		obs_data_set_string(d, "style", type.c_str());
		// where the old scene goes, in uv units (y down)
		obs_data_set_double(d, "dir_x", dirn == "left" ? -1.0 : dirn == "right" ? 1.0 : 0.0);
		obs_data_set_double(d, "dir_y", dirn == "up" ? -1.0 : dirn == "down" ? 1.0 : 0.0);
		std::string name = std::string("ujw:transition-") + type + ":" + c->id;
		obs_source_t *cand = test_shader_fail(type) ? nullptr : create_transition(shadertr::ID, name, d, c->w, c->h);
		obs_data_release(d);
		info = json::Value::object();
		if (type == "motionSwipe")
			info.set("direction", dirn);
		if (cand) {
			c->st = cand;
			c->st_kind = shadertr::ID;
		} else {
			// The shader did not compile (or the type is not registered): a fade of the same length and curve on tr,
			// never a black frame and never a refusal the UI would have to handle.
			hlog::warn("transition %s: %s shader unavailable; running a fade instead", c->id.c_str(), type.c_str());
			c->st = nullptr;
			c->st_kind.clear();
			fallback = true;
			info.set("fallback", true);
		}
		c->st_ref.clear();
		c->st_point = 0;
		c->st_audio = true;
		c->tr_ms = (uint32_t)t.ms;
	} else if (type == "move") {
		// D512: layers that are in both scenes glide to their new place; the rest fade. MV1: the offered settings
		// (move_apply_fields, checked against the plugin's own properties), the plugin's defaults for the rest; a fresh
		// object each time, as below. Plugin missing or create failed: a fade of the same length (the fields are
		// then ignored: the canvas must never refuse the switch).
		std::string name = "ujw:transition-move:" + c->id;
		info = json::Value::object();
		obs_data_t *d = obs_data_create();
		const bool loaded = obs_source_get_display_name("move_transition") != nullptr;
		try {
			if (loaded)
				move_apply_fields(t.move, d, info);
		} catch (...) {
			obs_data_release(d);
			throw;
		}
		obs_source_t *cand = loaded ? create_move(name, d, c->w, c->h) : nullptr;
		obs_data_release(d);
		if (cand) {
			c->st = cand;
			c->st_kind = "move_transition";
		} else {
			// D515 review: why, as transitions.types says it ("broken": loaded, but it made no transition)
			hlog::warn("transition %s: move_transition unavailable (%s); running a fade instead", c->id.c_str(),
				   loaded ? "the Move plugin is loaded but made no transition" : "Move plugin not loaded");
			c->st = nullptr;
			c->st_kind.clear();
			fallback = true;
			info.set("fallback", true);
			info.set("why", loaded ? "broken" : "missing");
		}
		c->st_ref.clear();
		c->st_point = 0;
		c->st_audio = true;
		c->tr_ms = (uint32_t)t.ms;
	} else if (type == "stinger") {
		if (!file || !file->is_object())
			throw Error(rpc::INVALID_PARAMS, "a stinger needs file {base, rel}");
		std::string path = model::resolve_path_ref(*file, last_opts_.bases, "stinger");
		std::string ext = path.size() > 4 ? path.substr(path.find_last_of('.') == std::string::npos ? path.size() : path.find_last_of('.')) : "";
		std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char ch) { return (char)std::tolower(ch); });
		if (ext != ".webm" && ext != ".mp4" && ext != ".mov" && ext != ".mkv")
			throw Error(rpc::INVALID_PARAMS, "stinger file must be .webm, .mp4, .mov or .mkv");
		std::string ref = file->find("base")->as_string() + ":" + file->find("rel")->as_string();
		obs_data_t *d = obs_data_create();
		obs_data_set_string(d, "path", path.c_str());
		obs_data_set_int(d, "tp_type", 0); // transition point in milliseconds
		obs_data_set_int(d, "transition_point", point_ms);
		obs_data_set_int(d, "audio_monitoring", 0); // stinger audio goes to the stream mix only
		obs_data_set_int(d, "audio_fade_style", 0); // scene audio fades out, then in
		if (!c->st || c->st_kind != "obs_stinger_transition") {
			std::string name = "ujw:stinger:" + c->id;
			obs_source_t *cand = create_transition("obs_stinger_transition", name, d, c->w, c->h);
			if (!cand) {
				obs_data_release(d);
				throw Error(rpc::UNAVAILABLE, "obs_stinger_transition unavailable (obs-transitions module)");
			}
			c->st = cand;
		} else if (ref != c->st_ref || (uint32_t)point_ms != c->st_point) {
			obs_source_update(c->st, d);
		}
		obs_data_release(d);
		obs_source_set_muted(c->st, !audio); // muted: the video plays, its sound stays out of the mix
		c->st_kind = "obs_stinger_transition";
		c->st_ref = ref;
		c->st_point = (uint32_t)point_ms;
		c->st_audio = audio;
		c->tr_ms = 0;
	} else if (uses_st(type)) {
		// D391: setting keys from OBS 32.1.2 plugins/obs-transitions (transition-slide.c, transition-swipe.c,
		// transition-luma-wipe.c, transition-fade-to-color.c).
		const char *kind = obs_transition_id(type);
		info = json::Value::object();
		obs_data_t *d = obs_data_create();
		try {
			if (type == "slide" || type == "swipe") {
				if (t.direction != "left" && t.direction != "right" && t.direction != "up" && t.direction != "down")
					throw Error(rpc::INVALID_PARAMS, "direction must be left, right, up or down");
				obs_data_set_string(d, "direction", t.direction.c_str());
				info.set("direction", t.direction);
				if (type == "swipe") {
					obs_data_set_bool(d, "swipe_in", t.swipe_in);
					info.set("swipeIn", t.swipe_in);
				}
			} else if (type == "wipe") {
				if (!(t.softness >= 0 && t.softness <= 1))
					throw Error(rpc::INVALID_PARAMS, "softness must be 0..1");
				static const std::regex id_re("^[a-z0-9]+(-[a-z0-9]+)*$");
				if (t.pattern.empty() || t.pattern.size() > 48 || !std::regex_match(t.pattern, id_re))
					throw Error(rpc::INVALID_PARAMS, "pattern must be a luma wipe id (data/transitions/luma-wipes.json)");
				// With obs-transitions loaded the image must be there; without it the create below refuses anyway.
				if (obs_get_module("obs-transitions") && !luma_wipe_present(t.pattern))
					throw Error(rpc::INVALID_PARAMS, "unknown luma wipe pattern " + t.pattern);
				obs_data_set_string(d, "luma_image", (t.pattern + ".png").c_str());
				obs_data_set_double(d, "luma_softness", t.softness);
				obs_data_set_bool(d, "luma_invert", t.invert);
				info.set("pattern", t.pattern);
				info.set("softness", t.softness);
				info.set("invert", t.invert);
			} else { // fadeColor
				// 1..99: at 0 or 100 OBS's fade-to-colour audio curve divides 0 by 0 (smoothstep over an empty
				// range in transition-fade-to-color.c mix_a/mix_b) and the mix gets NaN samples.
				if (t.point_pct < 1 || t.point_pct > 99)
					throw Error(rpc::INVALID_PARAMS, "pointPct must be 1..99");
				static const std::regex col_re("^#[0-9A-Fa-f]{6}$");
				if (!std::regex_match(t.color, col_re))
					throw Error(rpc::INVALID_PARAMS, "color must be #RRGGBB");
				obs_data_set_int(d, "color", parse_color(t.color)); // libobs ABGR; the plugin forces alpha FF
				obs_data_set_int(d, "switch_point", t.point_pct);
				std::string up = t.color;
				std::transform(up.begin(), up.end(), up.begin(), [](unsigned char ch) { return (char)std::toupper(ch); });
				info.set("color", up);
				info.set("pointPct", t.point_pct);
			}
		} catch (...) {
			obs_data_release(d);
			throw;
		}
		// Always a fresh object, never obs_source_update on the one in use: the plugin's update runs on the video
		// thread while the audio mixer reads the same fields (fade_to_color switch_point in mix_a/mix_b). The new one
		// is swapped onto the channel below and the old one released once it is off it.
		std::string name = std::string("ujw:transition-") + type + ":" + c->id;
		obs_source_t *cand = create_transition(kind, name, d, c->w, c->h);
		obs_data_release(d);
		if (!cand)
			throw Error(rpc::UNAVAILABLE, std::string(kind) + " unavailable (obs-transitions module)");
		c->st = cand;
		c->st_kind = kind;
		c->st_ref.clear();
		c->st_point = 0;
		c->st_audio = true;
		c->tr_ms = (uint32_t)t.ms;
	} else {
		c->tr_ms = type == "fade" ? (uint32_t)t.ms : 0;
	}
	c->tr_type = type;
	c->tr_ease = easing;
	c->tr_fallback = fallback;
	c->st_info = info;
	if (c->tr && c->routed) { // put the right transition on the channel now, showing the same scene
		Scene *cur = c->active.empty() ? nullptr : scene(c->active, c->id);
		set_channel(*c, cur, false);
	}
	// A replaced second transition (another D391 type, a stinger after a slide, ...) is off the channel now: the call
	// above swapped the new one in, or it was never on it.
	if (old_st && old_st != c->st)
		obs_source_release(old_st);
	if (!uses_st(type) && c->st) { // not needed any more (the call above took it off the channel)
		obs_source_release(c->st);
		c->st = nullptr;
		c->st_kind.clear();
		c->st_ref.clear();
		c->st_point = 0;
		c->st_audio = true;
	}
	hlog::info("transition %s: %s %u ms %s", c->id.c_str(), c->tr_type.c_str(), type == "stinger" ? c->st_point : c->tr_ms, c->tr_ease.c_str());
	return transitions();
}

json::Value Studio::transition_types()
{
	struct T {
		const char *type;
		std::vector<const char *> fields;
	};
	static const std::vector<T> all = {
		{"cut", {}},
		{"fade", {"durationMs", "easing"}},
		{"stinger", {"file", "pointMs", "audio"}},
		{"slide", {"durationMs", "direction"}},
		{"swipe", {"durationMs", "direction", "swipeIn"}},
		{"wipe", {"durationMs", "pattern", "softness", "invert"}},
		{"fadeColor", {"durationMs", "color", "pointPct"}},
		{"move", {"durationMs"}}, // D512: Move plugin; available only when it loaded
		// 2026-11-28 shader styles (shader_transition.h): eased like a fade
		{"blurZoom", {"durationMs", "easing"}},
		{"lightLeak", {"durationMs", "easing"}},
		{"motionSwipe", {"durationMs", "easing", "direction"}},
		{"glitch", {"durationMs", "easing"}},
		{"heartbeat", {"durationMs", "easing"}},
		{"pop", {"durationMs", "easing"}},
	};
	json::Value types = json::Value::array();
	for (auto &x : all) {
		json::Value o = json::Value::object();
		o.set("type", x.type);
		json::Value f = json::Value::array();
		for (auto *k : x.fields)
			f.push(k);
		// cut needs nothing: without fade_transition the canvas routes the scene directly
		const bool listed = std::string(x.type) == "cut" || obs_source_get_display_name(obs_transition_id(x.type)) != nullptr;
		bool avail = listed;
		if (std::string(x.type) == "move") {
			// MV1: the plugin's own settings Ujwalam wraps (move_schema), and why it cannot run when it cannot:
			// "disabled" (the per-plugin disable list or the no-plugin safe mode), "failed" (libobs could not load it),
			// "missing" (not installed in a plugin folder this run looks in), "broken" (D515 review: loaded, but it
			// made no transition; a switch to Move would run a fade)
			avail = listed && move_made();
			if (listed && !avail) {
				o.set("why", "broken");
			} else if (avail) {
				for (auto &s : move_schema().as_array())
					f.push(s.find("field")->as_string());
				o.set("settings", move_schema());
			} else {
				auto has = [](const std::vector<std::string> &v) {
					return std::any_of(v.begin(), v.end(), [](const std::string &m) { return m == "move-transition"; });
				};
				o.set("why", has(obsrt::disabled_modules()) ? "disabled" : has(obsrt::failed_modules()) ? "failed" : "missing");
			}
		}
		o.set("fields", std::move(f));
		o.set("available", avail);
		types.push(std::move(o));
	}
	json::Value r = json::Value::object();
	r.set("types", std::move(types));
	// The luma images obs-transitions lists in luma_wipes/wipes.json whose file is there, as ids (file name without .png).
	std::vector<std::string> ids;
	if (obs_module_t *m = obs_get_module("obs-transitions")) {
		char *list = obs_find_module_file(m, "luma_wipes/wipes.json");
		obs_data_t *d = list ? obs_data_create_from_json_file(list) : nullptr;
		bfree(list);
		if (d) {
			for (obs_data_item_t *it = obs_data_first(d); it; obs_data_item_next(&it)) {
				const char *file = obs_data_item_get_string(it);
				std::string f = file ? file : "";
				if (f.size() > 4 && f.compare(f.size() - 4, 4, ".png") == 0 && luma_wipe_present(f.substr(0, f.size() - 4)))
					ids.push_back(f.substr(0, f.size() - 4));
			}
			obs_data_release(d);
		}
	}
	std::sort(ids.begin(), ids.end());
	json::Value wipes = json::Value::array();
	for (auto &i : ids)
		wipes.push(i);
	r.set("wipes", std::move(wipes));
	return r;
}

json::Value Studio::transition_force_complete(const std::string &cv)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	Canvas *c = canvas(norm_canvas(cv));
	if (!c)
		throw Error(rpc::INVALID_PARAMS, "unknown canvas");
	if (easer_)
		easer_->end(c->id);
	bool completed = false;
	// The transition on the channel: while it runs, source B is the scene it goes to; set() makes that the shown scene
	// at once and ends the transition (the OBS frontend does the same for a stuck transition).
	if (c->routed && (c->routed == c->tr || c->routed == c->st)) { // a plain scene on the channel has nothing to end
		obs_source_t *dst = obs_transition_get_source(c->routed, OBS_TRANSITION_SOURCE_B);
		if (dst) {
			obs_transition_set(c->routed, dst);
			obs_source_release(dst);
			completed = true;
		}
	}
	hlog::info("transition %s: force complete (%s)", c->id.c_str(), completed ? "was running" : "nothing running");
	json::Value r = json::Value::object();
	r.set("canvas", c->id);
	r.set("completed", completed);
	return r;
}

json::Value Studio::transitions() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value r = json::Value::object();
	for (auto &c : canvases_) {
		json::Value o = json::Value::object();
		o.set("type", c.tr_type);
		o.set("durationMs", (int64_t)c.tr_ms);
		if ((c.tr_type == "fade" || shadertr::is_style(c.tr_type)) && c.tr_ease != "linear")
			o.set("easing", c.tr_ease);
		if (c.tr_type == "stinger") {
			o.set("file", c.st_ref);
			o.set("pointMs", (int64_t)c.st_point);
			o.set("audio", c.st_audio);
		}
		if (c.st_info.is_object()) // D391 types: their own fields
			for (auto &m : c.st_info.members())
				o.set(m.first, m.second);
		o.set("available", c.tr != nullptr); // false before the first scene, or without obs-transitions
		r.set(c.id, std::move(o));
	}
	return r;
}

void Studio::destroy_layer(Layer &l)
{
	if (l.item) {
		obs_sceneitem_remove(l.item);
		l.item = nullptr;
	}
	if (l.fx) { // the wrapper (and its filters) first: it holds a reference on the shared source
		obs_source_release(l.fx); // D515: this item's own reference; a wrapper other items show stays for them
		l.fx = nullptr;
		l.fx_key.clear();
	}
	l.src.reset(); // the source goes with its last item
}

void Studio::destroy_scene(Scene &s)
{
	for (auto &l : s.layers)
		destroy_layer(l);
	s.layers.clear();
	if (s.scene) {
		// Canvases with SCENE_REF (the main canvas) hold their own reference on scenes: remove, then release
		// (P1a shutdown finding).
		obs_source_remove(obs_scene_get_source(s.scene));
		obs_scene_release(s.scene);
		s.scene = nullptr;
	}
}

void Studio::make_relay(const LoadOptions &o)
{
	if (o.relay_scope.empty())
		return;
	if (o.relay_scope != "effects" && o.relay_scope != "display")
		throw Error(rpc::INVALID_PARAMS, "relayScope must be effects or display");
	if (!flags_.allow_browser)
		throw Error(rpc::FORBIDDEN, "browser layers are disabled (start the host with --allow-browser)");
	if (!o.overlay_port || !o.overlay_feed_port) {
		hlog::warn("overlay relay not created: the overlay server is not running");
		return;
	}
	// A's relay page (services/overlay-server/relay): ?feed=<feed port>[&scope=display]. It holds no token.
	std::string url = "http://127.0.0.1:" + std::to_string(o.overlay_port) +
			  "/_ujwalam/relay.html?feed=" + std::to_string(o.overlay_feed_port) +
			  (o.relay_scope == "display" ? "&scope=display" : "");
	obs_data_t *d = obs_data_create();
	obs_data_set_string(d, "url", url.c_str());
	obs_data_set_bool(d, "is_local_file", false);
	obs_data_set_int(d, "width", 16);
	obs_data_set_int(d, "height", 16);
	obs_data_set_bool(d, "fps_custom", true);
	obs_data_set_int(d, "fps", 10);
	obs_data_set_int(d, "webpage_control_level", 0);
	obs_data_set_bool(d, "reroute_audio", false);
	obs_data_set_bool(d, "shutdown", false);
	obs_data_set_bool(d, "restart_when_active", false);
	relay_ = obs_source_create_private("browser_source", "ujw:overlay-relay", d);
	obs_data_release(d);
	if (!relay_)
		throw Error(rpc::INTERNAL, "overlay relay: browser source create failed");
	obs_source_inc_showing(relay_);
	obs_source_inc_active(relay_);
	relay_scope_ = o.relay_scope;
	hlog::info("overlay relay created (scope %s)", relay_scope_.c_str());
}

void Studio::drop_relay()
{
	if (!relay_)
		return;
	obs_source_dec_active(relay_);
	obs_source_dec_showing(relay_);
	obs_source_remove(relay_);
	obs_source_release(relay_);
	relay_ = nullptr;
	relay_scope_.clear();
}

void Studio::teardown()
{
	campop_unhook(); // D487: before m_, so no tick of ours runs while the scenes go
	std::lock_guard<std::recursive_mutex> l(m_);
	campop_neon_clear(); // D491: the glow filters come off before their sources go
	drop_relay();
	easer_.reset(); // the tick callback goes before the transitions it drives
	for (auto &c : canvases_) {
		set_channel(c, nullptr);
		if (c.tr || c.st) { // off the output before the release, then the transitions drop their scene references
			route_channel(c.id, c.vc, nullptr);
			c.routed = nullptr;
			if (c.tr)
				obs_source_release(c.tr);
			if (c.st)
				obs_source_release(c.st);
			c.tr = c.st = nullptr;
			c.st_kind.clear();
		}
	}
	scene_music::detach(); // MU2: no fade touches the strip while it goes
	for (auto &g : globals_)
		obs_set_output_source(g.channel, nullptr);
	globals_.clear();
	for (auto &s : scenes_)
		destroy_scene(s);
	scenes_.clear();
	for (auto &c : canvases_) {
		if (c.vc) {
			obs_canvas_remove(c.vc);
			obs_canvas_release(c.vc);
			c.vc = nullptr;
		}
	}
	canvases_.clear();
	format_.clear();
	model_doc_ = json::Value();
	dirty_ = false;
}

std::shared_ptr<Studio::Src> Studio::wrap(obs_source_t *src, const std::string &owner)
{
	auto s = std::make_shared<Src>();
	s->src = src;
	s->owner = owner;
	s->created_ns = os_gettime_ns();
	if (obs_source_get_output_flags(src) & OBS_SOURCE_AUDIO)
		s->meter = std::make_shared<Meter>(src);
	return s;
}

obs_source_t *Studio::create_source(const Scene &s, const std::string &layer_id, const std::string &type,
				    const json::Value &st)
{
	const Canvas *c = canvas(s.canvas);
	uint32_t cw = c ? c->w : 1920, ch = c ? c->h : 1080, cfps = c ? c->fps : 60;
	std::string name = "ujw:" + s.canvas + ":" + s.id + ":" + layer_id;
	obs_data_t *d = obs_data_create();
	const char *id = nullptr;
	const char *what = "layer settings";
	try {
		if (type == "color") {
			only_keys(st, {"color", "width", "height"}, what);
			id = "color_source_v3";
			obs_data_set_int(d, "color", parse_color(get_str(st, "color", "#202020", 16, what)));
			obs_data_set_int(d, "width", get_int(st, "width", cw, 1, 16384, what));
			obs_data_set_int(d, "height", get_int(st, "height", ch, 1, 16384, what));
		} else if (type == "test_pattern") {
			// Built from allowlisted values only; a raw lavfi graph is never accepted (movie/amovie filters read files).
			only_keys(st, {"pattern", "toneHz", "width", "height", "fps"}, what);
			std::string pat = get_str(st, "pattern", "testsrc2", 32, what);
			static const std::set<std::string> pats = {"testsrc2", "testsrc", "smptebars", "smptehdbars",
								   "rgbtestsrc", "yuvtestsrc", "pal75bars"};
			if (!pats.count(pat))
				throw Error(rpc::INVALID_PARAMS, "test_pattern: pattern must be one of testsrc2, testsrc, smptebars, smptehdbars, rgbtestsrc, yuvtestsrc, pal75bars");
			int64_t w = get_int(st, "width", cw, 16, 8192, what), h = get_int(st, "height", ch, 16, 8192, what);
			int64_t fps = get_int(st, "fps", cfps, 1, 240, what);
			int64_t tone = get_int(st, "toneHz", 0, 0, 20000, what);
			std::string graph = pat + "=size=" + std::to_string(w) + "x" + std::to_string(h) +
					    ":rate=" + std::to_string(fps) + ",realtime[out0]";
			if (tone > 0)
				graph += ";sine=frequency=" + std::to_string(tone) + ":sample_rate=48000,arealtime[out1]";
			id = "ffmpeg_source";
			obs_data_set_bool(d, "is_local_file", false);
			obs_data_set_string(d, "input", graph.c_str());
			obs_data_set_string(d, "input_format", "lavfi");
			obs_data_set_bool(d, "hw_decode", false);
			obs_data_set_bool(d, "close_when_inactive", false);
			obs_data_set_bool(d, "restart_on_activate", false);
			obs_data_set_int(d, "buffering_mb", 2);
		} else if (type == "media") {
			only_keys(st, {"file", "loop", "hwDecode"}, what);
			id = "ffmpeg_source";
			obs_data_set_bool(d, "is_local_file", true);
			obs_data_set_string(d, "local_file", existing_file(st, "file", what).c_str());
			obs_data_set_bool(d, "looping", get_bool(st, "loop", true, what));
			obs_data_set_bool(d, "hw_decode", get_bool(st, "hwDecode", false, what));
			obs_data_set_bool(d, "close_when_inactive", false);
			obs_data_set_bool(d, "restart_on_activate", false);
		} else if (type == "image") {
			only_keys(st, {"file"}, what);
			id = "image_source";
			obs_data_set_string(d, "file", existing_file(st, "file", what).c_str());
		} else if (type == "dshow_video" || type == "wasapi_input") {
			if (!flags_.allow_devices)
				throw Error(rpc::FORBIDDEN, "devices are disabled (start the host with --allow-devices after the user says devices ready)");
			if (type == "dshow_video") {
				only_keys(st, {"deviceId", "audioDeviceId", "resolution", "fps"}, what);
				id = platids::kCamera;
				obs_data_set_string(d, platids::kCameraDeviceKey, get_str(st, "deviceId", "", 1024, what).c_str());
				std::string res = get_str(st, "resolution", "", 16, what);
				if (res.empty()) {
					obs_data_set_int(d, "res_type", 0); // device default format
				} else {
					obs_data_set_int(d, "res_type", 1);
					obs_data_set_string(d, "resolution", res.c_str());
					double f = get_num(st, "fps", 30, 1, 240, what);
					obs_data_set_int(d, "frame_interval", (long long)(10000000.0 / f + 0.5));
					obs_data_set_int(d, "video_format", 0);
				}
				obs_data_set_bool(d, "active", true);
				obs_data_set_bool(d, "deactivate_when_not_showing", false);
				std::string ad = get_str(st, "audioDeviceId", "", 1024, what);
				if (!ad.empty()) {
					obs_data_set_bool(d, "use_custom_audio_device", true);
					obs_data_set_string(d, "audio_device_id", ad.c_str());
					obs_data_set_int(d, "audio_output_mode", 0);
				}
			} else {
				only_keys(st, {"deviceId"}, what);
				id = platids::kMic;
				obs_data_set_string(d, "device_id", get_str(st, "deviceId", "", 1024, what).c_str());
				obs_data_set_bool(d, "use_device_timing", false);
			}
		} else if (type == "browser") {
			if (!flags_.allow_browser)
				throw Error(rpc::FORBIDDEN, "browser layers are disabled (start the host with --allow-browser)");
			only_keys(st, {"url", "width", "height", "fps"}, what);
			std::string url = get_str(st, "url", "", 2048, what);
			static const std::regex local_url("^http://(127\\.0\\.0\\.1|localhost)(:[0-9]{1,5})?/[^\\s]*$");
			if (!std::regex_match(url, local_url))
				throw Error(rpc::INVALID_PARAMS, "browser: url must be http://127.0.0.1 or http://localhost");
			id = "browser_source";
			obs_data_set_string(d, "url", url.c_str());
			obs_data_set_bool(d, "is_local_file", false);
			obs_data_set_int(d, "width", get_int(st, "width", cw, 1, 8192, what));
			obs_data_set_int(d, "height", get_int(st, "height", ch, 1, 8192, what));
			obs_data_set_bool(d, "fps_custom", true);
			// Idle load (2026-11-18): model::kBrowserFps unless "fps" asks for more (shutdown false: see model.cpp).
			obs_data_set_int(d, "fps", get_int(st, "fps", std::min<int64_t>(cfps, model::kBrowserFps), 1, 240, what));
			obs_data_set_bool(d, "reroute_audio", false);
			obs_data_set_bool(d, "shutdown", false);
			obs_data_set_bool(d, "restart_when_active", false);
			obs_data_set_int(d, "webpage_control_level", 0); // no studio access from the page
		} else {
			throw Error(rpc::INVALID_PARAMS, "unknown layer type " + json::Value(type.substr(0, 32)).dump());
		}
	} catch (...) {
		obs_data_release(d);
		throw;
	}
	obs_source_t *src = obs_source_create(id, name.c_str(), d, nullptr);
	obs_data_release(d);
	if (!src)
		throw Error(rpc::INTERNAL, "source create failed for type " + type);
	return src;
}

void Studio::add_item(Scene &s, Layer &l)
{
	l.item = obs_scene_add(s.scene, l.fx ? l.fx : l.src->src);
	if (!l.item)
		throw Error(rpc::INTERNAL, "scene add failed");
}

void Studio::apply_transform(const Scene &s, Layer &l)
{
	const Canvas *c = canvas(s.canvas);
	const json::Value &t = l.transform;
	const char *what = "transform";
	if (!t.is_null())
		only_keys(t, {"fit", "x", "y", "w", "h", "scale"}, what);
	json::Value empty = json::Value::object();
	const json::Value &tt = t.is_null() ? empty : t;
	std::string fit = get_str(tt, "fit", "inner", 16, what);
	double x = get_num(tt, "x", 0, -16384, 16384, what), y = get_num(tt, "y", 0, -16384, 16384, what);
	double w = get_num(tt, "w", c ? c->w : 1920, 1, 16384, what), h = get_num(tt, "h", c ? c->h : 1080, 1, 16384, what);
	double scale = get_num(tt, "scale", 1, 0.01, 100, what);
	obs_sceneitem_set_alignment(l.item, OBS_ALIGN_LEFT | OBS_ALIGN_TOP);
	struct vec2 pos;
	vec2_set(&pos, (float)x, (float)y);
	if (fit == "inner" || fit == "outer" || fit == "stretch") {
		obs_sceneitem_set_bounds_type(l.item, fit == "inner"   ? OBS_BOUNDS_SCALE_INNER
						      : fit == "outer" ? OBS_BOUNDS_SCALE_OUTER
								       : OBS_BOUNDS_STRETCH);
		struct vec2 b;
		vec2_set(&b, (float)w, (float)h);
		obs_sceneitem_set_bounds(l.item, &b);
		obs_sceneitem_set_bounds_alignment(l.item, 0); // centre in the bounds
		obs_sceneitem_set_bounds_crop(l.item, fit == "outer");
	} else if (fit == "none") {
		obs_sceneitem_set_bounds_type(l.item, OBS_BOUNDS_NONE);
		struct vec2 sc;
		vec2_set(&sc, (float)scale, (float)scale);
		obs_sceneitem_set_scale(l.item, &sc);
	} else {
		throw Error(rpc::INVALID_PARAMS, "transform: fit must be inner, outer, stretch or none");
	}
	obs_sceneitem_set_pos(l.item, &pos);
}

// Project v1 placement: the final displayed rectangle. Stretch bounds to it, centre alignment so rotation turns
// about the centre (UNVERIFIED against Meld), crop in source pixels (UNVERIFIED against Meld).
void Studio::apply_placement(Layer &l)
{
	const json::Value &p = l.placement;
	double x = get_num(p, "x", 0, -16384, 16384, "placement"), y = get_num(p, "y", 0, -16384, 16384, "placement");
	double w = get_num(p, "width", 0, 0, 16384, "placement"), h = get_num(p, "height", 0, 0, 16384, "placement");
	obs_sceneitem_set_alignment(l.item, 0); // OBS_ALIGN_CENTER
	obs_sceneitem_set_bounds_type(l.item, OBS_BOUNDS_STRETCH);
	// Shadow / glow (D257) draw past the box: the wrapper's output is larger by `out` canvas px on every side, so the
	// bounds grow by the same and the picture keeps its place and size (the centre does not move).
	const double out = l.fx ? fx::outset(l.effects) : 0;
	if (l.fx)
		fx::set_box(l.fx, std::max(w, 1.0), std::max(h, 1.0), l.effects);
	struct vec2 b;
	// D487/D491: a pop in progress keeps its look (size, shake offset, tilt) through a placement edit
	const campop::Sample k = campop_audio_layer(l) ? campop::Sample{} : campop_look(l.id);
	vec2_set(&b, (float)((std::max(w, 1.0) + 2 * out) * k.sx), (float)((std::max(h, 1.0) + 2 * out) * k.sy));
	obs_sceneitem_set_bounds(l.item, &b);
	obs_sceneitem_set_bounds_alignment(l.item, 0);
	struct vec2 pos;
	vec2_set(&pos, (float)(x + w / 2 + k.dx * std::max(w, 1.0)), (float)(y + h / 2 + k.dy * std::max(h, 1.0)));
	obs_sceneitem_set_pos(l.item, &pos);
	obs_sceneitem_set_rot(l.item, (float)(get_num(p, "rotation", 0, -360, 360, "placement") + k.rot));
	struct obs_sceneitem_crop cr = {};
	if (const json::Value *c = p.find("crop")) {
		cr.left = (int)std::lround(get_num(*c, "left", 0, 0, 16384, "crop"));
		cr.top = (int)std::lround(get_num(*c, "top", 0, 0, 16384, "crop"));
		cr.right = (int)std::lround(get_num(*c, "right", 0, 0, 16384, "crop"));
		cr.bottom = (int)std::lround(get_num(*c, "bottom", 0, 0, 16384, "crop"));
	}
	if (l.fx) {
		// Effects work on the cropped picture (rounded corners on the visible edge, blur clamped at the crop), so
		// the wrapper crops and the item does not.
		fx::set_crop(l.fx, {cr.left, cr.top, cr.right, cr.bottom});
		struct obs_sceneitem_crop none = {};
		obs_sceneitem_set_crop(l.item, &none);
	} else if (p.find("crop")) {
		obs_sceneitem_set_crop(l.item, &cr);
	}
	// Compositing (D291): a blend effect sets the item's blending mode (normal otherwise). The item is placed before it
	// is shown (load, layer add, setEffects staging), so the mode never changes on a visible picture.
	obs_sceneitem_set_blending_mode(l.item, fx::blending(l.effects));
	if (w <= 0 || h <= 0)
		l.visible = false; // a zero-size rectangle shows nothing
}

// D515: see studio.h Layer::fx_key. The wrapper's own state is its effect chain, its crop (wrap_update) and, for a
// shadow or glow, the box the filter converts canvas px with (set_box). Everything else (place, size, rotation,
// visibility, blending) is the scene item's, so two items with the same key can show one wrapper.
std::string Studio::fx_share_key(const std::string &cv, const Layer &l, const std::vector<model::Effect> &fxs) const
{
	if (fxs.empty() || !l.src || !l.src->src)
		return "";
	char buf[64];
	std::snprintf(buf, sizeof buf, "%p", (const void *)l.src->src);
	std::string k = cv + "|" + buf;
	const json::Value &p = l.placement;
	if (const json::Value *c = p.is_object() ? p.find("crop") : nullptr; c && c->is_object()) {
		for (const char *side : {"left", "top", "right", "bottom"}) {
			const json::Value *v = c->find(side);
			k += "|" + std::to_string(v && v->is_number() ? std::lround(v->as_double()) : 0L);
		}
	} else {
		k += "|0|0|0|0";
	}
	const bool boxed = std::any_of(fxs.begin(), fxs.end(), [](const model::Effect &e) { return e.type == "shadow" || e.type == "glow"; });
	if (boxed && p.is_object()) {
		const json::Value *w = p.find("width"), *h = p.find("height");
		std::snprintf(buf, sizeof buf, "|box %.3fx%.3f", w && w->is_number() ? std::max(w->as_double(), 1.0) : 1.0,
			      h && h->is_number() ? std::max(h->as_double(), 1.0) : 1.0);
		k += buf;
	}
	k += "|" + model::effects_json(fxs).dump();
	for (auto &e : fxs) // resolved files (lut, image mask, face AI images): the pathRef is in the JSON, its file here
		if (!e.path.empty())
			k += "|" + e.path;
	return k;
}

size_t Studio::fx_users_locked(const obs_source_t *w) const
{
	size_t n = 0;
	if (w)
		for (auto &sc : scenes_)
			for (auto &x : sc.layers)
				if (x.fx == w)
					n++;
	return n;
}

obs_source_t *Studio::fx_wrapper_locked(const std::string &cv, const Layer &l, const std::vector<model::Effect> &fxs,
					const std::string &name, bool share, std::string &key)
{
	key = share ? fx_share_key(cv, l, fxs) : "";
	if (!key.empty())
		for (auto &sc : scenes_) {
			if (sc.canvas != cv)
				continue;
			for (auto &x : sc.layers)
				if (x.fx && x.fx_key == key)
					if (obs_source_t *r = obs_source_get_ref(x.fx)) // this item's own reference on the shared wrapper
						return r;
		}
	return fx::create_chain(l.src->src, name, fxs, {});
}

void Studio::apply_order(Scene &s)
{
	std::vector<obs_sceneitem_t *> order;
	for (auto &l : s.layers)
		order.push_back(l.item);
	if (order.size() > 1)
		obs_scene_reorder_items(s.scene, order.data(), order.size());
}

Studio::Layer Studio::make_layer(Scene &s, const json::Value &def)
{
	only_keys(def, {"id", "type", "name", "visible", "locked", "settings", "transform"}, "layer");
	Layer l;
	l.id = check_id(def.find("id"), "layer");
	for (auto &x : s.layers)
		if (x.id == l.id)
			throw Error(rpc::INVALID_PARAMS, "duplicate layer id " + l.id);
	const json::Value *ty = def.find("type");
	if (!ty || !ty->is_string())
		throw Error(rpc::INVALID_PARAMS, "layer " + l.id + ": missing type");
	l.type = ty->as_string();
	l.name = get_str(def, "name", l.id, 128, "layer");
	l.visible = get_bool(def, "visible", true, "layer");
	l.locked = get_bool(def, "locked", false, "layer");
	const json::Value *st = def.find("settings");
	json::Value empty = json::Value::object();
	l.settings = st ? *st : empty;
	const json::Value *tr = def.find("transform");
	if (tr)
		l.transform = *tr;
	l.src = wrap(create_source(s, l.id, l.type, l.settings), l.id);
	try {
		add_item(s, l);
		apply_transform(s, l);
	} catch (...) {
		destroy_layer(l);
		throw;
	}
	obs_sceneitem_set_visible(l.item, item_shown(l)); // D487: a camera pop may hide it
	return l;
}

Studio::Scene &Studio::new_scene(const std::string &id, const std::string &name, const std::string &cv)
{
	Canvas *c = canvas(cv);
	if (!c)
		throw Error(rpc::INVALID_PARAMS, "scene " + id + ": canvas must be H or V (and exist in the project)");
	if (scene(id, c->id))
		throw Error(rpc::INVALID_PARAMS, "duplicate scene id " + id + " on canvas " + c->id);
	Scene s;
	s.id = id;
	s.name = name;
	s.canvas = c->id;
	std::string oname = "ujw:" + c->id + ":" + id;
	s.scene = c->id == "H" ? obs_scene_create(oname.c_str()) : obs_canvas_scene_create(c->vc, oname.c_str());
	if (!s.scene)
		throw Error(rpc::INTERNAL, "scene create failed");
	scenes_.push_back(std::move(s));
	return scenes_.back();
}

Studio::Scene &Studio::make_scene(const json::Value &def)
{
	only_keys(def, {"id", "canvas", "name", "layers"}, "scene");
	std::string id = check_id(def.find("id"), "scene");
	const json::Value *cv = def.find("canvas");
	std::string cn = cv && cv->is_string() ? norm_canvas(cv->as_string()) : "";
	Scene &ref = new_scene(id, get_str(def, "name", id, 128, "scene"), cn);
	const json::Value *layers = def.find("layers");
	if (layers) {
		if (!layers->is_array() || layers->size() > 64)
			throw Error(rpc::INVALID_PARAMS, "scene " + ref.id + ": layers must be an array (max 64)");
		for (auto &ld : layers->as_array())
			ref.layers.push_back(make_layer(ref, ld));
		apply_order(ref);
	}
	return ref;
}

void Studio::make_canvases(const std::vector<model::Canvas> &defs, const std::map<std::string, bool> &mix)
{
	for (auto &d : defs) {
		Canvas c;
		c.id = d.id;
		c.w = d.w;
		c.h = d.h;
		c.fps = d.fps;
		if (d.id == "H") {
			std::string err;
			if (!obsrt::reset_main_video(d.w, d.h, d.fps, err))
				throw Error(rpc::CONFLICT, "canvas H reset failed: " + err);
		} else {
			struct obs_video_info ovi = {};
			obs_get_video_info(&ovi); // same graphics module/adapter/format as the main mix
			ovi.base_width = ovi.output_width = d.w;
			ovi.base_height = ovi.output_height = d.h;
			ovi.fps_num = d.fps;
			ovi.fps_den = 1;
			auto m = mix.find(d.id);
			uint32_t flags = ACTIVATE | EPHEMERAL | (m != mix.end() && m->second ? MIX_AUDIO : 0);
			c.vc = obs_canvas_create("V", &ovi, flags);
			if (!c.vc || !obs_canvas_has_video(c.vc))
				throw Error(rpc::INTERNAL, "V canvas create failed");
		}
		canvases_.push_back(c);
	}
}

json::Value Studio::load(const json::Value &project, bool outputs_active, const LoadOptions &o)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (outputs_active)
		throw Error(rpc::CONFLICT, "outputs are active: stop them before loading a project");
	if (!project.is_object())
		throw Error(rpc::INVALID_PARAMS, "project must be an object");
	return model::is_model(project) ? load_model(project, o) : load_test_format(project, o);
}

json::Value Studio::load_test_format(const json::Value &project, const LoadOptions &o)
{
	only_keys(project, {"format", "version", "name", "canvases", "scenes", "active", "note"}, "project");
	const json::Value *fmt = project.find("format");
	if (!fmt || !fmt->is_string() || fmt->as_string() != TEST_FORMAT)
		throw Error(rpc::INVALID_PARAMS, std::string("project: format must be \"") + TEST_FORMAT + "\" (or omit it for a project v1 document)");
	const json::Value *ver = project.find("version");
	if (ver && (!ver->is_int() || ver->as_int() != 1))
		throw Error(rpc::INVALID_PARAMS, "project: version must be 1");
	const json::Value *cvs = project.find("canvases");
	if (!cvs || !cvs->is_array() || cvs->size() < 1 || cvs->size() > 2)
		throw Error(rpc::INVALID_PARAMS, "project: canvases must list H and optionally V");
	std::vector<model::Canvas> defs;
	std::map<std::string, bool> mix;
	for (auto &c : cvs->as_array()) {
		only_keys(c, {"id", "w", "h", "fps", "mixAudio"}, "canvas");
		const json::Value *id = c.find("id");
		std::string n = id && id->is_string() ? norm_canvas(id->as_string()) : "";
		if (n.empty())
			throw Error(rpc::INVALID_PARAMS, "canvas id must be H or V");
		for (auto &d : defs)
			if (d.id == n)
				throw Error(rpc::INVALID_PARAMS, "duplicate canvas " + n);
		model::Canvas d;
		d.id = n;
		d.w = (uint32_t)get_int(c, "w", 0, 16, 8192, "canvas");
		d.h = (uint32_t)get_int(c, "h", 0, 16, 8192, "canvas");
		d.fps = (uint32_t)get_int(c, "fps", 60, 1, 240, "canvas");
		if (!d.w || !d.h)
			throw Error(rpc::INVALID_PARAMS, "canvas " + n + ": w and h are required");
		mix[n] = get_bool(c, "mixAudio", n == "H", "canvas");
		defs.push_back(d);
	}
	if (std::none_of(defs.begin(), defs.end(), [](const model::Canvas &d) { return d.id == "H"; }))
		throw Error(rpc::INVALID_PARAMS, "project: canvas H is required");

	// Replace the model: old scenes go first, then canvases are reset, then the new graph is built.
	teardown();
	try {
		make_canvases(defs, mix);
		const json::Value *scs = project.find("scenes");
		if (scs) {
			if (!scs->is_array() || scs->size() > 64)
				throw Error(rpc::INVALID_PARAMS, "project: scenes must be an array (max 64)");
			for (auto &sd : scs->as_array())
				make_scene(sd);
		}
		const json::Value *act = project.find("active");
		if (act) {
			if (!act->is_object())
				throw Error(rpc::INVALID_PARAMS, "project: active must be an object");
			for (auto &m : act->members()) {
				Canvas *c = canvas(m.first);
				Scene *s = c && m.second.is_string() ? scene(m.second.as_string(), c->id) : nullptr;
				if (!s)
					throw Error(rpc::INVALID_PARAMS, "project: active." + m.first.substr(0, 8) + " must name a scene on that canvas");
				set_channel(*c, s);
			}
		}
		for (auto &c : canvases_) { // default: the first scene of each canvas
			if (!c.active.empty())
				continue;
			for (auto &s : scenes_)
				if (s.canvas == c.id) {
					set_channel(c, &s);
					break;
				}
		}
		make_relay(o);
	} catch (...) {
		teardown();
		throw;
	}
	format_ = TEST_FORMAT;
	hlog::info("project loaded (host test format): %zu canvases, %zu scenes", canvases_.size(), scenes_.size());
	campop_neon_sync(); // D491: the neon glow on the new items
	campop_rehook(); // D487: teardown unhooked the camera pop tick; a pop that is up goes on with the new items
	return get();
}

model::Options Studio::model_options(const json::Value &doc, const LoadOptions &o, devices::List &list,
				     bool list_devices) const
{
	model::Options mo;
	mo.bases = o.bases;
	mo.allow_devices = flags_.allow_devices;
	mo.allow_browser = flags_.allow_browser;
	mo.browser_urls = o.browser_urls;
	mo.overlay_port = o.overlay_port;
	mo.test_capture = test_devices();
	mo.allow_screen = flags_.allow_screen; // D390 proposed: screen and window layers
	mo.screen_types = flags_.allow_screen && screencap::available();
	const json::Value *d = doc.find("devices");
	if ((list_devices || mo.test_capture) && d && d->is_array() && d->size() > 0) {
		bool has = false;
		list = this->list_devices(has); // the parameter list_devices is the bool above
		if (has)
			mo.devices = &list;
	}
	return mo;
}

// ---- device hot-plug (D329) ----

devices::List Studio::list_devices(bool &has) const
{
	{
		std::lock_guard<std::mutex> lk(dev_m_);
		if (test_list_on_) {
			has = true;
			last_list_ = test_list_;
			have_list_ = true;
			return test_list_;
		}
	}
	has = flags_.allow_devices;
	if (!has)
		return {};
	devices::List l = devices::enumerate(); // list-only (see devices.h)
	note_list(l);
	return l;
}

void Studio::note_list(const devices::List &l) const
{
	std::lock_guard<std::mutex> lk(dev_m_);
	last_list_ = l;
	have_list_ = true;
}

void Studio::set_test_devices(const devices::List *l)
{
	std::lock_guard<std::mutex> lk(dev_m_);
	test_list_on_ = l != nullptr;
	test_list_ = l ? *l : devices::List{};
}

bool Studio::test_devices() const
{
	std::lock_guard<std::mutex> lk(dev_m_);
	return test_list_on_;
}

const json::Value *Studio::model_device(const std::string &id) const
{
	const json::Value *ds = format_ == "project-v1" ? model_doc_.find("devices") : nullptr;
	if (!ds || !ds->is_array())
		return nullptr;
	for (auto &d : ds->as_array())
		if (const json::Value *i = d.find("id"); i && i->is_string() && i->as_string() == id)
			return &d;
	return nullptr;
}

// Every capture source the scenes show, once (H, V and duplicates share one).
std::vector<std::shared_ptr<Studio::Src>> Studio::capture_srcs() const
{
	std::vector<std::shared_ptr<Src>> out;
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && !l.src->device.empty() && std::find(out.begin(), out.end(), l.src) == out.end())
				out.push_back(l.src);
	return out;
}

bool Studio::device_loss_pending(const devices::List &l)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	for (auto &s : capture_srcs()) {
		const json::Value *spec = model_device(s->device);
		if (!spec)
			continue;
		devices::Binding b{s->bound_id, s->waiting};
		devices::Step st = devices::reconcile(*spec, b, l);
		if (st.act == devices::Step::Lose)
			return true;
	}
	return false;
}

// A project capture layer's own device audio on or off (model::build turns it off without a bound audio entry).
// win-dshow has no "none" audio mode; custom audio with an empty audio_device_id makes UpdateAudioConfig set the
// audio inactive. obs_source_update re-activates the device (a short video gap), so it runs only on a change.
// Only dshow_input / its test stand-in: the host test format's dshow_video keeps its explicit audioDeviceId.
static bool capture_type(obs_source_t *src)
{
	const char *id = obs_source_get_unversioned_id(src);
	return id && (!strcmp(id, platids::kCamera) || !strcmp(id, "ujw_test_capture"));
}

static bool capture_audio_on(obs_source_t *src)
{
	obs_data_t *st = obs_source_get_settings(src);
	const bool on = !obs_data_get_bool(st, "use_custom_audio_device");
	obs_data_release(st);
	return on;
}

static void set_capture_audio(obs_source_t *src, bool on)
{
	if (!capture_type(src) || capture_audio_on(src) == on)
		return;
	obs_data_t *d = obs_data_create();
	obs_data_set_bool(d, "use_custom_audio_device", !on);
	obs_data_set_string(d, "audio_device_id", "");
	obs_source_update(src, d);
	obs_data_release(d);
	hlog::info("capture layer %s: device audio %s", obs_source_get_name(src), on ? "on" : "off");
}

// Seconds without a frame before attempt n + 1 (index n - 1); kConnectAttempts attempts in all.
static constexpr uint32_t kConnectDelaysMs[Studio::kConnectAttempts] = {3000, 6000, 12000, 24000, 30000};
// After attempt n: the wait before the next one. The fast attempts, then once a minute for as long as there is no picture
// (A3, 2026-11-18).
static uint64_t connect_delay_ns(uint32_t n)
{
	return (uint64_t)(n >= 1 && n <= Studio::kConnectAttempts ? kConnectDelaysMs[n - 1] : Studio::kSlowRetryMs) * 1000000ull;
}

void Studio::set_check_scheduler(std::function<void(uint32_t)> f)
{
	std::lock_guard<std::mutex> lk(dev_m_);
	check_ = std::move(f);
}

bool Studio::has_frame(const Src &s)
{
	// The last frame is cleared before every attempt (obs_source_output_video(nullptr): no size until a new frame),
	// so a size means this activation delivered a frame.
	return s.src && obs_source_get_width(s.src) > 0;
}

void Studio::connect_attempt(Src &s, const std::string &obs_id, bool update)
{
	if (update) {
		// Only this source re-activates (win-dshow queues the activation on its own thread); encoders, outputs
		// and every other source are untouched.
		obs_source_output_video(s.src, nullptr);
		obs_data_t *d = obs_data_create();
		obs_data_set_string(d, platids::kCameraDeviceKey, obs_id.c_str());
		obs_source_update(s.src, d);
		obs_data_release(d);
	}
	s.connecting = true;
	s.attempts++;
	s.attempt_ns = os_gettime_ns();
}

void Studio::schedule_connect_check()
{
	uint64_t now = os_gettime_ns(), next = 0;
	for (auto &s : capture_srcs()) {
		if (s->waiting || !s->connecting || s->attempts == 0)
			continue;
		uint64_t due = s->attempt_ns + connect_delay_ns(s->attempts);
		uint64_t in = due > now ? due - now : 0;
		if (next == 0 || in < next)
			next = in == 0 ? 1 : in;
	}
	if (next == 0)
		return;
	std::lock_guard<std::mutex> lk(dev_m_);
	if (check_)
		check_((uint32_t)std::min<uint64_t>(next / 1000000ull + 50, 60000));
}

bool Studio::connect_checks(json::Value &changes, const char *why)
{
	uint64_t now = os_gettime_ns();
	bool moved = false;
	for (auto &s : capture_srcs()) {
		if (s->waiting || !s->connecting)
			continue;
		if (has_frame(*s)) {
			s->connecting = false;
			s->attempts = 0;
			moved = true;
			continue;
		}
		if (s->attempts == 0)
			continue;
		// After the fast attempts: stay connecting with a message and try once a minute (a plug event or devices.rescan
		// starts over).
		if (now < s->attempt_ns + connect_delay_ns(s->attempts))
			continue;
		connect_attempt(*s, s->bound_id, true);
		json::Value c = json::Value::object();
		c.set("layer", s->owner);
		c.set("device", s->device);
		c.set("action", "retry");
		c.set("attempt", (uint64_t)s->attempts);
		hlog::warn("devices (%s): layer %s: no picture from device %s yet; activation attempt %u", why,
			   s->owner.c_str(), s->device.c_str(), s->attempts);
		changes.push(std::move(c));
		moved = true;
	}
	schedule_connect_check();
	return moved;
}

json::Value Studio::devices_changed(const devices::List &l, const char *why, const std::vector<std::string> &removed, bool event)
{
	note_list(l);
	json::Value changes = json::Value::array();
	{
		std::lock_guard<std::recursive_mutex> lk(m_);
		for (auto &s : capture_srcs()) {
			const json::Value *spec = model_device(s->device);
			if (!spec)
				continue;
			devices::Binding b{s->bound_id, s->waiting};
			devices::Step st = devices::reconcile(*spec, b, l, removed);
			json::Value c = json::Value::object();
			c.set("layer", s->owner);
			c.set("device", s->device);
			if (st.act == devices::Step::Bind) {
				s->attempts = 0; // a device event starts the attempts over
				connect_attempt(*s, st.obs_id, true);
				s->bound_id = st.obs_id;
				s->matched_by = st.matched_by;
				s->waiting = false;
				s->problem.clear();
				s->binds++;
				c.set("action", "bound");
				c.set("matchedBy", st.matched_by);
				hlog::info("devices (%s): layer %s bound to device %s (matched by %s)", why, s->owner.c_str(),
					   s->device.c_str(), st.matched_by.c_str());
			} else if (st.act == devices::Step::Lose) {
				// The device left: waiting. The last frame is cleared (async video); the device graph is left to
				// win-dshow, and a false alarm only costs one frame (the next frame paints again).
				obs_source_output_video(s->src, nullptr);
				s->waiting = true;
				s->connecting = false;
				s->attempts = 0;
				s->problem = st.problem;
				c.set("action", "lost");
				c.set("message", devices::waiting_message(*spec, st.problem));
				hlog::warn("devices (%s): layer %s lost device %s; waiting for it", why, s->owner.c_str(), s->device.c_str());
			} else {
				if (s->waiting)
					s->problem = st.problem;
				continue;
			}
			changes.push(std::move(c));
		}
		if (connect_checks(changes, why))
			event = true; // a source got its picture, or was retried: the pages refresh its state
		bind_waiting_audio(l, changes, why);
	}
	uint64_t seq = event || changes.size() ? ++dev_seq_ : dev_seq_.load();
	json::Value r = json::Value::object();
	r.set("seq", seq);
	r.set("changes", std::move(changes));
	return r;
}

std::vector<std::pair<std::string, std::string>> Studio::unbuilt_device_audio() const
{
	std::vector<std::pair<std::string, std::string>> out;
	if (format_ != "project-v1")
		return out;
	const json::Value *au = model_doc_.find("audio");
	const json::Value *ss = au && au->is_object() ? au->find("sources") : nullptr;
	if (!ss || !ss->is_array())
		return out;
	for (auto &a : ss->as_array()) {
		const json::Value *id = a.find("id"), *dev = a.find("device");
		if (!id || !id->is_string() || !dev || !dev->is_string())
			continue;
		const json::Value *spec = model_device(dev->as_string());
		const json::Value *kind = spec ? spec->find("kind") : nullptr;
		if (!kind || !kind->is_string() || (kind->as_string() != "microphone" && kind->as_string() != "audio-output"))
			continue;
		const bool built = std::any_of(globals_.begin(), globals_.end(), [&](const Global &g) { return g.src->audio_id == id->as_string(); });
		if (!built)
			out.push_back({id->as_string(), dev->as_string()});
	}
	return out;
}

// A2 (2026-11-18): a microphone or audio output that was not connected at load (or that Windows would not open) was
// left out of the mixer for good. Now each device pass builds it once its device is listed, as the mixer's Add audio
// does (audio_add_model), without touching the saved state of the model document.
void Studio::bind_waiting_audio(const devices::List &l, json::Value &changes, const char *why)
{
	if (!flags_.allow_devices && !test_devices())
		return;
	for (auto &[aid, did] : unbuilt_device_audio()) {
		const json::Value *spec = model_device(did);
		if (!spec || !devices::resolve(*spec, l).entry) {
			audio_tries_.erase(aid); // gone (or never there): the next arrival starts the tries over
			continue;
		}
		uint32_t &tries = audio_tries_[aid];
		if (tries >= kAudioTries)
			continue; // listed but Windows would not open it: wait for a plug event or Try again
		tries++;
		const json::Value doc = model_doc_; // audio_add_model replaces model_doc_ with its argument
		const bool dirty = dirty_;
		json::Value c = json::Value::object();
		c.set("audio", aid);
		c.set("device", did);
		try {
			audio_add_model(doc, aid);
			audio_tries_.erase(aid);
			c.set("action", "bound");
			hlog::info("devices (%s): sound %s bound to device %s", why, aid.c_str(), did.c_str());
		} catch (const std::exception &e) {
			c.set("action", "failed");
			c.set("attempt", (uint64_t)tries);
			hlog::warn("devices (%s): sound %s: device %s is listed but could not be opened (try %u): %s", why, aid.c_str(),
				   did.c_str(), tries, e.what());
		}
		dirty_ = dirty;
		changes.push(std::move(c));
	}
}

json::Value Studio::devices_rescan()
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	uint32_t retried = 0;
	for (auto &s : capture_srcs()) {
		if (s->waiting || s->bound_id.empty() || has_frame(*s))
			continue;
		s->attempts = 0; // a fresh set of fast attempts
		connect_attempt(*s, s->bound_id, true);
		retried++;
		hlog::info("devices (rescan): layer %s: activated again", s->owner.c_str());
	}
	audio_tries_.clear();
	schedule_connect_check();
	json::Value r = json::Value::object();
	r.set("retried", (uint64_t)retried);
	return r;
}

uint32_t Studio::rebuild_missing_files()
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1" || unbuilt_layers_.empty())
		return 0;
	const json::Value doc = model_doc_;
	const bool dirty = dirty_;
	// layer id -> {scene id, type}; a copy counts as the type of the layer it copies.
	std::map<std::string, std::pair<std::string, std::string>> where;
	std::map<std::string, std::string> copies; // copy id -> source layer id
	if (const json::Value *ss = doc.find("scenes"); ss && ss->is_array())
		for (auto &s : ss->as_array())
			if (const json::Value *ls = s.find("layers"); ls && ls->is_array())
				for (auto &l : ls->as_array()) {
					const json::Value *id = l.find("id"), *ty = l.find("type");
					if (!id || !id->is_string() || !ty || !ty->is_string())
						continue;
					where[id->as_string()] = {s.find("id")->as_string(), ty->as_string()};
					if (ty->as_string() == "duplicate")
						if (const json::Value *src = l.find("source"); src && src->is_object())
							if (const json::Value *sl = src->find("layer"); sl && sl->is_string())
								copies[id->as_string()] = sl->as_string();
				}
	auto file_type = [&](const std::string &lid) {
		auto it = where.find(lid);
		if (it == where.end())
			return false;
		std::string t = it->second.second;
		if (t == "duplicate") {
			auto c = copies.find(lid);
			auto o = c == copies.end() ? where.end() : where.find(c->second);
			t = o == where.end() ? "" : o->second.second;
		}
		return t == "image" || t == "media";
	};
	// The layers a copy needs come first.
	std::vector<std::string> todo;
	for (auto &lid : unbuilt_layers_)
		if (file_type(lid) && !copies.count(lid))
			todo.push_back(lid);
	for (auto &lid : unbuilt_layers_)
		if (file_type(lid) && copies.count(lid))
			todo.push_back(lid);
	uint32_t built = 0;
	std::set<std::string> scenes_done;
	for (auto &lid : todo) {
		const std::string &sid = where[lid].first;
		try {
			layer_add_model(doc, sid, lid);
			unbuilt_layers_.erase(lid);
			scenes_done.insert(sid);
			built++;
		} catch (const std::exception &e) {
			hlog::info("rescan: layer %s is still not built: %s", lid.c_str(), e.what());
		}
	}
	for (auto &sid : scenes_done)
		try {
			layer_order_model(doc, sid);
		} catch (...) {
		}
	model_doc_ = doc;
	dirty_ = dirty;
	return built;
}

json::Value Studio::devices_status() const
{
	json::Value r = json::Value::object();
	r.set("seq", dev_seq_.load());
	devices::List l;
	bool have = false;
	{
		std::lock_guard<std::mutex> lk(dev_m_);
		have = have_list_;
		if (have)
			l = last_list_;
	}
	r.set("listed", have);
	json::Value waiting = json::Value::array(), connecting = json::Value::array();
	json::Value connected = json::Value::object();
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock); // never wait on a load in host.status
	if (lk.owns_lock()) {
		for (auto &s : capture_srcs()) {
			if (!s->waiting && s->connecting && !has_frame(*s)) {
				const json::Value *spec = model_device(s->device);
				json::Value w = json::Value::object();
				w.set("layer", s->owner);
				w.set("device", s->device);
				w.set("attempt", (uint64_t)s->attempts);
				if (s->attempts > 1 && spec)
					w.set("message", devices::connecting_message(*spec, s->attempts >= kConnectAttempts));
				connecting.push(std::move(w));
				continue;
			}
			if (!s->waiting)
				continue;
			const json::Value *spec = model_device(s->device);
			json::Value w = json::Value::object();
			w.set("layer", s->owner);
			w.set("device", s->device);
			w.set("message", spec ? devices::waiting_message(*spec, s->problem) : std::string("Waiting for its device."));
			waiting.push(std::move(w));
		}
		// A2 (2026-11-18): device sounds that are not built wait for their device too ({audio, device, message}).
		for (auto &[aid, did] : unbuilt_device_audio()) {
			const json::Value *spec = model_device(did);
			json::Value w = json::Value::object();
			w.set("audio", aid);
			w.set("device", did);
			const bool listed = have && spec && devices::resolve(*spec, l).entry;
			w.set("message", !spec ? std::string("Waiting for its device.")
					 : listed ? std::string("The device for this sound is connected but Windows did not open it. "
								"Close any other app that holds it, then press Try again.")
						  : devices::waiting_message(*spec, ""));
			waiting.push(std::move(w));
		}
		const json::Value *ds = format_ == "project-v1" ? model_doc_.find("devices") : nullptr;
		if (have && ds && ds->is_array())
			for (auto &d : ds->as_array()) {
				const json::Value *id = d.find("id");
				if (id && id->is_string())
					connected.set(id->as_string(), devices::resolve(d, l).entry != nullptr);
			}
	}
	r.set("busy", !lk.owns_lock());
	r.set("waiting", std::move(waiting));
	r.set("connecting", std::move(connecting));
	r.set("connected", std::move(connected));
	return r;
}

json::Value Studio::plan(const json::Value &project, const LoadOptions &o) const
{
	if (!model::is_model(project))
		throw Error(rpc::INVALID_PARAMS, "project.plan takes a project v1 document");
	devices::List list;
	model::Options mo = model_options(project, o, list, flags_.allow_devices); // listing is a device feature (D38)
	model::Plan p = model::build(project, mo);
	json::Value r = model::to_json(p);
	r.set("devicesListed", mo.devices != nullptr);
	r.set("flags", [&] {
		json::Value f = json::Value::object();
		f.set("allowDevices", flags_.allow_devices);
		f.set("allowBrowser", flags_.allow_browser);
		f.set("allowScreenCapture", flags_.allow_screen);
		return f;
	}());
	return r;
}

json::Value Studio::load_model(const json::Value &doc, const LoadOptions &o)
{
	devices::List list;
	// Devices are listed only when they could be used (list-only either way).
	model::Options mo = model_options(doc, o, list, flags_.allow_devices);
	model::Plan p = model::build(doc, mo);
	if (p.unavailable.size() > 0 && !o.skip_unavailable) {
		bool forbidden = false;
		for (auto &u : p.unavailable.as_array())
			if (u.find("code")->as_string() == "forbidden")
				forbidden = true;
		const json::Value &u0 = p.unavailable.as_array().front();
		const json::Value *who = u0.find("layer") ? u0.find("layer") : u0.find("audio");
		throw Error(forbidden ? rpc::FORBIDDEN : rpc::UNAVAILABLE,
			    std::to_string(p.unavailable.size()) + " layer or audio entr" + (p.unavailable.size() == 1 ? "y" : "ies") +
				    " cannot be built (first: " + who->as_string() + ": " + u0.find("reason")->as_string() +
				    "); pass skipUnavailable to load the rest, or project.plan to see all");
	}

	teardown();
	size_t items = 0;
	try {
		make_canvases(p.canvases, {{"V", false}}); // V outputs use the main mix (one audio encoder)
		std::map<std::string, std::shared_ptr<Src>> srcs;
		auto get_src = [&](const std::string &layer) {
			auto it = srcs.find(layer);
			if (it != srcs.end())
				return it->second;
			auto w = make_src(p.sources.at(layer), layer);
			srcs[layer] = w;
			return w;
		};
		for (auto &ps : p.scenes) {
			for (auto &pc : p.canvases) {
				Scene &s = new_scene(ps.id, ps.name, pc.id);
				auto it = ps.items.find(pc.id);
				if (it == ps.items.end())
					continue;
				for (auto &pi : it->second) {
					Layer l;
					l.id = pi.layer;
					l.name = pi.name;
					l.type = pi.type;
					l.placement = pi.placement;
					l.visible = pi.visible;
					l.locked = pi.locked;
					if (pi.type == "duplicate")
						l.dup_of = pi.source_layer;
					l.src = get_src(pi.source_layer);
					l.effects = pi.effects;
					try {
						// effects never reach the shared source; D515: items with the same source and the same
						// effects on this canvas show one wrapper, so Move matches them across scenes
						if (!l.effects.empty())
							l.fx = fx_wrapper_locked(pc.id, l, l.effects, "ujw:fx:" + pc.id + ":" + pi.layer, true, l.fx_key);
						add_item(s, l);
						apply_placement(l);
					} catch (...) {
						destroy_layer(l);
						throw;
					}
					obs_sceneitem_set_visible(l.item, item_shown(l)); // D487: a camera pop may hide it
					s.layers.push_back(std::move(l));
					items++;
				}
				apply_order(s);
			}
		}
		uint32_t channel = 1; // channel 0 is the active scene
		for (auto &a : p.audio) {
			std::shared_ptr<Src> target;
			if (!a.obs_type.empty()) {
				if (channel >= MAX_CHANNELS)
					throw Error(rpc::INVALID_PARAMS, "too many audio device sources");
				obs_data_t *d = obs_data_create_from_json(a.settings.dump().c_str());
				std::string name = "ujw:audio:" + a.id;
				obs_source_t *src = obs_source_create(a.obs_type.c_str(), name.c_str(), d, nullptr);
				obs_data_release(d);
				if (!src)
					throw Error(rpc::INTERNAL, "source create failed for audio " + a.id);
				target = wrap(src, "");
				obs_set_output_source(channel, src);
				globals_.push_back({target, channel++});
			} else {
				auto it = srcs.find(a.layer);
				if (it == srcs.end())
					continue; // the layer has no item on any canvas
				target = it->second;
			}
			target->audio_id = a.id;
			target->audio_name = a.name.empty() ? a.id : a.name;
			if (target->silent)
				set_layer_sound(target->src, true); // D460: its sound is in the project: it plays
			obs_source_set_volume(target->src, obs_db_to_mul((float)a.volume_db));
			obs_source_set_muted(target->src, a.muted);
			obs_source_set_audio_mixers(target->src, a.mixers);
			if (flags_.allow_devices) // monitoring opens an audio output device
				obs_source_set_monitoring_type(target->src, monitoring_type(a.monitoring));
			audio_tools::apply_filters(target->src, a.filters, [this](const std::string &id, std::string &why) { return duck_name(id, why); }); // AU2 strip tools
			voice_reattach(target->src, a.id); // D458
			if (!a.obs_type.empty())
				audio_tools::attach_playlist(target->src, a.playlist, a.playlist_loop, a.playlist_root); // AU1 folder playlist
			if (a.music)
				scene_music::attach(target->src); // MU2: after the tools, so its level filter runs first
		}
		refresh_ducks(); // AU3: a strip may duck under a sound built after it
		for (auto &c : canvases_) {
			Scene *s = p.active.empty() ? nullptr : scene(p.active, c.id);
			if (s)
				set_channel(c, s);
		}
		size_t overlay_layers = 0;
		for (auto &kv : srcs)
			overlay_layers += p.sources.at(kv.first).overlay ? 1 : 0;
		if (overlay_layers)
			make_relay(o); // only when an overlay page was built
		hlog::info("project loaded (project v1):%zu canvases, %zu scenes, %zu sources, %zu items, %zu audio, %zu not built",
			   canvases_.size(), p.scenes.size(), srcs.size(), items, p.audio.size(), p.unavailable.size());
		format_ = "project-v1";
		model_doc_ = doc;
		last_opts_ = o;
		dirty_ = false;
		unbuilt_layers_.clear();
		music_from_plan(p); // MU2: after last_opts_ (the music library base)
		audio_tries_.clear();
		for (auto &u : p.unavailable.as_array())
			if (const json::Value *ul = u.find("layer"); ul && ul->is_string())
				unbuilt_layers_.insert(ul->as_string());
		json::Value r = get();
		json::Value counts = json::Value::object();
		counts.set("scenes", (uint64_t)p.scenes.size());
		counts.set("sources", (uint64_t)srcs.size());
		counts.set("items", (uint64_t)items);
		counts.set("audio", (uint64_t)p.audio.size());
		counts.set("overlayLayers", (uint64_t)overlay_layers);
		counts.set("relay", relay_ ? json::Value(relay_scope_) : json::Value());
		r.set("built", std::move(counts));
		r.set("unavailable", p.unavailable);
		r.set("waiting", p.waiting);
		r.set("warnings", p.warnings);
		campop_neon_sync(); // D491: the neon glow on the new items
		campop_rehook(); // D487: teardown unhooked the camera pop tick; a pop that is up goes on with the new items
		return r;
	} catch (...) {
		teardown();
		throw;
	}
}

std::shared_ptr<Studio::Src> Studio::make_src(const model::Source &spec, const std::string &layer)
{
	obs_data_t *d = obs_data_create_from_json(spec.settings.dump().c_str());
	std::string name = "ujw:" + layer;
	obs_source_t *src = obs_source_create(spec.obs_type.c_str(), name.c_str(), d, nullptr);
	obs_data_release(d);
	if (!src)
		throw Error(rpc::INTERNAL, "source create failed for layer " + layer + " (" + spec.obs_type + ")");
	if (obs_source_get_output_flags(src) & OBS_SOURCE_AUDIO)
		obs_source_set_audio_mixers(src, 0); // no audio.sources entry: no tracks
	if (spec.silent)
		set_layer_sound(src, false); // D460: before it plays, so it never joins audio buffering
	auto w = wrap(src, layer);
	w->silent = spec.silent;
	w->overlay_rel = spec.overlay_rel;
	if (spec.type == "capture") { // D329: the watcher binds / rebinds it
		w->device = spec.device;
		const json::Value *id = spec.settings.find(platids::kCameraDeviceKey);
		w->bound_id = id && id->is_string() ? id->as_string() : "";
		w->waiting = spec.waiting;
		w->problem = spec.wait_problem;
		w->matched_by = spec.matched_by;
		if (!w->waiting && !w->bound_id.empty()) { // built with a device: connecting until its first frame
			connect_attempt(*w, w->bound_id, false);
			std::lock_guard<std::mutex> lk(dev_m_);
			if (check_)
				check_(kConnectDelaysMs[0] + 50);
		}
	}
	return w;
}

// The source a layer owns, when any scene on any canvas still shows it.
std::shared_ptr<Studio::Src> Studio::find_src(const std::string &owner)
{
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && l.src->owner == owner)
				return l.src;
	return nullptr;
}

// A plan.unavailable entry as the sentence the studio shows (D329: what is missing, what to do).
static std::string plain_unavailable(const json::Value &u)
{
	std::string lid = u.find("layer") && u.find("layer")->is_string() ? u.find("layer")->as_string() : "?";
	std::string reason = u.find("reason")->as_string();
	if (u.find("code")->as_string() == "forbidden" && reason.find("capture devices are disabled") == 0)
		return "Layer " + lid + " cannot be added: this start of Ujwalam has capture devices switched off. Start Ujwalam "
		       "with devices allowed (the normal start does) and add the layer again. (" + reason + ")";
	if (u.find("code")->as_string() == "forbidden" && reason.find("screen and window capture are switched off") == 0)
		return "Layer " + lid + " cannot be added: this start of Ujwalam has screen and window capture switched off. "
		       "Turn screen capture on and start Ujwalam again, then add the layer again. (" + reason + ")";
	if (u.find("code")->as_string() == "forbidden")
		return "Layer " + lid + " cannot be added: that feature is switched off in this start of Ujwalam (" + reason + ").";
	return "Layer " + lid + " cannot be added: " + reason + ".";
}

json::Value Studio::layer_add_model(const json::Value &doc, const std::string &sid, const std::string &lid,
				    const LoadOptions *urls)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!model::is_model(doc))
		throw Error(rpc::INVALID_PARAMS, "project must be a project v1 document");
	// Overlay page URLs sent with this call (a layer added live, e.g. a copied overlay): merged over the last load's,
	// kept only when the layer is built. The ports are the host's own overlay server (set by the RPC layer).
	// The caller sends the URLs of every overlay layer of the document, so they replace the old set (no growth). The
	// ports are always the RPC layer's fresh ones: 0 when the overlay server is down, so an overlay layer is listed as
	// unavailable (-32004) instead of being built with stale ports.
	LoadOptions opts = last_opts_;
	std::string note;
	if (urls) {
		opts.browser_urls = urls->browser_urls;
		opts.overlay_port = urls->overlay_port;
		opts.overlay_feed_port = urls->overlay_feed_port;
		if (!relay_) {
			if (!urls->relay_scope.empty())
				opts.relay_scope = urls->relay_scope;
		} else {
			// The relay is never rebuilt here: it feeds every overlay page already on air. A display page added while
			// the relay is effects-only gets its display feed after the next start (full project load).
			opts.relay_scope = relay_scope_;
			if (urls->relay_scope == "display" && relay_scope_ != "display")
				note = "This overlay shows fully after the next start.";
		}
	}
	devices::List list;
	model::Options mo = model_options(doc, opts, list, flags_.allow_devices);
	model::Plan p = model::build(doc, mo);
	for (auto &u : p.unavailable.as_array())
		if (const json::Value *l = u.find("layer"); l && l->is_string() && l->as_string() == lid)
			throw Error(u.find("code")->as_string() == "forbidden" ? rpc::FORBIDDEN : rpc::UNAVAILABLE,
				    plain_unavailable(u));
	auto ps = std::find_if(p.scenes.begin(), p.scenes.end(), [&](const model::Scene &x) { return x.id == sid; });
	if (ps == p.scenes.end())
		throw Error(rpc::INVALID_PARAMS, "no such scene in the project: " + sid);
	// Check every canvas first, so a refusal changes nothing.
	struct Todo {
		Scene *s;
		const model::Item *pi;
		size_t at;
	};
	std::vector<Todo> todo;
	for (auto &kv : ps->items) {
		size_t at = 0;
		for (auto &pi : kv.second) {
			if (pi.layer != lid) {
				at++;
				continue;
			}
			Scene *s = scene(sid, kv.first);
			if (!s)
				throw Error(rpc::CONFLICT, "scene " + sid + " is not on canvas " + kv.first + ": create it first");
			for (auto &x : s->layers)
				if (x.id == lid)
					throw Error(rpc::CONFLICT, "layer " + lid + " is already on canvas " + kv.first);
			if (s->layers.size() >= 64)
				throw Error(rpc::CONFLICT, "scene has 64 layers");
			todo.push_back({s, &pi, at});
		}
	}
	if (todo.empty())
		throw Error(rpc::INVALID_PARAMS, "layer " + lid + " is not in scene " + sid + " of the project");
	json::Value cvs = json::Value::array();
	bool overlay = false;
	for (auto &t : todo) {
		const model::Item &pi = *t.pi;
		Layer l;
		l.id = pi.layer;
		l.name = pi.name;
		l.type = pi.type;
		l.placement = pi.placement;
		l.visible = pi.visible;
		l.locked = pi.locked;
		if (pi.type == "duplicate")
			l.dup_of = pi.source_layer;
		auto spec = p.sources.find(pi.source_layer);
		if (spec == p.sources.end())
			throw Error(rpc::UNAVAILABLE, "layer " + lid + ": source layer " + pi.source_layer + " is not built");
		l.src = find_src(pi.source_layer);
		if (!l.src) {
			l.src = make_src(spec->second, pi.source_layer);
			// layers.addFromProject binds no audio entry: a capture layer built here is in no track, so its device
			// audio stays closed until audio.addFromProject binds it (the plan opened it if the document has an entry)
			if (l.src->audio_id.empty())
				set_capture_audio(l.src->src, false);
		}
		overlay = overlay || spec->second.overlay;
		l.effects = pi.effects;
		try {
			if (!l.effects.empty()) // D515: shares a matching wrapper of the canvas
				l.fx = fx_wrapper_locked(t.s->canvas, l, l.effects, "ujw:fx:" + t.s->canvas + ":" + pi.layer, true, l.fx_key);
			add_item(*t.s, l);
			apply_placement(l);
		} catch (...) {
			destroy_layer(l);
			throw;
		}
		obs_sceneitem_set_visible(l.item, item_shown(l)); // D487: a camera pop may hide it
		size_t at = std::min(t.at, t.s->layers.size());
		t.s->layers.insert(t.s->layers.begin() + (ptrdiff_t)at, std::move(l));
		apply_order(*t.s);
		cvs.push(t.s->canvas);
	}
	if (urls) { // built: later rescans and layer adds keep the URLs (bases stay the last load's)
		last_opts_.browser_urls = opts.browser_urls;
		last_opts_.relay_scope = opts.relay_scope;
		last_opts_.overlay_port = opts.overlay_port;
		last_opts_.overlay_feed_port = opts.overlay_feed_port;
	}
	if (overlay && !relay_) {
		// The layer is already in the scene: a relay failure is logged and noted, never thrown, so the reply and
		// model_doc_ match what is on air.
		try {
			make_relay(last_opts_);
		} catch (const std::exception &e) {
			hlog::warn("overlay relay not created after layer add: %s", e.what());
			note = "This overlay shows fully after the next start.";
		}
	}
	campop_neon_sync(); // D491 review fix: a new camera or game item gets its camera pop filter
	model_doc_ = doc;
	dirty_ = false;
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("canvases", std::move(cvs));
	if (!note.empty())
		r.set("note", note);
	// D329: a capture layer whose device is not connected is added waiting; the studio shows the message.
	std::string src_layer = lid;
	for (auto &t : todo)
		src_layer = t.pi->source_layer;
	json::Value wait;
	if (auto s = find_src(src_layer); s && s->waiting) { // the built source says (it may be shared and older)
		const json::Value *spec = model_device(s->device);
		wait = json::Value::object();
		wait.set("layer", src_layer);
		wait.set("device", s->device);
		wait.set("message", spec ? devices::waiting_message(*spec, s->problem) : std::string("Waiting for its device."));
	}
	r.set("waiting", wait);
	hlog::info("layer added from the project: %s in %s%s", lid.c_str(), sid.c_str(), wait.is_null() ? "" : " (waiting for its device)");
	return r;
}

// Layer order from the project (D243): each canvas's scene items take the order of the document's scene (bottom
// first; the plan lists only the layers on that canvas). Layers the host has but the plan lacks (skipped as
// unavailable at load) keep their place after the ordered ones. Nothing is added or removed.
json::Value Studio::layer_order_model(const json::Value &doc, const std::string &sid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!model::is_model(doc))
		throw Error(rpc::INVALID_PARAMS, "project must be a project v1 document");
	devices::List list;
	model::Options mo = model_options(doc, last_opts_, list, flags_.allow_devices);
	model::Plan p = model::build(doc, mo);
	auto ps = std::find_if(p.scenes.begin(), p.scenes.end(), [&](const model::Scene &x) { return x.id == sid; });
	if (ps == p.scenes.end())
		throw Error(rpc::INVALID_PARAMS, "no such scene in the project: " + sid);
	json::Value cvs = json::Value::array();
	for (auto &kv : ps->items) {
		Scene *s = scene(sid, kv.first);
		if (!s)
			continue;
		std::map<std::string, size_t> rank;
		for (size_t i = 0; i < kv.second.size(); i++)
			rank[kv.second[i].layer] = i;
		auto key = [&](const Layer &l) {
			auto it = rank.find(l.id);
			return it == rank.end() ? kv.second.size() : it->second;
		};
		std::stable_sort(s->layers.begin(), s->layers.end(), [&](const Layer &a, const Layer &b) { return key(a) < key(b); });
		apply_order(*s);
		cvs.push(s->canvas);
	}
	if (cvs.as_array().empty())
		throw Error(rpc::CONFLICT, "scene " + sid + " is on no canvas of the host");
	model_doc_ = doc;
	dirty_ = false;
	hlog::info("layer order from the project: %s", sid.c_str());
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("canvases", std::move(cvs));
	return r;
}

// Mixer "Add audio" (D393 proposed). Same build as load_model's audio loop, for one entry, so a restart builds the same.
json::Value Studio::audio_add_model(const json::Value &doc, const std::string &aid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!model::is_model(doc))
		throw Error(rpc::INVALID_PARAMS, "project must be a project v1 document");
	devices::List list;
	model::Options mo = model_options(doc, last_opts_, list, flags_.allow_devices);
	model::Plan p = model::build(doc, mo);
	for (auto &u : p.unavailable.as_array())
		if (const json::Value *a = u.find("audio"); a && a->is_string() && a->as_string() == aid) {
			const bool forbidden = u.find("code")->as_string() == "forbidden";
			throw Error(forbidden ? rpc::FORBIDDEN : rpc::UNAVAILABLE,
				    forbidden ? "This sound cannot be added: this start of Ujwalam has audio devices switched off."
					      : "This sound cannot be added: " + u.find("reason")->as_string() + ".");
		}
	auto x = std::find_if(p.audio.begin(), p.audio.end(), [&](const model::Audio &a) { return a.id == aid; });
	if (x == p.audio.end())
		throw Error(rpc::INVALID_PARAMS, "audio source " + aid + " is not in the project");
	for (auto &g : globals_)
		if (g.src->audio_id == aid)
			throw Error(rpc::CONFLICT, "This sound is in the mixer already.");
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && l.src->audio_id == aid)
				throw Error(rpc::CONFLICT, "This sound is in the mixer already.");
	std::shared_ptr<Src> target;
	if (!x->obs_type.empty()) {
		// One capture per endpoint, whatever the audio id: a second entry for the same device (an unsaved add retried
		// under a new id) would put its sound in the stream twice.
		const json::Value *want = x->settings.find("device_id");
		if (want && want->is_string() && !want->as_string().empty())
			for (auto &g : globals_) {
				obs_data_t *gs = obs_source_get_settings(g.src->src); // a new reference
				const bool same = gs && want->as_string() == obs_data_get_string(gs, "device_id");
				obs_data_release(gs);
				if (same)
					throw Error(rpc::CONFLICT, "This device's sound is in the mixer already.");
			}
		uint32_t channel = 1; // the lowest free output channel (0 is the active scene); a removed one is reused
		for (bool used = true; used && channel < MAX_CHANNELS;) {
			used = std::any_of(globals_.begin(), globals_.end(), [&](const Global &g) { return g.channel == channel; });
			if (used)
				channel++;
		}
		if (channel >= MAX_CHANNELS)
			throw Error(rpc::CONFLICT, "The mixer has no room for another device sound.");
		obs_data_t *d = obs_data_create_from_json(x->settings.dump().c_str());
		obs_source_t *src = obs_source_create(x->obs_type.c_str(), ("ujw:audio:" + aid).c_str(), d, nullptr);
		obs_data_release(d);
		if (!src)
			throw Error(rpc::INTERNAL, "source create failed for audio " + aid);
		// libobs returns a source even when the plugin's create failed (recreate_global): it would never send audio.
		if (!obs_obj_get_data(src)) {
			obs_source_release(src);
			throw Error(rpc::UNAVAILABLE, "This sound cannot be added: Windows did not open the device.");
		}
		target = wrap(src, "");
		obs_set_output_source(channel, src);
		globals_.push_back({target, channel});
	} else {
		target = find_src(x->layer);
		if (!target)
			throw Error(rpc::UNAVAILABLE, "This sound cannot be added: its layer is not built.");
		if (!target->meter)
			throw Error(rpc::INVALID_PARAMS, "This layer has no sound.");
		if (!target->audio_id.empty())
			throw Error(rpc::CONFLICT, "This layer's sound is in the mixer already.");
	}
	target->audio_id = aid;
	target->audio_name = x->name.empty() ? aid : x->name;
	if (target->silent)
		set_layer_sound(target->src, true); // D460: the user added its sound: it plays
	obs_source_set_volume(target->src, obs_db_to_mul((float)x->volume_db));
	obs_source_set_muted(target->src, x->muted);
	obs_source_set_audio_mixers(target->src, x->mixers);
	if (flags_.allow_devices) // monitoring opens an audio output device
		obs_source_set_monitoring_type(target->src, monitoring_type(x->monitoring));
	audio_tools::apply_filters(target->src, x->filters, [this](const std::string &id, std::string &why) { return duck_name(id, why); }); // AU2 strip tools
	voice_reattach(target->src, aid); // D458
	if (!x->obs_type.empty())
		audio_tools::attach_playlist(target->src, x->playlist, x->playlist_loop, x->playlist_root); // AU1 folder playlist
	if (x->music)
		scene_music::attach(target->src); // MU2
	set_capture_audio(target->src, true); // a capture layer opens its device audio now (after every step that can fail)
	model_doc_ = doc;
	dirty_ = false;
	music_from_plan(p);
	refresh_ducks(); // AU3: strips that duck under this sound start ducking (A2 waiting device bound, or added)
	hlog::info("audio added from the project: %s (%s)", aid.c_str(), x->obs_type.empty() ? "layer sound" : x->obs_type.c_str());
	json::Value r = json::Value::object();
	r.set("audio", aid);
	r.set("kind", x->obs_type.empty() ? "layer" : "device");
	r.set("name", target->audio_name);
	r.set("cueDelayed", (obs_source_get_output_flags(target->src) & OBS_SOURCE_VIDEO) != 0);
	return r;
}

json::Value Studio::audio_remove_model(const json::Value &doc, const std::string &aid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!model::is_model(doc))
		throw Error(rpc::INVALID_PARAMS, "project must be a project v1 document");
	if (const json::Value *au = doc.find("audio"); au && au->is_object())
		if (const json::Value *ss = au->find("sources"); ss && ss->is_array())
			for (auto &s : ss->as_array())
				if (const json::Value *id = s.find("id"); id && id->is_string() && id->as_string() == aid)
					throw Error(rpc::INVALID_PARAMS, "audio source " + aid + " is still in the project");
	std::string kind;
	for (auto it = globals_.begin(); it != globals_.end(); ++it) {
		if (it->src->audio_id != aid)
			continue;
		auto src = it->src;
		if (scene_music::attached(src->src))
			scene_music::detach(); // MU2: the music strip goes
		unbind_ducks(obs_source_get_name(src->src)); // AU3: strips ducking under it let go of it before it goes
		obs_set_output_source(it->channel, nullptr);
		obs_source_set_monitoring_type(src->src, OBS_MONITORING_TYPE_NONE);
		obs_source_set_audio_mixers(src->src, 0);
		if (it->missing) { // its capture may have died: destroying it can block libobs's destruction thread
			obs_source_set_muted(src->src, true);
			obs_source_set_name(src->src, (std::string(obs_source_get_name(src->src)) + ":stale-" +
						       std::to_string(parked_.size() + 1)).c_str());
			src->meter.reset();
			parked_.push_back(src);
		}
		globals_.erase(it); // otherwise the last reference: Src's destructor detaches the meter and releases it
		kind = "device";
		break;
	}
	if (kind.empty())
		for (auto &s : scenes_)
			for (auto &l : s.layers)
				if (l.src && l.src->audio_id == aid) {
					l.src->audio_id.clear();
					l.src->audio_name.clear();
					obs_source_set_monitoring_type(l.src->src, OBS_MONITORING_TYPE_NONE);
					obs_source_set_audio_mixers(l.src->src, 0); // metered, in no track (as built without an entry)
					set_capture_audio(l.src->src, false);       // a capture layer closes its device audio
					if (l.src->silent)
						set_layer_sound(l.src->src, false); // D460: back out of libobs audio
					kind = "layer";
				}
	model_doc_ = doc;
	dirty_ = false;
	music_from_doc(doc); // MU2: every scene's music as in this document (a rolled-back add restores them all)
	refresh_ducks(); // AU3: strips that ducked under this sound stop, with a reason
	hlog::info("audio removed from the project: %s (%s)", aid.c_str(), kind.empty() ? "was not built" : kind.c_str());
	json::Value r = json::Value::object();
	r.set("audio", aid);
	r.set("removed", !kind.empty());
	r.set("kind", kind.empty() ? json::Value() : json::Value(kind));
	return r;
}


// The source bound to project audio source `aid` (a new reference), or null (studio mutex held).
obs_source_t *Studio::bound_audio_ref(const std::string &aid) const
{
	for (auto &g : globals_)
		if (g.src && g.src->audio_id == aid)
			return obs_source_get_ref(g.src->src);
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && l.src->audio_id == aid)
				return obs_source_get_ref(l.src->src);
	return nullptr;
}

std::string Studio::duck_name(const std::string &aid, std::string &why) const
{
	for (auto &g : globals_)
		if (g.src && g.src->audio_id == aid)
			return obs_source_get_name(g.src->src); // a public source: compressor_filter finds it by this name
	std::string name = aid;
	bool listed = false;
	if (const json::Value *au = model_doc_.find("audio"))
		if (const json::Value *ss = au->find("sources"); ss && ss->is_array())
			for (auto &x : ss->as_array())
				if (const json::Value *i = x.find("id"); i && i->is_string() && i->as_string() == aid) {
					listed = true;
					if (const json::Value *n = x.find("name"); n && n->is_string() && !n->as_string().empty())
						name = n->as_string();
					if (x.find("layer")) {
						why = "Off: ducking can follow a microphone, an app or a sound file, not a layer's sound.";
						return "";
					}
				}
	if (!listed)
		why = "Off: the sound to duck under is not in the mixer any more. Pick another one.";
	else
		why = "Off: " + name + " is not connected now. Ducking starts again when it is back.";
	return "";
}

void Studio::refresh_ducks()
{
	auto resolve = [this](const std::string &id, std::string &why) { return duck_name(id, why); };
	for (auto &g : globals_)
		if (g.src && !g.src->audio_id.empty())
			audio_tools::refresh_duck(g.src->src, resolve);
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && !l.src->audio_id.empty())
				audio_tools::refresh_duck(l.src->src, resolve);
}

void Studio::unbind_ducks(const std::string &name)
{
	for (auto &g : globals_)
		if (g.src)
			audio_tools::unbind_duck(g.src->src, name);
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src)
				audio_tools::unbind_duck(l.src->src, name);
}

json::Value Studio::audio_filters_model(const json::Value &doc, const std::string &aid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!model::is_model(doc))
		throw Error(rpc::INVALID_PARAMS, "project must be a project v1 document");
	const json::Value *entry = nullptr;
	if (const json::Value *au = doc.find("audio"); au && au->is_object())
		if (const json::Value *ss = au->find("sources"); ss && ss->is_array())
			for (auto &s : ss->as_array())
				if (const json::Value *id = s.find("id"); id && id->is_string() && id->as_string() == aid)
					entry = &s;
	if (!entry)
		throw Error(rpc::INVALID_PARAMS, "audio source " + aid + " is not in the project");
	const json::Value *f = entry->find("filters");
	if (f)
		audio_tools::check_filters(*f, "audio source " + aid + ".filters");
	obs_source_t *src = bound_audio_ref(aid);

	if (!src)
		throw Error(rpc::UNAVAILABLE, "This sound is not in the mixer now, so its tools cannot change.");
	audio_tools::apply_filters(src, f ? *f : json::Value(), [this](const std::string &id, std::string &why) { return duck_name(id, why); });
	voicefx::place(src); // D458: a new tool is appended; the voice goes back before compressor/limiter
	json::Value r = json::Value::object();
	r.set("audio", aid);
	r.set("filters", audio_tools::read_filters(src));
	r.set("duck", audio_tools::duck_status(src));
	obs_source_release(src);
	model_doc_ = doc;
	dirty_ = false;
	hlog::info("audio tools changed: %s", aid.c_str());
	return r;
}

json::Value Studio::voice_apply(const std::string &aid, const json::Value &chain, const std::string &label)
{
	obs_source_t *src = nullptr;
	{
		std::lock_guard<std::recursive_mutex> lk(m_);
		src = bound_audio_ref(aid);
	}
	if (!src)
		throw Error(rpc::UNAVAILABLE, "This sound is not in the mixer now, so its voice cannot change.");
	{
		// the choice is stored first: a rebuild that runs while it is applied puts back this one, not the old one
		std::lock_guard<std::recursive_mutex> lk(m_);
		voices_[aid] = VoiceSet{chain, label};
	}
	json::Value r;
	try {
		r = voicefx::apply(src, chain, label);
	} catch (...) {
		{
			std::lock_guard<std::recursive_mutex> lk(m_);
			voices_.erase(aid); // refused (bad chain): nothing to put back
		}
		obs_source_release(src);
		throw;
	}
	obs_source_release(src);
	r.set("audio", aid);
	return r;
}

void Studio::voice_reattach(obs_source_t *src, const std::string &aid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	auto it = voices_.find(aid);
	try {
		if (it != voices_.end())
			voicefx::apply(src, it->second.chain, it->second.label); // same chain = no change; a new source gets it
		else
			voicefx::place(src);
	} catch (const std::exception &e) {
		hlog::warn("character voice: not put back on %s (%s)", aid.c_str(), e.what());
	}
}

json::Value Studio::voice_status(const std::string &aid)
{
	obs_source_t *src = nullptr;
	{
		std::lock_guard<std::recursive_mutex> lk(m_);
		src = bound_audio_ref(aid);
	}
	if (!src)
		throw Error(rpc::UNAVAILABLE, "This sound is not in the mixer now.");
	json::Value r = voicefx::status(src);
	obs_source_release(src);
	r.set("audio", aid);
	return r;
}

json::Value Studio::audio_measure(const std::string &aid, uint32_t skip_ms, uint32_t ms, uint32_t bin_ms)
{
	obs_source_t *src = nullptr;
	{
		std::lock_guard<std::recursive_mutex> lk(m_);
		src = bound_audio_ref(aid);

	}
	if (!src)
		throw Error(rpc::INVALID_PARAMS, "no such audio source");
	json::Value r = audio_tools::measure(src, skip_ms, ms, bin_ms); // not under the studio mutex: it blocks
	r.set("filters", audio_tools::read_filters(src));
	r.set("duck", audio_tools::duck_status(src));
	obs_source_release(src);
	return r;
}

json::Value Studio::canvases_json() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value a = json::Value::array();
	for (auto &c : canvases_) {
		json::Value o = json::Value::object();
		o.set("id", c.id);
		o.set("w", c.w);
		o.set("h", c.h);
		o.set("fps", c.fps);
		o.set("active", c.active.empty() ? json::Value() : json::Value(c.active));
		video_t *v = c.vc ? obs_canvas_get_video(c.vc) : obs_get_video();
		o.set("totalFrames", v ? video_output_get_total_frames(v) : 0u);
		o.set("skippedFrames", v ? video_output_get_skipped_frames(v) : 0u);
		a.push(std::move(o));
	}
	return a;
}

json::Value Studio::layer_json(const Scene &s, const Layer &l) const
{
	json::Value o = json::Value::object();
	o.set("id", l.id);
	o.set("name", l.name);
	o.set("type", l.type);
	o.set("canvas", s.canvas);
	o.set("visible", l.visible); // the eye; a camera pop (D487) may hide the item meanwhile
	o.set("locked", l.locked);
	if (l.src && !l.src->overlay_rel.empty()) {
		const std::string &rel = l.src->overlay_rel;
		if (rel == "ujwalam-elements/index.html" || rel == "ujwalam-live-fx/index.html" ||
		    rel == "ujwalam-mascot/index.html" || rel == "ujwalam-chat-spotlight/index.html") {
			o.set("overlayHost", true);
			o.set("overlayRel", rel);
		}
	}
	if (format_ == TEST_FORMAT || l.placement.is_null()) {
		o.set("settings", l.settings);
		if (!l.transform.is_null())
			o.set("transform", l.transform);
	} else {
		o.set("placement", l.placement);
	}
	o.set("source", l.src ? l.src->owner : "");
	if (!l.dup_of.empty())
		o.set("duplicateOf", l.dup_of);
	if (!l.effects.empty())
		o.set("effects", model::effects_json(l.effects));
	if (l.fx) { // D515: the effects wrapper the item shows, and how many items of the project show it (1 = its own)
		const char *wn = obs_source_get_name(l.fx);
		o.set("fxWrap", wn ? wn : "");
		o.set("fxShare", (uint64_t)fx_users_locked(l.fx));
	}
	obs_source_t *src = l.src ? l.src->src : nullptr;
	o.set("width", src ? obs_source_get_width(src) : 0u);
	o.set("height", src ? obs_source_get_height(src) : 0u);
	o.set("audio", l.src && l.src->meter != nullptr);
	if (l.src && !l.src->device.empty()) { // capture layer (D329)
		json::Value d = json::Value::object();
		d.set("id", l.src->device);
		const bool connecting = !l.src->waiting && l.src->connecting && !has_frame(*l.src);
		d.set("state", l.src->waiting ? "waiting" : connecting ? "connecting" : "connected");
		const json::Value *spec = model_device(l.src->device);
		if (l.src->waiting) {
			d.set("message", spec ? devices::waiting_message(*spec, l.src->problem) : std::string("Waiting for its device."));
		} else if (connecting) {
			d.set("attempt", (uint64_t)l.src->attempts);
			if (l.src->attempts > 1 && spec)
				d.set("message", devices::connecting_message(*spec, l.src->attempts >= kConnectAttempts));
		}
		d.set("binds", (uint64_t)l.src->binds);
		o.set("device", std::move(d));
	}
	return o;
}

json::Value Studio::scene_json(const Scene &s) const
{
	json::Value o = json::Value::object();
	o.set("id", s.id);
	o.set("name", s.name);
	o.set("canvas", s.canvas);
	const Canvas *c = canvas(s.canvas);
	o.set("active", c && c->active == s.id);
	json::Value layers = json::Value::array();
	for (auto &l : s.layers)
		layers.push(layer_json(s, l));
	o.set("layers", std::move(layers));
	return o;
}

// {format, dirty, project}. Project v1: the document as loaded (services/project owns the model of record; host
// edits are live-only and set dirty). Host test format: the live state, which loads back with project.load.
json::Value Studio::get() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value r = json::Value::object();
	r.set("format", format_.empty() ? json::Value() : json::Value(format_));
	r.set("dirty", dirty_);
	r.set("relay", relay_ ? json::Value(relay_scope_) : json::Value());
	if (format_ != TEST_FORMAT) {
		r.set("project", model_doc_);
		return r;
	}
	json::Value p = json::Value::object();
	p.set("format", TEST_FORMAT);
	p.set("version", 1);
	json::Value cv = json::Value::array();
	json::Value active = json::Value::object();
	for (auto &c : canvases_) {
		json::Value o = json::Value::object();
		o.set("id", c.id);
		o.set("w", c.w);
		o.set("h", c.h);
		o.set("fps", c.fps);
		if (c.vc)
			o.set("mixAudio", (obs_canvas_get_flags(c.vc) & MIX_AUDIO) != 0);
		cv.push(std::move(o));
		if (!c.active.empty())
			active.set(c.id, c.active);
	}
	p.set("canvases", std::move(cv));
	json::Value sc = json::Value::array();
	// Model fields only, so that the output loads back with project.load (live fields such as
	// active/width/height/audio are in scenes.list and layers.list).
	for (auto &s : scenes_) {
		json::Value o = json::Value::object();
		o.set("id", s.id);
		o.set("name", s.name);
		o.set("canvas", s.canvas);
		json::Value layers = json::Value::array();
		for (auto &l : s.layers) {
			json::Value lo = json::Value::object();
			lo.set("id", l.id);
			lo.set("name", l.name);
			lo.set("type", l.type);
			lo.set("visible", l.visible); // the eye; a camera pop (D487) may hide the item meanwhile
			lo.set("settings", l.settings);
			if (!l.transform.is_null())
				lo.set("transform", l.transform);
			layers.push(std::move(lo));
		}
		o.set("layers", std::move(layers));
		sc.push(std::move(o));
	}
	p.set("scenes", std::move(sc));
	p.set("active", std::move(active));
	r.set("project", std::move(p));
	return r;
}

json::Value Studio::scenes_list(const std::string &cv) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	std::string n = cv.empty() ? "" : norm_canvas(cv);
	if (!cv.empty() && n.empty())
		throw Error(rpc::INVALID_PARAMS, "canvas must be H or V");
	json::Value a = json::Value::array();
	for (auto &s : scenes_) {
		if (!n.empty() && s.canvas != n)
			continue;
		json::Value o = json::Value::object();
		o.set("id", s.id);
		o.set("name", s.name);
		o.set("canvas", s.canvas);
		const Canvas *c = canvas(s.canvas);
		o.set("active", c && c->active == s.id);
		o.set("layers", (uint64_t)s.layers.size());
		a.push(std::move(o));
	}
	json::Value r = json::Value::object();
	r.set("scenes", std::move(a));
	return r;
}

json::Value Studio::scene_create(const json::Value &def)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	size_t before = scenes_.size();
	try {
		Scene &s = make_scene(def);
		dirty_ = true;
		json::Value r = scene_json(s);
		campop_neon_sync(); // D491 c review fix: a new scene's camera and game items get their camera pop filters
		return r;
	} catch (...) {
		if (scenes_.size() > before) {
			destroy_scene(scenes_.back());
			scenes_.pop_back();
		}
		throw;
	}
}

json::Value Studio::scene_remove(const std::string &id, const std::string &cv)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	auto list = scenes_named(id, cv);
	for (Scene *s : list) {
		Canvas *c = canvas(s->canvas);
		if (c && c->active == id)
			throw Error(rpc::CONFLICT, "scene is active on canvas " + s->canvas + ": activate another scene first");
		// A fade or stinger still drawing this scene (the one it leaves): destroy_scene would empty it mid-transition
		// (Codex audit 2026-11-11). Refused until the transition ends.
		obs_source_t *ss = obs_scene_get_source(s->scene);
		if (c && c->routed) {
			for (auto which : {OBS_TRANSITION_SOURCE_A, OBS_TRANSITION_SOURCE_B}) {
				obs_source_t *in = obs_transition_get_source(c->routed, which);
				const bool held = in && in == ss;
				obs_source_release(in);
				if (held)
					throw Error(rpc::CONFLICT, "a transition on canvas " + s->canvas + " is still showing this scene: try again when it ends");
			}
		}
	}
	json::Value cvs = json::Value::array();
	for (Scene *s : list) {
		cvs.push(s->canvas);
		destroy_scene(*s);
	}
	scenes_.erase(std::remove_if(scenes_.begin(), scenes_.end(), [](const Scene &x) { return x.scene == nullptr; }),
		      scenes_.end());
	campop_neon_sync(); // D491 review fix: the camera pop filters of the removed items go with them
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("removed", id);
	r.set("canvases", std::move(cvs));
	return r;
}

json::Value Studio::scene_activate(const std::string &id, const std::string &cv)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value cvs = json::Value::array();
	for (Scene *s : scenes_named(id, cv)) {
		Canvas *c = canvas(s->canvas);
		const bool changed = c->active != s->id;
		set_channel(*c, s, true);
		cvs.push(c->id);
		hlog::info("scene activated: %s on %s", id.c_str(), c->id.c_str());
		if (!c->vc && changed) {
			// MU2: the music follows the main canvas. The bed fades out until the scene changes and in after it: a fade
			// splits its duration, a stinger turns at its switch point, a cut (or a type with no duration) is short.
			uint32_t out = scene_music::kCutFadeMs / 2, in = scene_music::kCutFadeMs - out;
			if (c->tr_type == "stinger" && c->st_point > 0)
				out = in = c->st_point;
			else if (c->tr_type != "cut" && c->tr_ms > 0)
				out = c->tr_ms / 2, in = c->tr_ms - c->tr_ms / 2;
			music_cue(s->id, out, in);
		}
	}
	json::Value r = json::Value::object();
	r.set("canvas", cvs.as_array().front()); // day-1 field: the first canvas
	r.set("canvases", std::move(cvs));
	r.set("active", id);
	return r;
}

json::Value Studio::layers_list(const std::string &id, const std::string &cv) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const Scene *s = const_cast<Studio *>(this)->one_scene(id, cv);
	json::Value a = json::Value::array();
	for (auto &l : s->layers)
		a.push(layer_json(*s, l));
	json::Value r = json::Value::object();
	r.set("scene", s->id);
	r.set("canvas", s->canvas);
	r.set("layers", std::move(a)); // bottom to top
	return r;
}

json::Value Studio::layer_add(const std::string &sid, const std::string &cv, const json::Value &def, int64_t index)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	Scene *s = one_scene(sid, cv);
	if (s->layers.size() >= 64)
		throw Error(rpc::CONFLICT, "scene has 64 layers");
	Layer l = make_layer(*s, def);
	size_t at = index < 0 || (size_t)index > s->layers.size() ? s->layers.size() : (size_t)index;
	s->layers.insert(s->layers.begin() + (ptrdiff_t)at, std::move(l));
	apply_order(*s);
	campop_neon_sync(); // D491 review fix: a new camera or game item gets its camera pop filter
	dirty_ = true;
	return layers_list(sid, s->canvas);
}

json::Value Studio::layer_remove(const std::string &sid, const std::string &cv, const std::string &lid)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value done = json::Value::array();
	for (Scene *s : scenes_named(sid, cv)) {
		auto it = std::find_if(s->layers.begin(), s->layers.end(), [&](const Layer &l) { return l.id == lid; });
		if (it == s->layers.end())
			continue;
		destroy_layer(*it);
		s->layers.erase(it);
		done.push(s->canvas);
	}
	if (done.size() == 0)
		throw Error(rpc::INVALID_PARAMS, "no such layer");
	campop_neon_sync(); // D491 review fix: the camera pop filters of a removed item go with it
	dirty_ = true;
	if (done.size() == 1)
		return layers_list(sid, done.as_array().front().as_string());
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("removed", true);
	r.set("canvases", std::move(done));
	return r;
}

json::Value Studio::layer_set_visible(const std::string &sid, const std::string &cv, const std::string &lid, bool visible)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value done = json::Value::array();
	for (Scene *s : scenes_named(sid, cv))
		for (auto &l : s->layers)
			if (l.id == lid) {
				l.visible = visible;
				obs_sceneitem_set_visible(l.item, item_shown(l)); // D487: a camera pop may keep it hidden
				done.push(s->canvas);
			}
	if (done.size() == 0)
		throw Error(rpc::INVALID_PARAMS, "no such layer");
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("visible", visible);
	r.set("canvases", std::move(done));
	return r;
}

json::Value Studio::layer_set_locked(const std::string &sid, const std::string &cv, const std::string &lid, bool locked)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value done = json::Value::array();
	for (Scene *s : scenes_named(sid, cv))
		for (auto &l : s->layers)
			if (l.id == lid) {
				l.locked = locked;
				done.push(s->canvas);
			}
	if (done.size() == 0)
		throw Error(rpc::INVALID_PARAMS, "no such layer");
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("locked", locked);
	r.set("canvases", std::move(done));
	return r;
}

// Inspector edit (P5a, 2026-11-06): merges `patch` (any of x, y, width, height, rotation, crop{left,top,right,bottom},
// canvas pixels / degrees / source pixels) into the project v1 placement of every item of layer `lid` and applies it.
// The whole patch is checked before anything changes; width/height stay >= 1 (hide a layer with setVisible instead).
// Host test-format layers (no project placement) are refused. In memory only, like setVisible/move (dirty).
// Interactive lock guards live in Preview (preview_items skips l.locked), Inspector, and EditOps nudge so server Undo
// (Ctrl+Z via layers.setPlacement) still works if a layer is locked after moving it.
json::Value Studio::layer_set_placement(const std::string &sid, const std::string &cv, const std::string &lid,
					const json::Value &patch)
{
	const std::string what = "placement";
	if (!patch.is_object() || patch.size() == 0)
		throw Error(rpc::INVALID_PARAMS, "placement: give at least one of x, y, width, height, rotation, crop");
	only_keys(patch, {"x", "y", "width", "height", "rotation", "crop"}, what);
	for (const char *k : {"x", "y"})
		get_num(patch, k, 0, -16384, 16384, what);
	for (const char *k : {"width", "height"})
		get_num(patch, k, 1, 1, 16384, what);
	get_num(patch, "rotation", 0, -360, 360, what);
	const json::Value *crop = patch.find("crop");
	if (crop) {
		if (!crop->is_object())
			throw Error(rpc::INVALID_PARAMS, "placement: crop must be an object");
		only_keys(*crop, {"left", "top", "right", "bottom"}, "crop");
		for (const char *k : {"left", "top", "right", "bottom"})
			get_num(*crop, k, 0, 0, 16384, "crop");
	}
	std::lock_guard<std::recursive_mutex> lk(m_);
	std::vector<Layer *> targets;
	std::vector<Scene *> tscenes;
	std::vector<std::string> cvs;
	for (Scene *s : scenes_named(sid, cv))
		for (auto &l : s->layers)
			if (l.id == lid) {
				if (l.placement.is_null())
					throw Error(rpc::INVALID_PARAMS, "layer has no project placement");
				targets.push_back(&l);
				tscenes.push_back(s);
				cvs.push_back(s->canvas);
			}
	if (targets.empty())
		throw Error(rpc::INVALID_PARAMS, "no such layer");
	json::Value done = json::Value::array();
	json::Value last;
	for (size_t i = 0; i < targets.size(); i++) {
		Layer &l = *targets[i];
		json::Value merged = l.placement;
		for (auto &kv : patch.members()) {
			if (kv.first != "crop") {
				merged.set(kv.first, kv.second);
				continue;
			}
			json::Value c = json::Value::object();
			if (const json::Value *old = merged.find("crop"))
				if (old->is_object())
					c = *old;
			for (auto &ck : kv.second.members())
				c.set(ck.first, ck.second);
			auto clamp_pair = [&c](const json::Value &patch_crop, const char *ka, const char *kb, uint32_t lim) {
				if (lim == 0)
					return;
				const double max_sum = (double)(lim - 1);
				auto side = [&c](const char *k) {
					const json::Value *v = c.find(k);
					return v && v->is_number() ? std::max(0.0, v->as_double()) : 0.0;
				};
				double a = side(ka), b = side(kb);
				if (a + b <= max_sum)
					return;
				const bool pa = patch_crop.find(ka) != nullptr, pb = patch_crop.find(kb) != nullptr;
				if (pa && !pb) {
					b = std::min(b, max_sum);
					a = std::max(0.0, max_sum - b);
				} else if (pb && !pa) {
					a = std::min(a, max_sum);
					b = std::max(0.0, max_sum - a);
				} else {
					a = std::min(a, max_sum);
					b = std::min(b, std::max(0.0, max_sum - a));
				}
				c.set(ka, a);
				c.set(kb, b);
			};
			if (l.src && l.src->src) {
				clamp_pair(kv.second, "left", "right", obs_source_get_width(l.src->src));
				clamp_pair(kv.second, "top", "bottom", obs_source_get_height(l.src->src));
			}
			merged.set("crop", c);
		}
		const json::Value before = l.placement;
		l.placement = merged;
		// D515: a crop (or, with a shadow or glow, a size) change is the wrapper's own state. A wrapper other items show
		// is never changed for them: this item moves to a wrapper of its own first (the stage-and-commit swap, so no
		// frame shows a half-done change). A wrapper only this item shows just takes the new key.
		if (l.fx && !l.fx_key.empty()) {
			const std::string nk = fx_share_key(cvs[i], l, l.effects);
			if (nk != l.fx_key) {
				if (fx_users_locked(l.fx) > 1) {
					std::vector<Restage> todo{{tscenes[i], &l, l.effects, true}};
					try {
						restage_items_locked(todo);
					} catch (...) {
						l.placement = before;
						throw;
					}
				} else {
					l.fx_key = nk;
				}
			}
		}
		apply_placement(l);
		done.push(cvs[i]);
		last = merged;
	}
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("placement", last);
	r.set("canvases", std::move(done));
	return r;
}

// The stage-and-commit item swap (D260, studio.h Restage). Two steps, so the picture never shows a half-done change
// (Codex review D260):
//   stage:  per entry a new wrapper chain (or none) and a new scene item over it, added hidden and placed. A failure
//           on any entry removes every staged item: nothing visible has changed.
//   commit: per scene, inside one obs_scene_atomic_update (the renderer waits on the scene's lock): each new item takes
//           its old one's place in the order and its visibility, the old one is hidden. Then the hidden old items are
//           removed and their wrappers released. Nothing in the commit can fail.
void Studio::restage_items_locked(std::vector<Restage> &todo)
{
	std::vector<Layer> staged(todo.size());
	try {
		for (size_t i = 0; i < todo.size(); i++) {
			Restage &t = todo[i];
			Layer &st = staged[i];
			st = *t.l;
			st.item = nullptr;
			st.fx = nullptr;
			st.fx_key.clear();
			st.effects = t.effects;
			// D515: a wrapper made only for the camera pop (no effects) or asked private (share false) is never shared;
			// an edited chain gets a wrapper of its own or the one of another item with the same chain, never the old
			// shared one changed in place (the other scene's item keeps its look)
			if (t.wrap || !t.effects.empty())
				st.fx = fx_wrapper_locked(t.s->canvas, st, t.effects, "ujw:fx:" + t.s->canvas + ":" + t.l->id,
							  t.share && !t.effects.empty(), st.fx_key);
			// Added and hidden in one scene update: obs_scene_add makes a visible item, and a frame drawn between the add
			// and the hide would show the replacement at its default size over the old layer (Codex audit 2026-11-11).
			struct Add {
				obs_source_t *src;
				obs_sceneitem_t *item;
			} add{st.fx ? st.fx : st.src->src, nullptr};
			obs_scene_atomic_update(
				t.s->scene,
				[](void *p, obs_scene_t *scene) {
					auto *a = static_cast<Add *>(p);
					a->item = obs_scene_add(scene, a->src);
					if (a->item)
						obs_sceneitem_set_visible(a->item, false);
				},
				&add);
			st.item = add.item;
			if (!st.item)
				throw Error(rpc::INTERNAL, "scene add failed");
			apply_placement(st);
		}
	} catch (...) {
		for (auto &st : staged) {
			if (st.item)
				obs_sceneitem_remove(st.item);
			if (st.fx)
				obs_source_release(st.fx);
		}
		throw;
	}
	// D517 L4b: one scene update per scene for all its entries, so every layer of a scene swaps on the same frame (a
	// scene look on several layers never shows half the layers graded).
	struct Swap {
		std::vector<std::pair<obs_sceneitem_t *, obs_sceneitem_t *>> items; // old, new
		std::vector<bool> visible;                                          // per new item
		std::vector<obs_sceneitem_t *> order; // bottom to top, each old item just under its new one
	};
	std::vector<obs_sceneitem_t *> old_items;
	std::vector<obs_source_t *> old_fx;
	std::vector<bool> done(todo.size(), false);
	for (size_t i = 0; i < todo.size(); i++) {
		if (done[i])
			continue;
		Scene *sc = todo[i].s;
		std::map<const Layer *, size_t> here; // the entries of this scene
		for (size_t j = i; j < todo.size(); j++)
			if (todo[j].s == sc && !done[j]) {
				here[todo[j].l] = j;
				done[j] = true;
			}
		Swap sw;
		std::vector<bool> model_visible(todo.size(), false);
		for (auto &[l, j] : here) {
			model_visible[j] = staged[j].visible && l->visible;
			sw.items.push_back({l->item, staged[j].item});
			sw.visible.push_back(model_visible[j] && !campop_hides(l->id)); // D487: a camera pop may hide it
		}
		for (auto &x : sc->layers) {
			auto it = here.find(&x);
			if (it == here.end()) {
				sw.order.push_back(x.item);
				continue;
			}
			sw.order.push_back(x.item);
			sw.order.push_back(staged[it->second].item);
		}
		obs_scene_atomic_update(
			sc->scene,
			[](void *p, obs_scene_t *scene) {
				auto *w = static_cast<Swap *>(p);
				obs_scene_reorder_items(scene, w->order.data(), w->order.size());
				for (size_t k = 0; k < w->items.size(); k++) {
					obs_sceneitem_set_visible(w->items[k].first, false);
					obs_sceneitem_set_visible(w->items[k].second, w->visible[k]);
				}
			},
			&sw);
		for (auto &[lc, j] : here) {
			Layer &l = *todo[j].l;
			old_items.push_back(l.item);
			old_fx.push_back(l.fx);
			l.item = staged[j].item;
			l.fx = staged[j].fx;
			l.fx_key = staged[j].fx_key;
			l.effects = todo[j].effects;
			l.visible = model_visible[j];
		}
	}
	for (obs_sceneitem_t *it : old_items)
		obs_sceneitem_remove(it);
	for (obs_source_t *f : old_fx)
		if (f)
			obs_source_release(f);
}

// Effect editor (D260): replaces the effects of layer `lid` in scene `sid` on every canvas (effects belong to the
// layer, not to a placement). Two steps, so the picture never shows a half-done change (Codex review D260):
//   stage:  per canvas a new wrapper chain (or none) and a new scene item over it, added hidden and placed. A failure
//           on any canvas removes every staged item: nothing visible has changed.
//   commit: per scene, inside obs_scene_atomic_update (the renderer waits on the scene's lock): the new item takes the
//           old one's place in the order and its visibility, the old one is hidden. Then the hidden old items are
//           removed and their wrappers released. Nothing in the commit can fail.
// The list is checked first (model.cpp). Project v1 layers only. In memory only (dirty), like setPlacement: the studio
// UI server saves it into the project file.
// m_ held. Adds the restage entries for layer `lid` of scene `sid` (one per canvas) with effects fxs; throws (nothing
// changed) for an unknown layer or one without a project placement.
void Studio::effects_todo_locked(const std::string &sid, const std::string &lid, const std::vector<model::Effect> &fxs,
				 std::vector<Restage> &todo)
{
	const CamPopWant cw = campop_want();
	const size_t before = todo.size();
	for (Scene *s : scenes_named(sid, ""))
		for (auto &l : s->layers)
			if (l.id == lid) {
				if (l.placement.is_null())
					throw Error(rpc::INVALID_PARAMS, "layer has no project placement");
				// D491: a camera pop neon or spotlight dim target keeps a wrapper of its own with no effects too.
				// D515: a camera pop target never shares its wrapper (the pop filters are per item).
				const bool pop = campop_neon_target(l, fxs, cw) || campop_dim_target(*s, l, cw) ||
						 campop_tilt_target(l, cw) || campop_freeze_target(*s, l, cw);
				todo.push_back({s, &l, fxs, !fxs.empty() || campop_neon_target(l, fxs, cw) || campop_dim_target(*s, l, cw), !pop});
			}
	if (todo.size() == before)
		throw Error(rpc::INVALID_PARAMS, "no such layer");
}

json::Value Studio::layer_set_effects(const std::string &sid, const std::string &lid, const json::Value &effects)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	// lut / imageMask files (D291) resolve against the bases of the last load; a missing file refuses the list
	const std::vector<model::Effect> fxs = model::parse_effects(&effects, "layer " + lid, &last_opts_.bases);
	std::vector<Restage> todo;
	effects_todo_locked(sid, lid, fxs, todo);
	restage_items_locked(todo);
	json::Value done = json::Value::array();
	for (auto &t : todo)
		done.push(t.s->canvas);
	campop_neon_sync(); // D491: the new wrapper is the item's source now; the camera pop glow moves to it
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layer", lid);
	r.set("effects", model::effects_json(fxs));
	r.set("canvases", std::move(done));
	return r;
}

// D517 L4b: layer_set_effects for several layers of one scene in one step (a scene look). Every list is checked and
// every layer found before anything is built; then one stage for all of them and one commit per canvas, so all the
// layers change on the same frame, or (any refusal, any failed build) none does and the error is returned.
json::Value Studio::layers_set_effects_many(const std::string &sid, const json::Value &items)
{
	if (!items.is_array() || items.size() == 0 || items.size() > kMaxEffectsMany)
		throw Error(rpc::INVALID_PARAMS, "items must be a list of 1 to " + std::to_string(kMaxEffectsMany) + " layers");
	std::lock_guard<std::recursive_mutex> lk(m_);
	std::vector<std::string> ids;
	std::vector<std::vector<model::Effect>> lists;
	for (size_t i = 0; i < items.size(); i++) {
		const json::Value &it = items.as_array()[i];
		const std::string w = "items[" + std::to_string(i) + "]";
		if (!it.is_object())
			throw Error(rpc::INVALID_PARAMS, w + " must be {layer, effects}");
		for (auto &[k, v] : it.members())
			if (k != "layer" && k != "effects")
				throw Error(rpc::INVALID_PARAMS, w + ": unknown key");
		const json::Value *lv = it.find("layer"), *ev = it.find("effects");
		if (!lv || !lv->is_string() || lv->as_string().empty() || lv->as_string().size() > 64)
			throw Error(rpc::INVALID_PARAMS, w + ".layer must be a layer id");
		if (!ev || !ev->is_array())
			throw Error(rpc::INVALID_PARAMS, w + ".effects must be a list");
		const std::string &lid = lv->as_string();
		if (std::find(ids.begin(), ids.end(), lid) != ids.end())
			throw Error(rpc::INVALID_PARAMS, w + ": layer " + lid + " is listed twice");
		ids.push_back(lid);
		// lut / imageMask files (D291) resolve against the bases of the last load; a missing file refuses the call
		lists.push_back(model::parse_effects(ev, "layer " + lid, &last_opts_.bases));
	}
	std::vector<Restage> todo;
	for (size_t i = 0; i < ids.size(); i++) {
		try {
			effects_todo_locked(sid, ids[i], lists[i], todo);
		} catch (const Error &e) {
			throw Error(e.code, std::string(e.what()) + ": " + ids[i], e.http);
		}
	}
	restage_items_locked(todo);
	campop_neon_sync(); // D491: the new wrappers are the items' sources now; the camera pop glow moves to them
	dirty_ = true;
	json::Value layers = json::Value::array();
	for (size_t i = 0; i < ids.size(); i++) {
		json::Value l = json::Value::object();
		l.set("layer", ids[i]);
		l.set("effects", model::effects_json(lists[i]));
		json::Value cv = json::Value::array();
		for (auto &t : todo)
			if (t.l->id == ids[i])
				cv.push(t.s->canvas);
		l.set("canvases", std::move(cv));
		layers.push(std::move(l));
	}
	json::Value r = json::Value::object();
	r.set("scene", sid);
	r.set("layers", std::move(layers));
	return r;
}

bool Studio::preview_items(const std::string &cv, std::string &sid, std::vector<pedit::Item> &top_first, bool wait) const
{
	// wait = false (the preview window thread, 2026-11-26): never block on the model lock. That thread owns child
	// windows of the studio window in another process, so Windows joins both threads' input queues; while it waits
	// here (a project load, a layer add, a browser source being made) every click and key in the studio stalls too.
	// A busy model answers "busy" and the caller tries again on its next tick.
	std::unique_lock<std::recursive_mutex> lk(m_, std::defer_lock);
	top_first.clear();
	sid.clear();
	if (wait)
		lk.lock();
	else if (test_preview_busy_.load() || !lk.try_lock()) {
		sid = "busy";
		return false;
	}
	const Canvas *c = canvas(cv);
	if (!c || c->active.empty() || format_ == TEST_FORMAT)
		return false;
	const Scene *s = scene(c->active, cv);
	if (!s)
		return false;
	sid = s->id;
	for (auto it = s->layers.rbegin(); it != s->layers.rend(); ++it) {
		const Layer &l = *it;
		// Use l.visible (the eye) instead of obs_sceneitem_visible so Camera Pop layers stay selectable at rest (D487).
		if (l.locked || l.placement.is_null() || !l.item || !l.visible)
			continue;
		const json::Value &p = l.placement;
		auto num = [&p](const char *k) {
			const json::Value *v = p.find(k);
			return v && v->is_number() ? v->as_double() : 0.0;
		};
		pedit::Item item;
		item.id = l.id;
		item.r.x = num("x");
		item.r.y = num("y");
		item.r.w = num("width");
		item.r.h = num("height");
		item.r.rot = num("rotation");
		if (const json::Value *cr = p.find("crop"); cr && cr->is_object()) {
			auto side = [cr](const char *k) {
				const json::Value *v = cr->find(k);
				return v && v->is_number() ? v->as_double() : 0.0;
			};
			item.r.cl = side("left");
			item.r.ct = side("top");
			item.r.cr = side("right");
			item.r.cb = side("bottom");
		}
		if (l.src && l.src->src) { // the crop gesture needs the source size (D256); 0 x 0 (not loaded yet): none
			item.r.sw = obs_source_get_width(l.src->src);
			item.r.sh = obs_source_get_height(l.src->src);
		}
		if (item.r.w <= 0 || item.r.h <= 0)
			continue;
		// A browser page covering (nearly) the whole canvas (or full V width at 16:9 origin fit) is a transparent
		// effect / atmosphere layer: a click goes through it to the layers below (D233). Editable from inspector.
		const char *sid_type = l.src && l.src->src ? obs_source_get_id(l.src->src) : nullptr;
		const bool full_canvas_browser = c->w > 0 && c->h > 0 &&
		    (item.r.w * item.r.h >= 0.9 * (double)c->w * (double)c->h ||
		     (c->h > c->w && item.r.sw > 0 && item.r.sh > 0 && item.r.sw > item.r.sh &&
		      std::fabs(item.r.x) < 1.0 && std::fabs(item.r.y) < 1.0 && item.r.w >= 0.95 * (double)c->w &&
		      item.r.h >= 0.9 * ((double)c->w * (double)item.r.sh / (double)item.r.sw)));
		if (sid_type && strcmp(sid_type, "browser_source") == 0 && full_canvas_browser)
			continue;
		top_first.push_back(std::move(item));
	}
	return true;
}

std::vector<Studio::LayerRef> Studio::hide_browser_layers()
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	std::vector<LayerRef> hid;
	for (auto &s : scenes_)
		for (auto &l : s.layers) {
			if (!l.item || !l.visible || !l.src || !l.src->src)
				continue;
			const char *id = obs_source_get_id(l.src->src);
			if (!id || strcmp(id, "browser_source") != 0)
				continue;
			obs_sceneitem_set_visible(l.item, false);
			l.visible = false;
			hid.push_back({s.canvas, s.id, l.id});
		}
	if (!hid.empty())
		dirty_ = true;
	return hid;
}

size_t Studio::restore_layers(const std::vector<LayerRef> &refs)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	size_t n = 0;
	for (auto &r : refs)
		for (auto &s : scenes_)
			if (s.id == r.scene && s.canvas == r.canvas)
				for (auto &l : s.layers)
					if (l.id == r.layer && l.item && !l.visible) {
						obs_sceneitem_set_visible(l.item, true);
						l.visible = true;
						n++;
					}
	if (n)
		dirty_ = true;
	return n;
}

json::Value Studio::layer_move(const std::string &sid, const std::string &cv, const std::string &lid, int64_t index,
			       const std::string &dir)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (!dir.empty() && dir != "up" && dir != "down" && dir != "top" && dir != "bottom")
		throw Error(rpc::INVALID_PARAMS, "direction must be up, down, top or bottom");
	json::Value done = json::Value::array();
	for (Scene *s : scenes_named(sid, cv)) {
		auto it = std::find_if(s->layers.begin(), s->layers.end(), [&](const Layer &l) { return l.id == lid; });
		if (it == s->layers.end())
			continue;
		int64_t from = it - s->layers.begin(), n = (int64_t)s->layers.size(), to = from;
		if (dir == "up")
			to = std::min(n - 1, from + 1);
		else if (dir == "down")
			to = std::max<int64_t>(0, from - 1);
		else if (dir == "top")
			to = n - 1;
		else if (dir == "bottom")
			to = 0;
		else
			to = std::clamp<int64_t>(index, 0, n - 1);
		Layer l = std::move(*it);
		s->layers.erase(it);
		s->layers.insert(s->layers.begin() + (ptrdiff_t)to, std::move(l));
		apply_order(*s);
		done.push(s->canvas);
	}
	if (done.size() == 0)
		throw Error(rpc::INVALID_PARAMS, "no such layer");
	dirty_ = true;
	if (done.size() == 1)
		return layers_list(sid, done.as_array().front().as_string());
	json::Value r = json::Value::object();
	r.set("scene", sid);
	json::Value per = json::Value::array();
	for (auto &c : done.as_array())
		per.push(layers_list(sid, c.as_string()));
	r.set("canvases", std::move(per));
	return r;
}

// Mixer ids: "<scene>/<layer>" for a layer's source (the first item that shows it), "audio:<id>" for a project
// audio device source.
std::shared_ptr<Studio::Src> Studio::find_audio(const std::string &id)
{
	if (id.rfind("audio:", 0) == 0) {
		for (auto &g : globals_)
			if (g.src->audio_id == id.substr(6))
				return g.src;
		throw Error(rpc::INVALID_PARAMS, "no such audio source");
	}
	size_t slash = id.find('/');
	if (slash == std::string::npos)
		throw Error(rpc::INVALID_PARAMS, "mixer id is <scene>/<layer> or audio:<id>");
	for (Scene *s : scenes_named(id.substr(0, slash), "")) {
		for (auto &l : s->layers) {
			if (l.id == id.substr(slash + 1)) {
				if (!l.src || !l.src->meter)
					throw Error(rpc::INVALID_PARAMS, "layer has no audio");
				return l.src;
			}
		}
	}
	throw Error(rpc::INVALID_PARAMS, "no such layer");
}

obs_source_t *Studio::layer_source_ref(const std::string &layer_id, std::string &type) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	bool found = false;
	for (auto &s : scenes_)
		for (auto &l : s.layers) {
			if (l.id != layer_id)
				continue;
			found = true;
			if (!l.src || !l.src->src)
				continue;
			// The shared source (a duplicate's points at its target's); never the layer's private effects wrapper,
			// so placement crop, effects and anything composed above the layer never reach the caller.
			if (!(obs_source_get_output_flags(l.src->src) & OBS_SOURCE_VIDEO))
				throw Error(rpc::INVALID_PARAMS, "layer has no video");
			type = l.type;
			obs_source_t *ref = obs_source_get_ref(l.src->src);
			if (!ref)
				throw Error(rpc::UNAVAILABLE, "layer source is being removed");
			return ref;
		}
	throw Error(rpc::INVALID_PARAMS, found ? "layer has no source" : "no such layer");
}

obs_source_t *Studio::game_source_ref(std::string &layer, std::string &why) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	bool waiting = true;
	return game_source_locked(layer, waiting, why);
}

int Studio::game_source_try(obs_source_t *&ref, std::string &layer, bool &waiting, std::string &why) const
{
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock);
	if (!lk.owns_lock())
		return -1;
	ref = game_source_locked(layer, waiting, why);
	return ref ? 1 : 0;
}

obs_source_t *Studio::game_source_locked(std::string &layer, bool &waiting, std::string &why) const
{
	if (format_ != "project-v1") {
		why = "the loaded project is not a project v1 document (no capture card is known)";
		return nullptr;
	}
	for (int pass = 0; pass < 2; pass++) // H canvas scenes first, then the others
		for (auto &s : scenes_) {
			if ((pass == 0) != (s.canvas == "H"))
				continue;
			for (auto &l : s.layers) {
				if (!l.dup_of.empty() || !l.src || !l.src->src || l.src->device.empty())
					continue;
				const json::Value *spec = model_device(l.src->device);
				const json::Value *kind = spec ? spec->find("kind") : nullptr;
				if (!kind || !kind->is_string() || kind->as_string() != "capture-card")
					continue;
				if (!(obs_source_get_output_flags(l.src->src) & OBS_SOURCE_VIDEO))
					continue;
				obs_source_t *ref = obs_source_get_ref(l.src->src);
				if (!ref)
					continue;
				layer = l.src->owner;
				waiting = l.src->waiting;
				return ref;
			}
		}
	why = "the project has no capture card layer";
	return nullptr;
}

int Studio::audio_peak_db(const std::string &audio_id, float &peak_db) const
{
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock);
	if (!lk.owns_lock())
		return -1;
	if (audio_id.empty())
		return 0;
	for (auto &g : globals_)
		if (g.src && g.src->meter && g.src->audio_id == audio_id) {
			peak_db = g.src->meter->peak;
			return 1;
		}
	for (auto &s : scenes_)
		for (auto &l : s.layers)
			if (l.src && l.src->meter && l.src->audio_id == audio_id) {
				peak_db = l.src->meter->peak;
				return 1;
			}
	return 0;
}

// ---- audio health (D297 proposed). Device audio globals only: a layer's audio (capture card dshow, media) is
// reported in mixer.list (receiving, lastDataMs) but never recreated here.
namespace {
constexpr size_t kAudioEvents = 32;

// A device audio global (microphone / audio output / the test device type); AU1 app sound and playback are not.
bool device_global(obs_source_t *s)
{
	const char *id = obs_source_get_id(s);
	return id && (!strcmp(id, platids::kMic) || !strcmp(id, platids::kSpeaker) || !strcmp(id, "ujw_test_audio"));
}

int64_t ms_since(uint64_t now, uint64_t then)
{
	return then && now > then ? (int64_t)((now - then) / 1000000) : 0;
}
} // namespace

void Studio::set_audio_health(const AudioHealthCfg &c)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	health_ = c;
}

// state: ok (a packet within no_data_ms), starting (none yet, still inside the start-up grace), missing, inactive
// (not on any output), unknown (no_data_ms not configured). last_ms: ms since the newest packet, -1 = never.
std::string Studio::audio_state(const Global &g, uint64_t now, int64_t &last_ms) const
{
	const uint64_t last = g.src->meter ? g.src->meter->last_ns.load() : 0;
	last_ms = last ? ms_since(now, last) : -1;
	if (!obs_source_active(g.src->src))
		return "inactive";
	if (!health_.no_data_ms)
		return "unknown";
	const uint64_t ref = std::max(last, g.src->created_ns);
	if (ms_since(now, ref) < (int64_t)health_.no_data_ms)
		return last ? "ok" : "starting";
	return "missing";
}

void Studio::audio_event(const char *kind, const Global &g, const std::string &text)
{
	json::Value e = json::Value::object();
	e.set("seq", ++audio_seq_);
	e.set("at", hlog::utc_now());
	e.set("kind", kind);
	e.set("id", "audio:" + g.src->audio_id);
	e.set("name", g.src->audio_name);
	e.set("text", text);
	audio_events_.push_back(std::move(e));
	if (audio_events_.size() > kAudioEvents)
		audio_events_.erase(audio_events_.begin());
}

bool Studio::recreate_global(Global &g)
{
	auto old = g.src;
	obs_source_t *o = old->src;
	const std::string type = obs_source_get_id(o), name = obs_source_get_name(o);
	obs_data_t *st = obs_source_get_settings(o);
	obs_source_t *n = obs_source_create(type.c_str(), (name + ":new").c_str(), st, nullptr);
	obs_data_release(st);
	// libobs returns a source even when the plugin's create failed (it keeps the user's data); such a source has no
	// plugin data and never sends anything. win-wasapi's create fails e.g. when CoCreateInstance does.
	if (!n || !obs_obj_get_data(n)) {
		hlog::error("audio watchdog: could not create a new %s for %s (the plugin could not start it); the old source "
			    "stays", type.c_str(), name.c_str());
		if (n)
			obs_source_release(n);
		return false;
	}
	// Source-level settings the project or the user may have set on the old one (they are not in its settings).
	obs_source_set_volume(n, obs_source_get_volume(o));
	obs_source_set_muted(n, obs_source_muted(o));
	obs_source_set_audio_mixers(n, obs_source_get_audio_mixers(o));
	obs_source_set_sync_offset(n, obs_source_get_sync_offset(o));
	obs_source_set_balance_value(n, obs_source_get_balance_value(o));
	obs_source_set_flags(n, obs_source_get_flags(o)); // e.g. OBS_SOURCE_FLAG_FORCE_MONO
	obs_source_copy_filters(n, o);                    // e.g. noise suppression on the mic; same names, enabled state
	voice_reattach(n, old->audio_id);                  // D458: the copied voice, checked against the last choice
	audio_tools::unbind_duck(n, "");                   // AU3: its copied duck waits switched off until refresh_ducks binds it
	unbind_ducks(name);                                // AU3: strips ducking under the old one let go of it before it is parked
	const enum obs_monitoring_type mon = obs_source_get_monitoring_type(o);
	// Park the old source: off its channel, out of every track, monitoring off, renamed. It is not released here:
	// destroying a WASAPI source whose work queue died never returns and would block libobs's destruction thread.
	obs_set_output_source(g.channel, nullptr);
	obs_source_set_monitoring_type(o, OBS_MONITORING_TYPE_NONE);
	obs_source_set_audio_mixers(o, 0);
	obs_source_set_muted(o, true);
	obs_source_set_name(o, (name + ":stale-" + std::to_string(parked_.size() + 1)).c_str());
	old->meter.reset();
	parked_.push_back(old);
	obs_source_set_name(n, name.c_str());
	auto w = wrap(n, "");
	w->audio_id = old->audio_id;
	w->audio_name = old->audio_name;
	obs_source_set_monitoring_type(n, mon);
	obs_set_output_source(g.channel, n);
	g.src = w;
	refresh_ducks(); // AU3: strips ducking under it bind the new source (the old one is parked, silent)
	return true;
}

void Studio::audio_watch_tick()
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (!health_.no_data_ms)
		return;
	const uint64_t now = os_gettime_ns();
	for (auto &g : globals_) {
		if (!device_global(g.src->src))
			continue; // AU1 app sound / playback: silence is normal there, never a dead device
		int64_t last_ms = 0;
		const std::string state = audio_state(g, now, last_ms);
		if (state == "ok") {
			if (g.missing) {
				hlog::info("audio watchdog: %s audio is back (source %s)", g.src->audio_name.c_str(),
					   obs_source_get_name(g.src->src));
				audio_event("recovered", g, g.src->audio_name + " audio is back");
			}
			g.missing = g.gave_up = false;
			// D452 (2026-11-28 stream): a capture card that drops now and then must not use up its restarts for the whole
			// run. Once the source has been ok without a break for steady_reset_ms its restart count starts again. The
			// parked limit (max_parked, per process) still bounds the run.
			if (!g.ok_since_ns)
				g.ok_since_ns = now;
			if (g.recreates && health_.steady_reset_ms &&
			    ms_since(now, g.ok_since_ns) >= (int64_t)health_.steady_reset_ms) {
				hlog::info("audio watchdog: %s audio steady for %u ms; restart count reset (was %u)",
					   g.src->audio_name.c_str(), health_.steady_reset_ms, g.recreates);
				audio_event("steady", g, g.src->audio_name + " audio steady again; restarts available again");
				g.recreates = 0;
				g.attempt_ns = 0;
			}
			continue;
		}
		g.ok_since_ns = 0;
		// "starting" after a restart: the new source has not sent a packet yet. It stays missing (audio_health) and
		// is not restarted again inside its start-up grace.
		if (state != "missing")
			continue;
		const std::string what = g.src->audio_name + " audio missing";
		if (!g.missing) {
			g.missing = true;
			hlog::warn("audio watchdog: %s: no audio data for %lld ms (source %s, last packet %s)", what.c_str(),
				   (long long)ms_since(now, std::max(g.src->meter ? g.src->meter->last_ns.load() : 0, g.src->created_ns)),
				   obs_source_get_name(g.src->src), last_ms < 0 ? "never" : (std::to_string(last_ms) + " ms ago").c_str());
			audio_event("missing", g, what);
		}
		if (!health_.recreate || g.gave_up)
			continue;
		if (g.attempt_ns && ms_since(now, g.attempt_ns) < (int64_t)health_.no_data_ms)
			continue; // one attempt per no_data_ms (a failed create leaves the old source, still missing)
		if (parked_full()) {
			g.gave_up = true;
			hlog::error("audio watchdog: %s; %zu replaced sources are parked (limit %u for this run): not restarting "
				    "any more; restart Ujwalam after the stream", what.c_str(), parked_.size(), health_.max_parked);
			audio_event("gave-up", g, what + ": too many restarts in this run; restart Ujwalam after the stream");
			continue;
		}
		if (g.recreates < health_.max_recreates) {
			const std::string old_name = obs_source_get_name(g.src->src);
			g.attempt_ns = now;
			g.recreates++;
			const std::string attempt = std::to_string(g.recreates) + " of " + std::to_string(health_.max_recreates);
			if (recreate_global(g)) {
				hlog::warn("audio watchdog: recreated %s (%s, attempt %s; the old source is parked)", old_name.c_str(),
					   obs_source_get_id(g.src->src), attempt.c_str());
				audio_event("recreated", g, what + ": restarted the source (attempt " + attempt + ")");
			} else {
				audio_event("recreate-failed", g, what + ": the restart failed (attempt " + attempt + ")");
			}
		} else {
			g.gave_up = true;
			hlog::error("audio watchdog: %s after %u restarts; not trying again until the project is loaded again",
				    what.c_str(), g.recreates);
			audio_event("gave-up", g, what + ": restarts did not help; check the device");
		}
	}
}

json::Value Studio::audio_health() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const uint64_t now = os_gettime_ns();
	json::Value srcs = json::Value::array(), warns = json::Value::array();
	bool ok = true;
	for (auto &g : globals_) {
		if (!device_global(g.src->src))
			continue; // AU1 app sound / playback: not a device
		int64_t last_ms = 0;
		std::string state = audio_state(g, now, last_ms);
		if (state == "starting" && g.missing)
			state = "missing"; // restarted, but the new source has delivered nothing yet: not recovered
		json::Value o = json::Value::object();
		o.set("id", "audio:" + g.src->audio_id);
		o.set("audioSource", g.src->audio_id);
		o.set("name", g.src->audio_name);
		o.set("type", obs_source_get_id(g.src->src));
		o.set("state", state);
		o.set("receiving", state == "unknown" || state == "inactive" ? json::Value() : json::Value(state == "ok"));
		o.set("lastDataMs", last_ms < 0 ? json::Value() : json::Value(last_ms));
		o.set("recreates", (uint64_t)g.recreates);
		if (state == "missing") {
			ok = false;
			warns.push(g.src->audio_name + " audio missing");
		}
		srcs.push(std::move(o));
	}
	json::Value r = json::Value::object();
	r.set("ok", ok);
	r.set("sources", std::move(srcs));
	r.set("warnings", std::move(warns));
	json::Value w = json::Value::object();
	w.set("noDataMs", health_.no_data_ms ? json::Value((uint64_t)health_.no_data_ms) : json::Value());
	w.set("recreate", health_.recreate);
	w.set("maxRecreates", (uint64_t)health_.max_recreates);
	w.set("parked", (uint64_t)parked_.size());
	w.set("maxParked", (uint64_t)health_.max_parked);
	w.set("parkedFull", parked_full());
	w.set("steadyResetMs", (uint64_t)health_.steady_reset_ms);
	r.set("watchdog", std::move(w));
	r.set("seq", audio_seq_);
	json::Value ev = json::Value::array();
	for (auto &e : audio_events_)
		ev.push(e);
	r.set("events", std::move(ev));
	return r;
}

json::Value Studio::test_audio_add(const std::string &id, const std::string &name)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	for (auto &g : globals_)
		if (g.src->audio_id == id)
			throw Error(rpc::CONFLICT, "audio source exists");
	uint32_t channel = 1;
	for (auto &g : globals_)
		channel = std::max(channel, g.channel + 1);
	if (channel >= MAX_CHANNELS)
		throw Error(rpc::CONFLICT, "no free output channel");
	obs_source_t *src = obs_source_create("ujw_test_audio", ("ujw:audio:" + id).c_str(), nullptr, nullptr);
	if (!src)
		throw Error(rpc::INTERNAL, "ujw_test_audio is not registered (--test-hooks)");
	auto w = wrap(src, "");
	w->audio_id = id;
	w->audio_name = name;
	obs_set_output_source(channel, src);
	globals_.push_back({w, channel});
	return audio_health();
}

json::Value Studio::test_audio_stall(const std::string &id, bool stall)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	for (auto &g : globals_)
		if (g.src->audio_id == id) {
			obs_data_t *d = obs_data_create();
			obs_data_set_bool(d, "stall", stall);
			obs_source_update(g.src->src, d);
			obs_data_release(d);
			json::Value r = json::Value::object();
			r.set("id", "audio:" + id);
			r.set("stall", stall);
			r.set("source", obs_source_get_name(g.src->src));
			return r;
		}
	throw Error(rpc::INVALID_PARAMS, "no such audio source");
}

json::Value Studio::test_audio_hang_destroy(const std::string &id)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	for (auto &g : globals_)
		if (g.src->audio_id == id) {
			if (strcmp(obs_source_get_id(g.src->src), "ujw_test_audio") != 0)
				throw Error(rpc::CONFLICT, "not a test audio source");
			obs_data_t *d = obs_data_create();
			obs_data_set_bool(d, "hangDestroy", true);
			obs_source_update(g.src->src, d);
			obs_data_release(d);
			json::Value r = json::Value::object();
			r.set("id", "audio:" + id);
			r.set("hangDestroy", true);
			r.set("source", obs_source_get_name(g.src->src));
			return r;
		}
	throw Error(rpc::INVALID_PARAMS, "no such audio source");
}

json::Value Studio::test_audio_config(const std::string &id, const json::Value &set)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	for (auto &g : globals_) {
		if (g.src->audio_id != id)
			continue;
		obs_source_t *s = g.src->src;
		if (const json::Value *v = set.find("syncOffsetMs"))
			obs_source_set_sync_offset(s, v->as_int() * 1000000);
		if (const json::Value *v = set.find("balance"))
			obs_source_set_balance_value(s, (float)v->as_double());
		if (const json::Value *v = set.find("forceMono")) {
			const uint32_t f = obs_source_get_flags(s);
			obs_source_set_flags(s, v->as_bool() ? (f | OBS_SOURCE_FLAG_FORCE_MONO) : (f & ~OBS_SOURCE_FLAG_FORCE_MONO));
		}
		if (const json::Value *v = set.find("gainFilterDb")) { // obs-filters "gain_filter", named "Gain"
			obs_data_t *d = obs_data_create();
			obs_data_set_double(d, "db", v->as_double());
			obs_source_t *f = obs_source_create_private("gain_filter", "Gain", d);
			obs_data_release(d);
			if (!f)
				throw Error(rpc::INTERNAL, "gain_filter is not available");
			obs_source_filter_add(s, f);
			obs_source_release(f);
		}
		json::Value r = json::Value::object();
		r.set("source", obs_source_get_name(s));
		r.set("syncOffsetMs", (int64_t)(obs_source_get_sync_offset(s) / 1000000));
		r.set("balance", (double)obs_source_get_balance_value(s));
		r.set("forceMono", (obs_source_get_flags(s) & OBS_SOURCE_FLAG_FORCE_MONO) != 0);
		json::Value fl = json::Value::array();
		obs_source_enum_filters(
			s,
			[](obs_source_t *, obs_source_t *f, void *p) {
				if (std::strcmp(obs_source_get_id(f), kAudioDropId) == 0)
					return; // D460: the host's own no-sound filter is not a user tool
				json::Value e = json::Value::object();
				e.set("name", obs_source_get_name(f));
				e.set("type", obs_source_get_id(f));
				obs_data_t *d = obs_source_get_settings(f);
				e.set("db", obs_data_get_double(d, "db"));
				obs_data_release(d);
				static_cast<json::Value *>(p)->push(std::move(e));
			},
			&fl);
		r.set("filters", std::move(fl));
		return r;
	}
	throw Error(rpc::INVALID_PARAMS, "no such audio source");
}

json::Value Studio::mixer_list() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const uint64_t now_ns = os_gettime_ns();
	json::Value a = json::Value::array();
	const auto tracks = project_tracks(model_doc_);
	auto entry = [&](const Src &src, const std::string &id, const std::string &scene, const std::string &layer,
			 const std::string &name, const std::string &cv) {
		json::Value o = json::Value::object();
		o.set("id", id);
		o.set("scene", scene.empty() ? json::Value() : json::Value(scene));
		o.set("layer", layer.empty() ? json::Value() : json::Value(layer));
		o.set("name", name);
		o.set("canvas", cv.empty() ? json::Value() : json::Value(cv));
		o.set("audioSource", src.audio_id.empty() ? json::Value() : json::Value(src.audio_id));
		float mul = obs_source_get_volume(src.src);
		o.set("volume", (double)mul);
		o.set("volumeDb", mul > 0 ? (double)obs_mul_to_db(mul) : json::Value());
		o.set("muted", obs_source_muted(src.src));
		// D460: a media layer's sound dropped before libobs mixing (no project audio source takes it)
		o.set("soundOff", sound_dropped(src.src));
		const uint32_t mix = obs_source_get_audio_mixers(src.src);
		o.set("mixers", mix);
		json::Value ts = json::Value::array(); // the mixers as project track ids
		for (size_t n = 0; n < tracks.size(); n++)
			if (mix & (1u << n))
				ts.push(tracks[n].first);
		o.set("tracks", std::move(ts));
		o.set("cue", obs_source_get_monitoring_type(src.src) != OBS_MONITORING_TYPE_NONE);
		o.set("playlist", audio_tools::playlist_status(src.src)); // AU1: null unless a folder playlist
		o.set("duck", audio_tools::duck_status(src.src));         // AU3: null without a duck tool
		// libobs holds back monitoring of a source with video until its frame is shown: CUE on such a source is late.
		o.set("cueDelayed", (obs_source_get_output_flags(src.src) & OBS_SOURCE_VIDEO) != 0);
		o.set("active", obs_source_active(src.src));
		// capture layers: is the device's own audio opened (only with a bound audio entry); null for other sources
		o.set("deviceAudio", capture_type(src.src) ? json::Value(capture_audio_on(src.src)) : json::Value());
		float pk = src.meter->held_peak(), mg = src.meter->magnitude;
		o.set("peakDb", std::isfinite(pk) ? json::Value((double)pk) : json::Value());
		o.set("magnitudeDb", std::isfinite(mg) ? json::Value((double)mg) : json::Value());
		// Readiness (D297 proposed): is the source delivering audio packets at all (silence counts; a dead device
		// sends none). null when no audioHealth.noDataMs is configured.
		const uint64_t last = src.meter->last_ns.load();
		o.set("lastDataMs", last ? json::Value(ms_since(now_ns, last)) : json::Value());
		o.set("receiving", health_.no_data_ms
					   ? json::Value(last != 0 && ms_since(now_ns, last) < (int64_t)health_.no_data_ms)
					   : json::Value());
		a.push(std::move(o));
	};
	each_mixer_src([&](const Src &src, const std::string &id, const Scene *s, const Layer *l) {
		entry(src, id, s ? s->id : "", l ? l->id : "", src.audio_name.empty() && l ? l->name : src.audio_name,
		      s ? s->canvas : "");
	});
	// A2 (2026-11-18): project device sounds that are not built (their device is missing or did not open) keep a row,
	// so the mixer says what it waits for instead of the strip vanishing.
	for (auto &[aid, did] : unbuilt_device_audio()) {
		const json::Value *spec = model_device(did);
		std::string name = aid;
		if (const json::Value *au = model_doc_.find("audio"))
			if (const json::Value *ss = au->find("sources"); ss && ss->is_array())
				for (auto &x : ss->as_array())
					if (const json::Value *i = x.find("id"); i && i->is_string() && i->as_string() == aid)
						if (const json::Value *n = x.find("name"); n && n->is_string() && !n->as_string().empty())
							name = n->as_string();
		json::Value o = json::Value::object();
		o.set("id", "audio:" + aid);
		o.set("scene", json::Value());
		o.set("layer", json::Value());
		o.set("name", name);
		o.set("canvas", json::Value());
		o.set("audioSource", aid);
		o.set("waiting", true);
		o.set("message", spec ? devices::waiting_message(*spec, "") : std::string("Waiting for its device."));
		o.set("active", false);
		o.set("peakDb", json::Value());
		o.set("magnitudeDb", json::Value());
		a.push(std::move(o));
	}
	json::Value r = json::Value::object();
	r.set("sources", std::move(a));
	json::Value tl = json::Value::array();
	for (auto &t : tracks) {
		json::Value o = json::Value::object();
		o.set("id", t.first);
		o.set("name", t.second);
		tl.push(std::move(o));
	}
	r.set("tracks", std::move(tl));
	return r;
}

// Project audio sources first (named by their project name, e.g. "Mic", "Game"), device sources before layer audio; then
// layer sources with audio but no audio.sources entry (mixers 0: metered, not in any track). Each source once.
void Studio::each_mixer_src(const std::function<void(const Src &, const std::string &, const Scene *, const Layer *)> &f) const
{
	std::set<const Src *> seen;
	for (auto &g : globals_)
		if (g.src->meter && seen.insert(g.src.get()).second)
			f(*g.src, "audio:" + g.src->audio_id, nullptr, nullptr);
	for (int bound = 1; bound >= 0; bound--)
		for (auto &s : scenes_)
			for (auto &l : s.layers)
				if (l.src && l.src->meter && (l.src->audio_id.empty() != (bound == 1)) &&
				    seen.insert(l.src.get()).second)
					f(*l.src, s.id + "/" + l.id, &s, &l);
}

json::Value Studio::mixer_levels() const
{
	json::Value r = json::Value::object();
	json::Value a = json::Value::array();
	std::unique_lock<std::recursive_mutex> lk(m_, std::try_to_lock); // the meters never wait for a load or a rebuild
	if (lk.owns_lock())
		each_mixer_src([&](const Src &src, const std::string &id, const Scene *, const Layer *) {
			json::Value o = json::Value::object();
			o.set("id", id);
			const float pk = src.meter->held_peak(), mg = src.meter->magnitude;
			o.set("peakDb", std::isfinite(pk) ? json::Value((double)pk) : json::Value());
			o.set("magnitudeDb", std::isfinite(mg) ? json::Value((double)mg) : json::Value());
			a.push(std::move(o));
		});
	r.set("busy", !lk.owns_lock());
	r.set("levels", std::move(a));
	return r;
}

json::Value Studio::mixer_set_volume(const std::string &id, const double *mul, const double *db)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	auto s = find_audio(id);
	float v = mul ? (float)*mul : obs_db_to_mul((float)*db);
	obs_source_set_volume(s->src, v);
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("id", id);
	const float now = obs_source_get_volume(s->src);
	r.set("volume", (double)now);
	// The project file is the record (like mixer_set_tracks): the UI server saves volumeDb into audio.sources[] keyed
	// by audioSource. A source with no project audio entry has no audioSource and stays live-only.
	r.set("volumeDb", now > 0 ? std::min(12.0, std::max(-100.0, (double)obs_mul_to_db(now))) : -100.0);
	if (!s->audio_id.empty())
		r.set("audioSource", s->audio_id);
	return r;
}

json::Value Studio::mixer_set_mute(const std::string &id, bool muted)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	auto s = find_audio(id);
	obs_source_set_muted(s->src, muted);
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("id", id);
	r.set("muted", obs_source_muted(s->src));
	if (!s->audio_id.empty())
		r.set("audioSource", s->audio_id); // saved into audio.sources[].muted by the UI server
	return r;
}

// CUE (Meld's per-channel headphone button): monitoring on or off, applied at once. A source in the stream mix is
// monitored and still output (monitor-and-output); a source on no track is monitor-only. The monitoring output is
// the host config's monitoringDevice (headphones). Opens an audio output, so it needs --allow-devices.
json::Value Studio::mixer_set_cue(const std::string &id, bool cue)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (cue && !flags_.allow_devices)
		throw Error(rpc::CONFLICT, "CUE opens the headphone output: start the host with --allow-devices");
	auto s = find_audio(id);
	enum obs_monitoring_type t = OBS_MONITORING_TYPE_NONE;
	if (cue)
		t = obs_source_get_audio_mixers(s->src) ? OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT
							  : OBS_MONITORING_TYPE_MONITOR_ONLY;
	obs_source_set_monitoring_type(s->src, t);
	dirty_ = true;
	json::Value r = json::Value::object();
	r.set("id", id);
	r.set("cue", obs_source_get_monitoring_type(s->src) != OBS_MONITORING_TYPE_NONE);
	r.set("cueDelayed", cue && (obs_source_get_output_flags(s->src) & OBS_SOURCE_VIDEO) != 0);
	const enum obs_monitoring_type mt = obs_source_get_monitoring_type(s->src);
	r.set("monitoring", mt == OBS_MONITORING_TYPE_MONITOR_ONLY		 ? "monitor-only"
			    : mt == OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT ? "monitor-and-output"
									     : "off");
	if (!s->audio_id.empty())
		r.set("audioSource", s->audio_id); // saved into audio.sources[].monitoring by the UI server
	return r;
}

// Track routing (D273). The project file is the record: the UI server saves the change into audio.sources[].tracks
// and .monitoring (keyed by the audioSource returned here). A CUE that is on follows the routing like mixer_set_cue
// sets it: monitor-and-output on a track, monitor-only on none (libobs: monitor-only is never in the output mix).
json::Value Studio::mixer_set_tracks(const std::string &id, const std::vector<std::string> &tracks)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "track routing needs a project v1 model");
	auto s = find_audio(id);
	if (s->audio_id.empty())
		throw Error(rpc::INVALID_PARAMS, "this source has no project audio entry (layer sound off)");
	const auto defs = project_tracks(model_doc_);
	uint32_t mask = 0;
	for (auto &t : tracks) {
		size_t n = 0;
		while (n < defs.size() && defs[n].first != t)
			n++;
		if (n == defs.size())
			throw Error(rpc::INVALID_PARAMS, "unknown track " + t);
		mask |= 1u << n;
	}
	obs_source_set_audio_mixers(s->src, mask);
	if (obs_source_get_monitoring_type(s->src) != OBS_MONITORING_TYPE_NONE)
		obs_source_set_monitoring_type(s->src, mask ? OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT
							     : OBS_MONITORING_TYPE_MONITOR_ONLY);
	dirty_ = true;
	const uint32_t now = obs_source_get_audio_mixers(s->src);
	json::Value ts = json::Value::array();
	for (size_t n = 0; n < defs.size(); n++)
		if (now & (1u << n))
			ts.push(defs[n].first);
	json::Value r = json::Value::object();
	r.set("id", id);
	r.set("audioSource", s->audio_id);
	r.set("mixers", now);
	r.set("tracks", std::move(ts));
	const enum obs_monitoring_type mt = obs_source_get_monitoring_type(s->src);
	r.set("monitoring", mt == OBS_MONITORING_TYPE_MONITOR_ONLY		 ? "monitor-only"
			    : mt == OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT ? "monitor-and-output"
									     : "off");
	return r;
}

video_t *Studio::canvas_video(const std::string &id) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const Canvas *c = canvas(id);
	if (!c)
		return nullptr;
	return c->id == "H" ? obs_get_video() : obs_canvas_get_video(c->vc);
}

bool Studio::canvas_size(const std::string &id, uint32_t &w, uint32_t &h, uint32_t &fps) const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	const Canvas *c = canvas(id);
	if (!c)
		return false;
	w = c->w;
	h = c->h;
	fps = c->fps;
	return true;
}

// ---- MU2 scene music ----

void Studio::music_from_plan(const model::Plan &p)
{
	music_cfg_.clear();
	for (auto &s : p.scenes)
		music_cfg_[s.id] = {s.music_on, s.music_mood, s.music_db};
	for (auto &c : canvases_)
		if (!c.vc && !c.active.empty()) {
			music_cue(c.active, 0, scene_music::kEditFadeMs);
			break;
		}
}

// The scenes' music from a project document (the same fields model::build reads), then the active scene's cue.
void Studio::music_from_doc(const json::Value &doc)
{
	music_cfg_.clear();
	if (const json::Value *ss = doc.find("scenes"); ss && ss->is_array())
		for (auto &s : ss->as_array()) {
			const json::Value *id = s.find("id");
			const json::Value *m = s.find("music");
			if (!id || !id->is_string())
				continue;
			MusicCfg c; // no music field: off (as model::build reads it)
			if (!m || !m->is_object()) {
				music_cfg_[id->as_string()] = c;
				continue;
			}
			if (const json::Value *v = m->find("on"); v && v->is_bool())
				c.on = v->as_bool();
			if (const json::Value *v = m->find("mood"); v && v->is_string() && scene_music::mood_ok(v->as_string()))
				c.mood = v->as_string();
			else
				c.on = false;
			if (const json::Value *v = m->find("volumeDb"); v && v->is_number())
				c.db = std::clamp(v->as_double(), -40.0, 0.0);
			music_cfg_[id->as_string()] = c;
		}
	for (auto &c : canvases_)
		if (!c.vc && !c.active.empty()) {
			music_cue(c.active, 0, scene_music::kEditFadeMs);
			break;
		}
}

void Studio::music_cue(const std::string &scene, uint32_t out_ms, uint32_t in_ms)
{
	scene_music::Target t;
	t.scene = scene;
	auto it = music_cfg_.find(scene);
	if (it == music_cfg_.end() || !it->second.on) {
		t.reason = "Music is off for this scene.";
	} else {
		t.mood = it->second.mood;
		t.db = it->second.db;
		auto b = last_opts_.bases.find("music");
		t.file = scene_music::bed_file(b == last_opts_.bases.end() ? std::string() : b->second, t.mood, t.reason);
	}
	hlog::info("scene music: %s -> %s (out %u ms, in %u ms)%s%s", scene.c_str(), t.file.empty() ? "silence" : t.mood.c_str(),
		   out_ms, in_ms, t.reason.empty() ? "" : ": ", t.reason.c_str());
	scene_music::cue(t, out_ms, in_ms);
}

json::Value Studio::music_set_scene(const std::string &scene, const json::Value &music)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	if (format_ != "project-v1")
		throw Error(rpc::CONFLICT, "no project v1 is loaded");
	if (!std::any_of(scenes_.begin(), scenes_.end(), [&](const Scene &s) { return s.id == scene; }))
		throw Error(rpc::INVALID_PARAMS, "no such scene");
	MusicCfg m;
	if (!music.is_null()) {
		if (!music.is_object())
			throw Error(rpc::INVALID_PARAMS, "music: must be an object or null");
		chk::only_keys(music, {"on", "mood", "volumeDb"}, "music");
		chk::require(music, {"on", "mood", "volumeDb"}, "music");
		m.on = chk::get_bool(music, "on", false, "music");
		m.mood = chk::get_str(music, "mood", "", 32, "music");
		if (!scene_music::mood_ok(m.mood))
			throw Error(rpc::INVALID_PARAMS, "music.mood: bad mood id");
		m.db = chk::get_num(music, "volumeDb", 0, -40, 0, "music");
	}
	music_cfg_[scene] = m;
	for (auto &c : canvases_)
		if (!c.vc && c.active == scene)
			music_cue(scene, 0, scene_music::kEditFadeMs);
	return music_status();
}

// Listen: mood "" stops. Off air only (scene_music::preview_start refuses while any output is active).
json::Value Studio::music_preview(const std::string &mood)
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value r = json::Value::object();
	if (mood.empty()) {
		scene_music::preview_stop();
		r.set("previewing", json::Value());
		return r;
	}
	if (!scene_music::mood_ok(mood))
		throw Error(rpc::INVALID_PARAMS, "mood: bad mood id");
	auto b = last_opts_.bases.find("music");
	std::string why;
	const std::string file = scene_music::bed_file(b == last_opts_.bases.end() ? std::string() : b->second, mood, why);
	if (file.empty())
		throw Error(rpc::CONFLICT, why);
	if (!scene_music::preview_start(file, mood, flags_.allow_devices, why))
		throw Error(rpc::CONFLICT, why);
	r.set("previewing", mood);
	return r;
}

json::Value Studio::music_status() const
{
	std::lock_guard<std::recursive_mutex> lk(m_);
	json::Value r = scene_music::status();
	json::Value sc = json::Value::object();
	for (auto &kv : music_cfg_) {
		json::Value o = json::Value::object();
		o.set("on", kv.second.on);
		o.set("mood", kv.second.mood);
		o.set("volumeDb", kv.second.db);
		sc.set(kv.first, std::move(o));
	}
	r.set("scenes", std::move(sc));
	auto b = last_opts_.bases.find("music");
	r.set("library", b != last_opts_.bases.end());
	const std::string pv = scene_music::previewing();
	r.set("previewing", pv.empty() ? json::Value() : json::Value(pv));
	return r;
}
