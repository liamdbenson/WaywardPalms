#!/usr/bin/env python3
"""Build plan-data.js from the adjusted-measurements plan PDF (Nov 30, 2026 and later).

Usage:
  python3 tools/extract_adjusted.py ADJUSTED.pdf > plan-data.js
  node tests/verify-3d.js

ADJUSTED.pdf is "Wayward Palms - Main Level, Stud to Stud: Adjusted measurements", drawn at
5/16" = 1'-0" (22.5 pt per foot) on a 24" x 36" sheet. It supplies everything: stud walls
(grey fill), brick veneer (hatched, left out of the model), openings (blue tags "D4 11'-10" x
8'-0"", "WIN6 ...", "OHD1 ...", "WG1 ...", "OPEN3 ..."), door swings, room badges with key
areas and ceilings, the stairs and the garage floor level.

Requires: pdftocairo (poppler), pdfplumber, shapely.

Owner decisions that the drawing does not show (glass doors, removed closet doors, vanities,
paint, tile, baseboards) are applied from the constants below. Re-running this script
overwrites hand edits to plan-data.js.
"""
import json, math, os, re, subprocess, sys, tempfile
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from geom_extract import flatten_svg, path_points, path_endpoints, strips
import pdfplumber
from shapely.geometry import Polygon, LineString, Point, MultiPolygon, box
from shapely.ops import unary_union, split

PT = 22.5                          # PDF points per foot (5/16" = 1'-0")
O = (148.5, 302.25)                # exterior NW corner of the house (outer face of the stud wall), PDF points
WALL_FILL = 'rgb(22.744751%, 22.744751%, 22.744751%)'
INK = 'rgb(10.195923%, 10.195923%, 10.195923%)'
TAG_BLUE = (0.114, 0.373, 0.659)
PLAN_YMAX = 2300                   # below this: legend and notes
GARAGE_DROP = (2*12 + 3 + 9/16)/12  # "Garage floor 2'-3 9/16" below the house floor"
GARAGE_CEILING = (12*12 + 4 + 1/4)/12   # garage ceiling, measured from the garage floor

# Room names. The PDF names the large rooms; closets keep the names from the earlier plan.
CLOSET_NAMES = {2: 'Closet 1', 4: 'Closet 2', 8: 'Closet 2', 9: 'Closet 1', 10: 'Hall Closet',
                14: 'Front Left Bedroom Closet', 16: 'Stairs', 22: 'Foyer Closet', 24: 'Closet 3',
                25: 'Closet 2', 26: 'Closet 1'}
VANITY_DEPTH = 21/12              # owner: "All of the bathroom vanities are 21 inches deep"
VANITY_HEIGHT = 34/12             # not measured: typical vanity height, assumed
# Vanities are not drawn on this sheet. They keep their place from the earlier plan: the room
# they serve, the compass side of the room they stand against, width, and position along that
# wall measured from the room's corner (feet).
# side: compass side of the room; anchor: the end of that wall the vanity starts from; width None = whole wall.
VANITIES = [
    dict(room='R03', side='north', anchor='west', width=3.0859, sinks=1),
    dict(room='R13', side='south', anchor='west', width=None, sinks=2),
    dict(room='R27', side='east', anchor='south', width=9.9288, sinks=2),
]
# The kitchen <-> living room opening tagged as a window is the open pass-through of the earlier plan.
PASSTHROUGHS = ['WIN5']
PAINTS = {
    'SW7508': dict(name='Tavern Taupe', brand='Sherwin-Williams', code='SW 7508', hex='#9C8A79', lrv=27),
    'SW6209': dict(name='Ripe Olive', brand='Sherwin-Williams', code='SW 6209', hex='#44483D', lrv=6),
}
FLOORINGS = {
    'TESORO-TRUNK-NATURAL': dict(name='Trunk Natural', brand='Tesoro', sku='PRSTRNKNAT948',
                                 material='pressed matte porcelain, wood look', width=0.75, length=4.0,
                                 thicknessMm=9.5, piecesPerBox=5, sqftPerBox=14.85, hex='#B39272',
                                 hexNote='approximate stand-in colour'),
}
# Owner: glass doors, named by the rooms each connects ('outside' for exterior; None = any).
GLASS_DOORS = [('R02', None), ('R11', 'R12'), ('R03', 'outside')]
# Owner: door leaves taken off these rooms' doors; the framed opening and its header stay.
DOORS_REMOVED = ['R24', 'R25']
FINISHES = dict(
    note='Wall paint by room face. interiorWalls applies to every wall face inside a room; each rule then '
         'overrides it for one room, or for one wall of a room (wall = the compass side of the room it bounds). '
         'Later rules win. Exterior faces, ceilings, trim and doors are not specified.',
    interiorWalls='SW7508',
    rules=[
        dict(room='R11', paint='SW6209', note='Left Hallway'),
        dict(room='R13', paint='SW6209', note='Left Hall Bathroom'),
        dict(room='R06', wall='north', paint='SW6209', note='Dining Room north wall'),
    ],
    baseboard=dict(height=0.5, thickness=0.0417, color='#FFFFFF', name='White baseboard', exceptRooms=['R16', 'R18'],
                   note='6" white baseboard on every wall face in the finished rooms, stopping at openings that reach '
                        'the floor and at vanities. 1/2" thickness assumed; stairs and garage left out (assumed).'),
    floor=dict(material='TESORO-TRUNK-NATURAL', lengthAxis='north-south', origin=[0, 0], stagger=1/3,
               exceptRooms=['R16', 'R18'],
               note='Plank long edges run north-south. Layout starts at the NW exterior corner with 1/3 '
                    'offset courses (assumed). Stairs and garage are left out (assumed).'),
)
DEFAULTS = dict(wallHeight=10.0, interiorDoorHeight=80/12, windowHead=8.0)

notes = []
ft = lambda v: round(v, 4)


def to_ft(p):
    return ((p[0]-O[0])/PT, (p[1]-O[1])/PT)


def parse_ftin(s):
    """5'-11 7/8"  /  11"  /  2 3/8"  ->  inches"""
    s = s.strip()
    m = re.match(r"(\d+)'-(\d+)(?:\s+(\d+)/(\d+))?\"", s)
    if m:
        v = int(m.group(1))*12 + int(m.group(2))
        return v + (int(m.group(3))/int(m.group(4)) if m.group(3) else 0)
    m = re.match(r"(\d+)(?:\s+(\d+)/(\d+))?\"", s)
    if m:
        return int(m.group(1)) + (int(m.group(2))/int(m.group(3)) if m.group(2) else 0)
    m = re.match(r"(\d+)'(?:-0\")?", s)
    if m:
        return int(m.group(1))*12
    return None


def svg_of(pdf):
    out = tempfile.NamedTemporaryFile(suffix='.svg', delete=False).name
    subprocess.run(['pdftocairo', '-svg', pdf, out], check=True)
    return out


def texts(pdf):
    """Text runs in stream order, in page points with y down: text, color, dir, centre."""
    pg = pdfplumber.open(pdf).pages[0]
    H = pg.height
    runs = []
    for c in pg.chars:
        a, b, cc, d, e, f = c['matrix']
        s = math.hypot(a, b); ux, uy = a/s, -b/s
        p = (e, H-f)
        col = tuple(round(v, 3) for v in (c.get('non_stroking_color') or ()))
        adv = c['width'] if abs(uy) < 1e-3 else c['height']
        q = (p[0]+ux*adv, p[1]+uy*adv)
        r = runs[-1] if runs else None
        if r and r['color'] == col and abs(r['dir'][0]-ux) < 1e-3 and abs(r['dir'][1]-uy) < 1e-3 and math.dist(r['p1'], p) < c['size']*0.8:
            r['text'] += c['text']; r['p1'] = q
        else:
            runs.append(dict(text=c['text'], color=col, size=c['size'], dir=(ux, uy), p0=p, p1=q))
    for r in runs:
        ux, uy = r['dir']; nx, ny = uy, -ux
        h = r['size']*0.35
        r['c'] = ((r['p0'][0]+r['p1'][0])/2+nx*h, (r['p0'][1]+r['p1'][1])/2+ny*h)
        r['text'] = r['text'].strip()
    return [r for r in runs if r['text'] and r['c'][1] < PLAN_YMAX]


# ------------------------------------------------------------------------------- walls
def wall_union(flat):
    polys = []
    for d, st, M in flat:
        if st.get('fill') == WALL_FILL and not st.get('stroke'):
            for p in path_points(d, M):
                if len(p) >= 3 and max(q[1] for q in p) < PLAN_YMAX:
                    polys.append(Polygon([to_ft(q) for q in p]).buffer(0))
    return unary_union(polys).buffer(0.004).buffer(-0.004)


def divider_polys(flat, U):
    """The hatched 'planned Closet 8/9 divider': a short pattern-filled bar spanning between two
    stud walls (brick veneer runs along the outside of a wall instead)."""
    out = []
    for d, st, M in flat:
        f = st.get('fill') or ''
        if f.startswith('url(#pattern'):
            for p in path_points(d, M):
                if len(p) >= 3 and max(q[1] for q in p) < PLAN_YMAX:
                    g = Polygon([to_ft(q) for q in p]).buffer(0)
                    b = g.bounds
                    if not (min(b[2]-b[0], b[3]-b[1]) > 0.2 and max(b[2]-b[0], b[3]-b[1]) < 3):
                        continue
                    horiz = b[2]-b[0] > b[3]-b[1]
                    cx, cy = (b[0]+b[2])/2, (b[1]+b[3])/2
                    ends = [(b[0]-0.05, cy), (b[2]+0.05, cy)] if horiz else [(cx, b[1]-0.05), (cx, b[3]+0.05)]
                    sides = [(cx, b[1]-0.05), (cx, b[3]+0.05)] if horiz else [(b[0]-0.05, cy), (b[2]+0.05, cy)]
                    if all(U.contains(Point(q)) for q in ends) and not any(U.contains(Point(q)) for q in sides):
                        out.append(g)
    return out


def canon(u):
    ux, uy = u
    if ux < -1e-9 or (abs(ux) < 1e-9 and uy < 0):
        ux, uy = -ux, -uy
    return ux, uy


def merge_strips(S, U):
    segs = []
    for s in S:
        p0, p1 = to_ft(s['p0']), to_ft(s['p1'])
        L = math.dist(p0, p1)
        ux, uy = canon(((p1[0]-p0[0])/L, (p1[1]-p0[1])/L)); nx, ny = -uy, ux
        a = p0[0]*ux+p0[1]*uy; b = p1[0]*ux+p1[1]*uy
        segs.append(dict(u=(ux, uy), c=p0[0]*nx+p0[1]*ny, s0=min(a, b), s1=max(a, b), t=s['t']/PT))
    groups = []
    for s in sorted(segs, key=lambda s: (round(math.atan2(s['u'][1], s['u'][0]), 3), s['c'])):
        for g in groups:
            if abs(g['u'][0]*s['u'][1]-g['u'][1]*s['u'][0]) < 0.004 and abs(g['c']-s['c']) < 0.05 and abs(g['t']-s['t']) < 0.09:
                g['m'].append(s); break
        else:
            groups.append(dict(u=s['u'], c=s['c'], t=s['t'], m=[s]))
    Ub = U.buffer(0.01)

    def filled(g, c, a, b):
        ux, uy = g['u']; nx, ny = -uy, ux
        return all(Ub.contains(Point(nx*c+ux*(a+(b-a)*f), ny*c+uy*(a+(b-a)*f))) for f in (.1, .3, .5, .7, .9))
    out = []
    for g in groups:
        cur = None
        for m in sorted(g['m'], key=lambda m: m['s0']):
            if cur and (m['s0'] <= cur['s1']+0.03 or filled(g, (cur['c']+m['c'])/2, cur['s1'], m['s0'])):
                cur['s1'] = max(cur['s1'], m['s1']); cur['parts'].append(m)
            else:
                if cur:
                    out.append(cur)
                cur = dict(u=g['u'], s0=m['s0'], s1=m['s1'], parts=[m], c=m['c'])
        out.append(cur)
    W = []
    for w in out:
        L = sum(p['s1']-p['s0'] for p in w['parts'])
        t = sum((p['s1']-p['s0'])*p['t'] for p in w['parts'])/L
        c = sum((p['s1']-p['s0'])*p['c'] for p in w['parts'])/L
        ux, uy = w['u']; nx, ny = -uy, ux
        if w['s1']-w['s0'] > 0.05:
            W.append(dict(p0=(nx*c+ux*w['s0'], ny*c+uy*w['s0']), p1=(nx*c+ux*w['s1'], ny*c+uy*w['s1']), t=t, u=(ux, uy)))
    return W


def rect(w, e0=0, e1=0, h=None):
    (x0, y0), (x1, y1) = w['p0'], w['p1']; ux, uy = w['u']; nx, ny = -uy, ux
    h = w['t']/2 if h is None else h
    a = (x0-ux*e0, y0-uy*e0); b = (x1+ux*e1, y1+uy*e1)
    return Polygon([(a[0]+nx*h, a[1]+ny*h), (b[0]+nx*h, b[1]+ny*h), (b[0]-nx*h, b[1]-ny*h), (a[0]-nx*h, a[1]-ny*h)])


def wlen(w):
    return math.dist(w['p0'], w['p1'])


def line_t(p, u, q, v):
    d = u[0]*v[1]-u[1]*v[0]
    if abs(d) < 0.2:
        return None
    return ((q[0]-p[0])*v[1]-(q[1]-p[1])*v[0])/d


def extend_to_junctions(W, only=None):
    """Move each free wall end onto the centre line of the wall it runs into."""
    for _ in range(2):
        for i, w in enumerate(W):
            for end in (0, 1):
                if only is not None and (id(w), end) not in only:
                    continue
                P = w['p0'] if end == 0 else w['p1']
                out = (-w['u'][0], -w['u'][1]) if end == 0 else w['u']
                best = None
                for j, o in enumerate(W):
                    if j == i:
                        continue
                    t = line_t(P, out, o['p0'], o['u'])
                    if t is None:
                        continue
                    lim = w['t']/2+o['t']/2+0.03
                    if not (-lim <= t <= lim):
                        continue
                    X = (P[0]+out[0]*t, P[1]+out[1]*t)
                    L = wlen(o)
                    s = (X[0]-o['p0'][0])*o['u'][0]+(X[1]-o['p0'][1])*o['u'][1]
                    if not (-(w['t']/2+0.03) <= s <= L+w['t']/2+0.03):
                        continue
                    if best is None or abs(t) < abs(best[0]):
                        best = (t, X)
                if best and best[0] > -0.02:
                    if end == 0:
                        w['p0'] = best[1]
                    else:
                        w['p1'] = best[1]


def drop_slivers(W):
    for w in sorted(W, key=wlen):
        if wlen(w) >= 1.0:
            continue
        others = unary_union([rect(o) for o in W if o is not w])
        r = rect(w)
        if r.area == 0 or r.intersection(others).area > 0.5*r.area:
            W.remove(w)


def resolve_steps(W):
    """One wall whose thickness steps (e.g. a thicker plumbing run behind a tub) reads as two
    overlapping parallel pieces: keep the thicker one and trim the thinner one around it."""
    for w in sorted(W, key=lambda w: w['t']):
        if w not in W:
            continue
        for o in W:
            if o is w or o['t'] <= w['t'] + 0.02 or abs(w['u'][0]*o['u'][1]-w['u'][1]*o['u'][0]) > 0.01:
                continue
            ri, ro = rect(w), rect(o)
            if ri.intersection(ro).area < 0.3*min(ri.area, ro.area):
                continue
            a0, a1 = sorted((sproj(w, o['p0']), sproj(w, o['p1'])))
            pieces = [(0, a0), (a1, wlen(w))]
            new = [dict(w, p0=at(w, p0), p1=at(w, p1)) for p0, p1 in pieces if p1-p0 > 0.3]
            i = W.index(w); W[i:i+1] = new
            notes.append(f'A wall thickens from {w["t"]*12:.1f}" to {o["t"]*12:.1f}" for {a1-a0:.2f} ft; modelled as the thicker piece.')
            break


def walls_from(U):
    polys = []
    for g in getattr(U, 'geoms', [U]):
        polys.append([(O[0]+x*PT, O[1]+y*PT) for x, y in list(g.exterior.coords)[:-1]])
    S = strips(polys, 4.5, 15.5)
    W = merge_strips(S, U)
    drop_slivers(W)
    resolve_steps(W)
    extend_to_junctions(W)
    return W


def solids_from(U, W):
    """Thick blocks the wall strips do not account for (fireplace mass)."""
    cover = unary_union([rect(w, 0.02, 0.02, w['t']/2+0.02) for w in W])
    rest = U.difference(cover)
    out = []
    for g in getattr(rest, 'geoms', [rest]):
        if g.area > 2.0:
            g = g.buffer(0.03).buffer(-0.03).simplify(0.02)
            out.append([[ft(x), ft(y)] for x, y in list(g.exterior.coords)[:-1]])
    return out


# ---------------------------------------------------------------------------- openings
TAG_RE = re.compile(r'^(D|WIN|OHD|WG|OPEN)(\d+)\s+(.*)$')


def opening_tags(T):
    tags = []
    for r in T:
        if r['color'] != TAG_BLUE:
            continue
        m = TAG_RE.match(r['text'])
        if not m:
            continue
        dims = m.group(3).replace('(assumed)', '').split('×')
        w = parse_ftin(dims[0]); h = parse_ftin(dims[1]) if len(dims) > 1 else None
        tags.append(dict(code=m.group(1), num=int(m.group(2)), name=m.group(1)+m.group(2), text=r['text'],
                         w=w/12, h=h/12 if h else None, assumed='assumed' in r['text'],
                         c=to_ft(r['c']), u=canon(r['dir'])))
    return tags


def covered(line_p, u, a, b, G):
    """Intervals of [a, b] along the line p + s u that lie inside G."""
    L = LineString([(line_p[0]+u[0]*a, line_p[1]+u[1]*a), (line_p[0]+u[0]*b, line_p[1]+u[1]*b)])
    X = L.intersection(G)
    out = []
    for g in getattr(X, 'geoms', [X]):
        if g.is_empty or g.geom_type != 'LineString':
            continue
        ss = sorted((q[0]-line_p[0])*u[0]+(q[1]-line_p[1])*u[1] for q in g.coords)
        out.append((ss[0], ss[-1]))
    return sorted(out)


def find_gap(tag, W, G):
    best = None
    for w in W:
        u = w['u']
        if abs(u[0]*tag['u'][1]-u[1]*tag['u'][0]) > 0.03:
            continue
        n = (-u[1], u[0])
        dperp = (tag['c'][0]-w['p0'][0])*n[0]+(tag['c'][1]-w['p0'][1])*n[1]
        if abs(dperp) > 3.2:
            continue
        st = (tag['c'][0]-w['p0'][0])*u[0]+(tag['c'][1]-w['p0'][1])*u[1]
        span = tag['w']*1.3+2
        if not (-span <= st <= wlen(w)+span):          # the tag must sit beside this wall, not just on its line
            continue
        cov = covered(w['p0'], u, st-span, st+span, G)
        for (a0, a1), (b0, b1) in zip(cov, cov[1:]):
            g0, g1 = a1, b0
            if g1-g0 < 0.3:
                continue
            err = abs((g1-g0)-tag['w'])
            if err > max(0.06, 0.012*tag['w']):
                continue
            score = 3*err + 0.15*abs((g0+g1)/2-st) + 0.3*abs(dperp)
            if best is None or score < best[0]:
                best = (score, w, g0, g1)
    return best


def on_line(w, ref):
    u = ref['u']
    if abs(u[0]*w['u'][1]-u[1]*w['u'][0]) > 0.004:
        return False
    n = (-u[1], u[0])
    return abs((w['p0'][0]-ref['p0'][0])*n[0]+(w['p0'][1]-ref['p0'][1])*n[1]) < 0.09


def sproj(ref, p):
    return (p[0]-ref['p0'][0])*ref['u'][0]+(p[1]-ref['p0'][1])*ref['u'][1]


def at(ref, s):
    return (ref['p0'][0]+ref['u'][0]*s, ref['p0'][1]+ref['u'][1]*s)


def bridge(W, ref, g0, g1):
    """Make one wall run through the gap [g0, g1] (params along ref). Returns the wall."""
    left = right = None
    for w in W:
        if not on_line(w, ref):
            continue
        s0, s1 = sorted((sproj(ref, w['p0']), sproj(ref, w['p1'])))
        if abs(s1-g0) < 0.15:
            left = w
        elif abs(s0-g1) < 0.15:
            right = w
    if left and right:
        lo = min(sproj(ref, left['p0']), sproj(ref, left['p1'])); hi = max(sproj(ref, right['p0']), sproj(ref, right['p1']))
        La, Lb = wlen(left), wlen(right)
        left['t'] = (left['t']*La+right['t']*Lb)/(La+Lb)
        left['p0'], left['p1'] = at(ref, lo), at(ref, hi)
        W.remove(right)
        for o in OPENINGS:
            if o['wall'] is right:
                o['wall'] = left
        return left
    if left or right:
        w = left or right
        s0, s1 = sorted((sproj(ref, w['p0']), sproj(ref, w['p1'])))
        s0, s1 = min(s0, g0), max(s1, g1)
        w['p0'], w['p1'] = at(ref, s0), at(ref, s1)
        extend_to_junctions(W, only={(id(w), 0), (id(w), 1)})
        return w
    w = dict(p0=at(ref, g0), p1=at(ref, g1), t=ref['t'], u=ref['u'])
    W.append(w)
    extend_to_junctions(W, only={(id(w), 0), (id(w), 1)})
    return w


def arcs_of(flat):
    out = []
    for d, st, M in flat:
        if (st.get('stroke') or '') != INK or st.get('stroke-width') != '0.35' or 'C' not in d or (st.get('fill') not in (None, 'none')):
            continue
        nums = [float(t) for t in re.findall(r'-?\d+\.?\d*(?:e-?\d+)?', d)]
        tr = lambda x, y: to_ft((M[0]*x+M[2]*y+M[4], M[1]*x+M[3]*y+M[5]))
        pts = [tr(nums[i], nums[i+1]) for i in range(0, len(nums)-1, 2)]
        if pts[-1][1] > (PLAN_YMAX-O[1])/PT:
            continue
        P, C1, C2, Q = pts[0], pts[1], pts[-2], pts[-1]
        t1 = (C1[0]-P[0], C1[1]-P[1]); t2 = (Q[0]-C2[0], Q[1]-C2[1])
        n1 = (-t1[1], t1[0]); n2 = (-t2[1], t2[0])
        den = n1[0]*n2[1]-n1[1]*n2[0]
        if abs(den) < 1e-9:
            continue
        k = ((Q[0]-P[0])*n2[1]-(Q[1]-P[1])*n2[0])/den
        C = (P[0]+n1[0]*k, P[1]+n1[1]*k)
        mid = pts[len(pts)//2]
        out.append(dict(P=P, Q=Q, C=C, r=(math.dist(C, P)+math.dist(C, Q))/2, mid=mid))
    return out


OPENINGS = []


def openings_from(tags, W, G, arcs):
    OPENINGS.clear()
    for tag in sorted(tags, key=lambda t: -t['w']):
        hit = find_gap(tag, W, G)
        if not hit:
            notes.append(f'Tag {tag["text"]}: no matching gap found; left out.')
            print('no gap for', tag['text'], file=sys.stderr)
            continue
        _, ref, g0, g1 = hit
        ref = dict(p0=ref['p0'], u=ref['u'], t=ref['t'])
        wall = bridge(W, ref, g0, g1)
        # closing the gap so later tags see one continuous wall
        G = G.union(rect(dict(p0=at(ref, g0-0.01), p1=at(ref, g1+0.01), u=ref['u'], t=ref['t'])))
        OPENINGS.append(dict(tag=tag, wall=wall, ref=ref, g0=g0, g1=g1, arcs=[]))
    for a in arcs:                      # each swing arc belongs to the opening its hinge sits in
        best = None
        for o in OPENINGS:
            ref = o['ref']
            dp = abs((a['C'][0]-ref['p0'][0])*-ref['u'][1]+(a['C'][1]-ref['p0'][1])*ref['u'][0])
            s = sproj(ref, a['C'])
            out = max(o['g0']-s, s-o['g1'], 0)
            if dp < 0.4 and out < 0.25 and (best is None or dp+out < best[0]):
                best = (dp+out, o)
        if best:
            best[1]['arcs'].append(a)
        else:
            notes.append('A door swing at (%.1f, %.1f) ft matches no tagged opening; ignored.' % a['C'])
            print('orphan arc', a['C'], a['r'], file=sys.stderr)
    return G


def split_crossings(W):
    """Walls that cross mid-length (a + junction): split one of them at the crossing."""
    changed = True
    while changed:
        changed = False
        for w in W:
            for o in W:
                if o is w or abs(w['u'][0]*o['u'][1]-w['u'][1]*o['u'][0]) < 0.2:
                    continue
                t = line_t(w['p0'], w['u'], o['p0'], o['u'])
                if t is None:
                    continue
                X = at(w, t); so = sproj(o, X)
                m = 0.5
                if m < t < wlen(w)-m and m < so < wlen(o)-m:
                    a = dict(w, p1=X); b = dict(w, p0=X)
                    i = W.index(w); W[i:i+1] = [a, b]
                    for op in OPENINGS:
                        if op['wall'] is w:
                            op['wall'] = a if sproj(w, at(op['ref'], (op['g0']+op['g1'])/2)) < t else b
                    changed = True
                    break
            if changed:
                break


# ------------------------------------------------------------------------------- rooms
BADGE_RE = re.compile(r'^(\d+)(?:\s*·\s*(\d+)\s*SF)?$')
KEY_RE = re.compile(r"^(\d[\d,]*)\s*SF\s*·\s*(.+?)\s*clg$")


def room_key(T):
    """number -> dict(c=(x, y) ft, name, area, ceiling) from the badges and their captions."""
    R = {}
    for r in T:
        m = BADGE_RE.match(r['text'])
        if m and r['color'] in ((1.0,), (0.102,)) and r['dir'] == (1.0, -0.0) or (m and r['color'] in ((1.0,), (0.102,)) and abs(r['dir'][1]) < 1e-6):
            n = int(m.group(1))
            if n > 40 or r['c'][1] < 250:
                continue
            R.setdefault(n, dict(c=to_ft(r['c']), name=CLOSET_NAMES.get(n), area=int(m.group(2)) if m.group(2) else None, ceiling=10.0))
    for n, d in R.items():
        if d['area'] is not None:
            continue
        cap = [r for r in T if r['color'] == (0.102,) and abs(to_ft(r['c'])[0]-d['c'][0]) < 0.2 and 0.5 < to_ft(r['c'])[1]-d['c'][1] < 2.5]
        cap.sort(key=lambda r: r['c'][1])
        if len(cap) >= 2:
            d['name'] = cap[0]['text']
            m = KEY_RE.match(cap[1]['text'])
            if m:
                d['area'] = int(m.group(1).replace(',', ''))
                v = parse_ftin(m.group(2))
                d['ceiling'] = v/12 if v else 10.0
    return R


def stairs_from(flat, T):
    up = next(r for r in T if r['text'].startswith('UP'))
    land = next(r for r in T if r['text'] == 'LANDING')
    lo = (min(up['c'][0], land['c'][0])-60, min(up['c'][1], land['c'][1])-60)
    hi = (max(up['c'][0], land['c'][0])+60, max(up['c'][1], land['c'][1])+60)
    rects = []
    for d, st, M in flat:
        if st.get('fill') != 'rgb(100%, 100%, 100%)' or st.get('stroke') != INK:
            continue
        pts = [q for sub in path_points(d, M) for q in sub]
        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
        if min(xs) > lo[0] and max(xs) < hi[0] and min(ys) > lo[1] and max(ys) < hi[1] and max(ys)-min(ys) > 40:
            rects.append((min(xs), min(ys), max(xs), max(ys)))
    rects.sort()
    landing = next(r for r in rects if r[0] <= land['c'][0] <= r[2])
    treads = [r for r in rects if r is not landing]
    # the flight climbs toward the landing
    east = landing[0] >= max(r[2] for r in treads)-1
    if not east:
        sys.exit('stairs: only an eastward climb is handled')
    # handrail: a heavy line along one long side of the flight
    x0, y0, x1, y1 = min(r[0] for r in rects), min(r[1] for r in rects), max(r[2] for r in rects), max(r[3] for r in rects)
    rails = []
    for d, st, M in flat:
        if st.get('stroke') != INK or st.get('stroke-width') != '1' or (st.get('fill') not in (None, 'none')):
            continue
        e = path_endpoints(d, M)
        if len(e) != 2 or not all(x0-2 <= q[0] <= x1+2 and y0-2 <= q[1] <= y1+2 for q in e):
            continue
        if abs(e[0][1]-e[1][1]) < 0.5:
            rails.append('south' if abs(e[0][1]-y1) < abs(e[0][1]-y0) else 'north')
        elif abs(e[0][0]-e[1][0]) < 0.5:
            rails.append('east' if abs(e[0][0]-x1) < abs(e[0][0]-x0) else 'west')
    note = next(r['text'] for r in T if r['text'].startswith('4 risers'))
    risers = [parse_ftin(x)/12 for x in note.split(':')[1].split(',')]
    tnote = next(r['text'] for r in T if r['text'].startswith('treads'))
    a = to_ft((treads[0][0], treads[0][1])); b = to_ft((landing[2], landing[3]))
    return dict(id='ST1', room='R16', polygon=[[ft(a[0]), ft(a[1])], [ft(b[0]), ft(a[1])], [ft(b[0]), ft(b[1])], [ft(a[0]), ft(b[1])]],
                direction='east', treads=[ft((r[2]-r[0])/PT) for r in treads], risers=[ft(r) for r in risers],
                landing=[ft((landing[2]-landing[0])/PT), ft((landing[3]-landing[1])/PT)],
                base=ft(-GARAGE_DROP), top=0.0, rails=sorted(set(rails)),
                source=f'drawn treads and landing; risers "{note}"; "{tnote}"')


def rooms_from(G, R, stairs):
    hull = box(*G.bounds).buffer(1)
    free = hull.difference(G.buffer(0.005))
    comps = [g for g in getattr(free, 'geoms', [free]) if g.area > 1.5 and not g.exterior.intersects(hull.exterior.buffer(0.5))]
    rooms = {}
    for n, d in R.items():
        comp = next((g for g in comps if g.contains(Point(d['c']))), None)
        if comp is None:
            print('no space for room', n, file=sys.stderr); continue
        rooms[n] = comp
    by = defaultdict(list)
    for n, g in rooms.items():
        by[id(g)].append(n)
    for ns in by.values():
        if len(ns) < 2:
            continue
        g = rooms[ns[0]]
        if set(ns) == {6, 12}:
            # Kitchen and Dining share one space: split with an east-west line so Dining matches its key area.
            x0, y0, x1, y1 = g.bounds; lo, hi = y0, y1
            for _ in range(60):
                mid = (lo+hi)/2
                a = g.intersection(box(x0-1, y0-1, x1+1, mid)).area
                lo, hi = (mid, hi) if a < R[6]['area'] else (lo, mid)
            rooms[6] = g.intersection(box(x0-1, y0-1, x1+1, lo)); rooms[12] = g.difference(box(x0-1, y0-1, x1+1, lo))
            notes.append(f'Kitchen/Dining have no wall between them; boundary assumed as an east-west line {lo:.2f} ft south '
                         f'of the NW corner so Dining matches its key area ({R[6]["area"]} SF).')
        else:
            sys.exit(f'rooms {ns} share one space')
    out = []
    for n in sorted(rooms):
        g = rooms[n]
        if n == 18:
            sp = Polygon(stairs['polygon'])
            rooms[16] = g.intersection(sp); g = g.difference(sp.buffer(0.001))
            if g.geom_type != 'Polygon':
                g = max(g.geoms, key=lambda q: q.area)
            rooms[18] = g
    R[16] = dict(name='Stairs', area=None, ceiling=10.0, c=None)
    for n in sorted(rooms):
        g = rooms[n].simplify(0.01)
        if g.geom_type != 'Polygon':
            g = max(g.geoms, key=lambda q: q.area)
        d = R[n]
        poly = [[ft(x), ft(y)] for x, y in list(g.exterior.coords)[:-1]]
        rid = f'R{n:02d}'
        lab = d['c'] if d.get('c') else tuple(g.representative_point().coords[0])
        room = dict(id=rid, num=n, name=d['name'], keyArea=d['area'], ceiling=round(d['ceiling'], 4), polygon=poly,
                    label=[ft(lab[0]), ft(lab[1])])
        if n in (16, 18):
            room['floor'] = ft(-GARAGE_DROP)
            if n == 18:
                room['ceiling'] = ft(GARAGE_CEILING)
                notes.append(f'Garage floor {GARAGE_DROP*12:.4g}" below the house floor; its {GARAGE_CEILING*12:.4g}" '
                             f'ceiling is measured from the garage floor.')
            else:
                room['ceiling'] = ft(10.0 + GARAGE_DROP)
        area = g.area + (rooms[16].area if n == 18 else 0)      # the garage key area includes the stairs
        if d['area'] and abs(area-d['area']) > max(1.5, 0.03*d['area']):
            notes.append(f'Room {n} ({d["name"]}): traced area {area:.1f} SF vs key {d["area"]} SF.')
        out.append(room)
    return out


# ------------------------------------------------------------------------------ output
def room_of_fn(rooms):
    polys = [(r['id'], Polygon(r['polygon'])) for r in rooms]

    def room_of(q):
        return next((rid for rid, pg in polys if pg.contains(Point(q))), 'outside')
    return room_of


def sides_of(w, s, room_of):
    u = w['u']; n = (-u[1], u[0]); c = at(w, s); k = w['t']/2+0.6
    return [room_of((c[0]+n[0]*k, c[1]+n[1]*k)), room_of((c[0]-n[0]*k, c[1]-n[1]*k))]


def door_parts(o, w):
    """Door leaves from the swing arcs: (d0, d1, hinge, swing, leaves) along wall w, or None."""
    if not o['arcs']:
        return None
    u = w['u']; n = (-u[1], u[0])
    spans, hinges, sides = [], [], []
    for a in o['arcs']:
        sh = sproj(w, a['C'])
        tip = min((a['P'], a['Q']), key=lambda q: abs((q[0]-w['p0'][0])*n[0]+(q[1]-w['p0'][1])*n[1]))
        se = sproj(w, tip)
        spans.append((min(sh, se), max(sh, se))); hinges.append(sh)
        sides.append((a['mid'][0]-a['C'][0])*n[0]+(a['mid'][1]-a['C'][1])*n[1])
    d0, d1 = min(s[0] for s in spans), max(s[1] for s in spans)
    if len(hinges) == 2:
        hinge = 'both'
    else:
        hinge = 'start' if abs(hinges[0]-d0) < abs(hinges[0]-d1) else 'end'
    swing = 'right' if sum(sides) > 0 else 'left'
    if len(set(x > 0 for x in sides)) > 1:
        notes.append(f'{o["tag"]["name"]}: leaves swing to both sides; modelled on the {swing} side.')
    return d0, d1, hinge, swing, len(hinges)


def output_openings(W, room_of):
    out = []
    for o in OPENINGS:
        w, tag = o['wall'], o['tag']
        g0, g1 = sproj(w, at(o['ref'], o['g0'])), sproj(w, at(o['ref'], o['g1']))
        g0, g1 = min(g0, g1), max(g0, g1)
        sides = sides_of(w, (g0+g1)/2, room_of)
        garage = any(r in ('R16', 'R18') for r in sides) and all(r in ('R16', 'R18', 'outside') for r in sides)
        base = -GARAGE_DROP if garage else 0.0
        src = f'tag "{tag["text"]}"'
        rec = dict(id=tag['name'], wall=w['id'])
        code = tag['code']
        if code == 'D':
            h = tag['h'] or DEFAULTS['interiorDoorHeight']
            if not tag['h'] or tag['assumed']:
                notes.append(f'{tag["name"]}: height not measured, assumed {h*12:.0f}".')
            parts = door_parts(o, w)
            if parts is None:
                if any(r in DOORS_REMOVED for r in sides):
                    out.append(dict(rec, kind='open', offset=ft((g0+g1)/2), width=ft(g1-g0), height=ft(h), sill=ft(base),
                                    source=src+'; no door drawn; door removed per owner, opening and header kept', doorRemoved=True))
                    continue
                style = 'bifold' if g1-g0 >= 3.5 else 'pocket'
                notes.append(f'{tag["name"]}: no swing drawn; modelled as a {style} door.')
                out.append(dict(rec, kind='door', offset=ft((g0+g1)/2), width=ft(g1-g0), height=ft(h), sill=ft(base),
                                style=style, leaves=2 if style == 'bifold' else 1, source=src))
                continue
            d0, d1, hinge, swing, leaves = parts
            if d0-g0 < 0.3:
                d0 = g0
            if g1-d1 < 0.3:
                d1 = g1
            door = dict(rec, kind='door', offset=ft((d0+d1)/2), width=ft(d1-d0), height=ft(h), sill=ft(base),
                        style='swing', leaves=leaves, hinge=hinge, swing=swing, source=src)
            if any(r in DOORS_REMOVED for r in sides):
                door = dict(rec, kind='open', offset=door['offset'], width=door['width'], height=ft(h), sill=ft(base),
                            source=src+'; door removed per owner, opening and header kept', doorRemoved=True)
            for r1, r2 in GLASS_DOORS:
                if door['kind'] == 'door' and r1 in sides and (r2 is None or (r2 in sides and r2 != r1)):
                    door['glass'] = True; door['source'] += '; glass door per owner'
            out.append(door)
            for k, (p0, p1) in enumerate([(g0, d0), (d1, g1)]):
                if p1-p0 > 0.05:
                    out.append(dict(id=f'{tag["name"]}-P{k+1}', wall=w['id'], kind='window', offset=ft((p0+p1)/2), width=ft(p1-p0),
                                    height=ft(h), sill=ft(base), style='panel',
                                    source=src+'; fixed glass beside the door leaves, full door height'))
        elif code in ('WIN', 'WG'):
            head = base+DEFAULTS['windowHead']
            if not tag['h']:
                tag['h'] = 6.0
                notes.append(f'{tag["name"]}: height not measured, assumed 6\'-0" like the other bedroom windows.')
            kind = 'passthrough' if tag['name'] in PASSTHROUGHS else 'window'
            if kind == 'passthrough':
                notes.append(f'{tag["name"]} is the kitchen/living pass-through (open, no glass); head assumed at {head:g} ft.')
            out.append(dict(rec, kind=kind, offset=ft((g0+g1)/2), width=ft(g1-g0), height=ft(tag['h']),
                            sill=ft(head-tag['h']), source=src+f'; head assumed {DEFAULTS["windowHead"]:g} ft above the '
                            + ('garage floor' if garage else 'floor')))
        elif code == 'OHD':
            out.append(dict(rec, kind='garage', offset=ft((g0+g1)/2), width=ft(g1-g0), height=ft(tag['h']), sill=ft(base), source=src))
        elif code == 'OPEN':
            out.append(dict(rec, kind='open', offset=ft((g0+g1)/2), width=ft(g1-g0), height=None, sill=ft(base), source=src))
    return out


def edge_on_side(poly, side):
    """Longest edge of a room polygon whose outward normal faces the compass side."""
    want = dict(north=(0, -1), south=(0, 1), east=(1, 0), west=(-1, 0))[side]
    P = Polygon(poly)
    best = None
    for i in range(len(poly)):
        a, b = poly[i], poly[(i+1) % len(poly)]
        L = math.dist(a, b)
        if L < 0.5:
            continue
        nx, ny = (b[1]-a[1])/L, -(b[0]-a[0])/L
        m = ((a[0]+b[0])/2, (a[1]+b[1])/2)
        if P.contains(Point(m[0]+nx*0.05, m[1]+ny*0.05)):
            nx, ny = -nx, -ny
        if nx*want[0]+ny*want[1] > 0.99 and (best is None or L > best[0]):
            best = (L, a, b)
    return best


def output_vanities(W, rooms):
    out = []
    byid = {r['id']: r for r in rooms}
    for k, v in enumerate(VANITIES):
        L, a, b = edge_on_side(byid[v['room']]['polygon'], v['side'])
        m = ((a[0]+b[0])/2, (a[1]+b[1])/2)
        w = min(W, key=lambda w: abs(abs((m[0]-w['p0'][0])*-w['u'][1]+(m[1]-w['p0'][1])*w['u'][0])-w['t']/2)
                + (0 if abs(w['u'][0]*(b[1]-a[1])-w['u'][1]*(b[0]-a[0]))/L < 0.01 else 99)
                + (0 if -0.1 <= sproj(w, m) <= wlen(w)+0.1 else 99))
        n = (-w['u'][1], w['u'][0])
        side = 'right' if (m[0]-w['p0'][0])*n[0]+(m[1]-w['p0'][1])*n[1] > 0 else 'left'
        sa, sb = sorted((sproj(w, a), sproj(w, b)))
        width = v['width'] or (sb-sa)
        start = dict(west=a if a[0] < b[0] else b, east=a if a[0] > b[0] else b,
                     north=a if a[1] < b[1] else b, south=a if a[1] > b[1] else b)[v['anchor']]
        s0 = sproj(w, start)
        off = s0+width/2 if s0 <= (sa+sb)/2 else s0-width/2
        out.append(dict(id=f'V{k+1:02d}', kind='vanity', wall=w['id'], side=side, offset=ft(off), width=ft(width),
                        depth=ft(VANITY_DEPTH), height=ft(VANITY_HEIGHT), sinks=v['sinks'],
                        source=f'not drawn on the adjusted plan; placed as on the earlier plan ({v["side"]} wall, from the '
                               f'{v["anchor"]} corner); depth 21" per owner'))
    notes.append(f'Bathroom vanities: {len(out)}, placed as on the earlier plan. Depth 21" per owner; height assumed '
                 f'{VANITY_HEIGHT*12:.0f}".')
    return out


def main(pdf):
    flat = flatten_svg(svg_of(pdf))
    T = texts(pdf)
    U = wall_union(flat)
    W = walls_from(U)
    G = U
    for dv in divider_polys(flat, U):
        x0, y0, x1, y1 = dv.bounds
        horiz = x1-x0 > y1-y0
        c = (y0+y1)/2 if horiz else (x0+x1)/2
        w = dict(p0=(x0, c) if horiz else (c, y0), p1=(x1, c) if horiz else (c, y1),
                 t=(y1-y0) if horiz else (x1-x0), u=(1, 0) if horiz else (0, 1), planned=True)
        W.append(w); G = G.union(dv)
        extend_to_junctions(W, only={(id(w), 0), (id(w), 1)})
        notes.append('Closet 8/9 divider is planned (hatched on the drawing); modelled as a normal wall.')
    solids = solids_from(U, W)
    G = openings_from(opening_tags(T), W, G, arcs_of(flat))
    split_crossings(W)
    R = room_key(T)
    stairs = stairs_from(flat, T)
    rooms = rooms_from(G, R, stairs)
    room_of = room_of_fn(rooms)
    W.sort(key=lambda w: (round(min(w['p0'][1], w['p1'][1]), 1), min(w['p0'][0], w['p1'][0])))
    out_walls = []
    for i, w in enumerate(W):
        w['id'] = f'W{i+1:03d}'
        ext = any('outside' in sides_of(w, wlen(w)*f, room_of) for f in (0.25, 0.5, 0.75))
        rec = dict(id=w['id'], a=[ft(w['p0'][0]), ft(w['p0'][1])], b=[ft(w['p1'][0]), ft(w['p1'][1])],
                   thickness=ft(w['t']), exterior=ext)
        if w.get('planned'):
            rec['planned'] = True
        out_walls.append(rec)
    out_open = output_openings(W, room_of)
    fixtures = output_vanities(W, rooms)
    data = dict(
        schema='wayward-palms-plan/1',
        units='ft',
        unitsNote='All lengths are decimal feet. Origin is the exterior NW corner of the house; '
                  '+x runs east, +y runs south (plan view, north up). Heights are measured up from the house floor; '
                  'the garage floor and stairs sit below it.',
        drawing=dict(ptPerFoot=9, originPt=[117.49, 119.89], pdfPtPerFoot=PT, pdfOriginPt=list(O),
                     note='The 2D drawing in index.html is the adjusted-measurements plan (Nov 30, 2026; 5/16" = 1\'-0", '
                          '22.5 pt = 1 ft) rescaled to 9 pt = 1 ft with the NW corner at originPt.'),
        defaults=dict(wallHeight=DEFAULTS['wallHeight'], eyeHeight=5+7/12, wallThicknessInterior=ft(3.5/12),
                      wallThicknessExterior=ft(4/12)),
        grade=ft(-GARAGE_DROP),
        gradeNote='Ground outside, assumed level with the garage floor (garage doors open at grade).',
        paints=PAINTS, floorings=FLOORINGS, finishes=FINISHES,
        walls=out_walls, openings=out_open, fixtures=fixtures,
        solids=[dict(id=f'S{i+1:02d}', polygon=s, height=None, note='fireplace mass') for i, s in enumerate(solids)],
        stairs=[stairs],
        rooms=rooms,
        assumptions=notes,
    )
    js = json.dumps(data, indent=1, ensure_ascii=False)
    js = re.sub(r'\[\s+(-?[\d.]+),\s+(-?[\d.]+)\s+\]', r'[\1, \2]', js)
    print('/* Wayward Palms main level: semantic plan model (single source of truth).\n'
          ' * Units: decimal FEET. Origin: exterior NW corner. +x east, +y south. Heights up from the house floor.\n'
          ' * Generated by tools/extract_adjusted.py from the adjusted-measurements plan (Nov 30, 2026).\n'
          ' * Validate with  node tests/verify-3d.js  after any change. See README.md "Changing a measurement". */')
    print('(function (root) {\nconst PLAN = ' + js + ';\n'
          'if (typeof module !== "undefined" && module.exports) module.exports = PLAN; else root.WP_PLAN = PLAN;\n'
          '})(typeof self !== "undefined" ? self : this);')


if __name__ == '__main__':
    main(sys.argv[1])
