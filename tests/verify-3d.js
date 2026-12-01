#!/usr/bin/env node
/* Verification for the 3D walkthrough's data pipeline. Run: node tests/verify-3d.js
 *
 * 1. Loads plan-data.js and builds the 3D scene with plan-core.js (the same code the browser runs).
 * 2. Asserts wall count, opening count and per-room floor areas match the 2D data.
 * 3. Changes dimensions (moves a wall end, thickens a wall, widens an opening) and checks the
 *    rebuild reflects them and openings stay attached to their wall.
 * 4. Checks that validation rejects zero-length walls, openings past their wall, overlapping
 *    openings, and flags furniture outside the footprint.
 * 5. Checks first-person collision: blocked by a solid wall, free through a door opening.
 */
const assert = require('assert');
const path = require('path');
const Core = require(path.join(__dirname, '..', 'plan-core.js'));
const PLAN = require(path.join(__dirname, '..', 'plan-data.js'));
const clone = o => JSON.parse(JSON.stringify(o));
let passed = 0;
const test = (name, fn) => { try { fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);
const len = w => Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);

console.log('plan-data.js: %d walls, %d openings, %d fixtures, %d rooms, units=%s', PLAN.walls.length, PLAN.openings.length, (PLAN.fixtures || []).length, PLAN.rooms.length, PLAN.units);

test('schema states its unit and every number is finite', () => {
  assert.strictEqual(PLAN.units, 'ft');
  for (const w of PLAN.walls) for (const v of [...w.a, ...w.b, w.thickness]) assert.ok(Number.isFinite(v), w.id);
  for (const o of PLAN.openings) for (const v of [o.offset, o.width]) assert.ok(Number.isFinite(v), o.id);
});

test('plan validates with no errors', () => {
  const v = Core.validate(PLAN);
  assert.deepStrictEqual(v.errors, []);
});

const S = Core.buildScene(PLAN);
test('3D wall count matches the 2D data', () => assert.strictEqual(S.stats.walls, PLAN.walls.length));
test('3D opening count matches the 2D data, by id and kind', () => {
  assert.strictEqual(S.stats.openings, PLAN.openings.length);
  const ids = new Set(S.openings.map(o => o.id));
  for (const o of PLAN.openings) assert.ok(ids.has(o.id), `missing ${o.id}`);
  const kinds = k => PLAN.openings.filter(o => o.kind === k).length;
  for (const k of ['door', 'window', 'open', 'garage', 'passthrough']) assert.strictEqual(S.openings.filter(o => o.kind === k).length, kinds(k), k);
});
test('every room floor in 3D has the room polygon area', () => {
  for (const r of PLAN.rooms) near(S.roomFloorArea[r.id], Math.abs(Core.polygonArea(r.polygon)), 1e-6, r.name);
});
test('room areas agree with the measured room key (within 6% or 2 SF, approximate rooms 12%)', () => {
  const approx = new Set(['Kitchen', 'Foyer', 'Living Room', 'Master Bedroom']);
  for (const r of PLAN.rooms) {
    if (!r.keyArea) continue;
    const a = Math.abs(Core.polygonArea(r.polygon)), tol = Math.max(2, (approx.has(r.name) ? 0.12 : 0.06) * r.keyArea);
    near(a, r.keyArea, tol, r.name);
  }
});
test('every opening is cut through its wall: jambs at offset ± width/2, with header/sill where set', () => {
  for (const o of PLAN.openings) {
    const w = PLAN.walls.find(x => x.id === o.wall), f = Core.frame(w), so = S.openings.find(x => x.id === o.id);
    near(so.s1 - so.s0, o.width, 1e-9, o.id + ' width');
    near(so.center[0], w.a[0] + f.u[0] * o.offset, 1e-9, o.id + ' x'); near(so.center[1], w.a[1] + f.u[1] * o.offset, 1e-9, o.id + ' y');
    near(so.z0, o.sill || 0, 1e-9, o.id + ' sill');
  }
});
test('static geometry is merged into a handful of meshes', () => {
  assert.strictEqual(Object.keys(S.meshes).length, 8);
  for (const [k, m] of Object.entries(S.meshes)) {
    assert.strictEqual(m.positions.length, m.normals.length, k);
    for (const i of m.indices) assert.ok(i < m.positions.length / 3, k + ' index in range');
  }
});
test('walls have no exactly coincident top faces (no z-fighting at joints)', () => {
  // tops of neighbouring walls must not overlap: compare footprint areas with their union proxy
  const H = Core.wallHeights(PLAN);
  let sum = 0; for (const w of S.walls) sum += Math.abs(Core.polygonArea(w.footprint));
  // a joint double-counts if two footprints overlap; sample overlap pairwise
  let overlaps = 0;
  for (let i = 0; i < S.walls.length; i++) for (let j = i + 1; j < S.walls.length; j++) {
    const A = S.walls[i].footprint, B = S.walls[j].footprint;
    if (Math.abs(H[i] - H[j]) > 1e-6) continue;
    const c = A.reduce((s, p) => [s[0] + p[0] / A.length, s[1] + p[1] / A.length], [0, 0]);
    if (Core.pointInPolygon(c, B)) overlaps++;
  }
  assert.strictEqual(overlaps, 0);
});

test('every bathroom vanity is built 21" deep, backed onto its wall face', () => {
  assert.strictEqual(S.stats.fixtures, (PLAN.fixtures || []).length);
  assert.ok(PLAN.fixtures.length >= 3, 'three bathroom vanities');
  for (const fx of PLAN.fixtures) {
    assert.strictEqual(fx.kind, 'vanity');
    near(fx.depth * 12, 21, 1e-9, fx.id + ' data depth');
    const b = S.fixtures.find(x => x.id === fx.id), w = PLAN.walls.find(x => x.id === fx.wall), f = Core.frame(w);
    near(b.depth * 12, 21, 1e-6, fx.id + ' 3D depth'); near(b.width, fx.width, 1e-6, fx.id + ' width');
    for (const q of b.footprint.slice(0, 2)) near(Math.abs((q[0] - w.a[0]) * f.n[0] + (q[1] - w.a[1]) * f.n[1]), f.h, 1e-9, fx.id + ' back on wall face');
    assert.ok(S.colliders.some(c => c.kind === 'fixture' && c.id === fx.id), fx.id + ' blocks walking');
  }
});

test('paint: Tavern Taupe everywhere, Ripe Olive in rooms 11 and 13 and on the Dining Room north wall', () => {
  assert.strictEqual(PLAN.paints.SW7508.name, 'Tavern Taupe'); assert.strictEqual(PLAN.paints.SW6209.name, 'Ripe Olive');
  const L = Core.paintLayout(PLAN).filter(r => r.room);
  const room = id => PLAN.rooms.find(r => r.id === id);
  for (const r of L) {
    const name = room(r.room).name;
    const olive = name === 'Left Hallway' || name === 'Left Hall Bathroom' || (name === 'Dining Room' && r.normal[1] > 0.7);
    assert.strictEqual(r.paint, olive ? 'SW6209' : 'SW7508', `${r.wall} ${r.side} face in ${name}`);
  }
  // the Dining Room's north wall really is olive, and its other walls are taupe
  const din = L.filter(r => room(r.room).name === 'Dining Room');
  assert.ok(din.some(r => r.paint === 'SW6209') && din.some(r => r.paint === 'SW7508'));
  // a wall shared by two rooms can carry two colours: olive on the hallway side only
  const shared = L.find(r => r.paint === 'SW6209' && room(r.room).name === 'Left Hallway' && L.some(o => o.wall === r.wall && o.side !== r.side && o.paint === 'SW7508'));
  assert.ok(shared, 'a hallway wall is olive on one face and taupe on the other');
  assert.ok(S.paintArea.SW6209 > 100 && S.paintArea.SW7508 > S.paintArea.SW6209);
});
test('paint colours reach the 3D wall mesh', () => {
  const col = S.meshes.walls.colors; assert.ok(col && col.length === S.meshes.walls.positions.length);
  const hex = h => Core.hexRgb(h).map(v => +v.toFixed(4)), seen = new Set();
  for (let i = 0; i < col.length; i += 3) seen.add([col[i], col[i + 1], col[i + 2]].map(v => +v.toFixed(4)).join());
  assert.ok(seen.has(hex(PLAN.paints.SW7508.hex).join()) && seen.has(hex(PLAN.paints.SW6209.hex).join()));
});
test('floor tile: Tesoro Trunk Natural 9" x 48", long edges north-south, in every room but stairs and garage', () => {
  const fl = PLAN.finishes.floor, m = PLAN.floorings[fl.material];
  assert.strictEqual(m.brand + ' ' + m.name, 'Tesoro Trunk Natural');
  near(m.width * 12, 9, 1e-9, 'plank width'); near(m.length * 12, 48, 1e-9, 'plank length');
  assert.strictEqual(fl.lengthAxis, 'north-south');
  const names = PLAN.rooms.filter(r => !Core.floorFor(PLAN, r.id)).map(r => r.name).sort();
  assert.deepStrictEqual(names, ['Garage', 'Stairs']);
  // plank UVs: one v unit = 48" going south, one u unit = 9" going east
  const uv = Core.plankUV(PLAN); const a = uv([10, 10]), b = uv([10.75, 14]);
  near(b[0] - a[0], 1, 1e-9, 'one plank across'); near(b[1] - a[1], 1, 1e-9, 'one plank along');
  const t = S.floorTakeoff, tiledArea = PLAN.rooms.filter(r => Core.floorFor(PLAN, r.id)).reduce((s, r) => s + Math.abs(Core.polygonArea(r.polygon)), 0);
  near(t.area, tiledArea, 1e-6, 'takeoff area'); assert.strictEqual(t.boxes, Math.ceil(t.area * 1.1 / m.sqftPerBox));
  assert.ok(S.meshes.tile.uvs.length / 2 === S.meshes.tile.positions.length / 3, 'every tiled vertex has a UV');
});
test('glass doors: room 2, room 11 to 12, and room 3 to outside', () => {
  const room = q => { const r = PLAN.rooms.find(r => Core.pointInPolygon(q, r.polygon)); return r ? r.num : 'out'; };
  const sides = o => { const w = PLAN.walls.find(x => x.id === o.wall), f = Core.frame(w), c = [w.a[0] + f.u[0] * o.offset, w.a[1] + f.u[1] * o.offset], k = f.h + 0.6;
    return [room([c[0] + f.n[0] * k, c[1] + f.n[1] * k]), room([c[0] - f.n[0] * k, c[1] - f.n[1] * k])].sort().join('-'); };
  const glass = PLAN.openings.filter(o => o.glass).map(sides).sort();
  assert.deepStrictEqual(glass, ['1-2', '11-12', '3-out'].sort());
  assert.ok(S.meshes.glass.indices.length > 0);
});
test('closets 24 and 25 have no doors: open, with the header kept', () => {
  const room = q => { const r = PLAN.rooms.find(r => Core.pointInPolygon(q, r.polygon)); return r ? r.num : 'out'; };
  const touches = (o, n) => { const w = PLAN.walls.find(x => x.id === o.wall), f = Core.frame(w), c = [w.a[0] + f.u[0] * o.offset, w.a[1] + f.u[1] * o.offset], k = f.h + 0.6;
    return [room([c[0] + f.n[0] * k, c[1] + f.n[1] * k]), room([c[0] - f.n[0] * k, c[1] - f.n[1] * k])].includes(n); };
  for (const n of [24, 25]) {
    const ops = PLAN.openings.filter(o => touches(o, n) && o.sill === 0);
    assert.strictEqual(ops.length, 1, `closet ${n} has one doorway`);
    const o = ops[0];
    assert.strictEqual(o.kind, 'open'); assert.strictEqual(o.doorRemoved, true);
    assert.ok(o.height > 6 && o.height < 7, 'header kept at door height');
    assert.ok(!o.swing && !o.hinge && !o.style);
    const b = S.openings.find(x => x.id === o.id); assert.ok(b && b.passable, `${o.id} walkable`);
  }
});
test('Nov 30 adjusted plan: every tagged opening is modelled at its measured width', () => {
  const tags = ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9', 'D10', 'D11', 'D12', 'D13', 'D14', 'D15', 'D16', 'D17', 'D18', 'D19',
    'D20', 'D21', 'D22', 'D23', 'D24', 'D25', 'D26', 'D27', 'D28', 'D29', 'WIN1', 'WIN5', 'WIN6', 'WIN7', 'WIN8', 'WIN9', 'WIN10',
    'WIN11', 'WIN12', 'WIN13', 'WIN14', 'WIN15', 'WG1', 'WG2', 'OHD1', 'OHD2', 'OPEN1', 'OPEN3'];
  for (const t of tags) {
    const parts = PLAN.openings.filter(o => o.id === t || o.id.startsWith(t + '-P'));
    assert.ok(parts.length, `opening ${t} is in the model`);
    const m = parts[0].source.match(/tag "\S+\s+(\d+)'-(\d+)(?:\s+(\d+)\/(\d+))?"/);
    const tagW = (+m[1] * 12 + +m[2] + (m[3] ? m[3] / m[4] : 0)) / 12, w = parts.reduce((t, o) => t + o.width, 0);
    near(w, tagW, t === 'OPEN3' ? 0.12 : 0.02, t + ' width (door plus any side panels)');
  }
  near(PLAN.openings.find(o => o.id === 'OHD2').width * 12, 15 * 12 + 9 + 3 / 16, 0.1, 'OHD2');
});
test('garage: 2\'-3 9/16" below the house floor, 12\'-4 1/4" ceiling, 833 SF including the stairs', () => {
  const g = PLAN.rooms.find(r => r.name === 'Garage'), st = PLAN.rooms.find(r => r.name === 'Stairs');
  near(g.floor * 12, -(27 + 9 / 16), 1e-3, 'garage floor'); near(g.ceiling * 12, 12 * 12 + 4.25, 1e-3, 'garage ceiling');
  near(Math.abs(Core.polygonArea(g.polygon)) + Math.abs(Core.polygonArea(st.polygon)), 833, 3, 'garage area');
  near(Core.floorAt(PLAN, [10, 65]), g.floor, 1e-9, 'floorAt in the garage');
  near(Core.floorAt(PLAN, [30, 30]), 0, 1e-9, 'floorAt in the kitchen');
});
test('garage doors, windows and side door sit on the garage floor; walls round the garage reach down to it', () => {
  const g = PLAN.rooms.find(r => r.name === 'Garage');
  for (const id of ['OHD1', 'OHD2', 'D29']) near(PLAN.openings.find(o => o.id === id).sill, g.floor, 1e-9, id + ' sill');
  for (const id of ['WG1', 'WG2']) { const o = PLAN.openings.find(x => x.id === id); near(o.sill + o.height, g.floor + 8, 1e-3, id + ' head 8\' above the garage floor'); }
  for (const id of ['OHD1', 'OHD2', 'D29', 'D23']) assert.ok(S.openings.find(o => o.id === id).passable, id + ' walkable');
  const B = Core.wallBases(PLAN), wOHD = PLAN.walls.findIndex(w => w.id === PLAN.openings.find(o => o.id === 'OHD1').wall);
  near(B[wOHD], g.floor, 1e-9, 'garage wall bottom');
  assert.strictEqual(Core.validate(PLAN).errors.length, 0);
});
test('stairs: four risers climb from the garage floor to the landing at the laundry door', () => {
  const st = PLAN.stairs[0], steps = Core.stairSteps(st);
  near(st.risers.reduce((t, v) => t + v, 0) * 12, 27 + 9 / 16, 0.02, 'total rise');
  assert.strictEqual(st.risers.length, 4); assert.strictEqual(steps.length, 4);
  for (let k = 1; k < steps.length; k++) assert.ok(steps[k].z > steps[k - 1].z, 'each step higher');
  near(steps[3].z, 0, 1e-9, 'landing at house level');
  const land = steps[3].poly, c = [(land[0][0] + land[2][0]) / 2, (land[0][1] + land[2][1]) / 2];
  near(Core.floorAt(PLAN, c), 0, 1e-9, 'floorAt on the landing');
  const d23 = S.openings.find(o => o.id === 'D23');
  assert.ok(Math.abs(d23.center[0] - Math.max(land[0][0], land[2][0])) < 0.3, 'landing meets the laundry door');
  assert.ok(S.colliders.some(c => c.kind === 'rail'), 'a rail along the open side');
});
test('6" white baseboards: in finished rooms, not across doorways or behind vanities', () => {
  const bb = PLAN.finishes.baseboard;
  near(bb.height * 12, 6, 1e-9, 'height'); assert.strictEqual(bb.color.toUpperCase(), '#FFFFFF');
  assert.ok(S.baseboardFeet > 300, 'linear feet');
  const pos = S.meshes.baseboards.positions;
  let maxY = 0; for (let i = 1; i < pos.length; i += 3) maxY = Math.max(maxY, pos[i]);
  near(maxY, 0.5, 1e-6, 'top of baseboard');
  // no baseboard run along a wall crosses a walk-through opening or sits behind a vanity
  for (const o of PLAN.openings.filter(o => (o.sill || 0) < bb.height)) for (const r of S.baseboardRuns.filter(r => r.wall === o.wall))
    assert.ok(Math.min(r.s1, o.offset + o.width / 2) - Math.max(r.s0, o.offset - o.width / 2) <= 1e-6, `baseboard across ${o.id}`);
  for (const fx of PLAN.fixtures) for (const r of S.baseboardRuns.filter(r => r.wall === fx.wall && r.side === fx.side))
    assert.ok(Math.min(r.s1, fx.offset + fx.width / 2) - Math.max(r.s0, fx.offset - fx.width / 2) <= 1e-6, `baseboard behind ${fx.id}`);
  // and it does run under windows whose sill is above it
  const win = PLAN.openings.find(o => o.kind === 'window' && o.sill > 1);
  assert.ok(S.baseboardRuns.some(r => r.wall === win.wall && r.s0 < win.offset && r.s1 > win.offset), 'continues under ' + win.id);
  // none in the garage
  const g = PLAN.rooms.find(r => r.name === 'Garage');
  for (let i = 0; i < pos.length; i += 3) assert.ok(!Core.pointInPolygon([pos[i], pos[i + 2]], g.polygon) || false, 'baseboard in garage');
});
test('rejects a paint rule that names an unknown paint or room', () => {
  const p = clone(PLAN); p.finishes.rules.push({ room: 'R99', paint: 'SW0000' });
  const e = Core.validate(p).errors; assert.ok(e.some(x => /SW0000/.test(x)) && e.some(x => /R99/.test(x)));
});

// ---- measurement changes ---------------------------------------------------------------
test('a vanity moves with its wall and follows a depth change', () => {
  const p = clone(PLAN); const fx = p.fixtures[0], w = p.walls.find(x => x.id === fx.wall), f = Core.frame(w);
  const before = S.fixtures.find(x => x.id === fx.id).footprint[0];
  w.a = [w.a[0] + f.n[0] * 0.25, w.a[1] + f.n[1] * 0.25]; w.b = [w.b[0] + f.n[0] * 0.25, w.b[1] + f.n[1] * 0.25];
  fx.depth = 22 / 12;
  const S2 = Core.buildScene(p), b = S2.fixtures.find(x => x.id === fx.id);
  near(b.footprint[0][0] - before[0], f.n[0] * 0.25, 1e-9, 'moved x'); near(b.footprint[0][1] - before[1], f.n[1] * 0.25, 1e-9, 'moved y');
  near(b.depth * 12, 22, 1e-6, 'new depth');
});
test('moving a wall end re-positions its openings (attached by offset) and rebuilds', () => {
  const p = clone(PLAN);
  const o = p.openings.find(x => x.kind === 'door');
  const w = p.walls.find(x => x.id === o.wall);
  const before = S.openings.find(x => x.id === o.id).center;
  // translate the whole wall 6" along its normal (a typical "wall was measured wrong" fix)
  const f = Core.frame(w); const dx = f.n[0] * 0.5, dy = f.n[1] * 0.5;
  w.a = [w.a[0] + dx, w.a[1] + dy]; w.b = [w.b[0] + dx, w.b[1] + dy];
  const S2 = Core.buildScene(p);
  const after = S2.openings.find(x => x.id === o.id).center;
  near(after[0] - before[0], dx, 1e-9, 'opening moved with wall x'); near(after[1] - before[1], dy, 1e-9, 'opening moved with wall y');
  assert.strictEqual(S2.stats.openings, PLAN.openings.length);
});
test('lengthening a wall keeps opening offsets from its start', () => {
  const p = clone(PLAN);
  const w = p.walls.find(x => p.openings.some(o => o.wall === x.id) && Core.analyzeJoins(p.walls)[p.walls.indexOf(x)].ends[1].kind === 'free')
         || p.walls.find(x => p.openings.some(o => o.wall === x.id));
  const f = Core.frame(w); w.b = [w.b[0] + f.u[0] * 1.5, w.b[1] + f.u[1] * 1.5];
  const S2 = Core.buildScene(p);
  near(S2.walls.find(x => x.id === w.id).length, len(w), 1e-9, 'new length');
  for (const o of p.openings.filter(o => o.wall === w.id)) {
    const c = S2.openings.find(x => x.id === o.id).center;
    near(c[0], w.a[0] + f.u[0] * o.offset, 1e-9, o.id);
  }
});
test('thickness, height, door width and sill changes show up after rebuild', () => {
  const p = clone(PLAN);
  const win = p.openings.find(x => x.kind === 'window' && x.sill > 0);
  const w = p.walls.find(x => x.id === win.wall);
  w.thickness = 0.5; w.height = 11; win.sill = win.sill + 0.25; win.width = win.width - 0.2;
  const S2 = Core.buildScene(p);
  const wi = S2.walls.find(x => x.id === w.id);
  assert.strictEqual(wi.height, 11);
  const so = S2.openings.find(x => x.id === win.id);
  near(so.z0, win.sill, 1e-9, 'sill'); near(so.s1 - so.s0, win.width, 1e-9, 'width');
  // footprint width across the wall equals the new thickness at mid-length
  const fp = wi.footprint, f = Core.frame(w);
  const proj = fp.map(q => (q[0] - w.a[0]) * f.n[0] + (q[1] - w.a[1]) * f.n[1]);
  near(Math.max(...proj) - Math.min(...proj), 0.5, 1e-6, 'thickness');
  assert.notStrictEqual(S2.meshes.walls.positions.length, 0);
});
test('room dimension change changes the 3D floor area', () => {
  const p = clone(PLAN); const r = p.rooms.find(x => x.name === 'Office');
  const a0 = Math.abs(Core.polygonArea(r.polygon));
  r.polygon = r.polygon.map(q => [q[0], q[1] * 1.0]); r.polygon[0] = [r.polygon[0][0] - 0.5, r.polygon[0][1]];
  const S2 = Core.buildScene(p);
  near(S2.roomFloorArea[r.id], Math.abs(Core.polygonArea(r.polygon)), 1e-6, 'floor follows polygon');
  assert.ok(Math.abs(S2.roomFloorArea[r.id] - a0) > 1e-3);
});

// ---- validation ------------------------------------------------------------------------
test('rejects a zero-length wall', () => {
  const p = clone(PLAN); p.walls[0].b = p.walls[0].a.slice();
  assert.ok(Core.validate(p).errors.some(e => /zero length/.test(e)));
  assert.throws(() => Core.buildScene(p));
});
test('rejects an opening wider than its wall', () => {
  const p = clone(PLAN); const o = p.openings[0]; o.width = 60;
  assert.ok(Core.validate(p).errors.some(e => e.includes(o.id) && /runs past/.test(e)));
});
test('rejects an opening left behind when its wall is shortened', () => {
  const p = clone(PLAN); const o = p.openings.find(x => x.offset > 3); const w = p.walls.find(x => x.id === o.wall);
  const f = Core.frame(w); const keep = o.offset - o.width; w.b = [w.a[0] + f.u[0] * keep, w.a[1] + f.u[1] * keep];
  assert.ok(Core.validate(p).errors.some(e => e.includes(o.id)));
});
test('rejects a vanity with no depth or wider than its wall', () => {
  const p = clone(PLAN); p.fixtures[0].depth = 0;
  assert.ok(Core.validate(p).errors.some(e => e.includes(p.fixtures[0].id) && /depth/.test(e)));
  const q = clone(PLAN); q.fixtures[0].width = 80;
  assert.ok(Core.validate(q).errors.some(e => e.includes(q.fixtures[0].id) && /runs past/.test(e)));
});
test('rejects overlapping openings', () => {
  const p = clone(PLAN);
  const wid = Object.entries(p.openings.reduce((m, o) => (m[o.wall] = (m[o.wall] || 0) + 1, m), {})).find(([, n]) => n >= 2)[0];
  const [a, b] = p.openings.filter(o => o.wall === wid).sort((x, y) => x.offset - y.offset);
  b.offset = a.offset + a.width / 4;
  assert.ok(Core.validate(p).errors.some(e => /overlap/.test(e)));
});
test('warns about furniture outside the footprint and overlapping walls', () => {
  const v = Core.validate(PLAN, [
    { id: 'x', name: 'Lost sofa', shape: 'sofa', x: -20, y: -20, w: 7, d: 3, rot: 0 },
    { id: 'y', name: 'Wall desk', shape: 'desk', x: PLAN.walls[0].a[0] + 3, y: PLAN.walls[0].a[1], w: 4, d: 2, rot: 0 },
  ]);
  assert.ok(v.warnings.some(w => /Lost sofa is outside/.test(w)));
  assert.ok(v.warnings.some(w => /Wall desk/.test(w)));
});

// ---- first-person collision ------------------------------------------------------------
test('walker cannot pass through a solid wall but can walk through a doorway', () => {
  const door = S.openings.find(o => o.kind === 'door' && o.passable && (o.s1 - o.s0) > 2.4);
  const w = PLAN.walls.find(x => x.id === door.wall), f = Core.frame(w);
  const lists = [S.colliders];
  // through the door: start 2 ft on one side of the centre, walk 4 ft across
  const pos = [door.center[0] + f.n[0] * 2, door.center[1] + f.n[1] * 2];
  Core.moveCircle(pos, -f.n[0] * 4, -f.n[1] * 4, 0.75, lists);
  near((pos[0] - door.center[0]) * f.n[0] + (pos[1] - door.center[1]) * f.n[1], -2, 0.05, 'crossed the doorway');
  // into solid wall: pick a wall stretch with no opening
  const solid = S.walls.find(x => !PLAN.openings.some(o => o.wall === x.id) && x.length > 6);
  const ws = PLAN.walls.find(x => x.id === solid.id), g = Core.frame(ws);
  const mid = [ws.a[0] + g.u[0] * g.L / 2, ws.a[1] + g.u[1] * g.L / 2];
  const p2 = [mid[0] + g.n[0] * 2, mid[1] + g.n[1] * 2];
  Core.moveCircle(p2, -g.n[0] * 4, -g.n[1] * 4, 0.75, lists);
  const side = (p2[0] - mid[0]) * g.n[0] + (p2[1] - mid[1]) * g.n[1];
  assert.ok(side >= g.h + 0.75 - 0.02, `stopped in front of ${solid.id} (side=${side.toFixed(3)})`);
});

console.log(`\n${passed} checks passed${process.exitCode ? ', some FAILED' : ''}. Scene: ${S.stats.walls} walls, ${S.stats.openings} openings, ${S.stats.triangles} triangles, ${S.stats.fixtures} vanities, ${Object.keys(S.meshes).length} static meshes.`);
