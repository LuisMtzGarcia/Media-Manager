"""Face-out DVD bays. Coordinates are metres, front is -Y in fixture space."""
mat("DVDshell","272936",.29)
mat("Recess","090B13",.63)
mat("Saddle","0B1739",.66)
mat("VideoLabels","FFFFFF",.42,0,"VideoLabels.png")
mat("Sleeve","FFFFFF",.31,0,"Covers.jpg")

lean=math.radians(17)
tilt=Matrix.Rotation(-lean,4,"X")
case_h,case_d=.190,.014
rim=.00115
panel_half=.0325
rail_back=.014
# The back lower rim bears on the deck. The forward rim sits just inside the stop.
heel=rail_back+case_d*cos(lean)

def dvd_length(double):
    # Measure from the panel to the closest point on the molded rear chamfer.
    previous=.288 if double else .199
    occupied=panel_half+heel+(case_h-rim)*sin(lean)
    return occupied+(previous-occupied)/2

def cradle(width,length,bottom,pitch):
    global xf
    assert case_h*cos(lean)+case_d*sin(lean) < pitch-.022
    assert heel+case_h*sin(lean)+.012 < length-panel_half
    # Rounded gold extrusion, bed strip and inset ticket channel.
    box("Honey",0,-length+.002,bottom-.005,width,.024,.034,.0025)
    box("Ink",0,-length-.0104,bottom-.007,width-.006,.001,.018)
    box("Honey",0,-length-.011,bottom-.007,width-.008,.001,.016)
    box("Recess",0,-length+.032,bottom+.0005,width-.09,.036,.001)
    # Continuous folded backrest, with the support face tangent to each rear shell.
    shelf=xf
    xf=shelf @ Matrix.Translation((0,-length+heel,bottom+.001)) @ tilt
    box("Saddle",0,.006,.087,width-.09,.012,.158,.0015)
    box("Ink",0,.005,.167,width-.09,.01,.004,.001)
    xf=shelf

def ticket(i,x,y,z,spine=False):
    # Narrow strip of the shelf atlas for the left binding or the rail below.
    if spine:
        points=[(-.06757,a*.00585,b*.09) for a,b in [(1,-1),(-1,-1),(-1,1),(1,1)]]
        uv=[(.996,.94),(.996,.06),(.004,.06),(.004,.94)]
    else:
        points=[(x+a*.048,y,z+b*.006) for a,b in [(-1,-1),(1,-1),(1,1),(-1,1)]]
        uv=[(.003,1.96),(.497,1.96),(.497,1.04),(.003,1.04)]
    mesh("VideoLabels",points,[(0,1,2,3)],[[(u,1-(2*i+v)/24) for u,v in uv]])

def dvd(i,x,length,bottom):
    global xf
    ticket(i,x,-length-.01165,bottom-.007)
    shelf=xf
    xf=(shelf @ Matrix.Translation((x,-length+heel,bottom+.001)) @ tilt
        @ Matrix.Translation((0,-case_d/2,case_h/2)))
    # Two rounded shells with a recessed split. Cross sections keep the number
    # of faces bounded across the entire store without a per-copy bevel modifier.
    rings=[]
    for y,inset in [(-7,rim*1000),(-5.85,0),(-.8,0),(-.45,.6),(.45,.6),(.8,0),(5.85,0),(7,rim*1000)]:
        w,h,r=67.5-inset,95-inset,2.0-inset*.5
        rings.append([(a*.001,y*.001,b*.001) for a,b in [
            (-w+r,-h),(w-r,-h),(w,-h+r),(w,h-r),(w-r,h),(-w+r,h),(-w,h-r),(-w,-h+r)]])
    for j,(front,back) in enumerate(zip(rings,rings[1:])):
        faces=[(k,k+8,8+(k+1)%8,(k+1)%8) for k in range(8)]
        if j==0: faces.append(tuple(range(8)))
        if j==6: faces.append(tuple(reversed(range(8,16))))
        mesh("Recess" if j==3 else "DVDshell",front+back,faces,[[ (0,0) ]*len(f) for f in faces])
    face("Sleeve",0,-.00712,0,.131,.18,i,6,6)
    ticket(i,0,0,0,True)
    xf=shelf
