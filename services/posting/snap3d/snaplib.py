# SPDX-License-Identifier: GPL-3.0-or-later
# D492 kill snaps in 3D: shared Blender helpers (scene, video planes, text, overlays, compositor, keyframes).
# Run only through snap3d.mjs: blender -b --factory-startup -P style_x.py -- job.json
# job['calm'] (the second try after a flash check over the limit): every flash and glitch is scaled by calm_k(job).
import bpy, json, math, os, random, sys
from mathutils import Vector, noise

# ------------------------------------------------------------------ job + scene
def load_job():
    argv = sys.argv[sys.argv.index('--') + 1:]
    with open(argv[0], encoding='utf-8') as f:
        return json.load(f)

def calm_k(job):
    """1.0 normally; 0.5 on the calm re-render (flashes, glitch bursts and colour splits at half strength)."""
    return 0.5 if job.get('calm') else 1.0

FOV = math.radians(40.0)          # vertical field of view of every camera
ASPECT = 9.0 / 16.0

def setup(job, raytrace=False, bloom=True, dispersion=False):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    r = sc.render
    r.engine = 'BLENDER_EEVEE' if job['engine'] == 'EEVEE' else 'CYCLES'
    r.resolution_x, r.resolution_y, r.resolution_percentage = 1080, 1920, int(job['scale'])
    r.fps = int(job['fps'])
    sc.frame_start, sc.frame_end = 1, int(job['frames'])
    sc.frame_step = int(job.get('step', 1))
    r.use_motion_blur = True
    r.motion_blur_shutter = 0.5
    r.film_transparent = False
    r.image_settings.file_format = 'PNG'
    r.image_settings.color_mode = 'RGB'
    r.image_settings.compression = 10
    r.filepath = job['out'] + '/f_#####'
    sc.view_settings.view_transform = 'Standard'
    sc.view_settings.look = 'None'
    if r.engine == 'BLENDER_EEVEE':
        sc.eevee.taa_render_samples = int(job['samples'])
        sc.eevee.use_raytracing = bool(raytrace)
        sc.eevee.motion_blur_steps = 1
        try:
            sc.eevee.use_shadows = True
        except Exception:
            pass
    else:
        sc.cycles.device = 'CPU'
        sc.cycles.samples = int(job['samples'])
        sc.cycles.use_denoising = False
    w = bpy.data.worlds.new('W')
    sc.world = w
    _nodes_on(w)
    bg = w.node_tree.nodes.get('Background')
    if bg:
        bg.inputs['Color'].default_value = (0.0, 0.0, 0.0, 1)
        bg.inputs['Strength'].default_value = 0.0
    comp = setup_compositor(sc, bloom, dispersion)
    return sc, comp

def _nodes_on(idb):
    try:
        if hasattr(idb, 'use_nodes') and not idb.use_nodes:
            idb.use_nodes = True
    except Exception:
        pass

def setup_compositor(sc, bloom, dispersion):
    """Render layers -> (glare bloom) -> (lens dispersion) -> group output. Returns dict of animatable sockets."""
    out = {}
    try:
        ng = bpy.data.node_groups.new('Comp', 'CompositorNodeTree')
        ng.interface.new_socket(name='Image', in_out='OUTPUT', socket_type='NodeSocketColor')
        sc.compositing_node_group = ng
        n = ng.nodes
        rl = n.new('CompositorNodeRLayers')
        last = rl.outputs['Image']
        if bloom:
            g = n.new('CompositorNodeGlare')
            _set_menu(g.inputs['Type'], ['Bloom', 'BLOOM', 'Fog Glow', 'FOG_GLOW'])
            _set(g.inputs, 'Threshold', 1.0)
            _set(g.inputs, 'Strength', 0.9)
            _set(g.inputs, 'Size', 0.6)
            _set_menu(g.inputs['Quality'], ['Medium', 'MEDIUM'])
            ng.links.new(last, g.inputs['Image'])
            last = g.outputs['Image']
            out['glare'] = g
        if dispersion:
            ld = n.new('CompositorNodeLensdist')
            _set(ld.inputs, 'Dispersion', 0.0)
            ng.links.new(last, ld.inputs['Image'])
            last = ld.outputs['Image']
            out['dispersion'] = ld.inputs['Dispersion']
        go = n.new('NodeGroupOutput')
        ng.links.new(last, go.inputs[0])
        out['tree'] = ng
    except Exception as e:  # compositor is optional; the 3D look stands without it
        print('COMPOSITOR SKIPPED', e)
    return out

def _set(inputs, name, v):
    if name in inputs:
        inputs[name].default_value = v

def _set_menu(sock, options):
    for o in options:
        try:
            sock.default_value = o
            return o
        except Exception:
            continue
    return None

def render(job):
    bpy.ops.render.render(animation=True)

# ------------------------------------------------------------------ keyframes
def key_series(target, prop, fn, frames, index=-1, interp=None):
    """Keyframe target.prop at each frame from fn(frame). fn returns a number or a tuple (for vectors)."""
    for f in frames:
        v = fn(f)
        if isinstance(v, (tuple, list, Vector)):
            setattr(target, prop, v)
        else:
            if index >= 0:
                getattr(target, prop)[index] = v
            else:
                setattr(target, prop, v)
        target.keyframe_insert(prop, frame=f, index=index) if index >= 0 else target.keyframe_insert(prop, frame=f)
    if interp:
        set_interp(target, interp)

def set_interp(idb_owner, interp):
    ad = getattr(idb_owner, 'animation_data', None) or getattr(getattr(idb_owner, 'id_data', None), 'animation_data', None)
    if not ad or not ad.action:
        return
    for fc in _fcurves(ad.action):
        for k in fc.keyframe_points:
            k.interpolation = interp

def _fcurves(action):
    try:
        return list(action.fcurves)
    except Exception:
        pass
    out = []
    try:  # layered actions (Blender 5)
        for layer in action.layers:
            for strip in layer.strips:
                for cb in strip.channelbags:
                    out.extend(cb.fcurves)
    except Exception:
        pass
    return out

def all_frames(job):
    return range(1, int(job['frames']) + 1)

def t_of(job, f):
    return (f - 1) / float(job['fps'])

def frame_of(job, t):
    return 1 + t * float(job['fps'])

# easing
def clamp01(x):
    return 0.0 if x < 0 else 1.0 if x > 1 else x

def smooth(a, b, x):
    u = clamp01((x - a) / (b - a)) if b != a else (1.0 if x >= b else 0.0)
    return u * u * (3 - 2 * u)

def ease_out_cubic(u):
    u = clamp01(u)
    return 1 - (1 - u) ** 3

def ease_out_back(u, s=1.9):
    u = clamp01(u) - 1
    return 1 + (s + 1) * u ** 3 + s * u ** 2

def ease_out_expo(u):
    u = clamp01(u)
    return 1.0 if u >= 1 else 1 - 2 ** (-10 * u)

def ease_in_cubic(u):
    u = clamp01(u)
    return u ** 3

def decay_pulse(t, t0, rise=0.012, fall=0.18):
    """0..1 impulse at t0 with a short rise and exponential fall."""
    if t < t0 - rise:
        return 0.0
    if t < t0:
        return (t - (t0 - rise)) / rise
    return math.exp(-(t - t0) / fall)

def shake(t, seed, amp, freq=22.0):
    """2D + roll shake from Perlin noise. Returns (dx, dy, droll)."""
    return (amp * noise.noise(Vector((t * freq, seed * 1.7, 0.3))),
            amp * noise.noise(Vector((seed * 2.3, t * freq, 1.1))),
            amp * 0.9 * noise.noise(Vector((t * freq * 0.8, 3.3, seed))))

# ------------------------------------------------------------------ camera + overlay space
def add_camera(name='Cam'):
    cd = bpy.data.cameras.new(name)
    cd.sensor_fit = 'VERTICAL'
    cd.sensor_height = 24.0
    cd.lens = 12.0 / math.tan(FOV / 2)
    cd.clip_start = 0.01
    cd.clip_end = 100
    cam = bpy.data.objects.new(name, cd)
    bpy.context.scene.collection.objects.link(cam)
    bpy.context.scene.camera = cam
    return cam

def look_at(pos, tgt, roll=0.0, up=(0.0, 1.0, 0.0)):
    """Euler rotation for a camera at pos looking at tgt with world +Y as up (stable when looking straight down)."""
    from mathutils import Matrix
    fwd = (Vector(tgt) - Vector(pos)).normalized()
    z = -fwd
    x = Vector(up).cross(z)
    if x.length < 1e-6:
        x = Vector((1, 0, 0))
    x.normalize()
    y = z.cross(x)
    m = Matrix((x, y, z)).transposed()
    if roll:
        m = m @ Matrix.Rotation(roll, 3, 'Z')
    return m.to_euler()

def dist_for_height(h):
    """Camera distance that shows h world units of height."""
    return (h / 2) / math.tan(FOV / 2)

OVERLAY_D = 0.5
def overlay_hw(d=OVERLAY_D):
    h = 2 * d * math.tan(FOV / 2)
    return h * ASPECT, h

def overlay_pos(sx, sy, d=OVERLAY_D):
    """Screen point (sx, sy in -0.5..0.5 of frame width/height) -> camera-local position at depth d."""
    w, h = overlay_hw(d)
    return Vector((sx * w, sy * h, -d))

def parent_to(ob, parent):
    ob.parent = parent
    ob.matrix_parent_inverse.identity()

# ------------------------------------------------------------------ materials
def new_mat(name, blend=False):
    m = bpy.data.materials.new(name)
    _nodes_on(m)
    nt = m.node_tree
    for nd in list(nt.nodes):
        nt.nodes.remove(nd)
    try:
        m.surface_render_method = 'BLENDED' if blend else 'DITHERED'
    except Exception:
        try:
            m.blend_method = 'BLEND' if blend else 'HASHED'
        except Exception:
            pass
    try:
        m.use_transparency_overlap = False
    except Exception:
        pass
    return m, nt

def emission_mat(name, color, strength=1.0, alpha=1.0, blend=True):
    m, nt = new_mat(name, blend)
    n, l = nt.nodes, nt.links
    em = n.new('ShaderNodeEmission'); em.inputs['Color'].default_value = (*color, 1); em.inputs['Strength'].default_value = strength
    tr = n.new('ShaderNodeBsdfTransparent')
    mx = n.new('ShaderNodeMixShader'); mx.inputs['Fac'].default_value = alpha
    o = n.new('ShaderNodeOutputMaterial')
    l.new(tr.outputs[0], mx.inputs[1]); l.new(em.outputs[0], mx.inputs[2]); l.new(mx.outputs[0], o.inputs['Surface'])
    return m, {'alpha': mx.inputs['Fac'], 'strength': em.inputs['Strength'], 'color': em.inputs['Color']}

def chrome_mat(name, color=(0.92, 0.93, 0.98), rough=0.12, emit=None):
    m, nt = new_mat(name)
    n, l = nt.nodes, nt.links
    p = n.new('ShaderNodeBsdfPrincipled')
    p.inputs['Base Color'].default_value = (*color, 1)
    p.inputs['Metallic'].default_value = 1.0
    p.inputs['Roughness'].default_value = rough
    if emit:
        _set(p.inputs, 'Emission Color', (*emit[0], 1))
        _set(p.inputs, 'Emission Strength', emit[1])
    o = n.new('ShaderNodeOutputMaterial')
    l.new(p.outputs[0], o.inputs['Surface'])
    return m, {'bsdf': p, 'emit': p.inputs.get('Emission Strength')}

def seq_image(first, frames):
    img = bpy.data.images.load(first, check_existing=False)
    img.source = 'SEQUENCE'
    img.colorspace_settings.name = 'sRGB'
    return img

def seq_tex(n, img, frames):
    t = n.new('ShaderNodeTexImage')
    t.image = img
    t.interpolation = 'Cubic'
    t.extension = 'EXTEND'
    iu = t.image_user
    iu.frame_duration = int(frames)
    iu.frame_start = 1
    iu.frame_offset = 0
    iu.use_auto_refresh = True
    iu.use_cyclic = False
    return t

def video_mat(name, first, frames, glitch=False, rgb_split=True, rounded=None, border=None, zoomable=False, centre=(0.5, 0.5)):
    """Emission video material. Animatable controls in the returned dict:
       exposure, saturation, contrast, split (chromatic offset in UV), glitch (strength), gseed (per-frame seed),
       gband (band height), alpha, zoom (UV zoom about centre). rounded = (aspect, radius) for a rounded-rect alpha
       mask; border = (width, rgb)."""
    m, nt = new_mat(name, blend=rounded is not None)
    n, l = nt.nodes, nt.links
    img = seq_image(first, frames)
    ctl = {}
    tc = n.new('ShaderNodeTexCoord')
    uv = tc.outputs['UV']
    def val(key, v):
        nd = n.new('ShaderNodeValue'); nd.outputs[0].default_value = v; ctl[key] = nd.outputs[0]; return nd.outputs[0]
    if zoomable:
        c = (centre[0], centre[1], 0)
        s1 = n.new('ShaderNodeVectorMath'); s1.operation = 'SUBTRACT'; l.new(uv, s1.inputs[0]); s1.inputs[1].default_value = c
        dv = n.new('ShaderNodeVectorMath'); dv.operation = 'DIVIDE'; l.new(s1.outputs[0], dv.inputs[0])
        z = val('zoom', 1.0); zc = n.new('ShaderNodeCombineXYZ'); l.new(z, zc.inputs['X']); l.new(z, zc.inputs['Y']); zc.inputs['Z'].default_value = 1
        l.new(zc.outputs[0], dv.inputs[1])
        a1 = n.new('ShaderNodeVectorMath'); a1.operation = 'ADD'; l.new(dv.outputs[0], a1.inputs[0]); a1.inputs[1].default_value = c
        uv = a1.outputs[0]
    if glitch:
        sep = n.new('ShaderNodeSeparateXYZ'); l.new(uv, sep.inputs[0])
        snap = n.new('ShaderNodeMath'); snap.operation = 'SNAP'; l.new(sep.outputs['Y'], snap.inputs[0]); l.new(val('gband', 0.06), snap.inputs[1])
        cmb = n.new('ShaderNodeCombineXYZ'); l.new(snap.outputs[0], cmb.inputs['X']); l.new(val('gseed', 0.0), cmb.inputs['Y'])
        wn = n.new('ShaderNodeTexWhiteNoise'); wn.noise_dimensions = '2D'; l.new(cmb.outputs[0], wn.inputs['Vector'])
        thr = n.new('ShaderNodeMath'); thr.operation = 'GREATER_THAN'; l.new(wn.outputs['Value'], thr.inputs[0]); thr.inputs[1].default_value = 0.55
        cen = n.new('ShaderNodeMath'); cen.operation = 'SUBTRACT'; l.new(wn.outputs['Value'], cen.inputs[0]); cen.inputs[1].default_value = 0.5
        m1 = n.new('ShaderNodeMath'); m1.operation = 'MULTIPLY'; l.new(cen.outputs[0], m1.inputs[0]); l.new(thr.outputs[0], m1.inputs[1])
        m2 = n.new('ShaderNodeMath'); m2.operation = 'MULTIPLY'; l.new(m1.outputs[0], m2.inputs[0]); l.new(val('glitch', 0.0), m2.inputs[1])
        off = n.new('ShaderNodeCombineXYZ'); l.new(m2.outputs[0], off.inputs['X'])
        add = n.new('ShaderNodeVectorMath'); add.operation = 'ADD'; l.new(uv, add.inputs[0]); l.new(off.outputs[0], add.inputs[1])
        uv = add.outputs[0]
    if rgb_split:
        sp = val('split', 0.0)
        offR = n.new('ShaderNodeCombineXYZ'); l.new(sp, offR.inputs['X'])
        neg = n.new('ShaderNodeMath'); neg.operation = 'MULTIPLY'; l.new(sp, neg.inputs[0]); neg.inputs[1].default_value = -1
        offB = n.new('ShaderNodeCombineXYZ'); l.new(neg.outputs[0], offB.inputs['X'])
        uR = n.new('ShaderNodeVectorMath'); uR.operation = 'ADD'; l.new(uv, uR.inputs[0]); l.new(offR.outputs[0], uR.inputs[1])
        uB = n.new('ShaderNodeVectorMath'); uB.operation = 'ADD'; l.new(uv, uB.inputs[0]); l.new(offB.outputs[0], uB.inputs[1])
        tR, tG, tB = seq_tex(n, img, frames), seq_tex(n, img, frames), seq_tex(n, img, frames)
        l.new(uR.outputs[0], tR.inputs['Vector']); l.new(uv, tG.inputs['Vector']); l.new(uB.outputs[0], tB.inputs['Vector'])
        sR, sG, sB = (n.new('ShaderNodeSeparateColor') for _ in range(3))
        l.new(tR.outputs['Color'], sR.inputs[0]); l.new(tG.outputs['Color'], sG.inputs[0]); l.new(tB.outputs['Color'], sB.inputs[0])
        cc = n.new('ShaderNodeCombineColor')
        l.new(sR.outputs[0], cc.inputs[0]); l.new(sG.outputs[1], cc.inputs[1]); l.new(sB.outputs[2], cc.inputs[2])
        col = cc.outputs[0]
    else:
        t = seq_tex(n, img, frames); l.new(uv, t.inputs['Vector']); col = t.outputs['Color']
    hs = n.new('ShaderNodeHueSaturation'); l.new(col, hs.inputs['Color']); l.new(val('saturation', 1.0), hs.inputs['Saturation'])
    bc = n.new('ShaderNodeBrightContrast'); l.new(hs.outputs[0], bc.inputs['Color']); l.new(val('contrast', 0.0), bc.inputs['Contrast'])
    em = n.new('ShaderNodeEmission'); l.new(bc.outputs[0], em.inputs['Color']); l.new(val('exposure', 1.0), em.inputs['Strength'])
    o = n.new('ShaderNodeOutputMaterial')
    if rounded is not None:
        aspect, radius = rounded
        mask = rounded_mask(n, l, tc.outputs['UV'], aspect, radius)
        shader = em.outputs[0]
        if border:
            bw, brgb = border
            inner = rounded_mask(n, l, tc.outputs['UV'], aspect, radius, inset=bw)
            bem = n.new('ShaderNodeEmission'); bem.inputs['Color'].default_value = (*brgb, 1); bem.inputs['Strength'].default_value = 1.0
            mixb = n.new('ShaderNodeMixShader'); l.new(inner, mixb.inputs['Fac']); l.new(bem.outputs[0], mixb.inputs[1]); l.new(em.outputs[0], mixb.inputs[2])
            shader = mixb.outputs[0]
        a = n.new('ShaderNodeMath'); a.operation = 'MULTIPLY'; l.new(mask, a.inputs[0]); l.new(val('alpha', 1.0), a.inputs[1])
        tr = n.new('ShaderNodeBsdfTransparent')
        mx = n.new('ShaderNodeMixShader'); l.new(a.outputs[0], mx.inputs['Fac']); l.new(tr.outputs[0], mx.inputs[1]); l.new(shader, mx.inputs[2])
        l.new(mx.outputs[0], o.inputs['Surface'])
    else:
        l.new(em.outputs[0], o.inputs['Surface'])
    return m, ctl

def rounded_mask(n, l, uv, aspect, radius, inset=0.0, soft=0.004):
    """1 inside a rounded rectangle over UV 0..1 (aspect = width/height, radius and inset in height units)."""
    sub = n.new('ShaderNodeVectorMath'); sub.operation = 'SUBTRACT'; l.new(uv, sub.inputs[0]); sub.inputs[1].default_value = (0.5, 0.5, 0)
    sc = n.new('ShaderNodeVectorMath'); sc.operation = 'MULTIPLY'; l.new(sub.outputs[0], sc.inputs[0]); sc.inputs[1].default_value = (aspect, 1, 0)
    ab = n.new('ShaderNodeVectorMath'); ab.operation = 'ABSOLUTE'; l.new(sc.outputs[0], ab.inputs[0])
    hx, hy = aspect / 2 - radius - inset, 0.5 - radius - inset
    sb = n.new('ShaderNodeVectorMath'); sb.operation = 'SUBTRACT'; l.new(ab.outputs[0], sb.inputs[0]); sb.inputs[1].default_value = (hx, hy, 0)
    mx = n.new('ShaderNodeVectorMath'); mx.operation = 'MAXIMUM'; l.new(sb.outputs[0], mx.inputs[0]); mx.inputs[1].default_value = (0, 0, 0)
    ln = n.new('ShaderNodeVectorMath'); ln.operation = 'LENGTH'; l.new(mx.outputs[0], ln.inputs[0])
    d = n.new('ShaderNodeMath'); d.operation = 'SUBTRACT'; l.new(ln.outputs['Value'], d.inputs[0]); d.inputs[1].default_value = radius
    mr = n.new('ShaderNodeMapRange'); l.new(d.outputs[0], mr.inputs['Value']); mr.inputs['From Min'].default_value = 0.0; mr.inputs['From Max'].default_value = -soft
    mr.inputs['To Min'].default_value = 0.0; mr.inputs['To Max'].default_value = 1.0; mr.clamp = True
    return mr.outputs['Result']

def plane(name, w, h, mat=None, loc=(0, 0, 0)):
    me = bpy.data.meshes.new(name)
    me.from_pydata([(-w / 2, -h / 2, 0), (w / 2, -h / 2, 0), (w / 2, h / 2, 0), (-w / 2, h / 2, 0)], [], [(0, 1, 2, 3)])
    uvl = me.uv_layers.new(name='UV')
    for i, uvv in enumerate([(0, 0), (1, 0), (1, 1), (0, 1)]):
        uvl.data[i].uv = uvv
    me.update()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    ob.location = loc
    if mat:
        me.materials.append(mat)
    return ob

def disc(name, r, mat=None, n=40):
    me = bpy.data.meshes.new(name)
    vs = [(r * math.cos(2 * math.pi * i / n), r * math.sin(2 * math.pi * i / n), 0) for i in range(n)]
    me.from_pydata(vs, [], [tuple(range(n))]); me.update()
    ob = bpy.data.objects.new(name, me); bpy.context.scene.collection.objects.link(ob)
    if mat:
        me.materials.append(mat)
    return ob

def ring(name, r, width, mat=None, n=96, arc=1.0, start=0.0):
    """Flat ring (or arc) in XY, radius r, line width width."""
    me = bpy.data.meshes.new(name)
    vs, fs = [], []
    seg = max(2, int(n * arc))
    for i in range(seg + 1):
        a = 2 * math.pi * (start + arc * i / seg)
        vs.append(((r - width / 2) * math.cos(a), (r - width / 2) * math.sin(a), 0))
        vs.append(((r + width / 2) * math.cos(a), (r + width / 2) * math.sin(a), 0))
    for i in range(seg):
        fs.append((2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2))
    me.from_pydata(vs, [], fs); me.update()
    ob = bpy.data.objects.new(name, me); bpy.context.scene.collection.objects.link(ob)
    if mat:
        me.materials.append(mat)
    return ob

def radial_mat(name, inner_rgb, outer_rgb, inner_a, outer_a, power=1.6):
    """Radial gradient overlay (vignette / glow). Alpha and colour go from centre to edge."""
    m, nt = new_mat(name, blend=True)
    n, l = nt.nodes, nt.links
    tc = n.new('ShaderNodeTexCoord')
    sub = n.new('ShaderNodeVectorMath'); sub.operation = 'SUBTRACT'; l.new(tc.outputs['UV'], sub.inputs[0]); sub.inputs[1].default_value = (0.5, 0.5, 0)
    sc_ = n.new('ShaderNodeVectorMath'); sc_.operation = 'MULTIPLY'; l.new(sub.outputs[0], sc_.inputs[0]); sc_.inputs[1].default_value = (2 * ASPECT, 2, 0)
    ln = n.new('ShaderNodeVectorMath'); ln.operation = 'LENGTH'; l.new(sc_.outputs[0], ln.inputs[0])
    pw = n.new('ShaderNodeMath'); pw.operation = 'POWER'; l.new(ln.outputs['Value'], pw.inputs[0]); pw.inputs[1].default_value = power
    cl = n.new('ShaderNodeMath'); cl.operation = 'MINIMUM'; l.new(pw.outputs[0], cl.inputs[0]); cl.inputs[1].default_value = 1.0
    mixc = n.new('ShaderNodeMix'); mixc.data_type = 'RGBA'
    l.new(cl.outputs[0], mixc.inputs['Factor']); mixc.inputs['A'].default_value = (*inner_rgb, 1); mixc.inputs['B'].default_value = (*outer_rgb, 1)
    ma = n.new('ShaderNodeMapRange'); l.new(cl.outputs[0], ma.inputs['Value']); ma.inputs['To Min'].default_value = inner_a; ma.inputs['To Max'].default_value = outer_a
    gain = n.new('ShaderNodeValue'); gain.outputs[0].default_value = 1.0
    ga = n.new('ShaderNodeMath'); ga.operation = 'MULTIPLY'; l.new(ma.outputs['Result'], ga.inputs[0]); l.new(gain.outputs[0], ga.inputs[1])
    em = n.new('ShaderNodeEmission'); l.new(mixc.outputs['Result'], em.inputs['Color'])
    tr = n.new('ShaderNodeBsdfTransparent')
    mx = n.new('ShaderNodeMixShader'); l.new(ga.outputs[0], mx.inputs['Fac']); l.new(tr.outputs[0], mx.inputs[1]); l.new(em.outputs[0], mx.inputs[2])
    o = n.new('ShaderNodeOutputMaterial'); l.new(mx.outputs[0], o.inputs['Surface'])
    return m, {'gain': gain.outputs[0], 'strength': em.inputs['Strength']}

# ------------------------------------------------------------------ text
_fonts = {}
def font(job, file):
    p = os.path.join(job['fonts'], file)
    if p not in _fonts:
        _fonts[p] = bpy.data.fonts.load(p, check_existing=True)
    return _fonts[p]

def text_obj(job, body, fontfile, size=1.0, extrude=0.0, bevel=0.0, offset=0.0, fill=None, mat=None, name=None, align='LEFT'):
    cu = bpy.data.curves.new(name or ('T_' + body), 'FONT')
    cu.body = body
    cu.font = font(job, fontfile)
    cu.size = size
    cu.extrude = extrude
    cu.bevel_depth = bevel
    cu.bevel_resolution = 3
    cu.offset = offset
    cu.align_x = align
    cu.align_y = 'BOTTOM_BASELINE'
    if fill:
        cu.fill_mode = fill
    ob = bpy.data.objects.new(name or ('T_' + body), cu)
    bpy.context.scene.collection.objects.link(ob)
    if mat:
        cu.materials.append(mat)
    return ob

def bounds(ob):
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    ev = ob.evaluated_get(dg)
    bb = [Vector(c) for c in ev.bound_box]
    xs = [c.x for c in bb]; ys = [c.y for c in bb]
    return min(xs), max(xs), min(ys), max(ys)

def layout_glyphs(job, body, fontfile, size, unit='char'):
    """Positions for per-character (or per-word) pieces of body, centred on 0. Returns
       ([(piece, x_left_offset)], total_width, cap_height)."""
    full = text_obj(job, body, fontfile, size)
    x0, x1, y0, y1 = bounds(full)
    pieces = []
    if unit == 'char':
        idx = [(i, i + 1) for i, ch in enumerate(body) if ch != ' ']
    else:
        idx = []; i = 0
        for w in body.split(' '):
            j = body.index(w, i); idx.append((j, j + len(w))); i = j + len(w)
    for a, b in idx:
        pre = text_obj(job, body[:b], fontfile, size)
        _, px1, _, _ = bounds(pre)
        solo = text_obj(job, body[a:b], fontfile, size)
        _, sx1, _, _ = bounds(solo)
        pieces.append((body[a:b], px1 - sx1))
        bpy.data.objects.remove(pre); bpy.data.objects.remove(solo)
    bpy.data.objects.remove(full)
    cx = (x0 + x1) / 2
    return [(p, x - cx) for p, x in pieces], (x1 - x0), (y1 - y0), y0

def fit_size(job, body, fontfile, max_w, max_h):
    probe = text_obj(job, body, fontfile, 1.0)
    x0, x1, y0, y1 = bounds(probe)
    bpy.data.objects.remove(probe)
    return min(max_w / max(1e-6, x1 - x0), max_h / max(1e-6, y1 - y0))

# ------------------------------------------------------------------ shared pieces
def flash_overlay(cam, job, hits, peak=0.55, d=0.3):
    """White screen flash per hit: 1 frame up, about 4 frames down. Hits are >= 0.34 s apart (snap3d.mjs)."""
    peak *= calm_k(job)
    w, h = overlay_hw(d)
    m, c = emission_mat('Flash', (1, 1, 1), 1.0, 0.0)
    ob = plane('Flash', w * 1.2, h * 1.2, m)
    parent_to(ob, cam); ob.location = (0, 0, -d)
    fps = job['fps']
    def a(f):
        t = t_of(job, f)
        return max([peak * decay_pulse(t, th, rise=0.6 / fps, fall=0.045) for th in hits] + [0.0])
    key_series(c['alpha'], 'default_value', a, all_frames(job))
    return ob

def vignette(cam, strength=0.65, d=0.45, rgb=(0, 0, 0)):
    w, h = overlay_hw(d)
    m, c = radial_mat('Vignette', rgb, rgb, 0.0, strength, power=2.2)
    ob = plane('Vignette', w * 1.02, h * 1.02, m)
    parent_to(ob, cam); ob.location = (0, 0, -d)
    return ob, c

def captions(job, cam, body, t0, t_out, sy=-0.12, d=0.38, fontfile='Inter-Bold.ttf', max_w=0.86, max_h=0.06,
             gap=0.22, hi=(1.0, 0.86, 0.0), seed=1, name='Cap'):
    """Modern short-form captions: each word pops in (scale overshoot), the active word is highlighted,
       thick black stroke and soft drop shadow, slight per-word tilt. All words leave together at t_out."""
    import random as _r
    rnd = _r.Random(seed)
    w, h = overlay_hw(d)
    size = fit_size(job, body, fontfile, w * max_w, h * max_h)
    pieces, tw, th_, y0 = layout_glyphs(job, body, fontfile, size, unit='word')
    root = bpy.data.objects.new(name, None); bpy.context.scene.collection.objects.link(root)
    parent_to(root, cam); root.location = overlay_pos(0, sy, d)
    m_k, _ = emission_mat(name + 'K', (0, 0, 0), 1.0, 1.0)
    m_s, _ = emission_mat(name + 'S', (0, 0, 0), 1.0, 0.5)
    fr = all_frames(job)
    starts = [t0 + i * gap for i in range(len(pieces))]
    for i, (word, x) in enumerate(pieces):
        m_f, c_f = emission_mat(f'{name}F{i}', (1, 1, 1), 1.0, 1.0)
        g = bpy.data.objects.new(f'{name}_{word}', None); bpy.context.scene.collection.objects.link(g); g.parent = root
        fill = text_obj(job, word, fontfile, size, mat=m_f)
        stroke = text_obj(job, word, fontfile, size, offset=size * 0.1, mat=m_k)
        shadow = text_obj(job, word, fontfile, size, offset=size * 0.1, mat=m_s)
        bx0, bx1, by0, by1 = bounds(fill)
        cx, cy = (bx0 + bx1) / 2, (by0 + by1) / 2
        for ob, z in ((fill, 0.002), (stroke, 0.001), (shadow, 0.0)):
            ob.parent = g; ob.location = (-cx, -cy, z)
        shadow.location.x += size * 0.05; shadow.location.y -= size * 0.08
        g.location = (x + cx, cy - (y0 + th_ / 2), 0)
        g.rotation_euler = (0, 0, math.radians(rnd.uniform(-3.5, 3.5)))
        ts = starts[i]; te = starts[i + 1] if i + 1 < len(starts) else t_out
        def scl(f, ts=ts):
            t = t_of(job, f)
            if t < ts or t >= t_out + 0.12:
                return (0.0001,) * 3
            s = ease_out_back((t - ts) / 0.16, 3.0)
            if t > t_out:
                s *= 1 - ease_in_cubic((t - t_out) / 0.12)
            return (max(s, 0.0001),) * 3
        key_series(g, 'scale', scl, fr)
        def col(f, ts=ts, te=te):
            t = t_of(job, f)
            on = ts <= t < te + 0.05
            c = hi if on else (1, 1, 1)
            return (*c, 1)
        key_series(c_f['color'], 'default_value', col, fr)
    return root

def cta_sticker(job, cam, t_in, accent=(1.0, 0.18, 0.3), fontfile='Barlow-Bold.ttf', sy=-0.215, d=0.4):
    """Clean end sticker: rounded dark pill, pulsing red live dot, one CTA line. Pops in at t_in."""
    w, h = overlay_hw(d)
    body = job['cta']
    size = fit_size(job, body, fontfile, w * 0.70, h * 0.026)
    root = bpy.data.objects.new('CTA', None); bpy.context.scene.collection.objects.link(root)
    parent_to(root, cam)
    p = overlay_pos(0, sy, d); root.location = p
    m_txt, _ = emission_mat('CTA_txt', (1, 1, 1), 1.0, 1.0)
    tx = text_obj(job, body, fontfile, size, mat=m_txt, align='CENTER')
    x0, x1, y0, y1 = bounds(tx)
    tx.parent = root; tx.location = (size * 0.45, -(y0 + y1) / 2, 0.002)
    pw, ph = (x1 - x0) + size * 2.3, (y1 - y0) + size * 1.15
    pm, pc = new_mat('CTA_pill', blend=True)
    n, l = pc.nodes, pc.links
    tc = n.new('ShaderNodeTexCoord')
    mask = rounded_mask(n, l, tc.outputs['UV'], pw / ph, 0.5, soft=0.02)
    em = n.new('ShaderNodeEmission'); em.inputs['Color'].default_value = (0.02, 0.02, 0.03, 1)
    tr = n.new('ShaderNodeBsdfTransparent')
    k = n.new('ShaderNodeMath'); k.operation = 'MULTIPLY'; l.new(mask, k.inputs[0]); k.inputs[1].default_value = 0.82
    mx = n.new('ShaderNodeMixShader'); l.new(k.outputs[0], mx.inputs['Fac']); l.new(tr.outputs[0], mx.inputs[1]); l.new(em.outputs[0], mx.inputs[2])
    o = n.new('ShaderNodeOutputMaterial'); l.new(mx.outputs[0], o.inputs['Surface'])
    pill = plane('CTA_pill', pw, ph, pm); pill.parent = root; pill.location = (0, 0, 0)
    # accent edge line under the pill
    em2, _ = emission_mat('CTA_edge', accent, 2.0, 1.0)
    edge = plane('CTA_edge', pw * 0.86, ph * 0.06, em2); edge.parent = root; edge.location = (0, -ph * 0.5 - ph * 0.02, 0.001)
    dot_m, dot_c = emission_mat('CTA_dot', (1.0, 0.12, 0.16), 3.0, 1.0)
    dot = disc('CTA_dot', ph * 0.17, dot_m)
    dot.parent = root; dot.location = (-pw / 2 + ph * 0.55, 0, 0.002)
    fr = all_frames(job)
    def sc(f):
        t = t_of(job, f)
        u = (t - t_in) / 0.32
        s = 0.0001 if u <= 0 else ease_out_back(u, 2.2)
        return (s, s, s)
    key_series(root, 'scale', sc, fr)
    key_series(dot_c['strength'], 'default_value', lambda f: 1.5 + 2.5 * (0.5 + 0.5 * math.sin(t_of(job, f) * 2 * math.pi * 1.6)), fr)
    return root
