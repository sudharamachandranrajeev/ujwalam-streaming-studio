// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: per-layer visual effects (project v1 layer.effects; model.h Effect).
//
// Source types registered by the host (register_types, once after obs_startup):
//   ujw_effects_wrap     private input that draws another source (strong ref, never a second open of it) with an
//                        optional crop. Filters go on the wrapper, so an effect on one item (a duplicate, or one canvas)
//                        never reaches the shared source or its other items. Audio passes through (D246): the item
//                        mixes the shared source's own audio (its volume, mute, tracks); the source keeps its mixer
//                        row and meter.
//   ujw_gaussian_blur    filter: renders its target once per frame, halves it 0-3 times (sigma / factor <= 6.5),
//                        runs a separable two-pass Gaussian at that size (<= 20 taps per side) and draws the result
//                        upscaled (bilinear). sigma = strength * 0.5 source pixels.
//   ujw_rounded_corners  filter: alpha mask outside a rounded rectangle, radius in source pixels.
//   ujw_shadow           filter (D257): drop shadow / outer glow under the layer, in canvas pixels; its output is
//                        larger than its input by the shadow's reach (outset), so nothing is cut at the box edge.
//   ujw_blinds           filter (D262): venetian blinds, the first `completion` share of every slat hidden.
//   ujw_corner_pin       filter (D259): draws the layer into the quad of its four corners (0..1 of its frame).
//   ujw_toner            filter (D258): five-tone colour map by luma, mixed by amount. The `color` effect uses
//                        OBS's own color_filter_v2 (obs-filters).
//   ujw_pass             filter (D291): one shader pass picked by `kind`: vignette, grain, pixelate, posterize, flip
//                        (mirror / flip), opacity (opacity and the blend effects), gradient (gradient fade mask), shape
//                        (circle / rounded camera mask with a border ring), neon (D491: the camera pop's glowing
//                        edge, studio_campop.cpp; skipped while its strength p0 is 0), dim (D491 b: the spotlight's
//                        darkening of the game layer, rgb * (1 - p0); skipped at 0). Each shader compiles once per
//                        process.
//   ujw_image_mask       filter (D291): alpha from an image file's luma or alpha, inverted on request, feathered
//                        once with the blur's Gaussian when it loads.
//   ujw_local            filter (D445 realism looks): bloom (half-size bright pass, blurred, added back) or clarity
//                        (local contrast against a blurred copy, mid tones only), picked by `kind`. The blurs use the
//                        Gaussian above. ujw_pass also has kind chromatic (D445): the colour fringe of a lens.
//   sharpen uses OBS's own sharpness_filter_v2 (obs-filters). lut uses ujw_lut (D517 L4b): OBS clut_filter's shader
//   and maths (.cube or 512 x 512 PNG), with the file read off the render thread and parsed once per file version.
//   The blend effects also set the scene item's blending mode (blending(), applied with the placement).
// Shaders: app/host/data/effects/*.effect, embedded into the exe by CMakeLists.txt (no runtime file lookup).
#pragma once

#include "model.h"

#include <obs.h>

#include <string>
#include <vector>

namespace fx {

struct Crop {
	int left = 0, top = 0, right = 0, bottom = 0;
};

void register_types();

// New private wrapper over `target` with the effect chain applied in order. Returns a new reference (the caller
// releases it); throws rpc::Error(INTERNAL) if a source or filter cannot be created.
obs_source_t *create_chain(obs_source_t *target, const std::string &name, const std::vector<model::Effect> &effects,
			   const Crop &crop);

// Crop of the wrapper's target (source pixels); applied on the next video tick.
void set_crop(obs_source_t *wrap, const Crop &crop);

// Shadow / glow (D257): canvas px the effects reach past the layer's box on every side (0 without them). The item's
// bounds grow by this much so the picture keeps its place and size.
double outset(const std::vector<model::Effect> &effects);
// The layer's box in canvas px (placement width x height), for the shadow filters' unit conversion.
void set_box(obs_source_t *wrap, double w, double h, const std::vector<model::Effect> &effects);

// Compositing (D291): the scene item's blending mode for the layer's blend effect (normal without one).
enum obs_blending_type blending(const std::vector<model::Effect> &effects);

// D491: one of a ujw_pass filter's p0..p3 (i = 0..3), set from any thread (an atomic; the next frame draws it); read
// back for the probes. Any other source: nothing (set) or 0 (get).
void pass_set(obs_source_t *filter, int i, float v);
float pass_get(obs_source_t *filter, int i);
// D491 d freeze-zoom: the bytes of the frame copy a ujw_pass freeze filter holds now (0: none, or not a freeze filter).
uint64_t freeze_bytes(obs_source_t *filter);

} // namespace fx
