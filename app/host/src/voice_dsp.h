// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: character voice DSP (R1 phase 6c, D458). Processor only, no GPU, no library, no allocation on the
// audio thread. Header-only so the offline bench (app/host/tools/voice_bench.cpp) runs the exact same code.
//
// A Chain is built from one character's "chain" object (data/games/codm/voices.json; the engine knows no
// character). Stages run in a fixed order, each off when its amount is 0:
//   high-pass -> low-pass -> pitch (two-grain delay-line shifter, grain 10-40 ms) -> peak EQ bands ->
//   comb (metal ring / resonance) -> ring modulator -> drive (tanh distortion) -> breath (noise that follows the
//   voice) -> bubble (short rising blips, random, follow the voice) -> squelch (radio noise burst when a phrase ends)
//   -> compressor -> gain -> limiter (instant attack: the output never passes the ceiling).
// Latency: only the pitch stage delays the voice; its mean delay is grain/2 (10 ms at the 20 ms default) and its
// most is one grain. Engine swaps chains with a crossfade (20 ms) so a change never clicks.
#pragma once

#include "json.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace voice {

constexpr double kPi = 3.14159265358979323846;

struct Band {
	double hz = 1000, db = 0, q = 1;
};

struct Params {
	double highpass_hz = 0, lowpass_hz = 0;
	double pitch_semitones = 0, grain_ms = 20;
	std::vector<Band> eq;
	double comb_ms = 0, comb_feedback = 0, comb_mix = 0;
	double ring_hz = 0, ring_mix = 0;
	double drive = 0, drive_mix = 0;
	double breath = 0;
	double bubble_rate = 0, bubble_level = 0;
	double squelch_level = 0, squelch_ms = 120;
	double comp_threshold_db = 0, comp_ratio = 1;
	double gain_db = 0, ceiling_db = -1;
};

inline double clampd(double v, double lo, double hi)
{
	return v < lo ? lo : v > hi ? hi : v;
}

// Reads a chain object. Unknown keys and wrong types are reported in `err` (first problem only); values are clamped to
// the ranges below (the same ranges the data check uses: services/voice/voices.mjs RANGES).
inline bool parse_params(const json::Value &c, Params &p, std::string &err)
{
	if (!c.is_object()) {
		err = "chain must be an object";
		return false;
	}
	auto num = [&](const json::Value &o, const char *k, double &out, double lo, double hi) {
		const json::Value *v = o.find(k);
		if (!v)
			return true;
		if (!v->is_number()) {
			err = std::string(k) + " must be a number";
			return false;
		}
		out = clampd(v->as_double(), lo, hi);
		return true;
	};
	auto obj = [&](const char *k) -> const json::Value * {
		const json::Value *v = c.find(k);
		return v && v->is_object() ? v : nullptr;
	};
	static const char *known[] = {"highpassHz", "lowpassHz", "pitch", "eq", "comb", "ring", "drive", "breath",
				      "bubble", "squelch", "compressor", "gainDb", "ceilingDb"};
	for (auto &m : c.members())
		if (std::find_if(std::begin(known), std::end(known), [&](const char *k) { return m.first == k; }) == std::end(known)) {
			err = "unknown chain key " + m.first;
			return false;
		}
	bool ok = num(c, "highpassHz", p.highpass_hz, 0, 2000) && num(c, "lowpassHz", p.lowpass_hz, 0, 20000) &&
		  num(c, "gainDb", p.gain_db, -24, 24) && num(c, "ceilingDb", p.ceiling_db, -12, -0.1);
	if (auto *o = obj("pitch"))
		ok = ok && num(*o, "semitones", p.pitch_semitones, -12, 12) && num(*o, "grainMs", p.grain_ms, 10, 40);
	if (auto *o = obj("comb"))
		ok = ok && num(*o, "ms", p.comb_ms, 0, 30) && num(*o, "feedback", p.comb_feedback, 0, 0.9) && num(*o, "mix", p.comb_mix, 0, 1);
	if (auto *o = obj("ring"))
		ok = ok && num(*o, "hz", p.ring_hz, 0, 2000) && num(*o, "mix", p.ring_mix, 0, 1);
	if (auto *o = obj("drive"))
		ok = ok && num(*o, "amount", p.drive, 0, 40) && num(*o, "mix", p.drive_mix, 0, 1);
	if (auto *o = obj("breath"))
		ok = ok && num(*o, "level", p.breath, 0, 0.5);
	if (auto *o = obj("bubble"))
		ok = ok && num(*o, "rate", p.bubble_rate, 0, 10) && num(*o, "level", p.bubble_level, 0, 0.5);
	if (auto *o = obj("squelch"))
		ok = ok && num(*o, "level", p.squelch_level, 0, 0.5) && num(*o, "ms", p.squelch_ms, 20, 400);
	if (auto *o = obj("compressor"))
		ok = ok && num(*o, "thresholdDb", p.comp_threshold_db, -60, 0) && num(*o, "ratio", p.comp_ratio, 1, 20);
	if (const json::Value *e = c.find("eq")) {
		if (!e->is_array() || e->size() > 6) {
			err = "eq must be a list of at most 6 bands";
			return false;
		}
		for (auto &b : e->as_array()) {
			Band band;
			if (!b.is_object()) {
				err = "eq band must be an object";
				return false;
			}
			ok = ok && num(b, "hz", band.hz, 20, 16000) && num(b, "db", band.db, -24, 24) && num(b, "q", band.q, 0.1, 20);
			p.eq.push_back(band);
		}
	}
	return ok;
}

// Filter order (voice_filter.cpp place): libobs runs a source's filter array from the last entry to the first, and
// moving an entry to index `to` leaves it at `to`. vi = the voice's index, late = the highest index among compressor,
// duck and limiter (-1 = none). Returns the index that makes the voice run right before that tool, or -1 = stay.
inline int place_target(int vi, int late)
{
	if (late < 0 || vi < 0 || vi == late + 1)
		return -1;
	return vi > late ? late + 1 : late;
}

// RBJ biquad, transposed direct form II.
struct Biquad {
	double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
	void set(double sr, int kind, double hz, double q, double db = 0)
	{
		hz = clampd(hz, 10, sr * 0.45);
		double w = 2 * kPi * hz / sr, cw = std::cos(w), sw = std::sin(w), al = sw / (2 * q);
		double A = std::pow(10.0, db / 40), a0;
		if (kind == 0) { // low-pass
			b0 = (1 - cw) / 2, b1 = 1 - cw, b2 = (1 - cw) / 2, a0 = 1 + al, a1 = -2 * cw, a2 = 1 - al;
		} else if (kind == 1) { // high-pass
			b0 = (1 + cw) / 2, b1 = -(1 + cw), b2 = (1 + cw) / 2, a0 = 1 + al, a1 = -2 * cw, a2 = 1 - al;
		} else { // peak
			b0 = 1 + al * A, b1 = -2 * cw, b2 = 1 - al * A, a0 = 1 + al / A, a1 = -2 * cw, a2 = 1 - al / A;
		}
		b0 /= a0, b1 /= a0, b2 /= a0, a1 /= a0, a2 /= a0;
	}
	inline float run(float x)
	{
		double y = b0 * x + z1;
		z1 = b1 * x - a1 * y + z2;
		z2 = b2 * x - a2 * y;
		return (float)y;
	}
};

// Small fast noise (xorshift), -1..1.
struct Noise {
	uint32_t s = 0x9E3779B9u;
	inline float next()
	{
		s ^= s << 13, s ^= s >> 17, s ^= s << 5;
		return (float)((int32_t)s) * (1.0f / 2147483648.0f);
	}
};

class Chain {
public:
	Chain(const Params &p, double sr) : p_(p), sr_(sr)
	{
		if (p.highpass_hz > 0)
			hp_.set(sr, 1, p.highpass_hz, 0.707), hp2_.set(sr, 1, p.highpass_hz, 0.707);
		if (p.lowpass_hz > 0)
			lp_.set(sr, 0, p.lowpass_hz, 0.707), lp2_.set(sr, 0, p.lowpass_hz, 0.707);
		for (auto &b : p.eq) {
			Biquad q;
			q.set(sr, 2, b.hz, b.q, b.db);
			eq_.push_back(q);
		}
		ratio_ = std::pow(2.0, p.pitch_semitones / 12.0);
		grain_ = std::max(16, (int)(p.grain_ms * sr / 1000));
		pbuf_.assign(grain_ * 4, 0.f);
		comb_n_ = (int)(p.comb_ms * sr / 1000);
		cbuf_.assign(std::max(1, comb_n_ + 1), 0.f);
		breath_hp_.set(sr, 1, 2500, 0.707);
		bubble_bp_.set(sr, 2, 700, 2, 0);
		squelch_hp_.set(sr, 1, 1500, 0.707);
		env_att_ = std::exp(-1.0 / (0.005 * sr));
		env_rel_ = std::exp(-1.0 / (0.080 * sr));
		lim_rel_ = std::exp(-1.0 / (0.050 * sr));
		ceiling_ = (float)std::pow(10.0, p.ceiling_db / 20);
		gain_ = (float)std::pow(10.0, p.gain_db / 20);
	}
	// Samples of delay this chain adds (mean, for reports).
	int latency_samples() const { return ratio_ == 1.0 ? 0 : grain_ / 2; }
	int max_latency_samples() const { return ratio_ == 1.0 ? 0 : grain_; }

	inline float run(float x)
	{
		const Params &p = p_;
		if (p.highpass_hz > 0)
			x = hp2_.run(hp_.run(x));
		if (p.lowpass_hz > 0)
			x = lp2_.run(lp_.run(x));
		// Envelope of the (filtered) voice, used by breath, bubble, squelch and compressor.
		float ax = std::fabs(x);
		env_ = ax > env_ ? (float)(env_att_ * env_ + (1 - env_att_) * ax) : (float)(env_rel_ * env_ + (1 - env_rel_) * ax);
		if (ratio_ != 1.0)
			x = pitch(x);
		for (auto &b : eq_)
			x = b.run(x);
		if (comb_n_ > 0 && p.comb_mix > 0) {
			float d = cbuf_[cpos_];
			float w = x + (float)p.comb_feedback * d;
			cbuf_[cpos_] = w;
			cpos_ = (cpos_ + 1) % (int)cbuf_.size();
			x = (float)((1 - p.comb_mix) * x + p.comb_mix * d);
		}
		if (p.ring_mix > 0 && p.ring_hz > 0) {
			ring_ph_ += p.ring_hz / sr_;
			if (ring_ph_ >= 1)
				ring_ph_ -= 1;
			x = (float)((1 - p.ring_mix) * x + p.ring_mix * x * std::sin(2 * kPi * ring_ph_));
		}
		if (p.drive_mix > 0 && p.drive > 0) {
			float k = (float)(1 + p.drive);
			float d = std::tanh(k * x) / std::tanh(k);
			x = (float)((1 - p.drive_mix) * x + p.drive_mix * d * 0.5);
		}
		float voiced = std::min(1.0f, env_ * 8);
		if (p.breath > 0)
			x += (float)p.breath * voiced * breath_hp_.run(noise_.next());
		if (p.bubble_level > 0 && p.bubble_rate > 0)
			x += bubble(voiced);
		if (p.squelch_level > 0)
			x += squelch();
		if (p.comp_ratio > 1) {
			double lvl = 20 * std::log10(env_ + 1e-9);
			double over = lvl - p.comp_threshold_db;
			if (over > 0)
				x *= (float)std::pow(10.0, -over * (1 - 1 / p.comp_ratio) / 20);
		}
		x *= gain_;
		// Limiter: instant attack (never above the ceiling), 50 ms release.
		float need = std::fabs(x) > ceiling_ ? ceiling_ / std::fabs(x) : 1.0f;
		lim_g_ = need < lim_g_ ? need : (float)(lim_rel_ * lim_g_ + (1 - lim_rel_) * 1.0);
		if (lim_g_ > 1)
			lim_g_ = 1;
		x *= lim_g_;
		if (x > ceiling_)
			x = ceiling_;
		else if (x < -ceiling_)
			x = -ceiling_;
		return x;
	}

private:
	// Two read taps half a grain apart, each moving at `ratio` through a delay line, faded with sin^2 windows that sum
	// to 1. Delay of each tap runs over 0..grain, so the mean delay is grain/2.
	inline float pitch(float x)
	{
		int n = (int)pbuf_.size();
		pbuf_[wpos_] = x;
		float out = 0;
		for (int t = 0; t < 2; t++) {
			double ph = std::fmod(phase_ + t * 0.5, 1.0); // 0..1 through the grain
			double delay = ratio_ < 1 ? ph * grain_ : (1 - ph) * grain_;
			double rp = wpos_ - delay - 1;
			while (rp < 0)
				rp += n;
			int i0 = (int)rp;
			double fr = rp - i0;
			float s = (float)(pbuf_[i0 % n] * (1 - fr) + pbuf_[(i0 + 1) % n] * fr);
			double w = std::sin(kPi * ph);
			out += (float)(s * w * w);
		}
		phase_ += std::fabs(1 - ratio_) / grain_;
		if (phase_ >= 1)
			phase_ -= 1;
		wpos_ = (wpos_ + 1) % n;
		return out;
	}
	inline float bubble(float voiced)
	{
		if (bub_left_ <= 0) {
			// a new blip starts at random, about `rate` per second while the voice is on
			if (voiced > 0.2f && (noise_.next() * 0.5f + 0.5f) < p_.bubble_rate / sr_) {
				bub_len_ = bub_left_ = (int)(sr_ * (0.012 + 0.02 * (noise_.next() * 0.5 + 0.5)));
				bub_hz_ = 350 + 350 * (noise_.next() * 0.5 + 0.5);
			}
			return 0;
		}
		double t = 1.0 - (double)bub_left_ / bub_len_;
		bub_ph_ += (bub_hz_ * (1 + 1.5 * t)) / sr_;
		bub_left_--;
		double w = std::sin(kPi * t);
		return (float)(p_.bubble_level * w * std::sin(2 * kPi * bub_ph_)) + 0.3f * (float)p_.bubble_level * (float)w * bubble_bp_.run(noise_.next());
	}
	inline float squelch()
	{
		// A phrase = the voice held above -40 dBFS for at least 200 ms; when it drops below -50 dBFS, a short
		// band-limited noise burst plays (a radio key-up).
		const float on = 0.01f, off = 0.00316f;
		if (env_ > on)
			held_++;
		else if (env_ < off) {
			if (held_ > sr_ * 0.2 && sq_left_ <= 0)
				sq_len_ = sq_left_ = (int)(p_.squelch_ms * sr_ / 1000);
			held_ = 0;
		}
		if (sq_left_ <= 0)
			return 0;
		double t = 1.0 - (double)sq_left_ / sq_len_;
		sq_left_--;
		double w = t < 0.1 ? t / 0.1 : (1 - t) / 0.9;
		return (float)(p_.squelch_level * w) * squelch_hp_.run(noise_.next());
	}

	Params p_;
	double sr_;
	Biquad hp_, hp2_, lp_, lp2_, breath_hp_, bubble_bp_, squelch_hp_;
	std::vector<Biquad> eq_;
	double ratio_ = 1, phase_ = 0;
	int grain_ = 960, wpos_ = 0;
	std::vector<float> pbuf_;
	int comb_n_ = 0, cpos_ = 0;
	std::vector<float> cbuf_;
	double ring_ph_ = 0;
	Noise noise_;
	float env_ = 0;
	double env_att_ = 0, env_rel_ = 0, lim_rel_ = 0;
	float lim_g_ = 1, ceiling_ = 0.89f, gain_ = 1;
	int bub_left_ = 0, bub_len_ = 1;
	double bub_hz_ = 500, bub_ph_ = 0;
	long held_ = 0;
	int sq_left_ = 0, sq_len_ = 1;
};

// Runs the current chain (or the dry voice for Off) and swaps to a new one with an equal-power crossfade. set() is
// called on a control thread; process() on the audio thread. The handover is lock-free (one pending slot); a chain
// that is let go is parked for the control thread to free (never freed on the audio thread).
class Engine {
public:
	explicit Engine(double sr) : sr_(sr), xfade_n_(std::max(1, (int)(0.020 * sr))) {}
	~Engine()
	{
		delete pending_.exchange(nullptr);
		delete retired_.exchange(nullptr);
		delete next_;
		delete cur_;
	}
	double rate() const { return sr_; }
	// chain == nullptr: Off. Takes ownership. Frees a chain retired earlier.
	void set(Chain *chain)
	{
		delete retired_.exchange(nullptr);
		Chain *old = pending_.exchange(chain ? chain : off_marker());
		if (old && old != off_marker())
			delete old;
		set_count_++;
	}
	void process(float *buf, int n)
	{
		for (int i = 0; i < n; i++) {
			if (xleft_ == 0) {
				Chain *p = pending_.exchange(nullptr);
				if (p) {
					next_ = p == off_marker() ? nullptr : p;
					next_off_ = p == off_marker();
					xleft_ = xfade_n_;
				}
			}
			float x = buf[i];
			float a = cur_ ? cur_->run(x) : x;
			if (xleft_ > 0) {
				float b = next_ ? next_->run(x) : x;
				double t = 1.0 - (double)xleft_ / xfade_n_;
				double ga = std::cos(t * kPi / 2), gb = std::sin(t * kPi / 2);
				buf[i] = (float)(ga * a + gb * b);
				if (--xleft_ == 0) {
					Chain *old = cur_;
					cur_ = next_;
					next_ = nullptr;
					if (old) {
						Chain *prev = retired_.exchange(old);
						delete prev; // only when the control thread has not freed the last one (rare)
					}
				}
			} else
				buf[i] = a;
		}
	}
	bool active() const { return cur_ != nullptr; }
	int latency_samples() const { return cur_ ? cur_->latency_samples() : 0; }

private:
	static Chain *off_marker() { return reinterpret_cast<Chain *>(uintptr_t(1)); }
	double sr_;
	int xfade_n_, xleft_ = 0;
	Chain *cur_ = nullptr, *next_ = nullptr;
	bool next_off_ = false;
	std::atomic<Chain *> pending_{nullptr}, retired_{nullptr};
	std::atomic<uint64_t> set_count_{0};
};

} // namespace voice
