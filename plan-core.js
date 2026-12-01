/* Wayward Palms plan core: units, validation, wall joins, and mesh / collider generation.
 *
 * Pure JavaScript with no rendering dependency, so the same code drives the browser 3D view
 * and the Node verification script (tests/verify-3d.js).
 *
 * Units: every length is decimal FEET (plan.units === 'ft'). Plan coordinates are x east,
 * y south, origin at the exterior NW corner. 3D coordinates are X = x, Y = height, Z = y.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PlanCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const UNIT = 'ft';
  const JOIN_TOL = 0.06;          // ft (~3/4"): endpoints closer than this share a joint
  const OPEN_TOL = 0.02;          // ft: slack when checking openings against their wall
  const PASS_SILL = 0.25;         // an opening is walkable if its sill is at most this...
  const PASS_HEAD = 6.0;          // ...and its head at least this (ft)
  const DOOR_LEAF_T = 1.75 / 12;  // door slab thickness (ft)

  // ---------------------------------------------------------------- units
  function gcd(a, b) { while (b) { const t = b; b = a % b; a = t; } return a; }
  /** Format decimal feet as feet-inches, rounded to 1/denom inch: 5.625 -> 5′-7 1/2″ */
  function formatFtIn(ft, denom = 16) {
    if (ft == null || !isFinite(ft)) return '—';
    const neg = ft < 0; let n = Math.round(Math.abs(ft) * 12 * denom);
    const f = Math.floor(n / (12 * denom)); n -= f * 12 * denom;
    const inch = Math.floor(n / denom), frac = n - inch * denom;
    let fr = '';
    if (frac) { const g = gcd(frac, denom); fr = ` ${frac / g}/${denom / g}`; }
    return `${neg ? '-' : ''}${f}′-${inch}${fr}″`;
  }
  /** Parse a length to decimal feet. Accepts 5.5, 5'6", 5' 6 1/2", 66in, 66", 5ft 6in. */
  function parseLength(s) {
    if (typeof s === 'number') return s;
    const t = String(s).trim().replace(/[′’]/g, "'").replace(/[″”]/g, '"').toLowerCase();
    if (!t) return NaN;
    if (/^-?\d*\.?\d+$/.test(t)) return parseFloat(t);
    const m = t.match(/^(-?\d*\.?\d+)\s*(?:'|ft|feet)?\s*-?\s*(?:(\d*\.?\d+)(?:\s+(\d+)\/(\d+))?\s*(?:"|in|inch|inches)?)?$/);
    const mi = t.match(/^(\d*\.?\d+)(?:\s+(\d+)\/(\d+))?\s*(?:"|in|inch|inches)$/);
    if (mi) return (parseFloat(mi[1]) + (mi[2] ? mi[2] / mi[3] : 0)) / 12;
    if (m && /'|ft|feet/.test(t)) return parseFloat(m[1]) + ((m[2] ? parseFloat(m[2]) : 0) + (m[3] ? m[3] / m[4] : 0)) / 12;
    return NaN;
  }

  // ---------------------------------------------------------------- 2D helpers
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, k) => [a[0] * k, a[1] * k];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function polygonArea(p) {
    let s = 0;
    for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; }
    return s / 2;
  }
  function pointInPolygon(pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function lineIntersect(p, d, q, e) {          // p + t d  ∩  q + s e
    const den = cross(d, e);
    if (Math.abs(den) < 1e-9) return null;
    const t = cross(sub(q, p), e) / den;
    return add(p, mul(d, t));
  }
  function segIntersect(a, b, c, d) {
    const r = sub(b, a), s = sub(d, c), den = cross(r, s);
    if (Math.abs(den) < 1e-12) return false;
    const t = cross(sub(c, a), s) / den, u = cross(sub(c, a), r) / den;
    return t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9;
  }
  function polygonsOverlap(A, B) {
    for (let i = 0; i < A.length; i++) for (let j = 0; j < B.length; j++)
      if (segIntersect(A[i], A[(i + 1) % A.length], B[j], B[(j + 1) % B.length])) return true;
    return pointInPolygon(A[0], B) || pointInPolygon(B[0], A);
  }
  /** Clip polygon to the half-plane dot(p - o, nrm) >= 0 (Sutherland–Hodgman). */
  function clipHalf(poly, o, nrm) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const da = dot(sub(a, o), nrm), db = dot(sub(b, o), nrm);
      if (da >= 0) out.push(a);
      if ((da >= 0) !== (db >= 0)) { const t = da / (da - db); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
    }
    return out;
  }
  /** Ear-clipping triangulation of a simple polygon (no holes). Returns index triples. */
  function triangulate(poly) {
    const n = poly.length; if (n < 3) return [];
    const idx = []; for (let i = 0; i < n; i++) idx.push(i);
    if (polygonArea(poly) < 0) idx.reverse();
    const tris = []; let guard = 0;
    const inTri = (p, a, b, c) => cross(sub(b, a), sub(p, a)) >= -1e-12 && cross(sub(c, b), sub(p, b)) >= -1e-12 && cross(sub(a, c), sub(p, c)) >= -1e-12;
    while (idx.length > 3 && guard++ < 10000) {
      let clipped = false;
      for (let k = 0; k < idx.length; k++) {
        const i0 = idx[(k + idx.length - 1) % idx.length], i1 = idx[k], i2 = idx[(k + 1) % idx.length];
        const a = poly[i0], b = poly[i1], c = poly[i2];
        const cr = cross(sub(b, a), sub(c, b));
        if (cr <= 1e-12) { if (Math.abs(cr) <= 1e-12 && idx.length > 3) { idx.splice(k, 1); clipped = true; break; } continue; }
        let ok = true;
        for (const j of idx) { if (j === i0 || j === i1 || j === i2) continue; if (inTri(poly[j], a, b, c)) { ok = false; break; } }
        if (!ok) continue;
        tris.push([i0, i1, i2]); idx.splice(k, 1); clipped = true; break;
      }
      if (!clipped) break;
    }
    if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
    else for (let k = 1; k + 1 < idx.length; k++) tris.push([idx[0], idx[k], idx[k + 1]]);   // degenerate fallback
    return tris;
  }

  // ---------------------------------------------------------------- wall frames and joins
  function frame(w) {
    const d = sub(w.b, w.a), L = Math.hypot(d[0], d[1]);
    const u = L > 0 ? [d[0] / L, d[1] / L] : [1, 0];
    return { L, u, n: [-u[1], u[0]], h: w.thickness / 2 };
  }
  /** Resolve how every wall end meets its neighbours: free end, shared joint, or T into a wall. */
  function analyzeJoins(walls) {
    const F = walls.map(frame);
    const ends = [];
    walls.forEach((w, i) => {
      ends.push({ wi: i, e: 0, p: w.a, d: F[i].u });
      ends.push({ wi: i, e: 1, p: w.b, d: mul(F[i].u, -1) });
    });
    // cluster coincident endpoints into joints
    const nodes = [];
    for (const en of ends) {
      let node = nodes.find(nd => dist(nd.p, en.p) < JOIN_TOL);
      if (!node) { node = { p: en.p.slice(), ends: [] }; nodes.push(node); }
      node.ends.push(en); en.node = node;
    }
    const res = walls.map(() => [null, null]);
    for (const node of nodes) {
      if (node.ends.length === 1) {
        const en = node.ends[0], fr = F[en.wi];
        // T: the end touches the interior of another wall
        let tee = null;
        walls.forEach((o, j) => {
          if (j === en.wi || tee) return;
          const fo = F[j]; const s = dot(sub(en.p, o.a), fo.u), off = Math.abs(dot(sub(en.p, o.a), fo.n));
          if (s > JOIN_TOL && s < fo.L - JOIN_TOL && off < Math.max(JOIN_TOL, fo.h * 0.6)) tee = j;
        });
        const nd = [-en.d[1], en.d[0]];
        if (tee !== null) {
          const fo = F[tee], o = walls[tee];
          const sg = Math.sign(dot(en.d, fo.n)) || 1;
          const faceO = add(o.a, mul(fo.n, fo.h * sg));
          const cp = lineIntersect(add(en.p, mul(nd, fr.h)), en.d, faceO, fo.u) || add(en.p, mul(nd, fr.h));
          const cm = lineIntersect(add(en.p, mul(nd, -fr.h)), en.d, faceO, fo.u) || add(en.p, mul(nd, -fr.h));
          res[en.wi][en.e] = { kind: 'tee', other: tee, plus: cp, minus: cm, node: null, nd };
        } else {
          res[en.wi][en.e] = { kind: 'free', plus: add(en.p, mul(nd, fr.h)), minus: add(en.p, mul(nd, -fr.h)), node: null, nd };
        }
        continue;
      }
      // shared joint: sort by direction angle and miter neighbouring faces
      const E = node.ends.slice().sort((a, b) => Math.atan2(a.d[1], a.d[0]) - Math.atan2(b.d[1], b.d[0]));
      const corner = (ei, ej) => {           // +side face of ei meets −side face of ej
        const fi = F[ei.wi], fj = F[ej.wi];
        const ni = [-ei.d[1], ei.d[0]], nj = [-ej.d[1], ej.d[0]];
        const pi = add(node.p, mul(ni, fi.h)), pj = add(node.p, mul(nj, -fj.h));
        const x = Math.abs(cross(ei.d, ej.d)) < 0.02 ? null : lineIntersect(pi, ei.d, pj, ej.d);
        if (!x || dist(x, node.p) > 4 * (fi.h + fj.h)) return { ci: pi, cj: pj };
        return { ci: x, cj: x };
      };
      for (let k = 0; k < E.length; k++) {
        const ei = E[k], ej = E[(k + 1) % E.length];
        const c = E.length === 1 ? null : corner(ei, ej);
        ei.plusC = c.ci; ej.minusC = c.cj;
      }
      for (const en of E) {
        res[en.wi][en.e] = { kind: 'node', plus: en.plusC, minus: en.minusC, node: node.p, nd: [-en.d[1], en.d[0]],
                             neighbours: E.filter(x => x !== en).map(x => x.wi) };
      }
    }
    // Express each end on the wall's own sides: +n (P) and −n (M), with distance s along u.
    return walls.map((w, i) => {
      const f = F[i];
      const [ja, jb] = res[i];
      // end a: d = u, nd = n  -> plus is +n.   end b: d = -u, nd = -n -> plus is -n.
      const aP = ja.plus, aM = ja.minus, bP = jb.minus, bM = jb.plus;
      const s = p => dot(sub(p, w.a), f.u);
      return { frame: f, ends: [ja, jb], P: [aP, bP], M: [aM, bM], sP: [s(aP), s(bP)], sM: [s(aM), s(bM)],
               clear: [Math.max(s(aP), s(aM)), Math.min(s(bP), s(bM))] };
    });
  }
  function footprint(w, J) {
    const pts = [J.P[0], J.P[1]];
    if (J.ends[1].kind === 'node') pts.push(J.ends[1].node);
    pts.push(J.M[1], J.M[0]);
    if (J.ends[0].kind === 'node') pts.push(J.ends[0].node);
    return pts;
  }
  /** Part of a wall footprint between s0 and s1 along the wall. */
  function footprintSlab(w, J, poly, s0, s1) {
    const f = J.frame;
    let p = clipHalf(poly, add(w.a, mul(f.u, s0)), f.u);
    if (p.length) p = clipHalf(p, add(w.a, mul(f.u, s1)), mul(f.u, -1));
    return p;
  }

  /**
   * Fixture (e.g. a vanity) against a wall face: back edge on the face at offset ± width/2,
   * front edge `depth` into the room. side 'left' is the −n face (left of a→b), 'right' the +n face.
   */
  function fixtureFootprint(w, fx) {
    const f = frame(w), sg = fx.side === 'left' ? -1 : 1;
    const nrm = mul(f.n, sg), base = add(w.a, mul(nrm, f.h));
    const p0 = add(base, mul(f.u, fx.offset - fx.width / 2)), p1 = add(base, mul(f.u, fx.offset + fx.width / 2));
    return [p0, p1, add(p1, mul(nrm, fx.depth)), add(p0, mul(nrm, fx.depth))];
  }

  // ---------------------------------------------------------------- paint
  // A rule's `wall` names the side of the room that wall bounds; its face points the other way.
  const FACE_INTO_ROOM = { north: [0, 1], south: [0, -1], east: [-1, 0], west: [1, 0] };
  const EXTERIOR_RGB = [0.83, 0.81, 0.77];
  const UNPAINTED_RGB = [0.93, 0.91, 0.88];
  function hexRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return null;
    const n = parseInt(m[1], 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  function roomAt(plan, q) { for (const r of plan.rooms) if (pointInPolygon(q, r.polygon)) return r.id; return null; }
  /** Floor elevation of a room (ft above the house floor; the garage is below it). */
  function roomFloor(plan, id) { const r = id && plan.rooms.find(x => x.id === id); return (r && r.floor) || 0; }
  const STAIR_DIRS = { east: [1, 0], west: [-1, 0], south: [0, 1], north: [0, -1] };
  /** A stair's steps from the bottom up, each { poly, z } (top surface); the last one is the landing. */
  function stairSteps(st) {
    const d = STAIR_DIRS[st.direction] || STAIR_DIRS.east, alongX = d[0] !== 0, sgn = d[0] + d[1];
    const xs = st.polygon.map(p => p[0]), ys = st.polygon.map(p => p[1]);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const [a0, a1] = alongX ? [x0, x1] : [y0, y1], start = sgn > 0 ? a0 : a1;
    const runs = st.treads.slice(); runs.push(Math.max(0, (a1 - a0) - runs.reduce((t, v) => t + v, 0)));
    const out = []; let s = 0, z = st.base;
    runs.forEach((run, k) => {
      z = k === runs.length - 1 ? st.top : z + (st.risers[k] || 0);
      const p = start + sgn * s, q = start + sgn * (s + run), lo = Math.min(p, q), hi = Math.max(p, q); s += run;
      out.push({ z, poly: alongX ? [[lo, y0], [hi, y0], [hi, y1], [lo, y1]] : [[x0, lo], [x1, lo], [x1, hi], [x0, hi]] });
    });
    return out;
  }
  /** Walking surface height at a plan point: stairs, else the room's floor, else the ground outside (plan.grade). */
  function floorAt(plan, p, strict) {
    for (const st of plan.stairs || []) if (pointInPolygon(p, st.polygon)) {
      let z = st.base; for (const sp of stairSteps(st)) if (pointInPolygon(p, sp.poly)) z = sp.z;
      return z;
    }
    const id = roomAt(plan, p);
    if (id) return roomFloor(plan, id);
    if (strict) return plan.grade || 0;
    // a doorway threshold (inside a wall) is level with the higher floor beside it
    let z = -Infinity;
    for (const [dx, dy] of NEAR) { const r = roomAt(plan, [p[0] + dx, p[1] + dy]); if (r) z = Math.max(z, roomFloor(plan, r)); }
    return isFinite(z) ? z : (plan.grade || 0);
  }
  const NEAR = [[0.6, 0], [-0.6, 0], [0, 0.6], [0, -0.6], [0.42, 0.42], [-0.42, 0.42], [0.42, -0.42], [-0.42, -0.42]];
  /** Paint id for a wall face in `roomId` whose normal (pointing into the room) is `nrm`. */
  function paintFor(plan, roomId, nrm) {
    const fin = plan.finishes; if (!fin || !roomId) return null;
    let p = fin.interiorWalls || null;
    for (const r of fin.rules || []) {
      if (r.room !== roomId) continue;
      if (r.wall && !(FACE_INTO_ROOM[r.wall] && dot(FACE_INTO_ROOM[r.wall], nrm) > Math.SQRT1_2)) continue;
      p = r.paint;
    }
    return p;
  }
  function paintRgb(plan, id, roomId) {
    if (!roomId) return EXTERIOR_RGB;
    const p = id && plan.paints && plan.paints[id];
    return (p && hexRgb(p.hex)) || UNPAINTED_RGB;
  }
  /**
   * Split one face of a wall (side +1 = +n face, −1 = −n face) between s0 and s1 into runs
   * that face the same room, each with its paint. Room changes are located to ~1/16".
   */
  function faceRuns(plan, w, side, s0, s1) {
    const f = frame(w), nrm = mul(f.n, side);
    const probe = s => roomAt(plan, add(add(w.a, mul(f.u, s)), mul(nrm, f.h + 0.3)));
    const runs = [];
    const step = 0.25, n = Math.max(1, Math.ceil((s1 - s0) / step));
    let curS = s0, curR = probe(Math.min(s1, s0 + 0.05));
    for (let k = 1; k <= n; k++) {
      const s = k === n ? Math.max(s0, s1 - 0.05) : s0 + (s1 - s0) * k / n;
      const r = probe(s);
      if (r === curR) continue;
      let lo = s0 + (s1 - s0) * (k - 1) / n, hi = s;          // bisect the change
      for (let it = 0; it < 8; it++) { const m = (lo + hi) / 2; if (probe(m) === curR) lo = m; else hi = m; }
      runs.push({ s0: curS, s1: hi, room: curR }); curS = hi; curR = r;
    }
    runs.push({ s0: curS, s1, room: curR });
    return runs.filter(r => r.s1 - r.s0 > 1e-4).map(r => ({ ...r, paint: paintFor(plan, r.room, nrm) }));
  }
  // ---------------------------------------------------------------- floor tile
  /** The floor finish for a room id, or null (untiled: garage, stairs, outside). */
  function floorFor(plan, roomId) {
    const fl = plan.finishes && plan.finishes.floor;
    if (!fl || !roomId || (fl.exceptRooms || []).includes(roomId)) return null;
    return (plan.floorings || {})[fl.material] ? fl.material : null;
  }
  /** Plank coordinates: u counts plank widths across, v plank lengths along the long axis. */
  function plankUV(plan) {
    const fl = plan.finishes.floor, m = plan.floorings[fl.material], o = fl.origin || [0, 0];
    const ns = fl.lengthAxis !== 'east-west';
    return p => ns ? [(p[0] - o[0]) / m.width, (p[1] - o[1]) / m.length] : [(p[1] - o[1]) / m.width, (p[0] - o[0]) / m.length];
  }
  /** Area to tile and a box count. Areas are stud-to-stud (no drywall), so slightly generous. */
  function floorTakeoff(plan, waste = 0.10) {
    const fl = plan.finishes && plan.finishes.floor; if (!fl || !plan.floorings || !plan.floorings[fl.material]) return null;
    const m = plan.floorings[fl.material];
    let area = 0; const rooms = [];
    for (const r of plan.rooms) if (floorFor(plan, r.id)) { const a = Math.abs(polygonArea(r.polygon)); area += a; rooms.push(r.id); }
    const plank = m.width * m.length;
    return { material: fl.material, area, rooms, waste, planks: Math.ceil(area * (1 + waste) / plank),
             boxes: Math.ceil(area * (1 + waste) / m.sqftPerBox), plankArea: plank };
  }

  /** Every painted wall-face run in plan coordinates, for the 2D overlay and paint take-offs. */
  function paintLayout(plan) {
    const J = analyzeJoins(plan.walls), out = [];
    plan.walls.forEach((w, i) => {
      const f = J[i].frame;
      for (const side of [1, -1]) {
        const sp = side > 0 ? J[i].sP : J[i].sM, nrm = mul(f.n, side);
        for (const r of faceRuns(plan, w, side, sp[0], sp[1])) {
          const at = s => add(add(w.a, mul(f.u, s)), mul(nrm, f.h));
          out.push({ wall: w.id, side: side > 0 ? 'right' : 'left', s0: r.s0, s1: r.s1, p0: at(r.s0), p1: at(r.s1), normal: nrm, room: r.room, paint: r.paint });
        }
      }
    });
    return out;
  }

  // ---------------------------------------------------------------- derived values
  function wallHeights(plan) {
    const def = plan.defaults.wallHeight;
    return plan.walls.map(w => {
      if (w.height != null) return w.height;
      const f = frame(w); let hmax = 0;
      const steps = Math.max(2, Math.ceil(f.L / 2));
      for (let k = 0; k <= steps; k++) {
        const s = f.L * (k / steps);
        for (const sg of [1, -1]) {
          const q = add(add(w.a, mul(f.u, s)), mul(f.n, sg * (f.h + 0.35)));
          for (const r of plan.rooms) if (r.ceiling && pointInPolygon(q, r.polygon)) hmax = Math.max(hmax, (r.floor || 0) + r.ceiling);
        }
      }
      return hmax || def;
    });
  }
  /** Bottom of each wall: the lowest floor beside it (walls around the sunken garage reach down to it). */
  function wallBases(plan) {
    return plan.walls.map(w => {
      if (w.height != null) return 0;
      const f = frame(w); let zmin = Infinity;
      const steps = Math.max(2, Math.ceil(f.L / 2));
      for (let k = 0; k <= steps; k++) {
        const s = f.L * (k / steps);
        for (const sg of [1, -1]) {
          const q = add(add(w.a, mul(f.u, s)), mul(f.n, sg * (f.h + 0.35)));
          zmin = Math.min(zmin, floorAt(plan, q, true));   // outside: down to the ground (plan.grade)
        }
      }
      return isFinite(zmin) ? Math.min(0, zmin) : 0;
    });
  }
  /** The floor an opening is walked from: the lower of the floors either side of it (outside is ignored). */
  function openingFloor(plan, w, o) {
    const f = frame(w), c = add(w.a, mul(f.u, o.offset)); let z = Infinity;
    for (const sg of [1, -1]) { const q = add(c, mul(f.n, sg * (f.h + 0.4))); if (roomAt(plan, q)) z = Math.min(z, floorAt(plan, q)); }
    return isFinite(z) ? z : 0;
  }
  function openingSpan(o, H) {
    const z0 = o.sill || 0;
    const z1 = o.height == null ? H : Math.min(H, z0 + o.height);
    return [z0, z1];
  }
  function isPassable(o, H, floor = 0) {
    if (o.kind === 'window') return false;
    const [z0, z1] = openingSpan(o, H);
    return z0 <= floor + PASS_SILL && z1 - Math.max(z0, floor) >= Math.min(PASS_HEAD, H - floor);
  }

  // ---------------------------------------------------------------- validation
  /**
   * Validate a plan (and optionally furniture). Returns { errors, warnings }; a plan with
   * errors must not be rebuilt. Furniture items: { id, name, x, y, w, d, rot } in feet.
   */
  function validate(plan, furniture) {
    const errors = [], warnings = [];
    const num = v => typeof v === 'number' && isFinite(v);
    if (plan.units !== UNIT) errors.push(`plan.units must be "${UNIT}" (got ${JSON.stringify(plan.units)})`);
    const ids = new Set();
    plan.walls.forEach(w => {
      if (ids.has(w.id)) errors.push(`Duplicate wall id ${w.id}`); ids.add(w.id);
      if (![w.a[0], w.a[1], w.b[0], w.b[1], w.thickness].every(num)) { errors.push(`Wall ${w.id}: coordinates and thickness must be numbers`); return; }
      const L = dist(w.a, w.b);
      if (L < 0.05) errors.push(`Wall ${w.id} has zero length (${formatFtIn(L)})`);
      if (!(w.thickness > 0.05 && w.thickness < 3)) errors.push(`Wall ${w.id}: thickness ${formatFtIn(w.thickness)} is out of range`);
      if (w.height != null && !(w.height > 1 && w.height < 40)) errors.push(`Wall ${w.id}: height ${w.height} ft is out of range`);
    });
    if (errors.length) return { errors, warnings };
    const J = analyzeJoins(plan.walls), H = wallHeights(plan), B = wallBases(plan);
    const byWall = new Map(plan.walls.map((w, i) => [w.id, i]));
    const perWall = new Map();
    const oids = new Set();
    plan.openings.forEach(o => {
      if (oids.has(o.id)) errors.push(`Duplicate opening id ${o.id}`); oids.add(o.id);
      const i = byWall.get(o.wall);
      if (i === undefined) { errors.push(`Opening ${o.id}: wall ${o.wall} does not exist`); return; }
      if (![o.offset, o.width].every(num) || !(o.width > 0.1)) { errors.push(`Opening ${o.id}: offset and width must be positive numbers`); return; }
      const [c0, c1] = J[i].clear, s0 = o.offset - o.width / 2, s1 = o.offset + o.width / 2;
      if (s0 < c0 - OPEN_TOL || s1 > c1 + OPEN_TOL)
        errors.push(`Opening ${o.id} (${formatFtIn(o.width)} wide at ${formatFtIn(o.offset)}) runs past wall ${o.wall}, whose clear length is ${formatFtIn(c0)} to ${formatFtIn(c1)}`);
      const [z0, z1] = openingSpan(o, H[i]);
      if (!(z0 >= B[i] - OPEN_TOL)) errors.push(`Opening ${o.id}: sill ${formatFtIn(z0)} is below the bottom of wall ${o.wall} (${formatFtIn(B[i])})`);
      if (o.height != null && !(o.height > 0)) errors.push(`Opening ${o.id}: height must be > 0`);
      if (o.glass != null && typeof o.glass !== 'boolean') errors.push(`Opening ${o.id}: glass must be true or false`);
      if (o.height != null && z0 + o.height > H[i] + OPEN_TOL) warnings.push(`Opening ${o.id}: top (${formatFtIn(z0 + o.height)}) is above wall ${o.wall} height ${formatFtIn(H[i])}; clipped to the wall`);
      if (!perWall.has(o.wall)) perWall.set(o.wall, []);
      perWall.get(o.wall).push([s0, s1, o.id]);
    });
    perWall.forEach((list, wid) => {
      list.sort((a, b) => a[0] - b[0]);
      for (let k = 1; k < list.length; k++)
        if (list[k][0] < list[k - 1][1] - OPEN_TOL) errors.push(`Openings ${list[k - 1][2]} and ${list[k][2]} overlap on wall ${wid}`);
    });
    const fids = new Set();
    (plan.fixtures || []).forEach(fx => {
      if (fids.has(fx.id)) errors.push(`Duplicate fixture id ${fx.id}`); fids.add(fx.id);
      const i = byWall.get(fx.wall);
      if (i === undefined) { errors.push(`Fixture ${fx.id}: wall ${fx.wall} does not exist`); return; }
      if (![fx.offset, fx.width, fx.depth, fx.height].every(num)) { errors.push(`Fixture ${fx.id}: offset, width, depth and height must be numbers`); return; }
      if (!(fx.width > 0.1)) errors.push(`Fixture ${fx.id}: width must be more than 0`);
      if (!(fx.depth > 0.1 && fx.depth < 6)) errors.push(`Fixture ${fx.id}: depth ${formatFtIn(fx.depth)} is out of range`);
      if (!(fx.height > 0.1 && fx.height < H[i])) errors.push(`Fixture ${fx.id}: height ${formatFtIn(fx.height)} is out of range`);
      if (fx.side !== 'left' && fx.side !== 'right') errors.push(`Fixture ${fx.id}: side must be "left" or "right"`);
      const face = fx.side === 'left' ? J[i].sM : J[i].sP, s0 = fx.offset - fx.width / 2, s1 = fx.offset + fx.width / 2;
      if (s0 < face[0] - OPEN_TOL || s1 > face[1] + OPEN_TOL)
        errors.push(`Fixture ${fx.id} (${formatFtIn(fx.width)} wide) runs past the ${fx.side} face of wall ${fx.wall}, which runs ${formatFtIn(face[0])} to ${formatFtIn(face[1])}`);
      for (const o of plan.openings) if (o.wall === fx.wall && Math.min(s1, o.offset + o.width / 2) - Math.max(s0, o.offset - o.width / 2) > OPEN_TOL && (o.sill || 0) < fx.height)
        warnings.push(`Fixture ${fx.id} sits in front of opening ${o.id}`);
    });
    if (plan.finishes) {
      const paints = plan.paints || {}, rooms = new Set(plan.rooms.map(r => r.id));
      const chk = (id, where) => { if (id && !paints[id]) errors.push(`${where}: paint ${id} is not in plan.paints`); };
      chk(plan.finishes.interiorWalls, 'finishes.interiorWalls');
      (plan.finishes.rules || []).forEach((r, k) => {
        chk(r.paint, `finishes.rules[${k}]`);
        if (!rooms.has(r.room)) errors.push(`finishes.rules[${k}]: room ${r.room} does not exist`);
        if (r.wall && !FACE_INTO_ROOM[r.wall]) errors.push(`finishes.rules[${k}]: wall must be north, south, east or west`);
      });
      for (const [id, p] of Object.entries(paints)) if (!hexRgb(p.hex)) errors.push(`Paint ${id}: hex "${p.hex}" is not #RRGGBB`);
      const bb = plan.finishes.baseboard;
      if (bb) {
        if (!(bb.height > 0 && bb.height < 2)) errors.push('finishes.baseboard.height must be between 0 and 2 ft');
        if (!(bb.thickness > 0 && bb.thickness < 0.25)) errors.push('finishes.baseboard.thickness must be between 0 and 3"');
        if (bb.color && !hexRgb(bb.color)) errors.push(`finishes.baseboard.color "${bb.color}" is not #RRGGBB`);
        for (const id of bb.exceptRooms || []) if (!rooms.has(id)) errors.push(`finishes.baseboard.exceptRooms: room ${id} does not exist`);
      }
      const fl = plan.finishes.floor;
      if (fl) {
        const m = (plan.floorings || {})[fl.material];
        if (!m) errors.push(`finishes.floor: material ${fl.material} is not in plan.floorings`);
        else if (!(m.width > 0 && m.length > 0)) errors.push(`Flooring ${fl.material}: width and length must be more than 0`);
        if (fl.lengthAxis && !['north-south', 'east-west'].includes(fl.lengthAxis)) errors.push('finishes.floor.lengthAxis must be "north-south" or "east-west"');
        for (const id of fl.exceptRooms || []) if (!rooms.has(id)) errors.push(`finishes.floor.exceptRooms: room ${id} does not exist`);
      }
    }
    // crossing walls (would overlap in 3D)
    for (let i = 0; i < plan.walls.length; i++) for (let j = i + 1; j < plan.walls.length; j++) {
      const a = plan.walls[i], b = plan.walls[j];
      if (segIntersect(a.a, a.b, b.a, b.b)) {
        const x = lineIntersect(a.a, sub(a.b, a.a), b.a, sub(b.b, b.a));
        const nearEnd = x && [a.a, a.b, b.a, b.b].some(p => dist(p, x) < Math.max(a.thickness, b.thickness));
        if (!nearEnd) warnings.push(`Walls ${a.id} and ${b.id} cross; split one at the crossing to avoid overlapping geometry`);
      }
    }
    (plan.stairs || []).forEach(st => {
      if (!Array.isArray(st.polygon) || st.polygon.length < 3) { errors.push(`Stairs ${st.id}: polygon needed`); return; }
      if (!STAIR_DIRS[st.direction]) errors.push(`Stairs ${st.id}: direction must be north, south, east or west`);
      if (!Array.isArray(st.treads) || !Array.isArray(st.risers) || st.risers.length !== st.treads.length + 1) errors.push(`Stairs ${st.id}: needs one more riser than treads`);
      else if (Math.abs(st.base + st.risers.reduce((t, v) => t + v, 0) - st.top) > 0.02) warnings.push(`Stairs ${st.id}: risers add up to ${formatFtIn(st.risers.reduce((t, v) => t + v, 0))}, not the ${formatFtIn(st.top - st.base)} rise`);
    });
    plan.rooms.forEach(r => {
      if (!Array.isArray(r.polygon) || r.polygon.length < 3 || Math.abs(polygonArea(r.polygon)) < 0.5)
        errors.push(`Room ${r.id} (${r.name}) needs a polygon with at least 3 points and some area`);
      else if (r.keyArea && Math.abs(Math.abs(polygonArea(r.polygon)) - r.keyArea) > Math.max(2, 0.12 * r.keyArea))
        warnings.push(`Room ${r.name}: drawn area ${Math.abs(polygonArea(r.polygon)).toFixed(1)} SF differs from the measured ${r.keyArea} SF`);
    });
    if (furniture && !errors.length) {
      const fp = plan.walls.map((w, i) => footprint(w, J[i]));
      for (const it of furniture) {
        if (![it.x, it.y, it.w, it.d].every(num) || it.w <= 0 || it.d <= 0) { errors.push(`Furniture ${it.name}: invalid size or position`); continue; }
        const rect = furnitureRect(it);
        const inRooms = p => plan.rooms.some(r => pointInPolygon(p, r.polygon)) || fp.some(f => pointInPolygon(p, f));
        if (!inRooms([it.x, it.y]) || rect.filter(p => !inRooms(p)).length > 1)
          warnings.push(`${it.name} is outside the house footprint`);
        else if (it.shape !== 'rug' && fp.some(f => polygonsOverlap(rect, f)))
          warnings.push(`${it.name} overlaps a wall`);
        else if (it.shape !== 'rug' && (plan.fixtures || []).some(fx => { const w = plan.walls.find(x => x.id === fx.wall); return w && polygonsOverlap(rect, fixtureFootprint(w, fx)); }))
          warnings.push(`${it.name} overlaps a bathroom vanity`);
      }
    }
    return { errors, warnings };
  }
  function furnitureRect(it) {
    const a = (it.rot || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), hw = it.w / 2, hd = it.d / 2;
    return [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]].map(([x, y]) => [it.x + x * c - y * s, it.y + x * s + y * c]);
  }

  // ---------------------------------------------------------------- mesh building
  function MeshBuf() { this.pos = []; this.nrm = []; this.idx = []; this.col = null; }
  MeshBuf.prototype.poly3 = function (pts, n) {      // planar convex-or-simple polygon in 3D, given 2D tris
    const base = this.pos.length / 3;
    for (const p of pts) { this.pos.push(p[0], p[1], p[2]); this.nrm.push(n[0], n[1], n[2]); }
    return base;
  };
  MeshBuf.prototype.quad = function (a, b, c, d, n, color) {
    const base = this.poly3([a, b, c, d], n);
    if (this.col) { const k = color || this.base; for (let i = 0; i < 4; i++) this.col.push(k[0], k[1], k[2]); }
    // orient so the winding matches n
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
    if (cx * n[0] + cy * n[1] + cz * n[2] >= 0) this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else this.idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  MeshBuf.prototype.flat = function (poly2, y, up, color) {   // horizontal polygon at height y
    const tris = triangulate(poly2); if (!tris.length) return 0;
    const base = this.pos.length / 3;
    for (const p of poly2) {
      this.pos.push(p[0], y, p[1]); this.nrm.push(0, up ? 1 : -1, 0);
      if (this.col) { const k = color || this.base; this.col.push(k[0], k[1], k[2]); }
      if (this.uv) { const t = this.uvAt(p); this.uv.push(t[0], t[1]); }
    }
    let area = 0;
    for (const [i, j, k] of tris) {
      const a = poly2[i], b = poly2[j], c = poly2[k];
      const ccw = cross(sub(b, a), sub(c, a));              // plan coords (x east, y south)
      area += Math.abs(ccw) / 2;
      // 3D up = +Y. With X = x, Z = y, a triangle faces +Y when its plan winding is clockwise
      // as seen with +y down, i.e. cross < 0 here.
      const faceUp = ccw < 0;
      if (faceUp === !!up) this.idx.push(base + i, base + j, base + k); else this.idx.push(base + i, base + k, base + j);
    }
    return area;
  };
  MeshBuf.prototype.box = function (cx, cy, cz, sx, sy, sz, ang) {  // oriented box, ang about Y (plan rotation)
    const c = Math.cos(ang), s = Math.sin(ang);
    const P = (x, y, z) => [cx + x * c - z * s, cy + y, cz + x * s + z * c];
    const hx = sx / 2, hz = sz / 2;
    const v = [P(-hx, 0, -hz), P(hx, 0, -hz), P(hx, 0, hz), P(-hx, 0, hz), P(-hx, sy, -hz), P(hx, sy, -hz), P(hx, sy, hz), P(-hx, sy, hz)];
    const N = (x, z) => [x * c - z * s, 0, x * s + z * c];
    this.quad(v[4], v[5], v[6], v[7], [0, 1, 0]); this.quad(v[0], v[3], v[2], v[1], [0, -1, 0]);
    this.quad(v[0], v[1], v[5], v[4], N(0, -1)); this.quad(v[2], v[3], v[7], v[6], N(0, 1));
    this.quad(v[1], v[2], v[6], v[5], N(1, 0)); this.quad(v[3], v[0], v[4], v[7], N(-1, 0));
  };
  MeshBuf.prototype.out = function () {
    return { positions: new Float32Array(this.pos), normals: new Float32Array(this.nrm),
             indices: new Uint32Array(this.idx), colors: this.col ? new Float32Array(this.col) : null,
             uvs: this.uv ? new Float32Array(this.uv) : null };
  };

  const FLOOR_TONES = { garage: [0.62, 0.62, 0.6], bath: [0.86, 0.87, 0.86], closet: [0.74, 0.66, 0.55], default: [0.78, 0.67, 0.52],
                        stair: [0.66, 0.56, 0.44], stairSide: [0.55, 0.47, 0.38] };
  function floorTone(r) {
    const n = r.name.toLowerCase();
    if (n.includes('garage')) return FLOOR_TONES.garage;
    if (n.includes('bath') || n.includes('laundry')) return FLOOR_TONES.bath;
    if (n.includes('closet')) return FLOOR_TONES.closet;
    return FLOOR_TONES.default;
  }

  /**
   * Build all static geometry and colliders from the plan. Throws if the plan has errors.
   * Returns { meshes:{walls,floors,ceilings,glass,doors}, walls:[...], openings:[...],
   *           roomFloorArea:{id:SF}, colliders:[{poly,kind,id}], bounds, stats }.
   */
  function buildScene(plan) {
    const v = validate(plan);
    if (v.errors.length) { const e = new Error('Plan has errors:\n' + v.errors.join('\n')); e.validation = v; throw e; }
    const J = analyzeJoins(plan.walls), H = wallHeights(plan), B = wallBases(plan);
    const wallsM = new MeshBuf(), glassM = new MeshBuf(), doorsM = new MeshBuf(), floorsM = new MeshBuf(), ceilM = new MeshBuf(), fixM = new MeshBuf();
    floorsM.col = [];
    const tileM = new MeshBuf();                       // tiled floors carry plank UVs instead of colour
    const tiled = !!(plan.finishes && plan.finishes.floor && plan.floorings && plan.floorings[plan.finishes.floor.material]);
    if (tiled) { tileM.uv = []; tileM.uvAt = plankUV(plan); }
    const floorFill = (poly, roomIds, tone, z = 0) => (tiled && roomIds.some(id => floorFor(plan, id)) ? tileM.flat(poly, z, true) : floorsM.flat(poly, z, true, tone));
    // Walls carry per-vertex paint colour. Tops, reveals and end caps take the house colour.
    const houseRgb = paintRgb(plan, plan.finishes && plan.finishes.interiorWalls, 'interior');
    wallsM.col = []; wallsM.base = houseRgb;
    const paintArea = {};
    const openingsBy = new Map();
    plan.openings.forEach(o => { if (!openingsBy.has(o.wall)) openingsBy.set(o.wall, []); openingsBy.get(o.wall).push(o); });
    const wallInfo = [], openInfo = [], colliders = [];
    const X = (p, y) => [p[0], y, p[1]];

    plan.walls.forEach((w, i) => {
      const Ji = J[i], f = Ji.frame, Hi = H[i], Bi = B[i];
      const tri0 = wallsM.idx.length / 3;
      const ops = (openingsBy.get(w.id) || []).slice().sort((a, b) => a.offset - b.offset);
      const spans = ops.map(o => { const [z0, z1] = openingSpan(o, Hi); return { o, s0: o.offset - o.width / 2, s1: o.offset + o.width / 2, z0, z1 }; });
      const at = (s, side) => add(add(w.a, mul(f.u, s)), mul(f.n, side * f.h));
      // long faces, split around openings
      for (const side of [1, -1]) {
        const s0 = side > 0 ? Ji.sP[0] : Ji.sM[0], s1 = side > 0 ? Ji.sP[1] : Ji.sM[1];
        const nrm = [f.n[0] * side, 0, f.n[1] * side];
        let cur = s0;
        const runs = faceRuns(plan, w, side, s0, s1);
        const solid = (a, b, z0, z1) => {
          if (!(b - a > 1e-4 && z1 - z0 > 1e-4)) return;
          for (const r of runs) {                      // split the quad where the room (and paint) changes
            const p = Math.max(a, r.s0), q = Math.min(b, r.s1);
            if (q - p <= 1e-4) continue;
            wallsM.quad(X(at(p, side), z0), X(at(q, side), z0), X(at(q, side), z1), X(at(p, side), z1), nrm, paintRgb(plan, r.paint, r.room));
            const key = r.room ? (r.paint || 'unspecified') : 'exterior';
            paintArea[key] = (paintArea[key] || 0) + (q - p) * (z1 - z0);
          }
        };
        for (const sp of spans) {
          solid(cur, sp.s0, Bi, Hi);
          solid(sp.s0, sp.s1, Bi, sp.z0);
          solid(sp.s0, sp.s1, sp.z1, Hi);
          cur = sp.s1;
        }
        solid(cur, s1, Bi, Hi);
      }
      // opening reveals: jambs, sill tops, head soffits
      for (const sp of spans) {
        const jam = (s, dir) => wallsM.quad(X(at(s, -1), sp.z0), X(at(s, 1), sp.z0), X(at(s, 1), sp.z1), X(at(s, -1), sp.z1), [f.u[0] * dir, 0, f.u[1] * dir]);
        jam(sp.s0, 1); jam(sp.s1, -1);
        if (sp.z0 > Bi + 1e-4) wallsM.quad(X(at(sp.s0, -1), sp.z0), X(at(sp.s1, -1), sp.z0), X(at(sp.s1, 1), sp.z0), X(at(sp.s0, 1), sp.z0), [0, 1, 0]);
        if (sp.z1 < Hi - 1e-4) wallsM.quad(X(at(sp.s0, -1), sp.z1), X(at(sp.s1, -1), sp.z1), X(at(sp.s1, 1), sp.z1), X(at(sp.s0, 1), sp.z1), [0, -1, 0]);
      }
      // top face: footprint minus full-height openings
      const fp = footprint(w, Ji);
      const topCuts = spans.filter(sp => sp.z1 >= Hi - 1e-4);
      let segs = [[-1e9, 1e9]];
      for (const c of topCuts) segs = segs.flatMap(([a, b]) => [[a, Math.min(b, c.s0)], [Math.max(a, c.s1), b]]).filter(([a, b]) => b - a > 1e-4);
      for (const [a, b] of segs) { const piece = footprintSlab(w, Ji, fp, a, b); if (piece.length >= 3) wallsM.flat(piece, Hi, true); }
      // end caps: free ends fully; joints where this wall rises above its neighbours
      Ji.ends.forEach((en, e) => {
        const outward = e === 0 ? mul(f.u, -1) : f.u;
        // exposed parts of the end: above the neighbours' tops and below their bottoms
        let zTopN = Bi, zBotN = Bi;
        if (en.kind === 'tee') { zTopN = H[en.other]; zBotN = B[en.other]; }
        if (en.kind === 'node' && en.neighbours.length) { zTopN = Math.min(...en.neighbours.map(k => H[k])); zBotN = Math.max(...en.neighbours.map(k => B[k])); }
        const bands = [[Math.max(Bi, zTopN), Hi], [Bi, Math.min(Hi, zBotN)]].filter(([z0, z1]) => z1 - z0 > 1e-4);
        if (en.kind === 'free') bands.splice(0, bands.length, [Bi, Hi]);
        const chain = en.kind === 'node' ? [Ji.M[e], en.node, Ji.P[e]] : [Ji.M[e], Ji.P[e]];
        for (const [z0, z1] of bands) for (let k = 0; k + 1 < chain.length; k++) {
          const a = chain[k], b = chain[k + 1], ed = sub(b, a);
          let nn = [ed[1], -ed[0]]; const L = Math.hypot(nn[0], nn[1]) || 1; nn = [nn[0] / L, nn[1] / L];
          if (dot(nn, outward) < 0) nn = mul(nn, -1);
          wallsM.quad(X(a, z0), X(b, z0), X(b, z1), X(a, z1), [nn[0], 0, nn[1]]);
        }
      });
      // door leaves (shown open, as drawn on the plan) and glass
      for (const sp of spans) {
        const o = sp.o, wdt = sp.s1 - sp.s0, zTop = sp.z1 - 0.02, zBot = sp.z0 + 0.02;
        if (o.kind === 'window') {
          const m0 = add(w.a, mul(f.u, sp.s0)), m1 = add(w.a, mul(f.u, sp.s1));
          glassM.quad(X(m0, sp.z0), X(m1, sp.z0), X(m1, sp.z1), X(m0, sp.z1), [f.n[0], 0, f.n[1]]);
        } else if (o.kind === 'door' && (o.style === 'swing' || o.style === 'bifold')) {
          const sideSign = o.swing === 'left' ? -1 : 1;              // 'left' of a→b is −n
          const hinges = o.hinge === 'both' ? ['start', 'end'] : [o.hinge || 'start'];
          const leafW = o.style === 'bifold' ? wdt / 4 : wdt / hinges.length;
          for (const hg of hinges) {
            const s = hg === 'start' ? sp.s0 + DOOR_LEAF_T / 2 : sp.s1 - DOOR_LEAF_T / 2;
            const base = add(add(w.a, mul(f.u, s)), mul(f.n, sideSign * (f.h + leafW / 2)));
            const ang = Math.atan2(f.n[1], f.n[0]);
            if (!o.glass) { doorsM.box(base[0], zBot, base[1], leafW, zTop - zBot, DOOR_LEAF_T, ang); continue; }
            // glass door: a narrow frame (2 1/2" stiles, 7" bottom rail, 3" top rail) around a glass pane
            const sw = 2.5 / 12, rb = 7 / 12, rt = 3 / 12, inner = leafW - 2 * sw;
            const at2 = x => add(base, mul(f.n, x));
            for (const x of [-(leafW / 2 - sw / 2), leafW / 2 - sw / 2]) { const q = at2(x); doorsM.box(q[0], zBot, q[1], sw, zTop - zBot, DOOR_LEAF_T, ang); }
            doorsM.box(base[0], zBot, base[1], inner, rb, DOOR_LEAF_T, ang);
            doorsM.box(base[0], zTop - rt, base[1], inner, rt, DOOR_LEAF_T, ang);
            const g0 = at2(-inner / 2), g1 = at2(inner / 2);
            glassM.quad(X(g0, zBot + rb), X(g1, zBot + rb), X(g1, zTop - rt), X(g0, zTop - rt), [f.u[0], 0, f.u[1]]);
          }
        }
      }
      // colliders: footprint pieces between walkable openings
      let cuts = [[-1e9, 1e9]];
      for (const sp of spans) sp.floor = openingFloor(plan, w, sp.o);
      for (const sp of spans) if (isPassable(sp.o, Hi, sp.floor)) cuts = cuts.flatMap(([a, b]) => [[a, Math.min(b, sp.s0)], [Math.max(a, sp.s1), b]]).filter(([a, b]) => b - a > 1e-4);
      for (const [a, b] of cuts) { const piece = footprintSlab(w, Ji, fp, a, b); if (piece.length >= 3) colliders.push({ poly: piece, kind: 'wall', id: w.id }); }
      wallInfo.push({ id: w.id, height: Hi, length: f.L, clear: Ji.clear, footprint: fp, joins: Ji.ends.map(e => e.kind),
                      tri: [tri0, wallsM.idx.length / 3] });
      for (const sp of spans) {
        const c = add(w.a, mul(f.u, sp.o.offset));
        openInfo.push({ id: sp.o.id, wall: w.id, kind: sp.o.kind, center: c, s0: sp.s0, s1: sp.s1, z0: sp.z0, z1: sp.z1,
                        passable: isPassable(sp.o, Hi, sp.floor), floor: sp.floor, jambs: [add(w.a, mul(f.u, sp.s0)), add(w.a, mul(f.u, sp.s1))] });
        if (sp.z0 <= sp.floor + 1e-4) {   // threshold floor under walk-through openings: tiled if either side is
          const slab = footprintSlab(w, Ji, fp, sp.s0, sp.s1);
          const sides = [1, -1].map(sg => roomAt(plan, add(c, mul(f.n, sg * (f.h + 0.3)))));
          const sideRoom = plan.rooms.find(r => r.id === (sides[0] || sides[1]) && (r.floor || 0) === sp.floor) || plan.rooms.find(r => r.id === (sides[0] || sides[1]));
          if (slab.length >= 3) floorFill(slab, sides, sideRoom ? floorTone(sideRoom) : FLOOR_TONES.default, Math.max(sp.z0, Bi));
        }
      }
    });
    // baseboards: along every finished wall face, stopping at floor-level openings and at fixtures
    const bbM = new MeshBuf(); let baseboardFeet = 0; const baseboardRuns = [];
    const bb = plan.finishes && plan.finishes.baseboard;
    if (bb) {
      const bbRgb = hexRgb(bb.color) || [1, 1, 1], hB = bb.height, tB = bb.thickness, skip = new Set(bb.exceptRooms || []);
      bbM.col = []; bbM.base = bbRgb;
      plan.walls.forEach((w, i) => {
        const Ji = J[i], f = Ji.frame, Hi = H[i];
        for (const side of [1, -1]) {
          const span = side > 0 ? Ji.sP : Ji.sM, nrm = mul(f.n, side);
          const sideName = side > 0 ? 'right' : 'left';
          let ivs = faceRuns(plan, w, side, span[0], span[1]).filter(r => r.room && !skip.has(r.room)).map(r => [r.s0, r.s1]);
          const cut = (a0, a1) => { ivs = ivs.flatMap(([a, b]) => [[a, Math.min(b, a0)], [Math.max(a, a1), b]]).filter(([a, b]) => b - a > 1e-3); };
          for (const o of plan.openings) if (o.wall === w.id && openingSpan(o, Hi)[0] < hB) cut(o.offset - o.width / 2, o.offset + o.width / 2);
          for (const fx of plan.fixtures || []) if (fx.wall === w.id && fx.side === sideName) cut(fx.offset - fx.width / 2, fx.offset + fx.width / 2);
          // stop short of corners by one thickness so crossing boards never overlap
          const e0 = Ji.ends[0].kind !== 'free' ? tB : 0, e1 = Ji.ends[1].kind !== 'free' ? tB : 0;   // both faces run a→b
          ivs = ivs.map(([a, b]) => [Math.abs(a - span[0]) < 1e-6 ? a + e0 : a, Math.abs(b - span[1]) < 1e-6 ? b - e1 : b]).filter(([a, b]) => b - a > 0.05);
          for (const [a, b] of ivs) {
            const p0 = add(add(w.a, mul(f.u, a)), mul(nrm, f.h)), p1 = add(add(w.a, mul(f.u, b)), mul(nrm, f.h));
            const q0 = add(p0, mul(nrm, tB)), q1 = add(p1, mul(nrm, tB));
            bbM.quad(X(q0, 0), X(q1, 0), X(q1, hB), X(q0, hB), [nrm[0], 0, nrm[1]]);
            bbM.quad(X(p0, hB), X(p1, hB), X(q1, hB), X(q0, hB), [0, 1, 0]);
            bbM.quad(X(p0, 0), X(q0, 0), X(q0, hB), X(p0, hB), [-f.u[0], 0, -f.u[1]]);
            bbM.quad(X(p1, 0), X(q1, 0), X(q1, hB), X(p1, hB), [f.u[0], 0, f.u[1]]);
            baseboardFeet += b - a; baseboardRuns.push({ wall: w.id, side: sideName, s0: a, s1: b });
          }
        }
      });
    }
    // solids (fireplace mass, chases): prisms
    for (const sd of plan.solids || []) {
      const Hs = sd.height || plan.defaults.wallHeight, p = sd.polygon;
      wallsM.flat(p, Hs, true);
      for (let k = 0; k < p.length; k++) {
        const a = p[k], b = p[(k + 1) % p.length], ed = sub(b, a);
        let nn = [ed[1], -ed[0]]; const L = Math.hypot(nn[0], nn[1]) || 1; nn = [nn[0] / L, nn[1] / L];
        const mid = mul(add(a, b), 0.5); if (pointInPolygon(add(mid, mul(nn, 0.01)), p)) nn = mul(nn, -1);
        const room = roomAt(plan, add(mid, mul(nn, 0.3))), paint = paintFor(plan, room, nn);
        wallsM.quad(X(a, 0), X(b, 0), X(b, Hs), X(a, Hs), [nn[0], 0, nn[1]], paintRgb(plan, paint, room));
        if (room) paintArea[paint || 'unspecified'] = (paintArea[paint || 'unspecified'] || 0) + dist(a, b) * Hs;
      }
      colliders.push({ poly: p, kind: 'solid', id: sd.id });
    }
    for (const sp of openInfo) if (sp.kind === 'window' && sp.z0 <= sp.floor + PASS_SILL) {
      const w = plan.walls.find(x => x.id === sp.wall), i = plan.walls.indexOf(w);
      const piece = footprintSlab(w, J[i], footprint(w, J[i]), sp.s0, sp.s1);
      if (piece.length >= 3) colliders.push({ poly: piece, kind: 'glass', id: sp.id });
    }
    // fixtures (vanities): cabinet boxes against their wall, plus colliders
    const fixtureInfo = [];
    for (const fx of plan.fixtures || []) {
      const w = plan.walls.find(x => x.id === fx.wall), poly = fixtureFootprint(w, fx), hgt = fx.height;
      fixM.flat(poly, hgt, true);
      for (let k = 0; k < 4; k++) {
        const a = poly[k], b = poly[(k + 1) % 4], ed = sub(b, a);
        let nn = [ed[1], -ed[0]]; const L = Math.hypot(nn[0], nn[1]) || 1; nn = [nn[0] / L, nn[1] / L];
        const mid = mul(add(a, b), 0.5); if (pointInPolygon(add(mid, mul(nn, 0.01)), poly)) nn = mul(nn, -1);
        fixM.quad(X(a, 0), X(b, 0), X(b, hgt), X(a, hgt), [nn[0], 0, nn[1]]);
      }
      colliders.push({ poly, kind: 'fixture', id: fx.id });
      fixtureInfo.push({ id: fx.id, wall: fx.wall, kind: fx.kind, footprint: poly, depth: dist(poly[0], poly[3]), width: dist(poly[0], poly[1]), height: hgt });
    }
    // floors and ceilings per room
    const roomFloorArea = {}, roomCeilingArea = {};
    for (const r of plan.rooms) {
      roomFloorArea[r.id] = floorFill(r.polygon, [r.id], floorTone(r), r.floor || 0);
      roomCeilingArea[r.id] = ceilM.flat(r.polygon, (r.floor || 0) + (r.ceiling || plan.defaults.wallHeight), false);
    }
    // stairs: a solid block per step, and a guard on the open side(s)
    const stairInfo = [];
    for (const st of plan.stairs || []) {
      const steps = stairSteps(st);
      for (const sp of steps) {
        floorsM.flat(sp.poly, sp.z, true, FLOOR_TONES.stair);
        const p = sp.poly;
        for (let k = 0; k < p.length; k++) {
          const a = p[k], b = p[(k + 1) % p.length], ed = sub(b, a);
          let nn = [ed[1], -ed[0]]; const L = Math.hypot(nn[0], nn[1]) || 1; nn = [nn[0] / L, nn[1] / L];
          const mid = mul(add(a, b), 0.5); if (pointInPolygon(add(mid, mul(nn, 0.01)), p)) nn = mul(nn, -1);
          floorsM.quad(X(a, st.base), X(b, st.base), X(b, sp.z), X(a, sp.z), [nn[0], 0, nn[1]], FLOOR_TONES.stairSide);
        }
      }
      for (const side of st.rails || []) {
        const d = STAIR_DIRS[side]; if (!d) continue;
        const RT = 0.125;
        for (const sp of steps) {
          const xs = sp.poly.map(q => q[0]), ys = sp.poly.map(q => q[1]);
          const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
          const poly = d[0] > 0 ? [[x1 - RT, y0], [x1, y0], [x1, y1], [x1 - RT, y1]] : d[0] < 0 ? [[x0, y0], [x0 + RT, y0], [x0 + RT, y1], [x0, y1]]
            : d[1] > 0 ? [[x0, y1 - RT], [x1, y1 - RT], [x1, y1], [x0, y1]] : [[x0, y0], [x1, y0], [x1, y0 + RT], [x0, y0 + RT]];
          const cx = (poly[0][0] + poly[2][0]) / 2, cz = (poly[0][1] + poly[2][1]) / 2, lx = Math.abs(poly[2][0] - poly[0][0]), lz = Math.abs(poly[2][1] - poly[0][1]);
          doorsM.box(cx, sp.z + 2.85, cz, lx, 0.15, lz, 0);                             // top rail, 3' above the tread
          const p0 = d[0] ? [cx, Math.min(y0, y1) + 0.06] : [x0 + 0.06, cz];          // one post per step
          doorsM.box(d[0] ? cx : p0[0], sp.z, d[0] ? cz : p0[1], RT, 2.85, RT, 0);
          colliders.push({ poly, kind: 'rail', id: st.id });
        }
      }
      stairInfo.push({ id: st.id, steps: steps.map(sp => ({ z: sp.z, poly: sp.poly })) });
    }
    for (const c of colliders) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of c.poly) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
      c.bbox = [x0, y0, x1, y1];
    }
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const w of plan.walls) for (const p of [w.a, w.b]) { bx0 = Math.min(bx0, p[0]); by0 = Math.min(by0, p[1]); bx1 = Math.max(bx1, p[0]); by1 = Math.max(by1, p[1]); }
    const meshes = { walls: wallsM.out(), glass: glassM.out(), doors: doorsM.out(), floors: floorsM.out(), ceilings: ceilM.out(), fixtures: fixM.out(), tile: tileM.out(), baseboards: bbM.out() };
    return {
      meshes, walls: wallInfo, openings: openInfo, fixtures: fixtureInfo, stairs: stairInfo, paintArea, floorTakeoff: floorTakeoff(plan), baseboardFeet, baseboardRuns, roomFloorArea, roomCeilingArea, colliders,
      warnings: v.warnings, bounds: [bx0, by0, bx1, by1], maxHeight: Math.max(...H), minFloor: Math.min(0, ...B),
      stats: { walls: wallInfo.length, openings: openInfo.length, fixtures: fixtureInfo.length,
               triangles: Object.values(meshes).reduce((s, m) => s + m.indices.length / 3, 0) },
    };
  }

  // ---------------------------------------------------------------- collision
  /** Colliders for furniture items (rugs and very low pieces are walkable). */
  function furnitureColliders(items, heights) {
    const out = [];
    for (const it of items) {
      const h = heights ? heights(it) : 2;
      if (it.shape === 'rug' || h < 0.3) continue;
      const poly = furnitureRect(it);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of poly) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
      out.push({ poly, kind: 'furniture', id: it.id, bbox: [x0, y0, x1, y1] });
    }
    return out;
  }
  const _cp = [0, 0];
  function closestOnPoly(px, py, poly, out) {
    let best = Infinity;
    for (let i = 0, n = poly.length; i < n; i++) {
      const a = poly[i], b = poly[(i + 1) % n];
      const ex = b[0] - a[0], ey = b[1] - a[1], L2 = ex * ex + ey * ey || 1e-12;
      let t = ((px - a[0]) * ex + (py - a[1]) * ey) / L2; t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = a[0] + ex * t, qy = a[1] + ey * t, d2 = (px - qx) * (px - qx) + (py - qy) * (py - qy);
      if (d2 < best) { best = d2; out[0] = qx; out[1] = qy; }
    }
    return Math.sqrt(best);
  }
  /**
   * Move a circle (pos = [x, y], radius r) by (dx, dy), sliding along colliders.
   * Mutates pos; allocation-free so it can run every frame.
   */
  function moveCircle(pos, dx, dy, r, colliderLists) {
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (r * 0.5)));
    for (let s = 0; s < steps; s++) {
      pos[0] += dx / steps; pos[1] += dy / steps;
      for (let iter = 0; iter < 3; iter++) {
        let pushed = false;
        for (let L = 0; L < colliderLists.length; L++) {
          const list = colliderLists[L];
          for (let k = 0; k < list.length; k++) {
            const c = list[k], bb = c.bbox;
            if (pos[0] < bb[0] - r || pos[0] > bb[2] + r || pos[1] < bb[1] - r || pos[1] > bb[3] + r) continue;
            const inside = pointInPolygon(pos, c.poly);
            const d = closestOnPoly(pos[0], pos[1], c.poly, _cp);
            if (!inside && d >= r) continue;
            let nx = pos[0] - _cp[0], ny = pos[1] - _cp[1];
            const L2 = Math.hypot(nx, ny) || 1e-9; nx /= L2; ny /= L2;
            if (inside) { nx = -nx; ny = -ny; }
            const push = inside ? d + r : r - d;
            pos[0] += nx * (push + 1e-4); pos[1] += ny * (push + 1e-4); pushed = true;
          }
        }
        if (!pushed) break;
      }
    }
    return pos;
  }
  function circleHits(pos, r, colliderLists) {
    for (const list of colliderLists) for (const c of list) {
      if (pointInPolygon(pos, c.poly) || closestOnPoly(pos[0], pos[1], c.poly, _cp) < r) return c;
    }
    return null;
  }

  // ---------------------------------------------------------------- snapping
  /** Nearest wall face to a point: { wall, point, normal (pointing away from the wall), dist, angle }. */
  function nearestWallFace(plan, pt) {
    let best = null;
    for (const w of plan.walls) {
      const f = frame(w); const s = Math.max(0, Math.min(f.L, dot(sub(pt, w.a), f.u)));
      const side = Math.sign(dot(sub(pt, w.a), f.n)) || 1;
      const q = add(add(w.a, mul(f.u, s)), mul(f.n, side * f.h));
      const d = dist(q, pt);
      if (!best || d < best.dist) best = { wall: w.id, point: q, normal: mul(f.n, side), dist: d, angle: Math.atan2(f.u[1], f.u[0]) * 180 / Math.PI };
    }
    return best;
  }

  return {
    UNIT, formatFtIn, parseLength, polygonArea, pointInPolygon, polygonsOverlap, triangulate,
    frame, analyzeJoins, footprint, fixtureFootprint, wallHeights, wallBases, floorAt, stairSteps, paintFor, paintLayout, faceRuns, hexRgb, floorFor, floorTakeoff, plankUV, openingSpan, isPassable,
    validate, buildScene, furnitureRect, furnitureColliders, moveCircle, circleHits, nearestWallFace,
  };
});
