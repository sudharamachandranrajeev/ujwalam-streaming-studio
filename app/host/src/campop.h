// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: camera pop timeline (D487). Pure: no libobs, no locks; Studio owns one and asks it once per video
// frame (obs tick callback) what the camera layer should look like.
//
// Motion = the legacy cam-pop tool (legacy/tools/cam-pop.mjs:129-146, values in data/effects/guards.json
// rules.campop.motion, sent by the UI server in campop.set):
//   in : step k (1..steps) from (k-1)*inMs/steps after the trigger, scale = from + (1-from) * (1-(1-k/steps)^3)
//        (ease-out cubic; legacy set the from-scale and then step 1 in the same batch, so the first picture is step 1)
//   hold at 1.0
//   out: step j (1..steps) from end-outMs+(j-1)*outMs/steps, scale = 1 - (1-from) * (j/steps)^2 (ease-in quadratic)
//   hidden at end = trigger + durationMs (effects.campop.durationMs, 5000; legacy holdSec*1000).
// Scaled about the layer's centre (the item is centre-aligned, studio.cpp apply_placement), like legacy scaled().
// D487 change: a trigger while the camera is up moves the end to trigger + durationMs (legacy dropped it); during the
// shrink it grows back from the in-step that matches the current size, so the picture never jumps.
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace campop {

struct Motion {
	double from = 0.72;
	uint32_t steps = 6, in_ms = 360, out_ms = 300;
};

struct Sample {
	bool up = false;  // the pop is on screen
	char phase = 'r'; // r rest, i in, h hold, o out
	int step = 0;     // in/out step 1..steps, 0 in rest and hold
	double scale = 1.0;
};

class Timeline {
public:
	void set_motion(const Motion &m) { m_ = m; }
	const Motion &motion() const { return m_; }
	bool up(int64_t t) const { return have_ && t < end_; }
	int64_t start() const { return start_; }
	int64_t end() const { return end_; }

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

	Sample at(int64_t t) const
	{
		Sample s;
		if (!up(t))
			return s;
		s.up = true;
		const int64_t out_start = end_ - (int64_t)m_.out_ms;
		if (m_.out_ms > 0 && t >= out_start) {
			const uint32_t j = (uint32_t)std::min<int64_t>(m_.steps, (t - out_start) * m_.steps / m_.out_ms + 1);
			s.phase = 'o';
			s.step = (int)j;
			s.scale = out_scale(j);
			return s;
		}
		const int64_t e = t - start_;
		if (m_.in_ms > 0 && e < (int64_t)m_.in_ms) {
			const uint32_t k = (uint32_t)std::min<int64_t>(m_.steps, std::max<int64_t>(0, e) * m_.steps / m_.in_ms + 1);
			s.phase = 'i';
			s.step = (int)k;
			s.scale = in_scale(k);
			return s;
		}
		s.phase = 'h';
		s.scale = 1.0;
		return s;
	}

	// A trigger at t that keeps the camera up for dur_ms. Returns true when it started a new pop, false when it
	// lengthened the one that is up. shown: the scale on screen now (the last frame), < 0 = the timeline's; a pop
	// that is shrinking grows back from the first in-step at least that large, so the picture never gets smaller.
	bool trigger(int64_t t, uint32_t dur_ms, double shown = -1.0)
	{
		if (!up(t)) {
			have_ = true;
			start_ = t;
			end_ = t + dur_ms;
			return true;
		}
		const Sample s = at(t);
		end_ = std::max(end_, t + (int64_t)dur_ms);
		if (s.phase == 'o') { // grow back from the first in-step at least as large as the picture now
			const double now = std::max(s.scale, shown);
			uint32_t k = 1;
			while (k < m_.steps && in_scale(k) < now - 1e-9)
				k++;
			start_ = t - (int64_t)(((uint64_t)(k - 1) * m_.in_ms + m_.steps - 1) / m_.steps);
		}
		return false;
	}

	void reset() { have_ = false; }

private:
	Motion m_;
	bool have_ = false;
	int64_t start_ = 0, end_ = 0;
};

} // namespace campop
