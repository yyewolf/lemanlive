# LemanLive Core (Swiss feed, live dots) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Go server that imports the Swiss national timetable, applies live delays, and serves a web map on which every running vehicle moves as a glowing dot.

**Architecture:** The importer streams the GTFS zip into an in-memory snapshot of the trips running yesterday, today and tomorrow. The Huma API sends the trajectories in view once; the browser interpolates positions every frame; an SSE stream pushes delay changes. No database.

**Tech Stack:** Go 1.27, Huma v2.41 (`humago` adapter on `net/http`, `huma/v2/sse`), `gtfs-realtime-bindings/golang/gtfs`, `gopkg.in/yaml.v3`. Frontend: pnpm, Vite, TypeScript, Svelte 5, MapLibre GL, deck.gl, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md`. This plan covers its build-order steps 1 and 2. Steps 3 to 7 (track graph, French feeds and duplicates, 3D and satellite, PWA, more feeds) each get their own plan afterwards.

## Global Constraints

- Go module name: `lemanlive`. Go code under `cmd/` and `internal/`, frontend under `web/`.
- No database. No holding `stop_times.txt` (3.7 GB unzipped) or the zip in memory; import peak RSS under 1.5 GB.
- All times are computed in `Europe/Zurich`. Service-day midnight is defined as local noon minus 12 hours (GTFS rule), so it is correct on DST days.
- Trip id everywhere: `<feed>:<YYYYMMDD service day>:<gtfs trip_id>`.
- A failing or malformed feed, row or real-time response is logged and counted, never fatal.
- UI wording for any position: "estimated position". Never "GPS" or "live position".
- Level of detail by zoom: below 9 rail only; 9 up to 11 also tram, metro, boat, funicular, cable car; 11 and above everything.
- `/api/trips` window: trips active between now and now + 600 s; box padded 20 %.
- Swiss real-time poll every 30 s; a feed with no good response for 5 min is stale.
- Logging with `log/slog`. Errors wrapped with `%w`.
- Each task ends with a commit on branch `core` (repo is created in Task 1).

## Verified facts about the Swiss feed (checked 2026-12-02)

- URL `https://data.opentransportdata.swiss/dataset/timetable-2026-gtfs2020/permalink` redirects to a 278 MB zip; GET only (HEAD returns 403), no key. The timetable year changes on 2026-12-13; `timetable-2027-gtfs2020` already exists. The URL lives in `feeds.yaml`.
- Files: agency, routes, trips, stops, calendar, calendar_dates, transfers, feed_info, frequencies, stop_times. **No `shapes.txt`.** No `route_color`.
- Files start with a UTF-8 BOM; every field is quoted.
- `routes.txt`: `route_id,agency_id,route_short_name,route_long_name,route_desc,route_type` with extended route types (e.g. `109`) and the category in `route_desc` (`S`, `IC`, `IR`, `RE`, `R`, `T`, `B`, ...).
- `stops.txt` has platforms with `parent_station`; stop ids look like `ch:1:sloid:88776:1:3`.
- Real-time (tested with the owner's key, which is in the git-ignored `.env` as `OTD_API_KEY`): `GET https://api.opentransportdata.swiss/la/gtfs-rt` with `Authorization: Bearer <key>` answers 302 to a signed `largeapi.opentransportdata.swiss` URL; following it gives 4.9 MB of `application/x-protobuf`. The first response carries `X-Ratelimit-Limit: 5` with remaining and reset headers, so the limit is 5 requests per window (window length to be read from the reset header; 30 s polling is 2 per minute). The HTTP client must follow the redirect and must not forward the Authorization header to the other host.
- Real-time trip ids equal static `trip_id` (e.g. `.ojp-91-71A.1.TA.236.j26`), `start_date` is present, and the feed version (`20261128`) equals static `feed_info.feed_version`. Real-time `stop_id`s are bare numbers (e.g. `8775752`) while static stop_times use platform ids (`ch:1:sloid:...`); static `stops.txt` has `original_stop_id` and `didok` columns to bridge them.
- Huma: `sse.Register(api, huma.Operation, map[string]any{eventName: Type{}}, func(ctx context.Context, in *In, send sse.Sender))`.

## Review Focus

1. A trip with times past 24:00 from yesterday's service (e.g. departs 23:50, arrives 25:10) must still be on the map at 00:30 today. Test in Task 3.
2. Start-up with the feed unreachable: with a cached snapshot the server serves it; without one it starts, serves an empty map and `/api/status` says why. Test in Task 4.
3. The real-time endpoint answers 401, HTML, truncated protobuf, or hangs: the feed turns stale, delays stay as last known, nothing crashes or blocks. Test in Task 7.
4. Rows with missing or zero coordinates, unknown stop ids, a single-stop trip, or non-increasing times: that trip is skipped and counted, the import continues. Test in Task 3.
5. A browser tab that slept for hours, or lost the network: on wake it refetches rather than animating stale trips, and dots fade after 60 s without server contact. Test in Task 10.

## File Structure

```
cmd/lemanlive/main.go            wiring: config, store, scheduler, pollers, HTTP
feeds.yaml                       feed list
internal/position/               position model (pure)
internal/gtfs/                   CSV streaming, time and calendar parsing (pure)
internal/timetable/              Snapshot types, feed build, polyline, cache, store
internal/index/                  box + time query over a snapshot
internal/realtime/               GTFS-RT poller, delay store, diff
internal/api/                    Huma operations, SSE hub
testdata/position_vectors.json   vectors shared by Go and TypeScript
testdata/feed-mini/              tiny GTFS fixture (unzipped; tests zip it)
web/                             Vite app; web/embed.go embeds web/dist
```

---

### Task 1: Repository and position model

**Files:**
- Create: `go.mod`, `.gitignore`, `Makefile`, `README.md`, `internal/position/position.go`, `internal/position/position_test.go`, `testdata/position_vectors.json`

**Interfaces:**
- Produces:

```go
package position

// Timing is one stop with delays already applied. Seconds from service-day midnight.
type Timing struct {
    Arr, Dep int32
    Dist     float64 // metres along the path
}

// Ease maps linear progress 0..1 to eased progress: 3t²-2t³.
func Ease(t float64) float64

// DistanceAt returns metres along the path at time now.
// ok is false before the first Dep or after the last Arr.
// Dwelling (Arr <= now <= Dep) holds at the stop's Dist.
func DistanceAt(stops []Timing, now float64) (dist float64, ok bool)

// Effective applies per-stop delays to scheduled timings and forces times to
// be non-decreasing (a stop can never be reached before the previous departure).
// delays[i] = {arrDelay, depDelay} in seconds; len(delays) == len(sched).
func Effective(sched []Timing, delays [][2]int32) []Timing
```

- `testdata/position_vectors.json`: `[{"name","stops":[{"arr","dep","dist"}],"now","dist","ok"}]`.

- [ ] **Step 1:** `git init -b core`, `go mod init lemanlive`. `.gitignore` already exists (`/web/node_modules`, `/web/dist/*` except `.gitkeep`, `/cache`, `/bin`, `.env`); `.env` holds the owner's real key and must never be committed or printed. `main.go` (Task 6) loads `.env` when present. `Makefile` targets: `test` (`go test ./...` and `pnpm -C web test`), `build` (`pnpm -C web build` then `go build -o bin/lemanlive ./cmd/lemanlive`), `dev`.
- [ ] **Step 2: Write the vectors and the failing test.** Vectors, with stops A(arr 0, dep 60, dist 0), B(arr 160, dep 190, dist 1000), C(arr 290, dep 290, dist 3000):

| name | now | dist | ok |
|------|-----|------|----|
| before start | 59 | 0 | false |
| at departure | 60 | 0 | true |
| quarter of leg | 85 | 156.25 | true |
| mid leg | 110 | 500 | true |
| dwelling | 175 | 1000 | true |
| mid second leg | 240 | 2000 | true |
| at end | 290 | 3000 | true |
| after end | 291 | 3000 | false |

`TestDistanceAtVectors` loads the JSON and asserts within 0.01. `TestEffective`: a +120 s delay at B's arrival with 0 at C yields C.Arr >= B.Dep (clamped), and delays `{0,0}` return the input unchanged.

- [ ] **Step 3:** Run `go test ./internal/position/` — expect FAIL (undefined).
- [ ] **Step 4:** Implement the three functions.
- [ ] **Step 5:** Run `go test ./internal/position/` — expect PASS.
- [ ] **Step 6:** Commit `feat: position model with shared test vectors`.

### Task 2: GTFS primitives

**Files:**
- Create: `internal/gtfs/csv.go`, `internal/gtfs/time.go`, `internal/gtfs/calendar.go`, `internal/gtfs/mode.go`, tests beside each

**Interfaces:**
- Produces:

```go
package gtfs

// ReadCSV streams r (BOM tolerated), calling fn per row with a column-name
// lookup. The row's backing memory is reused between calls. Rows with the
// wrong field count are skipped and counted in the returned skipped total.
func ReadCSV(r io.Reader, fn func(row Row) error) (skipped int, err error)
type Row interface{ Get(col string) string }

// ParseTime parses "HH:MM:SS" with HH up to 99 into seconds. ok false if malformed.
func ParseTime(s string) (sec int32, ok bool)

type Day int32 // YYYYMMDD
func DayOf(t time.Time, loc *time.Location) Day
func (d Day) Midnight(loc *time.Location) time.Time // local noon minus 12h
func (d Day) Add(n int) Day

// Calendar answers which service ids run on a day.
type Calendar struct{ /* ... */ }
func (c *Calendar) AddCalendarRow(Row)      // calendar.txt
func (c *Calendar) AddCalendarDateRow(Row)  // calendar_dates.txt, exception_type 1 add / 2 remove
func (c *Calendar) Active(serviceID string, d Day) bool

type Mode uint8
const ( ModeRail Mode = iota; ModeTram; ModeMetro; ModeBus; ModeBoat; ModeFunicular; ModeCableCar )
// ModeOf maps basic and extended route_type. ok false for types not drawn.
func ModeOf(routeType int) (Mode, bool)
```

- `ModeOf` table: 2, 100–199 rail; 0, 900–999 tram; 1, 400–499 metro; 3, 11, 200–299, 700–899 bus; 4, 1000–1199 boat; 7, 1400–1499 funicular; 5, 6, 12, 1300–1399 cable car; anything else (taxi 1500+, 1700) not drawn.
- `Calendar.AddCalendarDateRow` is called for 266 MB of rows; it stores only days within a `[from, to]` range given to `NewCalendar(from, to Day)`.

- [ ] **Step 1: Failing tests.** `TestReadCSV_BOMAndQuotes` (the three header lines listed under Verified facts parse; a short row is skipped and counted). `TestParseTime` (`"05:32:00"`→19920, `"25:10:00"`→90600, `"5:3"`→not ok). `TestMidnight_DST`: `Day(20261202).Midnight(zurich)` is 2026-12-01T23:00:00Z; `Day(20270328).Midnight(zurich)` is 2027-03-27T22:00:00Z (noon that day is CEST, minus 12 h) and `Day(20271031).Midnight(zurich)` is 2027-10-30T23:00:00Z (noon is CET). `TestCalendar` (weekday pattern inside range; add and remove exceptions; day outside range false). `TestModeOf` (109→rail, 900→tram, 700→bus, 1000→boat, 1400→funicular, 1300→cable car, 1501→not ok).
- [ ] **Step 2:** Run `go test ./internal/gtfs/` — FAIL.
- [ ] **Step 3:** Implement. `ReadCSV` uses `encoding/csv` with `ReuseRecord`; if Task 3's benchmark misses its target, replace the inner loop with a hand-rolled quoted-field splitter behind the same signature.
- [ ] **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat: gtfs csv, time, calendar and mode primitives`.

### Task 3: Feed build

**Files:**
- Create: `internal/timetable/types.go`, `internal/timetable/build.go`, `internal/timetable/polyline.go`, `internal/timetable/geo.go`, tests, `testdata/feed-mini/*.txt`

**Interfaces:**
- Consumes: `gtfs.*` from Task 2, `position.Timing`.
- Produces:

```go
package timetable

type Stop struct { ID, Name string; Lat, Lon float64 }

type StopTime struct {
    Stop     uint32  // index into Snapshot.Stops
    Arr, Dep int32   // seconds from service-day midnight
    Dist     float32 // metres along Path
}

type Trip struct {
    ID         string   // "<feed>:<day>:<gtfs trip_id>"
    Feed       string
    GTFSTripID string
    Day        gtfs.Day
    Line       string   // route_short_name
    Category   string   // route_desc, e.g. "IC", "S", "T"
    Headsign   string
    Operator   string   // agency_name
    Color      string   // "#rrggbb" from route_color, or "" (frontend picks by mode)
    Mode       gtfs.Mode
    Stops      []StopTime
    Path       [][2]float64 // [lon, lat]; one point per stop in this plan
    Start, End int64        // unix seconds, scheduled first Dep and last Arr
    BBox       [4]float64   // minLon, minLat, maxLon, maxLat
}

type FeedInfo struct {
    ID, Name, Attribution string
    Version   string    // feed_info.feed_version
    Built     time.Time
    Trips     int
    Skipped   map[string]int // reason -> count
}

type FeedData struct { Info FeedInfo; Stops []Stop; Trips []Trip }
type Snapshot struct { Built time.Time; Feeds []FeedInfo; Stops []Stop; Trips []Trip
    ByID map[string]int } // trip id -> index

// BuildFeed reads the GTFS zip at zipPath and returns the trips whose service
// runs on any of days.
func BuildFeed(cfg FeedConfig, zipPath string, days []gtfs.Day, loc *time.Location) (*FeedData, error)
// Assemble merges feeds, re-indexing stops, sorting trips by Start.
func Assemble(feeds []*FeedData, now time.Time) *Snapshot

func EncodePolyline(path [][2]float64) string // Google polyline, precision 5
func Haversine(a, b [2]float64) float64       // metres
```

- Build order inside `BuildFeed` (each file opened from the zip as a stream): agency → routes (drop routes whose `ModeOf` is not ok) → calendar, calendar_dates (range = min..max of days) → trips (keep those active on any day; one `Trip` per trip-day pair) → stops (resolve `parent_station` is not needed; platforms have their own coordinates) → frequencies → stop_times (single pass, rows for kept trips only) → compute `Path`, `Dist` (cumulative haversine), `Start`, `End`, `BBox`.
- Frequencies: a trip listed in `frequencies.txt` is replaced by one copy per departure from `start_time` to before `end_time` every `headway_secs`, times shifted, id suffixed `#<n>`.
- Skip reasons (keys of `Skipped`): `unknown_stop`, `bad_coords` (missing, 0/0, or outside lat 30..65, lon -15..35), `bad_time`, `single_stop`, `time_goes_back`, `mode_not_drawn`.
- Fixture `testdata/feed-mini/`: 2 agencies, 4 routes (types 109, 900, 700, 1501), 6 stops around Geneva (Genève, Lancy-Pont-Rouge, Annemasse, plus one with empty coords), services `WD` (Mon–Fri) and `X` (calendar_dates only), and trips: `t_rail` (3 stops 08:00–08:20 WD), `t_night` (23:50–25:10 WD), `t_tram_freq` (frequencies 10:00–10:30 every 600 s), `t_bad_stop` (uses the stop without coords), `t_single` (one stop), `t_back` (times decrease), `t_taxi` (type 1501), `t_x` (service X added on 2026-12-05 only). Files carry a BOM and quoted fields like the real feed. A test helper zips the directory into `t.TempDir()`.

- [ ] **Step 1: Failing tests** (days = 2026-12-01, 02, 03, all weekdays):
  - `TestBuildFeed_Basics`: `t_rail` appears 3 times with ids `ch:20261201:t_rail` etc.; `Line`, `Category`, `Operator`, `Mode` as in fixture; `Stops[2].Dist` equals summed haversine within 1 m; `Start` equals `Day.Midnight + 08:00`.
  - `TestBuildFeed_PastMidnight` (Review Focus 1): `ch:20261201:t_night` has `End` = 2026-12-02 01:10 local, so it overlaps 00:30 on 2026-12-02.
  - `TestBuildFeed_Frequencies`: 3 copies per day with ids ending `#0`, `#1`, `#2`, first departures 10:00, 10:10, 10:20.
  - `TestBuildFeed_Skips` (Review Focus 4): `Skipped` = `bad_coords`:3, `single_stop`:3, `time_goes_back`:3, `mode_not_drawn`:1 (route level); none of those trips present; no error.
  - `TestBuildFeed_CalendarDates`: `t_x` absent for these days, present when days include 2026-12-05.
  - `TestEncodePolyline`: `[[-120.2,38.5],[-120.95,40.7],[-126.453,43.252]]` → `_p~iF~ps|U_ulLnnqC_mqNvxq`@`.
  - `TestAssemble`: trips sorted by `Start`; `ByID` resolves; stop indexes valid after merging two `FeedData`.
- [ ] **Step 2:** Run `go test ./internal/timetable/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run — PASS.
- [ ] **Step 5: Real-feed check.** Add `cmd/lemanlive` subcommand-free helper test `TestBuildFeed_Real` guarded by env `LEMANLIVE_REAL_ZIP=<path>`; it logs duration, trip count, skip counts and `runtime.MemStats.Sys`. Download the feed once to `cache/` and run it. Expected: completes in under 4 minutes, peak under 1.5 GB, more than 100 000 trips, skips under 1 % of trips. If time is over, apply the Task 2 fallback splitter. Record the numbers in the commit message.
- [ ] **Step 6:** Commit `feat: build trips from a gtfs feed`.

### Task 4: Config, download, cache and store

**Files:**
- Create: `feeds.yaml`, `internal/timetable/config.go`, `internal/timetable/download.go`, `internal/timetable/store.go`, tests

**Interfaces:**
- Produces:

```go
type FeedConfig struct {
    ID          string `yaml:"id"`
    Name        string `yaml:"name"`
    StaticURL   string `yaml:"static_url"`
    RealtimeURL string `yaml:"realtime_url"`
    AuthHeader  string `yaml:"auth_header"`   // header name, e.g. "Authorization"
    AuthPrefix  string `yaml:"auth_prefix"`   // e.g. "Bearer "
    AuthEnv     string `yaml:"auth_env"`      // env var holding the key
    PollSeconds int    `yaml:"poll_seconds"`
    Attribution string `yaml:"attribution"`
}
func LoadConfig(path string) ([]FeedConfig, error)

// Download GETs url into dir/<id>.zip unless the remote file is unchanged
// (compared by final redirected URL, which carries the dated file name, and
// ETag when present). Returns the path and whether it changed.
func Download(ctx context.Context, cfg FeedConfig, dir string) (path string, changed bool, err error)

type Store struct{ /* atomic.Pointer[Snapshot] */ }
func NewStore(cacheDir string) *Store
func (s *Store) Snapshot() *Snapshot            // never nil; empty snapshot before first load
func (s *Store) LoadCache() error               // cacheDir/snapshot.gob
func (s *Store) Rebuild(ctx context.Context, cfgs []FeedConfig, now time.Time) error
func (s *Store) Run(ctx context.Context, cfgs []FeedConfig) // start-up load + schedule
func (s *Store) OnSwap(fn func(*Snapshot))       // called after each swap
func (s *Store) LastError() (string, time.Time)
```

- `feeds.yaml` has one feed: id `ch`, the 2026 permalink, realtime `https://api.opentransportdata.swiss/la/gtfs-rt`, `auth_env: OTD_API_KEY`, `poll_seconds: 30`, attribution `Data: opentransportdata.swiss`. A comment notes switching to `timetable-2027-gtfs2020` on 2026-12-13.
- `Run`: `LoadCache`; if the cache is missing or its newest service day is before today, `Rebuild` now; then rebuild daily at 03:30 Europe/Zurich and check `Download` hourly, rebuilding when changed. A failed rebuild keeps the current snapshot and records `LastError`.
- `Rebuild` writes `snapshot.gob.tmp` then renames; the swap happens after the file is complete.
- Env: `LEMANLIVE_CACHE` (default `./cache`), `LEMANLIVE_FEEDS` (default `./feeds.yaml`), `LEMANLIVE_ADDR` (default `:8080`).

- [ ] **Step 1: Failing tests.** `TestLoadConfig`. `TestDownload_Unchanged` (httptest server with a redirect to a dated name; second call returns changed=false and makes no body GET beyond what is needed). `TestStore_RebuildAndCache` (serve the zipped fixture; after `Rebuild`, a fresh `Store` with the same dir returns the same trip count from `LoadCache`). `TestStore_FeedDownWithCache` and `TestStore_FeedDownNoCache` (Review Focus 2: server returns 500; with cache the snapshot is served and `LastError` is set; without cache `Snapshot()` is empty, non-nil, `LastError` set, `Run` does not exit). `TestStore_SwapIsAtomic` (readers during `Rebuild` only ever see the old or the new trip count; run with `-race`).
- [ ] **Step 2:** Run `go test -race ./internal/timetable/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat: feed config, download, snapshot cache and store`.

### Task 5: Box and time index

**Files:**
- Create: `internal/index/index.go`, `internal/index/index_test.go`

**Interfaces:**
- Consumes: `timetable.Snapshot`, `gtfs.Mode`.
- Produces:

```go
package index

type Box struct{ MinLon, MinLat, MaxLon, MaxLat float64 }
func (b Box) Pad(frac float64) Box
func ParseBox(s string) (Box, error) // "minLon,minLat,maxLon,maxLat"

func ModesForZoom(zoom float64) func(gtfs.Mode) bool

type Index struct{ /* built once per snapshot */ }
func New(s *timetable.Snapshot) *Index
// Query returns indexes into s.Trips of trips with a path segment crossing box,
// an allowed mode, Start <= to and End+maxDelay >= from. maxDelay is 3600 s.
func (ix *Index) Query(box Box, from, to int64, mode func(gtfs.Mode) bool) []int
// StartingBetween returns trips with Start in (a, b].
func (ix *Index) StartingBetween(a, b int64) []int
```

- [ ] **Step 1: Failing tests** on a hand-made snapshot: a trip whose segment crosses the box with no stop inside is returned; a trip whose bbox overlaps but whose path does not cross is not; time window edges inclusive as specified; `ModesForZoom(8.9)` rail only, `(9)` adds tram, metro, boat, funicular, cable car, `(11)` adds bus; `ParseBox` rejects 3 numbers, min > max, and out-of-range values. `BenchmarkQuery` on 300 000 synthetic trips: country-wide box under 20 ms, city box under 2 ms.
- [ ] **Step 2:** Run `go test ./internal/index/` — FAIL.
- [ ] **Step 3:** Implement (structure is the implementer's choice; a 0.25° grid over trip bboxes plus a segment test meets the benchmark).
- [ ] **Step 4:** Run tests and `go test -bench Query ./internal/index/` — PASS and within targets.
- [ ] **Step 5:** Commit `feat: box and time index`.

### Task 6: HTTP API

**Files:**
- Create: `internal/api/api.go`, `internal/api/types.go`, `internal/api/trips.go`, `internal/api/status.go`, `internal/api/api_test.go`, `cmd/lemanlive/main.go`, `web/embed.go`, `web/dist/.gitkeep`

**Interfaces:**
- Consumes: `Store`, `index.Index`, `position`, and from Task 7 the interface below (Task 6 ships a no-op implementation so it stands alone).
- Produces:

```go
package api

// Delays is implemented by realtime.Store (Task 7).
type Delays interface {
    For(tripID string) (delays [][2]int32, cancelled bool, ok bool) // per stop {arr, dep}
    FeedStatus(feed string) (lastOK time.Time, enabled bool)
}

type TripDTO struct {
    ID        string     `json:"id"`
    Line      string     `json:"line"`
    Category  string     `json:"category"`
    Mode      string     `json:"mode"`      // rail|tram|metro|bus|boat|funicular|cablecar
    Color     string     `json:"color,omitempty"`
    Operator  string     `json:"operator"`
    Headsign  string     `json:"headsign"`
    Path      string     `json:"path"`      // encoded polyline, precision 5
    T0        int64      `json:"t0"`        // unix seconds of service-day midnight
    Stops     [][3]float64 `json:"stops"`   // per stop: arr, dep (s after t0, scheduled), dist (m)
    Delays    [][2]int32 `json:"delays,omitempty"` // per stop: arr, dep delay (s)
    Cancelled bool       `json:"cancelled,omitempty"`
}
type TripsResponse struct { Now float64 `json:"now"`; Trips []TripDTO `json:"trips"` } // now: unix seconds, ms precision

type StopDetail struct { Name string; Arr, Dep int64; ArrDelay, DepDelay int32 } // json lower-case
type TripDetail struct { TripDTO; StopList []StopDetail `json:"stopList"`
    Position *[2]float64 `json:"position,omitempty"`; PositionNote string `json:"positionNote"` } // "estimated position"

type FeedStatus struct { ID, Name, Attribution, Version string; Built time.Time; Trips int
    Realtime string // "live" | "stale" | "off"
    RealtimeAge float64; Skipped map[string]int; Error string }
type StatusResponse struct { Now float64; Feeds []FeedStatus }

func New(store *timetable.Store, delays Delays, clock func() time.Time) *API
func (a *API) Register(api huma.API)   // all operations below
func (a *API) Handler() http.Handler   // humago on a ServeMux + embedded frontend at "/"
```

- Operations: `GET /api/trips?bbox=&zoom=` (bbox required; zoom 0..22 default 12; invalid → Huma 422), `GET /api/trips/{id}` (404 when unknown), `GET /api/status`, `GET /healthz` (200 `ok` once `Run` has finished its start-up load, 503 before). JSON responses gzip-compressed when accepted. The index is rebuilt through `store.OnSwap`.
- `web/embed.go`: `//go:embed all:dist` exporting `var Dist embed.FS`; unknown non-API paths fall back to `index.html`.
- `main.go`: env config, `signal.NotifyContext`, `Store.Run` in a goroutine, HTTP server with graceful shutdown (10 s).

- [ ] **Step 1: Failing tests** with `humatest` over a store loaded from the fixture and a fixed clock (2026-12-02 08:10 Zurich): `/api/trips` for a Geneva box at zoom 12 contains `ch:20261202:t_rail` with `t0` = that day's midnight, 3 stops, `path` equal to `EncodePolyline` of its stops; the same box at zoom 8 omits the tram; a box over Zürich returns none; clock 00:30 returns `ch:20261201:t_night`; missing bbox → 422; `/api/trips/{id}` returns stop names and `positionNote == "estimated position"` and a position between the first two stops; unknown id → 404; `/api/status` lists feed `ch` with `realtime == "off"` under the no-op delays; `/healthz` 503 before load and 200 after; `GET /` serves `index.html` from a test FS.
- [ ] **Step 2:** Run `go test ./internal/api/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run — PASS. Then `go run ./cmd/lemanlive` against the real feed and `curl 'localhost:8080/api/trips?bbox=6.0,46.1,6.4,46.3&zoom=12' | jq '.trips|length'` — expect a number above 50 during the day.
- [ ] **Step 5:** Write `README.md`: what it is, `make dev`, env vars, where to get `OTD_API_KEY`, data attributions.
- [ ] **Step 6:** Commit `feat: huma api for trips, detail and status`.

### Task 7: Real-time delays

**Files:**
- Create: `internal/realtime/store.go`, `internal/realtime/poller.go`, `internal/realtime/apply.go`, tests, `internal/realtime/testdata/*.pb` (generated by a test helper from Go structs)
- Modify: `cmd/lemanlive/main.go` (start pollers, pass the store as `api.Delays`)

**Interfaces:**
- Consumes: `timetable.Store`, `timetable.FeedConfig`.
- Produces:

```go
package realtime

type Change struct {
    TripID    string
    Delays    [][2]int32 // full per-stop array after the change
    Cancelled bool
}

type Store struct{ /* ... */ }
func NewStore(tt *timetable.Store, clock func() time.Time) *Store
// Apply replaces feed's state with msg and returns what changed since last time.
func (s *Store) Apply(feed string, msg *gtfs.FeedMessage) (changes []Change, unmatched int)
func (s *Store) For(tripID string) ([][2]int32, bool, bool)
func (s *Store) FeedStatus(feed string) (time.Time, bool)
func (s *Store) Subscribe(fn func(feed string, changes []Change)) // called after each Apply with changes

// Poll runs until ctx ends. One GET per cfg.PollSeconds, 20 s timeout, body capped at 64 MB.
func Poll(ctx context.Context, cfg timetable.FeedConfig, key string, s *Store)
```

- Matching: `trip_update.trip.trip_id` plus `start_date` → `<feed>:<start_date>:<trip_id>`; without `start_date`, try today then yesterday and take the one whose scheduled span contains now ± 2 h.
- Stop updates are matched by `stop_sequence` when present, else `stop_id`. Expansion to the per-stop array: a reported delay applies from that stop until the next reported stop; stops before the first report get 0; `arrival.delay` missing takes `departure.delay` and the reverse. `schedule_relationship` CANCELED on the trip → `Cancelled`; SKIPPED stops are ignored in this plan.
- A trip that was in the previous message and is absent from the new one keeps its last delays (the Swiss feed drops trips only when they end).
- On snapshot swap, state for trip ids no longer in the snapshot is discarded.
- No key in env → the poller is not started and `FeedStatus` reports `enabled == false` (status `off`). Good response older than 5 min → `stale`.
- Stop matching for the Swiss feed: by `stop_sequence` when present; otherwise the real-time `stop_id` is compared with the static stop's `didok` number, which `BuildFeed` must therefore keep (add `Didok string` to `timetable.Stop` in this task, with a test). A stop update that matches nothing is counted in `unmatched` and ignored.
- The poller reads `X-Ratelimit-Remaining` and `X-Ratelimit-Reset`; when remaining is 0 it waits until the reset time instead of polling. A 429 is treated like any failed poll.
- The HTTP client follows the 302 and strips `Authorization` on the cross-host hop (Go's client does this by default; a test pins it).

- [ ] **Step 1: Failing tests.** `TestApply_Expand` (reports at stop 2 `+120` and stop 4 `+30` over 5 stops → `[[0,0],[120,120],[120,120],[30,30],[30,30]]`). `TestApply_Diff` (same message twice → second returns no changes; a changed delay returns exactly that trip). `TestApply_Cancel`. `TestApply_Unmatched` (unknown trip id counted, no panic). `TestApply_NoStartDate`. `TestApply_SnapshotSwapDropsOldTrips`. `TestPoll_BadResponses` (Review Focus 3; httptest handler cycling 401, an HTML body, a truncated protobuf, and a handler that sleeps past the timeout: `Poll` keeps running, earlier delays remain, `FeedStatus` time does not advance, and with a clock moved 5 min on the API reports `stale`). `TestPoll_SendsAuthHeader` (Bearer header on the first host, absent on the redirected host). `TestPoll_RateLimit` (remaining 0 with a reset 90 s ahead → no request before the reset). `TestApply_StopIDByDidok`.
- [ ] **Step 2:** Run `go test -race ./internal/realtime/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run — PASS. With the key from `.env`, run the server and confirm `/api/status` shows `live` and `unmatched` under 5 % of updates. If far more are unmatched, compare `feed_version` of static and real-time and report before going on.
- [ ] **Step 5:** Commit `feat: gtfs-rt polling, delay store and diffing`.

### Task 8: SSE stream

**Files:**
- Create: `internal/api/hub.go`, `internal/api/stream.go`, `internal/api/stream_test.go`
- Modify: `internal/api/api.go` (register), `cmd/lemanlive/main.go` (wire `realtime.Store.Subscribe` to the hub)

**Interfaces:**
- Consumes: `realtime.Change`, `index.Index`, `TripDTO`.
- Produces: `GET /api/stream?bbox=&zoom=` with events

```go
type DelayEvent  struct { ID string `json:"id"`; Delays [][2]int32 `json:"delays"` }
type CancelEvent struct { ID string `json:"id"` }
type TripEvent   struct { Trip TripDTO `json:"trip"` }
type StatusEvent struct { Feeds []FeedStatus `json:"feeds"` }
type ClockEvent  struct { Now float64 `json:"now"` }
```

registered under names `delay`, `cancel`, `trip`, `status`, `clock`.

- A subscriber receives `delay`/`cancel` only for trips whose `BBox` meets its padded box and whose mode passes its zoom.
- `clock` on connect and every 15 s. `status` on connect and whenever a feed's realtime state changes.
- Every 60 s the hub sends `trip` for trips whose `Start` entered the 600 s window since the last tick (via `Index.StartingBetween`), filtered per subscriber.
- Each subscriber has a buffered channel of 256 events; if it is full the connection is closed (the client reconnects and refetches).
- On snapshot swap all connections are closed for the same reason.

- [ ] **Step 1: Failing tests** with an `httptest.Server` and a fake clock/ticker: connect receives `clock` then `status`; a change inside the box arrives as `delay`, one outside does not; a bus change is not sent to a zoom-8 subscriber; ticking 60 s delivers `trip` for a trip starting 9 min ahead; a subscriber that never reads is disconnected after 256 queued events and the hub does not block; client disconnect removes the subscriber (subscriber count returns to 0); `-race` clean.
- [ ] **Step 2:** Run `go test -race ./internal/api/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run — PASS. `curl -N 'localhost:8080/api/stream?bbox=6.0,46.1,6.4,46.3&zoom=12'` shows `clock` events.
- [ ] **Step 5:** Commit `feat: sse stream of delay changes`.

### Task 9: Frontend shell and position model

**Files:**
- Create: `web/package.json`, `web/vite.config.ts`, `web/tsconfig.json`, `web/index.html`, `web/src/main.ts`, `web/src/App.svelte`, `web/src/lib/position.ts`, `web/src/lib/position.test.ts`, `web/src/lib/polyline.ts`, `web/src/lib/polyline.test.ts`, `web/src/lib/api.ts`, `web/src/lib/api-types.ts` (generated), `web/src/lib/map.ts`, `web/src/app.css`

**Interfaces:**
- Produces:

```ts
// position.ts — same semantics as internal/position
export type Timing = { arr: number; dep: number; dist: number };
export function ease(t: number): number;
export function distanceAt(stops: Timing[], now: number): { dist: number; ok: boolean };
export function effective(sched: Timing[], delays: [number, number][] | undefined): Timing[];

// polyline.ts
export function decodePolyline(s: string): [number, number][]; // [lon, lat]
// PathSampler: cumulative metres along a decoded path; returns position and bearing at a distance.
export function makeSampler(path: [number, number][]): (dist: number) => { lon: number; lat: number; bearing: number };

// api.ts
export function fetchTrips(box: Box, zoom: number, signal?: AbortSignal): Promise<TripsResponse>;
export function fetchStatus(): Promise<StatusResponse>;
export function openStream(box: Box, zoom: number, handlers: StreamHandlers): () => void;

// map.ts
export function createMap(el: HTMLElement): maplibregl.Map;
```

- `api-types.ts` is generated by `pnpm gen:api` (`openapi-typescript` against `/openapi.json` of a running server) and committed.
- Map: MapLibre with OpenFreeMap's dark style (`https://tiles.openfreemap.org/styles/dark`) as the starting point; opening view centre `[6.19, 46.20]`, zoom 11.5, pitch 50, bearing -15; attribution control visible. Restyling, hill shading, 3D buildings and satellite belong to the later 3D plan.
- Vite dev server proxies `/api` to `localhost:8080`; `pnpm build` writes `web/dist`.
- Sampler distances use the same haversine as Go so `dist` values from the server line up with the path.

- [ ] **Step 1:** Scaffold with pnpm (Svelte 5 + TS template), add `maplibre-gl`, `deck.gl` packages needed (`@deck.gl/core`, `@deck.gl/layers`, `@deck.gl/mapbox`), `vitest`, `openapi-typescript`.
- [ ] **Step 2: Failing tests.** `position.test.ts` loads `../../testdata/position_vectors.json` and asserts each vector within 0.01, plus the two `effective` cases from Task 1. `polyline.test.ts`: decoding the Task 3 string returns the three points within 1e-5; the sampler at dist 0, mid and total returns the first point, the midpoint of a two-point path, and the last point, and clamps beyond the ends.
- [ ] **Step 3:** Run `pnpm -C web test` — FAIL.
- [ ] **Step 4:** Implement the libs, the map and an `App.svelte` that shows the full-screen map.
- [ ] **Step 5:** Run `pnpm -C web test` — PASS. `make build && ./bin/lemanlive`, open `http://localhost:8080` — the dark map of the Léman basin shows.
- [ ] **Step 6:** Commit `feat: frontend shell, map and shared position model`.

### Task 10: Live dots

**Files:**
- Create: `web/src/lib/live.ts`, `web/src/lib/live.test.ts`, `web/src/lib/dots.ts`, `web/src/lib/palette.ts`, `web/src/StatusPill.svelte`, `web/e2e/smoke.spec.ts`, `web/playwright.config.ts`, `Dockerfile`
- Modify: `web/src/App.svelte`

**Interfaces:**
- Consumes: everything from Task 9, the API from Tasks 6 and 8.
- Produces:

```ts
// live.ts — framework-free state, testable with fake timers and a fake transport
export type Vehicle = { id: string; lon: number; lat: number; bearing: number;
  mode: Mode; color: string; line: string; alpha: number };
export class Live {
  constructor(transport: Transport, clock: () => number);
  setView(box: Box, zoom: number): void;   // debounced 300 ms; refetch + reopen stream when the view leaves the padded box or crosses zoom 9 or 11
  vehicles(nowMs: number): Vehicle[];      // positions for this frame
  status: Readable<"live" | "timetable" | "reconnecting">;
  wake(): void;                            // call on visibilitychange → visible and on "online"
}
```

- Server clock: `offset = response.now*1000 - clock()` from every trips response and `clock` event; positions use `clock() + offset`.
- On every stream open or reopen, refetch trips (the stream carries only changes).
- Trips are refetched at least every 5 minutes; trips whose effective end is past are dropped.
- `wake()` and any gap of more than 30 s between animation frames trigger an immediate refetch (Review Focus 5). With no server contact for 60 s, `alpha` falls to 0 over 2 s and status is `reconnecting`; it returns after the next good response.
- Status: `reconnecting` as above; else `live` if any feed in the last status is `live`; else `timetable`.
- Cancelled trips are not drawn.
- `dots.ts`: deck.gl `MapboxOverlay` with a `ScatterplotLayer` (radius by mode: rail 7 px, tram/metro 5, boat 6, funicular/cable car 4, bus 3.5; additive-looking glow via a second larger, low-alpha layer) updated each animation frame. Trails are left to the 3D plan.
- `palette.ts`: `color` from the trip when set, else by mode: rail long-distance (category IC, IR, EC, ICE, TGV, RJX, NJ) `#f25c54`, other rail `#ff8c42`, tram `#f7b32b`, metro `#c77dff`, bus `#4cc9f0`, boat `#4895ef`, funicular and cable car `#80ed99`.
- `StatusPill.svelte`: bottom-left pill with a dot and the words `Live`, `Timetable only`, or `Reconnecting…`; click opens a sheet listing each feed's name, realtime state and attribution, and the sentence "Vehicle positions are estimated from timetables and reported delays."
- `Dockerfile`: multi-stage (node build of `web`, Go build, distroless runtime), `EXPOSE 8080`, volume `/cache`.

- [ ] **Step 1: Failing unit tests** (`live.test.ts`, fake transport and timers): a fetched trip yields a vehicle at the sampler position for the vector "mid leg"; a `delay` event of +60 s at stop 2 moves the vehicle back accordingly; a `cancel` event removes it; `setView` inside the padded box does not refetch, outside does once after 300 ms; reopening the stream refetches; `wake()` refetches; 60 s without contact gives `alpha` 0 and `reconnecting`, and a good response restores both; clock offset is applied (transport `now` 10 s ahead shifts positions).
- [ ] **Step 2:** Run `pnpm -C web test` — FAIL.
- [ ] **Step 3:** Implement `live.ts`, `palette.ts`, `dots.ts`, the pill, and wire them in `App.svelte` (map `moveend` → `setView`; `requestAnimationFrame` loop → `vehicles` → layer).
- [ ] **Step 4:** Run `pnpm -C web test` — PASS.
- [ ] **Step 5: Smoke test.** `smoke.spec.ts` starts the Go server with `LEMANLIVE_FEEDS` pointing at a config whose `static_url` is a local file server over the zipped fixture and with a fixed clock env (`LEMANLIVE_FAKE_NOW=2026-12-02T08:10:00+01:00`, honoured only by `main.go` for tests), loads the page, waits for the map canvas, and asserts that `window.__lemanlive.vehicles().length >= 1` (a debug hook exposed in dev and test builds) and that the pill reads `Timetable only`. Run `pnpm -C web exec playwright test` — PASS.
- [ ] **Step 6: Real check.** Run against the real feed. Confirm by eye: dots move smoothly at 60 fps in Geneva; zooming out to the whole country stays above 30 fps; the pill reads `Live` with a key and `Timetable only` without. Take a screenshot for the owner.
- [ ] **Step 7:** `docker build .` succeeds. Commit `feat: live vehicle dots, status pill, smoke test, dockerfile`.

---

## After this plan

In order, each with its own plan: OSM track graph (rail, tram), SNCF and TAC feeds with the duplicate rule, 3D vehicles with detail panel, follow mode, lighting, restyled basemap and satellite toggle, PWA, more French feeds.
