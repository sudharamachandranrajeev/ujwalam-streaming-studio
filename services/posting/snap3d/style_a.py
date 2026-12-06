# SPDX-License-Identifier: GPL-3.0-or-later
# D492 style A: velocity / speed-ramp edit. The time remap (fast - 0.22x - fast) is done in snap3d.mjs; this script adds the
# camera work (whip-in, push, zoom punch per hit, shake, roll drift), a one-frame flash per hit, colour split,
# slammed kinetic hook text, a floating face cut-in and the end sticker.
import bpy, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snaplib as L
from mathutils import Vector

job = L.load_job()
sc, comp = L.setup(job, bloom=True)
F = list(L.all_frames(job))
fps = job['fps']
gw, gh = job['game']['size']; ga = gw / gh
cw, ch = job['cam']['size']; ca = cw / ch
hits = job['hits'] or [job['killAt']]
kill = job['killAt']
seed = job['seed']
speeds = job['speeds']
K = L.calm_k(job)
YEL = (1.0, 0.83, 0.0)

# ---------------------------------------------------------------- gameplay plane + grade
vm, vc = L.video_mat('Game', job['game']['first'], job['frames'])
game = L.plane('Game', ga, 1.0, vm)
L.key_series(vc['saturation'], 'default_value', lambda f: 1.18 + 0.25 * max([L.decay_pulse(L.t_of(job, f), h, fall=0.35) for h in hits]), F)
vc['contrast'].default_value = 0.14
def split(f):
    t = L.t_of(job, f)
    sp = speeds[min(len(speeds) - 1, f - 1)]
    return 0.0011 * max(0.0, sp - 1.0) + 0.0065 * K * max([L.decay_pulse(t, h, fall=0.16) for h in hits])
L.key_series(vc['split'], 'default_value', split, F)
L.key_series(vc['exposure'], 'default_value', lambda f: 1.0 + 0.35 * K * max([L.decay_pulse(L.t_of(job, f), h, fall=0.12) for h in hits]), F)

# ---------------------------------------------------------------- camera
cam = L.add_camera()
def zoom(t):
    z = 1.0
    for i, h in enumerate(hits):
        a, hold = (0.36, 1.05) if abs(h - kill) < 0.05 else (0.2, 0.22)
        z += a * L.ease_out_expo((t - h) / 0.07) * (1 - L.smooth(h + hold, h + hold + 0.32, t))
    return z
def hv(t):
    base = 0.86 if t >= 0.36 else 0.55 + 0.31 * L.ease_out_expo(t / 0.36)
    base -= 0.07 * L.smooth(0.9, 1.95, t)
    base += 0.07 * L.smooth(3.2, 3.6, t)
    base -= 0.05 * L.smooth(4.7, 6.0, t)
    return base / zoom(t)
def cam_state(f):
    t = L.t_of(job, f)
    h = hv(t)
    sp = speeds[min(len(speeds) - 1, f - 1)]
    amp = 0.03 * sum(L.decay_pulse(t, x, fall=0.22) for x in hits) + 0.004 * max(0.0, sp - 1.1)
    dx, dy, dr = L.shake(t, seed, amp)
    roll = math.radians(-6) * (1 - L.ease_out_expo(t / 0.36)) + math.radians(2.6) * L.smooth(kill, kill + 1.1, t) * (1 - L.smooth(3.2, 3.6, t))
    # keep the view inside the gameplay plane
    mx, my = max(0.0, ga / 2 - h * L.ASPECT / 2 - 0.01), max(0.0, 0.5 - h / 2 - 0.01)
    x = max(-mx, min(mx, dx * h)); y = max(-my, min(my, 0.02 + dy * h))
    return Vector((x, y, L.dist_for_height(h))), roll + dr * 0.6
for f in F:
    loc, roll = cam_state(f)
    cam.location = loc; cam.rotation_euler = (0, 0, roll)
    cam.keyframe_insert('location', frame=f); cam.keyframe_insert('rotation_euler', frame=f)

# ---------------------------------------------------------------- overlays
L.vignette(cam, 0.62)
L.flash_overlay(cam, job, hits, peak=0.5)

# hook text: word-by-word slam, white with a black stroke, accent word turns yellow on each hit
D = 0.4
W, H = L.overlay_hw(D)
body = job['label']
size = L.fit_size(job, body, 'Anton-Regular.ttf', W * 0.86, H * 0.085)
pieces, tw, th_, y0 = L.layout_glyphs(job, body, 'Anton-Regular.ttf', size, unit='word')
root = bpy.data.objects.new('Hook', None); sc.collection.objects.link(root); L.parent_to(root, cam)
root.location = L.overlay_pos(0, 0.33, D)
m_white, c_white = L.emission_mat('HookW', (1, 1, 1), 1.0, 1.0)
m_yel, c_yel = L.emission_mat('HookY', YEL, 1.4, 1.0)
m_black, _ = L.emission_mat('HookK', (0, 0, 0), 1.0, 1.0)
m_shadow, _ = L.emission_mat('HookS', (0, 0, 0), 1.0, 0.45)
for i, (word, x) in enumerate(pieces):
    last = i == len(pieces) - 1
    g = bpy.data.objects.new('W_' + word, None); sc.collection.objects.link(g); g.parent = root
    fill = L.text_obj(job, word, 'Anton-Regular.ttf', size, extrude=size * 0.02, mat=m_yel if last else m_white)
    stroke = L.text_obj(job, word, 'Anton-Regular.ttf', size, offset=size * 0.055, mat=m_black)
    shadow = L.text_obj(job, word, 'Anton-Regular.ttf', size, offset=size * 0.055, mat=m_shadow)
    for ob in (fill, stroke, shadow):
        ob.data.shear = 0.12
        ob.parent = g
    fill.location = (0, 0, 0.003); stroke.location = (0, 0, 0.0); shadow.location = (size * 0.06, -size * 0.07, -0.002)
    # pivot at the word centre
    bx0, bx1, by0, by1 = L.bounds(fill)
    cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
    for ob in (fill, stroke, shadow):
        ob.location.x -= cx; ob.location.y -= cy
    g.location = (x + cx, -th_ / 2 - y0 + cy, 0)
    t_in = 0.12 + 0.17 * i
    home = Vector(g.location)
    def sc_fn(f, t_in=t_in):
        t = L.t_of(job, f); u = (t - t_in) / 0.2
        if u <= 0:
            return (0.0001,) * 3
        s = 1 + 1.6 * (1 - L.ease_out_expo(u))
        s *= 1 + 0.16 * max([L.decay_pulse(t, h, fall=0.2) for h in hits])
        return (s, s, s)
    L.key_series(g, 'scale', sc_fn, F)
    def loc_fn(f, home=home, i=i):
        t = L.t_of(job, f)
        amp = 0.012 * sum(L.decay_pulse(t, h, fall=0.2) for h in hits)
        dx, dy, _ = L.shake(t, seed + 11 + i, amp)
        return (home.x + dx, home.y + dy, home.z)
    L.key_series(g, 'location', loc_fn, F)
L.key_series(c_yel['strength'], 'default_value', lambda f: 1.2 + 2.4 * max([L.decay_pulse(L.t_of(job, f), h, fall=0.3) for h in hits]), F)

# ---------------------------------------------------------------- face cut-in (small, floating)
FD = 0.42
FW, FH = L.overlay_hw(FD)
fw = FW * 0.30
fm, fc = L.video_mat('Face', job['cam']['first'], job['frames'], rgb_split=False, rounded=(ca, 0.14), border=(0.035, (1, 1, 1)))
face = L.plane('Face', fw, fw / ca, fm)
fc['saturation'].default_value = 1.08
L.parent_to(face, cam)
fhome = L.overlay_pos(0.285, 0.16, FD)
sm, sh = L.new_mat('FaceShadow', blend=True)
n, l = sh.nodes, sh.links
tc = n.new('ShaderNodeTexCoord'); mk = L.rounded_mask(n, l, tc.outputs['UV'], ca, 0.2, soft=0.09)
em = n.new('ShaderNodeEmission'); em.inputs['Color'].default_value = (0, 0, 0, 1)
tr = n.new('ShaderNodeBsdfTransparent'); k = n.new('ShaderNodeMath'); k.operation = 'MULTIPLY'; l.new(mk, k.inputs[0]); k.inputs[1].default_value = 0.55
mx = n.new('ShaderNodeMixShader'); l.new(k.outputs[0], mx.inputs['Fac']); l.new(tr.outputs[0], mx.inputs[1]); l.new(em.outputs[0], mx.inputs[2])
o = n.new('ShaderNodeOutputMaterial'); l.new(mx.outputs[0], o.inputs['Surface'])
shadow = L.plane('FaceShadow', fw * 1.18, fw / ca * 1.18, sm); shadow.parent = face; shadow.location = (fw * 0.04, -fw * 0.06, -0.002)
def f_scale(f):
    t = L.t_of(job, f); u = (t - 0.45) / 0.35
    if u <= 0:
        return (0.0001,) * 3
    s = L.ease_out_back(u, 2.0) * (1 + 0.12 * max([L.decay_pulse(t, h, fall=0.25) for h in hits]))
    return (s, s, s)
L.key_series(face, 'scale', f_scale, F)
def f_loc(f):
    t = L.t_of(job, f)
    return (fhome.x + 0.002 * math.sin(t * 2.1), fhome.y + 0.003 * math.sin(t * 2.7 + 1), fhome.z)
L.key_series(face, 'location', f_loc, F)
def f_rot(f):
    t = L.t_of(job, f)
    return (math.radians(7) * math.sin(t * 1.7), math.radians(-10) + math.radians(6) * math.sin(t * 1.3 + 0.5), math.radians(-4) + math.radians(2) * math.sin(t * 2.0))
L.key_series(face, 'rotation_euler', f_rot, F)

# ---------------------------------------------------------------- end sticker
L.cta_sticker(job, cam, t_in=4.85)

L.render(job)
