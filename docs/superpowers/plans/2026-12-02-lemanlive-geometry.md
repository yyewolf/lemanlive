# LemanLive Path Geometry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trains, trams, metros, funiculars and buses follow tracks and roads from OpenStreetMap instead of straight lines between stops; boats and cable cars stay straight.

**Architecture:** An offline command `cmd/railgraph` streams one or more `.osm.pbf` extracts into one routable graph file (rail ways plus every way of a bus/trolleybus route relation, each edge tagged with its kind). The server loads it at start (optional; missing or foreign-version file means straight lines, as today). During the timetable import each distinct stop sequence is routed once, leg by leg (A* over compatible kinds, cached per stop pair and kind set), simplified with Douglas-Peucker at 5 m, and the result is shared by every trip with that sequence and stored in the snapshot and gob cache. The wire format does not change.

**Tech Stack:** Go 1.27, `github.com/paulmach/osm v0.9.0` (`osmpbf`, `osmxml`), `encoding/binary` + `compress/gzip` for the graph file. No frontend logic change.

**Spec:** `docs/superpowers/specs/2026-12-02-lemanlive-design.md` (sections Geometry, Position model, API, Operations, Testing), build-order step 3. **Owner-approved change to the spec:** buses are routed too, over roads that belong to an OSM `route=bus|trolleybus` relation, instead of staying straight. Interfaces of the previous plan: `docs/superpowers/plans/2026-12-02-lemanlive-core.md`.

## Global Constraints

- Everything from the core plan's Global Constraints still holds (module `lemanlive`, no database, `slog`, `%w`, errors never fatal per row, commits on branch `core`).
- No new services. Tests never touch the network. The graph file is never committed.
- Graph path: env `LEMANLIVE_GRAPH`, default `./cache/graph.bin`. Missing, unreadable or foreign-version file: one `slog.Warn`, server runs with straight lines exactly as today, never fails to start.
- Rail OSM kinds: `railway=rail|light_rail|tram|subway|funicular|narrow_gauge`. Bus OSM kinds: every way that is a member of a relation with `type=route` and `route=bus|trolleybus`.
- Mode → allowed edge kinds (a trip routes only over these):

  | Mode | Kinds |
  |---|---|
  | rail | rail, narrow_gauge, light_rail |
  | tram | tram, light_rail, narrow_gauge |
  | metro | subway, light_rail, narrow_gauge |
  | funicular | funicular, narrow_gauge |
  | bus | bus |
  | boat, cablecar | none: always straight |

- Stop match radius (to the nearest point on a compatible edge): rail 150 m, tram 60 m, metro 100 m, funicular 100 m, bus 40 m. Up to 4 candidate edges per stop.
- A leg falls back to a straight line when a stop has no match, no path exists, or the path is longer than 3 × the straight (haversine) distance. Fallback is per leg, never per trip.
- Direction: rail kinds are always two-way (trains run on either track; `railway:preferred_direction` is ignored). Bus edges honour `oneway=yes|true|1|-1` and `junction=roundabout`, except when `oneway:bus=no` or `oneway:psv=no`.
- Paths: Douglas-Peucker at 5 m, stop points always kept; coordinates rounded to 1e-5 degrees (the polyline precision) **before** stop distances are computed, so server `Dist` equals the frontend's cumulative haversine over the decoded polyline. Stop distances never decrease.
- `TripDTO` stays as is: `path` encoded polyline precision 5, `stops` `[arr, dep, dist]`. Frontend needs no change except the OSM credit.
- Budgets on the real Swiss feed (`./cache/ch.zip`, 647,738 trips, today 13 s and ~1 GB): full rebuild under 90 s; peak RSS growth over today at most +800 MB; graph load under 5 s; `/api/trips` Geneva zoom 12 gzip at most 400 KB (today 200 KB).
- UI shows "© OpenStreetMap contributors" (ODbL).

## Verified facts (checked 2026-12-02)

- Configured feeds: only `ch` in `feeds.yaml`; the Swiss feed has no `shapes.txt`. **`shapes.txt` support is out of scope for this plan** (no configured feed has it); it belongs to the French-feeds plan, where `ApplyGeometry` gains a shapes branch before the graph branch.
- `github.com/paulmach/osm` latest is `v0.9.0` (2025-10-13, go 1.23). `osmpbf.New(ctx context.Context, r io.Reader, procs int) *osmpbf.Scanner`; fields `SkipNodes, SkipWays, SkipRelations bool`, `FilterNode/FilterWay/FilterRelation func(*osm.X) bool`; methods `Scan() bool`, `Object() osm.Object`, `Err() error`, `Close() error` (does not close the reader). `osmxml.New(ctx, r io.Reader) *osmxml.Scanner`. Both satisfy `osm.Scanner`. `osm.Member{Type osm.Type; Ref int64; Role string}`.
- `TripDTO.Path` is `timetable.EncodePolyline(t.Path)`; `Stops` is `[][3]float64{arr, dep, dist}`. Frontend `makeSampler` computes cumulative haversine (R = 6371008.8) over the decoded polyline and maps `dist` onto it.
- Trip paths today: one point per stop, built in `builder.assemble` (`internal/timetable/build.go`); `Trip.Stops` and `Trip.Path` are already shared across days of one GTFS trip; `writeCache` deduplicates by `&slice[0]` and length, so sharing paths between trips costs nothing extra in the cache. `CacheVersion = 2`.
- `internal/index` uses only `Trip.BBox` and `Trip.Path` (`pathCrosses`); it needs no change.
- Map attribution: `web/src/lib/map.ts` adds `new maplibregl.AttributionControl({ compact: false })` over the OpenFreeMap style `https://tiles.openfreemap.org/styles/dark`.
- Geofabrik sizes as given by the owner: switzerland 553 MB, france 5.1 GB, rhone-alpes 535 MB.

**Unverified:** whether the OpenFreeMap dark style's `attribution` already contains "OpenStreetMap" (Task 7 checks and adds a custom attribution if not); graph size and node count for Switzerland (estimated 3–6 M nodes, 50–150 MB gzip; Task 8 measures); number of distinct stop sequences in the Swiss feed (Task 8 logs it).

## Review Focus

1. A stop far from any compatible edge (new station not yet in OSM, bus stop 60 m off a mapped route): that leg and only that leg is straight; neighbours stay routed. Test in Task 4 (`TestLeg_FarStopFallsBack`) and Task 5 (`TestApply_MixedFallback`).
2. Ways that cross without a shared node (bridge, tunnel) and disconnected components: the route never turns at the crossing, and stops in different components fall back fast without exploring the whole graph. Tests in Task 3 (`TestFromOSM_BridgeNoJunction`) and Task 4 (`TestLeg_BridgeNotTaken`, `TestLeg_DisconnectedFallsBack`).
3. A bus stop matched to the wrong carriageway or a parallel road: with one-way roads the nearest edge can give a long detour; candidate choice must take the shortest combination. Test in Task 4 (`TestLeg_BusPicksRightCarriageway`).
4. Terminus loops, a trip that visits the same stop twice, a train reversing at a terminal station: stop distances never decrease and the path goes back over the same track. Test in Task 5 (`TestApply_ReversalAndRepeatStop`).
5. Graph file from an older format version or truncated: server starts, warns once, draws straight lines. Tests in Task 2 (`TestLoad_RejectsOtherVersion`) and Task 6 (`TestLoadGraph_MissingOrOld`).

Also pinned: very long non-stop legs (300 km TGV) stay bounded in time (`TestLeg_LongLegBounded`, Task 4); stop `Dist` agrees with the decoded polyline (`TestApply_DistMatchesDecodedPolyline`, Task 5).

## File Structure

```
internal/geo/geo.go               Haversine, Round5, Simplify (Douglas-Peucker with pinned points), Project
internal/railgraph/graph.go       Kinds, Graph (CSR), components, grid index
internal/railgraph/file.go        Write / Load, format version
internal/railgraph/osm.go         FromOSM: streaming passes over osm.Scanner sources
internal/railgraph/route.go       Router: candidates, A*, Leg
internal/timetable/geometry.go    LegRouter interface, ApplyGeometry, GeometryStats
cmd/railgraph/main.go             CLI: pbf paths in, graph file out
testdata/railgraph/mini.osm       hand-written OSM XML fixture
```

---

### Task 1: Geometry primitives (`internal/geo`)

**Files:**
- Create: `internal/geo/geo.go`, `internal/geo/geo_test.go`
- Modify: `internal/timetable/geo.go` (`Haversine` delegates to `geo.Haversine`)

**Interfaces:**
- Produces:

```go
package geo
type Point = [2]float64 // [lon, lat]
func Haversine(a, b Point) float64                     // metres, R = 6371008.8
func Round5(p Point) Point                             // round both to 1e-5 degrees
// Simplify runs Douglas-Peucker with tolerance tol metres (local equirectangular
// projection). Indices in pinned are always kept. Returns the kept points and,
// for each pinned index in order, its index in the output.
func Simplify(pts []Point, tol float64, pinned []int) (out []Point, pinnedOut []int)
// Project returns the closest point to p on segment a-b, the fraction t in [0,1]
// along it, and the distance in metres from p to that point.
func Project(p, a, b Point) (q Point, t, dist float64)
```

- [ ] **Step 1: Write the failing tests**

```go
func TestSimplify_KeepsPinnedDropsNoise(t *testing.T) {
    // straight east line at lat 46.5 with a 2 m wiggle at index 2 and a pinned stop at index 3
    pts := []Point{{6.0, 46.5}, {6.001, 46.5}, {6.002, 46.500018}, {6.003, 46.5}, {6.004, 46.5}}
    out, pin := Simplify(pts, 5, []int{0, 3, 4})
    if len(out) != 3 || !reflect.DeepEqual(pin, []int{0, 1, 2}) { t.Fatal(out, pin) }
    out, _ = Simplify([]Point{{6.0, 46.5}, {6.001, 46.5001}, {6.002, 46.5}}, 5, []int{0, 2}) // 11 m bump
    if len(out) != 3 { t.Fatal("11 m deviation must survive 5 m tolerance") }
}
func TestProject_ClampsToSegment(t *testing.T) {
    _, tt, _ := Project(Point{5.99, 46.5}, Point{6.0, 46.5}, Point{6.01, 46.5})
    if tt != 0 { t.Fatal(tt) }
    _, tt, d := Project(Point{6.005, 46.5009}, Point{6.0, 46.5}, Point{6.01, 46.5})
    if math.Abs(tt-0.5) > 1e-6 || math.Abs(d-100) > 1 { t.Fatal(tt, d) }
}
func TestHaversine_GenevaLausanne(t *testing.T) { // unchanged value from timetable tests
    d := Haversine(Point{6.1423, 46.2102}, Point{6.6291, 46.5168})
    if math.Abs(d-51_000) > 1_000 { t.Fatal(d) }
}
```

- [ ] **Step 2: Run** `go test ./internal/geo/` — FAIL (package missing).
- [ ] **Step 3: Implement** the four functions. `Simplify` recurses per span between consecutive pinned indices so a pinned point is never dropped.
- [ ] **Step 4: Run** `go test ./internal/geo/ ./internal/timetable/` — PASS.
- [ ] **Step 5: Commit** `feat(geo): haversine, rounding, Douglas-Peucker with pinned points`

---

### Task 2: Graph type and file format (`internal/railgraph`)

**Files:**
- Create: `internal/railgraph/graph.go`, `internal/railgraph/file.go`, `internal/railgraph/graph_test.go`

**Interfaces:**
- Consumes: `geo.Point`, `geo.Haversine` (Task 1).
- Produces:

```go
package railgraph
type Kinds uint8 // bitmask
const (
    KindRail Kinds = 1 << iota; KindNarrowGauge; KindLightRail; KindTram
    KindSubway; KindFunicular; KindBus
)
// KindsFor returns the allowed kinds for a mode; 0 means "always straight".
func KindsFor(m gtfs.Mode) Kinds
// Graph is an immutable directed graph in CSR form. A two-way OSM edge is
// stored as two directed edges.
type Graph struct {
    Lat, Lon []int32  // E7 degrees, per node
    Off      []uint32 // len nodes+1; edges of node n are Off[n]:Off[n+1]
    To       []uint32
    Kind     []Kinds  // per directed edge
    Len      []float32 // metres, computed at Load/Finish, not stored
    Comp     []uint32 // weakly connected component per node, computed at Load/Finish
    // unexported: grid index over undirected edges (cell 0.005°), built by Finish
}
type EdgeIn struct { From, To uint32; Kind Kinds; OneWay bool } // From/To are node indices
// NewGraph builds the CSR, merges duplicate node pairs (OR of kinds), then Finish.
func NewGraph(lat, lon []int32, edges []EdgeIn) *Graph
func (g *Graph) Point(n uint32) geo.Point
const FormatVersion uint32 = 1
var ErrFormat = errors.New("railgraph: unknown file format or version")
func (g *Graph) Write(w io.Writer) error // gzip( "LLRG" | FormatVersion | nodes | edges | Lat | Lon | Off | To | Kind ), little-endian
func Load(path string) (*Graph, error)   // fs.ErrNotExist passes through (errors.Is); bad magic/version/truncation -> wraps ErrFormat
```

`KindsFor` encodes the mode→kinds table from Global Constraints exactly.

- [ ] **Step 1: Write the failing tests**

```go
func square() *Graph { // 4 nodes ~111 m apart, rail ring 0-1-2-3-0, plus bus one-way 0->2
    lat := []int32{465000000, 465010000, 465010000, 465000000}
    lon := []int32{60000000, 60000000, 60014300, 60014300}
    return NewGraph(lat, lon, []EdgeIn{{0, 1, KindRail, false}, {1, 2, KindRail, false},
        {2, 3, KindRail, false}, {3, 0, KindRail, false}, {0, 2, KindBus, true}})
}
func TestNewGraph_CSRAndOneWay(t *testing.T) {
    g := square()
    if len(g.To) != 9 { t.Fatal(len(g.To)) } // 4 two-way rail = 8, plus 1 one-way bus
    if math.Abs(float64(g.Len[g.Off[0]])-111) > 2 { t.Fatal(g.Len[g.Off[0]]) }
}
func TestWriteLoad_RoundTrip(t *testing.T) {
    p := filepath.Join(t.TempDir(), "g.bin"); f, _ := os.Create(p)
    square().Write(f); f.Close()
    g, err := Load(p)
    if err != nil || !reflect.DeepEqual(g.To, square().To) || !reflect.DeepEqual(g.Kind, square().Kind) { t.Fatal(err) }
}
func TestLoad_RejectsOtherVersion(t *testing.T) {
    // a file whose header says version 0, and a file cut after 10 bytes
    for _, b := range [][]byte{gzipBytes("LLRG\x00\x00\x00\x00"), truncated(t, 10)} {
        p := filepath.Join(t.TempDir(), "g.bin"); os.WriteFile(p, b, 0o644)
        if _, err := Load(p); !errors.Is(err, ErrFormat) { t.Fatal(err) }
    }
    if _, err := Load("/nonexistent/g.bin"); !errors.Is(err, fs.ErrNotExist) { t.Fatal(err) }
}
func TestKindsFor(t *testing.T) {
    if KindsFor(gtfs.ModeTram) != KindTram|KindLightRail|KindNarrowGauge { t.Fatal() }
    if KindsFor(gtfs.ModeBoat) != 0 || KindsFor(gtfs.ModeCableCar) != 0 { t.Fatal() }
    if KindsFor(gtfs.ModeBus) != KindBus { t.Fatal() }
}
```

(`gzipBytes` and `truncated` are small test helpers in the same file.)

- [ ] **Step 2: Run** `go test ./internal/railgraph/` — FAIL.
- [ ] **Step 3: Implement** `graph.go` and `file.go`. Components by union-find over all edges ignoring direction.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(railgraph): CSR graph, kinds, versioned file format`

---

### Task 3: OSM extraction and `cmd/railgraph`

**Files:**
- Create: `internal/railgraph/osm.go`, `internal/railgraph/osm_test.go`, `testdata/railgraph/mini.osm`, `cmd/railgraph/main.go`
- Modify: `go.mod`/`go.sum` (add `github.com/paulmach/osm v0.9.0`), `Makefile` (`graph` target)

**Interfaces:**
- Consumes: `NewGraph`, `EdgeIn`, `Kinds`, `(*Graph).Write` (Task 2).
- Produces:

```go
// Source opens a fresh scanner over one extract; FromOSM calls it once per pass.
type Source func(ctx context.Context) (osm.Scanner, io.Closer, error)
func PBFSource(path string) Source // osmpbf.New(ctx, f, runtime.GOMAXPROCS(0))
func XMLSource(path string) Source // osmxml.New(ctx, f); used by tests and for .osm files
// FromOSM runs three streaming passes over all sources: relations (bus way ids),
// ways (kept ways, their node refs, kinds, oneway), nodes (coordinates of
// referenced node ids only). Node ids are deduplicated across sources, so
// overlapping extracts merge. Ways with a missing node are split at the gap.
func FromOSM(ctx context.Context, srcs []Source) (*Graph, Stats, error)
type Stats struct{ Nodes, Edges, RailWays, BusWays, MissingNodes int }
```

CLI: `railgraph -o ./cache/graph.bin <a.osm.pbf> [b.osm.pbf ...]` (`.osm` → `XMLSource`, else `PBFSource`); writes to `<out>.tmp` then renames; logs `Stats` with `slog`. Node ids are kept as a sorted `[]int64` with binary search (not a map) so the France extract fits in memory. Rail kind from `railway=*`; a way tagged both rail and in a bus relation gets both kinds. `oneway` per Global Constraints, bus edges only.

Makefile:

```make
graph:
	go run ./cmd/railgraph -o $${LEMANLIVE_GRAPH:-./cache/graph.bin} $(PBF)
```

- [ ] **Step 1: Write `testdata/railgraph/mini.osm`** — about 20 nodes near 46.50 N, 6.60 E with: a rail way A–B–C; a rail way D–E–F crossing B–C geometrically with **no shared node** (bridge); a separate rail way G–H (other component); a `railway=tram` way; a `highway=primary` way X–Y–Z in a relation `type=route, route=bus`; a dual carriageway as two `oneway=yes` ways P→Q and R→S 20 m apart, both in the bus relation; a `highway=residential` way **not** in any relation; a `railway=abandoned` way. Each test below names the ways it uses by their OSM ids in the fixture.
- [ ] **Step 2: Write the failing tests**

```go
func TestFromOSM_KeepsOnlyWantedWays(t *testing.T) {
    g, st, err := FromOSM(ctx, []Source{XMLSource("../../testdata/railgraph/mini.osm")})
    // residential not in a relation and railway=abandoned are absent
    if err != nil || st.RailWays != 4 || st.BusWays != 3 { t.Fatal(err, st) }
    _ = g
}
func TestFromOSM_BridgeNoJunction(t *testing.T) {
    g, _, _ := FromOSM(ctx, mini)
    // node B..C and D..F cross on the map but no node has an edge to both ways
    if hasEdgeBetweenWays(g, wayBC, wayDF) { t.Fatal("bridge became a junction") }
}
func TestFromOSM_OneWayBusOnly(t *testing.T) {
    g, _, _ := FromOSM(ctx, mini)
    if edgeExists(g, nodeQ, nodeP) { t.Fatal("one-way bus edge stored both ways") }
    if !edgeExists(g, nodeB, nodeA) { t.Fatal("rail must be two-way") }
}
func TestFromOSM_TwoSourcesMerge(t *testing.T) {
    g1, _, _ := FromOSM(ctx, mini)
    g2, _, _ := FromOSM(ctx, append(mini, mini...)) // same extract twice = overlapping border
    if len(g2.Lat) != len(g1.Lat) || len(g2.To) != len(g1.To) { t.Fatal() }
}
```

(`hasEdgeBetweenWays`, `edgeExists` are test helpers that locate nodes by coordinate from the fixture.)

- [ ] **Step 3: Run** `go test ./internal/railgraph/` — FAIL.
- [ ] **Step 4: Implement** `osm.go` and `cmd/railgraph/main.go`; add the `graph` target.
- [ ] **Step 5: Run** `go test ./internal/railgraph/` — PASS; `go run ./cmd/railgraph -o /tmp/g.bin testdata/railgraph/mini.osm` prints stats and exits 0.
- [ ] **Step 6: Commit** `feat(railgraph): stream OSM extracts into a graph file`

---

### Task 4: Router (`internal/railgraph/route.go`)

**Files:**
- Create: `internal/railgraph/route.go`, `internal/railgraph/route_test.go`

**Interfaces:**
- Consumes: `Graph`, `Kinds`, `geo.Project`, `geo.Haversine`.
- Produces:

```go
// Radius returns the match radius in metres for a kind set (largest radius of
// any mode whose KindsFor equals ks; Global Constraints values).
func Radius(ks Kinds) float64
// Router is safe for concurrent use; each call takes a scratch buffer from a sync.Pool.
type Router struct{ /* g *Graph, pool */ }
func NewRouter(g *Graph) *Router
type LegResult int
const (LegRouted LegResult = iota; LegNoMatch; LegNoPath; LegTooLong)
// Leg returns the path from a to b over edges whose Kind&ks != 0, starting at
// the projection of a and ending at the projection of b (a and b themselves are
// not included). On anything but LegRouted, pts is nil and the caller draws a
// straight line.
func (r *Router) Leg(a, b geo.Point, ks Kinds) (pts []geo.Point, res LegResult)
```

Algorithm decisions:
- Candidates: up to 4 nearest edges of compatible kind within `Radius(ks)`, from the grid. No candidate → `LegNoMatch`.
- Drop candidate pairs whose components differ before searching. No pair left → `LegNoPath`.
- One A* (haversine heuristic) with multiple sources (each source candidate's edge endpoints, initial cost = distance along the edge from the projection, honouring one-way) and multiple targets; the cost of finishing at a target candidate adds the remaining partial edge. Same-edge source and target in the allowed direction is a direct path.
- Search bound: stop when the best frontier cost exceeds `3 × straight + 2 × Radius(ks)`; then `LegTooLong` if no target reached, also `LegTooLong` if the found path > 3 × straight.
- Scratch arrays sized to the node count, reset by a generation counter, not by clearing.

- [ ] **Step 1: Write the failing tests** (graphs built in-memory with `NewGraph`, coordinates as in Task 2's `square`)

```go
func TestLeg_FollowsTrack(t *testing.T)            // L-shaped rail 0-1-2; stops near 0 and 2 -> pts pass within 1 m of node 1; res LegRouted
func TestLeg_FarStopFallsBack(t *testing.T) {      // stop 200 m from the only rail edge
    _, res := NewRouter(lineGraph()).Leg(geo.Point{6.0, 46.5018}, geo.Point{6.01, 46.5}, KindsFor(gtfs.ModeRail))
    if res != LegNoMatch { t.Fatal(res) }          // 200 m > 150 m rail radius
}
func TestLeg_KindFilter(t *testing.T)             // tram-only edge: ModeRail -> LegNoMatch, ModeTram -> LegRouted
func TestLeg_BridgeNotTaken(t *testing.T)         // two straight rail lines crossing in an X without a shared node; stops on line 1 -> every pt within 1 m of line 1
func TestLeg_DisconnectedFallsBack(t *testing.T)  // two components; res == LegNoPath, and visited-node counter (unexported, read in-package) == 0
func TestLeg_TooLong(t *testing.T)                // only connection is a 4x detour -> LegTooLong
func TestLeg_BusPicksRightCarriageway(t *testing.T) {
    // two parallel one-way roads 20 m apart: north one westbound, south one eastbound,
    // joined only at their far ends (a 2 km loop). Both stops lie 6 m from the
    // westbound road and 14 m from the eastbound one: nearest edge is the WRONG road
    // for this eastbound leg, but the eastbound road is still within the 40 m radius.
    pts, res := NewRouter(dualCarriageway()).Leg(stopA, stopB, KindBus) // stopB east of stopA
    if res != LegRouted || pathLen(pts) > 1.2*geo.Haversine(stopA, stopB) { t.Fatal(res, pathLen(pts)) }
}
func TestLeg_OneWayRespectedForBusNotRail(t *testing.T) // same one-way edge: bus against direction -> not LegRouted; rail kinds on a two-way edge both ways -> LegRouted
func TestLeg_LongLegBounded(t *testing.T) {
    g := gridGraph(300, 300, 1000) // 90,000 nodes, 1 km spacing rail grid (~300 km across)
    start := time.Now()
    _, res := NewRouter(g).Leg(corner(g, 0), corner(g, 2), KindRail) // ~300 km leg
    if res != LegRouted || time.Since(start) > 2*time.Second { t.Fatal(res, time.Since(start)) }
}
```

- [ ] **Step 2: Run** `go test ./internal/railgraph/ -run Leg` — FAIL.
- [ ] **Step 3: Implement** `route.go`.
- [ ] **Step 4: Run** `go test -race ./internal/railgraph/` — PASS.
- [ ] **Step 5: Commit** `feat(railgraph): stop matching and A* legs with fallback reasons`

---

### Task 5: Trip geometry in the import (`internal/timetable/geometry.go`)

**Files:**
- Create: `internal/timetable/geometry.go`, `internal/timetable/geometry_test.go`
- Modify: `internal/timetable/types.go` (`FeedInfo.Geometry`)

**Interfaces:**
- Consumes: `railgraph.Kinds`, `railgraph.KindsFor`, `railgraph.LegResult` and its constants, `geo.Simplify`, `geo.Round5`, `geo.Haversine`, existing `FeedData`, `Trip`, `StopTime`, `Stop`.
- Produces:

```go
// LegRouter is satisfied by *railgraph.Router; tests use a fake.
type LegRouter interface {
    Leg(a, b geo.Point, ks railgraph.Kinds) ([]geo.Point, railgraph.LegResult)
}
// ApplyGeometry replaces each trip's straight Path with a routed one, rewrites
// StopTime.Dist and Trip.BBox. Trips with the same (kinds, stop sequence) share
// one Path slice and one Stops-Dist computation. Legs are cached per
// (from stop, to stop, kinds) and computed on GOMAXPROCS workers. r == nil is a no-op.
// Counts go to fd.Info.Geometry with keys "routed", "no_match", "no_path",
// "too_long", "straight_mode" (legs), and "paths" (distinct paths).
func ApplyGeometry(fd *FeedData, r LegRouter)
```

`FeedInfo` gains `Geometry map[string]int // leg outcome -> count`.

Path building for one sequence: start at stop 0; per leg append the routed points (or nothing, for a straight leg) then the next stop's point; consecutive equal points after `Round5` are merged; `Simplify(pts, 5, stopIndices)`; `Dist[i]` = cumulative `Haversine` over the rounded, simplified path up to stop i's pinned index. `StopTime.Dist` is written into the shared `Stops` slice in place (all trips sharing a `Stops` slice share its sequence). A stop repeated consecutively gives a zero-length leg.

- [ ] **Step 1: Write the failing tests** (fake router: a map from stop pair to points or result)

```go
func TestApply_ReversalAndRepeatStop(t *testing.T) {
    // stops A, B, C, B: A->B east, B->C goes 1 km further east and C is a terminus,
    // C->B comes back over the same track (fake returns the reverse points).
    fd := feedWith(ModeRail, A, B, C, B)
    ApplyGeometry(fd, fakeRoutes)
    d := dists(fd.Trips[0])
    for i := 1; i < len(d); i++ { if d[i] < d[i-1] { t.Fatal(d) } }
    if math.Abs(d[3]-d[2]-d[2]+d[1]) > 1 { t.Fatal("return leg must equal outbound leg", d) }
}
func TestApply_MixedFallback(t *testing.T) {
    // A->B routed (3 points), B->C fake returns LegNoMatch
    fd := feedWith(ModeRail, A, B, C); ApplyGeometry(fd, fakeRoutes)
    if fd.Info.Geometry["routed"] != 1 || fd.Info.Geometry["no_match"] != 1 { t.Fatal(fd.Info.Geometry) }
    last := fd.Trips[0].Path[len(fd.Trips[0].Path)-2:]
    if last[0] != geo.Round5(B) || last[1] != geo.Round5(C) { t.Fatal("B->C must be a straight segment") }
}
func TestApply_BoatAndCableCarStayStraight(t *testing.T) // ModeBoat trip: router never called, Path == the stop points, Geometry["straight_mode"] == legs
func TestApply_SharedPathAcrossTrips(t *testing.T) {
    // two GTFS trips, different ids and times, same stop sequence and mode
    fd := twoTripsSameStops(); ApplyGeometry(fd, fakeRoutes)
    if &fd.Trips[0].Path[0] != &fd.Trips[1].Path[0] { t.Fatal("path not shared") }
    if fakeRoutes.calls != 2 { t.Fatal("legs not cached", fakeRoutes.calls) } // 3 stops = 2 legs, once
}
func TestApply_DistMatchesDecodedPolyline(t *testing.T) {
    fd := feedWith(ModeTram, A, B, C); ApplyGeometry(fd, fakeRoutes)
    tr := fd.Trips[0]
    decoded := decodeForTest(EncodePolyline(tr.Path)) // test-local decoder, same algorithm as web/src/lib/polyline.ts
    if math.Abs(cumHaversine(decoded) - float64(tr.Stops[len(tr.Stops)-1].Dist)) > 0.5 { t.Fatal() }
}
func TestApply_SimplifiesAt5m(t *testing.T) // fake leg of 100 collinear points with 1 m jitter -> Path is exactly [A, B]; the same leg with one 12 m bend in the middle -> 3 points
func TestApply_NilRouterNoop(t *testing.T)  // ApplyGeometry(fd, nil) leaves Path and Dist unchanged
```

- [ ] **Step 2: Run** `go test ./internal/timetable/ -run Apply` — FAIL.
- [ ] **Step 3: Implement** `geometry.go`.
- [ ] **Step 4: Run** `go test -race ./internal/timetable/` — PASS (existing tests unchanged).
- [ ] **Step 5: Commit** `feat(timetable): route trips over the graph during import`

---

### Task 6: Wiring — store, cache version, config, graceful absence

**Files:**
- Modify: `internal/timetable/store.go` (`CacheVersion = 3`, router field, call in `build`), `internal/timetable/store_test.go`, `cmd/lemanlive/main.go` (`config.Graph`, load), `cmd/lemanlive/main_test.go` (create if absent)
- Modify: `README.md` env table (`LEMANLIVE_GRAPH`)

**Interfaces:**
- Consumes: `railgraph.Load`, `railgraph.NewRouter`, `railgraph.ErrFormat`, `timetable.ApplyGeometry`, `timetable.LegRouter`.
- Produces:

```go
// timetable
func (s *Store) SetRouter(r LegRouter) // before Run; nil = straight lines
const CacheVersion = 3
// cmd/lemanlive
type config struct { /* existing fields */ Graph string `env:"LEMANLIVE_GRAPH" envDefault:"./cache/graph.bin"` }
// loadRouter returns nil and logs exactly one slog.Warn when the file is
// missing, unreadable or of another format version; it never returns an error.
func loadRouter(path string) timetable.LegRouter
```

`Store.build` calls `ApplyGeometry(fd, s.router)` right after each `BuildFeed`, before `Assemble`. A cached snapshot built with an older graph is still loaded; the next rebuild uses the new graph (no graph id in the cache header).

- [ ] **Step 1: Write the failing tests**

```go
// internal/timetable/store_test.go
func TestCache_RoundTripKeepsRoutedPathsShared(t *testing.T) {
    // build the fixture feed with a fake router that adds a midpoint to each leg,
    // write the cache, read it back into snap2; a and b are two fixture trips with the same stop sequence
    if len(snap2.Trips[a].Path) != 2*len(snap2.Trips[a].Stops)-1 { t.Fatal("routed path lost") }
    if &snap2.Trips[a].Path[0] != &snap2.Trips[b].Path[0] { t.Fatal("shared path duplicated by the cache") }
}
func TestCache_OldVersionRejected(t *testing.T) // a header with version 2 -> LoadCache returns an error, snapshot untouched
// cmd/lemanlive/main_test.go
func TestLoadGraph_MissingOrOld(t *testing.T) {
    var buf bytes.Buffer; slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
    if loadRouter(filepath.Join(t.TempDir(), "none.bin")) != nil { t.Fatal() }
    old := writeFile(t, gzipBytes("LLRG\x00\x00\x00\x00"))
    if loadRouter(old) != nil { t.Fatal() }
    if strings.Count(buf.String(), "level=WARN") != 2 { t.Fatal(buf.String()) } // one per call
}
func TestConfig_GraphDefault(t *testing.T) // env.Parse with no LEMANLIVE_GRAPH -> "./cache/graph.bin"
```

- [ ] **Step 2: Run** `go test ./internal/timetable/ ./cmd/lemanlive/` — FAIL.
- [ ] **Step 3: Implement**; `main` calls `store.SetRouter(loadRouter(conf.Graph))` before `store.Run`.
- [ ] **Step 4: Run** `go test ./...` — PASS. Then `LEMANLIVE_GRAPH=/nonexistent go run -tags timetzdata ./cmd/lemanlive` starts, logs one warning, serves `/api/trips` as before.
- [ ] **Step 5: Commit** `feat: load the track graph at start, route during rebuild, cache v3`

---

### Task 7: Attribution, docs, container

**Files:**
- Modify: `web/src/lib/map.ts` (only if needed), `web/e2e/smoke.spec.ts`, `README.md`, `Dockerfile`

**Interfaces:**
- Consumes: `make graph` (Task 3), `LEMANLIVE_GRAPH` (Task 6).
- Produces: nothing in code for later tasks.

- [ ] **Step 1: Check the basemap credit.** `curl -s https://tiles.openfreemap.org/styles/dark | jq '.sources[].attribution'` (one-off manual check, not a test). If it contains "OpenStreetMap", no map change; otherwise pass `customAttribution: '© OpenStreetMap contributors'` to the `AttributionControl` in `map.ts`. Record the outcome in the commit message.
- [ ] **Step 2: Add the e2e assertion** in `smoke.spec.ts`:

```ts
await expect(page.locator('.maplibregl-ctrl-attrib')).toContainText('OpenStreetMap');
```

  Run `pnpm -C web exec playwright test` — PASS (it fails first only if Step 1 found the credit missing).
- [ ] **Step 3: README** gets a "Track and road geometry" section: download (`curl -LO https://download.geofabrik.de/europe/switzerland-latest.osm.pbf`, plus `europe/france/rhone-alpes-latest.osm.pbf` for the Geneva/Annemasse area; full France 5.1 GB only when French feeds arrive), `make graph PBF="switzerland-latest.osm.pbf rhone-alpes-latest.osm.pbf"`, measured run time and RAM (filled in by Task 8), that the server works without the file, and "Map data © OpenStreetMap contributors, ODbL" with a link to `https://www.openstreetmap.org/copyright`.
- [ ] **Step 4: Dockerfile** gets `LEMANLIVE_GRAPH=/cache/graph.bin` in the `ENV` line (graph lives on the `/cache` volume; the image does not build it). `docker build .` succeeds.
- [ ] **Step 5: Commit** `docs: OSM graph build instructions and attribution`

---

### Task 8: Measure on the real Swiss feed and enforce budgets

**Files:**
- Create: `internal/timetable/geometry_real_test.go`
- Modify: `README.md` (measured numbers), and only if the payload ceiling is exceeded: `internal/api/types.go`, `internal/api/trips.go`, `web/src/lib/live.ts`, `web/src/lib/api-types.ts` (regenerated)

**Interfaces:**
- Consumes: `railgraph.Load`, `railgraph.NewRouter`, `BuildFeed`, `ApplyGeometry`, `Assemble`, `writeCache`.
- Produces (only in the over-ceiling case): `tripsOut.Paths []string` (each distinct encoded path once per response) and `TripDTO.PathRef int` (`json:"pathRef,omitempty"`, index into `Paths`; when `Paths` is used `TripDTO.Path` is empty). SSE `trip` events keep the inline `path`.

- [ ] **Step 1: Build the real graph** (network, manual): download `switzerland-latest.osm.pbf` and `rhone-alpes-latest.osm.pbf` into `./cache/osm/`, `/usr/bin/time -v make graph PBF="cache/osm/switzerland-latest.osm.pbf cache/osm/rhone-alpes-latest.osm.pbf"`. Record wall time, max RSS, file size, `Stats`.
- [ ] **Step 2: Write the gated test**

```go
// LEMANLIVE_REAL_ZIP=./cache/ch.zip LEMANLIVE_REAL_GRAPH=./cache/graph.bin go test -run GeometryReal -timeout 20m -v ./internal/timetable/
func TestGeometryReal(t *testing.T) {
    // skip unless both env vars set; time Load, BuildFeed, ApplyGeometry; sample peak runtime.MemStats.Sys as build_real_test.go does
    if load > 5*time.Second || total > 90*time.Second { t.Fatal(load, total) }
    if peak > baselinePeak+800<<20 { t.Fatal(peak) } // baselinePeak: same run with r == nil, measured in the same test
    // every trip: Dist never decreases; rail legs routed share > 90 %; bus > 70 %
    t.Logf("geometry %v, distinct paths %d, points %d", fd.Info.Geometry, ...)
}
```

- [ ] **Step 3: Run it.** Expected: PASS with the logged counts. If rail routed < 90 %, inspect 20 `no_match` stops on a map before changing radii (radius changes go back to Global Constraints and Task 4's constants).
- [ ] **Step 4: Payload.** Start the server on the real data and run `curl -s -H 'Accept-Encoding: gzip' 'localhost:8080/api/trips?bbox=6.0,46.1,6.4,46.3&zoom=12' | wc -c` at about 08:00 local (fake clock `LEMANLIVE_FAKE_NOW` allowed). Ceiling: 400 KB.
- [ ] **Step 5 (only if over 400 KB):** implement `Paths`/`PathRef` as in Interfaces, regenerate `api-types.ts`, make `live.ts` resolve `pathRef` (decode each distinct path once per response); test `TestListTrips_SharedPathsOnce` (two trips with the same sequence → `len(out.Paths) == 1`, both `PathRef == 0`) and a Vitest case that a `pathRef` trip samples the same positions as the inline one. Re-measure.
- [ ] **Step 6:** Fill the measured numbers into README (graph build time/RAM/size, rebuild time, payload). Commit `perf: measure geometry on the Swiss feed` (plus `feat(api): send each path once per response` if Step 5 ran).

---

## Self-review

- **Spec coverage:** Geometry rule 1 (shapes) — out of scope, stated with reason; rule 2 (graph, nearest node of the right kind, per-pair cache, 3× fallback) — Tasks 2–5; rule 3 (straight for boats/cable cars) — Task 5; buses — owner change, Tasks 3–5; DP 5 m + polyline + stop distances — Tasks 1, 5; Position model needs non-decreasing `Dist` — Task 5, 8; API unchanged, payload — Task 8; Operations (config, attribution ODbL, Dockerfile) — Tasks 6, 7; Testing (fixtures, no network) — every task; real-feed budget — Task 8.
- **Types:** `geo.Point`, `railgraph.Kinds`, `LegResult`, `Router.Leg`, `LegRouter`, `ApplyGeometry`, `SetRouter`, `loadRouter`, `CacheVersion = 3` are named identically in every task.
- **Review Focus:** five items, each pinned by a named test in Tasks 2–6.
- **Proportion:** signatures, decisions and assertions; no function bodies.
