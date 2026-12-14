"""Blender-only metric material calibration, independent of the production store."""
import json
import math
import os
from pathlib import Path

import bpy
from mathutils import Vector


output = Path(os.environ["AH_STAGE"]).resolve(strict=True)
if output.parent != Path("D:/MediaManager/Design/After Hours/Calibration") or any(output.glob("*.blend")):
    raise RuntimeError("Unexpected or occupied calibration stage")
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.unit_settings.scale_length = 1
scene.render.engine = "CYCLES"
scene.cycles.device = "CPU"
scene.cycles.samples = 12
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 4
scene.render.threads_mode = "FIXED"
scene.render.threads = 6
scene.render.resolution_x = 1600
scene.render.resolution_y = 900
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = "PNG"
scene.view_settings.view_transform = "AgX"
scene.world = bpy.data.worlds.new("Neutral studio")
scene.world.color = (0.22, 0.23, 0.24)
scene.render.filepath = str(output / "Proof.png")


def linear(value):
    n = value / 255
    return n / 12.92 if n <= 0.04045 else ((n + 0.055) / 1.055) ** 2.4


def finish(name, color, rough, metal=0):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    shader = mat.node_tree.nodes.get("Principled BSDF")
    rgba = tuple(linear(c) for c in bytes.fromhex(color)) + (1,)
    mat.diffuse_color = rgba
    shader.inputs["Base Color"].default_value = rgba
    shader.inputs["Roughness"].default_value = rough
    shader.inputs["Metallic"].default_value = metal
    mat.use_fake_user = True
    return mat


def aim(ob, target):
    ob.rotation_euler = (Vector(target) - ob.location).to_track_quat("-Z", "Y").to_euler()


def strip(name, pos, target, width, height, power, color):
    lamp = bpy.data.lights.new(name, "AREA")
    lamp.shape = "RECTANGLE"
    lamp.size, lamp.size_y = width, height
    lamp.energy, lamp.color = power, color
    ob = bpy.data.objects.new(name, lamp)
    scene.collection.objects.link(ob)
    ob.location = pos
    aim(ob, target)


def label(value, x, y, size, mat):
    data = bpy.data.curves.new(value, "FONT")
    data.body = value
    data.align_x = "CENTER"
    data.size = size
    data.space_character = 1.13
    ob = bpy.data.objects.new(value, data)
    scene.collection.objects.link(ob)
    ob.location = (x, y, 0.0002)
    ob.data.materials.append(mat)


base = finish("Test base", "232526", 0.72)
ink = finish("Test type", "F0E9D7", 0.65)
accent = finish("Test accent", "FFCA39", 0.51)
bpy.ops.mesh.primitive_plane_add(size=4)
bpy.context.object.data.materials.append(base)
label("A F T E R    H O U R S     /     M A T E R I A L    T E S T     0 1", 0, 0.252, 0.021, accent)
label("METRIC      /      112 MM      /      ROUGHNESS   +   METALNESS", 0, -0.266, 0.012, ink)
balls = []
for i, (name, color, rough, metal) in enumerate(json.loads(os.environ["AH_TESTS"])):
    x = (i % 5 - 2) * 0.198
    y = 0.135 - (i // 5) * 0.232
    mat = finish(name, color, rough, metal)
    bpy.ops.mesh.primitive_uv_sphere_add(segments=48, ring_count=24, radius=0.056, location=(x, y, 0.056))
    ob = bpy.context.object
    ob.name = "Test_" + str(i)
    ob.data.materials.append(mat)
    for face in ob.data.polygons:
        face.use_smooth = True
    balls.append(ob)
    label(name.upper(), x, y - 0.091, 0.014, ink)
    label(f"{rough:.2f}    /    {metal:.2f}", x, y - 0.109, 0.011, accent)

strip("Key", (-0.32, 0.45, 0.74), (0, 0, 0), 0.90, 0.19, 13, (1, 0.91, 0.81))
strip("Fill", (0.55, -0.23, 0.52), (0, 0, 0), 0.22, 0.55, 6, (0.72, 0.84, 1))
strip("Rim", (0.02, 0.68, 0.11), (0, 0, 0), 1.0, 0.035, 3, (1, 1, 1))
bpy.ops.object.camera_add(location=(0, -0.26, 1.48))
camera = bpy.context.object
camera.data.type = "ORTHO"
camera.data.ortho_scale = 1.08
aim(camera, (0, 0, 0))
scene.camera = camera
bpy.ops.object.select_all(action="DESELECT")
for ob in balls:
    ob.select_set(True)
bpy.context.view_layer.objects.active = balls[0]
bpy.context.preferences.filepaths.save_version = 0
bpy.ops.wm.save_as_mainfile(filepath=str(output / "Calibration.blend"))
bpy.ops.export_scene.gltf(filepath=str(output / "Calibration.glb"), export_format="GLB",
                          use_selection=True, export_yup=True, export_texcoords=True,
                          export_materials="EXPORT", export_normals=True)
bpy.ops.render.render(write_still=True)
