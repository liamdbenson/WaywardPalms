#!/usr/bin/env python3
"""Regenerate the 2D plan drawing embedded in index.html from the adjusted-measurements PDF.

Usage: python3 tools/build_drawing_adjusted.py ADJUSTED.pdf index.html
Run it after tools/extract_adjusted.py (it reads plan-data.js next to index.html).

The PDF is drawn at 5/16" = 1'-0" (22.5 pt per foot). The planner draws at 9 pt per foot with
the house's NW corner at plan-data.js drawing.originPt, so every path is rescaled into that
space. Text, room badges, label backgrounds, the legend, title and north arrow are left out;
greys map onto the app's theme colours and the brick veneer onto a hatch pattern. The floor
and its clip outline are built from plan-data.js (rooms plus wall footprints). Door leaves and
swings at openings marked "doorRemoved" are left out.
"""
import json, math, os, re, subprocess, sys, tempfile
import xml.etree.ElementTree as ET
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from geom_extract import flatten_svg, path_points
from build_drawing import load_plan, removed_doors, is_removed_door
from extract_adjusted import PT as PDF_PT, O as PDF_O, PLAN_YMAX, WALL_FILL, INK, wall_union, divider_polys
from shapely.geometry import Polygon
from shapely.ops import unary_union

WHITE = 'rgb(100%, 100%, 100%)'
PILL = 'rgb(92.547607%'
DASH_GREY = 'rgb(60.391235%'


NS = '{http://www.w3.org/2000/svg}'


def clipped_patterns(svg):
    """Pattern-filled paths (brick veneer hatch) cut to their clip paths, as shapely geometry in PDF points.
    pdftocairo writes each hatch as a bounding rectangle clipped to the veneer outline."""
    root = ET.parse(svg).getroot()
    clips = {}
    for cp in root.iter(NS+'clipPath'):
        polys = []
        for p in cp.iter(NS+'path'):
            M = (1, 0, 0, 1, 0, 0)
            if p.get('transform'):
                M = tuple(map(float, re.split(r'[ ,]+', re.match(r'matrix\(([^)]*)\)', p.get('transform')).group(1).strip())))
            for sub in path_points(p.get('d'), M):
                if len(sub) >= 3:
                    polys.append(Polygon(sub).buffer(0))
        clips[cp.get('id')] = unary_union(polys) if polys else None
    out = []
    for g in root.iter(NS+'g'):
        cid = (g.get('clip-path') or '')[5:-1]
        if not cid or clips.get(cid) is None:
            continue
        for p in g.findall(NS+'path'):
            if (p.get('fill') or '').startswith('url(#pattern') and not p.get('transform'):
                for sub in path_points(p.get('d'), (1, 0, 0, 1, 0, 0)):
                    if len(sub) >= 3:
                        geom = Polygon(sub).buffer(0).intersection(clips[cid])
                        if not geom.is_empty and geom.area > 1:
                            out.append(geom)
    return out


def main(pdf, html):
    plan = load_plan(html)
    S, O = plan['drawing']['ptPerFoot'], plan['drawing']['originPt']
    k = S/PDF_PT
    X = lambda x, y: (O[0]+(x-PDF_O[0])*k, O[1]+(y-PDF_O[1])*k)
    svg = tempfile.NamedTemporaryFile(suffix='.svg', delete=False).name
    subprocess.run(['pdftocairo', '-svg', pdf, svg], check=True)
    flat = flatten_svg(svg)
    U = wall_union(flat)
    divs = [d.buffer(0.02) for d in divider_polys(flat, U)]
    doors = removed_doors(html)

    def path_d(d, M):
        toks = re.findall(r'[MLCZ]|-?\d+\.?\d*(?:e-?\d+)?', d)
        out, buf = [], []
        for t in toks:
            if t in 'MLCZ':
                out.append(t); continue
            buf.append(float(t))
            if len(buf) == 2:
                x, y = buf; buf = []
                px, py = X(M[0]*x+M[2]*y+M[4], M[1]*x+M[3]*y+M[5])
                out.append('%s %s' % (('%.2f' % px).rstrip('0').rstrip('.'), ('%.2f' % py).rstrip('0').rstrip('.')))
        return ' '.join(out)

    plan_paths = []
    dropped = 0
    for d, st, M in flat:
        f, s = st.get('fill') or 'none', st.get('stroke')
        pts = [q for sub in path_points(d, M) for q in sub]
        if not pts:
            continue
        xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
        if max(ys) > PLAN_YMAX or min(ys) < 280 or min(xs) > 1600:          # legend, title, north arrow
            continue
        if f == WHITE and not s:                                         # label backgrounds
            continue
        if f.startswith(PILL):                                           # small-room label pills
            continue
        if f == INK and not s and 'C' in d:                              # room number badges
            continue
        if doors and is_removed_door([X(*p) for p in pts], doors, f, s):
            dropped += 1
            continue
        if f == WALL_FILL:
            fill = 'var(--wall)'
        elif f.startswith('url(#pattern'):
            continue                                                    # drawn below, cut to their clip outlines
        elif f == WHITE:
            fill = 'var(--paper)'
        elif f == INK:
            fill = 'var(--wall)'
        elif f == 'none':
            fill = 'none'
        else:
            fill = 'var(--fixture)'
        style = 'fill:' + fill
        if s:
            sw = float(st.get('stroke-width', '1'))
            col = 'var(--line-soft)' if s.startswith(DASH_GREY) else ('var(--wall)' if sw >= 0.7 else 'var(--line)' if sw <= 0.4 else 'var(--line-strong)')
            style += ';stroke:%s;stroke-width:%.3g' % (col, sw*0.9)
            if st.get('stroke-dasharray'):
                style += ';stroke-dasharray:' + ' '.join('%.3g' % (float(v)*0.9) for v in re.split(r'[ ,]+', st['stroke-dasharray'].strip()))
        plan_paths.append('<path d="%s" style="%s"/>' % (path_d(d, M), style))

    for geom in clipped_patterns(svg):
        b = geom.bounds
        if b[3] > PLAN_YMAX:
            continue
        ftg = Polygon([((x-PDF_O[0])/PDF_PT, (y-PDF_O[1])/PDF_PT) for x, y in geom.envelope.exterior.coords]) if geom.area else geom
        fill = 'url(#planned)' if any(dv.contains(ftg.centroid) for dv in divs) else 'url(#brick)'
        for g in getattr(geom, 'geoms', [geom]):
            if g.geom_type != 'Polygon':
                continue
            c = [X(x, y) for x, y in g.exterior.coords]
            plan_paths.insert(0, '<path d="M %s Z" style="fill:%s"/>' % (' L '.join('%.2f %.2f' % q for q in c[:-1]), fill))

    # floor: rooms plus wall footprints, from the plan model
    shapes = [Polygon(r['polygon']).buffer(0) for r in plan['rooms']]
    for w in plan['walls']:
        (ax, ay), (bx, by) = w['a'], w['b']; L = math.hypot(bx-ax, by-ay)
        if L < 1e-6:
            continue
        nx, ny = -(by-ay)/L*w['thickness']/2, (bx-ax)/L*w['thickness']/2
        shapes.append(Polygon([(ax+nx, ay+ny), (bx+nx, by+ny), (bx-nx, by-ny), (ax-nx, ay-ny)]))
    floor = unary_union([g.buffer(0.02, join_style=2) for g in shapes]).buffer(-0.02, join_style=2)
    floor_d = []
    for g in getattr(floor, 'geoms', [floor]):
        for ring in [g.exterior] + list(g.interiors):
            c = [(O[0]+x*S, O[1]+y*S) for x, y in ring.coords]
            floor_d.append('M ' + ' L '.join('%.2f %.2f' % p for p in c[:-1]) + ' Z')
    d_all = ' '.join(floor_d)
    clip = ['<path d="%s" clip-rule="evenodd"/>' % d_all]
    floor_el = ['<path d="%s" style="fill:var(--floor);fill-rule:evenodd"/>' % d_all]

    src = open(html).read()
    for key, body in (('CLIP', clip), ('FLOOR', floor_el), ('PLAN', plan_paths)):
        pat = re.compile(r'(<!--DRAWING:%s-->).*?(<!--/DRAWING:%s-->)' % (key, key), re.S)
        if not pat.search(src):
            sys.exit('marker DRAWING:%s not found in %s' % (key, html))
        src = pat.sub(lambda m: m.group(1) + '\n' + '\n'.join(body) + '\n' + m.group(2), src)
    open(html, 'w').write(src)
    print('drawing: %d plan paths (%d removed-door leaf/swing paths left out)' % (len(plan_paths), dropped), file=sys.stderr)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
