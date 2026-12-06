# SPDX-License-Identifier: GPL-3.0-or-later
# D492 style C: streamer reaction cut. Gameplay with a small floating face cut-in; on the kill the game freezes
# (desaturated, darker, pushed in) and the face cut-in hard-zooms to near full width, then a second meme zoom on the
# face; word-by-word captions; impact sounds made from the clip's own audio (snap3d.mjs). The face plays in real time
# through the freeze, so the reaction is live. Then the face whips back to its corner and play resumes.
import bpy, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snaplib as L
from mathutils import Vector

job = L.load_job()
sc, comp = L.setup(job, bloom=True)
F = list(L.all_frames(job))
gw, gh = job['game']['size']; ga = gw / gh
cw, ch = job['cam']['size']; ca = cw / ch
kill = job['killAt']
fz0, fz1 = job['freeze'] or (kill + 0.2, kill + 1.7)
punches = job.get('punches') or [fz0]
hits = job['hits'] or [kill]
seed = job['seed']
K = L.calm_k(job)
YEL = (1.0, 0.86, 0.0)
frozen = lambda t: L.smooth(fz0 - 0.01, fz0 + 0.04, t) * (1 - L.smooth(fz1 - 0.04, fz1 + 0.02, t))

# ---------------------------------------------------------------- gameplay
vm, vc = L.video_mat('Game', job['game']['first'], job['frames'])
game = L.plane('Game', ga, 1.0, vm)
vc['contrast'].default_value = 0.12
L.key_series(vc['saturation'], 'default_value', lambda f: 1.15 - 0.85 * frozen(L.t_of(job, f)), F)
L.key_series(vc['exposure'], 'default_value', lambda f: 1.0 - 0.5 * frozen(L.t_of(job, f)) + 0.3 * K * L.decay_pulse(L.t_of(job, f), kill, fall=0.1), F)
L.key_series(vc['split'], 'default_value', lambda f: 0.006 * K * max([L.decay_pulse(L.t_of(job, f), p, fall=0.14) for p in punches + hits]), F)

cam = L.add_camera()
def cam_pose(t):
    h = 0.86 - 0.05 * L.smooth(0.0, kill, t)
    h /= 1 + 0.2 * L.ease_out_expo((t - fz0) / 0.08) * (1 - L.smooth(fz1, fz1 + 0.2, t))
    h /= 1 + 0.12 * L.ease_out_expo((t - kill) / 0.06) * (1 - L.smooth(kill + 0.15, fz0, t))
    amp = 0.022 * sum(L.decay_pulse(t, p, fall=0.2) for p in punches + hits)
    dx, dy, dr = L.shake(t, seed, amp)
    mx, my = ga / 2 - h * L.ASPECT / 2 - 0.01, 0.5 - h / 2 - 0.01
    return Vector((max(-mx, min(mx, dx * h)), max(-my, min(my, dy * h)), L.dist_for_height(h))), dr * 0.6
for f in F:
    p, r = cam_pose(L.t_of(job, f))
    cam.location = p; cam.rotation_euler = (0, 0, r)
    cam.keyframe_insert('location', frame=f); cam.keyframe_insert('rotation_euler', frame=f)

L.vignette(cam, 0.5)
dark_m, dark_c = L.radial_mat('FreezeDark', (0, 0, 0), (0, 0, 0), 0.25, 0.85, power=1.4)
W0, H0 = L.overlay_hw(0.44)
dark = L.plane('FreezeDark', W0 * 1.05, H0 * 1.05, dark_m); L.parent_to(dark, cam); dark.location = (0, 0, -0.44)
L.key_series(dark_c['gain'], 'default_value', lambda f: frozen(L.t_of(job, f)), F)
L.flash_overlay(cam, job, sorted(set([kill] + [p for p in punches if abs(p - kill) >= 0.34])), peak=0.42)

# ---------------------------------------------------------------- face cut-in: corner -> hard zoom to centre -> meme zoom -> back
FD = 0.36
FW, FH = L.overlay_hw(FD)
small_w, big_w = FW * 0.30, FW * 0.94
fm, fc = L.video_mat('Face', job['cam']['first'], job['frames'], rgb_split=False, rounded=(ca, 0.1), border=(0.022, (1, 1, 1)), zoomable=True, centre=(0.5, 0.56))
fc['saturation'].default_value = 1.1
fc['contrast'].default_value = 0.08
face = L.plane('Face', 1.0, 1.0 / ca, fm); L.parent_to(face, cam)
p_small, p_big = L.overlay_pos(0.285, -0.035, FD), L.overlay_pos(0.0, 0.07, FD)
def zoom_amt(t):
    return L.ease_out_expo((t - fz0) / 0.09) * (1 - L.ease_in_cubic((t - (fz1 - 0.02)) / 0.16))
def f_state(t):
    pop_in = L.ease_out_back((t - 0.3) / 0.35, 2.0) if t > 0.3 else 0.0
    z = zoom_amt(t) if t > fz0 else 0.0
    wdt = small_w + (big_w - small_w) * z
    punch = 1 + 0.07 * max([L.decay_pulse(t, p, fall=0.16) for p in punches])
    s = max(0.0001, wdt * (pop_in if t < fz0 else 1.0) * punch)
    pos = p_small.lerp(p_big, z)
    amp = 0.004 * sum(L.decay_pulse(t, p, fall=0.18) for p in punches)
    dx, dy, dr = L.shake(t, seed + 5, amp)
    pos = pos + Vector((dx, dy, 0))
    tilt = (math.radians(6) * math.sin(t * 1.6) * (1 - z), math.radians(-10) * (1 - z), math.radians(-3) * (1 - z) + dr * 2)
    return s, pos, tilt
for f in F:
    s, pos, tilt = f_state(L.t_of(job, f))
    face.scale = (s, s, s); face.location = pos; face.rotation_euler = tilt
    face.keyframe_insert('scale', frame=f); face.keyframe_insert('location', frame=f); face.keyframe_insert('rotation_euler', frame=f)
# meme zoom inside the face: 1.0 -> 1.28 on the second punch, held, back on release
mz = punches[1] if len(punches) > 1 else fz0 + 0.6
L.key_series(fc['zoom'], 'default_value', lambda f: 1.0 + 0.28 * L.ease_out_expo((L.t_of(job, f) - mz) / 0.07) * (1 - L.smooth(fz1 - 0.05, fz1 + 0.1, L.t_of(job, f))), F)
L.key_series(fc['exposure'], 'default_value', lambda f: 1.0 + 0.25 * K * max([L.decay_pulse(L.t_of(job, f), p, fall=0.12) for p in punches]), F)

# ---------------------------------------------------------------- captions
opener = job.get('label2')
if opener:
    L.captions(job, cam, opener, t0=0.12, t_out=kill - 0.12, sy=-0.13, gap=0.2, hi=YEL, seed=seed, name='Open')
L.captions(job, cam, job['label'], t0=fz0 + 0.1, t_out=fz1 - 0.08, sy=-0.255, gap=0.34, hi=(0.35, 1.0, 0.45), seed=seed + 1, name='React', max_h=0.07)

L.cta_sticker(job, cam, t_in=4.85)
L.render(job)
