# SPDX-License-Identifier: GPL-3.0-or-later
"""D514: the reel name as real 3D text (the "3D name looks"), rendered by Blender in background mode on the CPU.

Run by services/clip/reel_name3d.py only (through beatdrop_title3d.render_line):
    blender -b --factory-startup -noaudio --python-exit-code 1 -P name3d.py -- <job.json>
The job file (JSON, written by reel_name3d.job_for) holds every value; nothing here is built from strings of Python and
no look has its own code: a look is data (data/clip/name-looks.json). Output: <out>/f_0001.png ... one straight-alpha
RGBA PNG per render frame (transparent film), the text centred in a box the size of the name on screen.

Engine: Cycles on the CPU only (device CPU, CPU denoiser, persistent data). Eevee and Workbench draw through the GPU,
so they are never used here: the user's studio may be open on the same GPU. Frames: the entrance (inFrames, the text
turns and scales into place, eased) then one rest frame; the compositor (reel_name3d.compose) holds the rest frame,
adds the exit and any 2D effect.

Material (all optional parts, from the look): a face colour and a darker extrude/bevel side colour (object normal z),
metallic, roughness, coat, transmission (glass, with transparent glass film), thin film (iridescence), emission, and
colour layers: a ramp driven by "facing" (Layer Weight), "height" (the text's own height) or "noise" (a noise texture)
that replaces the face colour ("base") or the emission colour ("emission"); an optional noise bump. World: a vertical
ramp of colour stops for the reflections (never drawn itself: transparent film).
"""

import json
import math
import os
import sys

import bpy
from mathutils import Vector


def _ease_out(x, back=0.0):
    x = min(max(x, 0.0), 1.0)
    if back > 0:  # ease-out-back: a small overshoot past the rest pose, then settle
        c = back
        return 1.0 + (c + 1.0) * (x - 1.0) ** 3 + c * (x - 1.0) ** 2
    return 1.0 - (1.0 - x) ** 3


def _rgba(c):
    return (float(c[0]), float(c[1]), float(c[2]), 1.0)


def _set_input(node, names, value):
    for n in names:
        if n in node.inputs:
            node.inputs[n].default_value = value
            return True
    return False


def _input(node, names):
    for n in names:
        if n in node.inputs:
            return node.inputs[n]
    return None


def _ramp(nt, stops):
    r = nt.nodes.new("ShaderNodeValToRGB")
    els = r.color_ramp.elements
    while len(els) < len(stops):
        els.new(0.5)
    for e, (pos, col) in zip(els, stops):
        e.position, e.color = float(pos), _rgba(col)
    return r


def _engine(sc, job):
    sc.render.engine = "CYCLES"
    cy = sc.cycles
    cy.device = "CPU"  # never the GPU: the studio may be using it
    cy.samples = int(job["samples"])
    cy.use_adaptive_sampling = True
    cy.adaptive_threshold = float(job.get("noiseThreshold", 0.05))
    cy.use_denoising = bool(job.get("denoise", True))
    if hasattr(cy, "denoising_use_gpu"):
        cy.denoising_use_gpu = False
    if hasattr(cy, "denoiser"):
        try:
            cy.denoiser = "OPENIMAGEDENOISE"
        except TypeError:
            pass
    b = job.get("bounces") or {}
    cy.max_bounces = int(b.get("total", 6))
    cy.diffuse_bounces = int(b.get("diffuse", 1))
    cy.glossy_bounces = int(b.get("glossy", 3))
    cy.transmission_bounces = int(b.get("transmission", 4))
    cy.transparent_max_bounces = int(b.get("transparent", 4))
    cy.caustics_reflective = cy.caustics_refractive = False
    cy.film_transparent_glass = True
    sc.render.use_persistent_data = True
    sc.render.film_transparent = True
    sc.render.threads_mode = "FIXED"
    sc.render.threads = int(job.get("threads") or 4)


def _material(job):
    m = job["material"]
    mat = bpy.data.materials.new("look")
    mat.use_nodes = True
    nt = mat.node_tree
    b = nt.nodes["Principled BSDF"]
    # face (object normal along the text's own z) vs the extrude and bevel sides
    geo = nt.nodes.new("ShaderNodeNewGeometry")
    vt = nt.nodes.new("ShaderNodeVectorTransform")
    vt.vector_type, vt.convert_from, vt.convert_to = "NORMAL", "WORLD", "OBJECT"
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    absz = nt.nodes.new("ShaderNodeMath")
    absz.operation = "ABSOLUTE"
    nt.links.new(geo.outputs["Normal"], vt.inputs["Vector"])
    nt.links.new(vt.outputs["Vector"], sep.inputs[0])
    nt.links.new(sep.outputs["Z"], absz.inputs[0])
    face_k = nt.nodes.new("ShaderNodeMath")  # 0 on the sides, 1 on the face
    face_k.operation, face_k.use_clamp = "MULTIPLY_ADD", True
    nt.links.new(absz.outputs[0], face_k.inputs[0])
    face_k.inputs[1].default_value, face_k.inputs[2].default_value = 2.0, -0.7

    face_col = None  # a socket giving the face colour, or None for the flat base colour
    emit_col = None
    tc = nt.nodes.new("ShaderNodeTexCoord")
    for ly in m.get("layers") or []:
        kind = ly["input"]
        if kind == "facing":
            lw = nt.nodes.new("ShaderNodeLayerWeight")
            lw.inputs["Blend"].default_value = float(ly.get("blend", 0.5))
            fac = lw.outputs["Facing"]
        elif kind == "height":
            sx = nt.nodes.new("ShaderNodeSeparateXYZ")
            nt.links.new(tc.outputs["Generated"], sx.inputs[0])
            fac = sx.outputs["Y"]  # the text's own height (its curve plane is x, y)
        else:  # noise
            nz = nt.nodes.new("ShaderNodeTexNoise")
            nz.inputs["Scale"].default_value = float(ly.get("scale", 4.0))
            nz.inputs["Detail"].default_value = float(ly.get("detail", 4.0))
            _set_input(nz, ("Roughness",), float(ly.get("roughness", 0.55)))
            _set_input(nz, ("Distortion",), float(ly.get("distortion", 0.0)))
            nt.links.new(tc.outputs["Object"], nz.inputs["Vector"])
            fac = nz.outputs["Fac"]
        r = _ramp(nt, ly["stops"])
        nt.links.new(fac, r.inputs["Fac"])
        if ly.get("to") == "emission":
            emit_col = r.outputs["Color"]
        else:
            face_col = r.outputs["Color"]

    side = nt.nodes.new("ShaderNodeMix")
    side.data_type = "RGBA"
    nt.links.new(face_k.outputs[0], side.inputs["Factor"])
    col_a = next(s for s in side.inputs if s.name == "A" and s.type == "RGBA")
    col_b = next(s for s in side.inputs if s.name == "B" and s.type == "RGBA")
    col_a.default_value = _rgba(m.get("side", m["base"]))  # A: the sides
    if face_col is not None:
        nt.links.new(face_col, col_b)
    else:
        col_b.default_value = _rgba(m["base"])  # B: the face
    nt.links.new(next(s for s in side.outputs if s.type == "RGBA"), b.inputs["Base Color"])

    _set_input(b, ("Metallic",), float(m.get("metallic", 0.0)))
    _set_input(b, ("Roughness",), float(m.get("roughness", 0.3)))
    _set_input(b, ("IOR",), float(m.get("ior", 1.45)))
    _set_input(b, ("Transmission Weight", "Transmission"), float(m.get("transmission", 0.0)))
    if float(m.get("thinFilm", 0.0)) > 0:
        _set_input(b, ("Thin Film Thickness",), float(m["thinFilm"]))
        _set_input(b, ("Thin Film IOR",), float(m.get("thinFilmIor", 1.33)))
    # emission on the face only (the sides stay dark so the letters read in depth)
    emit_k = nt.nodes.new("ShaderNodeMath")
    emit_k.operation = "MULTIPLY"
    nt.links.new(face_k.outputs[0], emit_k.inputs[0])
    emit_k.inputs[1].default_value = float(m.get("emissionStrength", 0.0))
    nt.links.new(emit_k.outputs[0], _input(b, ("Emission Strength",)))
    if emit_col is not None:
        nt.links.new(emit_col, _input(b, ("Emission Color", "Emission")))
    else:
        _set_input(b, ("Emission Color", "Emission"), _rgba(m.get("emission", (0.0, 0.0, 0.0))))
    for names, v in ((("Coat Weight", "Clearcoat"), float(m.get("coat", 0.0))),
                     (("Specular IOR Level", "Specular"), float(m.get("specular", 0.5)))):
        mul = nt.nodes.new("ShaderNodeMath")
        mul.operation = "MULTIPLY"
        nt.links.new(face_k.outputs[0], mul.inputs[0])
        mul.inputs[1].default_value = v
        s = _input(b, names)
        if s is not None:
            nt.links.new(mul.outputs[0], s)
    bump = m.get("bump") or {}
    if float(bump.get("strength", 0.0)) > 0:
        nz = nt.nodes.new("ShaderNodeTexNoise")
        nz.inputs["Scale"].default_value = float(bump.get("scale", 20.0))
        nz.inputs["Detail"].default_value = float(bump.get("detail", 3.0))
        nt.links.new(tc.outputs["Object"], nz.inputs["Vector"])
        bp = nt.nodes.new("ShaderNodeBump")
        bp.inputs["Strength"].default_value = float(bump["strength"])
        bp.inputs["Distance"].default_value = float(bump.get("distance", 0.02))
        nt.links.new(nz.outputs["Fac"], bp.inputs["Height"])
        nt.links.new(bp.outputs["Normal"], b.inputs["Normal"])
    return mat


def _world(sc, job):
    wd = job["world"]
    world = bpy.data.worlds.new("world")
    sc.world = world
    world.use_nodes = True
    nt = world.node_tree
    bg = nt.nodes["Background"]
    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["Generated"], sep.inputs[0])
    r = _ramp(nt, wd["stops"])
    # the world's Generated coordinate is the view direction (-1..1): Z -1 (straight down) .. 1 (up) -> ramp 0..1,
    # so 0.5 is the horizon (what the face of the text reflects back to the camera)
    half = nt.nodes.new("ShaderNodeMath")
    half.operation = "MULTIPLY_ADD"
    nt.links.new(sep.outputs["Z"], half.inputs[0])
    half.inputs[1].default_value = 0.5
    half.inputs[2].default_value = 0.5
    nt.links.new(half.outputs[0], r.inputs["Fac"])
    nt.links.new(r.outputs["Color"], bg.inputs["Color"])
    bg.inputs["Strength"].default_value = float(wd["strength"])


def main(job):
    n = int(job["frames"])
    w, h = int(job["width"]), int(job["height"])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    _engine(sc, job)
    sc.render.resolution_x, sc.render.resolution_y = w, h
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    sc.render.image_settings.color_depth = "8"
    sc.render.image_settings.compression = 15
    sc.render.fps = int(job["fps"])
    sc.frame_start, sc.frame_end = 1, n
    sc.render.use_motion_blur = float(job.get("shutter", 0.0)) > 0
    if sc.render.use_motion_blur:
        sc.render.motion_blur_shutter = float(job["shutter"])
    try:
        sc.view_settings.view_transform = job.get("viewTransform", "Standard")
    except TypeError:
        pass

    g = job["geometry"]
    cu = bpy.data.curves.new("name", "FONT")
    cu.body = job["text"]
    cu.font = bpy.data.fonts.load(job["font"])
    cu.align_x, cu.align_y = "CENTER", "CENTER"
    cu.size = 1.0
    cu.offset = float(g.get("offset", 0.0))  # thickens thin glyphs (a light font) before the extrude
    cu.extrude = float(g["extrude"])
    cu.bevel_depth = float(g["bevel"])
    cu.bevel_resolution = int(g["bevelResolution"])
    cu.space_character = float(g["spacing"])
    cu.space_word = float(g.get("wordSpacing", 1.0))
    txt = bpy.data.objects.new("name", cu)
    sc.collection.objects.link(txt)
    txt.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # stands up, faces -Y
    pivot = bpy.data.objects.new("pivot", None)
    sc.collection.objects.link(pivot)
    txt.parent = pivot
    cu.materials.append(_material(job))
    _world(sc, job)

    lt = job["lights"]
    for name, loc, energy, col in (("key", (3.0, -4.0, 4.0), lt["key"], lt.get("keyColour")),
                                   ("rim", (-4.0, 3.0, 2.0), lt["rim"], lt.get("rimColour"))):
        if float(energy) <= 0:
            continue
        L = bpy.data.lights.new(name, "AREA")
        L.energy, L.size = float(energy), 5.0
        if col:
            L.color = tuple(float(x) for x in col[:3])
        lo = bpy.data.objects.new(name, L)
        lo.location = loc
        sc.collection.objects.link(lo)
        tr = lo.constraints.new("TRACK_TO")
        tr.target = pivot
        tr.track_axis, tr.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

    bpy.context.view_layer.update()
    pts = [txt.matrix_world @ Vector(c) for c in txt.bound_box]
    mid = sum(pts, Vector((0.0, 0.0, 0.0))) / len(pts)
    txt.location = -mid
    bpy.context.view_layer.update()
    pts = [txt.matrix_world @ Vector(c) for c in txt.bound_box]
    tw = max(p.x for p in pts) - min(p.x for p in pts)
    th = max(p.z for p in pts) - min(p.z for p in pts)

    c = job["camera"]
    cam_d = bpy.data.cameras.new("cam")
    cam_d.lens = float(c["lensMm"])
    cam_d.sensor_fit = "HORIZONTAL"
    cam_d.sensor_width = 36.0
    cam_d.clip_start = 0.01
    tan_h = cam_d.sensor_width / (2.0 * cam_d.lens)
    f = job["fit"]
    # at rest the text is at most textWidthPx wide and textHeightPx tall (render px): px per unit = w / (2 d tan_h)
    d = max(tw * w / (2.0 * tan_h * float(f["textWidthPx"])), th * w / (2.0 * tan_h * float(f["textHeightPx"])))
    cam = bpy.data.objects.new("cam", cam_d)
    sc.collection.objects.link(cam)
    sc.camera = cam
    az, el = math.radians(float(c["azimuthDeg"])), math.radians(float(c["elevationDeg"]))
    cam.location = (d * math.sin(az) * math.cos(el), -d * math.cos(az) * math.cos(el), d * math.sin(el))
    aim = bpy.data.objects.new("aim", None)
    sc.collection.objects.link(aim)
    tr = cam.constraints.new("TRACK_TO")
    tr.target = aim
    tr.track_axis, tr.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

    e = job["entrance"]
    in_f = max(1, int(e["inFrames"]))
    pop, back = float(e["pop"]), float(e.get("overshoot", 0.0))
    rot0 = [math.radians(float(e.get(k, 0.0))) for k in ("pitchDeg", "rollDeg", "yawDeg")]
    rise = float(e.get("rise", 0.0)) * th
    for k in range(n):
        p = _ease_out(min(1.0, k / in_f), back)
        s = pop + (1.0 - pop) * p
        pivot.scale = (s, s, s)
        pivot.rotation_euler = tuple(r * (1.0 - p) for r in rot0)
        pivot.location = (0.0, 0.0, -rise * (1.0 - p))
        for prop in ("scale", "rotation_euler", "location"):
            pivot.keyframe_insert(prop, frame=k + 1)
    act = pivot.animation_data.action if pivot.animation_data else None
    if act is not None:
        for fc in _fcurves(act):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"

    # speed (seconds, on 4 CPU threads): the entrance frames move fast, so they render smaller and with fewer samples
    # (the compositor scales them up to the box); the rest frame, which stays on screen, at full size and samples
    mo = job.get("motion") or {}
    sc.render.filepath = os.path.join(job["out"], "f_####")
    if n > 1:
        sc.frame_start, sc.frame_end = 1, n - 1
        sc.render.resolution_percentage = max(10, min(100, int(round(100 * float(mo.get("scale", 1.0))))))
        sc.cycles.samples = int(mo.get("samples", job["samples"]))
        bpy.ops.render.render(animation=True)
    sc.frame_start = sc.frame_end = n
    sc.render.resolution_percentage = 100
    sc.cycles.samples = int(job["samples"])
    bpy.ops.render.render(animation=True)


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


if __name__ == "__main__":
    with open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8") as fh:
        main(json.load(fh))
