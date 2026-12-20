"""Street and landscape pieces, drawn in metres. Local front is -Y."""
from math import cos, sin, pi
from random import Random

import bpy
from mathutils import Matrix, Vector


def finish(name, material, bevel=0):
    obj = bpy.context.object
    obj.name = name
    obj.data.materials.append(bpy.data.materials[material])
    if bevel:
        edge = obj.modifiers.new('Soft edges', 'BEVEL')
        edge.width, edge.segments, edge.harden_normals = bevel, 2, True
    return obj


def box(pos, size, mat='ivory', bevel=.015):
    bpy.ops.mesh.primitive_cube_add(size=1, location=pos)
    bpy.context.object.data.transform(Matrix.Diagonal((*size, 1)))
    return finish('Panel', mat, bevel)


def pole(start, end, r, tip=None, mat='slate', n=12):
    a, b = Vector(start), Vector(end)
    axis = b-a
    bpy.ops.mesh.primitive_cone_add(vertices=n, radius1=r, radius2=tip if tip is not None else r,
                                    depth=axis.length, location=(a+b)/2)
    obj = finish('Post', mat)
    obj.rotation_euler = axis.to_track_quat('Z', 'Y').to_euler()
    for f in obj.data.polygons:
        f.use_smooth = len(f.vertices) == 4
    return obj


def bench():
    for i in range(6):
        box((0, -.21+i*.081, .429), (1.8, .071, .048), 'warm', .009)
    for i in range(4):
        box((0, .224+i*.018, .544+i*.09), (1.8, .045, .08), 'warm', .009).rotation_euler.x = -.2
    for x in (-.69, .69):
        for d in (-1, 1):
            pole((x,.215*d,0.015), (x,.14*d,.38), .033, .043)
            box((x,.215*d,.014), (.12,.095,.028), 'graphite',.006)
        box((x,0,.38),(.084,.52,.056),'slate')
        pole((x,.178,.366),(x,.313,.869),.032)
        pole((x,-.17,.39),(x,-.17,.61),.022)
        box((x,.03,.624),(.065,.44,.042),'slate')
    pole((-.7,0,.34),(.7,0,.34),.038)


def lamp():
    for bottom, top, r0, r1 in [(0,.07,.215,.215),(.07,.15,.19,.143),(.15,.55,.128,.104),
                                (.55,.6,.13,.13),(.6,.7,.12,.068),(.7,3.05,.071,.05),
                                (3.05,3.11,.095,.095),(3.11,3.26,.072,.072)]:
        pole((0,0,bottom),(0,0,top),r0,r1,'slate',20)
    pole((0,0,3.04),(0,0,3.17),.13,.25,'graphite',8)
    pole((0,0,3.17),(0,0,3.72),.21,.285,'light',8)
    for k in range(8):
        x,y = cos(k*pi/4),sin(k*pi/4)
        pole((.21*x,.21*y,3.17),(.285*x,.285*y,3.72),.016,.021,'slate',8)
    pole((0,0,3.72),(0,0,3.79),.34,.34,'slate',8)
    pole((0,0,3.79),(0,0,3.97),.33,.088,'graphite',8)
    pole((0,0,3.97),(0,0,4.10),.055,.01,'slate')


def trees(pine):
    rng = Random(49)
    if pine:
        pole((0,0,0),(0,0,5.65),.139,.016,'warm')
        for level in range(7):
            height, radius = .78+level*.69, 1.34-.161*level
            for j in range(9):
                angle = j*2*pi/9+.32*level
                dx,dy = cos(angle),sin(angle)
                extent = radius*rng.uniform(.82,1.05)
                pole((dx*extent*.52,dy*extent*.52,height+rng.uniform(0,.23)),
                     (dx*.102,dy*.102,height+1.28), extent*.55,.04,
                     ['leaf','fern','sage'][(level//3 + j%2)%3],8)
        pole((0,0,4.77),(0,0,6.1),.43,0,'sage',9)
        return
    pole((0,0,0),(.05,0,1.53),.18,.127,'warm')
    pole((.05,0,1.52),(-.22,0,3.98),.131,.055,'warm')
    for i in range(13):
        angle = i*2.4
        dx,dy = cos(angle),sin(angle)
        mid = (.55*dx,.55*dy,1.9+.152*i)
        top = (dx*(1.41-i*.07),dy*(1.41-i*.07),2.79+i*.134)
        pole((.04-.015*i,0,1.38+.157*i),mid,.094,.059,'warm',9)
        pole(mid,top,.062,.024,'warm',8)
        for j in range(4):
            x,y,z = top
            bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2, radius=rng.uniform(.51,.79),
                location=(x+rng.uniform(-.39,.39),y+rng.uniform(-.39,.39),z+rng.uniform(-.22,.45)))
            obj = finish('Crown',rng.choice(['fern','leaf','sage'] if i>5 else ['fern','leaf']))
            obj.scale.z = rng.uniform(.78,1.22)
            for v in obj.data.vertices:
                v.co *= rng.uniform(.91,1.09)


def window(x,y,z,width,height,side=False):
    def trim(u, v, w, h, depth, mat, offset):
        box((x+offset,y+u,z+v) if side else (x+u,y-offset,z+v),
            (depth,w,h) if side else (w,depth,h),mat,0)
    trim(0,0,width+.14,height+.14,.09,'pale',.036)
    trim(0,0,width,height,.065,'glass',.067)
    trim(0,0,.049,height,.068,'ivory',.085)
    trim(0,.16*height,width,.04,.068,'ivory',.085)
    trim(0,-height/2-.066,width+.26,.1,.24,'ivory',.09)


def building(kind):
    if kind == 'house':
        box((0,0,1.55),(5.45,4.5,3.1))
        box((0,0,.21),(5.58,4.65,.42),'pale')
        for s in (-1,1):
            box((s*1.52,0,3.91),(3.57,5.05,.175),'slate').rotation_euler.y=s*.53
            for i in range(16):
                box((s*1.52,-2.47+.33*i,4.005),(3.57,.024,.035),'coat',0).rotation_euler.y=s*.53
        for y in (-2.25,2.25):
            # Gabled ends, with cladding below the ridge.
            for i in range(16):
                box((0,y,3.10+.098*i),(5.55-.326*i,.1,.10),'pale',0)
        box((1.72,.88,4.15),(.52,.58,1.66),'warm')
        box((1.72,.88,5.0),(.64,.7,.135),'slate')
        for x in (-1.62,1.62):
            window(x,-2.25,1.62,1.08,1.32)
        for y in (-1.03,1.03):
            window(2.73,y,1.62,1.12,1.32,True)
        box((0,-2.31,1.19),(1.04,.136,2.28),'warm')
        box((0,-2.39,1.75),(.78,.035,.78),'glass')
        box((0,-2.49,.08),(1.42,.7,.16),'slate')
        box((.35,-2.425,1.10),(.04,.05,.26),'chrome')
        return
    shop = kind == 'store'
    width, depth, height = (6.4,3.8,3.62) if shop else (7.6,5.4,10.4)
    front = -depth/2
    box((0,0,height/2),(width,depth,height))
    box((0,0,height),(width+.31,depth+.31,.19),'pale')
    box((0,0,height+.16),(width+.18,depth+.18,.14),'slate')
    box((0,front-.02,1.41),(width-.48,.1,2.79),'glass')
    for i in range(7):
        box(((width-.48)*(i/6-.5),front-.11,1.44),(.072,.125,2.88),'pale')
    box((0,front-.08,2.3),(width,.12,.076),'pale')
    for d in [-1,1]:
        box((d*.10,front-.18,1.15),(.04,.05,.54),'chrome')
        box((d*width/2,front,1.54),(.35,.38,3.08),'pale')
    if shop:
        box((0,front-.11,3.14),(width+.17,.24,.76),'slate')
        for i in range(19):
            x,mat = (i-9)*.32,'accent' if i%2==0 else 'ivory'
            box((x,front-.57,2.83),(.32,1.05,.072),mat,.009).rotation_euler.x=.32
            box((x,front-1.06,2.595),(.32,.064,.176),mat,.009)
        for y in (-.88,.85):
            window(3.2,y,1.53,.96,1.69,True)
        return
    for h in (3.18,6.58,9.98):
        box((0,0,h),(width+.19,depth+.19,.14),'pale')
    for h in (4.99,8.41):
        for x in (-2.82,-.94,.94,2.82):
            window(x,front,h,1.34,1.93)
        for y in (-1.78,0,1.78):
            window(width/2,y,h,1.13,1.93,True)
    box((0,front-.42,2.96),(7.9,1.07,.17),'slate')
    box((-1.6,.48,10.84),(3.64,3.28,1.18),'coat')


def build(kind):
    if kind == 'bench':
        bench()
    elif kind == 'lamp':
        lamp()
    elif kind in ('tree','pine'):
        trees(kind == 'pine')
    else:
        building(kind)
