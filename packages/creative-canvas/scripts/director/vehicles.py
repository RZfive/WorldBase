"""Architectural entourage vehicles, built in metres with the nose along +X."""
from math import cos, sin, pi

import bpy
from mathutils import Vector


def mesh(name, vertices, faces, finish, smooth=False):
    data = bpy.data.meshes.new(name)
    data.from_pydata(vertices, [], faces)
    data.update()
    material = bpy.data.materials.get(finish) or bpy.data.materials.new(finish)
    data.materials.append(material)
    if smooth:
        for face in data.polygons:
            face.use_smooth = True
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    return obj


def loft(name, rings, finish, smooth=True, caps=True):
    """Join clockwise sections along their axis, keeping the end panels flat."""
    n = len(rings[0])
    vertices = [p for section in rings for p in section]
    faces = []
    for k in range(len(rings) - 1):
        for i in range(n):
            a, b = k*n + i, k*n + (i+1) % n
            faces.append((a, a+n, b+n, b))
    if caps:
        faces.extend((tuple(range(n)), tuple(reversed(range(len(vertices)-n, len(vertices))))))
    obj = mesh(name, vertices, faces, finish, smooth)
    if caps:
        for f in obj.data.polygons[-2:]:
            f.use_smooth = False
    return obj


def box(name, center, size, finish, bevel=0.0, rotation=0.0):
    x, y, z = (v/2 for v in size)
    obj = loft(name, [[(a, -y, -z), (a, -y, z), (a, y, z), (a, y, -z)]
                      for a in (-x, x)], finish, False)
    obj.location = center
    obj.rotation_euler.y = rotation
    if bevel:
        mod = obj.modifiers.new('Edge radii', 'BEVEL')
        mod.width = min(bevel, min(size)*.48)
        mod.segments = 2
        mod.harden_normals = True
    return obj


def tube(name, points, radius, finish, sides=6):
    coords = [Vector(p) for p in points]
    rings = []
    normal = None
    for i, pos in enumerate(coords):
        tangent = (coords[min(i+1, len(coords)-1)] - coords[max(i-1, 0)]).normalized()
        if normal is None:
            up = Vector((0, 0, 1)) if abs(tangent.z) < .9 else Vector((0, 1, 0))
            normal = tangent.cross(up).normalized()
        cross = normal.cross(tangent).normalized()
        normal = tangent.cross(cross).normalized()
        rings.append([pos + radius*(normal*cos(j*2*pi/sides) + cross*sin(j*2*pi/sides))
                      for j in range(sides)])
    return loft(name, rings, finish)


def revolve(name, x, y, z, profile, finish, steps=24, caps=True):
    rings = [[(x+r*cos(i*2*pi/steps), y+offset, z+r*sin(i*2*pi/steps))
              for i in range(steps)] for offset, r in profile]
    return loft(name, rings, finish, caps=caps)


def skin(name, rows, finish, direction):
    """Open surface for inset glazing and body appliqués, facing outwards."""
    n = len(rows[0])
    vertices = [Vector(p) for row in rows for p in row]
    faces = []
    for j in range(len(rows)-1):
        for i in range(n-1):
            a = n*j+i
            face = (a, a+1, a+1+n, a+n)
            normal = (vertices[a+1]-vertices[a]).cross(vertices[a+n]-vertices[a])
            faces.append(face if normal.dot(Vector(direction)) > 0 else face[::-1])
    return mesh(name, vertices, faces, finish, True)


def wheel(x, side, width, radius, heavy=False):
    r = radius
    d = r*(.34 if heavy else .32)
    y = side*(width - d - .012)
    revolve('Tyre', x, y, r, [(-d, .62*r), (-d, .86*r), (-.86*d, .97*r),
            (-.64*d, r), (.64*d, r), (.86*d, .97*r), (d, .86*r), (d, .62*r)], 'graphite')
    face = y + side*d
    revolve('Machined rim', x, face, r, [(-.009, .68*r), (.009, .68*r)], 'chrome')
    revolve('Wheel recess', x, face+.012*side, r, [(-.005, .59*r), (.005, .59*r)], 'slate')
    revolve('Hub', x, face+.018*side, r, [(-.016, .25*r), (.016, .25*r)], 'chrome', 16)
    spoke_count = 8 if heavy else 6
    for j in range(spoke_count):
        a = j*2*pi/spoke_count
        # A slight sweep gives the spokes depth even at three-quarter views.
        def section(f, angle, spread):
            points = []
            for delta, depth in ((-spread, .014), (spread, .014), (spread, .026), (-spread, .026)):
                points.append((x+r*f*cos(angle+delta), face+depth*side, r+r*f*sin(angle+delta)))
            return points if side > 0 else points[::-1]
        loft('Spoke', [section(.19, a, .33), section(.635, a+.12, .115)], 'pale', False)


def coachwork(stations, width, axles, radius, sill, finish):
    """Loft the shell around true semicircular openings at each axle."""
    arch = radius*1.13
    slices = [(x, sill) for x, _, _ in stations if all(abs(x-c) > arch+.019 for c in axles)]
    for cx in axles:
        slices.extend([(cx-arch-.019, sill), (cx+arch+.019, sill)])
        slices.extend((cx-arch*cos(pi*j/16), radius+arch*sin(pi*j/16)) for j in range(17))
    slices.sort(key=lambda p: p[0])
    rings = []
    for x, bottom in slices:
        for (a, wa, za), (b, wb, zb) in zip(stations, stations[1:]):
            if a-1e-6 <= x <= b+1e-6:
                t = (x-a)/(b-a)
                w = width*(wa*(1-t)+wb*t)
                z = za*(1-t)+zb*t
                break
        h = z-bottom
        profile = [(.905*w, bottom), (.975*w, bottom+h*.12), (w, bottom+h*.32),
                   (w, bottom+h*.68), (.988*w, bottom+h*.84), (.945*w, bottom+h*.94),
                   (.82*w, bottom+h*.99)]
        rings.append([(x, -y, level) for y, level in profile] + [(x, 0, z)] +
                     [(x, y, level) for y, level in reversed(profile)])
    loft('Sculpted body', rings, finish)
    length = axles[-1]-axles[0]+radius*2.85
    box('Underbody', ((axles[0]+axles[-1])/2, 0, sill+.1), (length, 2*width-1.6*radius, .2), 'slate', .035)
    for side in (-1, 1):
        for cx in axles:
            wheel(cx, side, width, radius, radius > .4)
            edge = [(cx-arch*cos(pi*i/16), side*width*.987, radius+arch*sin(pi*i/16)) for i in range(17)]
            tube('Rolled arch', edge, .013, 'chrome', 5)
        x1, x2 = axles[0]+arch, axles[-1]-arch
        box('Rocker', ((x1+x2)/2, side*(width-.045), sill+.03), (x2-x1, .07, .058), 'slate', .015)


def car():
    axles = (-1.345, 1.345)
    coachwork([(-2.205, .81, .79), (-2.17, .92, .88), (-2.075, .98, .915),
               (-1.78, 1, .93), (-.95, 1, .93), (.8, 1, .93), (1.50, 1, .88),
               (1.93, .977, .827), (2.105, .92, .772), (2.195, .79, .716)],
              .895, axles, .327, .155, 'ivory')

    # The cabin sections define roof camber, the swept rear screen and the rake
    # of the A pillars. Glazing follows those same sections with a small reveal.
    sections = [(-1.77, .905), (-1.62, 1.006), (-1.31, 1.211), (-1., 1.382),
                (-.88, 1.426), (-.74, 1.447), (-.33, 1.46), (.075, 1.445),
                (.238, 1.404), (.385, 1.331), (.758, 1.098), (.986, .938), (1.115, .858)]
    def side_y(z):
        return .854 - .243*(z-.82)
    def roof(x, z):
        w = side_y(z-.078)
        return [(x, a*w, z-dz) for a, dz in
                ((-.91, .023), (-.72, .009), (0, 0), (.72, .009), (.91, .023))]
    rings = []
    for x, z in sections:
        base = min(.815, z-.14)
        left = [(x, -side_y(base), base), (x, -side_y(z-.078), z-.078),
                (x, -side_y(z-.078)*.978, z-.044)]
        rings.append(left + roof(x, z) + [(a, -b, c) for a, b, c in reversed(left)])
    loft('Cambered roof', rings, 'ivory')
    for start, end in ((1, 5), (8, 12)):
        skin('Windscreen', [[(a, b, c+.008) for a, b, c in roof(x, z)] for x, z in sections[start:end]],
             'glass', (0, 0, 1))
    for s in (-1, 1):
        def window(x, low, high):
            return [(x, s*(side_y(z)+.005), z) for z in (low, high)]
        for panes in (
            [(-1.43, 1.017, 1.035), (-1.19, .997, 1.18), (-.944, .98, 1.30),
             (-.79, .974, 1.343), (-.33, .958, 1.357), (-.222, .955, 1.354)],
            [(-.151, .954, 1.354), (.103, .948, 1.338), (.243, .946, 1.294),
             (.615, .939, 1.067), (.758, .936, .954)],
        ):
            skin('Side glass', [window(*v) for v in panes], 'glass', (0, s, 0))
        tube('Window trim', [(-1.425, s*.81, 1.012), (-.88, s*.823, .965),
                             (-.18, s*.829, .945), (.756, s*.834, .929)], .011, 'chrome')
        tube('B pillar', [(-.185, s*.826, .949), (-.185, s*.73, 1.36)], .034, 'slate')
        for xx, toe in ((-1.15, -.92), (-.186, -.19), (.863, .885)):
            tube('Door reveal', [(xx, s*.849, .913), (xx*.974, s*.889, .805),
                                 (toe, s*.898, .56), (toe, s*.897, .385),
                                 (toe*.962, s*.868, .245)], .006, 'slate', 4)
        tube('Shoulder crease', [(-1.77, s*.873, .814), (-.92, s*.887, .785),
                                (.924, s*.888, .766), (1.77, s*.878, .753)], .009, 'pale')
        for x in (-.92, .035):
            box('Door handle', (x, s*.891, .717), (.167, .028, .031), 'chrome', .014)
        tube('Mirror arm', [(.693, s*.826, .923), (.666, s*.94, .969)], .025, 'slate')
        box('Mirror shell', (.66, s*.977, .99), (.135, .154, .092), 'ivory', .044)
        box('Mirror glass', (.59, s*.977, .99), (.009, .112, .064), 'glass', .004)
        # Lamp clusters follow the bumper corners.
        lamp = [(2.208, .424, .546), (2.208, .69, .551), (2.147, .803, .581),
                (2.075, .855, .62), (1.952, .881, .669)]
        skin('Headlamp', [[(x, s*y, z), (x, s*y, z+dz)]
                          for (x, y, z), dz in zip(lamp, (.137, .139, .122, .098, .039))],
             'chrome', (1, s, 0))
        tube('Running light', [(x+.004, s*(y+.005), z+.024) for x, y, z in lamp], .013, 'pale')
        tube('Headlight bezel', [(x+.002, s*(y+.003), z) for x, y, z in lamp], .009, 'slate')
        skin('Tail lamp', [[(x, s*y, z), (x, s*y, z+dz)] for x, y, z, dz in
             ((-2.216, .297, .612, .091), (-2.216, .71, .586, .136),
              (-2.18, .832, .617, .128), (-2.092, .887, .647, .107), (-1.91, .902, .726, .039))],
             'accent', (-1, s, 0))
        box('Lower air duct', (2.179, s*.622, .363), (.072, .24, .12), 'slate', .03)
    box('Grille surround', (2.19, 0, .557), (.057, .839, .226), 'chrome', .025)
    box('Grille', (2.211, 0, .557), (.022, .785, .185), 'graphite', .01)
    for z in (.511, .559, .607):
        box('Louvre', (2.224, 0, z), (.006, .749, .011), 'slate')
    box('Lower grille', (2.188, 0, .32), (.06, .915, .117), 'graphite', .028)
    box('Rear plate', (-2.212, 0, .524), (.024, .45, .116), 'pale', .01)
    box('Rear valence', (-2.183, 0, .242), (.078, 1.36, .108), 'slate', .03)


def high_roof(sections, belt, width, taper, finish):
    """Upper body for upright vehicles with a rounded cant rail and roof."""
    def side(z):
        return width - (z-belt)*taper
    def roof(x, level):
        w = side(level-.14)
        return [(x, w*f, level-drop) for f, drop in
                ((-.935, .037), (-.84, .013), (0, 0), (.84, .013), (.935, .037))]
    rings = []
    for x, level in sections:
        top = level-.14
        left = [(x, -side(belt), belt), (x, -side(top), top),
                (x, -.982*side(top), level-.078)]
        rings.append(left + roof(x, level) + [(a, -y, z) for a, y, z in reversed(left)])
    loft('Passenger compartment', rings, finish)

    def window(s, borders):
        rows = [[(x, s*(side(z)+.006), z) for z in (low, high)] for x, low, high in borders]
        skin('Passenger glass', rows, 'glass', (0, s, 0))
    return side, roof, window


def van():
    axles = (-1.492, 1.483)
    coachwork([(-2.407, .918, 1.114), (-2.366, .977, 1.118), (-2.272, 1, 1.118),
               (1.795, 1, 1.118), (2.107, .978, 1.074), (2.34, .924, .991), (2.408, .835, .926)],
              .974, axles, .347, .19, 'ivory')
    sections = [(-2.365, 1.903), (-2.3, 1.994), (-2.172, 2.033),
                (-.7, 2.05), (.82, 2.039), (1.136, 2.012), (1.316, 1.939),
                (1.406, 1.853), (1.785, 1.357), (1.94, 1.166), (2.04, 1.088)]
    side, roof, window = high_roof(sections, .90, .953, .086, 'ivory')
    skin('Windscreen', [[(a+.012, b, c+.007) for a, b, c in roof(x, z)]
                        for x, z in sections[6:10]], 'glass', (1, 0, 1))
    box('Tailgate glazing', (-2.373, 0, 1.5), (.021, 1.57, .669), 'glass', .009)
    for s in (-1, 1):
        for start, end in ((-2.217, -1.297), (-1.212, .109)):
            window(s, [(start, 1.229, 1.73), (start+.077, 1.16, 1.829),
                       (end-.047, 1.16, 1.829), (end, 1.193, 1.765)])
        window(s, [(.204, 1.17, 1.765), (.24, 1.136, 1.828), (1.101, 1.13, 1.82),
                   (1.214, 1.13, 1.771), (1.354, 1.135, 1.61),
                   (1.674, 1.149, 1.20), (1.694, 1.159, 1.168)])
        box('Sill trim', (-.214, s*.947, 1.067), (4.21, .031, .124), 'pale', .014)
        tube('Door glass belt', [(-2.175, s*.94, 1.134), (1.72, s*.94, 1.1)], .016, 'chrome')
        tube('Rub rail', [(-2.34, s*.957, .792), (-2.22, s*.978, .792), (1.87, s*.975, .792)], .029, 'slate')
        tube('Sliding door track', [(-2.17, s*.963, .981), (-.92, s*.963, .981)], .014, 'slate')
        for x, bottom_x in ((-1.255, -1.03), (.156, .156), (1.74, 1.015)):
            tube('Door seam', [(x, s*(side(1.844 if x < 1.5 else 1.15)+.003), 1.844 if x < 1.5 else 1.15),
                               (x, s*.94, 1.08), (bottom_x, s*.965, .94),
                               (bottom_x, s*.979, .58), (bottom_x, s*.951, .3)], .007, 'slate', 4)
        for x in (-.12, .352):
            box('Pull', (x, s*.956, 1.034), (.166, .051, .038), 'chrome', .016)
        tube('Mirror bracket', [(1.548, s*.935, 1.15), (1.546, s*1.048, 1.212)], .026, 'slate')
        box('Mirror', (1.534, s*1.063, 1.272), (.135, .143, .188), 'slate', .048)
        box('Reflector', (1.464, s*1.063, 1.277), (.01, .115, .159), 'chrome')
        box('Rear light', (-2.398, s*.834, .998), (.076, .115, .55), 'accent', .03)
        box('Reverse lamp', (-2.437, s*.834, 1.021), (.008, .099, .074), 'pale')
        lamp = [(2.428, .44, .644), (2.428, .797, .653), (2.351, .919, .697),
                (2.176, .957, .756)]
        skin('Front light', [[(x, s*y, z), (x, s*y, z+dz)]
                             for (x, y, z), dz in zip(lamp, (.19, .202, .167, .086))],
             'chrome', (1, s, 0))
        tube('Running light', [(x+.003, s*(y+.004), z+.016) for x, y, z in lamp], .011, 'pale')
        box('Roof rail', (-.56, s*.717, 2.024), (3.063, .049, .059), 'chrome', .021)
    box('Tailgate pull', (-2.41, 0, 1.028), (.05, .572, .066), 'chrome', .02)
    box('Rear plate', (-2.416, 0, .773), (.025, .439, .114), 'pale', .01)
    for s in (-1, 1):
        box('Bumper', (s*2.39, 0, .382), (.12, 1.736, .208), 'slate', .055)
    box('Radiator', (2.415, 0, .723), (.047, .85, .303), 'graphite', .022)
    for z in (.615, .682, .749, .816):
        box('Radiator blade', (2.44, 0, z), (.016, .803, .021), 'chrome')
    box('Air intake', (2.446, 0, .378), (.015, .99, .14), 'graphite')


def bus():
    axles = (-2.725, 2.725)
    coachwork([(-4.704, .921, 1.30), (-4.638, .978, 1.30), (-4.487, 1, 1.30),
               (4.466, 1, 1.30), (4.654, .967, 1.30), (4.709, .896, 1.30)],
              1.238, axles, .462, .215, 'ivory')
    sections = [(-4.683, 2.855), (-4.566, 3.002), (-4.341, 3.043),
                (-3.83, 3.052), (3.83, 3.052), (4.367, 3.037),
                (4.559, 2.991), (4.625, 2.915), (4.675, 2.659), (4.708, 1.352)]
    side, roof, window = high_roof(sections, .978, 1.223, .022, 'ivory')
    skin('Panoramic windscreen', [[(x+.016, b, c+.009) for _, b, c in roof(x, z)]
                                   for x, z in sections[7:]], 'glass', (1, 0, 0))
    box('Route board', (4.699, 0, 2.655), (.045, 1.574, .215), 'graphite', .022)
    for y, size in ((-.557, .18), (-.161, .46), (.373, .455)):
        box('Route indicator', (4.725, y, 2.663), (.01, size, .051), 'pale')
    box('Rear glass', (-4.686, 0, 2.071), (.026, 2.12, 1.19), 'glass', .012)
    for z in (.714, .784, .854, .924, .994, 1.064):
        box('Engine grille', (-4.711, 0, z), (.027, 1.46, .037), 'slate')
    box('Roof ventilation', (-1.91, 0, 3.015), (2.744, 1.417, .16), 'pale', .077)
    for x in (-2.78, -2.52, -2.26, -2., -1.74, -1.48, -1.22, -.96):
        box('Vent', (x, 0, 3.097), (.085, 1.093, .008), 'chrome')
    for s in (-1, 1):
        # Near-side doors extend to the step, interrupting both waist stripes.
        bays = [(-4.451, -3.25), (-3.205, -1.955), (-1.91, -.635), (-.59, .626),
                (.671, 1.93), (1.975, 3.237), (3.282, 4.432)]
        for index, (a, b) in enumerate(bays):
            if s < 0 and index in (3, 6):
                center = (a+b)/2
                box('Door gasket', (center, -1.245, 1.532), (b-a, .033, 2.415), 'slate')
                for offset in (-.245, .245):
                    x = center+(b-a)*offset
                    box('Boarding door', (x, -1.265, 1.571), ((b-a)*.459, .018, 2.257), 'glass')
                    box('Kick panel', (x, -1.278, .51), ((b-a)*.44, .026, .105), 'chrome')
                    box('Door bar', (x, -1.278, 1.277), ((b-a)*.456, .021, .058), 'chrome')
            else:
                window(s, [(a, 1.535, 2.553), (a+.07, 1.456, 2.659),
                           (b-.07, 1.456, 2.659), (b, 1.535, 2.553)])
                box('Vent window divider', ((a+b)/2, s*1.201, 2.289), ((b-a)*.998, .018, .039), 'slate')
        stripes = [(-4.466, -.596), (.635, 3.271)] if s < 0 else [(-4.466, 4.466)]
        for a, b in stripes:
            box('Waist stripe', ((a+b)/2, s*1.225, 1.271), (b-a, .035, .212), 'coat')
            box('Pinstripe', ((a+b)/2, s*1.24, 1.081), (b-a, .025, .041), 'slate')
        for x in (-4.246, -3.444, -1.996, -.706, .708, 1.997, 3.376):
            if x > 3.25 and s < 0:
                continue
            box('Access panel joint', (x, s*1.239, .707), (.012, .011, .586), 'chrome')
        tube('Mirror arm', [(4.41, s*1.154, 2.745), (4.518, s*1.343, 2.729),
                            (4.704, s*1.385, 2.641)], .026, 'slate')
        box('Mirror case', (4.702, s*1.388, 2.474), (.097, .137, .359), 'slate', .044)
        box('Headlight bezel', (4.692, s*.842, .804), (.081, .466, .208), 'slate', .04)
        box('Lamp', (4.734, s*.842, .817), (.03, .362, .113), 'pale', .014)
        box('Tail lamp', (-4.704, s*1.011, .825), (.067, .137, .58), 'accent', .022)
        box('Bumper', (s*4.694, 0, .383), (.114, 2.179, .188), 'slate', .054)
    box('Front plate', (4.718, 0, .691), (.026, .544, .14), 'chrome')
    box('Lower intake', (4.752, 0, .38), (.01, 1.281, .08), 'graphite')


def bicycle():
    rear, front = -.544, .544
    radius = .336
    for cx in (rear, front):
        # Round tyre shoulders and shallow forged rims, both hollow.
        rubber = [(.021*sin(a*pi/4), .315+.021*cos(a*pi/4)) for a in range(9)]
        revolve('Bicycle tyre', cx, 0, radius, rubber, 'graphite', 40, False)
        revolve('Wheel rim', cx, 0, radius, [(-.014, .282), (-.014, .301), (.014, .301),
                (.014, .282), (-.014, .282)], 'chrome', 40, False)
        revolve('Axle', cx, 0, radius, [(-.071, .024), (.071, .024)], 'slate', 12)
        for i in range(20):
            a = 2*pi*i/20
            y = .037 if i % 2 == 0 else -.037
            tube('Spoke', [(cx+.018*cos(a+.3), y, radius+.018*sin(a+.3)),
                           (cx+.289*cos(a), 0, radius+.289*sin(a))], .0023, 'chrome', 4)
        # Fenders and a matched pair of stays.
        start, end = (.51, 3.03) if cx == rear else (.76, 2.69)
        path = [(cx+.354*cos(start+(end-start)*i/18), radius+.354*sin(start+(end-start)*i/18))
                for i in range(19)]
        loft('Mudguard', [[(cx+(x-cx)*scale, y, radius+(z-radius)*scale)
                           for y, scale in ((.026, 1), (.021, 1.028), (-.021, 1.028), (-.026, 1))]
                          for x, z in path], 'pale')
        for s in (-1, 1):
            mount = path[-1 if cx == rear else 0]
            tube('Fender stay', [(cx, s*.044, radius), (mount[0], s*.024, mount[1])], .004, 'chrome', 5)

    drive = (-.095, 0, .295)
    seat = (-.229, 0, .762)
    head = (.36, 0, .828)
    fork = (.396, 0, .697)
    tube('Down tube', [drive, fork], .024, 'ivory', 10)
    tube('Top tube', [seat, head], .019, 'ivory', 10)
    tube('Seat tube', [drive, (-.242, 0, .816)], .021, 'ivory', 10)
    tube('Head tube', [fork, (.351, 0, .876)], .031, 'coat', 10)
    tube('Seatpost', [seat, (-.265, 0, .902)], .015, 'chrome', 8)
    for s in (-1, 1):
        hub = (rear, s*.055, radius)
        tube('Chain stay', [hub, (-.22, s*.052, .31), drive], .012, 'ivory', 7)
        tube('Seat stay', [hub, (-.326, s*.041, .66), seat], .011, 'ivory', 7)
        tube('Fork blade', [fork, (.416, s*.048, .631), (.479, s*.049, .42),
                            (.504, s*.049, .365), (front, s*.049, radius)], .015, 'coat', 8)
        tube('Saddle spring', [(-.265, s*.012, .883), (-.336, s*.042, .919)], .006, 'slate')
        tube('Rear rack', [(-.714, s*.064, .72), (-.414, s*.064, .72),
                            (-.337, s*.047, .696)], .007, 'chrome')
        tube('Rack stay', [(-.684, s*.064, .72), (rear, s*.064, radius),
                          (-.42, s*.064, .72)], .006, 'chrome')
    for x in (-.714, -.566, -.414):
        tube('Rear carrier crossbar', [(x, -.065, .72), (x, .065, .72)], .006, 'chrome')
    loft('Saddle', [[(x, -w*.72, z-.025), (x, -w, z), (x, -w*.76, z+.014),
                     (x, 0, z+.018), (x, w*.76, z+.014), (x, w, z), (x, w*.72, z-.025)]
                    for x, w, z in ((-.389, .048, .946), (-.355, .079, .948),
                                    (-.299, .081, .944), (-.237, .048, .939),
                                    (-.168, .024, .94), (-.128, .019, .941))], 'slate')
    tube('Stem', [(.365, 0, .829), (.318, 0, 1.008), (.36, 0, 1.034),
                  (.427, 0, 1.043)], .014, 'chrome', 10)
    tube('Handlebars', [(.326, -.287, 1.081), (.392, -.148, 1.073), (.427, -.095, 1.043),
                        (.427, .095, 1.043), (.392, .148, 1.073), (.326, .287, 1.081)], .012, 'chrome', 10)
    for s in (-1, 1):
        tube('Grip', [(.326, s*.287, 1.081), (.373, s*.186, 1.075)], .019, 'graphite', 10)
        tube('Brake lever', [(.377, s*.18, 1.073), (.398, s*.199, 1.047),
                              (.371, s*.274, 1.043)], .006, 'slate')
        tube('Brake cable', [(.398, s*.199, 1.047), (.485, s*.112, .989), (.481, s*.087, .873),
                              (.422, s*.041, .782), (.396, s*.027, .7)], .003, 'slate', 5)
    revolve('Bottom bracket', drive[0], 0, drive[2], [(-.071, .027), (.071, .027)], 'slate', 12)
    revolve('Chainring', drive[0], -.065, drive[2], [(-.006, .089), (.006, .089)], 'chrome')
    revolve('Chainring relief', drive[0], -.073, drive[2], [(-.004, .059), (.004, .059)], 'slate', 20)
    revolve('Sprocket', rear, -.065, radius, [(-.005, .041), (.005, .041)], 'slate', 16)
    for s in (-1, 1):
        tube('Chain', [(rear-.006, -.065, radius+s*.041),
                       (drive[0], -.065, drive[2]+s*.09)], .005, 'graphite', 5)
        crank = (drive[0]+s*.122, s*.086, drive[2]+s*.105)
        tube('Crank', [(drive[0], s*.069, drive[2]), crank], .013, 'chrome', 8)
        box('Pedal', (crank[0], s*.131, crank[2]), (.069, .099, .023), 'slate', .009)
    box('Rear reflector', (-.708, 0, .729), (.027, .055, .044), 'accent', .01)


def build(kind: str):
    if kind == 'car':
        car()
    elif kind == 'van':
        van()
    elif kind == 'bus':
        bus()
    elif kind == 'bicycle':
        bicycle()
    else:
        raise ValueError(kind)
