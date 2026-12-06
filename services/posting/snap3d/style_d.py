# SPDX-License-Identifier: GPL-3.0-or-later
# D492 style D: glitch / HUD cyber. Block-displacement glitch cut-ins with colour split, a 3x stutter on the kill
# (time remap in snap3d.mjs), a holographic target HUD (corner brackets, rotating lock-on reticle, tick rulers,
# live numeric readouts), scan lines with a rolling bar, and a decoded hook line with colour-split ghosts.
import bpy, math, os, random, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snaplib as L
from mathutils import Vector

job = L.load_job()
sc, comp = L.setup(job, bloom=True)
if 'glare' in comp:
    L._set(comp['glare'].inputs, 'Threshold', 0.8)
    L._set(comp['glare'].inputs, 'Strength', 0.8)
F = list(L.all_frames(job))
fps = job['fps']
gw, gh = job['game']['size']; ga = gw / gh
cw, ch = job['cam']['size']; ca = cw / ch
kill = job['killAt']
hits = job['hits'] or [kill]
st = job.get('stutter') or {'at': kill, 'len': 0.14, 'reps': 3}
st_end = st['at'] + st['len'] * st['reps']
rng = random.Random(job['seed'])
CY, MG, WH = (0.1, 0.95, 1.0), (1.0, 0.16, 0.62), (0.9, 1.0, 1.0)
T_OUT = 4.72
# D492 'calm D a little' (user 2026-12-06): every glitch, split and shake is at 0.75 of the lab strength, half on the calm re-render
K = 0.75 * L.calm_k(job)

# glitch envelope: intro burst, a burst on every stutter repeat, the outro cut; stepped (held per 2 frames)
def glitch_env(t):
    e = 1 - L.smooth(0.0, 0.32, t)
    for r in range(st['reps']):
        e = max(e, L.decay_pulse(t, st['at'] + r * st['len'], rise=0.01, fall=0.06))
    e = max(e, L.smooth(T_OUT - 0.08, T_OUT, t) * (1 - L.smooth(T_OUT + 0.1, T_OUT + 0.22, t)))
    return e * K

# ---------------------------------------------------------------- gameplay with glitch + split, cyber grade
vm, vc = L.video_mat('Game', job['game']['first'], job['frames'], glitch=True)
game = L.plane('Game', ga, 1.0, vm)
vc['contrast'].default_value = 0.16
vc['saturation'].default_value = 1.05
step = max(1, round(fps / 30))
for f in F:
    t = L.t_of(job, f); ts = L.t_of(job, f - (f - 1) % step)
    g = glitch_env(ts)
    vc['glitch'].default_value = 0.16 * g
    vc['gseed'].default_value = float(rng.randint(0, 999)) if g > 0.02 else 0.0
    vc['gband'].default_value = 0.02 + 0.06 * rng.random()
    vc['split'].default_value = 0.0012 + 0.009 * g
    vc['exposure'].default_value = 0.9 - 0.12 * g
    for k in ('glitch', 'gseed', 'gband', 'split', 'exposure'):
        vc[k].keyframe_insert('default_value', frame=f)
L.set_interp(vm.node_tree, 'CONSTANT')

cam = L.add_camera()
def cam_pose(t):
    h = 0.84 - 0.06 * L.smooth(0.3, kill, t)
    h /= 1 + 0.22 * L.ease_out_expo((t - kill) / 0.05) * (1 - L.smooth(st_end + 0.4, st_end + 0.9, t))
    h *= 1 + 0.04 * L.smooth(4.6, 6.0, t)
    amp = 0.018 * glitch_env(t) + 0.012 * sum(L.decay_pulse(t, x, fall=0.2) for x in hits)
    dx, dy, dr = L.shake(t, job['seed'], amp, freq=30)
    mx, my = ga / 2 - h * L.ASPECT / 2 - 0.01, 0.5 - h / 2 - 0.01
    return Vector((max(-mx, min(mx, dx * h)), max(-my, min(my, dy * h)), L.dist_for_height(h))), dr * 0.4
for f in F:
    p, r = cam_pose(L.t_of(job, f))
    cam.location = p; cam.rotation_euler = (0, 0, r)
    cam.keyframe_insert('location', frame=f); cam.keyframe_insert('rotation_euler', frame=f)

# ---------------------------------------------------------------- overlay space helpers
D = 0.4
W, H = L.overlay_hw(D)
hud = bpy.data.objects.new('HUD', None); sc.collection.objects.link(hud); L.parent_to(hud, cam); hud.location = (0, 0, -D)
def hud_mat(name, rgb, s=2.2):
    return L.emission_mat(name, rgb, s, 1.0)
m_cy, c_cy = hud_mat('HudCy', CY)
m_mg, c_mg = hud_mat('HudMg', MG, 2.6)
m_wh, c_wh = hud_mat('HudWh', WH, 1.4)
m_dim, c_dim = L.emission_mat('HudDim', CY, 1.0, 0.35)
def bar(name, x0, y0, x1, y1, th, mat, parent=hud):
    """Line segment in screen units (sx, sy in -0.5..0.5) with thickness th (fraction of frame height)."""
    a, b = Vector((x0 * W, y0 * H, 0)), Vector((x1 * W, y1 * H, 0))
    ln = (b - a).length
    ob = L.plane(name, ln, th * H, mat)
    ob.parent = parent; ob.location = (a + b) / 2
    ob.rotation_euler = (0, 0, math.atan2(b.y - a.y, b.x - a.x))
    return ob
def htext(body, font, size_h, x, y, mat, align='LEFT', parent=hud, name=None):
    ob = L.text_obj(job, body, font, size_h * H, mat=mat, align=align, name=name)
    ob.parent = parent; ob.location = (x * W, y * H, 0.001)
    return ob

# HUD frame: corner brackets + side rulers + top/bottom data rails
frame_root = bpy.data.objects.new('Frame', None); sc.collection.objects.link(frame_root); frame_root.parent = hud
ix, iy, L_ = 0.44, 0.405, 0.09
th = 0.0028
for sx in (-1, 1):
    for sy in (-1, 1):
        bar(f'BrH{sx}{sy}', sx * ix, sy * iy, sx * (ix - L_ * 0.5625 * 1.6), sy * iy, th, m_cy, frame_root)
        bar(f'BrV{sx}{sy}', sx * ix, sy * iy, sx * ix, sy * (iy - L_), th, m_cy, frame_root)
for i in range(21):
    y = -0.2 + 0.4 * i / 20
    ln = 0.03 if i % 5 == 0 else 0.016
    bar(f'TickL{i}', -ix + 0.012, y, -ix + 0.012 + ln, y, 0.0016, m_dim, frame_root)
    bar(f'TickR{i}', ix - 0.012, y, ix - 0.012 - ln, y, 0.0016, m_dim, frame_root)
bar('RailT', -0.3, iy + 0.012, 0.3, iy + 0.012, 0.0014, m_dim, frame_root)
bar('RailB', -0.3, -iy - 0.012, 0.3, -iy - 0.012, 0.0014, m_dim, frame_root)
# frame draws on in the first 0.4 s (scale from centre), flickers with the glitch
def fr_scale(f):
    t = L.t_of(job, f)
    s = 0.0001 if t < 0.06 else L.ease_out_expo((t - 0.06) / 0.4)
    if T_OUT <= t:
        s *= 1 - L.ease_in_cubic((t - T_OUT) / 0.15)
    return (max(s, 0.0001), max(s, 0.0001), 1)
L.key_series(frame_root, 'scale', fr_scale, F)

# readouts: timecode, kill counter, coordinates (numbers only, no invented words)
font_hud = 'ChakraPetch-SemiBold.ttf'
tc_ob = htext('00:00.00', font_hud, 0.018, -ix + 0.005, iy - 0.045, m_cy, name='TC')
kc_ob = htext('00', font_hud, 0.05, ix - 0.005, iy - 0.075, m_mg, align='RIGHT', name='KC')
co_ob = htext('000.000 / 000.000', font_hud, 0.0135, -ix + 0.005, -iy + 0.02, m_dim, name='CO')
fps_ob = htext('060', font_hud, 0.0135, ix - 0.005, -iy + 0.02, m_dim, align='RIGHT', name='FPS')
for ob in (tc_ob, kc_ob, co_ob, fps_ob):
    ob.parent = frame_root
import re
KTOT = max([int(m.group(1)) for x in job.get('labels', []) for m in [re.match(r'^(\d)X MULTI-KILL$', x, re.I)] if m] + [len(hits)])
KBASE = max(0, KTOT - len(hits))
def on_frame(scene, *_):
    f = scene.frame_current
    t = L.t_of(job, f)
    tc_ob.data.body = '%02d:%05.2f' % (int(t // 60), t % 60)
    n = KBASE + sum(1 for h in hits if t >= h)
    kc_ob.data.body = '%02d' % n
    r = random.Random(f // 3)
    co_ob.data.body = '%07.3f / %07.3f' % (r.uniform(100, 999), r.uniform(100, 999))
    fps_ob.data.body = '%03d' % int(fps + r.randint(-1, 1))
bpy.app.handlers.frame_change_pre.append(on_frame)

# ---------------------------------------------------------------- lock-on reticle around the crosshair
ret = bpy.data.objects.new('Reticle', None); sc.collection.objects.link(ret); ret.parent = hud; ret.location = (0, 0.012 * H, 0.002)
R = 0.075 * W * 1.6
outer = L.ring('RetOuter', R, R * 0.035, m_cy, arc=0.8, start=0.05); outer.parent = ret
inner = L.ring('RetInner', R * 0.62, R * 0.05, m_mg, arc=0.55, start=0.6); inner.parent = ret
for i in range(4):
    a = i * math.pi / 2
    tk = L.plane(f'RetTick{i}', R * 0.3, R * 0.045, m_wh); tk.parent = ret
    tk.location = (math.cos(a) * R * 1.22, math.sin(a) * R * 1.22, 0); tk.rotation_euler = (0, 0, a)
dot = L.disc('RetDot', R * 0.045, m_mg); dot.parent = ret
t_lock0 = kill - 0.55
def ret_scale(f):
    t = L.t_of(job, f)
    if t < t_lock0:
        return (0.0001,) * 3
    s = 2.4 - 1.4 * L.ease_out_expo((t - t_lock0) / 0.5)
    s *= 1 + 0.25 * max([L.decay_pulse(t, h, fall=0.15) for h in hits])
    if t > T_OUT:
        s *= 1 - L.ease_in_cubic((t - T_OUT) / 0.15)
    return (max(s, 0.0001),) * 3
L.key_series(ret, 'scale', ret_scale, F)
L.key_series(outer, 'rotation_euler', lambda f: (0, 0, 2.2 * L.t_of(job, f) - 3.0 * L.ease_out_expo((L.t_of(job, f) - t_lock0) / 0.5)), F)
L.key_series(inner, 'rotation_euler', lambda f: (0, 0, -3.1 * L.t_of(job, f)), F)
L.key_series(c_mg['strength'], 'default_value', lambda f: 2.4 + 5 * max([L.decay_pulse(L.t_of(job, f), h, fall=0.2) for h in hits]), F)

# tag next to the reticle: the kill word (whitelisted) in a small HUD box, slides out after the lock
tag_root = bpy.data.objects.new('Tag', None); sc.collection.objects.link(tag_root); tag_root.parent = hud
tag_body = job.get('label2') or job['label']
tag = htext(tag_body, 'ChakraPetch-Bold.ttf', 0.03, 0.0, 0.0, m_wh, parent=tag_root, name='TagTxt')
x0, x1, y0, y1 = L.bounds(tag)
tag.location = (0.012 * W, -(y0 + y1) / 2, 0.002)
box_m, box_c = L.emission_mat('TagBox', (0.0, 0.05, 0.08), 1.0, 0.7)
box = L.plane('TagBox', (x1 - x0) + 0.024 * W, (y1 - y0) + 0.016 * H, box_m); box.parent = tag_root
box.location = (((x1 - x0) + 0.024 * W) / 2, 0, 0)
edge = L.plane('TagEdge', 0.004 * W, (y1 - y0) + 0.016 * H, m_mg); edge.parent = tag_root; edge.location = (0, 0, 0.001)
lead = bar('TagLead', 0.07, 0.035, 0.11, 0.075, 0.0018, m_cy)
tag_root.location = (0.11 * W, 0.075 * H, 0)
def tag_scale(f):
    t = L.t_of(job, f)
    if t < kill + 0.02:
        return (0.0001, 1, 1)
    s = L.ease_out_expo((t - kill - 0.02) / 0.2)
    if t > T_OUT:
        s *= 1 - L.ease_in_cubic((t - T_OUT) / 0.12)
    return (max(s, 0.0001), 1, 1)
L.key_series(tag_root, 'scale', tag_scale, F)
L.key_series(lead, 'scale', lambda f: (1 if kill <= L.t_of(job, f) < T_OUT else 0.0001,) * 3, F)
L.set_interp(lead, 'CONSTANT')

# ---------------------------------------------------------------- hook line: decoded letter by letter, colour-split ghosts
hook_font = 'ChakraPetch-Bold.ttf'
body = job['label']
size = L.fit_size(job, body, hook_font, W * 0.8, H * 0.07)
pieces, tw, th_, y0h = L.layout_glyphs(job, body, hook_font, size, unit='char')
hook = bpy.data.objects.new('Hook', None); sc.collection.objects.link(hook); hook.parent = hud; hook.location = (0, 0.26 * H, 0.003)
m_hook, c_hook = L.emission_mat('HookFill', WH, 1.8, 1.0)
m_gr, c_gr = L.emission_mat('HookR', MG, 2.0, 0.55)
m_gb, c_gb = L.emission_mat('HookB', CY, 2.0, 0.55)
ghosts = []
t_hook = 0.28
for i, (chh, x) in enumerate(pieces):
    t_i = t_hook + 0.045 * i
    for kind, mat, z in (('F', m_hook, 0.002), ('R', m_gr, 0.0), ('B', m_gb, 0.001)):
        ob = L.text_obj(job, chh, hook_font, size, mat=mat, name=f'H{kind}{i}')
        ob.parent = hook; ob.location = (x, -th_ / 2 - y0h, z)
        home = Vector(ob.location)
        def sc_fn(f, t_i=t_i):
            t = L.t_of(job, f)
            if t < t_i:
                return (0.0001,) * 3
            s = 1.0
            if t > T_OUT:
                s = max(0.0001, 1 - L.ease_in_cubic((t - T_OUT) / 0.1))
            return (s, s, s)
        L.key_series(ob, 'scale', sc_fn, F)
        if kind != 'F':
            ghosts.append((ob, home, 1 if kind == 'R' else -1, i))
for ob, home, sgn, i in ghosts:
    def gl(f, home=home, sgn=sgn, i=i):
        t = L.t_of(job, f)
        g = glitch_env(t) + 0.6 * max([L.decay_pulse(t, h, fall=0.15) for h in hits])
        jit = (random.Random(f * 31 + i).random() - 0.5) * 0.004 * W * g
        return (home.x + sgn * (0.0016 * W + 0.01 * W * g) + jit, home.y + jit * 0.5, home.z)
    L.key_series(ob, 'location', gl, F)
# cursor block that runs ahead of the decode
cur_m, _ = L.emission_mat('Cursor', CY, 2.5, 0.9)
cur = L.plane('Cursor', size * 0.42, th_ * 1.1, cur_m); cur.parent = hook
xs = [x for _, x in pieces] + [pieces[-1][1] + size * 0.5]
def cur_loc(f):
    t = L.t_of(job, f)
    k = int(max(0, min(len(xs) - 1, (t - t_hook) / 0.045)))
    return (xs[k] + size * 0.2, 0, 0.0025)
L.key_series(cur, 'location', cur_loc, F)
L.key_series(cur, 'scale', lambda f: (1,) * 3 if (L.t_of(job, f) < t_hook + 0.045 * len(pieces) + 0.5 and int(L.t_of(job, f) * 6) % 2 == 0 and L.t_of(job, f) > t_hook - 0.15) else (0.0001,) * 3, F)
L.set_interp(cur, 'CONSTANT')

# ---------------------------------------------------------------- scan lines + rolling bar + edge tint
sl_m, sl_n = L.new_mat('Scan', blend=True)
n, l = sl_n.nodes, sl_n.links
tcn = n.new('ShaderNodeTexCoord')
wave = n.new('ShaderNodeTexWave'); wave.wave_type = 'BANDS'; wave.bands_direction = 'Y'
wave.inputs['Scale'].default_value = 140.0; wave.inputs['Distortion'].default_value = 0.0
l.new(tcn.outputs['UV'], wave.inputs['Vector'])
sep = n.new('ShaderNodeSeparateXYZ'); l.new(tcn.outputs['UV'], sep.inputs[0])
roll = n.new('ShaderNodeValue'); roll.outputs[0].default_value = 0.0
dy = n.new('ShaderNodeMath'); dy.operation = 'SUBTRACT'; l.new(sep.outputs['Y'], dy.inputs[0]); l.new(roll.outputs[0], dy.inputs[1])
ab = n.new('ShaderNodeMath'); ab.operation = 'ABSOLUTE'; l.new(dy.outputs[0], ab.inputs[0])
barr = n.new('ShaderNodeMapRange'); l.new(ab.outputs[0], barr.inputs['Value']); barr.inputs['From Min'].default_value = 0.0; barr.inputs['From Max'].default_value = 0.05
barr.inputs['To Min'].default_value = 0.06; barr.inputs['To Max'].default_value = 0.0
lines = n.new('ShaderNodeMath'); lines.operation = 'MULTIPLY'; l.new(wave.outputs['Fac'], lines.inputs[0]); lines.inputs[1].default_value = 0.16
alpha = n.new('ShaderNodeMath'); alpha.operation = 'ADD'; l.new(lines.outputs[0], alpha.inputs[0]); l.new(barr.outputs['Result'], alpha.inputs[1])
em = n.new('ShaderNodeEmission'); em.inputs['Color'].default_value = (0.0, 0.02, 0.03, 1)
mixc = n.new('ShaderNodeMix'); mixc.data_type = 'RGBA'; l.new(barr.outputs['Result'], mixc.inputs['Factor'])
mixc.inputs['A'].default_value = (0.0, 0.0, 0.0, 1); mixc.inputs['B'].default_value = (0.5, 1.0, 1.0, 1)
l.new(mixc.outputs['Result'], em.inputs['Color'])
tr = n.new('ShaderNodeBsdfTransparent')
mx = n.new('ShaderNodeMixShader'); l.new(alpha.outputs[0], mx.inputs['Fac']); l.new(tr.outputs[0], mx.inputs[1]); l.new(em.outputs[0], mx.inputs[2])
o = n.new('ShaderNodeOutputMaterial'); l.new(mx.outputs[0], o.inputs['Surface'])
WS, HS = L.overlay_hw(0.45)
scan = L.plane('Scan', WS * 1.02, HS * 1.02, sl_m); L.parent_to(scan, cam); scan.location = (0, 0, -0.45)
L.key_series(roll.outputs[0], 'default_value', lambda f: 1.1 - ((L.t_of(job, f) * 0.45) % 1.3), F)
L.vignette(cam, 0.6, d=0.46, rgb=(0.0, 0.03, 0.06))

# ---------------------------------------------------------------- face cut-in as a HUD feed window
FD = 0.38
FW, FH = L.overlay_hw(FD)
fw = FW * 0.29
fm, fc = L.video_mat('Face', job['cam']['first'], job['frames'], glitch=True, rgb_split=True, rounded=(ca, 0.03), border=(0.02, CY))
face = L.plane('Face', fw, fw / ca, fm); L.parent_to(face, cam)
fhome = L.overlay_pos(-0.285, -0.075, FD)
fc['saturation'].default_value = 0.95
for f in F:
    t = L.t_of(job, f)
    g = glitch_env(t)
    fc['glitch'].default_value = 0.2 * g + (0.12 if 0.55 <= t < 0.68 else 0.0)
    fc['gseed'].default_value = float((f // 2) % 97)
    fc['split'].default_value = 0.003 + 0.01 * g
    fc['glitch'].keyframe_insert('default_value', frame=f); fc['gseed'].keyframe_insert('default_value', frame=f); fc['split'].keyframe_insert('default_value', frame=f)
    u = (t - 0.55) / 0.14
    sy = 0.0001 if u <= 0 else min(1.0, L.ease_out_expo(u))
    if t > T_OUT:
        sy *= max(0.0001, 1 - L.ease_in_cubic((t - T_OUT) / 0.12))
    face.scale = (1.0 if u > 0 else 0.0001, max(sy, 0.0001), 1)
    face.location = fhome
    face.keyframe_insert('scale', frame=f); face.keyframe_insert('location', frame=f)

# ---------------------------------------------------------------- end sticker in the HUD palette
L.cta_sticker(job, cam, t_in=T_OUT + 0.12, accent=CY, fontfile='ChakraPetch-Bold.ttf')
L.render(job)
