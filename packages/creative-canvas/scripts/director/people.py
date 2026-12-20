"""Clothed director figures. Sections are drafted in centimetres, facing -Y."""

from math import cos, sin, pi, radians, copysign
from collections import defaultdict

import bpy
import bmesh
from mathutils import Vector


def _power(x, exponent):
    return copysign(abs(x) ** exponent, x)


class _Figure:
    def __init__(self, kind):
        self.kind = kind
        self.seated = kind == "person-seated"
        self.tall = kind == "person-tall"
        self.child = kind == "person-child"
        self.coat = "pale" if self.tall else "accent" if self.child else "coat"
        self.pants = "slate" if self.child or self.tall else "graphite"
        self.parts = defaultdict(lambda: ([], []))

    def shell(self, color, rings):
        """Close a set of ordered cross sections. No coincident pole vertices."""
        vertices, faces = self.parts[color]
        n = len(rings[0])
        first = len(vertices)
        for section in rings:
            vertices.extend(section)
        last = len(vertices) - n
        faces.append(tuple(reversed(range(first, first + n))))
        for a in range(first, last, n):
            for j in range(n):
                b, c = a + j, a + (j + 1) % n
                faces.append((b, c, c + n, b + n))
        faces.append(tuple(range(last, last + n)))

    def loft(self, color, sections, n=14, exponent=1, transform=None):
        # z, x, y, lateral radius, depth, optional pitch of the section.
        rings = []
        for z, x, y, w, d, *tilt in sections:
            pitch = radians(tilt[0]) if tilt else 0
            ring = []
            for j in range(n):
                a = j * 2 * pi / n
                u, v = _power(sin(a), exponent), -_power(cos(a), exponent)
                p = (x + w * u, y + d * v * cos(pitch), z + d * v * sin(pitch))
                ring.append(transform(*p) if transform else p)
            rings.append(ring)
        self.shell(color, rings)

    def cord(self, color, path, n=6):
        # Tapered welts, seam piping and small anatomical details.
        points = [Vector(row[:3]) for row in path]
        rings = []
        axis = None
        for i, p in enumerate(points):
            normal = (points[min(i + 1, len(path)-1)] - points[max(0, i-1)]).normalized()
            if axis is None:
                axis = normal.orthogonal().normalized()
            across = normal.cross(axis).normalized()
            axis = across.cross(normal).normalized()
            r = path[i][3]
            rings.append([tuple(p + r * (axis * cos(2*pi*j/n) + across * sin(2*pi*j/n))) for j in range(n)])
        self.shell(color, rings)

    def shoe(self, side, x, y, angle):
        # Asymmetric toe box, flared outsole, heel cup, tongue and laces.
        a = radians(side * angle)

        def last(u, v, z):
            u = u * (1 - .013 * (v + 7)) + side * .42 * sin((v + 7) * .25)
            return (x + u * cos(a) - v * sin(a), y + u * sin(a) + v * cos(a), z)
        self.loft("pale", [
            (0, 0, -6.2, 5.05, 12.7), (.4, 0, -6.4, 5.35, 13.3),
            (2.3, 0, -6.4, 5.4, 13.4), (2.7, 0, -6.35, 5.22, 13.25),
        ], 16, .72, last)
        self.loft("ivory", [
            (2.35, 0, -6.4, 5.21, 13.18), (3.2, 0, -6.33, 5.23, 13.13),
            (4.6, 0, -5.97, 5.06, 12.72), (5.3, 0, -4.95, 4.84, 11.46),
            (5.85, 0, -3.0, 4.59, 9.17), (7.7, 0, -1.56, 4.51, 7.35),
            (9.3, 0, -.49, 4.32, 5.98), (9.65, 0, -.35, 4.08, 5.65),
        ], 16, .77, last)
        for j in range(3):
            v, z = -11.2 + j * 1.52, 6.35 + j * .79
            self.cord("pale", [(*last(u, v - .22 * (u / 3)**2, z - .075 * u*u), .22)
                              for u in (-3.25, -1.9, 0, 1.9, 3.25)], 5)
        self.loft(self.pants, [(7.7, x, y, 3.83, 4.4), (15, x, y, 3.7, 4.2)], 10)

    def lower(self):
        # Bent knees are swept continuously from shin into thigh. The back of the
        # seated trouser leg ends on the seat plane, 46 cm above the soles.
        for side in (-1, 1):
            if self.seated:
                x, y = side * 14.4, -44 - 4 * side
                self.shoe(side, x, y, 9)
                self.loft(self.pants, [
                    (11.2, x, y, 5.95, 6.4), (12, x, y, 6, 6.5), (16, x, y, 5.8, 6.25),
                    (19, x, y+.6, 5.9, 6.45), (29, side*14, -42-2*side, 6.5, 7.1),
                    (38, side*13.5, -41, 6.85, 7.2), (43, side*13, -40.8, 7.1, 7.4, -7),
                    (47, side*12.7, -40, 7.35, 7.5, -25), (49.9, side*12.2, -38, 7.4, 7.7, -49),
                    (52, side*11.9, -34.8, 7.55, 7.8, -69), (53.3, side*11.3, -29.5, 7.9, 7.7, -83),
                    (54.3, side*10.2, -19, 8.7, 8.3, -88), (55.1, side*9.2, -9, 9.3, 9.1, -90),
                    (55.4, side*8.3, .5, 9.3, 9.4, -90), (55.6, side*8, 5.8, 8.7, 8.7, -90),
                    (56, side*8, 9.2, 7, 6.9, -90), (56, side*8, 11, 3.9, 4.6, -90),
                ], 14, .85)
                continue

            x = side * (14.2 if self.child else 12.7 if self.tall else 10.9)
            y = side * (-3.2 if self.tall else 3.7)
            knee = side * (11 if self.child else 9.8)
            self.shoe(side, x, y, 6 if side == 1 else 13)
            ankle = 5.5 if self.child else 6.65
            self.loft(self.pants, [
                (9.1, x, y, ankle, 6.7, -4), (10.1, x, y, ankle+.18, 6.9, -4),
                (13.2, x, y+.4, ankle-.24, 6.42, 6), (15, x, y-.25, ankle, 6.8, 4),
                (19, x, y, 6.15, 6.6), (31, (x+knee)/2, y*.74+1, 6.7, 7.35),
                (39, knee, y*.58+.35, 6.62, 7.1), (45, knee, y*.51-.74, 6.57, 7.1, -6),
                (46.5, knee, y*.5-1.22, 6.42, 7.15, -8), (48, knee, y*.5-1.1, 6.85, 7.45, -4),
                (51, knee, y*.5-1.5, 6.98, 7.5), (60, side*9, y*.28-.7, 7.35, 8.21),
                (72, side*8.85, 0, 8.43, 9.92), (78, side*8.62, .44, 8.84, 10.48),
                (84, side*8.2, .81, 9.17, 10.7), (91, side*7.8, .4, 8.8, 10.24),
                (97, side*7.55, 0, 8.2, 9.21),
            ], 14, .87)

        if self.seated:
            self.loft(self.pants, [(46, 0, 1, 10.2, 6), (48, 0, 1, 15.7, 9.85),
                                   (54, 0, 0, 17.3, 11.4), (65, 0, -1, 16.1, 11.5)], 16, .78)
        else:
            self.loft(self.pants, [(79.6, 0, .8, 4, 5), (82, 0, .75, 14, 9.8),
                                   (88, 0, .68, 17, 11.1), (97, 0, 0, 16.1, 10.5)], 16, .8)

    def hand(self, side, wrist):
        # Hand coordinates run from the wrist towards the middle fingertip.
        # Palms turn down across the knees, or inward beside the trousers.
        x, y, z = wrist

        def orient(u, v, length):
            if self.seated:
                return (x + side * (-.34 * length + v), y - .93 * length - .34 * v, z + u - .115*length - .19*max(0, length-9))
            return (x + side * u, y + v - .14 * length, z - length)
        self.loft("skin", [
            (-4.7 if self.seated else -3, 0, 0, 2.75, 3.5), (.8, 0, 0, 2.36, 3.09),
            (4, 0, -.2, 2.13, 3.72), (7.7, 0, -.1, 1.85, 3.7),
            (9.25, -.15, 0, 1.62, 3.39),
        ], 10, .75, orient)
        for i, length in enumerate((15.35, 16.1, 15.36, 13.92)):
            v = (i - 1.5) * 1.65
            curl = .3 if self.seated else 1.4
            self.loft("skin", [
                (7.7, -.1, v, 1.65, .95), (9.45, -.17, v, 1.38, .9),
                (11.8, -.32-curl*.27, v*1.01, 1.07, .82), (length-.76, -.7-curl, v*.99, .86, .76),
                (length, -.91-curl, v*.95, .49, .51),
            ], 6, 1, orient)
        self.cord("skin", [(*orient(u, v, d), r) for u, v, d, r in [
            (0, -2, 3.15, 1.65), (-.4, -3.3, 5.7, 1.57), (-1, -4.25, 7.9, 1.29),
            (-1.5, -4.48, 9.7, .97), (-1.8, -4.4, 10.4, .54),
        ]], 8)

    def shoulder(self, z):
        return -(z - 90) * .125 if self.seated else 0

    def arm(self, side):
        # Wrist-to-shoulder sections. Negative pitch follows a flexed elbow.
        if self.seated:
            x, y, z = side * 14.75, -31.35, 62.7
            sections = [
                (63.7, side*15.4, -29.4, 3.72, 4.25, -60),
                (65.6, side*16.5, -26.6, 3.82, 4.45, -58),
                (68, side*18.3, -23.5, 4.6, 5, -53),
                (71.2, side*20.35, -18.8, 5.06, 5.62, -51),
                (74.3, side*21.75, -14.75, 5.36, 5.84, -44),
                (77.3, side*22.35, -11.1, 5.8, 6.1, -36),
                (80.5, side*22.45, -8.3, 5.82, 6.22, -19),
                (84.9, side*21.97, -6.4, 5.9, 6.16, -8),
                (95.9, side*20.92, -5.83, 6.34, 7.17),
                (103, side*19.92, -6.75, 6.47, 7.22),
                (107, side*19.13, -6.95, 5.52, 6.39),
                (109.17, side*18.18, -6.65, 4.14, 4.97),
                (110.2, side*17.34, -6.61, 2.81, 3.32),
            ]
        else:
            x, y, z = side * (25.1 if self.child else 23.8), -8.6 - side*2.6, 85
            elbow = side * 23.2
            sections = [
                (86.7, x, y+.55, 3.89, 4.29, -16), (90.3, x, y+1.52, 4, 4.45, -16),
                (91, x, y+1.65, 4.64, 5.11, -16), (95.8, x, y+2.9, 4.82, 5.2, -16),
                (104, (elbow+x)/2, y*.33+.52, 5.42, 5.95, -13),
                (110.9, elbow, -.4*side, 5.75, 6.1, -14),
                (112.4, elbow, .88-.4*side, 5.49, 5.96, 4),
                (114, elbow, 1.3-.4*side, 5.78, 6.22, 5),
                (116.1, side*22.89, 1.19, 5.5, 5.82, 2),
                (126.1, side*21.89, .3, 6.13, 6.95),
                (136, side*20.1, 0, 6.34, 7.11),
                (140.1, side*19.66, -.19, 5.93, 6.71),
                (142.7, side*18.67, -.24, 4.56, 5.64),
                (144.1, side*17.71, -.2, 2.56, 3.68),
            ]
        self.loft(self.coat, sections, 14, .94)
        cuff = [(a, b, c, r+.14, d+.16, pitch) for a, b, c, r, d, pitch in sections[:2]]
        self.loft("ivory" if not self.child else "accent", cuff, 14, .93)
        self.hand(side, (x, y, z))

    def torso(self):
        drop = 34 if self.seated else 0
        rows = [
            (84, .4, 18.9, 12.84), (85, .4, 19, 12.84),
            (92, .27, 18.84, 12.62), (100, .1, 17.95, 11.89),
            (108, -.28, 16.34, 11.66), (115, -.18, 16.7, 11.88),
            (124, -.72, 18.06, 12.79), (131, -.76, 19.27, 13.09),
            (137, -.48, 20.42, 11.89), (140, -.05, 21.19, 10.81),
            (142.3, 0, 20.7, 9.63), (144.5, 0, 17.17, 8.32),
            (146.8, .4, 9.31, 7.42), (147.1, .9, 6.38, 6.49),
        ]
        if self.tall or self.child or self.seated:
            rows = [(91, .4, 18.4, 12.14), (95, .3, 18.5, 12.12),
                    (96, .2, 18.97, 12.28)] + [(z, y, w+1.2 if z < 137 else w, d+.38)
                                                for z, y, w, d in rows[3:]]
        if self.seated:
            rows = [(z, y, w+1.11, d+.7) if z < 97 else (z,y,w,d) for z,y,w,d in rows]
        self.loft(self.coat, [(z-drop, 0, y+self.shoulder(z), w, d) for z, y, w, d in rows], 24, .84)

        def front(x, z, depth=.1):
            for low, high in zip(rows, rows[1:]):
                if low[0] <= z <= high[0]:
                    t = (z-low[0]) / (high[0]-low[0])
                    y, w, d = (a + (b-a)*t for a, b in zip(low[1:], high[1:]))
                    y += self.shoulder(z) - d * (1 - min(1, abs(x)/w)**(2/.84))**(.84/2)
                    return (x, y-depth, z-drop)

        def panel(color, shape, lift=.42):
            # Two contour lines joined by a soft folded edge.
            self.shell(color, [[front(a, z, -.34), front(b, z, -.34), front(b, z, lift), front(a, z, lift)]
                               for z, a, b in shape])

        if self.child:
            self.loft("accent", [(143, 0, 4.4, 11.1, 12.9), (146, 0, 4, 12, 13.6),
                                 (149, 0, 4, 11.6, 13.9), (151.8, 0, 4, 8.6, 10.53)], 18)
            self.loft("accent", [(121, 0, 11.7, 3.24, 1.5), (128, 0, 12.25, 10.8, 3.83),
                                 (141, 0, 12.11, 13.24, 5.12), (147, 0, 9, 11.7, 6)], 14)
            for side in (-1, 1):
                self.cord("ivory", [(*front(side*x, z, .48), .29) for z, x in
                                   [(145, 3.9), (139, 3.22), (134, 3.57), (128+side, 3.41)]])
                panel("accent", [(97, 0, side*12), (101, 0, side*12.56), (110, 0, side*7.6), (111, 0, side*7.27)], .88)
                self.cord("pale", [(*front(side*x, z, 1), .2) for z, x in [(101, 12.5), (105, 10.27), (110, 7.58)]])
        else:
            self.loft("ivory", [(144-drop, 0, self.shoulder(144), 7.47, 7.61),
                                (147-drop, 0, self.shoulder(147), 6.78, 7.39),
                                ((150.1 if self.tall else 147.85)-drop, 0, self.shoulder(148), 6.31, 7)], 18)
            if self.tall:
                panel("coat", [(124.8, -.1, .1), (126.9, -1.91, 1.91), (141.2, -1.14, 1.14),
                               (143, -.97, .97), (145.5, -2, 2), (146.8, -1.42, 1.42)], 1.11)
            for side in (-1, 1):
                # Inset shirt, rolled lapel, pocket welt.
                panel("ivory", [(121, 0, .7*side), (132, 0, 3.77*side), (140, 0, 5.82*side),
                                 (145, 0, 6.57*side), (146.8, 0, 6.21*side)], .47)
                panel(self.coat, [(118, .13*side, .6*side), (129, 2.13*side, 5.82*side),
                                  (137, 4.05*side, 10.82*side), (139, 4.62*side, 8.11*side),
                                  (140, 5.1*side, 10.83*side), (145, 5.7*side, 8.11*side),
                                  (146.8, 5.98*side, 7.01*side)], 1.05)
                panel(self.coat, [(101, 7.31*side, 8.7*side), (102, 7.18*side, 14.42*side),
                                  (103.4, 13.1*side, 14.31*side)], .81)
            self.cord(self.coat, [(*front(.52, z, .03), .24) for z, *_ in rows if z <= 124])
            for z in (99, 108, 117):
                x, y, h = front(-.77, z, .44)
                self.cord("slate", [(x, y+.7, h, .78), (x, y-.21, h, .78)], 8)

        self.loft("skin", [(140-drop, 0, self.shoulder(140), 7.4, 7.35),
                           (147-drop, 0, self.shoulder(147)-.18, 5.42, 6.31),
                           (153-drop, 0, self.shoulder(153)-.34, 5.09, 6.21),
                           (160-drop, 0, self.shoulder(160)-.54, 5.94, 6.76)], 16)
        for side in (-1, 1):
            self.arm(side)

    def head(self):
        # Chin at the origin, shallow eye sockets between the cheek and brow.
        # The first point on a facial contour is at the tip of the nose.
        head = _Figure(self.kind)
        profile = [
            (0, 1.72, -8.14, -3.7, .1), (.54, 3.61, -8.83, -.47, .15),
            (1.86, 5.18, -9.02, 3.7, .17), (2.76, 5.71, -8.85, 5.1, .28),
            (3.45, 5.97, -9.21, 6.4, .48), (4.13, 6.17, -9.11, 7.5, .64),
            (5.26, 6.46, -8.83, 8.42, .72), (5.68, 6.61, -8.87, 8.82, 2.43),
            (6.29, 6.89, -8.9, 9.16, 3.03), (6.83, 7.05, -8.93, 9.37, 2.6),
            (8.43, 7.54, -9.06, 9.96, 1.37), (9.94, 7.63, -8.67, 10.26, 1.11),
            (10.92, 7.61, -8.54, 10.41, .98), (11.95, 7.66, -9.08, 10.57, .7),
            (13.51, 7.93, -9.11, 10.4, .31), (15.78, 7.81, -8.79, 9.7, 0),
            (17.8, 7.25, -7.62, 8.36, 0), (19.54, 5.98, -5.95, 6.82, 0),
            (20.72, 4.04, -4, 4.53, 0), (21.36, 1.49, -1.2, 2.06, 0),
        ]
        angles = [radians(a) for a in (0, 5, 10, 17, 25, 36, 49, 64, 80, 97, 115, 137,
                                       159, 180, 201, 223, 245, 263, 280, 296, 311, 324, 335, 343, 350, 355)]
        rings = []
        for z, w, front, back, bridge in profile:
            section = []
            for a in angles:
                x, k = w * sin(a), max(0, cos(a))
                taper = (abs(x) / (1.24 if 5.6 <= z < 7 else 1.06))**2
                nose = bridge / (1 + taper*taper) * (.57 if self.child else .83)
                eye = max(0, 1 - abs(z-10.4)/1.6) * (.48 if abs(x) > 1.47 else 0)
                y = -back * min(cos(a), 0) + k**.79 * (front - nose + eye)
                section.append((x, y, z))
            rings.append(section)
        head.shell("skin", rings)

        for side in (-1, 1):
            def feature(color, pts):
                head.cord(color, [(side*x, y, z, r) for x, y, z, r in pts], 6)
            head.loft("skin", [(6.73, side*7, .43, .44, .7), (7.4, side*7.24, .41, .94, 1.33),
                               (9.4, side*7.58, .7, 1.15, 1.72), (11.14, side*7.75, .79, .95, 1.55),
                               (11.89, side*7.65, .8, .56, 1.06)], 9)
            feature("skin", [(8.11, -.22, 7.77, .19), (8.56, -.1, 9.15, .33),
                             (8.52, .7, 10.51, .33), (8.2, 1.81, 10.8, .15)])
            # The eye follows the curve of the socket. Recess its rear half
            # in the head so the lid shadow still reads from three quarters.
            feature("ivory", [(1.71, -8.09, 10.18, .12), (2.45, -7.88, 10.16, .4),
                              (3.15, -7.58, 10.14, .48), (3.84, -7.31, 10.14, .39),
                              (4.54, -6.94, 10.25, .1)])
            feature("hair", [(3.03, -7.97, 9.89, .24), (3.07, -7.97, 10.18, .38),
                             (3.1, -7.98, 10.43, .35)])
            feature("hair", [(1.58, -8.31, 10.13, .055), (2.19, -8.19, 10.44, .1),
                             (3, -7.99, 10.59, .13), (3.89, -7.54, 10.51, .11),
                             (4.67, -6.94, 10.22, .05)])
            feature("hair", [(1.33, -9.1, 11.94, .091), (2.26, -8.86, 12.16, .226),
                             (3.57, -8.39, 12.42, .239), (4.42, -7.91, 12.26, .16),
                             (5.36, -7.09, 11.78, .052)])
        head.cord("accent", [(-2.34, -8.9, 3.69, .037), (-1.54, -9.14, 3.54, .104),
                             (-.6, -9.62, 3.62, .134), (0, -9.66, 3.55, .11),
                             (.6, -9.62, 3.62, .134), (1.54, -9.14, 3.54, .104),
                             (2.34, -8.9, 3.69, .037)], 6)

        long = not (self.child or self.tall or self.seated)
        # Follow the forehead, temples, ears and nape as the hairline climbs.
        hair = []
        for t, w, d, z, dx in [
            (0, 7.07, 8.05, 0, 0), (.08, 8.04, 9.82, 0, 0),
            (.32, 8.49, 10.42, 0, -.19), (.71, 8.72, 10.86, 0, -.48),
            (1, 8.54, 10.15, 17.64, -.55), (1, 7.87, 9.03, 19.76, -.72),
            (1, 6.41, 7.36, 21.34, -.93), (1, 4.12, 4.92, 22.53, -.87),
            (1, 1.52, 1.9, 23, -.75),
        ]:
            section = []
            for j in range(24):
                a = 2*pi*j/24
                k, q = cos(a), sin(a)
                fringe = (1.11 * sin(3*a+.49) + .62*cos(6*a)) * max(0, k)
                line = 10.87 + 5.32*k + fringe
                if self.child:
                    line -= 2.49*max(0, k)
                if long and k < .4:
                    line -= min(1, (.4-k)*3.16) * 8.63
                h = z or line + (17.64-line) * t
                extra = (1-t) * (1.29 if long else 0) * (1-max(k, 0))
                section.append((dx + q*(w+extra), .47 - k*(d+extra), h))
            hair.append(section)
        head.shell("hair", hair)
        for side in (-1, 1):
            nape = 8.3 if not long else 1.21
            head.loft("hair", [
                (nape, side*7.51, -2.54, .37, .68),
                (nape + 2, side*7.7, -2.69, .78, 1.32),
                (13.4, side*7.18, -3.53, 1.23, 2.52),
                (15.9, side*6.29, -4.11, 1.48, 3.27),
                (18.1, side*5.61, -4.26, 1.24, 2.67),
            ], 9)
        if not long:
            # A swept forelock, with a lower fringe on the child.
            h = 13.51 if self.child else 16.11
            head.loft("hair", [
                (h, -3.14, -8.07, 1.04, .61), (h+1.24, -2.37, -8.42, 3.42, 1.53),
                (18.37, -.41, -7.67, 5.81, 2.96), (20.34, -.06, -6.71, 5.16, 3.07),
                (21.98, -.62, -5.43, 2.86, 2.53),
            ], 12)
        else:
            head.loft("hair", [(12.79, -7, -5.31, .54, .87), (15.37, -5.02, -7.35, 2.31, 1.76),
                               (17.34, -2.28, -8.08, 4.81, 2.43), (19.72, -.45, -6.15, 4.72, 3.51),
                               (21.61, .04, -4.41, 2.87, 2.56)], 12)

        scale = .009 if self.child else 1.91 / 175 if self.tall else .01
        chin = 1.023 if self.child else (152 - (34 if self.seated else 0)) * scale
        yaw = radians(-6 if self.tall else 4 if self.child else 1)
        for color, (coords, faces) in head.parts.items():
            points, target = self.parts[color]
            offset = len(points)
            for x, y, z in coords:
                x *= 1.074 if self.child else .983 if long else 1
                points.append(((cos(yaw)*x - sin(yaw)*y) * scale,
                               (sin(yaw)*x + cos(yaw)*y - 2.37 + self.shoulder(158)) * scale,
                               chin + z*scale))
            target.extend(tuple(index + offset for index in face) for face in faces)

    def finish(self):
        for color, (points, faces) in self.parts.items():
            geometry = bpy.data.meshes.new(self.kind + "." + color)
            geometry.from_pydata(points, [], faces)
            bm = bmesh.new()
            bm.from_mesh(geometry)
            bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
            for face in bm.faces:
                face.smooth = len(face.verts) <= 4
            bm.to_mesh(geometry)
            bm.free()
            geometry.update()
            obj = bpy.data.objects.new(geometry.name, geometry)
            obj.data.materials.append(bpy.data.materials.get(color) or bpy.data.materials.new(color))
            bpy.context.collection.objects.link(obj)


def build(kind: str):
    if kind not in {"person", "person-tall", "person-child", "person-seated"}:
        raise ValueError(kind)
    figure = _Figure(kind)
    figure.lower()
    figure.torso()
    scale = 1.91 / 175 if figure.tall else .01
    body_scale = (.0077, .0077, (1.23 - .207) / 152) if figure.child else (scale,) * 3
    for points, _ in figure.parts.values():
        points[:] = [(x * body_scale[0], y * body_scale[1], z * body_scale[2]) for x, y, z in points]
    figure.head()
    figure.finish()
