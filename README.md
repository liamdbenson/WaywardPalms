# Wayward Palms planner

A furniture planner for the main level of the house and the garage, with a 2D plan view and
a 3D walkthrough. The plan is the **adjusted measurements of Nov 30, 2026**: every field
measurement fitted into one consistent stud-to-stud plan, garage included. Open `index.html` in a browser. Nothing needs building. The 3D view loads
three.js 0.149.0 from cdnjs.cloudflare.com.

| File | What it is |
| --- | --- |
| `index.html` | The app. The 2D planner (the adjusted-measurements PDF redrawn at 1/8″ = 1′-0″, plus furniture), the 2D/3D switch, and the shared furniture state. |
| `plan-data.js` | **The plan model: the single source of truth for walls, openings, fixtures, rooms, stairs and solids.** |
| `plan-core.js` | Units, validation, wall joins, and generation of meshes and colliders. Plain JS, no three.js, so it also runs in Node. |
| `planner-3d.js` | The three.js view: overhead orbit, first-person walk, furniture editing, "Edit dimensions". Holds no house dimensions of its own. |
| `tests/verify-3d.js` | Node check: builds the scene from the data and checks wall, opening and room-area counts, the effect of measurement changes, and validation. |
| `tests/e2e.js` | Browser check with Playwright: 2D↔3D furniture sync, walking through doors, stopping at walls, climbing the garage stairs, switching views, the edit panel, no console errors. |
| `tools/` | `extract_adjusted.py` and `build_drawing_adjusted.py` build the model and the 2D drawing from the adjusted-measurements PDF. `extract_plan.py`, `fit-openings.js` and `build_drawing.py` are the older pipeline for the first two PDFs. |

## Units and coordinates

Every length in `plan-data.js` and in the furniture state is **decimal feet**
(`"units": "ft"` in the schema). The origin is the exterior NW corner of the house. +x runs
east, +y runs south (plan view, north up), and heights are measured up from the house floor
(the garage floor is below it, at −2′-3 9/16″). The
UI shows feet-inches to the nearest 1/16″ (`PlanCore.formatFtIn`). Inputs accept `5' 7 1/2"`,
`67"`, `67in` or `5.625` (`PlanCore.parseLength`). In 3D, X = east, Y = up, Z = south.

## The plan model (`plan-data.js`)

```
walls[]     { id, a:[x,y], b:[x,y], thickness, exterior, height? }   centre line, ft
openings[]  { id, wall, kind, offset, width, height, sill, style?, leaves?, hinge?, swing?, source }
fixtures[]  { id, kind:"vanity", wall, side, offset, width, depth, height, sinks, source }
rooms[]     { id, num, name, polygon:[[x,y]...], keyArea, ceiling, floor?, label:[x,y] }
stairs[]    { id, room, polygon, direction, treads:[ft], risers:[ft], landing, base, top, rails }
paints      { SW7508: { name, brand, code, hex, lrv }, ... }
floorings   { TESORO-TRUNK-NATURAL: { brand, name, sku, width, length, piecesPerBox, sqftPerBox, hex } }
finishes    { interiorWalls: paintId, rules: [{ room, wall?, paint }],
              baseboard: { height, thickness, color, exceptRooms },
              floor: { material, lengthAxis, origin, stagger, exceptRooms } }
openings[].glass   true for glass doors (drawn as a framed glass leaf)
openings[].doorRemoved  true where the owner took the door off (kind open, header kept)
solids[]    { id, polygon, height }     the fireplace mass: a full-height block
defaults    { wallHeight, eyeHeight, ... }
grade       ground level outside (ft), assumed level with the garage floor
assumptions[]  every place the extractor had to guess
```

* An **opening** belongs to one wall. `offset` is the distance from the wall's start (`a`)
  to the opening's centre. Move or resize the wall and its openings move with it.
* Openings keep the tag names from the plan: `D1`–`D29`, `WIN1`–`WIN15`, `WG1`/`WG2` (garage
  windows), `OHD1`/`OHD2` (garage doors), `OPEN1`/`OPEN3`. Where a door has fixed glass beside
  its leaves (D4, D5) the glass is a separate `D4-P1`, `D4-P2` panel.
* `kind`: `door` (`style` swing / bifold / pocket), `window` (`style: "panel"` for full-height
  fixed glass), `open` (no door; `height: null` means no header), `garage`, `passthrough`.
* `hinge` is `start`, `end` or `both`. `swing` is `left` or `right`, seen walking from `a` to `b`.
* A **fixture** (the bathroom vanities) sits against one face of a wall: `side` picks the face
  (left or right of `a`→`b`), `offset` and `width` place it along the wall like an opening,
  and `depth` runs into the room. All three vanities are **21″ deep** (owner's measurement;
  the PDF draws them about 22″). Their 34″ height is assumed. They appear in 3D, block
  walking, and are drawn in 2D from this data rather than from the PDF.
* `height` and `sill` are in feet. A wall without `height` takes the tallest ceiling of the
  rooms beside it (10′ in most rooms, 13′ in the Office, 15′ in the Foyer), and reaches down
  to the lowest floor beside it. Window heads are assumed at 8′ (8′ above the garage floor
  for the garage windows), as the plan gives window heights but not sills.

## Garage and stairs

The **garage** (room 18, 833 SF with the stairs) is 2′-3 9/16″ below the house floor
(`"floor": -2.2969`), with a 12′-4 ¼″ ceiling measured from the garage floor. Its overhead
doors (OHD1 8′-8 3/16″, OHD2 15′-9 3/16″, both 8′ high), side door D29 and windows WG1/WG2 sit
on the garage floor. The **stairs** (room 16) climb east in four risers (7 ¾″, 6 5/16″,
6 5/16″, 7 3/16″) over treads of 10 11/16″, 10 ⅝″ and 11 3/16″ to a 3′-11 ¼″ × 3′-8 ⅝″ landing
at the laundry door D23, with a rail along the open south side. In first person the walker
climbs the stairs, but cannot step up a 2′ ledge. The ground outside is assumed level with
the garage floor, so the house's exterior doors step down to it. Furniture stands on
whichever floor is under it. The water heater, air handler, dehumidifier stand and electric
panel are in the 2D drawing only.

## Paint

Every interior wall face is **Tavern Taupe** (Sherwin-Williams SW 7508). **Ripe Olive** (SW 6209)
covers every wall in the Left Hallway (room 11) and the Left Hall Bathroom (room 13), plus the
north wall of the Dining Room (room 6). Paint belongs to a wall *face*, so one wall can be
olive on the hallway side and taupe on the bedroom side. `finishes.rules` apply in order: a
rule names a room, and optionally the compass side of that room (`"wall": "north"`), and
the last matching rule wins. The 3D walls are coloured from these rules. In 2D, turn on
**Paint** to band each wall face in its colour. The 3D **Paint** panel lists each colour
with an approximate wall area (one coat, openings excluded). Screen colours use the published
hex values and are approximate. Ceilings, trim, doors and the exterior are not specified.

## Floor tile

Every room except the Stairs and Garage gets **Tesoro Trunk Natural** (SKU PRSTRNKNAT948), a
9″ × 48″ wood-look porcelain plank, with the long edges running **north–south**.
`finishes.floor` holds the material, `lengthAxis`, the layout `origin` (the NW exterior
corner, assumed) and the course offset (`stagger`, ⅓ of a plank, assumed). The 3D floors
draw the planks from those values. In 2D, turn on **Floor tile** to see the layout. The 3D
**Finishes** panel gives the area (stud to stud, so slightly generous) and a plank and box
count with 10% waste. The plank colour is a stand-in.

## Baseboards, glass doors and removed doors

**Baseboards** are 6″ white, on every wall face in the finished rooms (Stairs and Garage
left out, as with the tile). They stop at any opening that reaches the floor and behind the
vanities, and continue under windows. The ½″ thickness is assumed. The Finishes panel gives
the run in linear feet. **Glass doors** are marked `"glass": true` on the opening:
D18 (Back Left Bedroom ↔ Closet 1, room 2), D7 (Left Hallway ↔ Kitchen), and D21 (Back
Left Bedroom Bath ↔ outside). They are drawn as a narrow frame around a glass pane. Tick
**Glass door** in Edit dimensions to change one.

**Closet 3 (room 24) and Closet 2 (room 25) have no doors.** Their doorways, D13 and D15,
are `open` openings with the header kept at the measured door height and `"doorRemoved": true`.
The drawing tools leave the door leaf and swing arc out of the 2D drawing at any opening
marked that way.

## Changing a measurement

Pick whichever suits the change:

1. **In the app:** 3D walkthrough → **Edit dimensions**. Pick a wall from the list or click it
   in the view, type new values, then **Apply and rebuild**. Edits are validated first. A
   plan with errors is not applied, and the last good model stays on screen. Edits are kept
   in this browser and marked **Plan edited**. Use **Copy plan JSON** and paste it over the
   `PLAN` object in `plan-data.js` to make them permanent. **Revert** goes back to the file.
2. **In the file:** edit `plan-data.js`, then run `node tests/verify-3d.js`. The 3D view
   rebuilds from the file every time the page loads.

What validation catches: zero-length walls, bad thickness or height, openings that run past
their wall's clear length (for example after a wall is shortened), overlapping openings on
one wall, crossing walls, vanities with a bad size or running past their wall (or standing
in front of an opening), room polygons that are too small, and room areas far from the
measured key. For furniture it flags pieces outside the house footprint and pieces that
overlap a wall. Furniture that overlaps a wall is also tinted red in 3D.

The 2D drawing is the adjusted-measurements PDF itself, so it does not move when you edit the model.
The exception is the bathroom vanities, which are drawn from the data and follow edits. Turn
on **Wall model** in the 2D toolbar to outline the walls and openings the 3D view is built
from. It switches on automatically once the plan is edited.

## 3D controls

* **Overhead:** drag to orbit; right-drag or Shift-drag to pan; scroll or pinch to zoom;
  **Top-down** looks straight down with north up. **Ceiling** shows or hides the ceilings,
  and **Walls** chooses full height, faded, or cut away at 4′. Drag furniture to move it,
  **R** rotates it, Delete removes it. **Snap to walls** makes a dropped piece face the
  room, flush against the nearest wall. Double-click the floor to place the walker.
* **First person:** W A S D or the arrow keys to walk, Shift to run, mouse to look (click to
  capture the pointer, Esc to release). On touch screens, use the pad to move and drag to
  look. You can walk through door openings, but not through walls, glass or furniture
  (rugs excepted). The eye height defaults to 5′-7″ and can be changed in the toolbar.
* **V** (or the camera button) switches views. Overhead centres on the walker, and first
  person starts where the walker stands.

## Tests

```
node tests/verify-3d.js          # data → 3D checks (no browser needed)
node tests/e2e.js [shots-dir]    # browser checks; needs Playwright + Chromium and access to cdnjs
```

## Regenerating from the PDFs

Re-running the extractor overwrites hand edits to `plan-data.js`. Requires poppler
(`pdftocairo`), `pdfplumber` and `shapely`.

```
python3 tools/extract_adjusted.py ADJUSTED.pdf > plan-data.js
python3 tools/build_drawing_adjusted.py ADJUSTED.pdf index.html
node tests/verify-3d.js
```

`ADJUSTED.pdf` is "Wayward Palms — Main Level, Stud to Stud: Adjusted measurements, Nov 30,
2026" (5/16″ = 1′-0″ on a 24″ × 36″ sheet). It supplies everything: the stud walls, the opening
tags (rough width × height), door swings, room badges with key areas and ceilings, the stairs
and the garage floor level. The extractor matches each tag to the gap in its wall, reads hinge
and swing from the drawn arcs, and adds what the sheet does not show: the vanities (placed as
on the earlier plan), glass doors, removed closet doors, paint, tile and baseboards. Every guess
it makes is listed in `assumptions`. The drawing tool rescales the sheet to the planner's
1/8″ = 1′-0″, drops text and badges, and builds the floor from the room outlines.

The earlier pipeline (`extract_plan.py FINAL.pdf MEASURED.pdf`, `fit-openings.js`,
`build_drawing.py FINAL.pdf`) read the "Final … Stud to Stud Without Drywall (Clean)" layout
and the first measured layout. It is kept for reference.
