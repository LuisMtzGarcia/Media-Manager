"""Bake diffuse light from the packed After Hours stage without changing the source."""
import os
import sys
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from bake_filter import EDGE_PAD, assert_disjoint, filter_atlas

out = Path(os.environ["AH_STAGE"]).resolve(strict=True)
if out.parent != Path("D:/MediaManager/Design/After Hours/Aisles") or any(
    p.name != "Temp" for p in out.iterdir()
):
    raise RuntimeError("Expected a fresh lighting stage")
scene = bpy.context.scene
shop = [o for o in scene.objects if o.type in ("MESH", "EMPTY") and not o.hide_render]
# The static store kit uses independent rectangular faces. Exclude moving pockets,
# glass, emitters, metal trims, molded cases and all exterior batches.
groups = {"Structure", "Feature", "Shopfront", "Gondolas", "Sidewall", "Arrivals",
          "Long boxes", "Collector wall", "Manga", "Spinner", "Checkout"}
def receives(ob):
    group = ob.name.partition("_")[0]
    if group not in groups or ob.type != "MESH":
        return False
    finish = ob.data.materials[0].name
    if finish in {"Fluorescent", "Ice", "RubyLamp", "Amber", "StreetInk", "Window",
                  "Aluminium", "Steel", "Seal", "DVDshell", "Recess", "VideoLabels", "Saddle"}:
        return False
    if group == "Structure" and finish in {"Bone", "Graphite"}:
        return False
    if group in {"Gondolas", "Sidewall", "Arrivals"} and finish in {"Ink", "Honey"}:
        return False
    return all(len(p.vertices) == 4 for p in ob.data.polygons)

receivers = [o for o in shop if receives(o)]
assert groups == {o.name.partition("_")[0] for o in receivers}
receivers.sort(key=lambda o: o.name != "Structure_Pile")

# These batches contain rectangular quads with independent print UVs. Put their
# second UVs in padded rows. Keep the large carpet island contiguous.
size = 2304
pad = 4
rects = []
for ob in receivers:
    mesh = ob.data
    uv = mesh.uv_layers.new(name="Irradiance", do_init=False)
    for face in mesh.polygons:
        assert len(face.vertices) == 4, (ob.name, len(face.vertices))
        finish = mesh.materials[0].name
        floor = finish in {"Pile", "Tile"}
        if floor and face.normal.z < .99:
            continue
        if finish == "Acoustic" and face.normal.z > -.99:
            continue
        if ob.name == "Structure_Plaster" and face.normal.dot(Vector((4,0,1.6)) - face.center) <= 0:
            continue
        a, b, _, d = [mesh.vertices[i].co for i in face.vertices]
        density = {"Pile":62, "Tile":62, "Acoustic":33, "Plaster":38,
                   "Covers":48, "Sleeve":48, "Signs":38}.get(finish, 26)
        w, h = [max(3, round((p-a).length*density)) for p in (b,d)]
        loops = list(face.loop_indices)
        if w > h:
            w, h = h, w
            loops = loops[1:] + loops[:1]
        rects.append((h, w, uv, loops, ob.name))

# Place each island at the lowest free run of columns. Keep UV0 for prints.
rects.sort(key=lambda r: (-r[0], -r[1]))
skyline = np.zeros(size, dtype=np.int32)
regions = {}
charts = []
print("AH required", sum((w+2*pad)*(h+2*pad) for h,w,*_ in rects), flush=True)
assert pad >= EDGE_PAD
for h, w, uv, loops, name in rects:
    runs = np.lib.stride_tricks.sliding_window_view(skyline, w+2*pad).max(axis=1)
    x = int(runs.argmin())
    y = int(runs[x])
    assert 0 <= x and x+w+2*pad <= size and y+h+2*pad <= size, (name,x,y,w,h)
    skyline[x:x+w+2*pad] = y+h+2*pad
    if name in ("Structure_Pile", "Structure_Tile"):
        regions[name] = (x+pad,y+pad,w,h)
    charts.append((x+pad, y+pad, w, h, name))
    for j, (u,v) in zip(loops, ((0,0),(w,0),(w,h),(0,h))):
        uv.data[j].uv = ((x+pad+u)/size, (y+pad+v)/size)
# Every island owns a disjoint padded block so filtering and edge extension
# can never touch another chart.
assert len(charts) == len(rects)
assert_disjoint(charts, size)
assert_disjoint([(x-pad, y-pad, w+2*pad, h+2*pad) for x,y,w,h,_ in charts], size)
print("AH packed", len(rects), "islands", skyline.max(), len(receivers), "batches", flush=True)

def select(objects):
    bpy.ops.object.select_all(action="DESELECT")
    for ob in objects:
        ob.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]

select(shop)
bpy.ops.export_scene.gltf(filepath=str(out/"Shop.glb"), export_format="GLB",
    export_apply=True, use_selection=True, export_yup=True, export_texcoords=True,
    export_materials="EXPORT", export_normals=True)
print("AH exported", len(shop), flush=True)

# Late evening through glass, plus warm spill from the arcade bulbs and sign.
# These bake-only sources stay out of the exported scene.
def area(position, aim, width, height, watts, rgb):
    light = bpy.data.lights.new("Window bounce", "AREA")
    light.shape = "RECTANGLE"
    light.size, light.size_y = width, height
    light.energy, light.color = watts, rgb
    lamp = bpy.data.objects.new(light.name, light)
    scene.collection.objects.link(lamp)
    lamp.location = position
    lamp.rotation_euler = (Vector(aim)-Vector(position)).to_track_quat("-Z","Y").to_euler()

for ob in shop:
    if ob.name.startswith("Passing_"):
        ob.hide_render = True
for ob in scene.objects:
    if ob.type == "LIGHT" and ob.location.y < -4:
        ob.data.energy *= .32
area((-1.8,-7.9,2.5), (0,-3.8,0), 3.6, 1.1, 285, (.15,.42,1))
area((2.5,-7.4,2.6), (2,-4,0), 1.2, .65, 95, (1,.48,.21))
area((1.5,-5.73,1.86), (1.5,-5,0), 1.1, .14, 16, (1,.042,.018))
area((8.8,-7.7,2.4), (8,-3.6,0), 4.8, 1.3, 325, (.15,.41,1))
area((6.5,-5.73,1.86), (6.5,-5,0), 1.1, .14, 19, (.055,.55,1))

# Join only in memory after export for a single bake, keeping original materials
# for bounce. The source .blend and the runtime material and pick groups stay intact.
select(receivers)
bpy.ops.object.join()
target = bpy.context.object
img = bpy.data.images.new("Diffuse", width=size, height=size, alpha=False, float_buffer=True)
for m in target.data.materials:
    tree = m.node_tree
    node = tree.nodes.new("ShaderNodeTexImage")
    node.image = img
    tree.nodes.active = node
def configure_device():
    if os.environ.get("AH_BAKE_DEVICE", "").strip().upper() != "OPTIX":
        scene.cycles.device = "CPU"
        return "CPU"
    prefs = None
    try:
        addon = bpy.context.preferences.addons.get("cycles")
        if addon is None:
            raise RuntimeError("Cycles preferences unavailable")
        prefs = addon.preferences
        prefs.compute_device_type = "OPTIX"
        prefs.get_devices()
        devices = list(prefs.devices)
        optix = [device for device in devices if device.type == "OPTIX"]
        if not optix:
            raise RuntimeError("No OPTIX devices installed")
        for device in devices:
            device.use = False
        for device in optix:
            device.use = True
        scene.cycles.device = "GPU"
        return "OPTIX " + ", ".join(device.name for device in optix)
    except Exception as error:
        if prefs is not None:
            try:
                prefs.compute_device_type = "NONE"
                for device in prefs.devices:
                    device.use = device.type == "CPU"
            except Exception:
                pass
        scene.cycles.device = "CPU"
        return "CPU (OPTIX fallback: %s)" % error

scene.cycles.samples = 256
scene.cycles.max_bounces = 4
scene.cycles.seed = 1998
scene.render.bake.use_pass_direct = True
scene.render.bake.use_pass_indirect = True
scene.render.bake.use_pass_color = False
scene.render.bake.margin_type = "EXTEND"
scene.render.bake.margin = pad-1
print("AH device", configure_device(), flush=True)
bpy.ops.object.bake(type="DIFFUSE", uv_layer="Irradiance")
pixels = np.empty(size*size*4, dtype=np.float32)
img.pixels.foreach_get(pixels)
rgb = pixels.reshape(size,size,4)[:,:,:3]
assert np.isfinite(rgb).all()
# Keep the unfiltered 256-sample bake for recovery before filtering.
with (out/"Raw.rgb").open("xb") as f:
    rgb[::-1].astype("<f4").tofile(f)
filtered = filter_atlas(rgb, charts)
assert filtered.shape == rgb.shape and np.isfinite(filtered).all()
assert len(regions) == 2
for key, (x,y,w,h) in regions.items():
    region = filtered[y:y+h,x:x+w]
    samples = region[region.max(axis=2) > .001]
    assert len(samples) > 20000
    print("AH", key, np.percentile(samples,[10,50,90,99],axis=0).round(3).tolist(), flush=True)
# Store filtered linear samples for range encoding during packaging.
with (out/"Diffuse.rgb").open("xb") as f:
    filtered[::-1].astype("<f4").tofile(f)

# Lighting-independent ambient occlusion on the same packed charts. Cycles
# reads the World AO distance and ignores every light in the scene; this data
# is scalar, encoded as linear floats like the diffuse pass.
if hasattr(scene.world, "light_settings"):
    scene.world.light_settings.distance = float(os.environ.get("AH_AO_DISTANCE", "0.85"))
    if hasattr(scene.world.light_settings, "ao_factor"):
        scene.world.light_settings.ao_factor = 1.0
img_ao = bpy.data.images.new("Occlusion", width=size, height=size, alpha=False, float_buffer=True)
for m in target.data.materials:
    tree = m.node_tree
    node = tree.nodes.new("ShaderNodeTexImage")
    node.image = img_ao
    node.location = (-240, -520)
    tree.nodes.active = node
scene.cycles.samples = int(os.environ.get("AH_AO_SAMPLES", "64"))
scene.render.bake.use_pass_direct = False
scene.render.bake.use_pass_indirect = False
scene.render.bake.use_pass_color = False
print("AH AO device", "CPU" if scene.cycles.device == "CPU" else scene.cycles.device, flush=True)
bpy.ops.object.bake(type="AO", uv_layer="Irradiance")
ao = np.empty(size*size*4, dtype=np.float32)
img_ao.pixels.foreach_get(ao)
aor = ao.reshape(size,size,4)[:,:,:3]
assert np.isfinite(aor).all()
print("AH AO", float(aor.min()), float(aor.max()), float(aor.mean()), flush=True)
with (out/"AO.rgb").open("xb") as f:
    aor[::-1].astype("<f4").tofile(f)
