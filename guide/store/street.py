"""Street seen from inside. Local x runs screen-right, y is distance beyond the glass."""
street = random.Random(415)
# Use the same baseline as the original arrangement of the shelves.
for _ in range(10*14):
    rng.uniform(-.67,.67)
    rng.uniform(.5,1.3)
    for _ in range(3):
        rng.choice(range(4))
for key,color,rough,lit in [
    ("Window","B7E4FA",.06,0),("Aluminium","45506A",.28,0),
    ("Seal","10131F",.7,0),("Pavement","4B526D",.78,0),("RainRoad","20293B",.23,0),
    ("Indigo","181B39",.69,0),("Brick","572D3B",.74,0),("Slate","28334B",.76,0),
    ("Tower","171C34",.9,0),("Midnight","101327",.78,0),("BusBlue","046E8A",.33,0),
    ("Taxi","E58525",.37,0),("Torch","FFD688",.32,2.1),("Ice","69DCFF",.37,1.4),
    ("RubyLamp","FF3545",.25,2.25),("WarmPane","F69458",.51,.63),("CoolPane","657CCE",.51,.65),
    ("Blush","FF77B4",.47,1.6),("Mist","303C63",.9,0)]:
    mat(key,color,rough,.42 if key=="Aluminium" else 0,None,lit)
mats["Window"].node_tree.nodes.get("Principled BSDF").inputs["Alpha"].default_value=.105
mat("StreetInk","FFFFFF",.38,0,"Street.png")
def marquee(i,x,y,z,w,h):
    box("Midnight",x,y,z,w+.09,.085,h+.09,.018)
    face("StreetInk",x,y-.046,z,w,h,i,2,5)

group="Shopfront"
place(4,-6,0,pi)
# Separate black gaskets, silver edge highlights and sills. One continuous glass plane per bay.
for wing in (-4,4):
    box("Plaster",wing,0,3.02,8,.22,.36)
    box("Aluminium",wing,-.015,2.84,7.64,.13,.083,.006)
    box("Steel",wing,-.054,2.34,7.64,.118,.045,.003)
    for i in range(-2,3):
        x=wing+i*1.5
        door=(wing==4 and i==1)
        bot=.115 if door else .41
        if not door:
            box("Cobalt" if wing==4 else "Ruby",x,0,.17,1.5,.23,.34)
            box("Aluminium",x,-.057,.364,1.5,.21,.073,.008)
            box("Steel",x,-.151,.392,1.5,.016,.017)
        face("Window",x,.012,(2.84+bot)/2,1.5,2.84-bot)
        for k in (-1,1):
            box("Seal",x+k*.71,-.002,(2.84+bot)/2,.036,.032,2.84-bot)
        if door:
            for k in (-1,1):
                box("Aluminium",x+k*.664,-.051,1.18,.084,.103,2.3,.004)
            for z in (.086,2.274):
                box("Aluminium",x,-.061,z,1.34,.12,.158,.006)
            box("Steel",x,-.084,1.022,1.33,.073,.103,.004)
            for z in (.84,1.186):
                rod("Steel",(x-.514,-.079,z),(x-.514,-.189,z),.019,12)
            rod("Aluminium",(x-.514,-.189,.822),(x-.514,-.189,1.208),.023,16)
            marquee(8,x,-.055,1.595,.497,.183)
        else:
            # Partly raised blinds, headrail and the two suspension tapes.
            for j in range(4 if i<1 else 6):
                box("Aluminium",x,-.107,2.795-j*.053,1.461,.077,.017)
            for k in [-1,1]:
                box("Steel",x+k*.49,-.137,2.696,.011,.011,.215)
    for j in range(6):
        x=wing-3.75+1.5*j
        box("Aluminium",x,-.002,1.46,.066,.14,2.83,.004)
        box("Steel",x-.022,-.077,1.46,.009,.012,2.82)
    for side in (-1,1):
        box("Plaster",wing+side*3.882,0,1.5,.268,.29,3)
    # Suspended enamel sign with glowing bent tubing around the edges.
    sx=wing+(-1.5 if wing==4 else 1.5)
    for off in (-.437,.437):
        rod("Graphite",(sx+off,-.193,2.85),(sx+off,-.193,2.216),.005)
    marquee(0 if wing==4 else 1,sx,-.195,2.009,1.196,.356)
    for z in (1.805,2.215):
        rod("RubyLamp" if wing==4 else "Ice",(sx-.586,-.244,z),(sx+.586,-.244,z),.008)
# Deep soffit with a line of warm practical bulbs
group="Arcade"
box("Indigo",0,.985,3.088,18,2.03,.188)
for x in range(-8,9,2):
    rod("Torch",(x,1.48,2.966),(x,1.48,3.012),.098,16)
for x in range(-30,31):
    for y in (.651,1.961):
        box("Pavement",x,y,-.059,.996,1.303,.114)
box("Slate",0,2.688,-.081,66,.162,.16)
box("RainRoad",0,8.31,-.195,145,11.1,.088)
box("Pavement",0,15.13,-.071,120,2.55,.142)
for x in range(-36,37,4):
    for y in (8.18,8.32):
        box("Lip",x,y,-.149,3.985,.061,.004)
    box("Pavement",x,11,-.149,1.94,.095,.003)
for side in (-1,1):
    for j in range(8):
        box("Pavement",side*13.2,3.65+j*1.275,-.148,2.7,.43,.004)
# Amber pool lamps, rain gutters, bollards, news vending boxes and overhead utilities.
group="Curb"
for x in (-18.7,-7.86,.1,7.94,18.6):
    for r,z,h in [(.171,0,.137),(.116,.137,.312),(.055,.449,2.71)]:
        rod("Midnight",(x,2.32,z),(x,2.32,z+h),r,14)
    rod("Aluminium",(x,2.32,3.12),(x,2.32,3.36),.244,16)
    rod("Torch",(x,2.32,2.832),(x,2.32,3.115),.161,16)
    rod("Midnight",(x,2.32,2.78),(x,2.32,2.833),.208,16)
    box("Seal",x,2.32,3.373,.51,.51,.041,.016)
for x in [-6.32,-1.12,2.43,6.88]:
    rod("Aluminium",(x,2.375,0),(x,2.375,.71),.078,12)
    for z in (.531,.596):
        rod("Honey",(x,2.375,z),(x,2.375,z+.041),.08,12)
for i,x in enumerate([-2.05,-1.45,6.12]):
    m=["BusBlue","Ruby","Honey"][i]
    box(m,x,2.081,.444,.501,.388,.888,.019)
    box("Seal",x,1.881,.565,.42,.025,.427,.011)
    box("Board",x,1.862,.544,.34,.009,.325)
    for k in range(6):
        box("Indigo",x,1.854,.658-k*.042,.299,.003,.027 if not k else .009)
    box("Steel",x,1.85,.293,.312,.081,.029,.008)
for x in [-17,-5.62,5.712,16.5]:
    rod("Midnight",(x,14,0),(x,14,7.96),.111)
    box("Midnight",x,14,7.31,1.44,.16,.13)
    for j in (-1,0,1):
        for k in range(9):
            def wire(p):
                t=p/9
                return (x+t*11.34,14+j*.43,7.42+j*.21-.76*sin(pi*t))
            rod("Midnight",wire(k),wire(k+1),.025,5)
# Forced perspective: three or four metres of setbacks and cornices, distant blocks behind.
group="Row"
for j in range(-7,8):
    x=j*7.6+.86
    # leave a cross street with a view to the towers
    if j==-1: continue
    y=16.41+street.random()*.78
    h=street.choice([4.3,7.3,7.6,10.3]) if j not in (0,1) else 4.72
    warm=j%3!=1
    wall="Brick" if warm else "Slate"
    glass="WarmPane" if warm else "CoolPane"
    glow=["Ice","Blush","RubyLamp","Torch"][j%4]
    box(wall,x,y+1.96,h/2,7.53,3.4,h)
    for dx in [-3.624,3.624]:
        box("Slate",x+dx,y+.02,h/2,.263,.66,h)
    for z in (3.01,4.114,h):
        box("Midnight",x,y,z,7.65,.647,.137)
    box("Indigo",x,y+1.66,h+.567,2.47,1.16,1.18)
    if j%3==0:
        rod("Midnight",(x+2.54,y+.391,h),(x+2.54,y+.391,h+2.84),.051)
        rod("RubyLamp",(x+2.54,y+.391,h+2.84),(x+2.54,y+.391,h+2.96),.075)
    for k in range(6):
        xx=x+(k-2.5)*1.134
        box(glass,xx,y+.2,1.492,1.086,.039,2.307)
        for f in range(4):
            height=street.uniform(.13,.57)
            box("Indigo",xx+(f-1.5)*.221,y-.039,.39+height/2,.151,.28,height)
        box("Midnight",xx,y-.11,1.978,1.131,.089,.075)
        box("Midnight",xx+.52,y-.11,1.401,.064,.076,2.57)
        if k%2==0:
            rod("Seal",(xx,y+.01,2.829),(xx,y+.01,2.33),.016)
            rod("Torch",(xx,y+.01,2.28),(xx,y+.01,2.407),.129,10)
        for z in (5.436,8.384):
            if z>h:continue
            box("Midnight",xx,y+.11,z,.891,.34,1.761)
            box(street.choice(["Night","Indigo",glass]),xx,y-.07,z,.731,.045,1.526)
            box("Seal",xx,y-.121,z,.77,.07,.042)
            box("Seal",xx,y-.121,z,.044,.07,1.626)
            box("Slate",xx,y-.131,z-.849,.978,.24,.13)
    marquee(2+(j%6),x,y-.366,3.562,4.342,.974)
    for k in (-1,1):
        box(glow,x,y-.451,3.576+k*.562,7.355,.044,.046)
    box("Slate",x,y-.459,2.803,7.377,1.06,.163)
    for k in range(22):
        box("Ruby" if warm and k%2 else ("Bone" if warm else "BusBlue"),x+(k-10.5)*.332,y-.992,2.63,.331,.089,.237)
# Staggered silhouettes with roof equipment and broken window grids
for layer,(distance,stride,num) in enumerate([(31,5,18),(58,8,21),(94,13,18)]):
    group="Towers"+str(layer)
    for j in range(-num,num+1):
        x=(j+.38)*stride
        y=distance+street.random()*5.5
        width=stride*street.uniform(.52,.96)
        height=street.uniform(4.3,12)+layer*6.62
        if layer==1 and j in (-2,1):height=28.98
        m=["Midnight","Tower","Mist"][layer]
        box(m,x,y+2.51,height/2,width,5,height)
        box(m,x-.4,y+2,height+.52,width*.56,2.42,1.43)
        if j%3==1:
            rod("Tower",(x,y+2,height),(x,y+2,height+3),.062)
            box("RubyLamp",x,y+2,height+3,.177,.185,.17)
        for col in range(5):
            for row in range(int((height-2.5)/1.35)):
                if street.random()<.5:continue
                a=x+width*(col-2)*.171
                face(street.choice(["CoolPane","WarmPane","Slate","Slate","CoolPane"]),a,y,2.91+row*1.35,width*.106,.577)
# Boxy period sedan with inset windows, hub caps and luminous tail lamps.
def sedan(x,y,paint):
    for pos,w,d,z,h in [(0,4.56,1.82,.356,.511),(-.17,2.533,1.58,.878,.559)]:
        box(paint,x+pos,y,z,w,d,h,.103)
    box("Midnight",x,y,.142,4.61,1.856,.149,.046)
    for side in [-1,1]:
        for dx in (-.81,.433):
            box("Night",x+dx,y+side*.797,.872,1.057,.022,.422,.01)
        box("Aluminium",x,y+side*.917,.518,4.198,.023,.034)
        box("Night",x-.17+side*1.274,y,.873,.03,1.31,.397)
        for dx in (-1.447,1.438):
            rod("Seal",(x+dx,y+side*.817,.167),(x+dx,y+side*.969,.167),.321,16)
            rod("Aluminium",(x+dx,y+side*.97,.167),(x+dx,y+side*.989,.167),.199,16)
        for sy in (-.577,.577):
            box("Torch" if side==1 else "RubyLamp",x+side*2.281,y+sy,.422,.027,.373,.155)
        box("Torch" if side==1 else "RubyLamp",x+side*2.131,y-.909,.426,.158,.024,.114)
group="Parked"
for x,y,m in [(-11,12.68,"Slate"),(-.7,12.68,"Ruby"),(9.94,12.68,"BusBlue"),(17,12.68,"Indigo")]:
    sedan(x,y,m)
group="Passing"
sedan(-12,5.92,"Taxi")
group="Inside"
place()
