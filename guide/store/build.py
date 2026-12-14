"""Build the connected sample, with one collider per physical obstruction."""
from pathlib import Path
exec(compile(Path(__file__).with_name("kit.py").read_text("utf-8"),"kit.py","exec"))
walls=[]
def barrier(x,y,w,d):
    walls.append(dict(left=x-w/2,right=x+w/2,near=-y-d/2,far=-y+d/2))
def pend(x,y,z,i,w,h,a=0):
    place(x,y,0,a)
    sign(i,0,0,z,w,h)
    for j in (-1,1):
        dx=j*w*.38
        rod("Graphite",(dx,0,z+h/2),(dx,0,3.16),.006)
        box("Steel",dx,0,z+h/2+.017,.034,.029,.027)
    place()
def lamp(x,y,z,w,d,power,tint):
    l=bpy.data.lights.new("Fluorescent","AREA")
    l.shape="RECTANGLE"
    l.size=w
    l.size_y=d
    l.energy=power
    l.color=tint
    obj=bpy.data.objects.new("Ceiling wash",l)
    scene.collection.objects.link(obj)
    obj.location=(x,y,z)

for x in [-4.15,12.15]:
    box("Plaster",x,0,1.6,.3,12,3.2)
    barrier(x,0,.3,12)
for y in [-6.1,6.1]:
    box("Plaster",4,y,1.6,16.5,.2,3.2)
    barrier(4,y,16.5,.2)
for k in (0,8):
    edge="Cobalt" if k==0 else "Ruby"
    box("Pile" if k==0 else "Tile",k,0,-.045,8,12,.09)
    box("Acoustic",k,0,3.23,8,12,.08)
    box(edge,k,5.935,.145,8,.1,.29)
    box(edge,k,-5.935,.145,8,.1,.29)
    for y in (-5.88,5.88):
        box(edge,k,y,3.09,8,.16,.2,.013)
    for y in (-4.65,-1.55,1.55,4.65):
        for x in (k-2.82,k,k+2.82):
            box("Steel",x,y,3.16,1.26,.53,.055,.009)
            box("Bone",x,y,3.135,1.2,.48,.045,.004)
            for j in [-.145,0,.145]:
                box("Fluorescent",x,y+j,3.108,1.13,.084,.019,.006)
            lamp(x,y,3.08,1.15,.48,63 if k==0 else 53,(1,.91,.81) if k==0 else (1,.74,.48))
for x in range(-4,13):
    box("Bone",x,0,3.181,.019,12,.019)
for y in range(-6,7):
    box("Bone",4,y,3.18,16,.018,.02)
for x,y in [(-1.5,-3.2),(1.5,2.6),(6.5,3.2),(9.5,-2.6)]:
    box("Steel",x,y,3.165,.48,.48,.037)
    for i in range(11):
        box("Graphite",x,y+(i-5)*.034,3.143,.39,.016,.009)
# Portal, with open cross-aisles either side of the central pier.
box("Cobalt",4,0,2.895,.38,12,.59,.018)
box("Ruby",4.192,0,2.895,.025,12,.59)
for y in [-5.8,0,5.8]:
    d=2.5 if not y else .4
    barrier(4,y,.4,d)
    box("Cobalt",4,y,1.31,.4,d,2.62,.015)
    box("Ruby",4.2,y,1.31,.024,d,2.62)
    box("Ink",4,y,.1,.44,d+.02,.2)
for y in (-3.55,3.55):
    for j in (-1,1):
        place(4+j*.23,y,0,j*pi/2)
        sign(9 if j==-1 else 3,0,0,2.88,1.85,.4)
place()
box("Steel",4,0,.002,.07,12,.004)
# Storefront and evening display glass
group="Front"
for k in (0,8):
    place(k,-5.934,0,pi)
    for bay in range(-2,3):
        x=bay*1.44
        box("Night",x,0,1.62,1.415,.045,2.38)
        box("Graphite",x-.71,-.03,1.62,.046,.08,2.46)
        for j in range(6):
            box("Steel",x,-.04,2.75-j*.042,1.388,.055,.012)
        for j in range(14):
            rx=x+rng.uniform(-.67,.67)
            h=rng.uniform(.5,1.3)
            box("Ink",rx,-.028,.45+h/2,.089,.01,h)
            for l in range(3):
                box(rng.choice(["Honey","Lip","Bone","Bakélite"]),rx,-.034,.45+h-l*.081,.033,.008,.014)
    for z in (.41,2.82):
        box("Graphite",0,-.04,z,7.29,.15,.086)
    sign(16,0,-.13,1.99,2.05,.47)
    for z in (1.72,2.26):
        rod("Neon",(-1,-.158,z),(1,-.158,z),.009)
place()
group="Feature"
box("Cobalt",0,5.56,2.68,7.92,.83,.78,.036)
box("Ink",0,5.56,2.28,7.82,.78,.047)
face("Signs",0,5.14,2.68,3.21,.72,0,3,8)
for j in (-1,1):
    box("Cobalt",j*3.7,5.572,1.52,.56,.85,3.04,.052)
    barrier(j*3.7,5.57,.56,.85)
    for i in range(3):
        box("Honey",j*2.53,5.136,2.66+i*.054,1.27-.11*i,.025,.021)
for x in range(-3,4):
    rod("Amber",(x,5.34,2.253),(x,5.34,2.268),.05,20)
    lamp(x,5.32,2.232,.24,.16,10,(1,.67,.33))
pend(-1.43,-2.56,2.31,1,1.34,.32,-.16)
pend(1.54,-2.56,2.31,2,1.36,.32,.16)
pend(8,3.98,2.5,7,1.78,.4,.02)
pend(6.06,-1.46,2.22,11,1.34,.32,.03)
pend(3.16,-3.49,2.29,22,1.1,.26,-.46)
pend(5.04,-3.49,2.29,23,1.1,.26,.46)
# Forward-facing cases use a batched shelf mesh and separate UV islands.
# At inspection distance the runtime exchanges one facing for its detailed model.
def stock(i,x,y,z):
    single=12<=i<24
    w,h,d=(.1683,.2604,.002) if single else ((.127,.1905,.018) if i>=24 else (.135,.19,.014))
    m="Ivory" if i>=12 else "Graphite"
    if single:
        box("Porcelain",x,y+.005,z,.176,.003,.269)
    box(m,x,y,z,w,d,h)
    face("Covers",x,y-d/2-.0004,z,w-.0015,h-.002,i,6,6)

def shelf(x,y,a,width,rows,items,pitch=.224,start=.24,m="Cobalt",double=False):
    place(x,y,0,a)
    h=start+rows*pitch+.029
    trim="Honey" if m=="Cobalt" else ("Lip" if m=="Oak" else "Ruby")
    depth=.54 if double else .33
    box("Ink",0,0,.085,width,depth-.025,.17,.008)
    box(m,0,0,(h+.11)/2,width,.065,h-.11,.009)
    for side in (-1,1):
        box(m,side*(width/2-.022),0,h/2,.045,depth,h,.015)
        box(trim,side*(width/2-.022),0,.16,.047,depth+.002,.025)
    barrier(x,y,depth if a else width,width if a else depth)
    for turn in range(2 if double else 1):
        place(x,y,0,a+turn*pi)
        for j in range(rows):
            bottom=start+j*pitch
            length=.254 if double else .165
            box(m,0,-length/2,bottom-.011,width,length,.022,.003)
            box(trim,0,-length,bottom-.002,width,.021,.041,.003)
            box("Graphite",0,-length-.011,bottom-.018,width,.002,.004)
            count=int((width-.117)/(.186 if items[0]>=12 and items[0]<24 else .148))
            order=[]
            while len(order)<count:
                fresh=items[:]
                rng.shuffle(fresh)
                if order and fresh[0]==order[-1]:
                    fresh.reverse()
                order.extend(fresh)
            for col in range(count):
                pos=(col-(count-1)/2)*(width-.108)/count
                idx=order[col]
                size=.2604 if 12<=idx<24 else .19
                stock(idx,pos,-length+.029+rng.uniform(-.002,.003),bottom+size/2+.003)
            for k in (-1,0,1):
                box("Ivory",k*width*.31,-length-.012,bottom,.064,.001,.014)
    place()

group="Gondolas"
for side in (-1,1):
    for j in range(3):
        shelf(1.45*side,(j-1)*1.72,pi/2,1.713,6,([0,1,2,3,10] if side<0 else [9,8,6,4,5]),.219,.159,"Cobalt",True)
for side in (-1,1):
    x=side*1.45
    for s in (-1,1):
        place(x,s*2.583,0,0 if s<0 else pi)
        box("Ink",0,-.004,.81,.45,.026,.661,.007)
        box("Bone",0,-.019,.81,.417,.007,.626)
        face("Covers",0,-.023,.81,.394,.593,3 if side==-1 else 8,6,6)
        face("Signs",0,-.019,.376,.435,.093,1 if side==-1 else 2,3,8)
place()
group="Arrivals"
for j in range(4):
    shelf((j-1.5)*1.661,5.79,0,1.65,8,list(range(12)),.23,.302)
group="Sidewall"
for j in range(5):
    shelf(-3.821,(j-2)*1.91,pi/2,1.9,8,[[4,5,6,8],[11,7,6],[10,0,1,2,3],[4,5,6,8],[11,7,6]][j],.232,.32)
    place(-3.74,(j-2)*1.91,0,pi/2)
    sign([20,21,1,20,21][j],0,-.086,2.51,1.4,.325)
group="Collector wall"
for j in range(4):
    shelf(8+(j-1.5)*1.86,5.786,0,1.85,5,list(range(12,24)),.314,.516,"Bone")
    box("Bone",8+(j-1.5)*1.86,5.68,.325,1.85,.13,.33,.005)
    for k in range(3):
        x=8+(j-1.5)*1.86+(k-1)*.605
        box("Graphite",x,5.951,2.57,.53,.027,.783)
        box("Porcelain",x,5.932,2.57,.512,.009,.765)
        face("Covers",x,5.926,2.57,.482,.731,12+(j*3+k),6,6)
group="Manga"
for j in range(5):
    shelf(11.81,(j-2)*1.95,-pi/2,1.93,8,list(range(24,36)),.235,.248,"Oak")
    place(11.727,(j-2)*1.95,0,-pi/2)
    sign(8,0,-.095,2.462,1.51,.351)
place()
# Long boxes with folded ends, handles, divider tabs and stacks of bagged singles.
group="Long boxes"
for y in (-.65,1.61):
    x=6.05
    barrier(x,y,1.27,1.66)
    for xx in (-.55,.55):
        for yy in (-.705,.705):
            box("Graphite",x+xx,y+yy,.393,.064,.064,.786,.007)
    box("Oak",x,y,.79,1.27,1.66,.064,.009)
    for yy in (-.397,.397):
        for j in range(5):
            xx=x+(j-2)*.232
            cy=y+yy
            box("Board",xx,cy,.952,.224,.744,.26,.004)
            box("Graphite",xx,cy-.373,.991,.077,.002,.024,.0008)
            for k in range(28):
                dz=1.1+rng.uniform(.001,.017)
                box("Ivory" if k%3 else "Bone",xx,cy-.339+k*.025,dz,.181,.023,.051)
            box("Board",xx,cy+.15,1.154,.176,.005,.089,.002)
            face("Signs",xx,cy+.146,1.167,.153,.048,12+(j%4),3,8)
            stock(12+(j+int((yy+1)*10))%12,xx,cy-.348,1.002)
# Free-standing spinner. Clips, two rails per pocket and a central axle.
group="Spinner"
cx,cy=9.72,1.16
barrier(cx,cy,.79,.79)
rod("Graphite",(cx,cy,.012),(cx,cy,.055),.343,36)
rod("Steel",(cx,cy,.053),(cx,cy,.081),.293,36)
rod("Graphite",(cx,cy,.079),(cx,cy,1.92),.024,16)
group="Pockets"
for k in range(4):
    z=.34+k*.342
    for j in range(8):
        a=j*pi/4
        place(cx,cy,0,a)
        rod("Graphite",(0,0,z),(0,-.277,z),.006)
        stock(12+(j+3*k)%12,0,-.282,z)
        for dx in (-.1,.1):
            rod("Graphite",(dx,-.31,z-.144),(dx,-.31,z+.091),.0037)
            rod("Graphite",(dx,-.31,z-.144),(dx,-.215,z-.144),.0037)
            rod("Graphite",(dx,-.215,z-.144),(dx,-.215,z+.125),.0037)
        for h in (-.14,-.079):
            rod("Graphite",(-.102,-.31,z+h),(.102,-.31,z+h),.004)
        rod("Graphite",(-.1,-.215,z+.124),(.1,-.215,z+.124),.004)
        rod("Graphite",(0,-.215,z-.144),(0,-.215,z+.124),.004)
place()
group="Spinner"
sign(10,cx,cy,1.83,.767,.193)
# Check-out kiosk and a cathode-ray monitor facing the aisle.
group="Checkout"
place(2.69,-4.83,0,2.58)
box("Cobalt",0,0,.51,1.445,.61,1.02,.045)
box("Honey",0,0,1.04,1.56,.687,.076,.028)
box("Ink",0,0,.074,1.47,.64,.14,.014)
sign(18,0,-.32,.685,1.12,.24)
box("Graphite",-.34,0,1.132,.471,.377,.11,.015)
box("Bakélite",-.34,0,1.391,.558,.438,.44,.038)
box("Graphite",-.34,-.222,1.417,.485,.032,.333,.013)
box("Night",-.34,-.243,1.417,.44,.021,.305,.01)
for k in range(7):
    box("Steel",-.28+.018*k,-.221,1.217,.008,.012,.015)
box("Amber",-.535,-.222,1.217,.015,.016,.009)
for i in range(4):
    box("Graphite",.332,.033,1.086+.016*i,.192,.135,.014,.002)
place()
barrier(2.69,-4.83,1.72,1.45)
shop=flush()
rotor=bpy.data.objects.new("ComicRotor",None)
scene.collection.objects.link(rotor)
rotor.location=(cx,cy,0)
rotor.empty_display_type='CIRCLE'
rotor.empty_display_size=.31
for ob in shop:
    if ob.name.startswith("Pockets_"):
        ob.data.transform(Matrix.Translation((-cx,-cy,0)))
        ob.parent=rotor
shop.append(rotor)
export("Shop",shop)
(out/"Barriers.json").write_text(json.dumps(walls))
# Each object in the hand view is an independent editable group in the source.
for name,w,h,d in [("DVD",.135,.19,.014),("Single",.1683,.2604,.002),("Volume",.127,.1905,.018)]:
    group=name
    place()
    if name=="DVD":
        for side in (-1,1):
            box("Graphite",0,side*.00355,0,w,.00686,h,.0014)
            box("Bakélite",.0657,side*.0024,0,.002,.004,.033,.0005)
        rod("Graphite",(-.062,0,-.094),(-.062,0,.094),.0055,24)
        for y in (-.00694,.00694):
            for z in (-.0907,.0907):
                box("Steel",0,y,z,.131,.00012,.00041)
        face("Print",0,-.00702,0,.131,.18)
        place(0,0,0,pi)
        face("Reverse",0,-.00702,0,.131,.18)
        place(-.06755,0,0,-pi/2)
        face("Binding",0,0,0,.011,.179)
    elif name=="Volume":
        box("Jacket",-.001,0,0,w-.003,d-.0012,h-.002,.0003)
        for side in (-1,1):
            box("Ivory",0,side*(d/2-.00024),0,w,.00048,h,.00018)
        place()
        face("Print",0,-d/2-.00003,0,w,h)
        place(0,0,0,pi)
        face("Reverse",0,-d/2-.00003,0,w,h)
        place()
        # Curved, right-hand Japanese binding with continuous print coordinates.
        for j in range(14):
            a,b=j/14,(j+1)/14
            uv=[(a,0),(b,0),(b,1),(a,1)]
            mesh("Binding",[(w/2-.001+.00135*sin(pi*t),d*(t-.5),s*h/2)
                for t,s in [(a,-1),(b,-1),(b,1),(a,1)]],[(0,1,2,3)],[uv])
    else:
        box("Board",0,0,0,w-.0008,d-.00035,h-.0009,.00012)
        for side in (-1,1):
            box("Ivory",0,side*.000914,0,w,.00017,h,.000057)
        face("Print",0,-.00102,0,w,h)
        place(0,0,0,pi)
        face("Reverse",0,-.00102,0,w,h)
        place()
        rod("Bone",(-w/2+.00073,0,-h/2),(-w/2+.00073,0,h/2),.00091,16)
        for z in (-.064,.064):
            rod("Steel",(-w/2-.00024,0,z-.006),(-w/2-.00024,0,z+.006),.00026)
    objects=flush()
    export(name,objects)
    for ob in objects:
        ob.hide_render=True
        ob.hide_set(True)
place()
bpy.ops.object.camera_add(location=(0,-5,1.65))
camera=bpy.context.object
camera.data.lens=20
camera.data.clip_start=.035
scene.camera=camera
def view(x,y,tx,ty):
    camera.location=(x,y,1.65)
    camera.rotation_euler=(Vector((tx,ty,1.29))-camera.location).to_track_quat("-Z","Y").to_euler()
view(0,-5,0,1.15)
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(out/"AfterHours.blend"))
for label,x,tx in [("Video",0,0),("Comics",8.2,8.26)]:
    view(x,-5,tx,1.3)
    scene.render.filepath=str(out/(label+".png"))
    bpy.ops.render.render(write_still=True)
    print("AH rendered",label,flush=True)

# Independent Cycles irradiance maps. Keep the original UV tiling of the carpet and tile.
# Only the upper floor surface is sampled. UVs are normalized across each 8 x 12 m bay.
scene.cycles.samples=5
scene.render.bake.use_pass_direct=True
scene.render.bake.use_pass_indirect=True
scene.render.bake.use_pass_color=False
scene.render.bake.margin=2
for key in ("Pile","Tile"):
    ob=next(o for o in shop if o.data.materials[0]==mats[key])
    bpy.ops.object.select_all(action="DESELECT")
    ob.select_set(True)
    bpy.context.view_layer.objects.active=ob
    uv=ob.data.uv_layers.new(name="Irradiance")
    ob.data.uv_layers.active=uv
    for p in ob.data.polygons:
        for j,loop in enumerate(p.loop_indices):
            uv.data[loop].uv=([(0,0),(1,0),(1,1),(0,1)][j] if p.normal.z>.99 else (-2,-2))
    tree=mats[key].node_tree
    node=tree.nodes.new("ShaderNodeTexImage")
    img=bpy.data.images.new(key+" lighting",width=384,height=576,alpha=False,float_buffer=True)
    node.image=img
    tree.nodes.active=node
    bpy.ops.object.bake(type="DIFFUSE",uv_layer="Irradiance")
    img.filepath_raw=str(out/(key+"Light.png"))
    img.file_format="PNG"
    img.save()
    print("AH lightmap",key,flush=True)
