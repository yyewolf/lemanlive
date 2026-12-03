# PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** LemanLive installs on phone and desktop and, with no network, still opens to its shell and the map already seen, showing a reconnecting state.

**Architecture:** A hand-written service worker (no Workbox, no plugin) built by Vite as a second entry to an unhashed `/sw.js`; a post-build script injects the list of built files to precache. Routing decisions live in a pure module shared with unit tests. The Go server gives `/sw.js` and the manifest the right headers. API and SSE never pass through the worker's cache.

**Tech Stack:** Vite 8 multi-entry build, TypeScript (`WebWorker` lib), Vitest, Playwright, Go `net/http`.

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md` (section "PWA").

## Global Constraints

- No new runtime dependencies. Dev dependencies only if unavoidable (none expected; Playwright is already there for rendering icons).
- Cache names: `ll-shell-<build id>`, `ll-style`, `ll-tiles`. On `activate`, delete every `ll-shell-*` but the current one.
- Routing, in this order:
  1. Not GET, or same-origin path starting `/api/`, `/openapi`, `/docs`, `/healthz`: the worker does not call `respondWith`.
  2. Same-origin navigation: network first with a 3 s timeout, falling back to the precached `/index.html`.
  3. Same-origin file in the precache list: cache first.
  4. Tiles: cache first, then network and store. Hosts and shapes: `tiles.openfreemap.org` paths ending `.pbf`, `.png`, `.jpg`, `.webp`; `wmts.geo.admin.ch`; `data.geopf.fr`. Bounded: `ll-tiles` holds at most 3000 entries; trimming deletes the oldest keys (cache key order) down to 2700 and runs at most once per 100 stores.
  5. Style assets: `tiles.openfreemap.org` everything else (style JSON, TileJSON, glyphs, sprites): stale-while-revalidate in `ll-style`, at most 600 entries with the same trimming.
  6. Anything else: untouched.
- Only responses with `ok` status are stored. A failed tile fetch with nothing cached rejects normally (no fabricated response).
- `skipWaiting()` on install and `clients.claim()` on activate; the page does not reload itself.
- The worker registers only in production builds (`import.meta.env.PROD`), on `load`, and registration failure is swallowed with a console warning.
- Manifest: `name` "LemanLive", `short_name` "LemanLive", `description` "Live map of Swiss and French public transport", `start_url` "/", `scope` "/", `display` "standalone", `background_color` and `theme_color` the sRGB hex of `--color-map-bg` (`oklch(17% 0.015 262)`; compute it, do not guess), icons 192, 512 and a maskable 512.
- Icon: one SVG source in `web/public/icon.svg`, drawn for this project (a simple mark that reads at 48 px: a train front or a line with stops on the map background colour; no gradients, no glow, no emoji, nothing generic like a globe or a pin). PNGs rendered from it by `web/scripts/icons.mjs` using Playwright's Chromium and committed: `icon-192.png`, `icon-512.png`, `icon-maskable-512.png` (mark inside the central 80 %), `apple-touch-icon.png` (180, opaque).
- e2e: existing specs must keep their `page.route` stubs working, so the Playwright config sets `serviceWorkers: 'block'` by default and only the new spec allows them.
- Commit after each task; messages end with the line `Claude-Session: https://claude.ai/code/session_01TrgPsccma7Qwga1M1GwdGq`. Never push. Never read or print `.env`.

## Review Focus

- A new deploy: the old shell cache is dropped, the new page loads new hashed files, nothing serves a stale `index.html` forever.
- `/api/stream` (SSE) and `/api/trips` are never answered from a cache, online or offline.
- Offline first load of a deep link (`/#map=…&trip=…`): shell opens, no unhandled rejection, status reads reconnecting.
- Cache growth after hours of panning stays within the bounds.
- A browser without service workers or with storage blocked: the app runs as before.

---

### Task 1: Routing module and service worker

**Files:**
- Create: `web/src/sw/route.ts`, `web/src/sw/route.test.ts`, `web/src/sw/sw.ts`, `web/scripts/precache.mjs`
- Modify: `web/vite.config.ts`, `web/package.json` (build script), `web/tsconfig.json` if the worker needs its own lib setting, `web/src/main.ts`

**Interfaces — produces:**
- `type Route = 'bypass' | 'navigate' | 'shell' | 'tile' | 'style' | 'ignore'`
- `classify(req: { method: string; mode: string; url: string }, origin: string, precached: ReadonlySet<string>): Route`
- `trimTarget(count: number, max: number, floor: number): number` — how many of the oldest entries to delete (0 when `count <= max`).
- Build output: `dist/sw.js` (unhashed, at the root) containing the precache list and a build id derived from a hash of that list. The list holds `/index.html`, every file under `dist/assets/`, the manifest and the icons; it excludes `sw.js` itself and `.gitkeep`.

- [ ] Tests first for `classify` (one case per rule above, plus: POST to a tile host → bypass; `/api/stream` → bypass; an openfreemap glyph URL → style; an IGN WMTS URL with its query string → tile; a same-origin unknown path that is not a navigation → ignore) and `trimTarget` (2999 → 0, 3001 → 301 with max 3000 and floor 2700).
- [ ] Implement `route.ts`, then `sw.ts` on top of it (handlers per route as in Global Constraints). Wire the second Vite entry so the worker is emitted as `/sw.js` and the app bundle is unchanged; `precache.mjs` runs after `vite build` and before `keep-gitkeep.mjs`, replacing a placeholder in `dist/sw.js`. Register in `main.ts`.
- [ ] `pnpm -C web test`, `check`, `build`; confirm `dist/sw.js` exists, lists the hashed assets, and that a debug build (`VITE_DEBUG=1`) still builds. Commit.

### Task 2: Manifest, icons, server headers

**Files:**
- Create: `web/public/manifest.webmanifest`, `web/public/icon.svg`, the four PNGs, `web/scripts/icons.mjs`
- Modify: `web/index.html`, `internal/api/api.go` and its test file

- [ ] `index.html`: `<link rel="manifest">`, `<meta name="theme-color">`, `<meta name="description">`, `<link rel="icon" type="image/svg+xml">`, `<link rel="apple-touch-icon">`, `<meta name="apple-mobile-web-app-capable" content="yes">` and the `mobile-web-app-capable` equivalent.
- [ ] Go static handler (tests first, in the existing test file for the frontend handler, using `SetFrontend` with an in-memory FS): `/sw.js` and `/manifest.webmanifest` get `Cache-Control: no-cache`; the manifest gets `Content-Type: application/manifest+json`; files under `/assets/` get `Cache-Control: public, max-age=31536000, immutable`; `index.html` keeps `no-cache`; a request for a missing file with an extension under `/assets/` returns 404 instead of the `index.html` fallback (a stale page asking for a deleted hashed file must not receive HTML).
- [ ] `go test ./...`, `pnpm -C web build`; commit.

### Task 3: Offline behaviour and e2e

**Files:**
- Create: `web/e2e/pwa.spec.ts`
- Modify: `web/playwright.config.ts`, `web/src/lib/live.ts` and/or `web/src/lib/vehicles.ts` only if the check below finds a gap, `README.md`

- [ ] Check the spec's offline rule against the code: "map stays, vehicles fade out after 60 s without server contact, the status shows reconnecting". `live.ts` already has `SILENCE_MS = 60_000` and the `reconnecting` status. If vehicles do not fade out after that silence, add it (opacity to 0 over about 2 s, back in on contact) with a unit test; if they already do, write down where in the task report and change nothing.
- [ ] Playwright config: `serviceWorkers: 'block'` in `use`. `pwa.spec.ts` sets `test.use({ serviceWorkers: 'allow' })` and covers: (1) the manifest is served with the right type and parses with the required fields, each icon URL answers 200 with `image/png`; (2) after first load a service worker controls the page; (3) `context.setOffline(true)` then reload: the document loads, `#app` renders, the status line reads reconnecting within its normal delay or immediately, no unhandled page error; (4) while online, two consecutive `fetch('/api/status')` calls from the page both reach the server (count them with the server's response `Date` or a route counter at the context level) and `caches.keys()` contains no entry whose requests include `/api/`; (5) the e2e debug bundle is a production build, so registration happens there — confirm, and if `VITE_DEBUG` builds are not `PROD`, say so and make the spec build what it needs.
- [ ] README: a short "Install" paragraph (what works offline, what does not) and the icon regeneration command.
- [ ] Whole suite: `pnpm -C web e2e`, `pnpm -C web test`, `go test ./...`; commit.
