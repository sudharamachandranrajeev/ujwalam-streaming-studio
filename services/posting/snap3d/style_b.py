# SPDX-License-Identifier: GPL-3.0-or-later
# D492 style B: 3D kinetic text. The gameplay is a textured plane in a 3D set; extruded chrome letters with a neon edge
# fly in from in front of the camera, spin and lock onto the shot on the kill; real lights, raytraced reflections (the
# world reflects the gameplay), motion blur, no depth of field (see the camera); at the end the letters blow past the camera.
import bpy, math, os, random, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snaplib as L
from mathutils import Vector, Euler

job = L.load_job()
sc, comp = L.setup(job, raytrace=True, bloom=True)
if 'glare' in comp:
    L._set(comp['glare'].inputs, 'Strength', 0.55)
F = list(L.all_frames(job))
gw, gh = job['game']['size']; ga = gw / gh
cw, ch = job['cam']['size']; ca = cw / ch
hits = job['hits'] or [job['killAt']]
kill = job['killAt']
rng = random.Random(job['seed'])
K = L.calm_k(job)
CYAN, MAG, GOLD = (0.0, 0.7, 1.0), (1.0, 0.2, 0.65), (1.0, 0.74, 0.28)

# ---------------------------------------------------------------- set: gameplay plane, dark stage, world that reflects the game
vm, vc = L.video_mat('Game', job['game']['first'], job['frames'])
game = L.plane('Game', ga, 1.0, vm)
vc['saturation'].default_value = 1.12
vc['contrast'].default_value = 0.1
L.key_series(vc['exposure'], 'default_value', lambda f: 0.78 + 0.3 * K * max([L.decay_pulse(L.t_of(job, f), h, fall=0.15) for h in hits]) + 0.17 * K * L.smooth(4.4, 5.0, L.t_of(job, f)), F)
L.key_series(vc['split'], 'default_value', lambda f: 0.005 * K * max([L.decay_pulse(L.t_of(job, f), h, fall=0.14) for h in hits]), F)
stage_m, _ = L.chrome_mat('Stage', (0.02, 0.02, 0.03), rough=0.35)
stage_m.node_tree.nodes['Principled BSDF'].inputs['Metallic'].default_value = 0.0
stage = L.plane('Stage', 8, 8, stage_m, loc=(0, 0, -0.02))

w = sc.world; nt = w.node_tree; n, l = nt.nodes, nt.links
for nd in list(n):
    n.remove(nd)
tc = n.new('ShaderNodeTexCoord')
sep = n.new('ShaderNodeSeparateXYZ'); l.new(tc.outputs['Generated'], sep.inputs[0])
ux = n.new('ShaderNodeMapRange'); l.new(sep.outputs['X'], ux.inputs['Value']); ux.inputs['From Min'].default_value = -1; ux.inputs['From Max'].default_value = 1
uy = n.new('ShaderNodeMapRange'); l.new(sep.outputs['Y'], uy.inputs['Value']); uy.inputs['From Min'].default_value = -1; uy.inputs['From Max'].default_value = 1
uv = n.new('ShaderNodeCombineXYZ'); l.new(ux.outputs['Result'], uv.inputs['X']); l.new(uy.outputs['Result'], uv.inputs['Y'])
img = L.seq_image(job['game']['first'], job['frames'])
tex = L.seq_tex(n, img, job['frames']); tex.interpolation = 'Linear'; l.new(uv.outputs[0], tex.inputs['Vector'])
# studio chrome environment: the gameplay dimmed, one hard white softbox strip (so front faces get a gradient,
# not a flat white), cyan from +X and magenta from -X
dim = n.new('ShaderNodeMix'); dim.data_type = 'RGBA'; dim.blend_type = 'MULTIPLY'; dim.inputs['Factor'].default_value = 1.0
l.new(tex.outputs['Color'], dim.inputs['A']); dim.inputs['B'].default_value = (0.3, 0.3, 0.34, 1)
def strip(lo, hi, src):
    a = n.new('ShaderNodeMapRange'); l.new(src, a.inputs['Value']); a.inputs['From Min'].default_value = lo; a.inputs['From Max'].default_value = (lo + hi) / 2
    a.interpolation_type = 'SMOOTHSTEP'
    b = n.new('ShaderNodeMapRange'); l.new(src, b.inputs['Value']); b.inputs['From Min'].default_value = hi; b.inputs['From Max'].default_value = (lo + hi) / 2
    b.interpolation_type = 'SMOOTHSTEP'
    m_ = n.new('ShaderNodeMath'); m_.operation = 'MULTIPLY'; l.new(a.outputs['Result'], m_.inputs[0]); l.new(b.outputs['Result'], m_.inputs[1])
    return m_.outputs[0]
s1 = strip(-0.62, -0.38, sep.outputs['Y'])
s2 = strip(0.25, 0.4, sep.outputs['Y'])
add1 = n.new('ShaderNodeMix'); add1.data_type = 'RGBA'; add1.blend_type = 'ADD'; l.new(s1, add1.inputs['Factor']); l.new(dim.outputs['Result'], add1.inputs['A']); add1.inputs['B'].default_value = (5.0, 5.0, 5.2, 1)
add2 = n.new('ShaderNodeMix'); add2.data_type = 'RGBA'; add2.blend_type = 'ADD'; l.new(s2, add2.inputs['Factor']); l.new(add1.outputs['Result'], add2.inputs['A']); add2.inputs['B'].default_value = (1.2, 1.2, 1.3, 1)
px = n.new('ShaderNodeMath'); px.operation = 'MAXIMUM'; l.new(sep.outputs['X'], px.inputs[0]); px.inputs[1].default_value = 0
nx0 = n.new('ShaderNodeMath'); nx0.operation = 'MULTIPLY'; l.new(sep.outputs['X'], nx0.inputs[0]); nx0.inputs[1].default_value = -1
nx = n.new('ShaderNodeMath'); nx.operation = 'MAXIMUM'; l.new(nx0.outputs[0], nx.inputs[0]); nx.inputs[1].default_value = 0
add3 = n.new('ShaderNodeMix'); add3.data_type = 'RGBA'; add3.blend_type = 'ADD'; l.new(px.outputs[0], add3.inputs['Factor']); l.new(add2.outputs['Result'], add3.inputs['A']); add3.inputs['B'].default_value = (0.1, 0.8, 1.2, 1)
add4 = n.new('ShaderNodeMix'); add4.data_type = 'RGBA'; add4.blend_type = 'ADD'; l.new(nx.outputs[0], add4.inputs['Factor']); l.new(add3.outputs['Result'], add4.inputs['A']); add4.inputs['B'].default_value = (1.2, 0.15, 0.6, 1)
mix = add4
bg = n.new('ShaderNodeBackground'); l.new(mix.outputs['Result'], bg.inputs['Color']); bg.inputs['Strength'].default_value = 1.0
lp = n.new('ShaderNodeLightPath')
blk = n.new('ShaderNodeBackground'); blk.inputs['Color'].default_value = (0, 0, 0, 1)
mw = n.new('ShaderNodeMixShader'); l.new(lp.outputs['Is Camera Ray'], mw.inputs['Fac']); l.new(bg.outputs[0], mw.inputs[1]); l.new(blk.outputs[0], mw.inputs[2])
wo = n.new('ShaderNodeOutputWorld'); l.new(mw.outputs[0], wo.inputs['Surface'])

# ---------------------------------------------------------------- lights
def area(name, loc, target, energy, color, size=(0.8, 0.8)):
    ld = bpy.data.lights.new(name, 'AREA'); ld.energy = energy; ld.color = color
    ld.shape = 'RECTANGLE'; ld.size, ld.size_y = size
    ob = bpy.data.objects.new(name, ld); sc.collection.objects.link(ob); ob.location = loc
    ob.rotation_euler = (Vector(target) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    return ob
TEXT_Z, TEXT_Y = 0.36, 0.04
key = area('Key', (0.1, -0.6, 1.5), (0, TEXT_Y, TEXT_Z), 28, (1, 0.97, 0.92), (1.0, 0.6))
rimL = area('RimL', (-0.9, 0.7, 0.7), (0, TEXT_Y, TEXT_Z), 55, CYAN)
rimR = area('RimR', (0.9, 0.7, 0.7), (0, TEXT_Y, TEXT_Z), 55, MAG)
sweep = area('Sweep', (-1.0, -0.2, 1.0), (0, TEXT_Y, TEXT_Z), 0, (1, 1, 1), (0.04, 1.4))
L.key_series(sweep.data, 'energy', lambda f: 140 * L.smooth(kill - 0.05, kill + 0.1, L.t_of(job, f)) * (1 - L.smooth(kill + 0.75, kill + 0.95, L.t_of(job, f))), F)
L.key_series(sweep, 'location', lambda f: (-1.0 + 2.0 * L.smooth(kill, kill + 0.9, L.t_of(job, f)), -0.2, 1.0), F)
for lt in (rimL, rimR):
    L.key_series(lt.data, 'energy', lambda f: 55 + 140 * K * max([L.decay_pulse(L.t_of(job, f), h, fall=0.2) for h in hits]), F)

# ---------------------------------------------------------------- 3D text: line 1 big gold "4X"-style first word, line 2 chrome rest
words = job['label'].split(' ')
lines = [words[0], ' '.join(words[1:])] if len(words) > 1 else [words[0]]
dist = 1.2 - TEXT_Z
vis_h = 2 * dist * math.tan(L.FOV / 2); vis_w = vis_h * L.ASPECT
gold, _ = L.chrome_mat('Gold', GOLD, rough=0.16)
silver, _ = L.chrome_mat('Silver', (0.93, 0.94, 0.98), rough=0.1)
neon_m, neon_c = L.emission_mat('Neon', CYAN, 1.6, 1.0, blend=False)
letters = []
sizes = []
for li, body in enumerate(lines):
    fontfile = 'Anton-Regular.ttf'
    mw_, mh_ = (vis_w * 0.42, vis_h * 0.15) if (li == 0 and len(lines) > 1) else (vis_w * 0.74, vis_h * 0.10)
    sizes.append(L.fit_size(job, body, fontfile, mw_, mh_))
lays = [L.layout_glyphs(job, body, 'Anton-Regular.ttf', sizes[li], unit='char') for li, body in enumerate(lines)]
gap = vis_h * 0.02
total = sum(la[2] for la in lays) + gap * (len(lays) - 1)
centres = []
ytop = TEXT_Y + total / 2
for la in lays:
    centres.append(ytop - la[2] / 2); ytop -= la[2] + gap
for li, body in enumerate(lines):
    size = sizes[li]
    pieces, tw, th_, y0 = lays[li]
    for ci, (ch_, x) in enumerate(pieces):
        g = bpy.data.objects.new(f'L{li}_{ci}', None); sc.collection.objects.link(g)
        body_ob = L.text_obj(job, ch_, 'Anton-Regular.ttf', size, extrude=size * 0.09, bevel=size * 0.018, mat=gold if li == 0 else silver)
        tube = L.text_obj(job, ch_, 'Anton-Regular.ttf', size, bevel=size * 0.012, fill='NONE', mat=neon_m)
        bx0, bx1, by0, by1 = L.bounds(body_ob)
        cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
        for ob in (body_ob, tube):
            ob.parent = g; ob.location = (-cx, -cy, 0)
        tube.location.z = size * 0.09 + size * 0.02
        home = Vector((x + cx, centres[li] + cy - (y0 + th_ / 2), TEXT_Z))
        letters.append((g, home, tube, li, ci))

n_letters = len(letters)
for k, (g, home, tube, li, ci) in enumerate(letters):
    t_lock = kill - 0.045 * (n_letters - 1 - k)
    t_start = max(0.04, t_lock - 0.75 - 0.05 * rng.random())
    start = home + Vector((rng.uniform(-0.7, 0.7), rng.uniform(-0.7, 0.7), rng.uniform(0.28, 0.48)))  # stays in front of the lens (passing through it made full-frame bokeh flashes)
    spin = Vector((rng.uniform(-1, 1) * math.pi * 1.5, rng.uniform(-1, 1) * math.pi * 2.0, rng.uniform(-1, 1) * math.pi))
    t_out = 4.45 + 0.015 * k
    # out sideways and stays in front of the lens too (flying through it flashed the whole frame, D492: 3.5 flashes/s)
    side = 1.0 if home.x >= 0 else -1.0
    away = home + Vector((side * rng.uniform(1.1, 1.7), rng.uniform(-0.5, 0.5), rng.uniform(0.15, 0.35)))
    def loc(f, home=home, start=start, t_lock=t_lock, t_start=t_start, t_out=t_out, away=away, k=k):
        t = L.t_of(job, f)
        if t < t_out:
            u = L.ease_out_expo((t - t_start) / (t_lock - t_start))
            p = start.lerp(home, u)
            p.z += 0.006 * math.sin(t * 2.3 + k) * L.smooth(t_lock, t_lock + 0.3, t)
            p.y += 0.004 * math.sin(t * 1.7 + k * 0.7) * L.smooth(t_lock, t_lock + 0.3, t)
            return p
        return home.lerp(away, L.ease_in_cubic((t - t_out) / 0.55))
    def rot(f, spin=spin, t_lock=t_lock, t_start=t_start, t_out=t_out, k=k):
        t = L.t_of(job, f)
        if t < t_out:
            u = L.ease_out_cubic((t - t_start) / (t_lock - t_start))
            wob = 0.05 * math.sin(t * 2.0 + k) * L.smooth(t_lock, t_lock + 0.4, t)
            return (spin.x * (1 - u), spin.y * (1 - u) + wob, spin.z * (1 - u))
        u = L.ease_in_cubic((t - t_out) / 0.55)
        return (-spin.x * u * 0.6, -spin.y * u * 0.6, spin.z * u * 0.4)
    def scl(f, t_lock=t_lock, t_start=t_start):
        t = L.t_of(job, f)
        if t < t_start:
            return (0.0001,) * 3
        s = 1 + 0.18 * L.decay_pulse(t, t_lock, rise=0.02, fall=0.12) + 0.08 * max([L.decay_pulse(t, h, fall=0.15) for h in hits if h > kill + 0.1] + [0])
        return (s, s, s)
    L.key_series(g, 'location', loc, F)
    L.key_series(g, 'rotation_euler', rot, F)
    L.key_series(g, 'scale', scl, F)
    # neon edge draws itself on after the lock
    try:
        L.key_series(tube.data, 'bevel_factor_end', lambda f, t_lock=t_lock: L.ease_out_cubic((L.t_of(job, f) - t_lock) / 0.45), F)
    except Exception as e:
        print('bevel factor anim skipped', e)
L.key_series(neon_c['strength'], 'default_value', lambda f: 1.4 + 4 * K * max([L.decay_pulse(L.t_of(job, f), h, fall=0.2) for h in hits]), F)

# ---------------------------------------------------------------- camera: rise-in from low angle, slow orbit, settle straight for the end card
cam = L.add_camera()
# Depth of field settled OFF (D492): in EEVEE any f-stop below about f/100 blurred the whole frame, the letters at
# the focus point too, because the camera-parented overlays sit 0.05-0.4 units from the lens; letters passing
# close to the lens also made full-frame bokeh flashes. The dimmed stage and the rim lights carry the depth.
cam.data.dof.use_dof = False
D_END = L.dist_for_height(0.84)
def cam_pose(t):
    # low tilted start (about 23 deg), rising to a gentle 12 deg view on the kill; the view always stays on the plane
    P0, P1 = Vector((0.12, -0.40, 0.92)), Vector((0.0, -0.22, 1.12))
    T0, T1 = Vector((0.02, 0.0, 0.0)), Vector((0.0, 0.02, 0.0))
    u = L.ease_out_cubic(t / kill)
    pos, tgt = P0.lerp(P1, u), T0.lerp(T1, u)
    roll = math.radians(-7) * (1 - u)
    if t > kill:
        o = (t - kill)
        pos = pos + Vector((0.05 * math.sin(o * 1.1), 0.03 * math.sin(o * 0.8), -0.03 * o))
        roll += math.radians(3.5) * math.sin(o * 0.9)
    e = L.ease_out_cubic((t - 4.35) / 0.8) if t > 4.35 else 0.0
    pos = pos.lerp(Vector((0, 0.0, D_END)), e); tgt = tgt.lerp(Vector((0, 0.0, 0)), e); roll *= (1 - e)
    amp = 0.012 * sum(L.decay_pulse(t, h, fall=0.2) for h in hits)
    dx, dy, dr = L.shake(t, job['seed'], amp)
    pos = pos + Vector((dx, dy, 0))
    return pos, L.look_at(pos, tgt, roll + dr * 0.5)
for f in F:
    p, r = cam_pose(L.t_of(job, f))
    cam.location = p; cam.rotation_euler = r
    cam.keyframe_insert('location', frame=f); cam.keyframe_insert('rotation_euler', frame=f)

# ---------------------------------------------------------------- overlays: flash, vignette, face cut-in, end sticker
L.flash_overlay(cam, job, hits, peak=0.32, d=0.05)
L.vignette(cam, 0.55, d=0.06)
FD = 0.3
FW, FH = L.overlay_hw(FD)
fw = FW * 0.28
fm, fc = L.video_mat('Face', job['cam']['first'], job['frames'], rgb_split=False, rounded=(ca, 0.14), border=(0.03, CYAN))
face = L.plane('Face', fw, fw / ca, fm); L.parent_to(face, cam)
fhome = L.overlay_pos(0.29, -0.06, FD)
def f_scale(f):
    t = L.t_of(job, f); u = (t - (kill + 0.7)) / 0.35
    s = 0.0001 if u <= 0 else L.ease_out_back(u, 2.0) * (1 + 0.1 * max([L.decay_pulse(t, h, fall=0.25) for h in hits]))
    return (s, s, s)
L.key_series(face, 'scale', f_scale, F)
L.key_series(face, 'location', lambda f: (fhome.x, fhome.y + 0.002 * math.sin(L.t_of(job, f) * 2.4), fhome.z), F)
L.key_series(face, 'rotation_euler', lambda f: (math.radians(6) * math.sin(L.t_of(job, f) * 1.5), math.radians(-12), math.radians(3)), F)
L.cta_sticker(job, cam, t_in=4.95, accent=CYAN, d=0.065)

L.render(job)
