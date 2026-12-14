# SPDX-License-Identifier: GPL-3.0-or-later
"""D476 track D: one BeatDrop title line as real 3D text, rendered by Blender in background mode.

Run by services/clip/beatdrop_title3d.py only:
    blender -b --factory-startup -noaudio --python-exit-code 1 -P title3d.py -- <job.json>
(D534: the file holds one job or {"jobs": [...]}, rendered one after the other in the same process; run_jobs.)
The job file (JSON, written by beatdrop_title3d.job_for) holds every value; nothing here is built from strings of
Python. Output: <out>/f_0001.png ... one straight-alpha RGBA PNG per output frame (transparent film), text centred
in the frame, with Eevee motion blur. The text is an extruded, bevelled FONT curve with a Principled BSDF look and a
sky/ground gradient world for reflections (the world itself is not drawn). The camera orbits the text centre
(azimuth, elevation, distance eased from start to end over the line) and the text slams in (scale pop -> 1 and a
small settle turn over inFrames). The camera distance is fitted so the text, at its biggest, stays inside
widthOfFrame x heightOfFrame of the frame (9:16 included).
"""

import json
import math
import os
import sys

import bpy
from mathutils import Vector


def _ease_out(x):
    x = min(max(x, 0.0), 1.0)
    return 1.0 - (1.0 - x) ** 3


def _ease_in_out(x):
    x = min(max(x, 0.0), 1.0)
    return x * x * (3.0 - 2.0 * x)


def _rgba(c):
    return (float(c[0]), float(c[1]), float(c[2]), 1.0)


def _set_input(node, names, value):
    for n in names:
        if n in node.inputs:
            node.inputs[n].default_value = value
            return True
    return False


def main(job):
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
    sc.render.use_motion_blur = float(job["shutter"]) > 0
    if sc.render.use_motion_blur:
        sc.render.motion_blur_shutter = float(job["shutter"])
    if hasattr(sc, "eevee"):
        sc.eevee.taa_render_samples = int(job["samples"])
    try:
        sc.view_settings.view_transform = job["viewTransform"]
    except TypeError:
        pass
    sc.render.threads_mode = "FIXED"
    sc.render.threads = int(job.get("threads") or 4)

    g = job["geometry"]
    cu = bpy.data.curves.new("title", "FONT")
    cu.body = job["text"]
    cu.font = bpy.data.fonts.load(job["font"])
    cu.align_x, cu.align_y = "CENTER", "CENTER"
    cu.size = 1.0
    cu.extrude = float(g["extrude"])
    cu.bevel_depth = float(g["bevel"])
    cu.bevel_resolution = int(g["bevelResolution"])
    cu.space_character = float(g["spacing"])
    cu.space_word = float(g.get("wordSpacing", 1.0))
    txt = bpy.data.objects.new("title", cu)
    sc.collection.objects.link(txt)
    txt.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # stands up, faces -Y
    ob = bpy.data.objects.new("pivot", None)  # scale and settle turn about the text's visual centre
    sc.collection.objects.link(ob)
    txt.parent = ob

    m = job["material"]
    mat = bpy.data.materials.new("look")
    mat.use_nodes = True
    b = mat.node_tree.nodes["Principled BSDF"]
    # darker extrude sides (track D contrast): the face (object normal along the text's own z) gets the base
    # colour and the emission, the extrude and bevel sides fade to the side colour with no emission
    mt = mat.node_tree
    geo = mt.nodes.new("ShaderNodeNewGeometry")
    vt = mt.nodes.new("ShaderNodeVectorTransform")
    vt.vector_type, vt.convert_from, vt.convert_to = "NORMAL", "WORLD", "OBJECT"
    sep_n = mt.nodes.new("ShaderNodeSeparateXYZ")
    absz = mt.nodes.new("ShaderNodeMath")
    absz.operation = "ABSOLUTE"
    mt.links.new(geo.outputs["Normal"], vt.inputs["Vector"])
    mt.links.new(vt.outputs["Vector"], sep_n.inputs[0])
    mt.links.new(sep_n.outputs["Z"], absz.inputs[0])
    face = mt.nodes.new("ShaderNodeValToRGB")
    fe = face.color_ramp.elements
    fe[0].position, fe[0].color = 0.35, _rgba(m.get("side", m["base"]))
    fe[1].position, fe[1].color = 0.85, _rgba(m["base"])
    mt.links.new(absz.outputs[0], face.inputs["Fac"])
    mt.links.new(face.outputs["Color"], b.inputs["Base Color"])
    face_k = mt.nodes.new("ShaderNodeMath")  # (|z| - 0.35) / 0.5 clamped: 0 on the sides, 1 on the face
    face_k.operation, face_k.use_clamp = "MULTIPLY_ADD", True
    mt.links.new(absz.outputs[0], face_k.inputs[0])
    face_k.inputs[1].default_value, face_k.inputs[2].default_value = 2.0, -0.7
    emit_k = mt.nodes.new("ShaderNodeMath")
    emit_k.operation = "MULTIPLY"
    mt.links.new(face_k.outputs[0], emit_k.inputs[0])
    emit_k.inputs[1].default_value = float(m["emissionStrength"])
    _set_input(b, ("Metallic",), float(m["metallic"]))
    _set_input(b, ("Roughness",), float(m["roughness"]))
    _set_input(b, ("Emission Color", "Emission"), _rgba(m["emission"]))
    mt.links.new(emit_k.outputs[0], b.inputs["Emission Strength"])
    # coat and white specular on the face only: on the sides they mirror the bright sky and undo the dark colour
    for names, v in ((("Coat Weight", "Clearcoat"), float(m.get("coat", 0.0))),
                     (("Specular IOR Level", "Specular"), 0.5)):
        mul = mt.nodes.new("ShaderNodeMath")
        mul.operation = "MULTIPLY"
        mt.links.new(face_k.outputs[0], mul.inputs[0])
        mul.inputs[1].default_value = v
        for name in names:
            if name in b.inputs:
                mt.links.new(mul.outputs[0], b.inputs[name])
                break
    cu.materials.append(mat)

    # a sky/ground gradient for the reflections (film is transparent: never drawn itself)
    wd = job["world"]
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

    lt = job["lights"]
    for name, loc, energy in (("key", (3.0, -4.0, 4.0), lt["key"]), ("rim", (-4.0, 3.0, 2.0), lt["rim"])):
        if float(energy) <= 0:
            continue
        L = bpy.data.lights.new(name, "AREA")
        L.energy, L.size = float(energy), 5.0
        lo = bpy.data.objects.new(name, L)
        lo.location = loc
        sc.collection.objects.link(lo)
        tr = lo.constraints.new("TRACK_TO")
        tr.target = txt
        tr.track_axis, tr.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

    # the visual centre on the pivot (the origin), then the fitted camera distance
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
    pop = float(job["entrance"]["pop"])
    scale = float(f["scale"])
    d_fit = max(pop * tw / (2.0 * float(f["widthOfFrame"]) * tan_h),
                pop * th * w / (2.0 * float(f["heightOfFrame"]) * tan_h * h)) / scale
    cam = bpy.data.objects.new("cam", cam_d)
    sc.collection.objects.link(cam)
    sc.camera = cam
    target = bpy.data.objects.new("target", None)
    sc.collection.objects.link(target)
    tr = cam.constraints.new("TRACK_TO")
    tr.target = target
    tr.track_axis, tr.up_axis = "TRACK_NEGATIVE_Z", "UP_Y"

    e = job["entrance"]
    in_f = max(1, int(e["inFrames"]))
    settle = math.radians(float(e["settleDeg"]))
    for k in range(n):
        fr = k + 1
        u = _ease_in_out(k / max(1, n - 1))
        az = math.radians(c["azimuthDeg"][0] + (c["azimuthDeg"][1] - c["azimuthDeg"][0]) * u)
        el = math.radians(c["elevationDeg"][0] + (c["elevationDeg"][1] - c["elevationDeg"][0]) * u)
        d = d_fit * (c["distance"][0] + (c["distance"][1] - c["distance"][0]) * u)
        cam.location = (d * math.sin(az) * math.cos(el), -d * math.cos(az) * math.cos(el), d * math.sin(el))
        cam.keyframe_insert("location", frame=fr)
        p = _ease_out(k / in_f)
        s = pop + (1.0 - pop) * p
        ob.scale = (s, s, s)
        ob.rotation_euler = (0.0, 0.0, settle * (1.0 - p))
        ob.keyframe_insert("scale", frame=fr)
        ob.keyframe_insert("rotation_euler", frame=fr)
    for a in (cam.animation_data, ob.animation_data):
        act = a.action if a else None
        if act is None:
            continue
        for fc in _fcurves(act):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"

    sc.render.filepath = os.path.join(job["out"], "f_####")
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


RENDERED = "rendered.json"  # D534: written into a job's out folder once all its frames are rendered


def gpu_line():
    """D534: which GPU Blender drew with (Eevee renders through OpenGL/Vulkan on the GPU the system gives it), read
    after a render so the GPU context exists. One line for the caller's log; '?' when it cannot be read."""
    try:
        import gpu  # noqa: PLC0415
        p = gpu.platform
        be = p.backend_type_get() if hasattr(p, "backend_type_get") else "?"
        return f"{p.vendor_get()} | {p.renderer_get()} | {be}"
    except Exception as e:  # noqa: BLE001 - evidence only
        return f"? ({type(e).__name__})"


def run_jobs(doc):
    """D534: one job (a dict, as before) or {"jobs": [...]}: every title line of a cut (and the V cut's) in one
    Blender process instead of one process per line. Each job starts from factory settings (main), so the result of
    a job is the same as in a process of its own. A marker file per finished job lets the caller keep the finished
    ones when a later one fails or the run is stopped."""
    jobs = doc["jobs"] if isinstance(doc, dict) and "jobs" in doc else [doc]
    for i, job in enumerate(jobs):
        main(job)
        with open(os.path.join(job["out"], RENDERED), "w", encoding="utf-8") as fh:
            json.dump({"frames": int(job["frames"])}, fh)
        if i == 0:
            print("ujwalam-gpu: " + gpu_line(), flush=True)


if __name__ == "__main__":
    with open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8") as fh:
        run_jobs(json.load(fh))
