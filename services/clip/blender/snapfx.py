# SPDX-License-Identifier: GPL-3.0-or-later
"""D490: 3D elements for kill snaps (Instagram stories from the V save), rendered by Blender in background mode, offline
only (tools/snap-elements.mjs runs it off air, one job at a time, below-normal priority, a capped thread count).

    blender -b --factory-startup -noaudio -t 4 --python-exit-code 1 -P snapfx.py -- <job.json>

The job file (JSON, written by tools/snap-elements.mjs) holds every value; nothing here is built from strings of Python
and nothing is loaded from disk except the font file a job names (an OFL font the app ships). Every shape, material and
motion is made here. Output: <out>/f_0001.png ... straight-alpha RGBA PNGs on transparent film, width x height px.

Camera: perspective, 50 mm, looking along +Y from y = -D, with D chosen so the plane y = 0 spans x -0.5..0.5 (one unit
across the frame width); z up, the frame's height in units is height / width.

Kinds (all fades are opacity ramps, never a brightness strobe: one fade in, one fade out per element):
  ring      expanding emissive energy rings, each tilted a little in depth, fading out as they open
  shards    bevelled glass/metal shards flying out of a ring round the centre (the kill stays clear) and tumbling
  hud       tactical HUD: four corner brackets slide in, segmented reticle arcs and a tick ring turn at their own speeds
  holoframe a holographic frame drawn on along its edge, with a faint moving scan-line panel and a slow 3D turn
  streaks   light streaks crossing at different depths; camera depth of field blurs the near and far ones
  chevrons  extruded rank chevrons dropping in one after another, metal with an emissive rim; held at the end
  emblem    a bevelled hexagon badge with a 3D monogram (from the job's text), spinning in, held at the end
"""

import json
import math
import os
import random
import sys

import bpy
from mathutils import Vector

LENS = 50.0
SENSOR = 36.0
DIST = LENS / SENSOR  # plane y=0 spans one unit across the frame width


def _ease_out(x):
    x = min(max(x, 0.0), 1.0)
    return 1.0 - (1.0 - x) ** 3


def _ease_back(x, s=1.6):
    """Ease out with a small overshoot (a slam that settles)."""
    x = min(max(x, 0.0), 1.0) - 1.0
    return 1.0 + (s + 1.0) * x ** 3 + s * x ** 2


def _rgba(c, a=1.0):
    return (float(c[0]), float(c[1]), float(c[2]), a)


def _scene(job, dof=None):
    n = int(job["frames"])
    w, h = int(job["width"]), int(job["height"])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x, sc.render.resolution_y = w, h
    sc.render.resolution_percentage = 100
    sc.render.film_transparent = True
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    sc.render.image_settings.color_depth = "8"
    sc.render.image_settings.compression = 15
    sc.render.fps = int(job["fps"])
    sc.frame_start, sc.frame_end = 1, n
    sh = float(job.get("shutter", 0.0))
    sc.render.use_motion_blur = sh > 0
    if sh > 0:
        sc.render.motion_blur_shutter = sh
    if hasattr(sc, "eevee"):
        sc.eevee.taa_render_samples = int(job["samples"])
    try:
        sc.view_settings.view_transform = "Standard"
    except TypeError:
        pass
    sc.render.threads_mode = "FIXED"
    sc.render.threads = int(job.get("threads") or 4)
    # a soft sky/ground gradient for reflections on metal and glass (film is transparent: never drawn itself)
    wd = job.get("world") or {"sky": [0.9, 0.95, 1.0], "ground": [0.03, 0.04, 0.06], "strength": 1.0}
    world = bpy.data.worlds.new("world")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    bg = nt.nodes["Background"]
    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    ramp = nt.nodes.new("ShaderNodeValToRGB")
    nt.links.new(tc.outputs["Generated"], sep.inputs[0])
    nt.links.new(sep.outputs["Z"], ramp.inputs["Fac"])
    els = ramp.color_ramp.elements
    els[0].position, els[0].color = 0.45, _rgba(wd["ground"])
    els[1].position, els[1].color = 0.55, _rgba(wd["sky"])
    nt.links.new(ramp.outputs["Color"], bg.inputs["Color"])
    bg.inputs["Strength"].default_value = float(wd["strength"])
    cam_d = bpy.data.cameras.new("cam")
    cam_d.lens = LENS
    cam_d.sensor_fit = "HORIZONTAL"
    cam_d.sensor_width = SENSOR
    cam_d.clip_start, cam_d.clip_end = 0.01, 50.0
    if dof:
        cam_d.dof.use_dof = True
        cam_d.dof.focus_distance = DIST
        cam_d.dof.aperture_fstop = float(dof)
    cam = bpy.data.objects.new("cam", cam_d)
    cam.location = (0.0, -DIST, 0.0)
    cam.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # looks along +Y, z up
    sc.collection.objects.link(cam)
    sc.camera = cam
    return sc, n


def _area(sc, name, loc, energy, size=3.0):
    L = bpy.data.lights.new(name, "AREA")
    L.energy, L.size = float(energy), float(size)
    lo = bpy.data.objects.new(name, L)
    lo.location = loc
    sc.collection.objects.link(lo)
    tgt = bpy.data.objects.get("aim") or bpy.data.objects.new("aim", None)
    if tgt.name not in sc.collection.objects:
        sc.collection.objects.link(tgt)
    tr = lo.constraints.new("TRACK_TO")
    tr.target = tgt
    tr.track_axis, tr.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"
    return lo


def _fade_value(nt):
    """A Value node (the material's opacity, keyframed per frame)."""
    v = nt.nodes.new("ShaderNodeValue")
    v.outputs[0].default_value = 1.0
    return v


def _glow_mat(name, colour, strength):
    """Emission mixed with transparency by an opacity value -> (material, opacity Value node)."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for nd in list(nt.nodes):
        nt.nodes.remove(nd)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = _rgba(colour)
    em.inputs["Strength"].default_value = float(strength)
    tr = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix = nt.nodes.new("ShaderNodeMixShader")
    op = _fade_value(nt)
    nt.links.new(op.outputs[0], mix.inputs[0])
    nt.links.new(tr.outputs[0], mix.inputs[1])
    nt.links.new(em.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs["Surface"])
    return m, op


def _metal_mat(name, colour, metallic, rough, emission=None, emit_strength=0.0):
    """Principled metal/glass look with an opacity value on Alpha -> (material, opacity Value node)."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = _rgba(colour)
    b.inputs["Metallic"].default_value = float(metallic)
    b.inputs["Roughness"].default_value = float(rough)
    for k in ("Coat Weight", "Clearcoat"):
        if k in b.inputs:
            b.inputs[k].default_value = 0.6
            break
    if emission is not None:
        for k in ("Emission Color", "Emission"):
            if k in b.inputs:
                b.inputs[k].default_value = _rgba(emission)
                break
        b.inputs["Emission Strength"].default_value = float(emit_strength)
    op = _fade_value(nt)
    nt.links.new(op.outputs[0], b.inputs["Alpha"])
    return m, op


def _key_opacity(ops, n, fade_in, fade_out, hold=False):
    """Opacity ramps: 0 -> 1 over fade_in (share of frames), 1 -> 0 over the last fade_out share (none when held)."""
    fin = max(1, int(round(n * fade_in)))
    fout = max(1, int(round(n * fade_out)))
    for k in range(n):
        a = min(1.0, (k + 1) / fin)
        if not hold and k >= n - fout:
            a *= max(0.0, (n - 1 - k) / fout)
        for op in ops:
            op.outputs[0].default_value = a
            op.outputs[0].keyframe_insert("default_value", frame=k + 1)


def _curve_obj(sc, name, pts, cyclic, bevel, mat, extrude=0.0, fill=False):
    cu = bpy.data.curves.new(name, "CURVE")
    cu.dimensions = "2D" if fill else "3D"
    if fill:
        cu.fill_mode = "BOTH"
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for p, (x, z) in zip(sp.points, pts):
        p.co = (x, z, 0.0, 1.0)
    sp.use_cyclic_u = cyclic
    cu.bevel_depth = float(bevel)
    cu.bevel_resolution = 3
    cu.extrude = float(extrude)
    cu.materials.append(mat)
    ob = bpy.data.objects.new(name, cu)
    ob.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # curve xy plane -> world xz plane (faces the camera)
    sc.collection.objects.link(ob)
    return ob, cu


def _arc_pts(r, a0, a1, steps=48):
    return [(r * math.cos(a0 + (a1 - a0) * i / steps), r * math.sin(a0 + (a1 - a0) * i / steps)) for i in range(steps + 1)]


# ------------------------------------------------------------------------------------------------ kinds
def ring(job):
    sc, n = _scene(job)
    p = job["ring"]
    ops = []
    for i, r in enumerate(p["rings"]):
        mat, op = _glow_mat(f"ring{i}", r["colour"], r["strength"])
        ops.append(op)
        bpy.ops.mesh.primitive_torus_add(major_radius=1.0, minor_radius=float(r["thickness"]), major_segments=128,
                                         minor_segments=12)
        ob = bpy.context.active_object
        ob.data.materials.append(mat)
        tilt = math.radians(float(r["tiltDeg"]))
        d0 = int(round(n * float(r.get("delay", 0.0))))
        life = max(2, n - d0)
        for k in range(n):
            u = _ease_out(max(0, k - d0) / life)
            s = float(r["radius"][0]) + (float(r["radius"][1]) - float(r["radius"][0])) * u
            s = max(s, 1e-4) if k >= d0 else 1e-4
            ob.scale = (s, s, s)
            ob.rotation_euler = (math.radians(90.0) + tilt, tilt * 0.5, math.radians(float(r.get("spinDeg", 0.0))) * u)
            ob.keyframe_insert("scale", frame=k + 1)
            ob.keyframe_insert("rotation_euler", frame=k + 1)
    _key_opacity(ops, n, p["fadeIn"], p["fadeOut"])
    _finish(sc, job)


def shards(job):
    sc, n = _scene(job)
    p = job["shards"]
    rng = random.Random(int(job["seed"]))
    _area(sc, "key", (1.5, -2.0, 1.5), p["keyLight"])
    _area(sc, "rim", (-1.5, 1.5, 0.8), p["rimLight"])
    mat, op = _metal_mat("shard", p["colour"], p["metallic"], p["roughness"], p["edgeColour"], p["edgeGlow"])
    fps = float(job["fps"])
    for i in range(int(p["count"])):
        bpy.ops.mesh.primitive_cone_add(vertices=3, radius1=1.0, radius2=0.0, depth=0.12)
        ob = bpy.context.active_object
        ob.data.materials.append(mat)
        bev = ob.modifiers.new("bevel", "BEVEL")
        bev.width, bev.segments = 0.02, 2
        size = float(p["size"]) * rng.uniform(0.5, 1.3)
        sx, sy = size * rng.uniform(0.5, 1.0), size * rng.uniform(0.9, 1.6)
        ang = rng.uniform(0.0, 2.0 * math.pi)
        r0 = float(p["startRadius"]) * rng.uniform(0.8, 1.2)
        sp = float(p["speed"]) * rng.uniform(0.5, 1.0)
        toward = rng.uniform(-0.6, 0.25)  # most fly a little toward the camera: depth and parallax
        spin = [rng.uniform(-9.0, 9.0) for _ in range(3)]
        rot0 = [rng.uniform(0, 6.28) for _ in range(3)]
        for k in range(n):
            t = k / fps
            dk = (1.0 - math.exp(-float(p["drag"]) * t)) / float(p["drag"])
            ob.location = (math.cos(ang) * (r0 + sp * dk), toward * dk, math.sin(ang) * (r0 + sp * dk) - 0.25 * t * t)
            g = min(1.0, (k + 1) / 3.0)
            ob.scale = (sx * g, sy * g, size * g)
            ob.rotation_euler = tuple(r + w * t for r, w in zip(rot0, spin))
            for prop in ("location", "scale", "rotation_euler"):
                ob.keyframe_insert(prop, frame=k + 1)
    _key_opacity([op], n, 0.05, p["fadeOut"])
    _finish(sc, job)


def hud(job):
    sc, n = _scene(job)
    p = job["hud"]
    mat, op = _glow_mat("hud", p["colour"], p["strength"])
    acc, op2 = _glow_mat("accent", p["accent"], p["strength"])
    half_w, half_h = float(p["boxW"]) / 2.0, float(p["boxH"]) / 2.0
    arm = float(p["arm"])
    th = float(p["line"])
    root = bpy.data.objects.new("root", None)
    sc.collection.objects.link(root)
    # corner brackets: two thin bars each, sliding in from outside
    for cx, cz in ((-1, 1), (1, 1), (-1, -1), (1, -1)):
        piv = bpy.data.objects.new("corner", None)
        sc.collection.objects.link(piv)
        piv.parent = root
        for (lx, lz, ax, az) in ((cx * (half_w - arm / 2), cz * half_h, arm, th), (cx * half_w, cz * (half_h - arm / 2), th, arm)):
            bpy.ops.mesh.primitive_cube_add(size=1.0)
            b = bpy.context.active_object
            b.scale = (ax, th, az)
            b.location = (lx, 0.0, lz)
            b.data.materials.append(mat)
            b.parent = piv
        slide = float(p["slide"])
        in_f = max(1, int(round(n * 0.3)))
        for k in range(n):
            u = _ease_back(k / in_f)
            off = slide * (1.0 - u)
            piv.location = (cx * off, 0.0, cz * off)
            piv.keyframe_insert("location", frame=k + 1)
    # reticle: segmented arcs turning at their own speeds, a tick ring the other way
    arcs = []
    for i, (r, segs, speed, frac) in enumerate(p["arcs"]):
        a = bpy.data.objects.new(f"arcs{i}", None)
        sc.collection.objects.link(a)
        a.parent = root
        step = 2.0 * math.pi / int(segs)
        for s in range(int(segs)):
            ob, _ = _curve_obj(sc, f"arc{i}_{s}", _arc_pts(float(r), s * step, s * step + step * float(frac), 24), False,
                               th * 0.5, mat if i % 2 == 0 else acc)
            ob.parent = a
        arcs.append((a, math.radians(float(speed))))
    ticks = bpy.data.objects.new("ticks", None)
    sc.collection.objects.link(ticks)
    ticks.parent = root
    tr = float(p["tickRadius"])
    for i in range(int(p["ticks"])):
        a = 2.0 * math.pi * i / int(p["ticks"])
        bpy.ops.mesh.primitive_cube_add(size=1.0)
        t = bpy.context.active_object
        long = 2.2 if i % 6 == 0 else 1.0
        t.scale = (th * 0.8, th * 0.8, th * 3.0 * long)
        t.location = (tr * math.cos(a), 0.0, tr * math.sin(a))
        t.rotation_euler = (0.0, -a + math.pi / 2, 0.0)
        t.data.materials.append(acc if i % 6 == 0 else mat)
        t.parent = ticks
    fps = float(job["fps"])
    for k in range(n):
        t = k / fps
        for a, w in arcs:
            a.rotation_euler = (0.0, w * t, 0.0)  # turns in the view plane (about the camera axis)
            a.keyframe_insert("rotation_euler", frame=k + 1)
        ticks.rotation_euler = (0.0, -0.6 * t, 0.0)
        ticks.keyframe_insert("rotation_euler", frame=k + 1)
        u = k / max(1, n - 1)
        root.rotation_euler = (math.radians(float(p["tiltDeg"]) * math.sin(u * math.pi)), 0.0, math.radians(float(p["yawDeg"]) * (1.0 - 2.0 * u)))
        sc_in = _ease_back(min(1.0, (k + 1) / max(1, n * 0.25)), 1.2)
        root.scale = (sc_in, sc_in, sc_in)
        root.keyframe_insert("rotation_euler", frame=k + 1)
        root.keyframe_insert("scale", frame=k + 1)
    _key_opacity([op, op2], n, 0.08, p["fadeOut"])
    _finish(sc, job)


def _rounded_rect(w, h, r, steps=8):
    pts = []
    for cx, cz, a0 in ((w / 2 - r, h / 2 - r, 0.0), (-w / 2 + r, h / 2 - r, math.pi / 2), (-w / 2 + r, -h / 2 + r, math.pi),
                       (w / 2 - r, -h / 2 + r, 1.5 * math.pi)):
        for i in range(steps + 1):
            a = a0 + (math.pi / 2) * i / steps
            pts.append((cx + r * math.cos(a), cz + r * math.sin(a)))
    return pts


def holoframe(job):
    sc, n = _scene(job)
    p = job["holoframe"]
    w, h = float(p["w"]), float(p["h"])
    mat, op = _glow_mat("edge", p["colour"], p["strength"])
    acc, op2 = _glow_mat("accent", p["accent"], p["strength"] * 1.2)
    root = bpy.data.objects.new("root", None)
    sc.collection.objects.link(root)
    frame, cu = _curve_obj(sc, "frame", _rounded_rect(w, h, float(p["radius"])), True, float(p["line"]), mat)
    frame.parent = root
    inner, cu2 = _curve_obj(sc, "inner", _rounded_rect(w * 0.96, h * 0.97, float(p["radius"]) * 0.8), True, float(p["line"]) * 0.4, acc)
    inner.parent = root
    if float(p["panelAlpha"]) <= 0:  # no panel: the frame alone (a panel tints the whole snap and costs alpha bits)
        _holo_motion(sc, job, p, n, cu, cu2, None, root)
        _key_opacity([op, op2], n, 0.04, p["fadeOut"])
        _finish(sc, job)
        return
    # scan-line panel: faint bands moving down (a wave texture), its own low opacity
    pm = bpy.data.materials.new("panel")
    pm.use_nodes = True
    nt = pm.node_tree
    for nd in list(nt.nodes):
        nt.nodes.remove(nd)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = _rgba(p["colour"])
    em.inputs["Strength"].default_value = 1.0
    tr = nt.nodes.new("ShaderNodeBsdfTransparent")
    mix = nt.nodes.new("ShaderNodeMixShader")
    tc = nt.nodes.new("ShaderNodeTexCoord")
    mp = nt.nodes.new("ShaderNodeMapping")
    wave = nt.nodes.new("ShaderNodeTexWave")
    wave.wave_type = "BANDS"
    wave.bands_direction = "Y"
    wave.inputs["Scale"].default_value = float(p["scanLines"])
    nt.links.new(tc.outputs["Generated"], mp.inputs["Vector"])
    nt.links.new(mp.outputs["Vector"], wave.inputs["Vector"])
    mul = nt.nodes.new("ShaderNodeMath")
    mul.operation = "MULTIPLY"
    nt.links.new(wave.outputs["Fac"], mul.inputs[0])
    op3 = _fade_value(nt)
    k3 = nt.nodes.new("ShaderNodeMath")
    k3.operation = "MULTIPLY"
    k3.inputs[1].default_value = float(p["panelAlpha"])
    nt.links.new(op3.outputs[0], k3.inputs[0])
    nt.links.new(k3.outputs[0], mul.inputs[1])
    nt.links.new(mul.outputs[0], mix.inputs[0])
    nt.links.new(tr.outputs[0], mix.inputs[1])
    nt.links.new(em.outputs[0], mix.inputs[2])
    nt.links.new(mix.outputs[0], out.inputs["Surface"])
    bpy.ops.mesh.primitive_plane_add(size=1.0)
    pl = bpy.context.active_object
    pl.scale = (w * 0.95, h * 0.96, 1.0)
    pl.rotation_euler = (math.radians(90.0), 0.0, 0.0)
    pl.location = (0.0, 0.002, 0.0)
    pl.data.materials.append(pm)
    pl.parent = root
    _holo_motion(sc, job, p, n, cu, cu2, mp, root)
    _key_opacity([op, op2, op3], n, 0.04, p["fadeOut"])
    _finish(sc, job)


def _holo_motion(sc, job, p, n, cu, cu2, mp, root):
    """The frame draws on along its edge (the inner line the other way), the scan lines move, the frame turns."""
    draw_f = max(1, int(round(n * float(p["drawShare"]))))
    for k in range(n):
        e = _ease_out((k + 1) / draw_f)
        cu.bevel_factor_end = e
        cu.keyframe_insert("bevel_factor_end", frame=k + 1)
        cu2.bevel_factor_start = 1.0 - e
        cu2.keyframe_insert("bevel_factor_start", frame=k + 1)
        if mp is not None:
            mp.inputs["Location"].default_value = (0.0, -float(p["scanSpeed"]) * k / n, 0.0)
            mp.inputs["Location"].keyframe_insert("default_value", frame=k + 1)
        u = k / max(1, n - 1)
        root.rotation_euler = (0.0, 0.0, math.radians(float(p["yawDeg"][0]) + (float(p["yawDeg"][1]) - float(p["yawDeg"][0])) * _ease_out(u)))
        root.keyframe_insert("rotation_euler", frame=k + 1)


def streaks(job):
    sc, n = _scene(job, dof=job["streaks"]["fstop"])
    p = job["streaks"]
    rng = random.Random(int(job["seed"]))
    ops = []
    mats = []
    for i, c in enumerate(p["colours"]):
        m, op = _glow_mat(f"s{i}", c, p["strength"])
        mats.append(m)
        ops.append(op)
    ang = math.radians(float(p["angleDeg"]))
    dx, dz = math.cos(ang), math.sin(ang)
    hh = 0.5 * int(job["height"]) / int(job["width"])
    for i in range(int(p["count"])):
        bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=1.0, depth=1.0)
        ob = bpy.context.active_object
        ob.data.materials.append(mats[i % len(mats)])
        depth = rng.uniform(-0.6, 1.6)  # y: near streaks blur in front, far ones behind the focus plane
        far = (DIST + depth) / DIST
        ln = float(p["length"]) * rng.uniform(0.5, 1.2) * far
        rad = float(p["width"]) * rng.uniform(0.6, 1.4) * far
        ob.scale = (rad, rad, ln)
        ob.rotation_euler = (0.0, math.pi / 2 - ang, 0.0)
        off = rng.uniform(-hh, hh) * far
        t0 = rng.uniform(0.0, 0.45)
        span = (1.6 + ln) * far
        for k in range(n):
            u = (k / max(1, n - 1) - t0) / float(p["crossShare"])
            s = -span / 2 + span * u
            ob.location = (dx * s - dz * off, depth, dz * s + dx * off)
            ob.keyframe_insert("location", frame=k + 1)
    _key_opacity(ops, n, 0.1, p["fadeOut"])
    _finish(sc, job)


def chevrons(job):
    sc, n = _scene(job)
    p = job["chevrons"]
    _area(sc, "key", (1.2, -2.0, 1.6), p["keyLight"])
    _area(sc, "rim", (-1.4, 1.0, 1.0), p["rimLight"])
    mat, op = _metal_mat("gold", p["colour"], 1.0, p["roughness"], p["emission"], p["emitStrength"])
    w, t, hgt = float(p["w"]), float(p["thick"]), float(p["h"])
    pts = [(-w / 2, 0.0), (0.0, hgt), (w / 2, 0.0), (w / 2 - t, 0.0), (0.0, hgt - t * 1.2), (-w / 2 + t, 0.0)]
    gap = float(p["gap"])
    cnt = int(p["count"])
    each = max(2, int(round(n * float(p["inShare"]) / cnt)))
    root = bpy.data.objects.new("root", None)
    sc.collection.objects.link(root)
    for i in range(cnt):
        ob, cu = _curve_obj(sc, f"chev{i}", pts, True, float(p["bevel"]), mat, extrude=float(p["extrude"]), fill=True)
        ob.parent = root
        z_end = -((cnt - 1) * gap) / 2 + (cnt - 1 - i) * gap - hgt / 2
        d0 = i * each
        for k in range(n):
            u = _ease_back((k - d0) / each) if k >= d0 else 0.0
            ob.location = (0.0, 0.0, z_end + (1.0 - u) * 0.6)
            s = max(1e-4, min(1.0, u * 1.0)) if k >= d0 else 1e-4
            ob.scale = (s, s, s)
            ob.keyframe_insert("location", frame=k + 1)
            ob.keyframe_insert("scale", frame=k + 1)
    for k in range(n):
        u = k / max(1, n - 1)
        root.rotation_euler = (math.radians(8.0), 0.0, math.radians(float(p["swayDeg"]) * math.sin(u * math.pi * 1.5)))
        root.keyframe_insert("rotation_euler", frame=k + 1)
    _key_opacity([op], n, 0.02, 0.0, hold=True)
    _finish(sc, job)


def emblem(job):
    sc, n = _scene(job)
    p = job["emblem"]
    _area(sc, "key", (1.2, -2.0, 1.4), p["keyLight"])
    sweep = _area(sc, "sweep", (-2.0, -1.5, 0.5), p["sweepLight"], 1.0)
    body, op = _metal_mat("body", p["bodyColour"], 0.9, 0.25, p["accent"], 0.0)
    rim, op2 = _glow_mat("rim", p["accent"], p["rimStrength"])
    gold, op3 = _metal_mat("mono", p["textColour"], 1.0, 0.15, p["textColour"], p["textGlow"])
    r = float(p["radius"])
    root = bpy.data.objects.new("root", None)
    sc.collection.objects.link(root)
    bpy.ops.mesh.primitive_cylinder_add(vertices=6, radius=r, depth=float(p["depth"]))
    hexo = bpy.context.active_object
    hexo.rotation_euler = (math.radians(90.0), math.radians(30.0), 0.0)
    hexo.data.materials.append(body)
    bev = hexo.modifiers.new("bevel", "BEVEL")
    bev.width, bev.segments = 0.012, 3
    hexo.parent = root
    ring_pts = [(r * 1.04 * math.cos(math.radians(30 + 60 * i)), r * 1.04 * math.sin(math.radians(30 + 60 * i))) for i in range(6)]
    ro, _ = _curve_obj(sc, "rim", ring_pts, True, float(p["rimLine"]), rim)
    ro.location = (0.0, -float(p["depth"]) / 2 - 0.004, 0.0)
    ro.parent = root
    cu = bpy.data.curves.new("mono", "FONT")
    cu.body = str(job["text"])[:3]
    cu.font = bpy.data.fonts.load(job["font"])
    cu.align_x, cu.align_y = "CENTER", "CENTER"
    cu.size = r * float(p["textSize"])
    cu.extrude = float(p["textExtrude"])
    cu.bevel_depth = 0.004
    cu.materials.append(gold)
    tx = bpy.data.objects.new("mono", cu)
    tx.rotation_euler = (math.radians(90.0), 0.0, 0.0)
    tx.location = (0.0, -float(p["depth"]) / 2 - float(p["textExtrude"]) - 0.003, 0.0)
    sc.collection.objects.link(tx)
    tx.parent = root
    bpy.context.view_layer.update()
    pts = [tx.matrix_world @ Vector(c) for c in tx.bound_box]
    tx.location.z -= (max(q.z for q in pts) + min(q.z for q in pts)) / 2
    in_f = max(1, int(round(n * float(p["inShare"]))))
    for k in range(n):
        u = _ease_back((k + 1) / in_f, 1.2)
        root.rotation_euler = (0.0, 0.0, math.radians(float(p["spinDeg"])) * (1.0 - u))
        s = 0.4 + 0.6 * min(1.2, u)
        root.scale = (s, s, s)
        root.keyframe_insert("rotation_euler", frame=k + 1)
        root.keyframe_insert("scale", frame=k + 1)
        v = k / max(1, n - 1)
        sweep.location = (-2.0 + 4.0 * v, -1.5, 0.5)
        sweep.keyframe_insert("location", frame=k + 1)
    _key_opacity([op, op2, op3], n, 0.05, 0.0, hold=True)
    _finish(sc, job)


# ------------------------------------------------------------------------------------------------ shared
def _fcurves(act):
    """Blender 4.4+ layered actions keep F-curves in layers/strips/channelbags; older ones on the action."""
    if hasattr(act, "fcurves") and len(getattr(act, "fcurves", [])):
        return list(act.fcurves)
    out = []
    for layer in getattr(act, "layers", []):
        for strip in layer.strips:
            for bag in getattr(strip, "channelbags", []):
                out += list(bag.fcurves)
    return out


def _linear(sc):
    """Every keyframe linear (per-frame keys: the motion is in the values)."""
    owners = list(sc.objects) + list(bpy.data.materials) + list(bpy.data.curves)
    acts = []
    for o in owners:
        ad = getattr(o, "animation_data", None)
        if ad and ad.action:
            acts.append(ad.action)
        nt = getattr(o, "node_tree", None)
        if nt is not None and nt.animation_data and nt.animation_data.action:
            acts.append(nt.animation_data.action)
    for act in acts:
        for fc in _fcurves(act):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"


def _finish(sc, job):
    _linear(sc)
    sc.render.filepath = os.path.join(job["out"], "f_####")
    bpy.ops.render.render(animation=True)


KINDS = {"ring": ring, "shards": shards, "hud": hud, "holoframe": holoframe, "streaks": streaks, "chevrons": chevrons,
         "emblem": emblem}

if __name__ == "__main__":
    with open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8") as fh:
        job = json.load(fh)
    KINDS[job["kind"]](job)
