#!/usr/bin/env python3
"""Regenerate the 2D plan drawing embedded in index.html from the Final plan PDF.

Usage: python3 tools/build_drawing.py FINAL.pdf index.html

Keeps walls, doors, windows, fixtures and outer dimensions as vector paths, drops text,
room badges and the legend, and maps the PDF's greys onto theme colour tokens. Paths keep
their PDF paint order, so the Final PDF's corrections (floor-coloured and white masks
painted over old walls and door swings) still read correctly.
The drawing is written between the <!--DRAWING:...--> markers in index.html.
Fixture outlines that plan-data.js models (bathroom vanities) are left out: the app draws
those from the data, so 2D and 3D agree on their size. Door leaves and swing arcs at openings
marked "doorRemoved" in plan-data.js are left out too. Run this after extract_plan.py.
"""
import json, math
import os, re, subprocess, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from geom_extract import flatten_svg

RED, BLUE = '79.998779%', '9.999084%, 29.998779%'


def pct(c):
    return float(re.search(r'rgb\(([\d.]+)%', c).group(1))


def fill_token(f, stroked):
    if not f or f == 'none':
        return 'none'
    p = pct(f)
    if 96 < p < 99:
        return 'var(--floor)'
    if p >= 99:
        return 'var(--paper)' if stroked else 'var(--sheet)'   # unstroked white = eraser mask
    if p < 25:
        return 'var(--wall)'
    return 'var(--fixture)'


def stroke_token(s):
    if not s or s == 'none':
        return None
    p = pct(s)
    if p < 25:
        return 'var(--wall)'
    if p < 35:
        return 'var(--line-strong)'
    if p < 62:
        return 'var(--line)'
    return 'var(--line-soft)'


def rnd(d):
    return re.sub(r'-?\d+\.\d+', lambda m: ('%.2f' % float(m.group(0))).rstrip('0').rstrip('.'), d).strip()


def first_y(d, M):
    n = list(map(float, re.findall(r'-?\d+\.?\d*(?:e-?\d+)?', d)))[:2]
    return M[1]*n[0]+M[3]*n[1]+M[5]


def load_plan(html):
    src = open(os.path.join(os.path.dirname(os.path.abspath(html)), 'plan-data.js')).read()
    return json.loads(src[src.index('const PLAN = ')+13:src.index(';\nif (typeof module')])


def removed_doors(html):
    """(jamb points in PDF points, swing radius) for each opening whose door was taken off."""
    plan = load_plan(html)
    O, S = plan['drawing']['originPt'], plan['drawing']['ptPerFoot']
    walls = {w['id']: w for w in plan['walls']}
    out = []
    for o in plan['openings']:
        if not o.get('doorRemoved'):
            continue
        w = walls[o['wall']]; dx, dy = w['b'][0]-w['a'][0], w['b'][1]-w['a'][1]; L = math.hypot(dx, dy)
        jambs = [(O[0]+(w['a'][0]+dx/L*s)*S, O[1]+(w['a'][1]+dy/L*s)*S) for s in (o['offset']-o['width']/2, o['offset']+o['width']/2)]
        out.append((jambs, o['width']*S + 3))
    return out


def is_removed_door(pts, doors, fill, stroke):
    """A door leaf or swing arc: an unfilled stroke starting or ending at a jamb of a removed
    door and lying entirely within one leaf's reach of a jamb."""
    if not stroke or stroke == 'none' or (fill and fill != 'none') or not pts:
        return False
    for jambs, R in doors:
        if not any(math.dist(e, j) < 2.5 for e in (pts[0], pts[-1]) for j in jambs):
            continue
        if any(all(math.dist(q, j) <= R for q in pts) for j in jambs):
            return True
    return False


def fixture_zones(html):
    """Vanity footprints from plan-data.js (next to index.html), in PDF points, made 3" deeper
    than modelled so the PDF's own (deeper) outline falls inside."""
    from shapely.geometry import Polygon
    plan = load_plan(html)
    O, S = plan['drawing']['originPt'], plan['drawing']['ptPerFoot']
    walls = {w['id']: w for w in plan['walls']}
    zones = []
    for fx in plan.get('fixtures', []):
        w = walls[fx['wall']]; dx, dy = w['b'][0]-w['a'][0], w['b'][1]-w['a'][1]; L = math.hypot(dx, dy)
        u = (dx/L, dy/L); sg = -1 if fx['side'] == 'left' else 1; n = (-u[1]*sg, u[0]*sg)
        base = (w['a'][0]+n[0]*w['thickness']/2, w['a'][1]+n[1]*w['thickness']/2)
        dep = fx['depth']+0.25
        pts = []
        for s, d in ((fx['offset']-fx['width']/2, 0), (fx['offset']+fx['width']/2, 0), (fx['offset']+fx['width']/2, dep), (fx['offset']-fx['width']/2, dep)):
            x, y = base[0]+u[0]*s+n[0]*d, base[1]+u[1]*s+n[1]*d
            pts.append((O[0]+x*S, O[1]+y*S))
        zones.append(Polygon(pts).buffer(1.0))
    return zones


def main(pdf, html):
    svg = tempfile.NamedTemporaryFile(suffix='.svg', delete=False).name
    subprocess.run(['pdftocairo', '-svg', pdf, svg], check=True)
    flat = flatten_svg(svg)
    from shapely.geometry import Point
    zones = fixture_zones(html)
    doors = removed_doors(html)
    from geom_extract import path_points
    floor, plan, clip = [], [], []
    dropped = dropped_doors = 0
    seen_wall = False
    for d, st, M in flat:
        f, s = st.get('fill'), st.get('stroke')
        if any(c and (RED in c or BLUE in c) for c in (f, s)):
            continue
        if f and ('16.899109%' in f or '11.999512%' in f):          # room badges
            continue
        if s and s.startswith('rgb(66.2') and 'C' not in d and zones:
            pts = [q for sub in path_points(d, M) for q in sub]
            long_edge = max((math.dist(pts[i], pts[i+1]) for i in range(len(pts)-1)), default=0) > 10
            if long_edge and any(all(z.contains(Point(q)) for q in pts) for z in zones):
                dropped += 1
                continue
        if doors and is_removed_door([q for sub in path_points(d, M) for q in sub], doors, f, s):
            dropped_doors += 1
            continue
        y = first_y(d, M)
        if y > 960 or y < 20:                                         # legend, title, logo
            continue
        ft_ = fill_token(f, bool(s)); stt = stroke_token(s)
        style = 'fill:' + ft_
        if stt:
            style += ';stroke:' + stt + ';stroke-width:' + ('%.3g' % float(st.get('stroke-width', '1')))
            if st.get('stroke-dasharray'):
                style += ';stroke-dasharray:' + st['stroke-dasharray']
        tr = '' if M == (1, 0, 0, 1, 0, 0) else ' transform="matrix(%s)"' % ','.join('%.4g' % v for v in M)
        el = '<path d="%s" style="%s"%s/>' % (rnd(d), style, tr)
        if ft_ == 'var(--wall)':
            seen_wall = True
        if ft_ == 'var(--floor)' and not seen_wall and not stt:
            floor.append(el); clip.append('<path d="%s"%s/>' % (rnd(d), tr))
        else:
            plan.append(el)
    src = open(html).read()
    for key, body in (('CLIP', clip), ('FLOOR', floor), ('PLAN', plan)):
        pat = re.compile(r'(<!--DRAWING:%s-->).*?(<!--/DRAWING:%s-->)' % (key, key), re.S)
        if not pat.search(src):
            sys.exit('marker DRAWING:%s not found in %s' % (key, html))
        src = pat.sub(lambda m: m.group(1) + '\n' + '\n'.join(body) + '\n' + m.group(2), src)
    open(html, 'w').write(src)
    print('drawing: %d floor, %d plan paths (%d vanity outline paths replaced by plan-data fixtures, '
          '%d removed-door leaf/swing paths left out)' % (len(floor), len(plan), dropped, dropped_doors), file=sys.stderr)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
