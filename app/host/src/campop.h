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
// Spotlight (D491 b, not in the pick): a trigger whose source starts with "campop-spotlight-" (a kill chain or a hype
// chat burst, decided by the overlay child) dims the game layer under the camera while the pop is up: dim 0 -> spot.dim
// over spot.inMs (smoothstep), held, back to 0 over spot.outMs before the pop ends. One fade down and one up per pop:
// at most one flash. At most one spotlight per spot.cooldownMs (from its start).
// Extending a pop while it shrinks grows it back from the matching in-moment (level); flip and squash then come back
// without their in-tilt and in-squash, so nothing jumps (D491 review fix).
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

enum Fx { GROW = 0, PUNCH, FLIP, NEON, BOUNCE, SQUASH, SLIDE, FX_COUNT };
inline const char *fx_name(int f)
{
	static const char *const n[FX_COUNT] = {"grow", "punch", "flip", "neon", "bounce", "squash", "slide"};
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
struct FxParams {
	Punch punch;
	Flip flip;
	Bounce bounce;
	Squash squash;
	Slide slide;
	Spot spot;
	double weight[FX_COUNT] = {1, 1, 1, 1, 1, 1, 1};
};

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

	// grow, neon and bounce move in the grow's steps; the others are continuous
	bool stepped() const { return fx_ == GROW || fx_ == NEON || fx_ == BOUNCE; }
	uint32_t in_ms() const
	{
		return fx_ == PUNCH ? p_.punch.in_ms : fx_ == FLIP ? p_.flip.in_ms : fx_ == SQUASH ? p_.squash.in_ms : fx_ == SLIDE ? p_.slide.in_ms : m_.in_ms;
	}
	uint32_t out_ms() const
	{
		return fx_ == PUNCH ? p_.punch.out_ms : fx_ == FLIP ? p_.flip.out_ms : fx_ == SQUASH ? p_.squash.out_ms : fx_ == SLIDE ? p_.slide.out_ms : m_.out_ms;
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
		if (fx_ == SQUASH)
			return m_.from + (1.0 - m_.from) * (1.0 - std::pow(1.0 - q, 3.0));
		if (fx_ == SLIDE)
			return 1.0 - std::pow(1.0 - q, 3.0);
		return 1.0;
	}

	// Spotlight: the dim at t (0 when none is running in the pop that is up).
	double dim_at(int64_t t) const
	{
		if (!spot_have_ || !up(t) || spot_start_ < start_ || t < spot_start_)
			return 0;
		const Spot &p = p_.spot;
		auto ss = [](double x) { x = std::clamp(x, 0.0, 1.0); return x * x * (3.0 - 2.0 * x); };
		const double a_in = p.in_ms ? ss((double)(t - spot_start_) / p.in_ms) : 1.0;
		const double a_out = p.out_ms ? ss((double)(end_ - t) / p.out_ms) : 1.0;
		return p.dim * std::min(a_in, a_out);
	}
	// A spotlight trigger at t: starts the dim on the pop that is up, unless one started less than cooldownMs ago.
	bool spot(int64_t t)
	{
		if (!up(t) || (spot_have_ && t - spot_start_ < (int64_t)p_.spot.cooldown_ms))
			return false;
		spot_have_ = true;
		spot_start_ = t;
		return true;
	}
	int64_t spot_start() const { return spot_have_ ? spot_start_ : -1; }

	Sample at(int64_t t) const
	{
		Sample s;
		if (!up(t))
			return s;
		s.up = true;
		s.fx = fx_;
		s.dim = dim_at(t);
		s.edge_gap = p_.slide.max_gap_pct / 100.0;
		const uint32_t in = in_ms(), out = out_ms();
		const int64_t out_start = end_ - (int64_t)out;
		const int64_t e = t - start_;
		if (out > 0 && t >= out_start) {
			const int64_t eo = t - out_start;
			s.phase = 'o';
			s.step = (int)std::min<int64_t>(m_.steps, eo * m_.steps / out + 1);
			if (stepped()) {
				s.scale = out_scale((uint32_t)s.step);
				s.sx = s.sy = s.level = s.scale;
				if (fx_ == NEON)
					s.glow = std::clamp(1.0 - (double)eo / (double)out, 0.0, 1.0);
				return s;
			}
			const double q = std::clamp((double)eo / (double)out, 0.0, 1.0);
			if (fx_ == PUNCH || fx_ == SQUASH) {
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
				if (fx_ == NEON)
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
		} else if (fx_ == NEON) {
			s.glow = 1.0; // hold
		}
		if (stepped())
			s.sx = s.sy = 1.0;
		s.scale = s.sx;
		return s;
	}

	// Voice bounce: the smoothed voice share v (0..1) on a sample of a bounce pop that is up.
	void apply_voice(Sample &s, double v) const
	{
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
			fx_ = pick();
			start_ = t;
			end_ = t + dur_ms;
			return true;
		}
		const Sample s = at(t);
		end_ = std::max(end_, t + (int64_t)dur_ms);
		if (s.phase == 'o') { // grow back from the first in-moment at least as large as the picture now
			const double now = std::max(s.level, shown);
			regrow_ = true;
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
	Motion m_;
	FxParams p_;
	std::vector<int> pool_;
	std::mt19937 rng_{0x55aa1234u};
	int fx_ = GROW, last_ = -1;
	bool have_ = false, regrow_ = false; // regrow_: this pop grew back from its out (no in-tilt, no in-squash)
	bool spot_have_ = false;
	int64_t start_ = 0, end_ = 0, spot_start_ = 0;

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
