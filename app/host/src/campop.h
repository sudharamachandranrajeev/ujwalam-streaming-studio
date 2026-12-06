// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: camera pop timeline (D487, effects D491). Pure: no libobs, no locks; Studio owns one and asks it once
// per video frame (obs tick callback) what the camera layer should look like.
//
// Grow (the D487 motion) = the legacy cam-pop tool (legacy/tools/cam-pop.mjs:129-146, values in data/effects/guards.json
// rules.campop.motion, sent by the UI server in campop.set):
//   in : step k (1..steps) from (k-1)*inMs/steps after the trigger, scale = from + (1-from) * (1-(1-k/steps)^3)
//        (ease-out cubic; legacy set the from-scale and then step 1 in the same batch, so the first picture is step 1)
//   hold at 1.0
//   out: step j (1..steps) from end-outMs+(j-1)*outMs/steps, scale = 1 - (1-from) * (j/steps)^2 (ease-in quadratic)
//   hidden at end = trigger + durationMs (effects.campop.durationMs, 5000; legacy holdSec*1000).
// Scaled about the layer's centre (the item is centre-aligned, studio.cpp apply_placement), like legacy scaled().
// D487 change: a trigger while the camera is up moves the end to trigger + durationMs (legacy dropped it); during the
// shrink it grows back from the in-moment that matches the current size, so the picture never jumps.
//
// D491 effects (values in guards.json rules.campop.effects; one is picked per new pop, never during an extend):
//   grow   the motion above, unchanged (bit for bit: the legacy parity test).
//   punch  zoom punch + shake: in over punch.inMs, size from `from` up to `over` at peakAt of the way (ease-out cubic),
//          then back to 1 (smoothstep). From the peak, a side-to-side shake of shakePct % of the box for shakeMs at
//          shakeHz, fading out (1-u)^2; a smaller vertical part keeps it from looking mechanical. Out over punch.outMs,
//          size 1 -> from (ease-in quadratic). Sizes and moves only: nothing changes brightness.
//   flip   flip in + swing: in over flip.inMs the width opens from `edge` (a card seen side-on) to 1 (ease-out cubic),
//          the height from 1-(1-edge)/8 to 1, the tilt from -swingDeg to 0. While up, a swing of swingDeg that dies out
//          (exp(-t/decayMs)) with period swingMs. Out over flip.outMs the width closes to `edge` (ease-in quadratic).
//   neon   the grow motion plus a glow on the camera's edge (a ujw_pass filter, kind neon): glow 0 -> 1 over the grow's
//          inMs, 1 while up, 1 -> 0 over its outMs. One rise and one fall per pop (2 brightness changes in about 5 s,
//          far under the 3 flashes a second rule). glow is 0 at rest and the filter then draws nothing.
//   bounce the grow motion; while up the size follows the mic level (voice bounce, D491 b): the level is mapped from
//          bounce.floor..ceil to 0..1, smoothed (attack / release, Smooth below) and adds up to maxPct % to the size and
//          lifts the centre by up to liftPct % of the box. The Studio tick feeds the level (apply_voice); at rest nothing.
//   squash squash and stretch: in over squash.inMs the size comes up like the grow (ease-out cubic) while the box is
//          squashed wide and then stretched tall, the swing dying out as (1-q)^2 (cos with period wobbleMs); out over
//          squash.outMs a plain shrink (ease-in quadratic). Sizes only.
//   slide  slide in from the nearest canvas edge and back out (slide.inMs ease-out cubic, slide.outMs ease-in
//          quadratic). The Sample says how far out (slide 1 = just off screen); the Studio moves each item towards its own
//          nearest edge. An item farther than slide.maxGapPct % of its width from every edge would cross other layers on
//          the way, so it grows from `from` instead (no layout jump for other layers, and the camera region is kept).
//   rim    voice-reactive rim (D491 c): the neon motion and glow, and while up the glow's strength follows the mic level
//          (the bounce's level mapping, its own smoothing rim.attackMs / releaseMs): glow x (rim.min + (1 - rim.min) x v).
//          Meter level only, nothing else of the voice.
//   tilt   card tilt (D491 c): in over tilt.inMs the size comes up like the squash (ease-out cubic) while the card turns
//          in from yawDeg (and pitchDeg) to flat; while up it sways by swayDeg (period swayMs) and a light sheen sweeps
//          across it (sheenMs long, one every sheenEveryMs); out over tilt.outMs a shrink while the sway settles. The turn
//          and the sheen are a ujw_pass "tilt" filter (perspective on the item's own picture, never past its box).
// Spotlight (D491 b, not in the pick): a trigger whose source starts with "campop-spotlight-" (a big moment: a chat
// message or a saved kill chain, decided by the overlay child; user rule 2026-12-05) dims the game layer under the
// camera while the pop is up: dim 0 -> spot.dim over spot.inMs (smoothstep), held, back to 0 over spot.outMs before the
// pop ends. One fade down and one up per pop: at most one flash. At most one spotlight per spot.cooldownMs (from its
// start).
// Takeover (D491 c, not in the pick, V canvas only): the same big-moment trigger grows the V camera to the largest free
// box of its shape (takeover_box: no other layer but the game under it, at most take.maxPct of the canvas) over
// take.inMs, holds take.holdMs and goes back over take.outMs (before the pop ends). At most one per take.cooldownMs.
// The spotlight dim and the takeover belong to the pop they started on (a pop id): an extend keeps them, and an extend
// during their fade-out fades them back in from where they are, so nothing jumps (D491 c review fix: before, the regrow
// moved the pop's start past the spotlight's and the dim dropped to 0 in one frame).
// D491 d review fixes: the re-anchor happens only while the fade-out is the smaller term (an extend during the fade-in
// leaves the fade-in alone, so repeated extends never slow it); a new spotlight or takeover on the same pop while one
// still shows starts from where it is (never from 0); a switch turned off mid-pop fades its accent out (spot_off,
// take_off, freeze_off) or, for the neon / rim / tilt look of the pop that is up, fades the glow and the turn to none
// over the effect's out time (quiet); the tilt sway and sheen keep one phase per pop (phase0_), a regrow included.
// Freeze-zoom (D491 d, not in the pick; user approved 2026-12-06): a saved kill chain (source "campop-spotlight-kill"
// or "campop-freeze-kill") freezes the game layer's frame (one GPU copy per game item, the ujw_pass kind freeze) for
// freeze.inMs + holdMs and zooms into it (1 -> zoom, smoothstep over inMs) while the camera pops; out over
// freeze.outMs the zoom goes back and the frozen frame fades into the live picture. The freeze shows from the first
// frame (the frame stops: no brightness change), the way out is a crossfade: at most one flash. Its way out always ends
// by the pop's end as it was when it started (an extend never brings a frozen frame back). One at a time; at most one
// per freeze.cooldownMs.
// Extending a pop while it shrinks grows it back from the matching in-moment (level); flip, squash and tilt then come
// back without their in-tilt and in-squash, so nothing jumps (D491 review fix).
// A Sample is relative to the layer's own box: sx, sy scale the box about its centre, dx, dy move the centre by that
// share of the box's width and height, rot adds degrees to the placement's rotation. At rest it is (1, 1, 0, 0, 0, 0).
// Pick: weighted, seeded std::mt19937, never the same effect twice in a row while another is on (no-repeat-last-1).
// None on: grow.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <random>
#include <string>
#include <vector>

namespace campop {

struct Motion {
	double from = 0.72;
	uint32_t steps = 6, in_ms = 360, out_ms = 300;
};

enum Fx { GROW = 0, PUNCH, FLIP, NEON, BOUNCE, SQUASH, SLIDE, RIM, TILT, FX_COUNT };
inline const char *fx_name(int f)
{
	static const char *const n[FX_COUNT] = {"grow", "punch", "flip", "neon", "bounce", "squash", "slide", "rim", "tilt"};
	return f >= 0 && f < FX_COUNT ? n[f] : "grow";
}
inline int fx_id(const std::string &s)
{
	for (int i = 0; i < FX_COUNT; i++)
		if (s == fx_name(i))
			return i;
	return -1;
}

struct Punch {
	uint32_t in_ms = 300, out_ms = 250, shake_ms = 420;
	double over = 1.1, peak_at = 0.55, shake_pct = 2.5, shake_hz = 12;
};
struct Flip {
	uint32_t in_ms = 420, out_ms = 300, swing_ms = 900, decay_ms = 1200;
	double edge = 0.04, swing_deg = 4;
};
struct Bounce {
	double max_pct = 4, lift_pct = 1.5, floor = 0.02, ceil = 0.3;
	uint32_t attack_ms = 70, release_ms = 240;
};
struct Squash {
	uint32_t in_ms = 480, out_ms = 280, wobble_ms = 240;
	double amount = 0.16;
};
struct Slide {
	uint32_t in_ms = 420, out_ms = 320;
	double max_gap_pct = 18;
};
struct Spot {
	double dim = 0.4;
	uint32_t in_ms = 450, out_ms = 350, cooldown_ms = 120000;
};
struct Rim {
	double min = 0.35;
	uint32_t attack_ms = 120, release_ms = 400;
};
struct Tilt {
	uint32_t in_ms = 480, out_ms = 320, sway_ms = 2600, sheen_ms = 700, sheen_every_ms = 2600;
	double yaw_deg = 16, pitch_deg = 4, sway_deg = 5, sheen = 0.35;
};
struct Take {
	double max_pct = 0.9;
	uint32_t in_ms = 450, out_ms = 350, hold_ms = 3000, cooldown_ms = 120000;
};
struct Freeze {
	double zoom = 1.25, cx = 0.5, cy = 0.5; // the zoom at full, and its centre (share of the picture's width, height)
	uint32_t in_ms = 300, out_ms = 350, hold_ms = 1500, cooldown_ms = 30000;
};
struct FxParams {
	Punch punch;
	Flip flip;
	Bounce bounce;
	Squash squash;
	Slide slide;
	Spot spot;
	Rim rim;
	Tilt tilt;
	Take take;
	Freeze freeze;
	double weight[FX_COUNT] = {1, 1, 1, 1, 1, 1, 1, 1, 1};
};

// D491 c takeover geometry. A box in canvas px (left, top, width, height).
struct Box {
	double x = 0, y = 0, w = 0, h = 0;
};
inline double overlap(const Box &a, const Box &b)
{
	const double w = std::min(a.x + a.w, b.x + b.w) - std::max(a.x, b.x), h = std::min(a.y + a.h, b.y + b.h) - std::max(a.y, b.y);
	return w > 0 && h > 0 ? w * h : 0.0;
}
// The largest box of the camera's shape on a cw x ch canvas that overlaps none of `keep` (the info layers: everything
// but the camera, the game and full-canvas backgrounds), at most max_pct of the canvas width and height. Candidates are
// pushed against the canvas edges and the keep-out boxes from each of the four corners (a closed form per corner: the
// box grows from its anchor until it meets the canvas edge or a keep-out box). Ties: the one nearest the camera.
// Returns the camera's own box when no free box is larger.
// D491 d (L5): pad = what the item draws past its box on each side (the effects' outset): every keep-out box grows by
// it. And the way there must be clear too: the box moves by a straight blend of its edges from `cam` to the result
// (Studio::campop_apply_locked), so a candidate whose way crosses a keep-out box is skipped (path_clear; keep-out boxes
// the camera already overlaps at rest do not count for the way).
// The way from box a to box b, every edge a straight blend a + u (b - a) for u in 0..1: true when no box on it overlaps
// any of keep. Each edge test is linear in u, so the u where a keep-out box is overlapped is one interval: exact.
inline bool path_clear(const Box &a, const Box &b, const std::vector<Box> &keep)
{
	for (auto &k : keep) {
		double lo = 0, hi = 1;
		auto cut = [&](double p, double q) { // keeps the u in lo..hi where p + q u > 0
			if (std::fabs(q) < 1e-12) {
				if (!(p > 1e-9))
					hi = -1;
				return;
			}
			const double r = -p / q;
			if (q > 0)
				lo = std::max(lo, r);
			else
				hi = std::min(hi, r);
		};
		cut(k.x + k.w - a.x, -(b.x - a.x));                // its left edge left of k's right edge
		cut(a.x + a.w - k.x, (b.x + b.w) - (a.x + a.w));    // its right edge right of k's left edge
		cut(k.y + k.h - a.y, -(b.y - a.y));
		cut(a.y + a.h - k.y, (b.y + b.h) - (a.y + a.h));
		if (hi - lo > 1e-9)
			return false;
	}
	return true;
}
inline Box takeover_box(const Box &cam, double cw, double ch, const std::vector<Box> &keep_in, double max_pct, double pad = 0)
{
	if (!(cam.w > 0 && cam.h > 0 && cw > 0 && ch > 0))
		return cam;
	std::vector<Box> keep, way; // keep-out boxes grown by pad; those of them the camera's own box does not overlap
	for (auto &k : keep_in) {
		const double q = std::max(0.0, pad);
		keep.push_back(Box{k.x - q, k.y - q, k.w + 2 * q, k.h + 2 * q});
		if (overlap(keep.back(), cam) <= 0)
			way.push_back(keep.back());
	}
	const double kcap = std::min(max_pct * cw / cam.w, max_pct * ch / cam.h);
	Box best = cam;
	double best_k = 1.0 + 1e-6, best_d = 0;
	const double ccx = cam.x + cam.w / 2, ccy = cam.y + cam.h / 2;
	for (int corner = 0; corner < 4; corner++) {
		const bool fx = corner & 1, fy = corner & 2; // mirror x / y: every corner becomes the top-left one
		auto mir = [&](const Box &b) {
			return Box{fx ? cw - b.x - b.w : b.x, fy ? ch - b.y - b.h : b.y, b.w, b.h};
		};
		std::vector<Box> ks;
		std::vector<double> xs{0.0}, ys{0.0};
		for (auto &k : keep) {
			ks.push_back(mir(k));
			xs.push_back(ks.back().x + ks.back().w);
			ys.push_back(ks.back().y + ks.back().h);
		}
		for (double x0 : xs)
			for (double y0 : ys) {
				if (x0 < 0 || y0 < 0 || x0 >= cw || y0 >= ch)
					continue;
				double k = std::min({kcap, (cw - x0) / cam.w, (ch - y0) / cam.h});
				for (auto &r : ks) {
					if (r.x + r.w <= x0 + 1e-9 || r.y + r.h <= y0 + 1e-9)
						continue; // left of or above the anchor: the box never reaches it
					const double gx = (r.x - x0) / cam.w, gy = (r.y - y0) / cam.h;
					if (gx < 1e-9 && gy < 1e-9) {
						k = 0; // the anchor is inside it
						break;
					}
					k = std::min(k, std::max(gx, gy));
				}
				if (!(k > 1.0))
					continue;
				const Box b = mir(Box{x0, y0, cam.w * k, cam.h * k});
				if (!path_clear(cam, b, way))
					continue;
				const double d = std::hypot(b.x + b.w / 2 - ccx, b.y + b.h / 2 - ccy);
				if (k > best_k + 1e-6 || (k > best_k - 1e-6 && d < best_d)) {
					best = b;
					best_k = k;
					best_d = d;
				}
			}
	}
	return best;
}

// Voice bounce: the mic level (0..1) as a 0..1 share of the bounce range, and a one-pole smoother (attack while it
// rises, release while it falls) so the size never jitters with the meter.
inline double voice_share(double level, const Bounce &b)
{
	const double span = std::max(1e-6, b.ceil - b.floor);
	return std::isfinite(level) ? std::clamp((level - b.floor) / span, 0.0, 1.0) : 0.0;
}
struct Smooth {
	double v = 0;
	double step(double x, double dt_ms, uint32_t attack_ms, uint32_t release_ms)
	{
		const double tau = std::max(1.0, (double)(x > v ? attack_ms : release_ms));
		v += (x - v) * (1.0 - std::exp(-std::clamp(dt_ms, 0.0, 1000.0) / tau));
		return v;
	}
};

struct Sample {
	bool up = false;  // the pop is on screen
	char phase = 'r'; // r rest, i in, h hold, o out
	int step = 0;     // grow/neon: in/out step 1..steps; punch/flip: the same count over their own times; 0 rest, hold
	double scale = 1.0; // = sx (the D487 field, kept for the trace and the frame page)
	int fx = GROW;
	double sx = 1.0, sy = 1.0, dx = 0, dy = 0, rot = 0, glow = 0;
	double slide = 0;    // slide: share of the way to just off screen (0 in place, 1 out)
	double edge_gap = 0; // slide: the farthest an item may be from its nearest edge and still slide (share of its width)
	double grow_sx = 1;  // slide: the size an item too far from every edge shows instead (1 - (1 - from) * slide)
	double dim = 0;      // spotlight: the game layer's dim 0..spot.dim
	double take = 0;     // takeover: 0 at the camera's own box .. 1 at the takeover box (V canvas)
	uint64_t take_id = 0; // takeover: which one (the Studio works its box out once per takeover)
	double take_max = 0.9; // takeover: the largest share of the canvas width and height its box may have
	double over = 0;     // D491 e: the most this pop's look reaches past its box on a side (share of the box size:
	                     // half the overshoot above size 1 plus the shake or lift); the takeover's way keeps it clear
	bool tilt = false;   // tilt: the tilt filter draws (yaw, pitch, sheen below)
	double yaw = 0, pitch = 0; // tilt: degrees about the card's vertical and horizontal axes
	double sheen = -1;   // tilt: where the sheen band is across the card (0..1), < 0 none
	double freeze = 0;   // freeze-zoom: the frozen game frame's opacity 0..1 (0 = the live picture: the copy is freed)
	double zoom = 1;     // freeze-zoom: the frozen frame's zoom (1 = none)
	double zoom_cx = 0.5, zoom_cy = 0.5; // freeze-zoom: its centre (share of the picture's width and height)
	double level = 1.0;  // how far in (size share, or 1 - slide): an extend during the out grows back from it
};

class Timeline {
public:
	void set_motion(const Motion &m) { m_ = m; }
	const Motion &motion() const { return m_; }
	void set_params(const FxParams &p) { p_ = p; }
	const FxParams &params() const { return p_; }
	// The effects the user switched on (Fx ids; empty or unknown = grow), and the pick's seed (tests).
	void set_pool(const std::vector<int> &on) { pool_ = on; }
	const std::vector<int> &pool() const { return pool_; }
	void seed(uint32_t s) { rng_.seed(s); }
	int fx() const { return fx_; }
	bool up(int64_t t) const { return have_ && t < end_; }
	int64_t start() const { return start_; }
	int64_t end() const { return end_; }

	// grow, neon, bounce and rim move in the grow's steps; the others are continuous
	bool stepped() const { return fx_ == GROW || fx_ == NEON || fx_ == BOUNCE || fx_ == RIM; }
	uint32_t in_ms() const
	{
		return fx_ == PUNCH ? p_.punch.in_ms : fx_ == FLIP ? p_.flip.in_ms : fx_ == SQUASH ? p_.squash.in_ms : fx_ == SLIDE ? p_.slide.in_ms
			: fx_ == TILT ? p_.tilt.in_ms : m_.in_ms;
	}
	uint32_t out_ms() const
	{
		return fx_ == PUNCH ? p_.punch.out_ms : fx_ == FLIP ? p_.flip.out_ms : fx_ == SQUASH ? p_.squash.out_ms : fx_ == SLIDE ? p_.slide.out_ms
			: fx_ == TILT ? p_.tilt.out_ms : m_.out_ms;
	}

	double in_scale(uint32_t k) const
	{
		const double p = (double)std::min(k, m_.steps) / (double)m_.steps;
		return m_.from + (1.0 - m_.from) * (1.0 - std::pow(1.0 - p, 3.0));
	}
	double out_scale(uint32_t j) const
	{
		const double p = (double)std::min(j, m_.steps) / (double)m_.steps;
		return 1.0 - (1.0 - m_.from) * p * p;
	}

	// How far in at e ms into the way in (continuous effects): punch and flip the width share, squash the size before
	// its squash, slide 1 - the share still off screen.
	double in_size(int64_t e) const
	{
		const double ms = std::max<double>(1.0, in_ms());
		const double q = std::clamp((double)e / ms, 0.0, 1.0);
		if (fx_ == PUNCH) {
			const Punch &u = p_.punch;
			const double pk = std::clamp(u.peak_at, 0.05, 0.95);
			if (q < pk)
				return m_.from + (u.over - m_.from) * (1.0 - std::pow(1.0 - q / pk, 3.0));
			const double r = (q - pk) / (1.0 - pk);
			return u.over + (1.0 - u.over) * r * r * (3.0 - 2.0 * r);
		}
		if (fx_ == FLIP)
			return p_.flip.edge + (1.0 - p_.flip.edge) * (1.0 - std::pow(1.0 - q, 3.0));
		if (fx_ == SQUASH || fx_ == TILT)
			return m_.from + (1.0 - m_.from) * (1.0 - std::pow(1.0 - q, 3.0));
		if (fx_ == SLIDE)
			return 1.0 - std::pow(1.0 - q, 3.0);
		return 1.0;
	}

	// Spotlight: the dim at t (0 when none is running in the pop that is up).
	double dim_at(int64_t t) const { return p_.spot.dim * alpha(spot_, t, p_.spot.in_ms, p_.spot.out_ms); }
	// Takeover: 0..1 at t (0 when none is running in the pop that is up).
	double take_at(int64_t t) const { return alpha(take_, t, p_.take.in_ms, p_.take.out_ms); }
	// A spotlight trigger at t: starts the dim on the pop that is up, unless one started less than cooldownMs ago.
	bool spot(int64_t t) { return begin(spot_, t, p_.spot.cooldown_ms, kForever, p_.spot.in_ms, p_.spot.out_ms); }
	// A takeover trigger at t (the same big moments): on the pop that is up, unless one started less than cooldownMs ago.
	// One that starts while the last one still shows (same pop) keeps its box: no new take_id.
	bool take(int64_t t)
	{
		const bool showing = take_at(t) > 0;
		if (!begin(take_, t, p_.take.cooldown_ms, (int64_t)p_.take.in_ms + p_.take.hold_ms, p_.take.in_ms, p_.take.out_ms))
			return false;
		if (!showing)
			take_id_++;
		return true;
	}
	// D491 d freeze-zoom trigger at t (a saved kill chain): on the pop that is up, never while one still shows (a second
	// capture over a frozen frame would jump), at most one per cooldownMs. Its way out ends by the pop's end as it is now.
	bool freeze(int64_t t)
	{
		Sample s;
		freeze_look(s, t);
		if (s.freeze > 0)
			return false;
		const Freeze &u = p_.freeze;
		if (!begin(freeze_, t, u.cooldown_ms, (int64_t)u.in_ms + u.hold_ms, 0, 0))
			return false;
		freeze_.stop = std::max(t, std::min(freeze_.stop, end_ - (int64_t)u.out_ms));
		return true;
	}
	// D491 d (L4): a switch turned off while its accent shows: it fades out from now over its own out time.
	void spot_off(int64_t t) { quit(spot_, t); }
	void take_off(int64_t t) { quit(take_, t); }
	void freeze_off(int64_t t) { quit(freeze_, t); }
	// D491 d (L4): the effect of the pop that is up was switched off: its glow and its turn fade to none over the
	// effect's out time from t (no new sheen starts; one on its way runs out). Sizes and moves stay as they are.
	void quiet(int64_t t)
	{
		if (!up(t) || (quiet_pop_ == pop_ && quiet_t_ <= t))
			return;
		quiet_pop_ = pop_;
		quiet_t_ = t;
	}
	int64_t spot_start() const { return spot_.have ? spot_.start : -1; }

	Sample at(int64_t t) const
	{
		Sample s = look(t);
		if (!s.up)
			return s;
		freeze_look(s, t);
		if (quiet_pop_ == pop_ && t >= quiet_t_) {
			const double f = 1.0 - ss((double)(t - quiet_t_) / std::max<double>(1.0, out_ms()));
			s.glow *= f;
			s.yaw *= f;
			s.pitch *= f;
			s.tilt = s.tilt && (f > 0 || s.sheen >= 0);
		}
		return s;
	}

private:
	Sample look(int64_t t) const
	{
		Sample s;
		if (!up(t))
			return s;
		s.up = true;
		s.fx = fx_;
		s.dim = dim_at(t);
		s.take = take_at(t);
		s.take_id = take_id_;
		s.take_max = p_.take.max_pct;
		s.over = fx_ == PUNCH    ? std::max(0.0, p_.punch.over - 1.0) / 2.0 + std::max(0.0, p_.punch.shake_pct) / 100.0
			 : fx_ == BOUNCE ? std::max(0.0, p_.bounce.max_pct) / 200.0 + std::max(0.0, p_.bounce.lift_pct) / 100.0
			 : fx_ == SQUASH ? std::max(0.0, p_.squash.amount) / 2.0
					 : 0.0;
		s.edge_gap = p_.slide.max_gap_pct / 100.0;
		const uint32_t in = in_ms(), out = out_ms();
		const int64_t out_start = end_ - (int64_t)out;
		const int64_t e = t - start_;
		const bool glows = fx_ == NEON || fx_ == RIM;
		if (fx_ == TILT) {
			s.tilt = true;
			s.sheen = sheen_at(t, quiet_pop_ == pop_ ? std::min(out_start, quiet_t_) : out_start);
		}
		if (out > 0 && t >= out_start) {
			const int64_t eo = t - out_start;
			s.phase = 'o';
			s.step = (int)std::min<int64_t>(m_.steps, eo * m_.steps / out + 1);
			if (stepped()) {
				s.scale = out_scale((uint32_t)s.step);
				s.sx = s.sy = s.level = s.scale;
				if (glows)
					s.glow = std::clamp(1.0 - (double)eo / (double)out, 0.0, 1.0);
				return s;
			}
			const double q = std::clamp((double)eo / (double)out, 0.0, 1.0);
			if (fx_ == TILT) { // a shrink while the sway settles from where it was when the out began
				s.yaw = tilt_hold_yaw(out_start) * (1.0 - q);
				s.pitch = tilt_hold_pitch(out_start) * (1.0 - q);
			}
			if (fx_ == PUNCH || fx_ == SQUASH || fx_ == TILT) {
				s.sx = s.sy = 1.0 - (1.0 - m_.from) * q * q;
			} else if (fx_ == FLIP) {
				s.sx = 1.0 - (1.0 - p_.flip.edge) * q * q;
				s.sy = 1.0 - (1.0 - p_.flip.edge) / 8.0 * q * q;
			} else { // SLIDE
				s.slide = q * q;
				s.grow_sx = 1.0 - (1.0 - m_.from) * s.slide;
			}
			s.scale = s.sx;
			s.level = fx_ == SLIDE ? 1.0 - s.slide : s.sx;
			return s;
		}
		if (in > 0 && e < (int64_t)in) {
			s.phase = 'i';
			s.step = (int)std::min<int64_t>(m_.steps, std::max<int64_t>(0, e) * m_.steps / in + 1);
			if (stepped()) {
				s.scale = in_scale((uint32_t)s.step);
				s.sx = s.sy = s.level = s.scale;
				if (glows)
					s.glow = std::clamp((double)std::max<int64_t>(0, e) / (double)in, 0.0, 1.0);
				return s;
			}
		} else {
			s.phase = 'h';
		}
		const double q = in > 0 ? std::clamp((double)e / (double)in, 0.0, 1.0) : 1.0;
		s.level = 1.0;
		if (fx_ == PUNCH) {
			s.sx = s.sy = s.phase == 'i' ? in_size(e) : 1.0;
			s.level = s.sx;
			const Punch &u = p_.punch;
			const double t0 = std::clamp(u.peak_at, 0.05, 0.95) * in; // the shake starts at the peak
			const double es = (double)e - t0;
			if (es >= 0 && es < u.shake_ms && u.shake_ms > 0) {
				const double fade = std::pow(1.0 - es / u.shake_ms, 2.0);
				const double w = 2.0 * 3.14159265358979323846 * u.shake_hz * es / 1000.0;
				s.dx = u.shake_pct / 100.0 * std::sin(w) * fade;
				s.dy = 0.4 * u.shake_pct / 100.0 * std::sin(1.7 * w + 1.0) * fade;
			}
		} else if (fx_ == FLIP) {
			const Flip &f = p_.flip;
			if (s.phase == 'i') {
				s.sx = s.level = in_size(e);
				s.sy = 1.0 - (1.0 - f.edge) / 8.0 * (1.0 - (1.0 - std::pow(1.0 - q, 3.0)));
				s.rot = regrow_ ? 0.0 : -f.swing_deg * (1.0 - q) * (1.0 - q); // grown back: no tilt to jump to
			} else if (f.swing_ms > 0) {
				const double eh = (double)(e - (int64_t)in);
				s.rot = f.swing_deg * std::sin(2.0 * 3.14159265358979323846 * eh / f.swing_ms) *
					std::exp(-eh / std::max<double>(1.0, f.decay_ms));
			}
		} else if (fx_ == SQUASH) {
			if (s.phase == 'i') {
				const Squash &u = p_.squash;
				const double b = in_size(e);
				const double a = regrow_ ? 0.0 : u.amount * (1.0 - q) * (1.0 - q) *
					std::cos(2.0 * 3.14159265358979323846 * (double)e / std::max<double>(1.0, u.wobble_ms));
				s.sx = b * (1.0 + a);
				s.sy = b * (1.0 - a);
				s.level = b;
			}
		} else if (fx_ == SLIDE) {
			if (s.phase == 'i')
				s.slide = 1.0 - in_size(e);
			s.level = 1.0 - s.slide;
			s.grow_sx = 1.0 - (1.0 - m_.from) * s.slide;
		} else if (fx_ == TILT) {
			const Tilt &u = p_.tilt;
			if (s.phase == 'i') {
				s.sx = s.sy = s.level = in_size(e);
				if (regrow_) { // grown back: no turn-in; the turn it had when it grew back blends into the sway
					s.yaw = tilt_hold_yaw(t);
					s.pitch = tilt_hold_pitch(t);
				} else {
					s.yaw = -u.yaw_deg * (1.0 - q) * (1.0 - q);
					s.pitch = u.pitch_deg * (1.0 - q) * (1.0 - q);
				}
			} else {
				s.yaw = tilt_hold_yaw(t);
				s.pitch = tilt_hold_pitch(t);
			}
		} else if (glows) {
			s.glow = 1.0; // hold
		}
		if (stepped())
			s.sx = s.sy = 1.0;
		s.scale = s.sx;
		return s;
	}

public:
	// Voice bounce: the smoothed voice share v (0..1) on a sample of a bounce pop that is up.
	// Voice rim: the glow at v x the full glow, never under rim.min of it (v = 0 included: a quiet mic keeps a faint rim).
	void apply_voice(Sample &s, double v) const
	{
		if (s.up && s.fx == RIM) {
			const double r = std::clamp(p_.rim.min, 0.0, 1.0);
			s.glow *= r + (1.0 - r) * (std::isfinite(v) ? std::clamp(v, 0.0, 1.0) : 0.0);
			return;
		}
		if (!s.up || s.fx != BOUNCE || !(v > 0))
			return;
		const double k = 1.0 + p_.bounce.max_pct / 100.0 * std::min(v, 1.0);
		s.sx *= k;
		s.sy *= k;
		s.dy -= p_.bounce.lift_pct / 100.0 * std::min(v, 1.0);
		s.scale = s.sx;
	}

	// A trigger at t that keeps the camera up for dur_ms. Returns true when it started a new pop (and picked its
	// effect), false when it lengthened the one that is up (same effect). shown: the Sample level on screen now (the last
	// frame), < 0 = the timeline's; a pop that is shrinking grows back from the first in-moment at least that far in, so
	// the picture never gets smaller (or farther out).
	bool trigger(int64_t t, uint32_t dur_ms, double shown = -1.0)
	{
		if (!up(t)) {
			have_ = true;
			regrow_ = false;
			pop_++;
			fx_ = pick();
			start_ = t;
			phase0_ = t;
			end_ = t + dur_ms;
			return true;
		}
		const Sample s = at(t);
		// D491 c review fix: the spotlight and the takeover stay with this pop; one fading out because the pop was about
		// to end fades back in from where it is (a re-anchor of its fade-in), never a jump. D491 d: only one that is
		// fading out (reanchor); the freeze never comes back (its way out was fixed when it started)
		reanchor(spot_, t, p_.spot.in_ms, p_.spot.out_ms);
		reanchor(take_, t, p_.take.in_ms, p_.take.out_ms);
		end_ = std::max(end_, t + (int64_t)dur_ms);
		if (s.phase == 'o') { // grow back from the first in-moment at least as large as the picture now
			const double now = std::max(s.level, shown);
			regrow_ = true;
			regrow_t_ = t;
			regrow_yaw_ = s.yaw;
			regrow_pitch_ = s.pitch;
			if (stepped()) {
				uint32_t k = 1;
				while (k < m_.steps && in_scale(k) < now - 1e-9)
					k++;
				start_ = t - (int64_t)(((uint64_t)(k - 1) * m_.in_ms + m_.steps - 1) / m_.steps);
			} else {
				int64_t e = 0;
				while (e < (int64_t)in_ms() && in_size(e) < now - 1e-9)
					e++;
				start_ = t - e;
			}
		}
		return false;
	}

	void reset() { have_ = false; }

private:
	// A spotlight or takeover on one pop. Its strength: a smoothstep fade-in from a0 at t0 (0 at its start; an extend
	// re-anchors it at the strength it had), and a fade-out that ends at the pop's end or at stop + out_ms, the earlier.
	struct Accent {
		bool have = false;
		uint64_t pop = 0;
		int64_t start = 0;          // the trigger that started it (its cooldown counts from here)
		int64_t t0 = 0;             // the fade-in runs from a0 at t0
		double a0 = 0;
		int64_t stop = 0;           // from here it fades out on its own (start + in + hold), else the pop's end
	};
	static constexpr int64_t kForever = INT64_C(1) << 60;
	static double ss(double x)
	{
		x = std::clamp(x, 0.0, 1.0);
		return x * x * (3.0 - 2.0 * x);
	}
	double alpha(const Accent &a, int64_t t, uint32_t in, uint32_t out) const
	{
		if (!a.have || a.pop != pop_ || !up(t) || t < a.t0)
			return 0;
		const double a_in = a.a0 + (1.0 - a.a0) * (in ? ss((double)(t - a.t0) / in) : 1.0);
		const int64_t fe = std::min(end_, a.stop + (int64_t)out);
		const double a_out = out ? ss((double)(fe - t) / out) : (t < fe ? 1.0 : 0.0);
		return std::min(a_in, a_out);
	}
	// D491 d (M2): one that still shows on this pop (its cooldown is shorter than the pop) starts again from its level
	// now, never from 0 (the dim or the takeover would snap away).
	bool begin(Accent &a, int64_t t, uint32_t cooldown_ms, int64_t stop_after, uint32_t in, uint32_t out)
	{
		if (!up(t) || (a.have && t - a.start < (int64_t)cooldown_ms))
			return false;
		const double now = alpha(a, t, in, out);
		a = Accent{true, pop_, t, t, now, stop_after >= kForever ? kForever : t + stop_after};
		return true;
	}
	// D491 d (M1): only while the fade-out is the smaller term (the pop was about to end, or the accent's own stop
	// passed): its fade-in restarts from that level. During the fade-in nothing changes, so repeated extends never
	// slow the way in (before, each extend restarted the smoothstep and the entrance took 1-1.7 s).
	void reanchor(Accent &a, int64_t t, uint32_t in, uint32_t out)
	{
		if (!a.have || a.pop != pop_ || t < a.t0 || !up(t))
			return;
		const double a_in = a.a0 + (1.0 - a.a0) * (in ? ss((double)(t - a.t0) / in) : 1.0);
		const int64_t fe = std::min(end_, a.stop + (int64_t)out);
		const double a_out = out ? ss((double)(fe - t) / out) : (t < fe ? 1.0 : 0.0);
		if (!(a_out < a_in))
			return;
		a.a0 = a_out;
		a.t0 = t;
	}
	void quit(Accent &a, int64_t t)
	{
		if (a.have && a.pop == pop_ && a.stop > t)
			a.stop = t;
	}
	// freeze-zoom at t: the frozen frame shows from the first frame (opacity 1, the zoom comes up over inMs) and fades
	// into the live picture on its way out while the zoom goes back
	void freeze_look(Sample &s, int64_t t) const
	{
		const Accent &a = freeze_;
		if (!a.have || a.pop != pop_ || !up(t) || t < a.t0)
			return;
		const Freeze &u = p_.freeze;
		const double in = u.in_ms ? ss((double)(t - a.t0) / u.in_ms) : 1.0;
		const int64_t fe = std::min(end_, a.stop + (int64_t)u.out_ms);
		const double out = u.out_ms ? ss((double)(fe - t) / u.out_ms) : (t < fe ? 1.0 : 0.0);
		s.freeze = out;
		s.zoom_cx = std::clamp(u.cx, 0.0, 1.0);
		s.zoom_cy = std::clamp(u.cy, 0.0, 1.0);
		s.zoom = 1.0 + (std::clamp(u.zoom, 1.0, 2.0) - 1.0) * std::min(in, out);
	}
	// tilt: the sway while up (and what is left of the turn it had when it grew back from its out)
	double regrow_left(int64_t t) const
	{
		return regrow_ ? 1.0 - ss((double)(t - regrow_t_) / std::max<double>(1.0, p_.tilt.in_ms)) : 0.0;
	}
	// D491 d (L6): the sway and the sheen run on the pop's own clock (phase0_, its first start), which a regrow never
	// moves: the regrow blends from the turn it had into the sway where it is now, and a sheen on its way runs on.
	double tilt_hold_yaw(int64_t t) const
	{
		const Tilt &u = p_.tilt;
		const double eh = std::max<double>(0.0, (double)(t - phase0_ - (int64_t)u.in_ms));
		const double sway = u.sway_ms ? u.sway_deg * std::sin(2.0 * 3.14159265358979323846 * eh / u.sway_ms) : 0.0;
		const double r = regrow_left(t);
		return r * regrow_yaw_ + (1.0 - r) * sway;
	}
	double tilt_hold_pitch(int64_t t) const
	{
		const Tilt &u = p_.tilt;
		const double eh = std::max<double>(0.0, (double)(t - phase0_ - (int64_t)u.in_ms));
		const double sway = u.sway_ms ? 0.5 * u.pitch_deg * std::sin(2.0 * 3.14159265358979323846 * eh / (1.37 * u.sway_ms)) : 0.0;
		const double r = regrow_left(t);
		return r * regrow_pitch_ + (1.0 - r) * sway;
	}
	// tilt: the sheen band's place across the card (-0.3 .. 1.3 while one sweeps), -1 none. Sweeps start in the hold, one
	// every sheenEveryMs; one that started before the out runs to its end.
	double sheen_at(int64_t t, int64_t out_start) const
	{
		const Tilt &u = p_.tilt;
		const double eh = (double)(t - phase0_ - (int64_t)u.in_ms);
		if (eh < 0 || !u.sheen_ms || !u.sheen_every_ms || !(u.sheen > 0))
			return -1;
		const double k = std::floor(eh / u.sheen_every_ms);
		if (phase0_ + (int64_t)u.in_ms + (int64_t)(k * u.sheen_every_ms) >= out_start)
			return -1;
		const double v = (eh - k * u.sheen_every_ms) / u.sheen_ms;
		return v < 1.0 ? -0.3 + 1.6 * v : -1;
	}

	Motion m_;
	FxParams p_;
	std::vector<int> pool_;
	std::mt19937 rng_{0x55aa1234u};
	int fx_ = GROW, last_ = -1;
	bool have_ = false, regrow_ = false; // regrow_: this pop grew back from its out (no in-tilt, no in-squash)
	int64_t start_ = 0, end_ = 0;
	int64_t phase0_ = 0; // the pop's first start (a regrow moves start_, never this): the tilt's sway and sheen clock
	uint64_t pop_ = 0, take_id_ = 0; // pop_: counts new pops (the spotlight and takeover belong to one)
	Accent spot_, take_, freeze_;
	uint64_t quiet_pop_ = 0; // quiet(): the pop whose effect was switched off, from quiet_t_
	int64_t quiet_t_ = 0;
	int64_t regrow_t_ = 0;
	double regrow_yaw_ = 0, regrow_pitch_ = 0;

	int pick()
	{
		std::vector<int> c;
		for (int f : pool_)
			if (f >= 0 && f < FX_COUNT && std::find(c.begin(), c.end(), f) == c.end() && p_.weight[f] > 0)
				c.push_back(f);
		if (c.empty())
			return last_ = GROW;
		if (c.size() > 1)
			c.erase(std::remove(c.begin(), c.end(), last_), c.end()); // no repeat of the last one
		double sum = 0;
		for (int f : c)
			sum += p_.weight[f];
		double r = std::uniform_real_distribution<double>(0.0, sum)(rng_);
		int got = c.back();
		for (int f : c) {
			if (r < p_.weight[f]) {
				got = f;
				break;
			}
			r -= p_.weight[f];
		}
		return last_ = got;
	}
};

} // namespace campop
