# LemanLive Vehicles (shapes, 3D models, detail panel, follow) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Any vehicle on the live map can be clicked or tapped at any zoom to open a detail panel; vehicles are dots below zoom 12, oriented shapes with the line number from 12 to 14, and lit low-poly 3D trains, trams, buses and boats from 14, with a follow mode and a URL that reopens the scene.

**Architecture:** `Live` keeps computing one model distance per trip per frame and now also a *drawn distance* (the train's midpoint, clamped so no car leaves the path) shared by every zoom level, so switching levels never moves a vehicle. Small pure modules turn that distance into poses (path geometry, car chain, pick choice, sun, zoom level, URL hash, panel text); a thin `Vehicles` renderer writes the poses into reused typed arrays and hands them to deck.gl as binary attributes. Meshes are built in code and drawn with `SimpleMeshLayer`.

**Tech Stack:** pnpm, Vite 8, TypeScript ^5, Svelte 5 runes, MapLibre GL 6.20.0, deck.gl 9.4.2 via `MapboxOverlay` (`@deck.gl/core`, `@deck.gl/layers`, `@deck.gl/mapbox`, plus new `@deck.gl/mesh-layers@9.4.2`), Vitest, Playwright. Server: Go, Huma (no server change in this plan, see Verified facts).

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md` (sections Anti-goals, Frontend → Vehicles, Interaction, Look/lighting, Testing). Build-order step 5, without satellite, basemap, hill shading, buildings (later plans). Previous plan: `docs/superpowers/plans/2026-12-02-lemanlive-core.md`.

## Global Constraints

- pnpm, Vite, TypeScript ^5, Svelte 5 runes (`$state`, `$derived`, `$effect`), MapLibre GL, deck.gl through the existing `MapboxOverlay` (`interleaved: false`). Only new dependency: `@deck.gl/mesh-layers` pinned to the installed deck.gl version `9.4.2`. No sun-position library, no model or texture files.
- Anti-goals, verbatim from the spec: "Vehicles that jump, jitter or drive through fields when a better path exists." "A map that stutters with a whole country in view." "Presenting interpolated positions as GPS truth: the UI says "estimated position" wherever a position is described."
- Zoom ladder (constants in `web/src/lib/zoom.ts`): `SHAPES_ZOOM = 12`, `MODELS_ZOOM = 14`, hysteresis `ZOOM_HYSTERESIS = 0.15`.
- One clock, one delay blend (`BLEND_MS = 4000` in `live.ts`), one fade (`SILENCE_MS`, `FADE_MS`) for every level; every level draws from `Vehicle.drawDist`.
- Performance budget: 60 fps on a laptop GPU with 300 vehicles drawn as 3D models in view; in Playwright's software WebGL the fixture scene at zoom 15 stays ≥ 20 fps (dots today: 587 at 42 fps). Per frame: no new arrays or objects per vehicle; attribute buffers are `Float32Array`/`Uint8Array` grown by doubling and reused; layers are re-created with the same ids and `updateTriggers`, never fresh `data` object arrays.
- Accessibility: panel reachable by keyboard, focus moves to the panel heading on open and back to the map container on close, Escape closes it; `prefers-reduced-motion: reduce` disables the follow ease (camera jumps) and the existing 1 Hz redraw rule stays.
- UI tone (from `.superpowers/sdd/2026-12-02-lemanlive-core/ui-audit.md`): utilitarian Swiss signage, Archivo Variable, OKLCH tokens from `web/src/app.css` only, `--radius: 0`, 1 px rules, flat non-modal drawer like the StatusLine sheet. No pills, no status dots, no glow on chrome, no badges.
- Wording: any described position says "estimated position". Never "GPS" or "live position".
- Pure geometry (path pose, car chain, pick choice, sun, zoom level, hash) lives in small pure modules with Vitest tests on exact numbers; Svelte and deck.gl code stays thin.
- Do not touch `internal/timetable`, `internal/index`, `cmd/railgraph` (a parallel plan replaces path geometry with the same wire format: encoded polyline + per-stop distance). Paths may be dense and curved.
- Each task ends with a commit on branch `core`.

## Verified facts (checked 2026-12-02)

- Installed: `@deck.gl/core|layers|mapbox` 9.4.2, `maplibre-gl` 6.20.0, `@luma.gl/engine` 9.4.2 (transitive). `@deck.gl/mesh-layers` is **not** installed. `@deck.gl/core` exports `LightingEffect`, `AmbientLight`, `DirectionalLight`, `PointLight`, `_SunLight`.
- `TripDTO` (`internal/api/types.go`) already carries `id, line, category, mode, color, operator, headsign, path, t0, stops, delays, cancelled`; `category` is GTFS `route_desc` (`S`, `IC`, `IR`, `RE`, `R`, `T`, `B`…).
- `GET /api/trips/{id}` returns `TripDetail` = `TripDTO` + `stopList: StopDetail[]` (`name, arr, dep` scheduled unix s, `arrDelay, depDelay` s) + `position?` + `positionNote: "estimated position"`; 404 for unknown ids. Everything the panel needs exists: **no server task in this plan.**
- `makeSampler` in `web/src/lib/polyline.ts` returns bearing 0 (north) for a zero-length segment (`atan2(0,0)`): the bug Task 1 fixes.
- `web/src/lib/live.ts` `Live.vehicles(nowMs)` reuses `Vehicle` objects; `replaceTrips` clears all trips; there is a server clock offset `offsetMs` (private).
- Metres per degree with `EARTH_RADIUS = 6371008.8`: 111195.0802 per degree of latitude; at 46.5° N, 76541.6423 per degree of longitude.
- e2e server runs with `LEMANLIVE_FAKE_NOW=2026-12-02T08:10:00+01:00` on the `internal/timetable/testdata/feed-mini` fixture; dev/debug hook `window.__lemanlive`.
- **Unverified:** `SimpleMeshLayer` `getOrientation` yaw sign and the mesh's forward axis (Task 4 checks it on screen and fixes `yawFor`); the exact mesh object shape `SimpleMeshLayer` 9.4 accepts (plain `{attributes:{POSITION,NORMAL}, indices}` vs a luma `Geometry`); MapLibre's `NavigationControl` passing `originalEvent` to `easeTo`; operator name strings in the Swiss feed (`agency_name` for SBB, TPG, Léman Express, SNCF); whether the fixture contains a trip that reverses mid-trip (Task 1 tests it synthetically).

## Review Focus

1. Heading on a zero-length segment, exactly at a vertex, and while dwelling at a stop must keep the last real heading, never snap to north. Test `pose keeps heading over zero-length segments and at dwell` in Task 1.
2. A train longer than the remaining path at its terminus (or longer than the whole path) must keep every car on the path, and moving from dots to models near the terminus must not move it. Test `chain clamps midpoint so no car overshoots` in Task 1.
3. Several vehicles overlapping at a station: a tap picks the nearest, ties go to the larger mode, and repeated taps on the same spot cycle through the others. Test `pickNearest cycles overlapping candidates` in Task 2.
4. Selection survives a trips refetch, and a snapshot swap or URL that names a trip that no longer exists closes the selection cleanly (no panel stuck loading, URL cleaned). Tests `pinned trip survives replaceTrips` (Task 2) and `stale trip in URL opens nothing` (Task 7).
5. Follow mode against user gestures: a drag, wheel, pinch or zoom button between frames ends follow and the next frame does not move the camera. Test `gesture ends follow before next frame` in Task 6.

## File Structure

```
web/src/lib/path.ts        PathGeom: cumulative metres, pose at distance, cusps (pure)
web/src/lib/chain.ts       vehicle dimensions by mode/category, drawn distance, car placement (pure)
web/src/lib/pick.ts        nearest-candidate choice with cycling (pure)
web/src/lib/detail.ts      panel model from TripDetail (pure) + fetch helper
web/src/lib/zoom.ts        level for zoom with hysteresis (pure)
web/src/lib/meshes.ts      low-poly mesh builders (pure)
web/src/lib/sun.ts         sun position and light parameters (pure)
web/src/lib/geo.ts         metre offsets to lon/lat (pure)
web/src/lib/follow.ts      follow state machine (pure)
web/src/lib/hash.ts        URL hash parse/format (pure)
web/src/lib/vehicles.ts    renderer replacing dots.ts: buffers + deck layers per level
web/src/TripPanel.svelte   detail drawer
web/src/App.svelte         wiring
```

---

### Task 1: Path pose and car chain (pure) and drawn distance in Live

**Files:**
- Create: `web/src/lib/path.ts`, `web/src/lib/path.test.ts`, `web/src/lib/chain.ts`, `web/src/lib/chain.test.ts`
- Modify: `web/src/lib/live.ts` (Vehicle type, `addTrip`, `vehicles`), `web/src/lib/live.test.ts`, `web/src/lib/polyline.ts` (keep `decodePolyline`, remove `makeSampler` once unused)

**Interfaces:**
- Consumes: `decodePolyline(s: string): [number, number][]` (polyline.ts); `Timing`, `distanceAt` (position.ts).
- Produces:

```ts
// path.ts
export type Pose = { lon: number; lat: number; bearing: number }; // bearing deg clockwise from north, 0..360
export interface PathGeom {
  readonly length: number;            // metres
  readonly cusps: Float64Array;       // distances where the path reverses (turn > 150°)
  poseAt(dist: number, out: Pose): Pose; // clamps dist to [0, length]; writes into out
}
export function makePath(points: [number, number][]): PathGeom;

// chain.ts
export type Dims = { cars: number; carLength: number; gap: number }; // metres
export function dimsFor(mode: Mode, category: string): Dims;
export function trainLength(d: Dims): number;                         // cars*carLength + (cars-1)*gap
/** Midpoint distance of the vehicle: d clamped to [lo + L/2, hi - L/2]; if hi-lo < L, (lo+hi)/2. */
export function drawDistance(d: number, lo: number, hi: number, length: number): number;
/** [lo, hi] of the leg containing d; at a cusp the incoming leg until `leaving`. */
export function legAt(cusps: Float64Array, length: number, d: number, leaving: boolean): [number, number];
/** Car centre distances, front first, for a midpoint; cars shrink evenly if the leg is shorter than the train. */
export function carDistances(mid: number, lo: number, hi: number, d: Dims, out: Float64Array): number; // returns car count
```

`Vehicle` gains: `category: string; dims: Dims; geom: PathGeom; drawDist: number; legLo: number; legHi: number`. `lon/lat/bearing` now come from `geom.poseAt(drawDist)`.

Dimensions table (decision): long-distance rail (`IC, IR, EC, ICE, TGV, RJX, NJ, ICN`) 8 × 26.5 m; `RE` 6 × 25 m; other rail (`S`, `SN`, `R`, `TER`…) 4 × 18.5 m; tram 3 × 14 m; metro 2 × 15 m; bus 1 × 12 m; boat 1 × 48 m; funicular and cable car 1 × 12 m; gap 1 m between cars.

- [ ] **Step 1: Write the failing tests** (`path.test.ts`, `chain.test.ts`)

```ts
const P: [number, number][] = [[6, 46], [6, 46.001], [6, 46.001], [6.001, 46.001]]; // north 111.195 m, zero-length, east 77.241 m
it('pose keeps heading over zero-length segments and at dwell', () => {
  const g = makePath(P), o = { lon: 0, lat: 0, bearing: 0 };
  expect(g.length).toBeCloseTo(188.436, 2);
  expect(g.poseAt(50, o).bearing).toBeCloseTo(0, 3);
  expect(g.poseAt(111.195, o).bearing).toBeCloseTo(89.9996, 3);   // at the vertex: outgoing real segment
  expect(g.poseAt(188.436, o).bearing).toBeCloseTo(89.9996, 3);   // dwelling at the end
  expect(g.poseAt(1e6, o).lon).toBeCloseTo(6.001, 6);             // clamped
  expect(makePath([[6, 46], [6, 46]]).poseAt(0, o).bearing).toBe(0); // only degenerate path may be north
  expect(makePath([[6, 46.001], [6, 46.001], [6, 46]]).poseAt(0, o).bearing).toBeCloseTo(180, 3); // leading zero-length takes the first real heading
});
it('finds a cusp where the path reverses', () => {
  expect([...makePath([[6, 46], [6, 46.001], [6, 46.0005]]).cusps]).toEqual([expect.closeTo(111.195, 2)]);
});
it('chain clamps midpoint so no car overshoots', () => {
  expect(drawDistance(1000, 0, 1000, 150)).toBe(925);
  expect(drawDistance(0, 0, 1000, 150)).toBe(75);
  expect(drawDistance(500, 0, 1000, 150)).toBe(500);
  expect(drawDistance(30, 0, 60, 150)).toBe(30);
  const out = new Float64Array(8);
  const n = carDistances(925, 0, 1000, { cars: 4, carLength: 36.5, gap: 1 }, out); // L = 149
  expect(n).toBe(4);
  expect([...out.slice(0, 4)]).toEqual([980.75, 943.25, 905.75, 868.25]);
  carDistances(30, 0, 60, { cars: 4, carLength: 36.5, gap: 1 }, out);      // leg 60 m: cars shrink to fit
  expect(out[0]).toBeLessThanOrEqual(60); expect(out[3]).toBeGreaterThanOrEqual(0);
});
it('legAt switches at the cusp only when leaving', () => {
  const c = Float64Array.of(500);
  expect(legAt(c, 900, 500, false)).toEqual([0, 500]);
  expect(legAt(c, 900, 500, true)).toEqual([500, 900]);
  expect(legAt(new Float64Array(0), 900, 10, false)).toEqual([0, 900]);
});
it('dimsFor separates long-distance and regional', () => {
  expect(dimsFor('rail', 'IC')).toEqual({ cars: 8, carLength: 26.5, gap: 1 });
  expect(dimsFor('rail', 'S')).toEqual({ cars: 4, carLength: 18.5, gap: 1 });
  expect(dimsFor('bus', 'B')).toEqual({ cars: 1, carLength: 12, gap: 1 });
});
```

In `live.test.ts`: `'drawDist is the same for a trip at its terminus whatever the zoom'` — a rail `IC` trip at its last stop gives `drawDist = lastDist - trainLength/2`, and `lon/lat` equal `geom.poseAt(drawDist)`.

- [ ] **Step 2: Run** `pnpm -C web test -- path chain live` — Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** `makePath`, chain functions, and in `Live.vehicles` compute `drawDist = drawDistance(blended(...), legLo, legHi, trainLength(dims))` where `[legLo, legHi] = legAt(geom.cusps, geom.length, d, leaving)` intersected with `[eff[0].dist, eff[last].dist]`; `leaving` is true when `at >= dep` of the stop whose `dist` equals the cusp. Precompute per-segment bearings at build time, carrying the previous real bearing over zero-length segments; `poseAt` binary-searches the cumulative array (`d === cum[i]` takes segment i). A cusp is a vertex where consecutive real segment bearings differ by more than 150°.
- [ ] **Step 4: Run** `pnpm -C web test && pnpm -C web check` — Expected: PASS, dots on screen unchanged except near termini (now midpoint-anchored).
- [ ] **Step 5: Commit** `feat(web): path pose, car chain and shared drawn distance`

---

### Task 2: Pick any vehicle and the detail panel (all zoom levels, dots included)

**Files:**
- Create: `web/src/lib/pick.ts`, `web/src/lib/pick.test.ts`, `web/src/lib/detail.ts`, `web/src/lib/detail.test.ts`, `web/src/TripPanel.svelte`
- Modify: `web/src/lib/live.ts` (pin), `web/src/lib/live.test.ts`, `web/src/lib/api.ts` (`fetchTrip`), `web/src/App.svelte`, `web/e2e/smoke.spec.ts`

**Interfaces:**
- Consumes: `Vehicle` with `drawDist`, `geom`, `dims` (Task 1); `TripDTO` (api.ts); generated `components['schemas']['TripDetail']`.
- Produces:

```ts
// pick.ts
export type Candidate = { id: string; x: number; y: number; rank: number }; // screen px; rank: rail 0, boat 1, tram 2, metro 3, funicular 4, cablecar 5, bus 6
export const PICK_RADIUS_FINE = 16; export const PICK_RADIUS_COARSE = 28; // px
export const TIE_PX = 4;
/** Candidates within radius; nearest first, within TIE_PX ordered by rank then id. If `last` is in the
 *  list and the tap is within TIE_PX of `lastTap`, returns the one after `last` (wrapping). null if none. */
export function pickNearest(cands: Candidate[], x: number, y: number, radius: number,
  last?: { id: string; x: number; y: number }): string | null;
export const MODE_RANK: Record<Mode, number>;

// api.ts
export type TripDetail = Omit<Schemas['TripDetail'], 'stops' | 'delays'> & { stops: [number, number, number][]; delays?: [number, number][] };
export function fetchTrip(id: string, signal?: AbortSignal): Promise<TripDetail | null>; // null on 404

// detail.ts
export type PanelStop = { name: string; scheduled: string; expected: string | null; passed: boolean }; // "HH:MM" Europe/Zurich; expected null when equal
export type PanelModel = { title: string; kind: string; destination: string; operator: string;
  delay: string; stops: PanelStop[]; note: 'estimated position' };
export function panelModel(d: TripDetail, nowSec: number, hasRealtime: boolean): PanelModel;
export const DETAIL_REFRESH_MS = 30_000;

// live.ts additions
pin(id: string | null): void;               // pinned trip survives replaceTrips when absent from the list
addPinned(dto: TripDTO): void;              // adds a trip not in the view (used by Task 7)
has(id: string): boolean;
serverNowMs(nowMs: number): number;         // nowMs + offsetMs
```

Picking decision: no deck.gl picking. On `click` (map event) App projects each visible vehicle's anchor (and, at the models level, each car centre — Task 4 adds car points) with `map.project` into `Candidate`s and calls `pickNearest`; radius `PICK_RADIUS_COARSE` when `matchMedia('(pointer: coarse)')` matches. Empty pick closes the panel.

Panel copy: `title` = `"<category> <line>"` (or line alone when equal), `kind` = mode word ("Train", "Tram", "Metro", "Bus", "Boat", "Funicular", "Cable car"), `destination` = headsign, `delay` = `"On time"` | `"+N min"` | `"−N min"` | `"Timetable only"` when no real-time data, `cancelled` → `"Cancelled"`. Next stops: stops after now (by expected dep), first one bold, passed stops hidden behind a "Show earlier stops" text button. Line under the title: "Estimated position from the timetable and reported delays." Drawer: right edge on wide screens, bottom sheet under 640 px; `role="region"` `aria-label="Trip details"`, close button 32/44 px target, Escape closes.

- [ ] **Step 1: Write the failing tests**

```ts
it('pickNearest cycles overlapping candidates', () => {
  const c = [{ id: 'bus', x: 101, y: 100, rank: 6 }, { id: 'ic', x: 102, y: 100, rank: 0 }, { id: 'far', x: 140, y: 100, rank: 0 }];
  expect(pickNearest(c, 100, 100, 16)).toBe('ic');                                   // tie within 4 px: rail wins
  expect(pickNearest(c, 100, 100, 16, { id: 'ic', x: 100, y: 100 })).toBe('bus');   // same spot again: next
  expect(pickNearest(c, 100, 100, 16, { id: 'bus', x: 100, y: 100 })).toBe('ic');   // wraps
  expect(pickNearest(c, 100, 130, 16)).toBeNull();
  expect(pickNearest(c, 130, 100, 16)).toBe('far');
});
it('panelModel words delay and next stops', () => {
  // fixture: 3 stops, t0 = 1795993200 (2026-12-02 00:00 +01:00), stops at 08:00, 08:10, 08:20, +120 s delay from stop 2
  const m = panelModel(detail, 1795993200 + 8 * 3600 + 5 * 60, true);
  expect(m.delay).toBe('+2 min');
  expect(m.stops.filter((s) => !s.passed).map((s) => [s.name, s.scheduled, s.expected])).toEqual([['B', '08:10', '08:12'], ['C', '08:20', '08:22']]);
  expect(m.note).toBe('estimated position');
  expect(panelModel(detail, 1795993200 + 8 * 3600, false).delay).toBe('Timetable only');
});
it('pinned trip survives replaceTrips', () => { /* addTrip X, pin X, reload with [] → has(X) true; pin(null), reload → false */ });
```

e2e `'tapping a dot opens the trip panel'`: at the opening zoom (11.5, dots), read a vehicle's screen point from `__lemanlive.screenPoint(id)` (new debug hook), click it, expect `getByRole('region', { name: 'Trip details' })` with text "estimated position", press Escape, expect it gone and focus on the map region.

- [ ] **Step 2: Run** `pnpm -C web test -- pick detail live` — Expected: FAIL.
- [ ] **Step 3: Implement** the modules, `fetchTrip`, `TripPanel.svelte` (props `detail: TripDetail | null`, `state: 'loading' | 'ready' | 'gone'`, `onclose: () => void`), App selection state `selectedId = $state<string | null>(null)`; refetch detail on select and every `DETAIL_REFRESH_MS`; on `null` (404) show "This trip is no longer in the timetable." and unpin. Selected vehicle drawn with a 2 px ink outline ring (`ScatterplotLayer` stroke, `--color-ink`) at the dots level.
- [ ] **Step 4: Run** `pnpm -C web test && pnpm -C web check && pnpm -C web e2e` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): pick any vehicle and show trip details`

---

### Task 3: Zoom ladder and oriented 2D shapes with line numbers

**Files:**
- Create: `web/src/lib/zoom.ts`, `web/src/lib/zoom.test.ts`, `web/src/lib/vehicles.ts`, `web/src/lib/vehicles.test.ts`
- Delete: `web/src/lib/dots.ts` (its two `ScatterplotLayer`s move into `vehicles.ts` unchanged in look)
- Modify: `web/src/App.svelte`

**Interfaces:**
- Consumes: `Vehicle` (Task 1), `colorFor`, `parseHex`, `radiusFor` (palette.ts), selection id (Task 2).
- Produces:

```ts
// zoom.ts
export type Level = 'dots' | 'shapes' | 'models';
export const SHAPES_ZOOM = 12, MODELS_ZOOM = 14, ZOOM_HYSTERESIS = 0.15;
export function levelFor(zoom: number, prev: Level | null): Level;

// vehicles.ts
export class VehicleBuffers {           // reused between frames
  count: number;
  ids: string[];                        // index -> trip id
  positions: Float32Array;              // xyz per vehicle (lon, lat, 0)
  angles: Float32Array;                 // per vehicle, deck IconLayer angle = -bearing
  colors: Uint8Array;                   // rgba per vehicle
  fill(vs: Vehicle[]): void;            // grows by doubling only
}
export class Vehicles {
  constructor(map: MapLibreMap);
  update(vs: Vehicle[], zoom: number, selected: string | null): void;
  level(): Level;
  candidates(map: MapLibreMap, out: Candidate[]): number; // screen points for pickNearest (anchors; car centres at models level)
  destroy(map: MapLibreMap): void;
}
```

Shapes decision: `IconLayer` (flat, `billboard: false`, `sizeUnits: 'pixels'`) with an icon atlas drawn once on a canvas in code: a square-ended bar with a pointed nose, white (tinted by `getColor`, `mask: true`); size by mode (rail 28 px long, tram 22, boat 24, bus 16, others 16); plus `TextLayer` for `line` in Archivo Variable, `--color-ink` on a `--color-paper` background rectangle, offset 14 px, hidden for bus below zoom 13 to limit clutter. Binary data: `data: { length, attributes: { getPosition: {value, size: 3}, getAngle: {value, size: 1}, getColor: {value, size: 4, normalized: true} } }`.

- [ ] **Step 1: Write the failing tests**

```ts
it('levelFor uses thresholds with hysteresis', () => {
  expect(levelFor(11.9, null)).toBe('dots');
  expect(levelFor(12, null)).toBe('shapes');
  expect(levelFor(14, null)).toBe('models');
  expect(levelFor(11.9, 'shapes')).toBe('shapes');   // within 0.15 below
  expect(levelFor(11.84, 'shapes')).toBe('dots');
  expect(levelFor(14.1, 'shapes')).toBe('shapes');
  expect(levelFor(14.16, 'shapes')).toBe('models');
});
it('VehicleBuffers reuses its arrays', () => {
  const b = new VehicleBuffers(); b.fill(three); const p = b.positions; b.fill(three);
  expect(b.positions).toBe(p); expect(b.count).toBe(3);
  expect(b.angles[0]).toBeCloseTo(-90, 3); // a vehicle heading east
});
```

- [ ] **Step 2: Run** `pnpm -C web test -- zoom vehicles` — Expected: FAIL.
- [ ] **Step 3: Implement**; App replaces `Dots` with `Vehicles`, passes `map.getZoom()`; picking in Task 2 now calls `vehicles.candidates`.
- [ ] **Step 4: Run** `pnpm -C web test && pnpm -C web check && pnpm -C web e2e`; then `make run` and zoom past 12 over Geneva: shapes point along their lines, no vehicle moves at the 12 boundary. Expected: PASS and visible.
- [ ] **Step 5: Commit** `feat(web): oriented shapes with line numbers from zoom 12`

---

### Task 4: Code-built meshes and 3D trains from zoom 14

**Files:**
- Create: `web/src/lib/meshes.ts`, `web/src/lib/meshes.test.ts`
- Modify: `web/package.json` (add `@deck.gl/mesh-layers` `9.4.2`), `web/src/lib/vehicles.ts`, `web/src/lib/vehicles.test.ts`, `web/src/lib/palette.ts`, `web/src/lib/palette.test.ts` (create if missing)

**Interfaces:**
- Consumes: `carDistances`, `Dims` (Task 1); `PathGeom.poseAt` (Task 1); `VehicleBuffers` (Task 3).
- Produces:

```ts
// meshes.ts — metres, nose toward +Y, Z up, origin at the centre of the footprint on the ground
export type Mesh = { positions: Float32Array; normals: Float32Array; indices: Uint16Array };
export type Kind = 'railcar' | 'tramcar' | 'bus' | 'boat' | 'small';
export function bodyMesh(kind: Kind, length: number): Mesh;   // flat-shaded box with chamfered ends; boat: hull + deckhouse
export function glassMesh(kind: Kind, length: number): Mesh;  // window band, drawn dark
export function kindFor(mode: Mode): Kind;
export function yawFor(bearing: number): number;              // deck orientation yaw; starts as -bearing (unverified sign)

// palette.ts
export function bodyColor(trip: { color?: string; mode: string; category: string; operator: string }): string;
// line colour first; else operator default by substring: /SBB|CFF|FFS/ '#eb0000', /TPG|Transports publics genevois/i '#f39200',
// /Léman Express|LEX/i '#4f2e83'(unverified livery match), /SNCF|TER/ '#5a6b7b'; else colorFor(trip)

// vehicles.ts additions
export class CarBuffers { count: number; owner: Uint32Array /* vehicle index */; positions: Float32Array;
  orientations: Float32Array /* pitch,yaw,roll */; colors: Uint8Array; fill(vs: Vehicle[], kind: Kind): void }
```

Layer decision: per `Kind`, two `SimpleMeshLayer`s (`body-<kind>`, `glass-<kind>`) sharing one `CarBuffers`; mesh built for a unit car length and scaled via `getScale` `[1, carLength, 1]` per instance so one mesh serves every length. Heights: railcar 4.2 m, tramcar 3.5 m, bus 3.2 m, boat 6 m, small 3 m; widths 2.9/2.4/2.55/9/2.4 m. Mesh coordinates are metres (deck `LNGLAT` + mesh metre offsets), so no manual latitude scaling for bodies.

- [ ] **Step 1: Write the failing tests**

```ts
it('bodyMesh is a closed low-poly mesh in metres', () => {
  const m = bodyMesh('railcar', 1);
  expect(m.positions.length / 3).toBeLessThanOrEqual(64);
  expect(m.normals.length).toBe(m.positions.length);
  const ys = m.positions.filter((_, i) => i % 3 === 1);
  expect(Math.min(...ys)).toBeCloseTo(-0.5, 6); expect(Math.max(...ys)).toBeCloseTo(0.5, 6);
  expect(Math.max(...m.indices)).toBeLessThan(m.positions.length / 3);
});
it('bodyColor prefers line colour, then operator', () => {
  expect(bodyColor({ color: '#123456', mode: 'rail', category: 'S', operator: 'SBB' })).toBe('#123456');
  expect(bodyColor({ mode: 'rail', category: 'IR', operator: 'Schweizerische Bundesbahnen SBB' })).toBe('#eb0000');
  expect(bodyColor({ mode: 'tram', category: 'T', operator: 'Transports Publics Genevois' })).toBe('#f39200');
});
it('CarBuffers places each car at its own distance', () => {
  // straight north path 1000 m, IC midpoint 500 → 8 cars, first car centre at 500 + 107.5 - 13.25 = 594.25 m
  expect(cars.count).toBe(8);
  expect(cars.positions[1]).toBeCloseTo(46 + 594.25 / 111195.0802, 7);
});
```

- [ ] **Step 2: Run** `pnpm -C web test -- meshes palette vehicles` — Expected: FAIL.
- [ ] **Step 3: Implement**; `pnpm -C web add @deck.gl/mesh-layers@9.4.2`. Base lighting: deck default until Task 5. Selected vehicle: its body colour lightened 25 % in OKLCH-free sRGB mix toward white (no outline mesh).
- [ ] **Step 4: Run** tests, then `make run`, zoom to 15 on a straight eastbound segment: noses point east. If not, fix `yawFor` and its test (`yawFor(90)` value) and record the convention in the file. Expected: PASS; trains of cars visible, curving with the path.
- [ ] **Step 5: Commit** `feat(web): 3D low-poly vehicles from zoom 14`

---

### Task 5: Sun lighting and headlights

**Files:**
- Create: `web/src/lib/sun.ts`, `web/src/lib/sun.test.ts`, `web/src/lib/geo.ts`, `web/src/lib/geo.test.ts`
- Modify: `web/src/lib/vehicles.ts`, `web/src/App.svelte`

**Interfaces:**
- Consumes: `Live.serverNowMs(nowMs)` (Task 2), map centre, `CarBuffers` (Task 4).
- Produces:

```ts
// sun.ts
export function sunPosition(utcMs: number, lat: number, lon: number): { azimuth: number; altitude: number }; // deg, azimuth clockwise from north
export type Light = { direction: [number, number, number]; sunIntensity: number; ambient: number; night: boolean };
export function lightFor(sun: { azimuth: number; altitude: number }): Light; // direction = minus the unit vector toward the sun (east, north, up); night when altitude < -6
// geo.ts
export const M_PER_DEG_LAT = 111195.0802;
export function offset(lon: number, lat: number, bearing: number, forward: number, right: number, out: Float32Array, i: number): void; // writes lon, lat
```

Decision: own NOAA-style solar algorithm (declination, equation of time, hour angle), no dependency. `LightingEffect` with `AmbientLight` + `DirectionalLight`, recomputed at most once per minute. Headlights: when `night`, a `ScatterplotLayer` (`radiusUnits: 'meters'`, additive blend) with two warm-white points per vehicle at the nose (front car: forward `carLength/2`, right ±0.8 m), drawn at models and shapes levels.

- [ ] **Step 1: Write the failing tests**

```ts
it('sun over Geneva', () => {
  const s = sunPosition(Date.UTC(2026, 5, 21, 11, 37), 46.2, 6.14);
  expect(s.altitude).toBeCloseTo(67.2, 0); expect(Math.abs(s.azimuth - 180)).toBeLessThan(1.5);
  expect(sunPosition(Date.UTC(2026, 11, 20, 23, 36), 46.2, 6.14).altitude).toBeCloseTo(-67.2, 0);
});
it('lightFor points light away from the sun', () => {
  const l = lightFor({ azimuth: 180, altitude: 45 });
  expect(l.direction.map((v) => +v.toFixed(4))).toEqual([0, 0.7071, -0.7071]);
  expect(l.night).toBe(false); expect(lightFor({ azimuth: 0, altitude: -7 }).night).toBe(true);
});
it('offset scales longitude by latitude', () => {
  const o = new Float32Array(2);
  offset(6.6, 46.5, 90, 100, 0, o, 0);
  expect(o[0]).toBeCloseTo(6.6 + 0.0013064784, 6); expect(o[1]).toBeCloseTo(46.5, 6);
  offset(6.6, 46.5, 0, 0, 100, o, 0);   // right of north-facing = east
  expect(o[0]).toBeCloseTo(6.6013064784, 6);
});
```

- [ ] **Step 2: Run** `pnpm -C web test -- sun geo` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** tests; `LEMANLIVE_FAKE_NOW=2026-12-02T18:30:00+01:00 make run` shows headlights and dim ambient; 08:10 shows daylight shading. Expected: PASS and visible.
- [ ] **Step 5: Commit** `feat(web): sun lighting and headlights`

---

### Task 6: Follow mode

**Files:**
- Create: `web/src/lib/follow.ts`, `web/src/lib/follow.test.ts`
- Modify: `web/src/App.svelte`, `web/src/TripPanel.svelte` (a "Follow" / "Stop following" text toggle, `aria-pressed`)

**Interfaces:**
- Consumes: selected `Vehicle` lon/lat from `Live.vehicles` (Task 1), `TripPanel` (Task 2).
- Produces:

```ts
export type FollowCmd = { kind: 'ease'; lon: number; lat: number; ms: number } | { kind: 'jump'; lon: number; lat: number } | null;
export class Follow {
  constructor(reducedMotion: () => boolean);
  start(id: string): void; stop(): void; following(): string | null;
  userGesture(): void;                                     // ends follow
  frame(v: { id: string; lon: number; lat: number } | undefined): FollowCmd; // first frame 'ease' 600 ms (or 'jump' when reduced), then 'jump'; null when not following or vehicle gone (then stops)
}
export const FOLLOW_VIEW_THROTTLE_MS = 1000; // App sends live.setView at most this often while following
```

App: `map.on('dragstart' | 'zoomstart' | 'rotatestart' | 'pitchstart' | 'wheel', e => e.originalEvent && follow.userGesture())`; camera commands use `jumpTo`/`easeTo` without `originalEvent`, so they never end follow. Closing the panel stops follow.

- [ ] **Step 1: Write the failing tests**

```ts
it('gesture ends follow before next frame', () => {
  const f = new Follow(() => false); f.start('a');
  expect(f.frame({ id: 'a', lon: 6, lat: 46 })).toEqual({ kind: 'ease', lon: 6, lat: 46, ms: 600 });
  expect(f.frame({ id: 'a', lon: 6.1, lat: 46 })).toEqual({ kind: 'jump', lon: 6.1, lat: 46 });
  f.userGesture();
  expect(f.frame({ id: 'a', lon: 6.2, lat: 46 })).toBeNull(); expect(f.following()).toBeNull();
});
it('reduced motion never eases', () => { const f = new Follow(() => true); f.start('a');
  expect(f.frame({ id: 'a', lon: 6, lat: 46 })).toEqual({ kind: 'jump', lon: 6, lat: 46 }); });
it('vehicle gone stops follow', () => { const f = new Follow(() => false); f.start('a');
  expect(f.frame(undefined)).toBeNull(); expect(f.following()).toBeNull(); });
```

e2e `'dragging ends follow'`: select a vehicle, press Follow, `page.mouse` drag the map, expect the toggle `aria-pressed="false"`.

- [ ] **Step 2: Run** `pnpm -C web test -- follow` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm -C web test && pnpm -C web e2e` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): follow the selected vehicle`

---

### Task 7: URL holds view and selected trip

**Files:**
- Create: `web/src/lib/hash.ts`, `web/src/lib/hash.test.ts`
- Modify: `web/src/lib/map.ts` (`createMap(el, view?: View)`), `web/src/App.svelte`, `web/e2e/smoke.spec.ts`

**Interfaces:**
- Consumes: `fetchTrip` (Task 2), `Live.addPinned`, `Live.pin` (Task 2), `Follow` (Task 6).
- Produces:

```ts
export type View = { zoom: number; lat: number; lon: number; bearing: number; pitch: number };
export type Scene = { view: View | null; trip: string | null; follow: boolean };
export function parseHash(hash: string): Scene;   // '#map=14.50/46.2101/6.1426/-15/50&trip=<encoded>&follow=1'
export function formatHash(s: Scene): string;     // zoom 2 dp, lat/lon 4 dp, bearing/pitch integers
```

App writes the hash with `history.replaceState` on `moveend` (throttled 500 ms) and on selection change; on load, restores view, then `fetchTrip(trip)`: found → `live.addPinned(detail)`, select, optionally follow; `null` → remove `trip` from the hash, no panel.

- [ ] **Step 1: Write the failing tests**

```ts
it('round-trips a scene', () => {
  const s = { view: { zoom: 14.5, lat: 46.2101, lon: 6.1426, bearing: -15, pitch: 50 }, trip: 'ch:20261202:.ojp-91-71A.1.TA.236.j26', follow: true };
  expect(formatHash(s)).toBe('#map=14.50/46.2101/6.1426/-15/50&trip=ch%3A20261202%3A.ojp-91-71A.1.TA.236.j26&follow=1');
  expect(parseHash(formatHash(s))).toEqual(s);
});
it('ignores garbage', () => {
  expect(parseHash('#map=abc/1/2&trip=')).toEqual({ view: null, trip: null, follow: false });
  expect(parseHash('#map=30/95/6/0/0').view).toBeNull(); // zoom > 24 or |lat| > 85 rejected
});
```

e2e `'stale trip in URL opens nothing'`: `goto('/#map=13.00/46.2000/6.1500/0/0&trip=ch%3A19990101%3Agone')` → no `Trip details` region after network idle, `location.hash` has no `trip=`, map centred at 46.2/6.15. e2e `'a link reopens the selected trip'`: select a vehicle, reload the page, panel shows the same title.

- [ ] **Step 2: Run** `pnpm -C web test -- hash` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm -C web test && pnpm -C web e2e` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): URL keeps view and selected trip`

---

### Task 8: Performance and continuity check

**Files:**
- Modify: `web/e2e/smoke.spec.ts`, `web/src/App.svelte` (debug hook `fps()` over the last 2 s of rAF frames, `setZoom(z)`)

**Interfaces:**
- Consumes: everything above; `__lemanlive` debug hook.
- Produces: e2e tests only; a perf note appended to `.superpowers/sdd/2026-12-02-lemanlive-vehicles/progress.md`.

- [ ] **Step 1: Write the tests**: `'3D scene holds 20 fps in software WebGL'` — `setZoom(15)` over the fixture's busiest point, wait 3 s, `expect(await fps()).toBeGreaterThanOrEqual(20)`; `'no vehicle jumps across zoom levels'` — record `screenPoint(id)` at zoom 11.9, 12.2 and 14.2 at a frozen `LEMANLIVE_FAKE_NOW` with the map centred on the vehicle; projected lon/lat differ by under 1 m (compare `__lemanlive.vehicles()` lon/lat, not pixels).
- [ ] **Step 2: Run** `pnpm -C web e2e` — Expected: PASS (fix regressions in the owning module if not).
- [ ] **Step 3: Measure** with the real Swiss feed: `make run`, Chrome on the laptop GPU, Lausanne–Renens at zoom 14.2 with ≥ 300 vehicles drawn as models; Performance panel 10 s recording. Pass: median frame ≤ 16.7 ms, no GC pauses > 5 ms. Record numbers and the vehicle count in the progress note.
- [ ] **Step 4: Commit** `test(web): 3D performance and level continuity`

---

## Self-review

- Spec coverage: zoom table (T3, T4), cars bending along path and length by category (T1, T4), colour by line with operator defaults and no logos (T4), headlights and sun (T5), click panel with "estimated position" at every zoom (T2), follow (T6), URL (T7), anti-goals no jump (T1, T8) and no stutter (T8). Filter chips, satellite, PWA are out of this plan by decision.
- Types: `Vehicle.drawDist/geom/dims`, `Candidate`, `TripDetail`, `Level`, `Kind`, `CarBuffers`, `View/Scene` are defined once and consumed with the same names.
- Review Focus: five items, each pinned by a named test in T1, T2, T6, T7.
