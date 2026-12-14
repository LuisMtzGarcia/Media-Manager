"""Metric shop kit. X across, Y into the store, Z up. Facings look toward -Y."""
import bpy, math, os, json, random
from pathlib import Path
from mathutils import Vector, Matrix
from math import sin, cos, pi

out = Path(os.environ["AH_STAGE"]).resolve(strict=True)
if out.parent != Path("D:/MediaManager/Design/After Hours/Aisles") or list(out.glob("*.blend")) or list(out.glob("*.glb")):
    raise RuntimeError("Unexpected or occupied shop stage")
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.unit_settings.scale_length = 1
scene.render.engine = "CYCLES"
scene.cycles.samples = 6
scene.cycles.use_denoising = True
scene.cycles.max_bounces = 3
scene.render.threads_mode = "FIXED"
scene.render.threads = 6
scene.render.resolution_x = 1280
scene.render.resolution_y = 720
scene.render.resolution_percentage = 100
scene.view_settings.view_transform = "AgX"
scene.world = bpy.data.worlds.new("Evening")
scene.world.color = (.12,.14,.21)
bpy.context.preferences.filepaths.save_version = 0
rng = random.Random(1998)
def linear(c):
    return tuple(((n/255+.055)/1.055)**2.4 for n in bytes.fromhex(c))+(1,)
mats = {}
def mat(name, color, rough=.52, metal=0, image=None, light=0):
    m=bpy.data.materials.new(name)
    m.use_nodes=True
    bs=m.node_tree.nodes.get("Principled BSDF")
    for field,value in [("Base Color",linear(color)),("Roughness",rough),("Metallic",metal)]:
        bs.inputs[field].default_value=value
    if light:
        bs.inputs["Emission Color"].default_value=linear(color)
        bs.inputs["Emission Strength"].default_value=light
    if image:
        node=m.node_tree.nodes.new("ShaderNodeTexImage")
        node.image=bpy.data.images.load(str(out/image),check_existing=True)
        node.location=(-460,240)
        m.node_tree.links.new(node.outputs["Color"],bs.inputs["Base Color"])
    mats[name]=m

for name,c,r in [
    ("Cobalt","182E72",.42),("Honey","FFBC22",.34),("Ruby","9E271B",.49),
    ("Bone","E5D9BC",.51),("Plaster","DECAAD",.83),("Graphite","1B1B24",.48),
    ("Ink","101830",.46),("Porcelain","F9F4E2",.43),("Lip","A47A36",.61),
    ("Night","0D1829",.23),("Bakélite","353441",.38),("Ivory","FFF7E4",.32)]:
    mat(name,c,r)
mat("Steel","99A0A7",.34,.58)
mat("Foil","F1F3FC",.18,1)
mat("Fluorescent","FFF4D7",.29,0,None,4.2)
mat("Amber","FFBC61",.28,0,None,2)
mat("Neon","FF4931",.19,0,None,3.2)
for key,rough in [("Pile",.91),("Acoustic",.87),("Tile",.42),("Oak",.5),("Jacket",.77),("Board",.83),("Covers",.39),("Signs",.5)]:
    mat(key,"FFFFFF",rough,0,key+(".png" if key=="Signs" else ".jpg"))
for key in ["Print","Reverse","Binding"]:
    mat(key,"FFF4DF",.4)
# Mesh batches retain independent, named Blender components by fixture and finish.
geo={}
group="Structure"
xf=Matrix.Identity(4)
def place(x=0,y=0,z=0,a=0):
    global xf
    xf=Matrix.Translation((x,y,z)) @ Matrix.Rotation(a,4,'Z')
def mesh(m,vs,fs,uvs=None,bevel=0):
    v,f,u=geo.setdefault((group,m,bevel),([],[],[]))
    start=len(v)
    v.extend([xf @ Vector(pt) for pt in vs])
    for i,face in enumerate(fs):
        f.append(tuple(start+j for j in face))
        if uvs is not None:
            u.extend(uvs[i])
        else:
            axis=(Vector(vs[face[1]])-Vector(vs[face[0]])).normalized()
            perp=(Vector(vs[face[-1]])-Vector(vs[face[0]])).normalized()
            k={"Pile":.69,"Oak":1.6,"Acoustic":.82,"Tile":.82,"Jacket":15,"Board":2}.get(m,1)
            for index in face:
                q=Vector(vs[index])
                u.append((q.dot(axis)*k,q.dot(perp)*k))

def box(m,x,y,z,w,d,h,b=0):
    mesh(m,[(x+i*w/2,y+j*d/2,z+k*h/2) for k in (-1,1) for j in (-1,1) for i in (-1,1)],
        [(0,1,5,4),(3,2,6,7),(2,0,4,6),(1,3,7,5),(4,5,7,6),(2,3,1,0)],bevel=b)
def face(m,x,y,z,w,h,i=0,n=1,rows=1,tilt=0):
    a=i%n/n
    t=1-(i//n)/rows
    pad=.002 if n>1 else 0
    mesh(m,[(x+l*w/2,y+k*tilt/2,z+k*h/2) for l,k in [(-1,-1),(1,-1),(1,1),(-1,1)]],
         [(0,1,2,3)], [[(a+pad,t-1/rows+pad),(a+1/n-pad,t-1/rows+pad),(a+1/n-pad,t-pad),(a+pad,t-pad)]])
def rod(m,start,end,r,n=8):
    a,b=Vector(start),Vector(end)
    q=(b-a).to_track_quat("Z","Y")
    v=[p+q@Vector((r*cos(2*pi*i/n),r*sin(2*pi*i/n),0)) for p in [a,b] for i in range(n)]
    mesh(m,v,[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)]+[tuple(reversed(range(n))),tuple(range(n,2*n))])
def sign(i,x,y,z,w,h):
    box("Ink",x,y,z,w+.036,.056,h+.036,.008)
    face("Signs",x,y-.029,z,w,h,i,3,8)
def flush():
    result=[]
    for (g,m,b),(v,f,u) in geo.items():
        name=g+"_"+m
        data=bpy.data.meshes.new(name)
        data.from_pydata(v,[],f)
        data.update()
        uv=data.uv_layers.new(name="UVMap")
        uv.data.foreach_set("uv",[c for p in u for c in p])
        data.materials.append(mats[m])
        obj=bpy.data.objects.new(name,data)
        scene.collection.objects.link(obj)
        if b:
            mod=obj.modifiers.new("Edge highlights","BEVEL")
            mod.width=b
            mod.segments=3 if b<.001 else 2
            mod.harden_normals=True
            mod.limit_method='ANGLE'
        result.append(obj)
    geo.clear()
    return result

def export(name,objects):
    bpy.ops.object.select_all(action="DESELECT")
    for ob in objects:
        ob.select_set(True)
    bpy.context.view_layer.objects.active=objects[0]
    bpy.ops.export_scene.gltf(filepath=str(out/(name+".glb")),export_format="GLB",
        export_apply=True,use_selection=True,export_yup=True,export_texcoords=True,
        export_materials="EXPORT",export_normals=True)
    print("AH exported",name,len(objects),flush=True)
