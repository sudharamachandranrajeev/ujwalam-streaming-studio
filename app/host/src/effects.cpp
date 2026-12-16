// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: per-layer visual effects. See effects.h.
#include "effects.h"
#include "face.h"
#include "log.h"
#include "rpc_server.h"
#include "ujw_effects.h" // generated: ujw_gaussian_blur_effect, ujw_rounded_corners_effect, ujw_shadow_effect, ujw_toner_effect, ujw_corner_pin_effect, ujw_blinds_effect

#ifdef _WIN32
#include <graphics/half.h>
#else
#include "obs_half_linux.h" // the Arch obs-studio package does not install graphics/half.h
#endif
#include <graphics/image-file.h>
#include <graphics/srgb.h>
#include <obs-config.h>
#include <util/dstr.h>
#include <util/platform.h>

#if LIBOBS_API_MAJOR_VER >= 33
// OBS 33 (the Arch obs-studio package, D529) replaced gs_image_file{,2,3,4} with gs_image_file_ex, which has every
// field used here (texture, format, cx, cy, loaded, texture_data). The same calls as OBS 32's gs_image_file_*:
// gs_image_file_init decoded with straight alpha. The Windows build (OBS 32.1.2) never compiles this block.
typedef gs_image_file_ex_t gs_image_file_t;
static inline void gs_image_file_init(gs_image_file_t *image, const char *file)
{
	gs_image_file_ex_init(image, file, GS_IMAGE_ALPHA_STRAIGHT);
}
static inline void gs_image_file_free(gs_image_file_t *image)
{
	gs_image_file_ex_free(image);
}
static inline void gs_image_file_init_texture(gs_image_file_t *image)
{
	gs_image_file_ex_init_texture(image);
}
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace fx {

namespace {

const char *WRAP_ID = "ujw_effects_wrap";
const char *BLUR_ID = "ujw_gaussian_blur";
const char *ROUND_ID = "ujw_rounded_corners";
const char *SHADOW_ID = "ujw_shadow";
const char *TONER_ID = "ujw_toner";
const char *PIN_ID = "ujw_corner_pin";
const char *BLINDS_ID = "ujw_blinds";
const char *PASS_ID = "ujw_pass";             // D291
const char *IMAGE_MASK_ID = "ujw_image_mask"; // D291
const char *LOCAL_ID = "ujw_local";           // D445: bloom, clarity
const char *LUT_ID = "ujw_lut";               // D517 L4b: clut_filter's LUT, file read off the render thread

// Canvas px a shadow or glow reaches past the layer's box on every side: its offset plus its blur (size = 3 sigma).
double outset_of(const model::Effect &e)
{
	if (e.type == "shadow")
		return std::ceil(e.distance + e.size);
	if (e.type == "glow")
		return std::ceil(e.size);
	return 0;
}

// D517 L4b: every shader compiles once per process and is shared by every filter of its kind. A compile holds the
// graphics lock for milliseconds (the render thread waits on it), so compiling one per filter made each effects swap on
// air (a scene look: four layers, bloom + blur each) cost lagged frames. The filters set every parameter they use before
// each draw (graphics thread only), so a shared effect carries nothing from one filter to the next. Never destroyed by a
// filter: freed with the graphics device at obs_shutdown (gs_destroy frees every effect). A failed compile is not kept
// (the filter draws its source unchanged; the next filter of that kind tries again).
gs_effect_t *make_effect(const char *src, const char *file)
{
	static std::mutex lock;
	static std::map<std::string, gs_effect_t *> cache;
	std::lock_guard<std::mutex> g(lock);
	if (auto it = cache.find(file); it != cache.end())
		return it->second;
	char *err = nullptr;
	obs_enter_graphics();
	gs_effect_t *e = gs_effect_create(src, file, &err);
	obs_leave_graphics();
	if (!e)
		hlog::error("effect %s did not compile: %s", file, err ? err : "(no message)");
	bfree(err);
	if (e)
		cache[file] = e;
	return e;
}

// --- ujw_effects_wrap -------------------------------------------------------------------------------------------

struct Wrap {
	obs_source_t *self = nullptr;
	obs_source_t *target = nullptr; // strong reference, set once by create_chain before the wrapper is shown
	std::atomic<int> l{0}, t{0}, r{0}, b{0};
	std::vector<obs_source_t *> outsets; // ujw_shadow filters in chain order (owned by the filter list; never removed)
};

void wrap_update(void *data, obs_data_t *s)
{
	auto *w = static_cast<Wrap *>(data);
	w->l = (int)std::clamp<long long>(obs_data_get_int(s, "crop_left"), 0, 16384);
	w->t = (int)std::clamp<long long>(obs_data_get_int(s, "crop_top"), 0, 16384);
	w->r = (int)std::clamp<long long>(obs_data_get_int(s, "crop_right"), 0, 16384);
	w->b = (int)std::clamp<long long>(obs_data_get_int(s, "crop_bottom"), 0, 16384);
}

void *wrap_create(obs_data_t *s, obs_source_t *src)
{
	auto *w = new Wrap();
	w->self = src;
	wrap_update(w, s);
	return w;
}

void wrap_destroy(void *data)
{
	auto *w = static_cast<Wrap *>(data);
	obs_source_release(w->target);
	delete w;
}

uint32_t wrap_width(void *data)
{
	auto *w = static_cast<Wrap *>(data);
	int tw = w->target ? (int)obs_source_get_width(w->target) : 0;
	return (uint32_t)std::max(0, tw - w->l - w->r);
}

uint32_t wrap_height(void *data)
{
	auto *w = static_cast<Wrap *>(data);
	int th = w->target ? (int)obs_source_get_height(w->target) : 0;
	return (uint32_t)std::max(0, th - w->t - w->b);
}

// The wrapper always carries at least one filter, and both filters draw it into a texture of the wrapper's size, so
// the part of the target outside the crop is clipped there.
void wrap_render(void *data, gs_effect_t *)
{
	auto *w = static_cast<Wrap *>(data);
	if (!w->target)
		return;
	gs_matrix_push();
	gs_matrix_translate3f(-(float)w->l, -(float)w->t, 0.0f);
	obs_source_video_render(w->target);
	gs_matrix_pop();
}

// Active/showing propagate to the target, so it keeps decoding while only the wrapper is visible.
void wrap_enum(void *data, obs_source_enum_proc_t cb, void *param)
{
	auto *w = static_cast<Wrap *>(data);
	if (w->target)
		cb(w->self, w->target, param);
}

// Audio passes through (D246): the wrapper hands its scene the target's own mix (already through the target's volume,
// mute and track mask), as an OBS scene does for its items. So an item with effects sounds like one without; the target
// keeps its mixer row and meter.
bool wrap_audio_render(void *data, uint64_t *ts_out, struct obs_source_audio_mix *out, uint32_t mixers, size_t channels,
		       size_t)
{
	auto *w = static_cast<Wrap *>(data);
	if (!w->target || obs_source_audio_pending(w->target))
		return false;
	const uint64_t ts = obs_source_get_audio_timestamp(w->target);
	if (!ts)
		return false;
	struct obs_source_audio_mix child = {};
	obs_source_get_audio_mix(w->target, &child);
	for (size_t mix = 0; mix < MAX_AUDIO_MIXES; mix++) {
		if ((mixers & (1u << mix)) == 0)
			continue;
		for (size_t ch = 0; ch < channels; ch++)
			memcpy(out->output[mix].data[ch], child.output[mix].data[ch], AUDIO_OUTPUT_FRAMES * sizeof(float));
	}
	*ts_out = ts;
	return true;
}

const char *wrap_name(void *)
{
	return "Ujwalam effects";
}

// --- ujw_gaussian_blur ------------------------------------------------------------------------------------------

constexpr int MAX_HALVINGS = 6; // factor up to 64 (a big shadow on a high-resolution source shown small)
constexpr int MAX_TAPS = 20;    // per side; must match the loop bound in ujw_gaussian_blur.effect

// Separable Gaussian on a texture: halves it 0-3 times (sigma / factor <= 6.5), then two passes of at most MAX_TAPS
// per side. Used by the blur filter (on the layer) and the shadow filter (on its offset copy). Graphics thread only.
struct Gauss {
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_image = nullptr, *p_texel = nullptr, *p_inv2s2 = nullptr, *p_radius = nullptr;
	gs_texrender_t *levels[MAX_HALVINGS + 1] = {}; // [k] 1/2^k ([0] unused)
	gs_texrender_t *ping = nullptr, *pong = nullptr;
};

void gauss_create(Gauss &g)
{
	g.effect = make_effect(ujw_gaussian_blur_effect, "ujw_gaussian_blur.effect");
	if (g.effect) {
		g.p_image = gs_effect_get_param_by_name(g.effect, "image");
		g.p_texel = gs_effect_get_param_by_name(g.effect, "texel");
		g.p_inv2s2 = gs_effect_get_param_by_name(g.effect, "inv2s2");
		g.p_radius = gs_effect_get_param_by_name(g.effect, "radius");
	}
	obs_enter_graphics();
	for (auto &t : g.levels)
		t = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	g.ping = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	g.pong = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	obs_leave_graphics();
}

void gauss_destroy(Gauss &g)
{
	obs_enter_graphics();
	for (auto &t : g.levels)
		gs_texrender_destroy(t);
	gs_texrender_destroy(g.ping);
	gs_texrender_destroy(g.pong);
	obs_leave_graphics();
}

// One pass: draw `src` stretched to w x h into `tr` with technique `tech`. Framebuffer sRGB is on (caller), so the
// sRGB texture views make the averaging happen in linear light.
gs_texture_t *gauss_pass(Gauss &g, gs_texrender_t *tr, gs_texture_t *src, uint32_t w, uint32_t h, const char *tech,
			 float tx, float ty, float inv2s2, float radius)
{
	gs_texrender_reset(tr);
	if (!src || !gs_texrender_begin(tr, w, h))
		return nullptr;
	gs_ortho(0.0f, (float)w, 0.0f, (float)h, -100.0f, 100.0f);
	gs_effect_set_texture_srgb(g.p_image, src);
	struct vec2 texel;
	vec2_set(&texel, tx, ty);
	gs_effect_set_vec2(g.p_texel, &texel);
	gs_effect_set_float(g.p_inv2s2, inv2s2);
	gs_effect_set_float(g.p_radius, radius);
	while (gs_effect_loop(g.effect, tech))
		gs_draw_sprite(src, 0, w, h);
	gs_texrender_end(tr);
	return gs_texrender_get_texture(tr);
}

// Blurs tex (w x h) with sigma_x / sigma_y in texels of tex. The caller has set blend ONE/ZERO. Returns the blurred
// texture (at the reduced size; draw it stretched) or tex itself when both sigmas are < 0.5.
gs_texture_t *gauss_run(Gauss &g, gs_texture_t *tex, uint32_t w, uint32_t h, double sigma_x, double sigma_y)
{
	const double sigma = std::max(sigma_x, sigma_y);
	if (!tex || !g.effect || sigma < 0.5)
		return tex;
	int halvings = 0;
	while (halvings < MAX_HALVINGS && sigma / (double)(1 << halvings) > 6.5)
		halvings++;
	const double sx = sigma_x / (double)(1 << halvings), sy = sigma_y / (double)(1 << halvings); // texels at blur size
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	for (int k = 1; k <= halvings && tex; k++) {
		w = std::max(1u, w / 2);
		h = std::max(1u, h / 2);
		tex = gauss_pass(g, g.levels[k], tex, w, h, "Draw", 0, 0, 0, 0);
	}
	const int rx = std::min(MAX_TAPS, (int)std::ceil(3.0 * sx)), ry = std::min(MAX_TAPS, (int)std::ceil(3.0 * sy));
	if (tex && rx >= 1 && sx > 0)
		tex = gauss_pass(g, g.ping, tex, w, h, "Blur", 1.0f / (float)w, 0.0f, (float)(1.0 / (2.0 * sx * sx)), (float)rx);
	if (tex && ry >= 1 && sy > 0)
		tex = gauss_pass(g, g.pong, tex, w, h, "Blur", 0.0f, 1.0f / (float)h, (float)(1.0 / (2.0 * sy * sy)), (float)ry);
	gs_enable_framebuffer_srgb(prev_srgb);
	return tex;
}

// Draws the filter's target (the wrapper and the filters before this one) into tr at cx x cy, cleared to transparent.
// The caller has set blend ONE/ZERO.
gs_texture_t *render_target(gs_texrender_t *tr, obs_source_t *target, obs_source_t *parent, uint32_t cx, uint32_t cy)
{
	gs_texrender_reset(tr);
	if (!gs_texrender_begin(tr, cx, cy))
		return nullptr;
	struct vec4 clear;
	vec4_zero(&clear);
	gs_clear(GS_CLEAR_COLOR, &clear, 0.0f, 0);
	gs_ortho(0.0f, (float)cx, 0.0f, (float)cy, -100.0f, 100.0f);
	uint32_t pf = obs_source_get_output_flags(target);
	if (target == parent && !(pf & OBS_SOURCE_CUSTOM_DRAW) && !(pf & OBS_SOURCE_ASYNC))
		obs_source_default_render(target);
	else
		obs_source_video_render(target);
	gs_texrender_end(tr);
	return gs_texrender_get_texture(tr);
}

// Draws tex at w x h with the blur effect's plain copy (sRGB-correct).
void draw_copy(Gauss &g, gs_texture_t *tex, uint32_t w, uint32_t h)
{
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	gs_effect_set_texture_srgb(g.p_image, tex);
	while (gs_effect_loop(g.effect, "Draw"))
		gs_draw_sprite(tex, 0, w, h);
	gs_enable_framebuffer_srgb(prev_srgb);
}

struct Blur {
	obs_source_t *ctx = nullptr;
	Gauss g;
	gs_texrender_t *base = nullptr;
	double strength = 10; // written by update (video thread, deferred), read by render (graphics thread)
	bool processed = false;
	gs_texture_t *result = nullptr;
};

void blur_update(void *data, obs_data_t *s)
{
	static_cast<Blur *>(data)->strength = std::clamp(obs_data_get_double(s, "strength"), 1.0, 100.0);
}

void *blur_create(obs_data_t *s, obs_source_t *src)
{
	auto *b = new Blur();
	b->ctx = src;
	gauss_create(b->g);
	obs_enter_graphics();
	b->base = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	obs_leave_graphics();
	blur_update(b, s);
	return b;
}

void blur_destroy(void *data)
{
	auto *b = static_cast<Blur *>(data);
	gauss_destroy(b->g);
	obs_enter_graphics();
	gs_texrender_destroy(b->base);
	obs_leave_graphics();
	delete b;
}

void blur_tick(void *data, float)
{
	static_cast<Blur *>(data)->processed = false;
}

void blur_render(void *data, gs_effect_t *)
{
	auto *b = static_cast<Blur *>(data);
	obs_source_t *target = obs_filter_get_target(b->ctx), *parent = obs_filter_get_parent(b->ctx);
	uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	if (!b->g.effect || !target || !parent || !cx || !cy) {
		obs_source_skip_video_filter(b->ctx);
		return;
	}
	if (!b->processed) { // once per frame, however many times the item is drawn
		gs_blend_state_push();
		gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
		gs_texture_t *tex = render_target(b->base, target, parent, cx, cy);
		b->result = gauss_run(b->g, tex, cx, cy, b->strength * 0.5, b->strength * 0.5); // sigma in source pixels
		gs_blend_state_pop();
		b->processed = true;
	}
	if (b->result)
		draw_copy(b->g, b->result, cx, cy);
}

const char *blur_name(void *)
{
	return "Ujwalam Gaussian blur";
}

// --- ujw_local (D445 realism looks) -----------------------------------------------------------------------------------
// Bloom and clarity: effects that need a blurred copy of the layer. Settings: kind ("bloom" | "clarity"), amount 0..1,
// threshold 0..1 (bloom), size 1..20 (reach, % of the layer's shorter side). Once per frame (however many times the item
// is drawn): the target into `base`; bloom draws the bright pass at half size into `bright` and blurs that with sigma =
// reach / 2; clarity blurs the layer itself with sigma = reach / 2. Both blurs go through gauss_run, which halves the
// texture until sigma <= 6.5 texels, so a wide reach stays cheap. Then one full-size pass combines (ujw_local.effect).

enum LocalKind { L_BLOOM, L_CLARITY };

struct Local {
	obs_source_t *ctx = nullptr;
	int kind = L_BLOOM;
	Gauss g;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_image = nullptr, *p_soft = nullptr, *p_p = nullptr;
	gs_texrender_t *base = nullptr, *bright = nullptr;
	std::atomic<float> amount{0}, threshold{0.8f}, size{3};
	bool processed = false; // graphics thread only
	gs_texture_t *in = nullptr, *soft = nullptr;
};

void local_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Local *>(data);
	t->amount = (float)std::clamp(obs_data_get_double(s, "amount"), 0.0, 1.0);
	t->threshold = (float)std::clamp(obs_data_get_double(s, "threshold"), 0.0, 1.0);
	t->size = (float)std::clamp(obs_data_get_double(s, "size"), 1.0, 20.0);
}

void *local_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Local();
	t->ctx = src;
	t->kind = std::strcmp(obs_data_get_string(s, "kind"), "clarity") == 0 ? L_CLARITY : L_BLOOM;
	gauss_create(t->g);
	t->effect = make_effect(ujw_local_effect, "ujw_local.effect");
	if (t->effect) {
		t->p_image = gs_effect_get_param_by_name(t->effect, "image");
		t->p_soft = gs_effect_get_param_by_name(t->effect, "soft");
		t->p_p = gs_effect_get_param_by_name(t->effect, "p");
	}
	obs_enter_graphics();
	t->base = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	t->bright = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	obs_leave_graphics();
	local_update(t, s);
	return t;
}

void local_destroy(void *data)
{
	auto *t = static_cast<Local *>(data);
	gauss_destroy(t->g);
	obs_enter_graphics();
	gs_texrender_destroy(t->base);
	gs_texrender_destroy(t->bright);
	obs_leave_graphics();
	delete t;
}

void local_tick(void *data, float)
{
	static_cast<Local *>(data)->processed = false;
}

// The bloom bright pass of `in` (cx x cy) into t->bright at half size. Framebuffer sRGB on: linear light.
gs_texture_t *local_bright(Local *t, gs_texture_t *in, uint32_t w, uint32_t h)
{
	gs_texrender_reset(t->bright);
	if (!in || !gs_texrender_begin(t->bright, w, h))
		return nullptr;
	gs_ortho(0.0f, (float)w, 0.0f, (float)h, -100.0f, 100.0f);
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	struct vec4 p;
	vec4_set(&p, t->amount, t->threshold, 0.0f, 0.0f);
	gs_effect_set_texture_srgb(t->p_image, in);
	gs_effect_set_vec4(t->p_p, &p);
	while (gs_effect_loop(t->effect, "Bright"))
		gs_draw_sprite(in, 0, w, h);
	gs_enable_framebuffer_srgb(prev_srgb);
	gs_texrender_end(t->bright);
	return gs_texrender_get_texture(t->bright);
}

void local_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Local *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx), *parent = obs_filter_get_parent(t->ctx);
	const uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	if (!t->effect || !t->g.effect || !target || !parent || !cx || !cy || t->amount <= 0.0f) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!t->processed) { // once per frame, however many times the item is drawn
		gs_blend_state_push();
		gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
		t->in = render_target(t->base, target, parent, cx, cy);
		const double sigma = (double)t->size / 100.0 * (double)std::min(cx, cy) / 2.0; // source px
		if (t->kind == L_BLOOM) {
			const uint32_t hw = std::max(1u, cx / 2), hh = std::max(1u, cy / 2);
			gs_texture_t *b = local_bright(t, t->in, hw, hh);
			t->soft = b ? gauss_run(t->g, b, hw, hh, sigma / 2.0, sigma / 2.0) : nullptr;
		} else {
			t->soft = t->in ? gauss_run(t->g, t->in, cx, cy, sigma, sigma) : nullptr;
		}
		gs_blend_state_pop();
		t->processed = true;
	}
	if (!t->in)
		return;
	if (!t->soft) { // nothing to combine with: the plain layer
		draw_copy(t->g, t->in, cx, cy);
		return;
	}
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	struct vec4 p;
	vec4_set(&p, t->amount, t->threshold, 0.0f, 0.0f);
	gs_effect_set_texture_srgb(t->p_image, t->in);
	gs_effect_set_texture_srgb(t->p_soft, t->soft);
	gs_effect_set_vec4(t->p_p, &p);
	while (gs_effect_loop(t->effect, t->kind == L_BLOOM ? "Bloom" : "Clarity"))
		gs_draw_sprite(t->in, 0, cx, cy);
	gs_enable_framebuffer_srgb(prev_srgb);
}

const char *local_name(void *)
{
	return "Ujwalam bloom / clarity";
}

// --- ujw_rounded_corners ----------------------------------------------------------------------------------------

struct Round {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_size = nullptr, *p_radius = nullptr;
	double radius = 0;
};

void round_update(void *data, obs_data_t *s)
{
	static_cast<Round *>(data)->radius = std::clamp(obs_data_get_double(s, "radius"), 0.0, 500.0);
}

void *round_create(obs_data_t *s, obs_source_t *src)
{
	auto *r = new Round();
	r->ctx = src;
	r->effect = make_effect(ujw_rounded_corners_effect, "ujw_rounded_corners.effect");
	if (r->effect) {
		r->p_size = gs_effect_get_param_by_name(r->effect, "size");
		r->p_radius = gs_effect_get_param_by_name(r->effect, "radius");
	}
	round_update(r, s);
	return r;
}

void round_destroy(void *data)
{
	auto *r = static_cast<Round *>(data);
	// the effect is shared (make_effect)
	delete r;
}

void round_render(void *data, gs_effect_t *)
{
	auto *r = static_cast<Round *>(data);
	obs_source_t *target = obs_filter_get_target(r->ctx);
	uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	if (!r->effect || !cx || !cy) {
		obs_source_skip_video_filter(r->ctx);
		return;
	}
	// Never direct rendering: the target is drawn into a texture of its size (this clips the wrapper's crop).
	if (!obs_source_process_filter_begin(r->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	struct vec2 size;
	vec2_set(&size, (float)cx, (float)cy);
	gs_effect_set_vec2(r->p_size, &size);
	gs_effect_set_float(r->p_radius, (float)r->radius);
	obs_source_process_filter_end(r->ctx, r->effect, cx, cy);
}

const char *round_name(void *)
{
	return "Ujwalam rounded corners";
}

// --- ujw_shadow ---------------------------------------------------------------------------------------------------
// Drop shadow and outer glow (D257): a blurred copy of the layer's alpha in one colour, offset, under the layer. The
// filter's output is larger than its input by `pad` on every side, so the shadow is not cut at the layer's edge.
// Settings are in canvas pixels of the layer as placed (box_w x box_h, set by Studio through set_box): the filter
// turns them into its input's pixels each frame, so a shadow looks the same whatever the source resolution.

struct Shadow {
	obs_source_t *ctx = nullptr;
	Gauss g;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_image = nullptr, *p_pic = nullptr, *p_color = nullptr, *p_spread = nullptr, *p_picmap = nullptr;
	gs_texrender_t *base = nullptr, *moved = nullptr, *out = nullptr;
	// written by update / set_box (any thread), read by get_width and render (graphics thread)
	std::atomic<float> r{0}, gr{0}, b{0}, opacity{1}, sigma{0}, dx{0}, dy{0}, spread{0}, pad{0}, box_w{0}, box_h{0};
	bool processed = false;
	gs_texture_t *result = nullptr; // shadow and picture composed at the padded size
};

float srgb_to_linear(float c)
{
	return c <= 0.04045f ? c / 12.92f : std::pow((c + 0.055f) / 1.055f, 2.4f);
}

void shadow_update(void *data, obs_data_t *s)
{
	auto *sh = static_cast<Shadow *>(data);
	const uint32_t c = (uint32_t)obs_data_get_int(s, "color");
	sh->r = srgb_to_linear((float)((c >> 16) & 0xff) / 255.0f);
	sh->gr = srgb_to_linear((float)((c >> 8) & 0xff) / 255.0f);
	sh->b = srgb_to_linear((float)(c & 0xff) / 255.0f);
	sh->opacity = (float)std::clamp(obs_data_get_double(s, "opacity"), 0.0, 1.0);
	sh->sigma = (float)std::clamp(obs_data_get_double(s, "sigma"), 0.0, 100.0);
	sh->dx = (float)std::clamp(obs_data_get_double(s, "dx"), -400.0, 400.0);
	sh->dy = (float)std::clamp(obs_data_get_double(s, "dy"), -400.0, 400.0);
	sh->spread = (float)std::clamp(obs_data_get_double(s, "spread"), 0.0, 1.0);
	sh->pad = (float)std::clamp(obs_data_get_double(s, "pad"), 0.0, 800.0);
}

void *shadow_create(obs_data_t *s, obs_source_t *src)
{
	auto *sh = new Shadow();
	sh->ctx = src;
	gauss_create(sh->g);
	sh->effect = make_effect(ujw_shadow_effect, "ujw_shadow.effect");
	if (sh->effect) {
		sh->p_image = gs_effect_get_param_by_name(sh->effect, "image");
		sh->p_color = gs_effect_get_param_by_name(sh->effect, "color");
		sh->p_spread = gs_effect_get_param_by_name(sh->effect, "spread");
		sh->p_pic = gs_effect_get_param_by_name(sh->effect, "pic");
		sh->p_picmap = gs_effect_get_param_by_name(sh->effect, "picmap");
	}
	obs_enter_graphics();
	sh->base = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	sh->moved = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	sh->out = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	obs_leave_graphics();
	shadow_update(sh, s);
	return sh;
}

void shadow_destroy(void *data)
{
	auto *sh = static_cast<Shadow *>(data);
	gauss_destroy(sh->g);
	obs_enter_graphics();
	gs_texrender_destroy(sh->base);
	gs_texrender_destroy(sh->moved);
	gs_texrender_destroy(sh->out);
	obs_leave_graphics();
	delete sh;
}

void shadow_tick(void *data, float)
{
	static_cast<Shadow *>(data)->processed = false;
}

// Input size, input px per canvas px on each axis, and the padding in input px.
struct ShadowGeom {
	uint32_t tw = 0, th = 0, padx = 0, pady = 0;
	double kx = 1, ky = 1;
};

ShadowGeom shadow_geom(Shadow *sh)
{
	ShadowGeom g;
	obs_source_t *target = obs_filter_get_target(sh->ctx);
	g.tw = target ? obs_source_get_base_width(target) : 0;
	g.th = target ? obs_source_get_base_height(target) : 0;
	const double bw = sh->box_w, bh = sh->box_h;
	g.kx = bw > 0 && g.tw ? (double)g.tw / bw : 1;
	g.ky = bh > 0 && g.th ? (double)g.th / bh : 1;
	// The padded textures stay within 8192 px a side: a large source shown very small (input px per canvas px in the
	// hundreds) would otherwise ask for textures past the d3d11 limit, every texrender would fail and the layer would
	// vanish (Codex audit 2026-11-11). Past the cap the shadow is cut at the padded edge.
	auto pad = [](double want, uint32_t size) {
		constexpr double kMaxSide = 8192;
		const double room = size < kMaxSide ? (kMaxSide - size) / 2 : 0;
		return (uint32_t)std::min(std::ceil(want), std::floor(room));
	};
	g.padx = pad(sh->pad * g.kx, g.tw);
	g.pady = pad(sh->pad * g.ky, g.th);
	return g;
}

uint32_t shadow_width(void *data)
{
	ShadowGeom g = shadow_geom(static_cast<Shadow *>(data));
	return g.tw ? g.tw + 2 * g.padx : 0;
}

uint32_t shadow_height(void *data)
{
	ShadowGeom g = shadow_geom(static_cast<Shadow *>(data));
	return g.th ? g.th + 2 * g.pady : 0;
}

void shadow_render(void *data, gs_effect_t *)
{
	auto *sh = static_cast<Shadow *>(data);
	obs_source_t *target = obs_filter_get_target(sh->ctx), *parent = obs_filter_get_parent(sh->ctx);
	const ShadowGeom geo = shadow_geom(sh);
	if (!sh->effect || !sh->g.effect || !target || !parent || !geo.tw || !geo.th) {
		obs_source_skip_video_filter(sh->ctx);
		return;
	}
	const uint32_t W = geo.tw + 2 * geo.padx, H = geo.th + 2 * geo.pady;
	if (!sh->processed) { // once per frame, however many times the item is drawn
		// Everything is composed into `out` here with explicit blend states, so the result does not depend on the
		// blend state of whoever draws this filter (a later filter captures it with ONE/ZERO; Codex review D257).
		gs_blend_state_push();
		gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
		sh->result = nullptr;
		gs_texture_t *pic = render_target(sh->base, target, parent, geo.tw, geo.th), *mask = nullptr;
		gs_texrender_reset(sh->moved);
		if (pic && gs_texrender_begin(sh->moved, W, H)) { // the layer moved by the offset inside the padded size
			struct vec4 clear;
			vec4_zero(&clear);
			gs_clear(GS_CLEAR_COLOR, &clear, 0.0f, 0);
			gs_ortho(0.0f, (float)W, 0.0f, (float)H, -100.0f, 100.0f);
			gs_matrix_push();
			gs_matrix_translate3f((float)(geo.padx + sh->dx * geo.kx), (float)(geo.pady + sh->dy * geo.ky), 0.0f);
			draw_copy(sh->g, pic, geo.tw, geo.th);
			gs_matrix_pop();
			gs_texrender_end(sh->moved);
			mask = gauss_run(sh->g, gs_texrender_get_texture(sh->moved), W, H, sh->sigma * geo.kx, sh->sigma * geo.ky);
		}
		gs_texrender_reset(sh->out);
		if (mask && gs_texrender_begin(sh->out, W, H)) { // shadow under the picture, straight alpha, in the shader
			gs_ortho(0.0f, (float)W, 0.0f, (float)H, -100.0f, 100.0f);
			const bool prev_srgb = gs_framebuffer_srgb_enabled();
			gs_enable_framebuffer_srgb(true);
			struct vec4 col, map;
			vec4_set(&col, sh->r, sh->gr, sh->b, sh->opacity);
			// picture uv = uv * (W / tw, H / th) - (padx / tw, pady / th)
			vec4_set(&map, (float)W / (float)geo.tw, (float)H / (float)geo.th, (float)geo.padx / (float)geo.tw,
				 (float)geo.pady / (float)geo.th);
			gs_effect_set_texture(sh->p_image, mask);
			gs_effect_set_texture_srgb(sh->p_pic, pic);
			gs_effect_set_vec4(sh->p_color, &col);
			gs_effect_set_vec4(sh->p_picmap, &map);
			gs_effect_set_float(sh->p_spread, sh->spread);
			while (gs_effect_loop(sh->effect, "Draw"))
				gs_draw_sprite(mask, 0, W, H);
			gs_enable_framebuffer_srgb(prev_srgb);
			gs_texrender_end(sh->out);
			sh->result = gs_texrender_get_texture(sh->out);
		}
		gs_blend_state_pop();
		sh->processed = true;
	}
	if (sh->result)
		draw_copy(sh->g, sh->result, W, H); // like the blur filter: one sprite, in the caller's blend state
	else
		obs_source_skip_video_filter(sh->ctx); // no texture this frame: the layer without its shadow, never nothing
}

const char *shadow_name(void *)
{
	return "Ujwalam shadow / glow";
}

// --- ujw_toner -----------------------------------------------------------------------------------------------------
// Five-tone colour map (D258), see ujw_toner.effect.

struct Toner {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_tone[5] = {}, *p_amount = nullptr;
	std::atomic<uint32_t> tone[5] = {};
	std::atomic<float> amount{1};
};

const char *const TONE_KEYS[5] = {"shadows", "darktones", "midtones", "brights", "highlights"};

void toner_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Toner *>(data);
	for (int i = 0; i < 5; i++)
		t->tone[i] = (uint32_t)obs_data_get_int(s, TONE_KEYS[i]) & 0xffffff;
	t->amount = (float)std::clamp(obs_data_get_double(s, "amount"), 0.0, 1.0);
}

void *toner_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Toner();
	t->ctx = src;
	t->effect = make_effect(ujw_toner_effect, "ujw_toner.effect");
	if (t->effect) {
		for (int i = 0; i < 5; i++)
			t->p_tone[i] = gs_effect_get_param_by_name(t->effect, ("tone" + std::to_string(i)).c_str());
		t->p_amount = gs_effect_get_param_by_name(t->effect, "amount");
	}
	toner_update(t, s);
	return t;
}

void toner_destroy(void *data)
{
	auto *t = static_cast<Toner *>(data);
	// the effect is shared (make_effect)
	delete t;
}

void toner_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Toner *>(data);
	if (!t->effect) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	for (int i = 0; i < 5; i++) {
		const uint32_t c = t->tone[i];
		struct vec4 v;
		vec4_set(&v, (float)((c >> 16) & 0xff) / 255.0f, (float)((c >> 8) & 0xff) / 255.0f, (float)(c & 0xff) / 255.0f,
			 1.0f);
		gs_effect_set_vec4(t->p_tone[i], &v);
	}
	gs_effect_set_float(t->p_amount, t->amount);
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *toner_name(void *)
{
	return "Ujwalam toner";
}

// --- ujw_corner_pin ------------------------------------------------------------------------------------------------
// Corner pin (D259), see ujw_corner_pin.effect. Corners in the order top-left, top-right, bottom-right, bottom-left,
// each 0..1 of the layer's frame (y down).

struct Pin {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_row[3] = {};
	std::mutex lock;
	double inv[9] = {1, 0, 0, 0, 1, 0, 0, 0, 1};
	bool degenerate = false;
};

const char *const PIN_KEYS[8] = {"topLeftX", "topLeftY", "topRightX", "topRightY", "bottomRightX", "bottomRightY",
				 "bottomLeftX", "bottomLeftY"};

// Unit square -> quad (Heckbert, "Fundamentals of Texture Mapping", 1989): (u, v) = (0,0), (1,0), (1,1), (0,1) go to
// p[0..3]. Returns the 3x3 matrix row-major in m.
void square_to_quad(const double *p, double *m)
{
	const double x0 = p[0], y0 = p[1], x1 = p[2], y1 = p[3], x2 = p[4], y2 = p[5], x3 = p[6], y3 = p[7];
	const double dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
	const double dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
	double g = 0, h = 0;
	const double den = dx1 * dy2 - dx2 * dy1;
	if ((std::fabs(dx3) > 1e-12 || std::fabs(dy3) > 1e-12) && std::fabs(den) > 1e-12) {
		g = (dx3 * dy2 - dx2 * dy3) / den;
		h = (dx1 * dy3 - dx3 * dy1) / den;
	}
	m[0] = x1 - x0 + g * x1;
	m[1] = x3 - x0 + h * x3;
	m[2] = x0;
	m[3] = y1 - y0 + g * y1;
	m[4] = y3 - y0 + h * y3;
	m[5] = y0;
	m[6] = g;
	m[7] = h;
	m[8] = 1;
}

void pin_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Pin *>(data);
	double p[8], m[9], a[9];
	for (int i = 0; i < 8; i++)
		p[i] = obs_data_get_double(s, PIN_KEYS[i]);
	square_to_quad(p, m);
	// adjugate = det * inverse; scaled by sign(det) so w stays positive inside the quad
	a[0] = m[4] * m[8] - m[5] * m[7];
	a[1] = m[2] * m[7] - m[1] * m[8];
	a[2] = m[1] * m[5] - m[2] * m[4];
	a[3] = m[5] * m[6] - m[3] * m[8];
	a[4] = m[0] * m[8] - m[2] * m[6];
	a[5] = m[2] * m[3] - m[0] * m[5];
	a[6] = m[3] * m[7] - m[4] * m[6];
	a[7] = m[1] * m[6] - m[0] * m[7];
	a[8] = m[0] * m[4] - m[1] * m[3];
	const double det = m[0] * a[0] + m[1] * a[3] + m[2] * a[6];
	// Scaled so the largest entry is 1 (the map does not change; the shader's w test stays scale-free).
	double big = 0;
	for (double v : a)
		big = std::max(big, std::fabs(v));
	std::lock_guard<std::mutex> g(t->lock);
	t->degenerate = det == 0 || big == 0 || !std::isfinite(det);
	if (t->degenerate)
		return;
	for (int i = 0; i < 9; i++)
		t->inv[i] = (det < 0 ? -a[i] : a[i]) / big;
}

void *pin_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Pin();
	t->ctx = src;
	t->effect = make_effect(ujw_corner_pin_effect, "ujw_corner_pin.effect");
	if (t->effect)
		for (int i = 0; i < 3; i++)
			t->p_row[i] = gs_effect_get_param_by_name(t->effect, ("row" + std::to_string(i)).c_str());
	pin_update(t, s);
	return t;
}

void pin_destroy(void *data)
{
	auto *t = static_cast<Pin *>(data);
	// the effect is shared (make_effect)
	delete t;
}

void pin_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Pin *>(data);
	double inv[9];
	bool degenerate;
	{
		std::lock_guard<std::mutex> g(t->lock);
		std::memcpy(inv, t->inv, sizeof inv);
		degenerate = t->degenerate;
	}
	if (!t->effect || degenerate) { // a collapsed quad shows nothing rather than a broken picture
		if (!t->effect)
			obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	for (int i = 0; i < 3; i++) {
		struct vec4 v;
		vec4_set(&v, (float)inv[i * 3], (float)inv[i * 3 + 1], (float)inv[i * 3 + 2], 0.0f);
		gs_effect_set_vec4(t->p_row[i], &v);
	}
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *pin_name(void *)
{
	return "Ujwalam corner pin";
}

// --- ujw_blinds ----------------------------------------------------------------------------------------------------
// Venetian blinds (D262), see ujw_blinds.effect. Settings: completion 0..1 (hidden share of each slat), angle
// (degrees, the direction the slats are stacked along, y down), width (slat width, % of the layer's larger side),
// feather (source px).

struct Blinds {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_size = nullptr, *p_dir = nullptr, *p_slat = nullptr, *p_hide = nullptr, *p_feather = nullptr;
	std::atomic<float> completion{0}, angle{0}, width{10}, feather{0};
};

void blinds_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Blinds *>(data);
	t->completion = (float)std::clamp(obs_data_get_double(s, "completion"), 0.0, 1.0);
	t->angle = (float)obs_data_get_double(s, "angle");
	t->width = (float)std::clamp(obs_data_get_double(s, "width"), 0.1, 100.0);
	t->feather = (float)std::clamp(obs_data_get_double(s, "feather"), 0.0, 1000.0);
}

void *blinds_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Blinds();
	t->ctx = src;
	t->effect = make_effect(ujw_blinds_effect, "ujw_blinds.effect");
	if (t->effect) {
		t->p_size = gs_effect_get_param_by_name(t->effect, "size");
		t->p_dir = gs_effect_get_param_by_name(t->effect, "dir");
		t->p_slat = gs_effect_get_param_by_name(t->effect, "slat");
		t->p_hide = gs_effect_get_param_by_name(t->effect, "hide");
		t->p_feather = gs_effect_get_param_by_name(t->effect, "feather");
	}
	blinds_update(t, s);
	return t;
}

void blinds_destroy(void *data)
{
	auto *t = static_cast<Blinds *>(data);
	// the effect is shared (make_effect)
	delete t;
}

void blinds_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Blinds *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx);
	const uint32_t w = target ? obs_source_get_base_width(target) : 0, h = target ? obs_source_get_base_height(target) : 0;
	if (!t->effect || !w || !h) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	const double a = (double)t->angle * 3.14159265358979323846 / 180.0;
	struct vec2 size, dir;
	vec2_set(&size, (float)w, (float)h);
	vec2_set(&dir, (float)std::cos(a), (float)std::sin(a));
	gs_effect_set_vec2(t->p_size, &size);
	gs_effect_set_vec2(t->p_dir, &dir);
	gs_effect_set_float(t->p_slat, std::max(1.0f, (float)std::max(w, h) * t->width / 100.0f));
	gs_effect_set_float(t->p_hide, t->completion);
	gs_effect_set_float(t->p_feather, t->feather);
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *blinds_name(void *)
{
	return "Ujwalam blinds";
}

// --- ujw_pass (D291) -------------------------------------------------------------------------------------------------
// One shader pass over the layer, picked by the setting `kind`. Settings: p0..p3 (the shader's float4 p, see each
// .effect file), color (0xRRGGBB, the shader's float4 color). Grain also gets the frame counter (p.z) and a per-layer
// seed (p.w, from the filter's name). Each kind's shader compiles once per process (shared_effect), so changing effects
// while live does not stall the graphics thread on a shader compile after the first use of a kind.

enum PassKind { K_VIGNETTE, K_GRAIN, K_PIXELATE, K_POSTERIZE, K_FLIP, K_OPACITY, K_GRADIENT, K_SHAPE, K_CHROMATIC, K_NEON, K_DIM, K_TILT, K_FREEZE, K_COUNT };
const char *const PASS_KINDS[K_COUNT] = {"vignette", "grain", "pixelate", "posterize", "flip", "opacity", "gradient", "shape",
					 "chromatic", "neon", "dim", "tilt", "freeze"}; // neon, dim, tilt, freeze: D491 camera pop glow, spotlight, card tilt and freeze-zoom (studio_campop.cpp), never layer effects

gs_effect_t *shared_effect(int kind)
{
	static std::mutex lock;
	static gs_effect_t *cache[K_COUNT] = {};
	static bool tried[K_COUNT] = {};
	static const char *const src[K_COUNT] = {ujw_vignette_effect, ujw_grain_effect, ujw_pixelate_effect, ujw_posterize_effect,
						 ujw_flip_effect, ujw_opacity_effect, ujw_gradient_mask_effect, ujw_shape_mask_effect,
						 ujw_chromatic_effect, ujw_neon_effect, ujw_dim_effect, ujw_tilt_effect, ujw_freeze_effect};
	static const char *const file[K_COUNT] = {"ujw_vignette.effect", "ujw_grain.effect", "ujw_pixelate.effect",
						  "ujw_posterize.effect", "ujw_flip.effect", "ujw_opacity.effect",
						  "ujw_gradient_mask.effect", "ujw_shape_mask.effect", "ujw_chromatic.effect",
						  "ujw_neon.effect", "ujw_dim.effect", "ujw_tilt.effect", "ujw_freeze.effect"};
	if (kind < 0 || kind >= K_COUNT)
		return nullptr;
	std::lock_guard<std::mutex> g(lock);
	if (!tried[kind]) { // freed with the graphics device at obs_shutdown (gs_destroy frees every effect)
		tried[kind] = true;
		cache[kind] = make_effect(src[kind], file[kind]);
	}
	return cache[kind];
}

struct Pass {
	obs_source_t *ctx = nullptr;
	int kind = -1;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_size = nullptr, *p_p = nullptr, *p_color = nullptr;
	std::atomic<float> p[4] = {};
	std::atomic<uint32_t> color{0};
	uint32_t frame = 0; // graphics thread only (video_tick and render)
	float seed = 0;
	// D491 d freeze: the copy of the frame it froze (graphics thread only; made on the first frame p0 > 0, freed at
	// p0 = 0 by the tick or the render, and with the filter). bytes: its size, read by the probe from any thread.
	gs_texrender_t *frozen = nullptr;
	std::atomic<uint64_t> bytes{0};
};

// The freeze's copy goes (graphics thread, or with the graphics context entered).
void freeze_free(Pass *t)
{
	if (!t->frozen)
		return;
	gs_texrender_destroy(t->frozen);
	t->frozen = nullptr;
	t->bytes = 0;
}

void pass_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Pass *>(data);
	const char *keys[4] = {"p0", "p1", "p2", "p3"};
	for (int i = 0; i < 4; i++)
		t->p[i] = (float)obs_data_get_double(s, keys[i]);
	t->color = (uint32_t)obs_data_get_int(s, "color") & 0xffffff;
}

void *pass_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Pass();
	t->ctx = src;
	const char *k = obs_data_get_string(s, "kind");
	for (int i = 0; i < K_COUNT; i++)
		if (k && std::strcmp(k, PASS_KINDS[i]) == 0)
			t->kind = i;
	t->effect = shared_effect(t->kind);
	if (t->effect) {
		t->p_size = gs_effect_get_param_by_name(t->effect, "size");
		t->p_p = gs_effect_get_param_by_name(t->effect, "p");
		t->p_color = gs_effect_get_param_by_name(t->effect, "color");
	}
	// Seed from the filter's name ("ujw:fx:<canvas>:<layer>:grain:<n>"): the same layer gets the same grain each run.
	uint32_t h = 2166136261u;
	for (const char *c = obs_source_get_name(src); c && *c; c++)
		h = (h ^ (uint8_t)*c) * 16777619u;
	t->seed = (float)(h % 4096u);
	pass_update(t, s);
	return t;
}

void pass_destroy(void *data)
{
	auto *t = static_cast<Pass *>(data);
	if (t->frozen) {
		obs_enter_graphics();
		freeze_free(t);
		obs_leave_graphics();
	}
	delete t; // the effect is shared (shared_effect)
}

void pass_tick(void *data, float)
{
	auto *t = static_cast<Pass *>(data);
	t->frame = (t->frame + 1) % 1009u; // a prime, small enough for exact float maths in the hash
	if (t->frozen && t->p[0] <= 0.001f) { // the freeze ended: its copy goes now, also when the item is not drawn
		obs_enter_graphics();
		freeze_free(t);
		obs_leave_graphics();
	}
}

// D491 d freeze-zoom (ujw_freeze.effect). p0 = the frozen frame's opacity (0: the live picture and no copy), p1 = its
// zoom (>= 1), p2, p3 = the zoom's centre (share of the width, height). The first frame with p0 > 0 copies the
// filter's target (the source's own frame: the freeze is the innermost filter) once, at its size; while p0 is 1 only
// the copy is drawn, zoomed; below 1 the live picture is drawn and the copy over it at that opacity (the way out: a
// crossfade). No other texture: the copy is the one GPU cost (w x h x 4 bytes).
void freeze_render(Pass *t, uint32_t w, uint32_t h)
{
	const float a = std::clamp(t->p[0].load(), 0.0f, 1.0f);
	if (a <= 0.001f) {
		freeze_free(t);
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	obs_source_t *target = obs_filter_get_target(t->ctx), *parent = obs_filter_get_parent(t->ctx);
	if (!t->frozen) {
		t->frozen = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
		gs_blend_state_push();
		gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
		const bool ok = t->frozen && target && parent && render_target(t->frozen, target, parent, w, h);
		gs_blend_state_pop();
		if (!ok) { // no copy this frame: the live picture, never nothing; the next frame tries again
			freeze_free(t);
			obs_source_skip_video_filter(t->ctx);
			return;
		}
		t->bytes = (uint64_t)w * h * 4;
	}
	gs_texture_t *tex = gs_texrender_get_texture(t->frozen);
	if (!tex) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (a < 0.999f)
		obs_source_skip_video_filter(t->ctx); // the live picture under the copy on its way out
	struct vec2 size;
	vec2_set(&size, (float)w, (float)h);
	struct vec4 p;
	vec4_set(&p, a, std::max(1.0f, t->p[1].load()), t->p[2].load(), t->p[3].load());
	if (t->p_size)
		gs_effect_set_vec2(t->p_size, &size);
	if (t->p_p)
		gs_effect_set_vec4(t->p_p, &p);
	gs_eparam_t *img = gs_effect_get_param_by_name(t->effect, "image");
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	gs_blend_state_push();
	gs_blend_function(GS_BLEND_ONE, GS_BLEND_INVSRCALPHA); // the shader gives premultiplied colour x opacity
	gs_effect_set_texture_srgb(img, tex);
	while (gs_effect_loop(t->effect, "Draw"))
		gs_draw_sprite(tex, 0, w, h);
	gs_blend_state_pop();
	gs_enable_framebuffer_srgb(prev_srgb);
}

void pass_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Pass *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx);
	const uint32_t w = target ? obs_source_get_base_width(target) : 0, h = target ? obs_source_get_base_height(target) : 0;
	if (t->kind == K_FREEZE && t->effect && w && h) {
		freeze_render(t, w, h);
		return;
	}
	if (t->kind == K_FREEZE)
		freeze_free(t);
	if (!t->effect || !w || !h || ((t->kind == K_NEON || t->kind == K_DIM || t->kind == K_TILT || t->kind == K_FREEZE) && t->p[0] <= 0.001f)) { // at rest: nothing
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	struct vec2 size;
	vec2_set(&size, (float)w, (float)h);
	struct vec4 p;
	vec4_set(&p, t->p[0], t->p[1], t->p[2], t->p[3]);
	if (t->kind == K_GRAIN) {
		p.z = (float)t->frame;
		p.w = t->seed;
	} else if (t->kind == K_NEON) { // rim and glow are % of the shorter side
		const float k = (float)std::min(w, h) / 100.0f;
		p.y *= k;
		p.z *= k;
	} else if (t->kind == K_SHAPE) { // radius, feather and border are % of the shorter side
		const float k = (float)std::min(w, h) / 100.0f;
		p.y *= k;
		p.z *= k;
		p.w *= k;
	}
	const uint32_t c = t->color;
	struct vec4 col;
	vec4_set(&col, (float)((c >> 16) & 0xff) / 255.0f, (float)((c >> 8) & 0xff) / 255.0f, (float)(c & 0xff) / 255.0f, 1.0f);
	if (t->p_size)
		gs_effect_set_vec2(t->p_size, &size);
	if (t->p_p)
		gs_effect_set_vec4(t->p_p, &p);
	if (t->p_color)
		gs_effect_set_vec4(t->p_color, &col);
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *pass_name(void *)
{
	return "Ujwalam shader pass";
}

Pass *pass_of(obs_source_t *f)
{
	const char *id = f ? obs_source_get_unversioned_id(f) : nullptr;
	return id && std::strcmp(id, PASS_ID) == 0 ? static_cast<Pass *>(obs_obj_get_data(f)) : nullptr;
}

// The ujw_pass kind for a D291 effect type, or null.
const char *pass_kind(const model::Effect &e)
{
	if (e.type == "vignette" || e.type == "grain" || e.type == "pixelate" || e.type == "posterize" || e.type == "chromatic")
		return e.type.c_str();
	if (e.type == "mirror" || e.type == "flip")
		return "flip";
	if (e.type == "opacity" || model::is_blend(e.type))
		return "opacity";
	if (e.type == "gradientMask")
		return "gradient";
	if (e.type == "circleMask" || e.type == "roundMask")
		return "shape";
	return nullptr;
}

// The shader's float4 p for the effect (see each .effect file).
void pass_params(const model::Effect &e, double *p)
{
	if (e.type == "vignette") {
		p[0] = e.amount;
		p[1] = e.size;
		p[2] = e.softness;
	} else if (e.type == "grain") {
		p[0] = e.amount;
		p[1] = e.size;
	} else if (e.type == "chromatic") { // D445
		p[0] = e.amount;
	} else if (e.type == "pixelate") {
		p[0] = e.size;
	} else if (e.type == "posterize") {
		p[0] = e.value;
	} else if (e.type == "mirror") {
		p[0] = 1;
	} else if (e.type == "flip") {
		p[1] = 1;
	} else if (e.type == "opacity" || model::is_blend(e.type)) {
		p[0] = e.opacity;
	} else if (e.type == "gradientMask") {
		const double a = e.angle * 3.14159265358979323846 / 180.0;
		p[0] = std::cos(a);
		p[1] = std::sin(a);
		p[2] = e.start;
		p[3] = e.end;
	} else if (e.type == "circleMask" || e.type == "roundMask") {
		p[0] = e.type == "roundMask" ? 1 : 0;
		p[1] = e.value; // % of the shorter side; pass_render turns these three into px
		p[2] = e.feather;
		p[3] = e.border;
	}
}

// --- ujw_lut (D517 L4b) ----------------------------------------------------------------------------------------------
// OBS's LUT filter (clut_filter, obs-filters color-grade-filter.c) with the same shader (ujw_lut.effect) and the same
// maths, but the file is read off the render thread. clut_filter reads its file in its update, which libobs defers to
// the video thread's next tick for every video source: a .cube of 33^3 entries is ~1 MB of text, so each new clut_filter
// stalled the render thread for ~10 ms, and a scene look swap (four layers, four new filters in one tick) for ~50 ms,
// i.e. 2-3 lagged frames per swap on air (measured, docs/evidence/2026-12-11-looks-l4b-grade-swap.md).
// Here the file is read in create (the caller's thread: the RPC thread under the studio lock, never the render
// thread), parsed once per file version (path, size, write time) into a small cache, and the texture is made with the
// graphics context held only for the upload. Settings: image_path (a .cube, or a 512 x 512 PNG as clut_filter reads
// it), clut_amount 0..1. An unreadable file draws the layer unchanged, as clut_filter does.

constexpr uint32_t LUT_PNG_WIDTH = 64;

struct LutData {
	bool one_d = false;
	bool png = false;
	uint32_t width = 0; // entries per side (cube) or LUT_PNG_WIDTH (png)
	gs_color_format format = GS_RGBA16F;
	std::vector<uint8_t> bytes; // the texture's data, as clut_filter uploads it
	vec3 domain_min{}, domain_max{};
};

bool lut_cube_entry(FILE *f, float *r, float *g, float *b)
{
	char line[256];
	while (std::fgets(line, sizeof(line), f))
		if (std::sscanf(line, "%f %f %f", r, g, b) == 3)
			return true;
	return false;
}

// load_cube_file of color-grade-filter.c: the same parse, the same half-float sRGB-to-linear values.
std::shared_ptr<LutData> lut_parse_cube(const std::string &path)
{
	FILE *f = os_fopen(path.c_str(), "rb");
	if (!f)
		return nullptr;
	auto d = std::make_shared<LutData>();
	vec3_set(&d->domain_min, 0.0f, 0.0f, 0.0f);
	vec3_set(&d->domain_max, 1.0f, 1.0f, 1.0f);
	float r = 0, g = 0, b = 0, v[3];
	unsigned u = 0, w1 = 0, w3 = 0;
	bool found = false;
	char line[256];
	while (std::fgets(line, sizeof(line), f)) {
		if (std::sscanf(line, "%f %f %f", &r, &g, &b) == 3) {
			found = true;
			break;
		} else if (std::sscanf(line, "DOMAIN_MIN %f %f %f", &v[0], &v[1], &v[2]) == 3) {
			vec3_set(&d->domain_min, v[0], v[1], v[2]);
		} else if (std::sscanf(line, "DOMAIN_MAX %f %f %f", &v[0], &v[1], &v[2]) == 3) {
			vec3_set(&d->domain_max, v[0], v[1], v[2]);
		} else if (std::sscanf(line, "LUT_1D_SIZE %u", &u) == 1) {
			w1 = u;
		} else if (std::sscanf(line, "LUT_3D_SIZE %u", &u) == 1) {
			w3 = u;
		}
	}
	const bool domain_ok = d->domain_min.x < d->domain_max.x && d->domain_min.y < d->domain_max.y &&
			       d->domain_min.z < d->domain_max.z;
	// a 3D LUT past 65 per side (65^3 half RGBA = about 2 MB) or a 1D LUT past 16384 is refused: a bigger one is a long
	// parse and texture upload while a look swaps on air (review LOW 1, 2)
	const uint32_t width = w1 > 0 ? w1 : w3;
	const uint32_t cap = w1 > 0 ? 16384u : 65u;
	if (!domain_ok || !found || width == 0 || width > cap) {
		std::fclose(f);
		if (!domain_ok)
			hlog::warn("lut %s: invalid domain", path.c_str());
		if (width > cap)
			hlog::warn("lut %s: size %u is past the %u limit for a %s LUT", path.c_str(), width, cap, w1 > 0 ? "1D" : "3D");
		return nullptr;
	}
	d->one_d = w1 > 0;
	d->width = width;
	const size_t n = d->one_d ? width : (size_t)width * width * width;
	// a 1D LUT is a width x 1 texture (clut_filter allocates width^3 entries for it but uploads only the first row)
	d->bytes.assign(n * 4 * sizeof(half), 0);
	auto *out = reinterpret_cast<half *>(d->bytes.data());
	bool ok = true;
	for (size_t i = 0; i < n; i++) {
		if (!ok) {
			d.reset();
			break;
		}
		*out++ = half_from_float(gs_srgb_nonlinear_to_linear(r));
		*out++ = half_from_float(gs_srgb_nonlinear_to_linear(g));
		*out++ = half_from_float(gs_srgb_nonlinear_to_linear(b));
		*out++ = half_from_bits(0x3c00); // 1.0
		ok = lut_cube_entry(f, &r, &g, &b);
	}
	std::fclose(f);
	return d;
}

// make_clut_texture_png of color-grade-filter.c: the 512 x 512 image's 8 x 8 tiles become the 64^3 volume.
std::shared_ptr<LutData> lut_parse_png(const std::string &path)
{
	gs_image_file_t img = {};
	gs_image_file_init(&img, path.c_str()); // decodes on this thread; no texture is made
	std::shared_ptr<LutData> d;
	const uint32_t bpp = img.loaded ? gs_get_format_bpp(img.format) : 0;
	// Only the layout the indexing below handles: 512 x 512, 8 x 8 tiles of 64 (review: other shapes read out of
	// bounds). Anything else is refused; the layer then shows ungraded with a log line, nothing throws.
	constexpr uint32_t tiles = 8, side = tiles * LUT_PNG_WIDTH;
	if (img.loaded && (img.cx != side || img.cy != side))
		hlog::warn("lut %s is %ux%u; a PNG LUT must be %ux%u", path.c_str(), img.cx, img.cy, side, side);
	if (img.loaded && img.texture_data && img.cx == side && img.cy == side && bpp % 8 == 0 && bpp >= 8 &&
	    bpp <= 128) {
		d = std::make_shared<LutData>();
		vec3_set(&d->domain_min, 0.0f, 0.0f, 0.0f);
		vec3_set(&d->domain_max, 1.0f, 1.0f, 1.0f);
		d->png = true;
		d->width = LUT_PNG_WIDTH;
		d->format = img.format;
		const uint64_t px = bpp / 8, total = px * img.cx * img.cy; // the decoder's buffer is cx * cy * px
		d->bytes.resize((size_t)px * LUT_PNG_WIDTH * LUT_PNG_WIDTH * LUT_PNG_WIDTH);
		uint8_t *cur = d->bytes.data();
		for (uint32_t z = 0; z < LUT_PNG_WIDTH && d; ++z) {
			const uint64_t zx = (uint64_t)(z % tiles) * LUT_PNG_WIDTH, zy = (uint64_t)(z / tiles) * LUT_PNG_WIDTH;
			for (uint32_t y = 0; y < LUT_PNG_WIDTH && d; ++y)
				for (uint32_t x = 0; x < LUT_PNG_WIDTH; ++x) {
					const uint64_t at = px * ((uint64_t)img.cx * (zy + y) + zx + x);
					if (zy + y >= img.cy || zx + x >= img.cx || at + px > total) {
						d.reset();
						break;
					}
					std::memcpy(cur, &img.texture_data[at], (size_t)px);
					cur += px;
				}
		}
	}
	obs_enter_graphics(); // gs_image_file_free destroys a texture (none here) and wants the context
	gs_image_file_free(&img);
	obs_leave_graphics();
	return d;
}

// One parse per file version, shared by every filter that shows it (a look swap reuses the looks' files).
std::shared_ptr<const LutData> lut_load(const std::string &path)
{
	static std::mutex lock;
	static std::map<std::string, std::pair<uint64_t, std::shared_ptr<const LutData>>> cache;
	static uint64_t tick = 0;
	std::error_code ec;
	const auto fp = std::filesystem::u8path(path);
	const auto size = std::filesystem::file_size(fp, ec);
	if (ec)
		return nullptr;
	const auto mtime = std::filesystem::last_write_time(fp, ec).time_since_epoch().count();
	if (ec)
		return nullptr;
	const std::string key = path + "|" + std::to_string(size) + "|" + std::to_string((long long)mtime);
	{
		std::lock_guard<std::mutex> g(lock);
		if (auto it = cache.find(key); it != cache.end()) {
			it->second.first = ++tick;
			return it->second.second;
		}
	}
	const char *ext = os_get_path_extension(path.c_str());
	std::shared_ptr<const LutData> d = ext && astrcmpi(ext, ".cube") == 0 ? lut_parse_cube(path) : lut_parse_png(path);
	if (!d) {
		hlog::warn("lut %s could not be read; the layer shows ungraded", path.c_str());
		return nullptr;
	}
	// the file changed while it was read: use this parse once, but never cache it under the old key (review LOW 3)
	std::error_code ec2;
	const auto size2 = std::filesystem::file_size(fp, ec2);
	const auto mtime2 = ec2 ? mtime : std::filesystem::last_write_time(fp, ec2).time_since_epoch().count();
	if (ec2 || size2 != size || mtime2 != mtime)
		return d;
	std::lock_guard<std::mutex> g(lock);
	if (cache.size() >= 16 && cache.find(key) == cache.end()) { // LRU bound: evict only the least recently used entry
		auto oldest = cache.begin();
		for (auto it = cache.begin(); it != cache.end(); ++it)
			if (it->second.first < oldest->second.first)
				oldest = it;
		cache.erase(oldest);
	}
	cache[key] = {++tick, d};
	return d;
}

struct Lut {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_texture_t *tex = nullptr; // made in create, freed in destroy
	bool one_d = false;
	vec3 scale{}, offset{}, domain_min{}, domain_max{};
	std::atomic<float> amount{1};
	std::atomic<const char *> tech{"DrawAlpha3D"};
};

// The technique clut_filter picks (passthrough_alpha is never set here, its default false).
void lut_pick_tech(Lut *t)
{
	const bool domain = t->domain_min.x > 0.f || t->domain_min.y > 0.f || t->domain_min.z > 0.f || t->domain_max.x < 1.f ||
			    t->domain_max.y < 1.f || t->domain_max.z < 1.f;
	t->tech = t->one_d ? "Draw1D" : domain ? "DrawDomain3D" : t->amount < 1.0f ? "DrawAmount3D" : "DrawAlpha3D";
}

// Only the amount: a new file means a new filter (the chain is rebuilt, D260), so no file is ever read here (this runs
// on the video thread when libobs defers it).
void lut_update(void *data, obs_data_t *s)
{
	auto *t = static_cast<Lut *>(data);
	t->amount = (float)std::clamp(obs_data_get_double(s, "clut_amount"), 0.0, 1.0);
	lut_pick_tech(t);
}

void *lut_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Lut();
	t->ctx = src;
	t->effect = make_effect(ujw_lut_effect, "ujw_lut.effect");
	t->amount = (float)std::clamp(obs_data_get_double(s, "clut_amount"), 0.0, 1.0);
	const char *path = obs_data_get_string(s, "image_path");
	std::shared_ptr<const LutData> d = path && *path ? lut_load(path) : nullptr;
	if (d) {
		t->one_d = d->one_d;
		t->domain_min = d->domain_min;
		t->domain_max = d->domain_max;
		const uint8_t *bytes = d->bytes.data();
		obs_enter_graphics();
		t->tex = d->one_d ? gs_texture_create(d->width, 1, d->format, 1, &bytes, 0)
				  : gs_voltexture_create(d->width, d->width, d->width, d->format, 1, &bytes, 0);
		obs_leave_graphics();
		if (!t->tex)
			hlog::warn("lut %s: the texture could not be made; the layer shows ungraded", path);
		if (d->png) { // clut_filter's scale and offset for the 64-wide volume of a png
			const float wi = 1.0f / (float)LUT_PNG_WIDTH;
			vec3_set(&t->scale, 1.0f - wi, 1.0f - wi, 1.0f - wi);
			vec3_set(&t->offset, 0.5f * wi, 0.5f * wi, 0.5f * wi);
		} else {
			struct vec3 dscale;
			vec3_sub(&dscale, &t->domain_max, &t->domain_min);
			const float wm1 = (float)(d->width - 1);
			vec3_set(&t->scale, wm1, wm1, wm1);
			vec3_div(&t->scale, &t->scale, &dscale);
			vec3_neg(&t->offset, &t->domain_min);
			vec3_mul(&t->offset, &t->offset, &t->scale);
			vec3_divf(&t->scale, &t->scale, (float)d->width); // normalised UVW
			vec3_addf(&t->offset, &t->offset, 0.5f);
			vec3_divf(&t->offset, &t->offset, (float)d->width);
		}
	}
	lut_pick_tech(t);
	return t;
}

void lut_destroy(void *data)
{
	auto *t = static_cast<Lut *>(data);
	if (t->tex) {
		obs_enter_graphics();
		gs_texture_destroy(t->tex);
		obs_leave_graphics();
	}
	delete t; // the effect is shared (make_effect)
}

const enum gs_color_space LUT_SPACES[] = {GS_CS_SRGB, GS_CS_SRGB_16F, GS_CS_709_EXTENDED};

void lut_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Lut *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx);
	if (!target || !t->tex || !t->effect) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	const enum gs_color_space space = obs_source_get_color_space(target, OBS_COUNTOF(LUT_SPACES), LUT_SPACES);
	if (space == GS_CS_709_EXTENDED) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin_with_color_space(t->ctx, gs_get_format_from_space(space), space,
							       OBS_ALLOW_DIRECT_RENDERING))
		return;
	// every parameter set each draw: the effect is shared by every LUT filter (make_effect)
	gs_effect_set_texture_srgb(gs_effect_get_param_by_name(t->effect, t->one_d ? "clut_1d" : "clut_3d"), t->tex);
	gs_effect_set_float(gs_effect_get_param_by_name(t->effect, "clut_amount"), t->amount);
	gs_effect_set_vec3(gs_effect_get_param_by_name(t->effect, "clut_scale"), &t->scale);
	gs_effect_set_vec3(gs_effect_get_param_by_name(t->effect, "clut_offset"), &t->offset);
	gs_effect_set_vec3(gs_effect_get_param_by_name(t->effect, "domain_min"), &t->domain_min);
	gs_effect_set_vec3(gs_effect_get_param_by_name(t->effect, "domain_max"), &t->domain_max);
	gs_blend_state_push();
	gs_blend_function(GS_BLEND_ONE, GS_BLEND_INVSRCALPHA);
	obs_source_process_filter_tech_end(t->ctx, t->effect, 0, 0, t->tech);
	gs_blend_state_pop();
}

enum gs_color_space lut_color_space(void *data, size_t, const enum gs_color_space *)
{
	auto *t = static_cast<Lut *>(data);
	return obs_source_get_color_space(obs_filter_get_target(t->ctx), OBS_COUNTOF(LUT_SPACES), LUT_SPACES);
}

const char *lut_name(void *)
{
	return "Ujwalam LUT";
}

// --- ujw_image_mask (D291) -------------------------------------------------------------------------------------------
// Alpha from an image file, stretched over the layer. The file is decoded when the filter is created (gs_image_file);
// feather blurs the mask once (the blur's Gaussian, sigma = feather / 2 mask px) on the first frame and keeps it.

struct ImageMask {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_mask = nullptr, *p_p = nullptr;
	gs_image_file_t image = {};
	Gauss g;
	bool alpha = false, invert = false;
	double feather = 0;
	bool prepared = false;          // graphics thread only
	gs_texture_t *mask = nullptr;   // the (feathered) mask; owned by image or by g
};

void *imask_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new ImageMask();
	t->ctx = src;
	t->effect = make_effect(ujw_image_mask_effect, "ujw_image_mask.effect");
	if (t->effect) {
		t->p_mask = gs_effect_get_param_by_name(t->effect, "mask");
		t->p_p = gs_effect_get_param_by_name(t->effect, "p");
	}
	t->alpha = std::strcmp(obs_data_get_string(s, "channel"), "alpha") == 0;
	t->invert = obs_data_get_bool(s, "invert");
	t->feather = std::clamp(obs_data_get_double(s, "feather"), 0.0, 100.0);
	gs_image_file_init(&t->image, obs_data_get_string(s, "path"));
	obs_enter_graphics();
	gs_image_file_init_texture(&t->image);
	obs_leave_graphics();
	if (!t->image.loaded)
		hlog::error("image mask %s: the image did not load", obs_source_get_name(src));
	if (t->feather > 0)
		gauss_create(t->g);
	return t;
}

void imask_destroy(void *data)
{
	auto *t = static_cast<ImageMask *>(data);
	if (t->feather > 0)
		gauss_destroy(t->g);
	obs_enter_graphics();
	gs_image_file_free(&t->image);
	obs_leave_graphics();
	delete t;
}

void imask_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<ImageMask *>(data);
	if (!t->effect || !t->image.texture) { // a mask that did not load hides nothing
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!t->prepared) {
		t->prepared = true;
		t->mask = t->image.texture;
		if (t->feather > 0) {
			gs_blend_state_push();
			gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
			const double sigma = t->feather / 2.0;
			t->mask = gauss_run(t->g, t->image.texture, t->image.cx, t->image.cy, sigma, sigma);
			gs_blend_state_pop();
		}
	}
	if (!t->mask || !obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING)) {
		if (!t->mask)
			obs_source_skip_video_filter(t->ctx);
		return;
	}
	struct vec4 p;
	vec4_set(&p, t->alpha ? 1.0f : 0.0f, t->invert ? 1.0f : 0.0f, 0.0f, 0.0f);
	gs_effect_set_texture(t->p_mask, t->mask);
	gs_effect_set_vec4(t->p_p, &p);
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *imask_name(void *)
{
	return "Ujwalam image mask";
}

// --- face AI filters (D295 proposed): ujw_person_mask, ujw_face_frame, ujw_face_sticker ------------------------------
// They read the face link (face.h) for the camera behind their wrapper: the link analyses that SHARED source at its
// own size, so a mask or face point is in 0..1 of the source; the wrapper's placement crop is mapped here. Put face
// effects first in a layer's list: an effect before them that moves or resizes the picture (mirror, cornerPin,
// shadow ...) is not taken into account. Without a link, worker or fresh result they draw the plain layer.

const char *PERSON_ID = "ujw_person_mask";
const char *FRAME_ID = "ujw_face_frame";
const char *STICKER_ID = "ujw_face_sticker";

// The camera source behind a filter's wrapper and the wrapper's left / top crop (source px). False if the filter
// does not sit on an effects wrapper.
bool wrap_info(obs_source_t *parent, obs_source_t *&cam, int &cl, int &ct)
{
	if (!parent || std::strcmp(obs_source_get_id(parent), WRAP_ID) != 0)
		return false;
	auto *w = static_cast<Wrap *>(obs_obj_get_data(parent));
	if (!w || !w->target)
		return false;
	cam = w->target;
	cl = w->l;
	ct = w->t;
	return true;
}

struct Person {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_image = nullptr, *p_bg = nullptr, *p_mask = nullptr, *p_map = nullptr, *p_p = nullptr,
		    *p_color = nullptr;
	Gauss g; // blur mode only
	gs_texrender_t *base = nullptr;
	gs_image_file_t image = {}; // replace mode with a file
	int mode = 0;               // 0 remove, 1 blur, 2 replace colour, 3 replace image
	float threshold = 0.5f, feather = 0.1f, smoothing = 0, strength = 20;
	uint32_t color = 0x00b140;
	bool processed = false;
	gs_texture_t *in = nullptr, *bg = nullptr;
};

void *person_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Person();
	t->ctx = src;
	t->effect = make_effect(ujw_person_mask_effect, "ujw_person_mask.effect");
	if (t->effect) {
		t->p_image = gs_effect_get_param_by_name(t->effect, "image");
		t->p_bg = gs_effect_get_param_by_name(t->effect, "bg");
		t->p_mask = gs_effect_get_param_by_name(t->effect, "mask");
		t->p_map = gs_effect_get_param_by_name(t->effect, "maskmap");
		t->p_p = gs_effect_get_param_by_name(t->effect, "p");
		t->p_color = gs_effect_get_param_by_name(t->effect, "color");
	}
	const char *mode = obs_data_get_string(s, "mode");
	const char *path = obs_data_get_string(s, "path");
	t->mode = std::strcmp(mode, "blur") == 0 ? 1 : std::strcmp(mode, "replace") == 0 ? (path && *path ? 3 : 2) : 0;
	t->threshold = (float)std::clamp(obs_data_get_double(s, "threshold"), 0.0, 1.0);
	t->feather = (float)std::clamp(obs_data_get_double(s, "feather"), 0.0, 1.0);
	t->smoothing = (float)std::clamp(obs_data_get_double(s, "smoothing"), 0.0, 0.95);
	t->strength = (float)std::clamp(obs_data_get_double(s, "strength"), 1.0, 100.0);
	t->color = (uint32_t)obs_data_get_int(s, "color") & 0xffffff;
	if (t->mode == 1)
		gauss_create(t->g);
	if (t->mode == 3) {
		gs_image_file_init(&t->image, path);
		obs_enter_graphics();
		gs_image_file_init_texture(&t->image);
		obs_leave_graphics();
		if (!t->image.loaded) {
			hlog::error("person mask %s: the replacement image did not load; using the colour", obs_source_get_name(src));
			t->mode = 2;
		}
	}
	obs_enter_graphics();
	t->base = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
	obs_leave_graphics();
	return t;
}

void person_destroy(void *data)
{
	auto *t = static_cast<Person *>(data);
	if (t->mode == 1)
		gauss_destroy(t->g);
	obs_enter_graphics();
	gs_image_file_free(&t->image);
	gs_texrender_destroy(t->base);
	obs_leave_graphics();
	delete t;
}

void person_tick(void *data, float)
{
	static_cast<Person *>(data)->processed = false;
}

void person_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Person *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx), *parent = obs_filter_get_parent(t->ctx), *cam = nullptr;
	const uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	int cl = 0, ct = 0;
	face::Link *link = face::get();
	if (link && wrap_info(parent, cam, cl, ct))
		link->use(cam, face::kWantMask, t->smoothing);
	float weight = 0;
	gs_texture_t *mask = link && cam ? link->mask(cam, weight) : nullptr;
	const uint32_t sw = cam ? obs_source_get_width(cam) : 0, sh = cam ? obs_source_get_height(cam) : 0;
	if (!t->effect || !mask || weight <= 0 || !cx || !cy || !sw || !sh) { // no fresh mask: the plain camera
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!t->processed) { // once per frame, however many times the item is drawn
		gs_blend_state_push();
		gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
		t->in = render_target(t->base, target, parent, cx, cy);
		t->bg = t->mode == 1 && t->in ? gauss_run(t->g, t->in, cx, cy, t->strength * 0.5, t->strength * 0.5)
			: t->mode == 3 ? t->image.texture
				       : t->in;
		gs_blend_state_pop();
		t->processed = true;
	}
	if (!t->in || !t->bg)
		return;
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	struct vec4 map, p, col;
	vec4_set(&map, (float)cx / (float)sw, (float)cy / (float)sh, (float)cl / (float)sw, (float)ct / (float)sh);
	vec4_set(&p, t->threshold, t->feather, t->mode == 0 ? 0.0f : t->mode == 2 ? 2.0f : 1.0f, weight);
	const uint32_t c = t->color;
	vec4_set(&col, srgb_to_linear((float)((c >> 16) & 0xff) / 255.0f), srgb_to_linear((float)((c >> 8) & 0xff) / 255.0f),
		 srgb_to_linear((float)(c & 0xff) / 255.0f), 1.0f);
	gs_effect_set_texture_srgb(t->p_image, t->in);
	gs_effect_set_texture_srgb(t->p_bg, t->bg);
	gs_effect_set_texture(t->p_mask, mask);
	gs_effect_set_vec4(t->p_map, &map);
	gs_effect_set_vec4(t->p_p, &p);
	gs_effect_set_vec4(t->p_color, &col);
	while (gs_effect_loop(t->effect, "Draw"))
		gs_draw_sprite(t->in, 0, cx, cy);
	gs_enable_framebuffer_srgb(prev_srgb);
}

const char *person_name(void *)
{
	return "Ujwalam person mask";
}

// autoFrame: a pan / zoom crop that keeps the face centred. C++ twin of services/face/face_post.py autoframe_target and
// ease_rect (same numbers): crop height = 1 / zoom of the layer, same aspect as the layer; the crop's centre follows
// the face only when it leaves `deadzone` of the crop; eased with time constant `smoothing` s; no face for 1 s eases
// back to the whole layer.
struct Frame {
	obs_source_t *ctx = nullptr;
	gs_effect_t *effect = nullptr;
	gs_eparam_t *p_rect = nullptr;
	float zoom = 1.6f, smoothing = 0.5f, deadzone = 0.1f;
	double rect[4] = {0, 0, 1, 1};
	double center[2] = {0.5, 0.5};
	bool has_center = false, stepped = false;
	int64_t last_face_ms = 0;
	float dt = 0;
};

constexpr int64_t kFrameHoldMs = 1000;

void *frame_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Frame();
	t->ctx = src;
	t->effect = make_effect(ujw_face_frame_effect, "ujw_face_frame.effect");
	if (t->effect)
		t->p_rect = gs_effect_get_param_by_name(t->effect, "rect");
	t->zoom = (float)std::clamp(obs_data_get_double(s, "zoom"), 1.0, 4.0);
	t->smoothing = (float)std::clamp(obs_data_get_double(s, "smoothing"), 0.0, 5.0);
	t->deadzone = (float)std::clamp(obs_data_get_double(s, "deadzone"), 0.0, 0.5);
	return t;
}

void frame_destroy(void *data)
{
	auto *t = static_cast<Frame *>(data);
	// the effect is shared (make_effect)
	delete t;
}

void frame_tick(void *data, float seconds)
{
	auto *t = static_cast<Frame *>(data);
	t->dt += seconds;
	t->stepped = false;
}

void frame_step(Frame *t, obs_source_t *cam, int cl, int ct, uint32_t cx, uint32_t cy)
{
	face::Link *link = face::get();
	face::Face f;
	double tgt[4];
	std::memcpy(tgt, t->rect, sizeof tgt);
	const uint32_t sw = cam ? obs_source_get_width(cam) : 0, sh = cam ? obs_source_get_height(cam) : 0;
	const int64_t now = (int64_t)(os_gettime_ns() / 1000000);
	if (link && cam) {
		link->use(cam, face::kWantLandmarks, 0);
		if (sw && sh && link->face(cam, f) && std::isfinite(f.box[0] + f.box[1] + f.box[2] + f.box[3])) {
			// face centre in 0..1 of this layer (the wrapper shows a crop of the source)
			// face.cpp validated the box (finite, bounded); the clamp keeps the crop maths finite whatever arrives
			const double fx = std::clamp((double)((f.box[0] + f.box[2] / 2) * sw - cl) / cx, -1.0, 2.0),
				     fy = std::clamp((double)((f.box[1] + f.box[3] / 2) * sh - ct) / cy, -1.0, 2.0);
			const double w = 1.0 / t->zoom, h = w;
			double ccx = fx, ccy = fy;
			if (t->has_center && t->deadzone > 0) {
				const double dzx = t->deadzone * w, dzy = t->deadzone * h;
				ccx = std::fabs(fx - t->center[0]) <= dzx ? t->center[0] : fx - std::copysign(dzx, fx - t->center[0]);
				ccy = std::fabs(fy - t->center[1]) <= dzy ? t->center[1] : fy - std::copysign(dzy, fy - t->center[1]);
			}
			tgt[0] = std::clamp(ccx - w / 2, 0.0, 1.0 - w);
			tgt[1] = std::clamp(ccy - h / 2, 0.0, 1.0 - h);
			tgt[2] = w;
			tgt[3] = h;
			t->center[0] = tgt[0] + w / 2;
			t->center[1] = tgt[1] + h / 2;
			t->has_center = true;
			t->last_face_ms = now;
		}
	}
	if (now - t->last_face_ms > kFrameHoldMs) {
		tgt[0] = tgt[1] = 0;
		tgt[2] = tgt[3] = 1;
		t->has_center = false;
	}
	const double k = t->smoothing <= 0 ? 1.0 : 1.0 - std::exp(-std::max(0.0f, t->dt) / t->smoothing);
	for (int i = 0; i < 4; i++)
		t->rect[i] += (tgt[i] - t->rect[i]) * k;
	t->dt = 0;
}

void frame_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Frame *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx), *parent = obs_filter_get_parent(t->ctx), *cam = nullptr;
	const uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	int cl = 0, ct = 0;
	if (!t->effect || !cx || !cy || !wrap_info(parent, cam, cl, ct)) {
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!t->stepped) {
		frame_step(t, cam, cl, ct, cx, cy);
		t->stepped = true;
	}
	if (t->rect[2] >= 0.999 && t->rect[3] >= 0.999) { // whole layer: nothing to do
		obs_source_skip_video_filter(t->ctx);
		return;
	}
	if (!obs_source_process_filter_begin(t->ctx, GS_RGBA, OBS_NO_DIRECT_RENDERING))
		return;
	struct vec4 r;
	vec4_set(&r, (float)t->rect[0], (float)t->rect[1], (float)t->rect[2], (float)t->rect[3]);
	gs_effect_set_vec4(t->p_rect, &r);
	obs_source_process_filter_end(t->ctx, t->effect, 0, 0);
}

const char *frame_name(void *)
{
	return "Ujwalam auto frame";
}

// faceSticker: an image pinned to the face (C++ twin of services/face/face_post.py sticker_transform): width = scale x
// the distance between the eye centres, centred on the anchor plus offset (eye distances, in the face's own frame),
// turned with the head's roll. Hidden while there is no fresh face.
struct Sticker {
	obs_source_t *ctx = nullptr;
	gs_image_file_t image = {};
	int anchor = 0; // eyes, nose, forehead, mouth
	float scale = 1, ox = 0, oy = 0;
};

void *sticker_create(obs_data_t *s, obs_source_t *src)
{
	auto *t = new Sticker();
	t->ctx = src;
	const char *a = obs_data_get_string(s, "anchor");
	t->anchor = std::strcmp(a, "nose") == 0 ? 1 : std::strcmp(a, "forehead") == 0 ? 2 : std::strcmp(a, "mouth") == 0 ? 3 : 0;
	t->scale = (float)std::clamp(obs_data_get_double(s, "scale"), 0.1, 10.0);
	t->ox = (float)std::clamp(obs_data_get_double(s, "offsetX"), -5.0, 5.0);
	t->oy = (float)std::clamp(obs_data_get_double(s, "offsetY"), -5.0, 5.0);
	gs_image_file_init(&t->image, obs_data_get_string(s, "path"));
	obs_enter_graphics();
	gs_image_file_init_texture(&t->image);
	obs_leave_graphics();
	if (!t->image.loaded)
		hlog::error("face sticker %s: the image did not load", obs_source_get_name(src));
	return t;
}

void sticker_destroy(void *data)
{
	auto *t = static_cast<Sticker *>(data);
	obs_enter_graphics();
	gs_image_file_free(&t->image);
	obs_leave_graphics();
	delete t;
}

void sticker_render(void *data, gs_effect_t *)
{
	auto *t = static_cast<Sticker *>(data);
	obs_source_t *target = obs_filter_get_target(t->ctx), *parent = obs_filter_get_parent(t->ctx), *cam = nullptr;
	const uint32_t cx = target ? obs_source_get_base_width(target) : 0, cy = target ? obs_source_get_base_height(target) : 0;
	int cl = 0, ct = 0;
	face::Link *link = face::get();
	face::Face f;
	bool have = false;
	if (link && wrap_info(parent, cam, cl, ct)) {
		link->use(cam, face::kWantLandmarks, 0);
		have = link->face(cam, f);
	}
	const uint32_t sw = cam ? obs_source_get_width(cam) : 0, sh = cam ? obs_source_get_height(cam) : 0;
	obs_source_skip_video_filter(t->ctx); // the layer itself, unchanged
	if (!have || !t->image.texture || !cx || !cy || !sw || !sh)
		return;
	auto px = [&](int i, double &x, double &y) { // landmark i in this layer's px
		x = f.pts[i * 3] * sw - cl;
		y = f.pts[i * 3 + 1] * sh - ct;
	};
	double ax, ay, bx, by, rx, ry, lx, ly;
	px(33, ax, ay);
	px(133, bx, by);
	rx = (ax + bx) / 2;
	ry = (ay + by) / 2;
	px(263, ax, ay);
	px(362, bx, by);
	lx = (ax + bx) / 2;
	ly = (ay + by) / 2;
	const double eye = std::hypot(lx - rx, ly - ry), roll = std::atan2(ly - ry, lx - rx);
	if (!std::isfinite(eye) || !std::isfinite(roll))
		return; // face.cpp validates every point; never let a bad one reach the conversions below
	double qx = (rx + lx) / 2, qy = (ry + ly) / 2;
	if (t->anchor == 1)
		px(1, qx, qy);
	else if (t->anchor == 2)
		px(10, qx, qy);
	else if (t->anchor == 3) {
		px(13, ax, ay);
		px(14, bx, by);
		qx = (ax + bx) / 2;
		qy = (ay + by) / 2;
	}
	const double dx = t->ox * eye, dy = t->oy * eye, c = std::cos(roll), s = std::sin(roll);
	qx += c * dx - s * dy;
	qy += s * dx + c * dy;
	// Checked right before the float -> uint32_t conversions of gs_draw_sprite: finite, at least 1 px, at most kMaxPx.
	constexpr double kMaxPx = 16384.0;
	const double wd = t->scale * eye, hd = wd * (double)t->image.cy / (double)std::max(1u, t->image.cx);
	if (!std::isfinite(wd) || !std::isfinite(hd) || !std::isfinite(qx) || !std::isfinite(qy) || wd < 1 || hd < 1 ||
	    wd > kMaxPx || hd > kMaxPx)
		return;
	const float w = (float)wd, h = (float)hd;
	gs_effect_t *e = obs_get_base_effect(OBS_EFFECT_DEFAULT);
	gs_blend_state_push();
	gs_blend_function_separate(GS_BLEND_SRCALPHA, GS_BLEND_INVSRCALPHA, GS_BLEND_ONE, GS_BLEND_INVSRCALPHA);
	const bool prev_srgb = gs_framebuffer_srgb_enabled();
	gs_enable_framebuffer_srgb(true);
	gs_matrix_push();
	gs_matrix_translate3f((float)qx, (float)qy, 0.0f);
	gs_matrix_rotaa4f(0.0f, 0.0f, 1.0f, (float)roll);
	gs_matrix_translate3f(-w / 2, -h / 2, 0.0f);
	gs_effect_set_texture_srgb(gs_effect_get_param_by_name(e, "image"), t->image.texture);
	while (gs_effect_loop(e, "Draw"))
		gs_draw_sprite(t->image.texture, 0, (uint32_t)w, (uint32_t)h);
	gs_matrix_pop();
	gs_enable_framebuffer_srgb(prev_srgb);
	gs_blend_state_pop();
}

const char *sticker_name(void *)
{
	return "Ujwalam face sticker";
}

} // namespace

enum obs_blending_type blending(const std::vector<model::Effect> &effects)
{
	for (auto &e : effects) {
		if (e.type == "blendAdd")
			return OBS_BLEND_ADDITIVE;
		if (e.type == "blendSubtract")
			return OBS_BLEND_SUBTRACT;
		if (e.type == "blendScreen")
			return OBS_BLEND_SCREEN;
		if (e.type == "blendMultiply")
			return OBS_BLEND_MULTIPLY;
		if (e.type == "blendLighten")
			return OBS_BLEND_LIGHTEN;
		if (e.type == "blendDarken")
			return OBS_BLEND_DARKEN;
	}
	return OBS_BLEND_NORMAL;
}

void register_types()
{
	struct obs_source_info w = {};
	w.id = WRAP_ID;
	w.type = OBS_SOURCE_TYPE_INPUT;
	w.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_COMPOSITE | OBS_SOURCE_CUSTOM_DRAW | OBS_SOURCE_SRGB; // composite: audio_render, like a scene
	w.get_name = wrap_name;
	w.create = wrap_create;
	w.destroy = wrap_destroy;
	w.update = wrap_update;
	w.get_width = wrap_width;
	w.get_height = wrap_height;
	w.video_render = wrap_render;
	w.enum_active_sources = wrap_enum;
	w.enum_all_sources = wrap_enum;
	w.audio_render = wrap_audio_render;
	obs_register_source(&w);

	struct obs_source_info b = {};
	b.id = BLUR_ID;
	b.type = OBS_SOURCE_TYPE_FILTER;
	b.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	b.get_name = blur_name;
	b.create = blur_create;
	b.destroy = blur_destroy;
	b.update = blur_update;
	b.video_tick = blur_tick;
	b.video_render = blur_render;
	obs_register_source(&b);

	struct obs_source_info r = {};
	r.id = ROUND_ID;
	r.type = OBS_SOURCE_TYPE_FILTER;
	r.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	r.get_name = round_name;
	r.create = round_create;
	r.destroy = round_destroy;
	r.update = round_update;
	r.video_render = round_render;
	obs_register_source(&r);

	struct obs_source_info sh = {};
	sh.id = SHADOW_ID;
	sh.type = OBS_SOURCE_TYPE_FILTER;
	sh.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	sh.get_name = shadow_name;
	sh.create = shadow_create;
	sh.destroy = shadow_destroy;
	sh.update = shadow_update;
	sh.get_width = shadow_width;
	sh.get_height = shadow_height;
	sh.video_tick = shadow_tick;
	sh.video_render = shadow_render;
	obs_register_source(&sh);

	struct obs_source_info tn = {};
	tn.id = TONER_ID;
	tn.type = OBS_SOURCE_TYPE_FILTER;
	tn.output_flags = OBS_SOURCE_VIDEO;
	tn.get_name = toner_name;
	tn.create = toner_create;
	tn.destroy = toner_destroy;
	tn.update = toner_update;
	tn.video_render = toner_render;
	obs_register_source(&tn);

	struct obs_source_info pn = {};
	pn.id = PIN_ID;
	pn.type = OBS_SOURCE_TYPE_FILTER;
	pn.output_flags = OBS_SOURCE_VIDEO;
	pn.get_name = pin_name;
	pn.create = pin_create;
	pn.destroy = pin_destroy;
	pn.update = pin_update;
	pn.video_render = pin_render;
	obs_register_source(&pn);

	struct obs_source_info bl = {};
	bl.id = BLINDS_ID;
	bl.type = OBS_SOURCE_TYPE_FILTER;
	bl.output_flags = OBS_SOURCE_VIDEO;
	bl.get_name = blinds_name;
	bl.create = blinds_create;
	bl.destroy = blinds_destroy;
	bl.update = blinds_update;
	bl.video_render = blinds_render;
	obs_register_source(&bl);
	hlog::info("effect source types registered: %s, %s, %s, %s, %s, %s", WRAP_ID, BLUR_ID, ROUND_ID, SHADOW_ID, TONER_ID,
		   PIN_ID);
	hlog::info("effect source type registered: %s", BLINDS_ID);

	struct obs_source_info ps = {};
	ps.id = PASS_ID;
	ps.type = OBS_SOURCE_TYPE_FILTER;
	ps.output_flags = OBS_SOURCE_VIDEO;
	ps.get_name = pass_name;
	ps.create = pass_create;
	ps.destroy = pass_destroy;
	ps.update = pass_update;
	ps.video_tick = pass_tick;
	ps.video_render = pass_render;
	obs_register_source(&ps);

	struct obs_source_info im = {};
	im.id = IMAGE_MASK_ID;
	im.type = OBS_SOURCE_TYPE_FILTER;
	im.output_flags = OBS_SOURCE_VIDEO;
	im.get_name = imask_name;
	im.create = imask_create;
	im.destroy = imask_destroy;
	im.video_render = imask_render;
	obs_register_source(&im);
	struct obs_source_info lo = {};
	lo.id = LOCAL_ID;
	lo.type = OBS_SOURCE_TYPE_FILTER;
	lo.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	lo.get_name = local_name;
	lo.create = local_create;
	lo.destroy = local_destroy;
	lo.update = local_update;
	lo.video_tick = local_tick;
	lo.video_render = local_render;
	obs_register_source(&lo);
	struct obs_source_info lu = {}; // D517 L4b: as clut_filter's info (color-grade-filter.c)
	lu.id = LUT_ID;
	lu.type = OBS_SOURCE_TYPE_FILTER;
	lu.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	lu.get_name = lut_name;
	lu.create = lut_create;
	lu.destroy = lut_destroy;
	lu.update = lut_update;
	lu.video_render = lut_render;
	lu.video_get_color_space = lut_color_space;
	obs_register_source(&lu);
	hlog::info("effect source types registered: %s, %s, %s, %s", PASS_ID, IMAGE_MASK_ID, LOCAL_ID, LUT_ID);

	struct obs_source_info pm = {};
	pm.id = PERSON_ID;
	pm.type = OBS_SOURCE_TYPE_FILTER;
	pm.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	pm.get_name = person_name;
	pm.create = person_create;
	pm.destroy = person_destroy;
	pm.video_tick = person_tick;
	pm.video_render = person_render;
	obs_register_source(&pm);

	struct obs_source_info af = {};
	af.id = FRAME_ID;
	af.type = OBS_SOURCE_TYPE_FILTER;
	af.output_flags = OBS_SOURCE_VIDEO;
	af.get_name = frame_name;
	af.create = frame_create;
	af.destroy = frame_destroy;
	af.video_tick = frame_tick;
	af.video_render = frame_render;
	obs_register_source(&af);

	struct obs_source_info st = {};
	st.id = STICKER_ID;
	st.type = OBS_SOURCE_TYPE_FILTER;
	st.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_SRGB;
	st.get_name = sticker_name;
	st.create = sticker_create;
	st.destroy = sticker_destroy;
	st.video_render = sticker_render;
	obs_register_source(&st);
	hlog::info("effect source types registered: %s, %s, %s", PERSON_ID, FRAME_ID, STICKER_ID);

	// D517 L4b: every shader compiles here, at start (no output runs yet), so no effects change on air ever waits on
	// a first compile (make_effect, shared_effect).
	const uint64_t t0 = os_gettime_ns();
	make_effect(ujw_gaussian_blur_effect, "ujw_gaussian_blur.effect");
	make_effect(ujw_local_effect, "ujw_local.effect");
	make_effect(ujw_rounded_corners_effect, "ujw_rounded_corners.effect");
	make_effect(ujw_shadow_effect, "ujw_shadow.effect");
	make_effect(ujw_toner_effect, "ujw_toner.effect");
	make_effect(ujw_corner_pin_effect, "ujw_corner_pin.effect");
	make_effect(ujw_blinds_effect, "ujw_blinds.effect");
	make_effect(ujw_image_mask_effect, "ujw_image_mask.effect");
	make_effect(ujw_person_mask_effect, "ujw_person_mask.effect");
	make_effect(ujw_face_frame_effect, "ujw_face_frame.effect");
	make_effect(ujw_lut_effect, "ujw_lut.effect");
	for (int k = 0; k < K_COUNT; k++)
		shared_effect(k);
	hlog::info("effect shaders compiled in %.1f ms", (double)(os_gettime_ns() - t0) / 1e6);
}

obs_source_t *create_chain(obs_source_t *target, const std::string &name, const std::vector<model::Effect> &effects,
			   const Crop &crop)
{
	obs_data_t *d = obs_data_create();
	obs_data_set_int(d, "crop_left", crop.left);
	obs_data_set_int(d, "crop_top", crop.top);
	obs_data_set_int(d, "crop_right", crop.right);
	obs_data_set_int(d, "crop_bottom", crop.bottom);
	obs_source_t *wrap = obs_source_create_private(WRAP_ID, name.c_str(), d);
	obs_data_release(d);
	if (!wrap)
		throw rpc::Error(rpc::INTERNAL, "effects wrapper create failed for " + name);
	static_cast<Wrap *>(obs_obj_get_data(wrap))->target = obs_source_get_ref(target);
	int n = 0;
	for (auto &e : effects) {
		obs_data_t *s = obs_data_create();
		const char *id = nullptr;
		if (e.type == "blur") {
			id = BLUR_ID;
			obs_data_set_double(s, "strength", e.value);
		} else if (e.type == "rounded") {
			id = ROUND_ID;
			obs_data_set_double(s, "radius", e.value);
		} else if (e.type == "chromaKey") { // OBS's own filter (obs-filters module); key_color is 0xAABBGGRR
			id = "chroma_key_filter_v2";
			const uint32_t r = (e.color >> 16) & 0xff, g = (e.color >> 8) & 0xff, b = e.color & 0xff;
			obs_data_set_string(s, "key_color_type", "custom");
			obs_data_set_int(s, "key_color", (long long)(0xff000000u | (b << 16) | (g << 8) | r));
			obs_data_set_int(s, "similarity", e.similarity);
			obs_data_set_int(s, "smoothness", e.smoothness);
		} else if (e.type == "color") { // D258: OBS's own colour correction (obs-filters), all -1..1 except hue
			id = "color_filter_v2";
			obs_data_set_double(s, "brightness", e.brightness);
			obs_data_set_double(s, "contrast", e.contrast);
			obs_data_set_double(s, "saturation", e.saturation);
			obs_data_set_double(s, "hue_shift", e.hue);
		} else if (e.type == "blinds") { // D262
			id = BLINDS_ID;
			obs_data_set_double(s, "completion", e.completion);
			obs_data_set_double(s, "angle", e.angle);
			obs_data_set_double(s, "width", e.value);
			obs_data_set_double(s, "feather", e.size);
		} else if (e.type == "cornerPin") { // D259
			id = PIN_ID;
			for (int i = 0; i < 8; i++)
				obs_data_set_double(s, PIN_KEYS[i], e.pin[i]);
		} else if (e.type == "toner") { // D258
			id = TONER_ID;
			for (int i = 0; i < 5; i++)
				obs_data_set_int(s, TONE_KEYS[i], (long long)e.tones[i]);
			obs_data_set_double(s, "amount", e.amount);
		} else if (e.type == "shadow" || e.type == "glow") { // D257; canvas px, see ujw_shadow above
			id = SHADOW_ID;
			obs_data_set_int(s, "color", (long long)e.color);
			obs_data_set_double(s, "opacity", e.opacity);
			obs_data_set_double(s, "sigma", e.size / 3.0);
			obs_data_set_double(s, "spread", e.type == "glow" ? e.spread : 0.0);
			if (e.type == "shadow") { // angle: where the light comes from (0 = from the right, 90 = from above)
				const double a = e.angle * 3.14159265358979323846 / 180.0;
				obs_data_set_double(s, "dx", -std::cos(a) * e.distance);
				obs_data_set_double(s, "dy", std::sin(a) * e.distance);
			}
			obs_data_set_double(s, "pad", outset_of(e));
		} else if (e.type == "bloom" || e.type == "clarity") { // D445: ujw_local
			id = LOCAL_ID;
			obs_data_set_string(s, "kind", e.type.c_str());
			obs_data_set_double(s, "amount", e.amount);
			obs_data_set_double(s, "threshold", e.threshold);
			obs_data_set_double(s, "size", e.size);
		} else if (e.type == "sharpen") { // D291: OBS's own sharpness filter (obs-filters), 0..1
			id = "sharpness_filter_v2";
			obs_data_set_double(s, "sharpness", e.amount);
		} else if (e.type == "lut") { // D291: .cube, or a 512 x 512 PNG; D517 L4b: ujw_lut (OBS's LUT maths and shader)
			if (e.path.empty()) {
				obs_data_release(s);
				obs_source_release(wrap);
				throw rpc::Error(rpc::UNAVAILABLE, "lut file not resolved for " + name);
			}
			id = LUT_ID;
			obs_data_set_string(s, "image_path", e.path.c_str());
			obs_data_set_double(s, "clut_amount", e.amount);
		} else if (e.type == "imageMask") { // D291
			if (e.path.empty()) {
				obs_data_release(s);
				obs_source_release(wrap);
				throw rpc::Error(rpc::UNAVAILABLE, "image mask file not resolved for " + name);
			}
			id = IMAGE_MASK_ID;
			obs_data_set_string(s, "path", e.path.c_str());
			obs_data_set_string(s, "channel", e.channel.c_str());
			obs_data_set_bool(s, "invert", e.invert);
			obs_data_set_double(s, "feather", e.feather);
		} else if (e.type == "personMask") { // D295 proposed: needs the face link (flag face-ai); plain layer without it
			id = PERSON_ID;
			obs_data_set_string(s, "mode", e.mode.c_str());
			obs_data_set_double(s, "threshold", e.threshold);
			obs_data_set_double(s, "feather", e.feather);
			obs_data_set_double(s, "smoothing", e.smoothing);
			obs_data_set_double(s, "strength", e.value);
			obs_data_set_int(s, "color", (long long)e.color);
			if (!e.file.is_null() && e.path.empty()) {
				obs_data_release(s);
				obs_source_release(wrap);
				throw rpc::Error(rpc::UNAVAILABLE, "background image not resolved for " + name);
			}
			obs_data_set_string(s, "path", e.path.c_str());
		} else if (e.type == "autoFrame") { // D295 proposed
			id = FRAME_ID;
			obs_data_set_double(s, "zoom", e.zoom);
			obs_data_set_double(s, "smoothing", e.smoothing);
			obs_data_set_double(s, "deadzone", e.deadzone);
		} else if (e.type == "faceSticker") { // D295 proposed
			if (e.path.empty()) {
				obs_data_release(s);
				obs_source_release(wrap);
				throw rpc::Error(rpc::UNAVAILABLE, "face sticker file not resolved for " + name);
			}
			id = STICKER_ID;
			obs_data_set_string(s, "path", e.path.c_str());
			obs_data_set_string(s, "anchor", e.anchor.c_str());
			obs_data_set_double(s, "scale", e.scale);
			obs_data_set_double(s, "offsetX", e.offset_x);
			obs_data_set_double(s, "offsetY", e.offset_y);
		} else if (const char *kind = pass_kind(e)) { // D291: one shader pass (ujw_pass)
			id = PASS_ID;
			double p[4] = {0, 0, 0, 0};
			pass_params(e, p);
			obs_data_set_string(s, "kind", kind);
			obs_data_set_double(s, "p0", p[0]);
			obs_data_set_double(s, "p1", p[1]);
			obs_data_set_double(s, "p2", p[2]);
			obs_data_set_double(s, "p3", p[3]);
			obs_data_set_int(s, "color", (long long)e.color);
		}
		std::string fname = name + ":" + e.type + ":" + std::to_string(n++);
		obs_source_t *f = id ? obs_source_create_private(id, fname.c_str(), s) : nullptr;
		obs_data_release(s);
		if (!f) {
			obs_source_release(wrap);
			throw rpc::Error(rpc::INTERNAL, "effect filter create failed (" + e.type + ") for " + name);
		}
		obs_source_filter_add(wrap, f); // takes its own reference
		if (id == SHADOW_ID)
			static_cast<Wrap *>(obs_obj_get_data(wrap))->outsets.push_back(f);
		obs_source_release(f);
	}
	return wrap;
}

void set_crop(obs_source_t *wrap, const Crop &crop)
{
	obs_data_t *d = obs_data_create();
	obs_data_set_int(d, "crop_left", crop.left);
	obs_data_set_int(d, "crop_top", crop.top);
	obs_data_set_int(d, "crop_right", crop.right);
	obs_data_set_int(d, "crop_bottom", crop.bottom);
	obs_source_update(wrap, d);
	obs_data_release(d);
}

double outset(const std::vector<model::Effect> &effects)
{
	double p = 0;
	for (auto &e : effects)
		p += outset_of(e);
	return p;
}

void set_box(obs_source_t *wrap, double w, double h, const std::vector<model::Effect> &effects)
{
	auto *wr = wrap ? static_cast<Wrap *>(obs_obj_get_data(wrap)) : nullptr;
	if (!wr)
		return;
	size_t i = 0;
	for (auto &e : effects) {
		if (e.type != "shadow" && e.type != "glow")
			continue;
		if (i < wr->outsets.size()) // each shadow sees the box grown by the shadows before it
			if (auto *sh = static_cast<Shadow *>(obs_obj_get_data(wr->outsets[i++]))) {
				sh->box_w = (float)w;
				sh->box_h = (float)h;
			}
		const double p = outset_of(e);
		w += 2 * p;
		h += 2 * p;
	}
}

void pass_set(obs_source_t *filter, int i, float v)
{
	if (Pass *t = i >= 0 && i < 4 ? pass_of(filter) : nullptr)
		t->p[i] = std::isfinite(v) ? v : 0.0f;
}

float pass_get(obs_source_t *filter, int i)
{
	const Pass *t = i >= 0 && i < 4 ? pass_of(filter) : nullptr;
	return t ? t->p[i].load() : 0.0f;
}

uint64_t freeze_bytes(obs_source_t *filter)
{
	const Pass *t = pass_of(filter);
	return t && t->kind == K_FREEZE ? t->bytes.load() : 0;
}

} // namespace fx
