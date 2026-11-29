// SPDX-License-Identifier: GPL-3.0-or-later
#include "voice_filter.h"
#include "voice_dsp.h"
#include "log.h"
#include "rpc_server.h"

#include <media-io/audio-io.h>

#include <algorithm>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>

namespace voicefx {
namespace {

constexpr const char *kName = "ujw:voice";

struct Filter {
	obs_source_t *self = nullptr;
	std::unique_ptr<voice::Engine> engine;
	std::mutex m; // guards label and the last chain text (control side only)
	std::string chain_text, label;
	int latency = 0;
};

double rate()
{
	audio_t *a = obs_get_audio();
	return a ? (double)audio_output_get_sample_rate(a) : 48000.0;
}

int channels()
{
	audio_t *a = obs_get_audio();
	return a ? (int)audio_output_get_channels(a) : 2;
}

void set_chain(Filter *f, const std::string &text)
{
	std::lock_guard<std::mutex> lk(f->m);
	if (text == f->chain_text)
		return;
	f->chain_text = text;
	if (text.empty()) {
		f->engine->set(nullptr);
		f->latency = 0;
		return;
	}
	auto pr = json::parse(text);
	voice::Params p;
	std::string err;
	if (!pr.ok || !voice::parse_params(pr.value, p, err)) {
		hlog::warn("voice filter: chain refused (%s); voice stays dry", pr.ok ? err.c_str() : pr.error.c_str());
		f->engine->set(nullptr);
		f->latency = 0;
		return;
	}
	f->latency = voice::Chain(p, f->engine->rate()).latency_samples();
	f->engine->set(&p);
}

void *create(obs_data_t *s, obs_source_t *src)
{
	auto *f = new Filter;
	f->self = src;
	f->engine = std::make_unique<voice::Engine>(rate(), channels());
	set_chain(f, obs_data_get_string(s, "chain"));
	f->label = obs_data_get_string(s, "label");
	return f;
}

void destroy(void *p)
{
	delete static_cast<Filter *>(p);
}

void update(void *p, obs_data_t *s)
{
	auto *f = static_cast<Filter *>(p);
	set_chain(f, obs_data_get_string(s, "chain"));
	std::lock_guard<std::mutex> lk(f->m);
	f->label = obs_data_get_string(s, "label");
}

// Audio thread. Off (nothing pending or fading): the audio passes untouched. Otherwise every channel runs its own chain
// (a stereo mic stays stereo; the cost is one chain per channel, about 0.35 % of one core each).
obs_audio_data *filter_audio(void *p, obs_audio_data *a)
{
	auto *f = static_cast<Filter *>(p);
	if (!a || !a->data[0] || a->frames == 0 || f->engine->idle())
		return a;
	float *planes[MAX_AV_PLANES] = {};
	int n = 0;
	while (n < MAX_AV_PLANES && a->data[n]) {
		planes[n] = reinterpret_cast<float *>(a->data[n]);
		n++;
	}
	f->engine->process(planes, n, (int)a->frames);
	return a;
}

const char *name(void *)
{
	return "Ujwalam character voice";
}

} // namespace

void register_type()
{
	static bool done = false;
	if (done)
		return;
	done = true;
	obs_source_info i = {};
	i.id = "ujw_voice_filter";
	i.type = OBS_SOURCE_TYPE_FILTER;
	i.output_flags = OBS_SOURCE_AUDIO;
	i.get_name = name;
	i.create = create;
	i.destroy = destroy;
	i.update = update;
	i.filter_audio = filter_audio;
	obs_register_source(&i);
}

void place(obs_source_t *src)
{
	obs_source_t *v = obs_source_get_filter_by_name(src, kName);
	if (!v)
		return;
	// libobs runs the filter array from the last entry to the first. The voice goes right before (runs right before)
	// the first-running of compressor, duck and limiter: after suppression, gate, EQ and gain. Only ujw:voice moves;
	// the user's own filters keep their places.
	int vi = obs_source_filter_get_index(src, v), late = -1;
	for (const char *k : {"ujw:tool:compressor", "ujw:tool:duck", "ujw:tool:limiter"}) {
		obs_source_t *t = obs_source_get_filter_by_name(src, k);
		if (t) {
			late = std::max(late, obs_source_filter_get_index(src, t));
			obs_source_release(t);
		}
	}
	if (int to = voice::place_target(vi, late); to >= 0)
		obs_source_filter_set_index(src, v, (size_t)to);
	obs_source_release(v);
}

json::Value status(obs_source_t *src)
{
	json::Value r = json::Value::object();
	obs_source_t *fl = obs_source_get_filter_by_name(src, kName);
	auto *f = fl ? static_cast<Filter *>(obs_obj_get_data(fl)) : nullptr;
	if (!f) {
		r.set("on", false);
		r.set("label", "");
		r.set("latencyMs", 0);
	} else {
		f->engine->collect(); // frees packs the audio thread let go (control thread)
		std::lock_guard<std::mutex> lk(f->m);
		r.set("on", !f->chain_text.empty());
		r.set("label", f->label);
		r.set("latencyMs", 1000.0 * f->latency / f->engine->rate());
	}
	if (fl)
		obs_source_release(fl);
	return r;
}

json::Value apply(obs_source_t *src, const json::Value &chain, const std::string &label)
{
	std::string text;
	if (!chain.is_null()) {
		voice::Params p;
		std::string err;
		if (!voice::parse_params(chain, p, err))
			throw rpc::Error(rpc::INVALID_PARAMS, "chain: " + err);
		text = chain.dump();
	}
	obs_source_t *fl = obs_source_get_filter_by_name(src, kName);
	obs_data_t *d = obs_data_create();
	obs_data_set_string(d, "chain", text.c_str());
	obs_data_set_string(d, "label", text.empty() ? "" : label.c_str()); // in the settings: copied with the filter
	if (!fl) {
		if (text.empty()) { // Off and no filter yet: nothing to do
			obs_data_release(d);
			return status(src);
		}
		fl = obs_source_create_private("ujw_voice_filter", kName, d);
		obs_source_filter_add(src, fl); // appended: runs after the strip tools
	} else
		obs_source_update(fl, d);
	obs_data_release(d);
	obs_source_release(fl);
	place(src);
	hlog::info("character voice: %s", text.empty() ? "off" : label.c_str());
	return status(src);
}

} // namespace voicefx
