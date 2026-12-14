# SPDX-License-Identifier: GPL-3.0-or-later
"""D479: BeatDrop kill effects rendered by Blender in background mode: a spark/ember/debris burst ("particles") or a
soft drifting smoke puff ("smoke"), as straight-alpha RGBA PNG frames on transparent film.

Run by services/clip/beatdrop_killfx.py only:
    blender -b --factory-startup -noaudio --python-exit-code 1 -P killfx.py -- <job.json>
The job file (JSON, written by beatdrop_killfx.job_for) holds every value; nothing here is built from strings of
Python and nothing is loaded from disk (no assets, no add-ons): every shape, material and motion is made here.

Output: <out>/f_0001.png ... one square frame per output frame (size x size px), the effect centred, an orthographic
camera looking along +Y at a box one unit wide (-0.5..0.5 in x and z).

particles: `count` sparks (small emissive spheres, stretched by Eevee motion blur into streaks) start on a ring of
startRadius round the centre (the kill itself stays clear) and fly outwards at a seeded speed and angle, pulled down
by gravity, slowed by drag, shrinking to nothing over their seeded life; `debris` dark chips (lit, not emissive) fly
slower and tumble. One fixed seed per job: the same job renders the same frames.

smoke: a volume (Principled Volume in a cube) whose density is a 4D noise times a soft sphere falloff; the sphere
grows and drifts upwards, the noise evolves (its W), the density fades in then out. Lit by a soft sun from above
(volume shadows), never emissive: it can only darken or grey the picture a little, never flash it.
"""

import json
import math
import os
import random
import sys

import bpy


def _rgba(c, a=1.0):
    return (float(c[0]), float(c[1]), float(c[2]), a)


def _scene(job):
    n = int(job["frames"])
    s = int(job["size"])
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = sc.render.resolution_y = s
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
        sc.view_settings.view_transform = "Standard"
    except TypeError:
        pass
    sc.render.threads_mode = "FIXED"
    sc.render.threads = int(job.get("threads") or 4)
    world = bpy.data.worlds.new("world")
    sc.world = world
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0.05, 0.05, 0.05, 1.0)
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 1.0
    cam_d = bpy.data.cameras.new("cam")
    cam_d.type = "ORTHO"
    cam_d.ortho_scale = 1.0
    cam_d.clip_start, cam_d.clip_end = 0.01, 20.0
    cam = bpy.data.objects.new("cam", cam_d)
    cam.location = (0.0, -5.0, 0.0)
    cam.rotation_euler = (math.radians(90.0), 0.0, 0.0)  # looks along +Y, z up
    sc.collection.objects.link(cam)
    sc.camera = cam
    return sc, n


def _emissive(name, colour, strength):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for nd in list(nt.nodes):
        nt.nodes.remove(nd)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    em.inputs["Color"].default_value = _rgba(colour)
    em.inputs["Strength"].default_value = float(strength)
    nt.links.new(em.outputs[0], out.inputs["Surface"])
    return m


def _diffuse(name, colour, rough=0.8):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = _rgba(colour)
    b.inputs["Roughness"].default_value = float(rough)
    return m


def _sun(sc, energy, angle_deg=(35.0, 0.0, 20.0)):
    L = bpy.data.lights.new("sun", "SUN")
    L.energy = float(energy)
    L.angle = math.radians(20.0)
    lo = bpy.data.objects.new("sun", L)
    lo.rotation_euler = tuple(math.radians(a) for a in angle_deg)
    sc.collection.objects.link(lo)
    return lo


def particles(job):
    sc, n = _scene(job)
    p = job["particles"]
    rng = random.Random(int(job["seed"]))
    fps = float(job["fps"])
    hot = _emissive("hot", p["hotColour"], p["glow"])
    warm = _emissive("warm", p["colour"], p["glow"] * 0.6)
    chip = _diffuse("chip", p["debrisColour"])
    if int(p["debris"]) > 0:
        _sun(sc, 3.0)
    bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=1.0)
    spark_mesh = bpy.context.active_object.data
    bpy.data.objects.remove(bpy.context.active_object)
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    chip_mesh = bpy.context.active_object.data
    bpy.data.objects.remove(bpy.context.active_object)
    spark_mesh.materials.append(warm)  # one slot per mesh; each object links its own material into it
    chip_mesh.materials.append(chip)
    g = float(p["gravity"])
    drag = float(p["drag"])
    items = [("spark", i) for i in range(int(p["count"]))] + [("chip", i) for i in range(int(p["debris"]))]
    for kind, i in items:
        ang = rng.uniform(0.0, 2.0 * math.pi)
        if p.get("upBias", 0.0) > 0:  # more of the burst goes up and sideways than down
            ang = math.atan2(math.sin(ang) + float(p["upBias"]), math.cos(ang))
        r0 = float(p["startRadius"]) * rng.uniform(0.85, 1.15)
        sp = float(p["speed"]) * rng.uniform(0.55, 1.0) * (0.6 if kind == "chip" else 1.0)
        life = max(3, int(round(n * rng.uniform(float(p["lifeMin"]), 1.0))))
        size = float(p["sparkSize"]) * rng.uniform(0.6, 1.2) * (1.8 if kind == "chip" else 1.0)
        mesh = spark_mesh if kind == "spark" else chip_mesh
        ob = bpy.data.objects.new(f"{kind}{i}", mesh)
        sc.collection.objects.link(ob)
        mat = chip if kind == "chip" else (hot if rng.random() < float(p["hotShare"]) else warm)
        # the mesh is shared: its one slot is linked to the object, so each object has its own material
        ob.material_slots[0].link = "OBJECT"
        ob.material_slots[0].material = mat
        x0, z0 = r0 * math.cos(ang), r0 * math.sin(ang)
        vx, vz = sp * math.cos(ang), sp * math.sin(ang)
        y0 = rng.uniform(-0.05, 0.05)
        spin = [rng.uniform(-12.0, 12.0) for _ in range(3)]
        for k in range(n + 1):
            fr = k + 1
            t = k / fps
            # drag: v(t) = v0 e^(-drag t); x(t) = v0 (1 - e^(-drag t)) / drag
            dk = (1.0 - math.exp(-drag * t)) / drag if drag > 0 else t
            ob.location = (x0 + vx * dk, y0, z0 + vz * dk - 0.5 * g * t * t)
            s = size * max(0.0, 1.0 - (k / life) ** 1.5) if k < life else 0.0
            ob.scale = (s, s, s)
            if kind == "chip":
                ob.rotation_euler = tuple(w * t for w in spin)
                ob.keyframe_insert("rotation_euler", frame=fr)
            ob.keyframe_insert("location", frame=fr)
            ob.keyframe_insert("scale", frame=fr)
    _linear(sc)
    _render(sc, job)


def smoke(job):
    sc, n = _scene(job)
    p = job["smoke"]
    rng = random.Random(int(job["seed"]))
    if hasattr(sc, "eevee"):
        ev = sc.eevee
        for k, v in (("volumetric_tile_size", "4"), ("volumetric_samples", int(p["volumeSamples"])),
                     ("use_volumetric_shadows", True), ("volumetric_start", 0.1), ("volumetric_end", 12.0)):
            if hasattr(ev, k):
                try:
                    setattr(ev, k, v)
                except (TypeError, ValueError):
                    pass
    _sun(sc, float(p["light"]), (20.0, 0.0, 30.0))
    bpy.ops.mesh.primitive_cube_add(size=1.0)
    dom = bpy.context.active_object
    dom.name = "smoke"
    dom.scale = (1.0, 0.6, 1.0)
    mat = bpy.data.materials.new("smoke")
    mat.use_nodes = True
    nt = mat.node_tree
    for nd in list(nt.nodes):
        nt.nodes.remove(nd)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    vol = nt.nodes.new("ShaderNodeVolumePrincipled")
    vol.inputs["Color"].default_value = _rgba(p["colour"])
    if "Anisotropy" in vol.inputs:
        vol.inputs["Anisotropy"].default_value = 0.3
    tc = nt.nodes.new("ShaderNodeTexCoord")
    # the puff: centre (cx, cz) and radius move per frame (keyframed node values); density = noise x falloff x fade
    centre = nt.nodes.new("ShaderNodeCombineXYZ")
    sub = nt.nodes.new("ShaderNodeVectorMath")
    sub.operation = "SUBTRACT"
    nt.links.new(tc.outputs["Object"], sub.inputs[0])
    nt.links.new(centre.outputs[0], sub.inputs[1])
    # squash in depth so the puff reads as a flat-ish cloud facing the camera
    sq = nt.nodes.new("ShaderNodeVectorMath")
    sq.operation = "MULTIPLY"
    sq.inputs[1].default_value = (1.0, 1.6, 1.0)
    nt.links.new(sub.outputs[0], sq.inputs[0])
    ln = nt.nodes.new("ShaderNodeVectorMath")
    ln.operation = "LENGTH"
    nt.links.new(sq.outputs[0], ln.inputs[0])
    radius = nt.nodes.new("ShaderNodeValue")
    div = nt.nodes.new("ShaderNodeMath")
    div.operation = "DIVIDE"
    nt.links.new(ln.outputs["Value"], div.inputs[0])
    nt.links.new(radius.outputs[0], div.inputs[1])
    fall = nt.nodes.new("ShaderNodeMapRange")  # 1 inside 0.35 r, 0 at r: a soft edge
    fall.inputs["From Min"].default_value = 0.35
    fall.inputs["From Max"].default_value = 1.0
    fall.inputs["To Min"].default_value = 1.0
    fall.inputs["To Max"].default_value = 0.0
    fall.clamp = True
    nt.links.new(div.outputs[0], fall.inputs["Value"])
    noise = nt.nodes.new("ShaderNodeTexNoise")
    noise.noise_dimensions = "4D"
    noise.inputs["Scale"].default_value = float(p["noiseScale"])
    noise.inputs["Detail"].default_value = 6.0
    noise.inputs["Roughness"].default_value = 0.6
    nt.links.new(sq.outputs[0], noise.inputs["Vector"])
    shape = nt.nodes.new("ShaderNodeMapRange")  # noise 0.35..0.75 -> 0..1: wisps with gaps
    shape.inputs["From Min"].default_value = 0.38
    shape.inputs["From Max"].default_value = 0.75
    shape.clamp = True
    nt.links.new(noise.outputs["Fac"], shape.inputs["Value"])
    m1 = nt.nodes.new("ShaderNodeMath")
    m1.operation = "MULTIPLY"
    nt.links.new(shape.outputs["Result"], m1.inputs[0])
    nt.links.new(fall.outputs["Result"], m1.inputs[1])
    dens = nt.nodes.new("ShaderNodeValue")
    m2 = nt.nodes.new("ShaderNodeMath")
    m2.operation = "MULTIPLY"
    nt.links.new(m1.outputs[0], m2.inputs[0])
    nt.links.new(dens.outputs[0], m2.inputs[1])
    nt.links.new(m2.outputs[0], vol.inputs["Density"])
    nt.links.new(vol.outputs[0], out.inputs["Volume"])
    dom.data.materials.append(mat)
    drift = float(p["drift"])
    side = rng.uniform(-1.0, 1.0) * float(p["sideDrift"])
    r0, r1 = float(p["radiusStart"]), float(p["radiusEnd"])
    w0 = rng.uniform(0.0, 50.0)
    fin = max(1, int(round(n * float(p["fadeIn"]))))
    for k in range(n + 1):
        fr = k + 1
        u = k / max(1, n)
        e = 1.0 - (1.0 - u) ** 2  # ease out: the puff opens fast, then floats
        centre.inputs["X"].default_value = side * e
        centre.inputs["Z"].default_value = -0.12 + drift * e
        centre.inputs["X"].keyframe_insert("default_value", frame=fr)
        centre.inputs["Z"].keyframe_insert("default_value", frame=fr)
        radius.outputs[0].default_value = r0 + (r1 - r0) * e
        radius.outputs[0].keyframe_insert("default_value", frame=fr)
        noise.inputs["W"].default_value = w0 + float(p["evolve"]) * u
        noise.inputs["W"].keyframe_insert("default_value", frame=fr)
        a = min(1.0, k / fin) * (1.0 - max(0.0, (u - 0.45) / 0.55)) ** 1.5
        dens.outputs[0].default_value = float(p["density"]) * a
        dens.outputs[0].keyframe_insert("default_value", frame=fr)
    _linear(sc)
    _render(sc, job)


def _linear(sc):
    """Every keyframe linear (per-frame keys: the motion is in the values)."""
    acts = [ob.animation_data.action for ob in sc.objects if ob.animation_data and ob.animation_data.action]
    for m in bpy.data.materials:
        if m.node_tree and m.node_tree.animation_data and m.node_tree.animation_data.action:
            acts.append(m.node_tree.animation_data.action)
    for act in acts:
        for fc in _fcurves(act):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"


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


def _render(sc, job):
    sc.render.filepath = os.path.join(job["out"], "f_####")
    bpy.ops.render.render(animation=True)


RENDERED = "rendered.json"  # D534: written into a job's out folder once all its frames are rendered


def gpu_line():
    """D534: which GPU Blender drew with, read after a render (the same as blender/title3d.py)."""
    try:
        import gpu  # noqa: PLC0415
        p = gpu.platform
        be = p.backend_type_get() if hasattr(p, "backend_type_get") else "?"
        return f"{p.vendor_get()} | {p.renderer_get()} | {be}"
    except Exception as e:  # noqa: BLE001 - evidence only
        return f"? ({type(e).__name__})"


def run_jobs(doc):
    """D534: one job or {"jobs": [...]} in one Blender process (each scene starts from factory settings, _scene)."""
    jobs = doc["jobs"] if isinstance(doc, dict) and "jobs" in doc else [doc]
    for i, job in enumerate(jobs):
        {"particles": particles, "smoke": smoke}[job["kind"]](job)
        with open(os.path.join(job["out"], RENDERED), "w", encoding="utf-8") as fh:
            json.dump({"frames": int(job["frames"])}, fh)
        if i == 0:
            print("ujwalam-gpu: " + gpu_line(), flush=True)


if __name__ == "__main__":
    with open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8") as fh:
        run_jobs(json.load(fh))
