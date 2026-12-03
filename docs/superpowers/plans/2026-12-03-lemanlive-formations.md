# Real Train Formations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Swiss trains are drawn with their real number of cars and real length, and the detail panel shows the composition; everything else keeps today's category defaults.

**Architecture:** The server asks the Swiss Train Formation Service for one train at a time, only when a browser asks for it, and keeps the answer in memory. The browser asks only for rail vehicles it draws as 3D models or has selected, and overrides that vehicle's dimensions when the answer arrives. No key, no feature: the endpoint answers 404 and the frontend stays on defaults.

**Tech Stack:** Go (`net/http`, `golang.org/x/sync/singleflight` if already a dependency, else a small in-package equivalent), Huma, Svelte 5, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md`; this plan extends it for the owner's request "vehicles should have the correct number of cars".

## Global Constraints

- Service: `GET https://api.opentransportdata.swiss/formation/v2/formations_vehicle_based?evu=<EVU>&operationDate=YYYY-MM-DD&trainNumber=<n>`, header `Authorization: Bearer <key>`, key from env `OTD_FORMATION_KEY` (config struct in `cmd/lemanlive/main.go`, loaded like the others). The key is never logged, never put in an error string, never committed. Tests use `httptest` servers and recorded JSON; no test calls the real service.
- Limits: 50 requests/minute and 20,000/day. The client enforces 40/minute and 15,000/day (day = Europe/Zurich calendar day); over budget it answers "unavailable" without calling.
- Operators (EVU codes): SBBP, BLSP, SOB, THURBO, TPF, RhB, ZB, MBC, OeBB, TRN, VDBB, SZU. A trip maps to an EVU through its GTFS agency; build the table from `cache/ch.zip` `agency.txt` (read it; match by agency name, e.g. "Schweizerische Bundesbahnen SBB" -> SBBP) and hard-code it by agency id with the name in a comment. Trips of other agencies, non-rail modes, and trips without a numeric train number are never looked up.
- Train number: GTFS `trips.txt` `trip_short_name`. The snapshot does not keep it today; add it to the trip record, bump `CacheVersion`, and confirm on the real feed (count of rail trips with a numeric short name per mapped agency; put the numbers in the report). If `trip_short_name` is not the train number in this feed, stop and report what is.
- Response shape (recorded samples are in `/tmp/claude-1000/-home-yewolf-workspace-perso-lemanlive/419f932a-0224-44f7-9613-6904fc1c1c01/scratchpad/formation/formations_vehicle_based-{710,2518,96243}.json`; copy trimmed versions into `internal/formation/testdata/`): `formations[].formationVehicles[]` each with `position` (1 = one end), `vehicleIdentifier.typeCodeName`, `vehicleProperties.{length, number1class, number2class, numberRestaurantSpace, closed, fromStop.uic, toStop.uic}`. A train can carry portions that join or leave on the way: a vehicle belongs to the train between its `fromStop` and `toStop`.
- Server cache, in memory only: a found formation is kept 30 minutes; "not found" (404 or empty) 6 hours; an upstream error or timeout 2 minutes. Concurrent requests for the same train share one upstream call. Upstream timeout 8 s. At most 2,000 entries (drop oldest).
- API: `GET /api/trips/{id}/formation` -> 200 `{ "cars": [{ "length": 26.8, "type": "Bt(2E)Fam", "first": 0, "second": 59, "restaurant": false, "closed": false }], "length": 201.4, "source": "SBB formation data" }`, cars ordered from the front of the train in its direction of travel on the current leg, containing only vehicles on the train at the current leg (by `fromStop`/`toStop` against the trip's stop sequence and the server clock). 404 when the feature is off, the trip is not eligible, or nothing is known. `Cache-Control: no-store`. Which end is the front: `position` counts from one end of the consist; decide from the sector letters / the service's documentation in the samples if possible, otherwise keep position order and say in the report that the front/back order is unverified.
- Frontend: request a formation only for a rail vehicle that is (a) selected, or (b) drawn at the models level (zoom >= `MODELS_ZOOM`) inside the viewport. At most 4 requests in flight, each trip asked at most once per 10 minutes (404s too). The result overrides that vehicle's `Dims`: `cars` = number of cars, `carLength` = mean car length, same gap as today. No per-car lengths. Applying it must not reallocate per frame (the render loop in `vehicles.ts`/`live.ts` is allocation-free; keep it so).
- Panel (`TripPanel.svelte`): one line "8 cars · 201 m" and under it a plain strip of the cars in order (rectangles in the vehicle colour's ink-on-paper style, a small "1" or "2" for class, a mark for restaurant; closed cars dimmed), with a text alternative for screen readers. No pills, no dots, square corners, tokens from `app.css` only. Nothing is shown when there is no formation. Credit line in the feeds/attribution area only if the licence requires one (opentransportdata.swiss terms: source attribution) — add "Train formations: opentransportdata.swiss" where the other data credits are.
- The service worker must keep bypassing `/api/` (it already does; do not add a cache).
- Commit after each task; messages end with the line `Claude-Session: https://claude.ai/code/session_01TrgPsccma7Qwga1M1GwdGq`. Never push. Never read or print `.env` (the binary loads it itself).

## Review Focus

- The key leaking into logs, errors, the API response or test fixtures.
- A burst of 300 trains at zoom 16 in a big station: request budget respected, no retry storm on 404 or 429.
- A train whose formation changes mid-journey (portion detached): car count changes at that stop, not before.
- Upstream down or slow: the trip detail and the map are unaffected; nothing blocks.
- A midnight-crossing trip: `operationDate` is the service day of the trip, not today's date.

---

### Task 1: Train number in the snapshot and the EVU table

**Files:** `internal/gtfs/*` (trip parsing), `internal/timetable/{types,build,store}.go` and their tests, new `internal/formation/evu.go` + test.

- [ ] Tests first: a GTFS fixture trip with `trip_short_name` ends up with that number in the snapshot and survives the gob round trip; `EVU(agencyID, mode) (string, bool)` for a mapped agency, an unmapped one, and a non-rail mode.
- [ ] Implement; bump `CacheVersion`; `go test ./...`; rebuild the real snapshot once (`make build`, start the server with a free port via `LEMANLIVE_ADDR`, wait for ready, stop it by PID) and report the per-agency counts. Commit.

### Task 2: Formation client and endpoint

**Files:** new `internal/formation/{client.go,client_test.go,testdata/}`, `internal/api/{api.go,types.go}` + tests, `cmd/lemanlive/main.go`, `README.md` (env var).

**Interfaces — produces:**
- `type Car struct { Length float64; Type string; First, Second int; Restaurant, Closed bool; FromUIC, ToUIC int }`
- `type Client` with `New(key string, opts ...Option) *Client` (base URL, HTTP client and clock injectable), `Lookup(ctx, evu string, number int, day time.Time) ([]Car, error)` and sentinel errors `ErrUnavailable` (off, over budget, upstream failure) and `ErrNotFound`.
- `func OnLeg(cars []Car, stopUICs []int, leg int) []Car` — the cars on the train while running from stop `leg` to `leg+1`.

- [ ] Tests first: parse each recorded sample (car count and total length asserted against the file); cache hit does not call upstream; 404 cached as not found; 500 cached 2 minutes then retried; concurrent lookups make one call; minute and day budgets; the Authorization header is sent and the key appears in no returned error (assert on `err.Error()`); `OnLeg` with a portion that leaves mid-journey; the endpoint: 404 without a client, 404 for a bus, 200 with the documented JSON for an eligible trip, `Cache-Control: no-store`, service day used for a trip that started before midnight.
- [ ] Implement; `go test ./...`; regenerate `web/src/lib/api-types.ts` if the project generates it from OpenAPI (see `gen:api`). Commit.

### Task 3: Frontend

**Files:** new `web/src/lib/formation.ts` + test, `web/src/lib/{live.ts,vehicles.ts,chain.ts,detail.ts}` as needed, `web/src/TripPanel.svelte`, `web/src/App.svelte`, `web/e2e/formation.spec.ts`.

**Interfaces — produces:**
- `class Formations { constructor(fetcher, clock); want(tripId: string): void; get(tripId: string): Formation | undefined; onchange: () => void }` with the limits above (4 in flight, 10 minute memory, 404 remembered).
- `dimsFrom(f: Formation, fallback: Dims): Dims`.

- [ ] Tests first: `Formations` (in-flight cap, no repeat within 10 minutes, 404 remembered, a rejected fetch frees its slot and is retried after the window); `dimsFrom` (8 cars totalling 201.4 m -> cars 8, carLength 25.175; zero cars -> fallback).
- [ ] Wire it: who calls `want` (selected trip; rail vehicles in view at the models level, checked at most twice a second, not per frame), where the override is stored so the render loop reads it without allocating, and the panel line and strip.
- [ ] e2e with the endpoint stubbed by `page.route`: a selected train shows "8 cars · 201 m" and eight rectangles; at the models level the debug hook reports 8 cars for that train and the category default for a train whose stub answers 404; a bus is never requested (count the route hits). One `E2E_SHOTS=1`-gated screenshot of the panel and of the train at zoom 17.
- [ ] `pnpm -C web test`, `check`, whole e2e suite, `go test ./...`. Commit.
