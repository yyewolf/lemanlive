# Aerial Basemap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A toggle between the dark map and aerial imagery, remembered between visits, with labels and rail lines drawn over the imagery and vehicles still readable.

**Architecture:** The vector style stays loaded. Aerial mode adds two raster layers just above the background and hides the style's fills; it never calls `setStyle`, so the deck.gl overlay is untouched. swisstopo is the base everywhere (crisp in Switzerland, a coarse mosaic over the rest of Europe); IGN orthophotos sit on top over France, loaded through a custom protocol that turns IGN's white "no data" pixels transparent so swisstopo shows through across the border.

**Tech Stack:** MapLibre GL 6 (`addProtocol`, raster sources), Svelte 5, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md` (section "Satellite view").

## Global Constraints

- Endpoints, measured on 2026-12-03 (all keyless, `Access-Control-Allow-Origin: *`):
  - swisstopo: `https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg`, `tileSize: 256`, `maxzoom: 20`, attribution `© swisstopo`. Answers 200 everywhere in Europe; outside Switzerland the picture is coarse.
  - IGN: `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`, `tileSize: 256`, `minzoom: 6`, `maxzoom: 19`, `bounds: [-5.3, 41.2, 9.7, 51.2]`, attribution `© IGN`. Inside the bounds but outside France it answers a white JPEG (about 1.6 KB) or 404.
- Storage key `lemanlive.basemap`, values `dark` | `aerial`; every read and write in try/catch; default `dark`.
- No `setStyle`. No new dependencies.
- UI rules of this project: no pills, no status dots, square corners, only tokens from `web/src/app.css` (add a token there if one is missing). The toggle is a button with a constant label `Aerial` and `aria-pressed`, the same pattern as the Follow button in `TripPanel.svelte`. Keyboard reachable, visible focus ring, 44 px target on coarse pointers.
- e2e stays offline: stub both imagery hosts with `page.route` the way `tiles.openfreemap.org` is stubbed. Screenshot writes only with `E2E_SHOTS=1`.
- Commit after each task; messages end with the line `Claude-Session: https://claude.ai/code/session_01TrgPsccma7Qwga1M1GwdGq`. Never push. Never read or print `.env`.

## Review Focus

- Storage unavailable (private window): the toggle still works for the session, nothing throws.
- A tile that fails or 404s (IGN abroad): no console error spam, swisstopo shows.
- Toggling repeatedly, and toggling before the style has loaded: layers end in the right state, added once.
- A snowy or white-roofed French tile: must not become mostly transparent unless white reaches the tile edge.
- Vehicles and labels readable over bright imagery at all three levels (dots, shapes, models).

---

### Task 1: Basemap module

**Files:**
- Create: `web/src/lib/basemap.ts`, `web/src/lib/basemap.test.ts`
- Modify: `web/src/lib/map.ts`

**Interfaces — produces:**
- `type Basemap = 'dark' | 'aerial'`
- `loadBasemap(): Basemap`, `saveBasemap(b: Basemap): void`
- `keepOverAerial(layer: { type: string; id: string; 'source-layer'?: string; filter?: unknown }): boolean` — true for symbol layers, for line layers of rail/transit track, and for boundary lines; false for background, fill, fill-extrusion, hillshade, and other lines (roads, water outlines).
- `keyWhite(px: Uint8ClampedArray, w: number, h: number): boolean` — if no run of at least 8 consecutive pixels with r,g,b all >= 250 lies on the tile's perimeter, returns false and leaves `px` alone; otherwise sets alpha 0 on every pixel with r,g,b all >= 250 and returns true.
- `applyBasemap(map: maplibregl.Map, b: Basemap): void` — idempotent; safe before `load` (defers to it). Aerial: adds sources `aerial-swisstopo` and `aerial-ign` and their raster layers once, directly above the background layer (swisstopo below IGN), sets every style layer's visibility from `keepOverAerial`, and gives kept symbol layers a dark halo and kept rail lines a light colour so both read over imagery (remember the original paint values). Dark: hides the two raster layers and restores every visibility and paint value it changed.
- Protocol `ign://{z}/{x}/{y}` registered once in `map.ts`: fetches the IGN URL with the request's `AbortSignal`; a 404 or a body under 2 KB resolves to a 1×1 transparent image; otherwise decodes with `createImageBitmap`, runs `keyWhite` on an `OffscreenCanvas`, and returns the bitmap (the original one when `keyWhite` returned false).

- [ ] Tests first (`basemap.test.ts`): load/save round trip with a fake `localStorage`; load returns `dark` when storage throws or holds junk; `keepOverAerial` on one sample of each layer type taken from the real OpenFreeMap dark style (fetch it once by hand to pick ids; do not fetch in tests); `keyWhite` with (a) a tile whose left third is white → true, those pixels alpha 0, the rest untouched, (b) a white 20×20 square in the middle → false, untouched, (c) a 7-pixel white run on the edge → false.
- [ ] Implement, run `pnpm -C web test` and `pnpm -C web check`, commit.

### Task 2: Toggle and vehicle legibility

**Files:**
- Create: `web/src/BasemapToggle.svelte`
- Modify: `web/src/App.svelte`, `web/src/app.css` (tokens only if needed), `web/src/lib/vehicles.ts`, `web/src/lib/debug.ts`

- [ ] `BasemapToggle.svelte`: props `{ value: Basemap; onchange: (b: Basemap) => void }`. Placed with the map chrome at the top right, below the navigation control, visually one family with it. All eight interaction states that apply to a toggle button styled (default, hover, focus-visible, active, pressed).
- [ ] `App.svelte`: state initialised from `loadBasemap()`, applied after the map is created; on change call `applyBasemap` and `saveBasemap`. Attribution control shows the imagery credits while aerial is on (the raster sources' `attribution` does this; verify it disappears on dark).
- [ ] `vehicles.ts`: a setter `setOverImagery(on: boolean)`. When on, dots and 2D shapes get a 1.5 px dark outline (`--color-map-bg` value) and labels a dark halo or plate as they already have on dark, checked to be readable over bright imagery; 3D models unchanged. The palette's `legible()` floor stays as is.
- [ ] Debug hook (dev and debug builds only): `basemap()` returning the current value and the visibility of the two raster layers.
- [ ] Unit tests for anything pure added to `vehicles.ts`; `pnpm -C web test`, `check`; commit.

### Task 3: e2e and docs

**Files:**
- Create: `web/e2e/aerial.spec.ts`
- Modify: `README.md`

- [ ] e2e, imagery hosts stubbed with a small solid-colour JPEG: (1) default is dark, raster layers absent or hidden; (2) pressing the toggle shows both raster layers, `aria-pressed="true"`, attribution contains `swisstopo` and `IGN`; (3) reload keeps aerial; pressing again returns to dark with fills visible again and the credits gone; (4) with `localStorage` made to throw (init script), the toggle still switches; (5) a stubbed 404 for IGN produces no page error; (6) keyboard: Tab reaches the toggle, Space toggles it. One `E2E_SHOTS=1`-gated screenshot of aerial at zoom 13 and zoom 17 with vehicles.
- [ ] README: one short paragraph under the map section naming the two imagery sources and their credits.
- [ ] Run the whole suite (`pnpm -C web e2e`), `go test ./...`; commit.
