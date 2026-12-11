# SPDX-License-Identifier: GPL-3.0-or-later
"""Looks L5 (D517): a short preview loop of a reel look, drawn by the reel's own code on test cards (no game footage,
no names: the name text is the placeholder PLAYER). Started by the L0 preview queue (services/looks/previews.mjs kind
"clip") only on a card click and never on air. Writes frame-01.png ... into --out.

  --kind transitions --id <set>      the set's first joins between two test cards (reel_transition.plan_set)
  --kind name        --id <style>    the 2D name style (reel_title plan + ASS)
  --kind captions    --id <preset>   a caption line in the caption look with the user's values (reel_captions.to_ass)
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # run with -I: the clip modules sit beside this file

# every ffmpeg child: no console window, below-normal priority (AGENTS.md, D191)
CHILD_FLAGS = (subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS) if os.name == "nt" else 0
FRAME = {"width": 540, "height": 960}
SAFE = {"left": 40, "right": 40, "top": 80, "bottom": 160}
BG_A, BG_B = "0x1b2433", "0x3a2a4a"


def run(argv, cwd=None):
    r = subprocess.run(argv, cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60, creationflags=CHILD_FLAGS, check=False)
    if r.returncode != 0:
        raise RuntimeError((r.stderr or b"").decode("utf-8", "replace")[-300:])


def card(colour, sec):
    return ["-f", "lavfi", "-i", f"color=c={colour}:s={FRAME['width']}x{FRAME['height']}:d={sec}:r=30"]


def transitions(a):
    import reel_transition as rt  # noqa: PLC0415
    pieces = [{"start": 0.0, "end": 1.6}, {"start": 0.0, "end": 1.6}, {"start": 0.0, "end": 1.6}]
    tr = rt.plan_set(pieces, a.id, "preview")
    if not tr:
        raise RuntimeError("unknown transition set")
    sec = max(0.1, float(tr["ms"]) / 1000.0)
    x1, x2 = tr["joins"][0], tr["joins"][1] if len(tr["joins"]) > 1 else tr["joins"][0]
    fc = (f"[0:v][1:v]xfade=transition={x1}:duration={sec:.3f}:offset={1.6 - sec:.3f}[ab];"
          f"[ab][2:v]xfade=transition={x2}:duration={sec:.3f}:offset={3.2 - 2 * sec:.3f},"
          f"trim=start={max(0.0, 1.6 - sec - 0.2):.3f},setpts=PTS-STARTPTS,fps={a.fps},scale={a.width}:-2:flags=bicubic[v]")
    run([a.ffmpeg, "-v", "error", "-nostdin", "-y", *card(BG_A, 1.6), "-f", "lavfi", "-i",
         f"testsrc2=s={FRAME['width']}x{FRAME['height']}:d=1.6:r=30", *card(BG_B, 1.6),
         "-filter_complex", fc, "-map", "[v]", "-frames:v", str(a.frames), "-an",
         os.path.join(a.out, "frame-%02d.png")])


def name(a, wd):
    import reel_title as ttl  # noqa: PLC0415
    cfg = ttl.load_config()
    if a.id not in ttl.STYLES:
        raise RuntimeError("unknown name style")
    total = max(4.0, float(cfg["minReelSec"]) + 1.0)
    rec = ttl.plan([{"start": 0.0, "end": total}], 0.0, cfg, "PLAYER", FRAME, SAFE, name={"style": a.id, "durationSec": 2.0})
    if not rec:
        raise RuntimeError("the name could not be placed")
    t = ttl.prepare(wd, rec, cfg)
    run([a.ffmpeg, "-v", "error", "-nostdin", "-y", *card(BG_A, total), "-vf",
         f"ass={t['ass']}:fontsdir={t['fontsdir']},fps={a.fps},scale={a.width}:-2:flags=bicubic", "-frames:v", str(a.frames),
         "-an", os.path.join(a.out, "frame-%02d.png")], cwd=wd)


def captions(a, wd):
    import beatdrop_fx as bfx  # noqa: PLC0415
    import looks as lk  # noqa: PLC0415
    import reel_captions as rc  # noqa: PLC0415
    import reel_looks as rl  # noqa: PLC0415
    if a.id not in rl.preset_ids("captions"):
        raise RuntimeError("unknown caption look")
    fn = bfx.manifest("reel-captions")
    st, _ = rl.resolve(fn, bfx.params_for("reel-captions", preset_id=a.id), a.params, lk.load_guards())
    fonts = os.path.join(wd, "fonts")
    os.makedirs(fonts, exist_ok=True)
    shutil.copyfile(os.path.join(rc.FONTS_DIR, st["fontFile"]), os.path.join(fonts, st["fontFile"]))
    doc = {"segments": [{"start": 0.1, "end": 2.9, "text": "That was a clean shot", "show": True}]}
    text, _ = rc.to_ass(doc, FRAME, SAFE, st, duration=3.0)
    with open(os.path.join(wd, "captions.ass"), "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    run([a.ffmpeg, "-v", "error", "-nostdin", "-y", *card(BG_A, 3.0), "-vf",
         f"ass=captions.ass:fontsdir=fonts,fps={a.fps},scale={a.width}:-2:flags=bicubic", "-frames:v", str(a.frames),
         "-an", os.path.join(a.out, "frame-%02d.png")], cwd=wd)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--kind", required=True, choices=["transitions", "name", "captions"])
    ap.add_argument("--id", required=True)
    ap.add_argument("--params", default="{}")
    ap.add_argument("--out", required=True)
    ap.add_argument("--ffmpeg", default=os.environ.get("FFMPEG") or "ffmpeg")
    ap.add_argument("--fps", type=int, default=10)
    ap.add_argument("--frames", type=int, default=15)
    ap.add_argument("--width", type=int, default=240)
    a = ap.parse_args(argv)
    try:
        a.params = json.loads(a.params) if a.params else {}
    except ValueError:
        a.params = None
    if not isinstance(a.params, dict) or not os.path.isdir(a.out):
        print("bad arguments", file=sys.stderr)
        return 2
    try:
        if a.kind == "transitions":
            transitions(a)
        else:
            wd = tempfile.mkdtemp(prefix="look-", dir=a.out)
            try:
                (name if a.kind == "name" else captions)(a, wd)
            finally:
                shutil.rmtree(wd, ignore_errors=True)
    except Exception as e:  # noqa: BLE001 - the card says the preview could not be made
        print(f"preview: {type(e).__name__}: {str(e)[-200:]}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
