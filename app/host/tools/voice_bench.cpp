// SPDX-License-Identifier: GPL-3.0-or-later
// Offline bench for the character voice DSP (R1 phase 6c, D458). Runs app/host/src/voice_dsp.h on a synthetic
// voice-like signal (no recordings): a 140 Hz glottal pulse train with vibrato through three formant bands, in
// syllables. Prints one JSON object with latency, CPU per 10 ms block, peaks, pitch accuracy and switch clicks.
//   voice_bench <voices.json> [wav-out-dir]
// Built and run by tests/voice-dsp.test.mjs (cl from VS Build Tools); never part of the host.
#include "../src/voice_dsp.h"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <fstream>
#include <limits>
#include <sstream>

using namespace voice;

static const double SR = 48000;

static std::vector<float> synth_voice(double seconds, double f0 = 140)
{
	int n = (int)(seconds * SR);
	std::vector<float> s(n);
	Biquad f1, f2, f3;
	f1.set(SR, 2, 600, 4, 18), f2.set(SR, 2, 1400, 5, 14), f3.set(SR, 2, 2600, 6, 10);
	Noise nz;
	double ph = 0;
	for (int i = 0; i < n; i++) {
		double t = i / SR;
		double f = f0 * (1 + 0.02 * std::sin(2 * kPi * 5 * t));
		ph += f / SR;
		if (ph >= 1)
			ph -= 1;
		double pulse = ph < 0.1 ? std::sin(kPi * ph / 0.1) : 0; // glottal pulse
		double syl = std::fmod(t, 0.45);
		double env = syl < 0.3 ? std::sin(kPi * syl / 0.3) : 0;
		if (t > seconds - 0.6)
			env = 0; // a pause at the end: the squelch plays here
		float x = (float)(pulse * 0.6 + 0.01 * nz.next());
		x = f3.run(f2.run(f1.run(x))) * 0.05f;
		s[i] = (float)(x * env);
	}
	float pk = 0;
	for (float v : s)
		pk = std::max(pk, std::fabs(v));
	for (float &v : s)
		v *= 0.5f / pk; // -6 dBFS peak
	return s;
}

static double f0_autocorr(const std::vector<float> &x, int from, int len)
{
	int lo = (int)(SR / 400), hi = (int)(SR / 60);
	double best = -1;
	int bl = lo;
	for (int l = lo; l <= hi; l++) {
		double c = 0, e1 = 0, e2 = 0;
		for (int i = from; i < from + len; i++)
			c += x[i] * x[i + l], e1 += x[i] * x[i], e2 += x[i + l] * x[i + l];
		double r = c / std::sqrt(e1 * e2 + 1e-12);
		if (r > best)
			best = r, bl = l;
	}
	// parabolic refine
	auto r_at = [&](int l) {
		double c = 0, e1 = 0, e2 = 0;
		for (int i = from; i < from + len; i++)
			c += x[i] * x[i + l], e1 += x[i] * x[i], e2 += x[i + l] * x[i + l];
		return c / std::sqrt(e1 * e2 + 1e-12);
	};
	double a = r_at(bl - 1), b = r_at(bl), c = r_at(bl + 1);
	double d = (a - c) / (2 * (a - 2 * b + c));
	return SR / (bl + (std::isfinite(d) ? d : 0));
}

static void write_wav(const std::string &path, const std::vector<float> &s)
{
	std::ofstream f(path, std::ios::binary);
	auto u32 = [&](uint32_t v) { f.write((const char *)&v, 4); };
	auto u16 = [&](uint16_t v) { f.write((const char *)&v, 2); };
	uint32_t bytes = (uint32_t)s.size() * 2;
	f.write("RIFF", 4), u32(36 + bytes), f.write("WAVEfmt ", 8), u32(16), u16(1), u16(1), u32((uint32_t)SR),
		u32((uint32_t)SR * 2), u16(2), u16(16), f.write("data", 4), u32(bytes);
	for (float v : s) {
		int16_t q = (int16_t)std::lround(clampd(v, -1, 1) * 32767);
		f.write((const char *)&q, 2);
	}
}

int main(int argc, char **argv)
{
	if (argc < 2) {
		std::fprintf(stderr, "usage: voice_bench <voices.json> [wav-out-dir]\n");
		return 2;
	}
	std::ifstream in(argv[1], std::ios::binary);
	std::stringstream ss;
	ss << in.rdbuf();
	auto pr = json::parse(ss.str());
	if (!pr.ok) {
		std::fprintf(stderr, "voices.json: %s\n", pr.error.c_str());
		return 2;
	}
	std::string outdir = argc > 2 ? argv[2] : "";
	std::vector<std::pair<std::string, Params>> chars;
	for (auto &c : pr.value.find("characters")->as_array()) {
		Params p;
		std::string err;
		if (!parse_params(*c.find("chain"), p, err)) {
			std::fprintf(stderr, "%s: %s\n", c.find("id")->as_string().c_str(), err.c_str());
			return 2;
		}
		chars.push_back({c.find("id")->as_string(), p});
	}
	const int B = 480; // 10 ms at 48 kHz (one libobs audio packet is 1024 frames; 480 is the stricter case)
	auto voice = synth_voice(3.0);
	json::Value out = json::Value::object();
	json::Value per = json::Value::array();
	if (!outdir.empty())
		write_wav(outdir + "/dry.wav", voice);
	for (auto &[id, p] : chars) {
		json::Value r = json::Value::object();
		r.set("id", id);
		// CPU: process the 3 s signal 20 times in 10 ms blocks.
		double us_total = 0;
		int blocks = 0;
		float peak = 0;
		bool finite = true;
		std::vector<float> res;
		for (int rep = 0; rep < 20; rep++) {
			Chain ch(p, SR);
			std::vector<float> buf = voice;
			auto t0 = std::chrono::steady_clock::now();
			for (size_t i = 0; i + B <= buf.size(); i += B)
				for (int k = 0; k < B; k++)
					buf[i + k] = ch.run(buf[i + k]);
			auto t1 = std::chrono::steady_clock::now();
			us_total += std::chrono::duration<double, std::micro>(t1 - t0).count();
			blocks += (int)(buf.size() / B);
			if (rep == 0)
				res = buf;
		}
		for (float v : res) {
			finite = finite && std::isfinite(v);
			peak = std::max(peak, std::fabs(v));
		}
		Chain probe(p, SR);
		r.set("latencyMsMean", 1000.0 * probe.latency_samples() / SR);
		r.set("latencyMsMax", 1000.0 * probe.max_latency_samples() / SR);
		// Measured: delay of a 1 kHz tone burst onset (first sample above -40 dBFS), dry vs wet, chain without
		// filters that would change the onset (pitch stage only).
		{
			Params q;
			q.pitch_semitones = p.pitch_semitones;
			q.grain_ms = p.grain_ms;
			Chain c2(q, SR);
			int n = (int)(0.2 * SR), on = (int)(0.05 * SR), seen = -1;
			for (int i = 0; i < n; i++) {
				float x = i >= on ? 0.5f * (float)std::sin(2 * kPi * 1000 * (i - on) / SR) : 0.f;
				float y = c2.run(x);
				if (seen < 0 && std::fabs(y) > 0.005f)
					seen = i;
			}
			r.set("onsetDelayMs", seen < 0 ? -1.0 : 1000.0 * (seen - on) / SR);
		}
		r.set("usPer10msBlock", us_total / blocks);
		r.set("cpuPercentOneCore", 100.0 * (us_total / blocks) / 10000.0);
		r.set("peakDbfs", 20 * std::log10(peak + 1e-12));
		r.set("ceilingDbfs", p.ceiling_db);
		r.set("finite", finite);
		if (!outdir.empty())
			write_wav(outdir + "/" + id + ".wav", res);
		per.push(std::move(r));
	}
	out.set("characters", std::move(per));

	// Hiss artefacts (D536, user 2026-12-14: "kiss kiss hussy hssy" while a voice was on). Synthetic sounds only, inside
	// every voice's pass band: a steady hush (noise 800-2400 Hz, 10 s: an "sh", an "h", a breath), clicks (a 3 ms burst
	// of that noise every 74.6 ms: a "k" or "t") and phrases (a vowel 400 ms on, 800 ms off).
	// - pumpDb: the hush's power folded over the pitch shifter's cycle (grain / |1 - ratio|), 24 bins, loudest bin over
	//   quietest. A shifter that crosses two unrelated copies of a noise drops its power by up to 3 dB at each crossing:
	//   a "hss hss" beat. No pitch: folded over 100 ms, which shows only what is left of the noise (about 0.3 dB).
	// - clickEchoDb: per click, the loudest 1 ms frame 4-25 ms after its peak against the peak, mean over all clicks;
	//   a click heard twice shows here. The comb stage is set to 0 for this one: its 3-8 ms ring is part of the sound.
	// - gapDb: energy 50-750 ms after each phrase ends against the phrase (a squelch or any tail of noise shows here).
	{
		const int nn = (int)(10 * SR), fr = (int)(0.001 * SR), step = (int)(0.0746 * SR), len = (int)(0.003 * SR);
		std::vector<float> hush(nn), clicks(nn, 0.f), phr((int)(7.2 * SR), 0.f);
		Biquad h1, h2, l1, l2;
		h1.set(SR, 1, 800, 0.707), h2.set(SR, 1, 800, 0.707), l1.set(SR, 0, 2400, 0.707), l2.set(SR, 0, 2400, 0.707);
		Noise nz;
		nz.s = 777;
		for (int i = 0; i < nn; i++)
			hush[i] = 0.1f * l2.run(l1.run(h2.run(h1.run(nz.next()))));
		for (int st = (int)(0.05 * SR); st + len < nn; st += step)
			for (int k = 0; k < len; k++)
				clicks[st + k] = 5.0f * (float)std::sin(kPi * k / len) * hush[st + k];
		for (size_t i = 0; i < phr.size(); i++) {
			const double t = std::fmod(i / SR, 1.2);
			phr[i] = t < 0.4 ? 0.25f * (float)std::sin(2 * kPi * 150 * i / SR) * (float)(0.6 + 0.4 * std::sin(2 * kPi * 900 * i / SR)) : 0.f;
		}
		json::Value art = json::Value::array();
		for (auto &[id, p] : chars) {
			const double r = std::pow(2.0, p.pitch_semitones / 12.0);
			const double cyc = std::fabs(1 - r) > 1e-6 ? p.grain_ms / 1000 * SR / std::fabs(1 - r) : 0.1 * SR;
			Chain a(p, SR);
			double bin[24] = {0};
			int cnt[24] = {0};
			for (int i = 0; i < nn; i++) {
				const float v = a.run(hush[i]);
				if (i < (int)SR)
					continue;
				const int b = (int)(std::fmod(i, cyc) / cyc * 24) % 24;
				bin[b] += v * v, cnt[b]++;
			}
			double lo = 1e30, hi = 0;
			for (int b = 0; b < 24; b++)
				lo = std::min(lo, bin[b] / std::max(1, cnt[b])), hi = std::max(hi, bin[b] / std::max(1, cnt[b]));
			Params q = p;
			q.comb_mix = 0;
			Chain c(q, SR);
			std::vector<float> y(nn);
			for (int i = 0; i < nn; i++)
				y[i] = c.run(clicks[i]);
			double sum = 0;
			int nc = 0;
			for (int st = (int)(0.05 * SR); st + 60 * fr < nn; st += step) {
				if (st < (int)SR)
					continue; // the first second settles the chain
				double E[60];
				for (int f = 0; f < 60; f++) {
					E[f] = 1e-30;
					for (int i = 0; i < fr; i++)
						E[f] += y[st + f * fr + i] * y[st + f * fr + i];
				}
				const int pk = (int)(std::max_element(E, E + 26) - E); // the shifter delays by up to one grain
				double after = 1e-30;
				for (int f = pk + 4; f < std::min(60, pk + 26); f++)
					after = std::max(after, E[f]);
				sum += 10 * std::log10(after / E[pk]), nc++;
			}
			Chain g(p, SR);
			double on = 0, off = 0;
			int non = 0, noff = 0;
			for (size_t i = 0; i < phr.size(); i++) {
				const float v = g.run(phr[i]);
				const double t = std::fmod(i / SR, 1.2);
				if (i < (size_t)(1.2 * SR))
					continue;
				if (t > 0.1 && t < 0.35)
					on += v * v, non++;
				if (t > 0.45 && t < 1.15)
					off += v * v, noff++;
			}
			json::Value r2 = json::Value::object();
			r2.set("id", id);
			r2.set("pumpDb", std::round(100 * 10 * std::log10(hi / lo)) / 100);
			r2.set("clickEchoDb", std::round(10 * sum / nc) / 10);
			r2.set("gapDb", std::round(10 * (10 * std::log10(off / noff + 1e-30) - 10 * std::log10(on / non))) / 10);
			art.push(std::move(r2));
		}
		out.set("artefacts", std::move(art));
	}

	// Pitch accuracy: harmonic 150 Hz tone (5 harmonics), shift by -12..+12, f0 of the output vs expected.
	json::Value pitch = json::Value::array();
	for (double st : {-7.0, -4.0, -1.0, 3.0, 5.0}) {
		Params q;
		q.pitch_semitones = st;
		Chain c(q, SR);
		int n = (int)(1.0 * SR);
		std::vector<float> y(n);
		for (int i = 0; i < n; i++) {
			double x = 0;
			for (int h = 1; h <= 5; h++)
				x += std::sin(2 * kPi * 150 * h * i / SR) / h;
			y[i] = c.run((float)(0.3 * x));
		}
		double want = 150 * std::pow(2.0, st / 12);
		double got = f0_autocorr(y, (int)(0.3 * SR), (int)(0.4 * SR));
		json::Value r = json::Value::object();
		r.set("semitones", st);
		r.set("wantHz", want);
		r.set("gotHz", got);
		r.set("errorCents", 1200 * std::log2(got / want));
		pitch.push(std::move(r));
	}
	out.set("pitch", std::move(pitch));

	// Switch clicks: a steady 220 Hz tone; the engine switches Off -> each character -> Off every 250 ms. The largest
	// sample step around each switch is compared with the largest step of the same chain running steady.
	{
		int n = (int)(2.0 * SR);
		auto tone = [&](int i) { return 0.3f * (float)std::sin(2 * kPi * 220 * i / SR); };
		double steady = 0;
		for (auto &[id, p] : chars) {
			Chain c(p, SR);
			float prev = 0;
			for (int i = 0; i < n / 2; i++) {
				float y = c.run(tone(i));
				if (i > SR * 0.1)
					steady = std::max(steady, (double)std::fabs(y - prev));
				prev = y;
			}
		}
		steady = std::max(steady, 2 * kPi * 220 / SR * 0.3); // the dry tone's own step
		Engine e(SR, 1);
		std::vector<float> y(n);
		for (int i = 0; i < n; i++)
			y[i] = tone(i);
		double worst = 0;
		int switches = 0;
		float prev = 0;
		size_t which = 0;
		for (int i = 0; i < n; i += B) {
			if (i > 0 && i % (int)(0.25 * SR) < B) {
				which++;
				size_t k = which % (chars.size() + 1);
				e.set(k == 0 ? nullptr : &chars[k - 1].second);
				switches++;
			}
			int m = std::min(B, n - i);
			float *pl[1] = {&y[i]};
			e.process(pl, 1, m);
			for (int k = 0; k < m; k++) {
				worst = std::max(worst, (double)std::fabs(y[i + k] - prev));
				prev = y[i + k];
			}
		}
		json::Value r = json::Value::object();
		r.set("switches", switches);
		r.set("worstStep", worst);
		r.set("steadyStep", steady);
		r.set("ratio", worst / steady);
		out.set("switch", std::move(r));
	}
	// Stereo: different L and R; Templar on, then Off. After the fade-out the engine is idle (the filter then leaves
	// the audio untouched) and, while it ran, L and R kept their own chains (L != R in the output).
	{
		Engine e(SR, 2);
		int n = (int)(1.0 * SR);
		std::vector<float> L(n), R(n);
		for (int i = 0; i < n; i++)
			L[i] = 0.3f * (float)std::sin(2 * kPi * 200 * i / SR), R[i] = 0.2f * (float)std::sin(2 * kPi * 310 * i / SR);
		std::vector<float> L0 = L, R0 = R;
		e.set(&chars[0].second);
		double lr_diff = 0, untouched_err = 0;
		bool idle_after = false;
		for (int i = 0; i < n; i += B) {
			if (i == (int)(0.5 * SR) / B * B)
				e.set(nullptr);
			int m = std::min(B, n - i);
			if (e.idle()) { // what the filter does when idle: nothing
				idle_after = true;
				continue;
			}
			float *pl[2] = {&L[i], &R[i]};
			e.process(pl, 2, m);
			for (int k = 0; k < m; k++)
				lr_diff = std::max(lr_diff, (double)std::fabs(L[i + k] - R[i + k]));
		}
		for (int i = (int)(0.6 * SR); i < n; i++)
			untouched_err = std::max(untouched_err, (double)std::max(std::fabs(L[i] - L0[i]), std::fabs(R[i] - R0[i])));
		json::Value r = json::Value::object();
		r.set("idleAfterOff", idle_after);
		r.set("untouchedErr", untouched_err);
		r.set("lrDiffWhileOn", lr_diff);
		out.set("stereo", std::move(r));
	}
	// NaN / infinity in: the chain gives 0 for that sample, clears its state and goes on finite.
	{
		int bad_out = 0, after_ok = 0;
		for (auto &[id, p] : chars) {
			Chain c(p, SR);
			for (int i = 0; i < 4800; i++) {
				float x = 0.3f * (float)std::sin(2 * kPi * 200 * i / SR);
				if (i == 1000)
					x = std::numeric_limits<float>::quiet_NaN();
				if (i == 2000)
					x = std::numeric_limits<float>::infinity();
				if (i == 3000)
					x = 1e30f;
				float y = c.run(x);
				if (!std::isfinite(y) || std::fabs(y) > 1)
					bad_out++;
			}
			float y = c.run(0.1f);
			after_ok += std::isfinite(y);
		}
		json::Value r = json::Value::object();
		r.set("badOut", bad_out);
		r.set("finiteAfter", after_ok);
		r.set("characters", (int)chars.size());
		out.set("nonFinite", std::move(r));
	}
	// Silence after speech (denormal check): per-block time over 5 s of silence vs over speech, through the engine.
	{
		Engine e(SR, 1);
		e.set(&chars[0].second);
		auto v = synth_voice(1.0);
		std::vector<float> sil((size_t)(5 * SR), 0.f);
		auto time_blocks = [&](std::vector<float> &buf, double &avg, double &mx) {
			double tot = 0;
			int cnt = 0;
			mx = 0;
			for (size_t i = 0; i + B <= buf.size(); i += B) {
				float *pl[1] = {&buf[i]};
				auto t0 = std::chrono::steady_clock::now();
				e.process(pl, 1, B);
				double us = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count();
				tot += us, cnt++, mx = std::max(mx, us);
			}
			avg = tot / cnt;
		};
		double va, vm, sa, sm;
		time_blocks(v, va, vm);
		time_blocks(sil, sa, sm);
		json::Value r = json::Value::object();
		r.set("speechUsAvg", va);
		r.set("silenceUsAvg", sa);
		r.set("silenceUsMax", sm);
		out.set("silence", std::move(r));
	}
	// Filter order: run-order lists in, run-order lists expected (libobs array = run order reversed; a move removes the
	// entry then inserts it at the index). Only "voice" may move.
	{
		using L = std::vector<std::string>;
		struct Case { L in, want; };
		std::vector<Case> cases = {
			{{"suppress", "gate", "compressor", "limiter", "voice"}, {"suppress", "gate", "voice", "compressor", "limiter"}},
			{{"voice", "suppress", "gate", "compressor"}, {"suppress", "gate", "voice", "compressor"}},
			{{"suppress", "gate", "user-vst", "eq", "compressor", "duck", "limiter", "voice"}, {"suppress", "gate", "user-vst", "eq", "voice", "compressor", "duck", "limiter"}},
			{{"suppress", "voice", "limiter"}, {"suppress", "voice", "limiter"}},
			{{"suppress", "gate", "voice"}, {"suppress", "gate", "voice"}},
			{{"limiter", "suppress", "voice"}, {"voice", "limiter", "suppress"}}, // user put the limiter first: only voice moves
		};
		int ok = 0;
		for (auto &c : cases) {
			L arr(c.in.rbegin(), c.in.rend());
			int vi = -1, late = -1;
			for (int i = 0; i < (int)arr.size(); i++) {
				if (arr[i] == "voice")
					vi = i;
				if (arr[i] == "compressor" || arr[i] == "duck" || arr[i] == "limiter")
					late = std::max(late, i);
			}
			if (int to = place_target(vi, late); to >= 0) {
				std::string v = arr[vi];
				arr.erase(arr.begin() + vi);
				arr.insert(arr.begin() + to, v);
			}
			L run(arr.rbegin(), arr.rend());
			ok += run == c.want;
		}
		json::Value r = json::Value::object();
		r.set("cases", (int)cases.size());
		r.set("ok", ok);
		out.set("order", std::move(r));
	}
	std::printf("%s\n", out.dump().c_str());
	return 0;
}
