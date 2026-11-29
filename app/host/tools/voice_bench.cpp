// SPDX-License-Identifier: GPL-3.0-or-later
// Offline bench for the character voice DSP (R1 phase 6c, D458). Runs app/host/src/voice_dsp.h on a synthetic
// voice-like signal (no recordings): a 140 Hz glottal pulse train with vibrato through three formant bands, in
// syllables. Prints one JSON object with latency, CPU per 10 ms block, peaks, pitch accuracy and switch clicks.
//   voice_bench <voices.json> [wav-out-dir]
// Built and run by tests/voice-dsp.test.mjs (cl from VS Build Tools); never part of the host.
#include "../src/voice_dsp.h"

#include <chrono>
#include <cstdio>
#include <fstream>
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
		Engine e(SR);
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
				e.set(k == 0 ? nullptr : new Chain(chars[k - 1].second, SR));
				switches++;
			}
			int m = std::min(B, n - i);
			e.process(&y[i], m);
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
