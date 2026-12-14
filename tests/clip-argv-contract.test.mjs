// SPDX-License-Identifier: GPL-3.0-or-later
// Studio -> Python argv contract (2026-12-06, D502 safety measures). The studio builds each clip job's command line
// (record-clips.mjs clipRunSpec); the Python side parses it (clipper.build_parser, pack_tune.build_parser,
// moments.build_parser). 2026-12-06: the speed stages Fast, Very fast and Full passed `--threads 6/8` while the clipper
// accepted 1-4, so every job at those speeds stopped at once; the tests only ever pinned the default 4. Here every job
// type the studio makes x every speed stage x every video quality x the optional files present or not is built and
// parsed (parse only, nothing runs) by one Python child. A failure names the job type and the setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clipRunSpec } from '../services/studio-ui/record-clips.mjs';
import { RETAKE_OPS } from '../services/studio-ui/beatdrop-review.mjs';
import { loadStages } from '../services/studio-ui/speed-stages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The Python side's checkout (default this one). Another one only for the red-then-green proof against an older clipper.
const PY_ROOT = process.env.UJWALAM_ARGV_CONTRACT_PY_ROOT || ROOT;
const PY = process.env.UJWALAM_TEST_PYTHON || 'python';
const CLIP_ROOT = path.join(os.tmpdir(), 'ujwalam-clip-root'); // never read: exists() below answers for it
const REC = path.join(os.tmpdir(), 'rec', '2026-12-06 20-00-00-h.mp4');
const REC_V = path.join(os.tmpdir(), 'rec', '2026-12-06 20-00-00-v.mp4');
const PROJECT = path.join(os.tmpdir(), 'project.json');
const QUALITIES = ['standard', 'high', 'best', 'fast', 'balanced']; // today's ids and the older ones a saved file may hold

// The Python side: each case's argv after `-I <script>` goes to that script's own parser.
const PARSE = String.raw`
import contextlib, io, json, os, sys
sys.path.insert(0, os.path.join(sys.argv[1], "services", "clip"))
import clipper, moments, pack_tune
parsers = {"clipper.py": clipper.build_parser, "moments.py": moments.build_parser, "pack_tune.py": pack_tune.build_parser}
out = []
for c in json.loads(sys.stdin.read()):
    argv = c["argv"]
    script = os.path.basename(argv[1]) if len(argv) > 1 and argv[0] == "-I" else None
    if script not in parsers:
        out.append({"label": c["label"], "ok": False, "error": "unknown script " + str(script)})
        continue
    err = io.StringIO()
    try:
        with contextlib.redirect_stderr(err):
            parsers[script]().parse_args(argv[2:])
        out.append({"label": c["label"], "ok": True})
    except SystemExit:
        out.append({"label": c["label"], "ok": False, "error": err.getvalue().strip().splitlines()[-1:] })
sys.stdout.write(json.dumps(out))
`;

function parseAll(cases) {
  const r = spawnSync(PY, ['-I', '-c', PARSE, PY_ROOT], { input: JSON.stringify(cases), encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, `the Python parse child failed: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Every job the studio queues (record-clips.mjs add/clipRunSpec callers), with and without its optional files. */
function jobs() {
  const out = [];
  for (const v of [null, REC_V]) {
    out.push([`full${v ? ' with V' : ''}`, { type: 'full', kind: 'recording', h: REC, ...(v ? { v } : {}), name: 'n' }]);
    out.push([`review with H${v ? ' and V' : ''}`, { type: 'review', kind: 'live', h: REC, ...(v ? { v } : {}), since: '2026-12-06T20:00:00.000Z', until: '2026-12-06T21:00:00.000Z', name: 'n' }]);
    out.push([`long${v ? ' with V' : ''}`, { type: 'long', kind: 'live', h: REC, ...(v ? { v } : {}), name: 'n' }]);
    out.push([`beatdrop moments${v ? ' with V' : ''}`, { type: 'beatdrop', kind: 'live', h: REC, ...(v ? { v } : {}), name: 'n' }]);
    out.push([`beatdrop render${v ? ' with V' : ''}`, { type: 'beatdrop', step: 'render', kind: 'live', h: REC, ...(v ? { v } : {}), name: 'n' }]);
    for (const op of RETAKE_OPS) out.push([`beatdrop retake ${op}${v ? ' with V' : ''}`, { type: 'beatdrop', step: 'retake', retake: op, ...(op === 'swap' ? { piece: 2 } : {}), kind: 'recording', h: REC, ...(v ? { v } : {}), name: 'n' }]);
  }
  out.push(['review without a recording', { type: 'review', kind: 'live', since: '2026-12-06T20:00:00.000Z', until: '2026-12-06T21:00:00.000Z', name: 'n' }]);
  out.push(['game pack check', { type: 'train', kind: 'train', name: 'pack-check' }]);
  return out;
}

test('every studio argv parses with the Python side, for every job type, speed stage, quality and optional file', () => {
  const cfg = loadStages();
  assert.ok(cfg, 'data/clip/speed-stages.json loads');
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'argv-contract-'));
  try {
    const cases = []; const built = new Set();
    for (const stage of cfg.stages) {
      for (const quality of QUALITIES) {
        writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ clips: { speed: stage.id, videoQuality: quality, taskQuality: quality } }));
        for (const [files, exists] of [['all optional files present', () => true], ['no optional files', (p) => !/detector-hits|event-core\.db|project\.json/.test(p)]]) {
          for (const [what, job] of jobs()) {
            const { spec, reason } = clipRunSpec({ clipRoot: CLIP_ROOT, dataDir, job, exists, saves: path.join(os.tmpdir(), 'saves'), project: PROJECT });
            const label = `${what} | speed ${stage.id} | quality ${quality} | ${files}`;
            assert.ok(spec, `${label}: no command was built (${reason})`);
            const key = JSON.stringify(spec.argv);
            if (built.has(key)) continue; // the same argv is parsed once
            built.add(key);
            cases.push({ label, argv: spec.argv });
          }
        }
      }
    }
    // Each stage's threads value itself, also for stages the studio never passes today (Full is away-only): a stage
    // added to the data file must fit the parser too.
    for (const s of cfg.stages) cases.push({ label: `threads of stage ${s.id} (${s.threads})`, argv: ['-I', 'clipper.py', '--data-dir', dataDir, 'run', '--detect', '--threads', String(s.threads), '--recording', REC, '--out', dataDir] });
    const res = parseAll(cases);
    const bad = res.filter((r) => !r.ok).map((r) => `${r.label}: ${r.error}`);
    assert.deepEqual(bad, [], `the clipper cannot read these job settings:\n${bad.join('\n')}`);
    assert.ok(res.length >= 20, `only ${res.length} distinct command lines were checked`);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('the contract check fails on a command line the clipper cannot read (it is not vacuous)', () => {
  const res = parseAll([
    // D531: a thread count above the limit is clamped (the job is still made); one that is not a number is refused
    { label: 'threads not a whole number', argv: ['-I', 'clipper.py', 'run', '--threads', 'many', '--recording', REC, '--out', '.'] },
    { label: 'unknown option', argv: ['-I', 'clipper.py', 'long', '--speed', 'fast', '--recording', REC, '--out', '.'] },
    { label: 'moments without a recording', argv: ['-I', 'moments.py', '--out', 'x.json'] },
  ]);
  assert.deepEqual(res.map((r) => r.ok), [false, false, false]);
  assert.match(String(res[0].error), /threads/);
});

test('D502 review 12: the safe-path retry builds the same argv as the normal run, for every job type (the resume keys name the requested encoder)', () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'argv-contract-'));
  try {
    for (const [what, job] of jobs()) {
      const a = clipRunSpec({ clipRoot: CLIP_ROOT, dataDir, job, exists: () => true, saves: path.join(os.tmpdir(), 'saves'), project: PROJECT });
      const b = clipRunSpec({ clipRoot: CLIP_ROOT, dataDir, job: { ...job, safePath: true, recovered: 'x' }, exists: () => true, saves: path.join(os.tmpdir(), 'saves'), project: PROJECT });
      assert.deepEqual(b.spec.argv, a.spec.argv, `${what}: the safe path changes only the environment (UJWALAM_SAFE_PATH)`);
    }
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
