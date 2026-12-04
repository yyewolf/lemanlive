package railgraph

import (
	"fmt"
	"math"
	"reflect"
	"sync"
	"testing"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
)

// e7 converts degrees to E7 integer degrees.
func e7(deg float64) int32 { return int32(math.Round(deg * 1e7)) }

// mkGraph makes a graph from [lon, lat] node points.
func mkGraph(pts []geo.Point, edges []EdgeIn) *Graph {
	lat := make([]int32, len(pts))
	lon := make([]int32, len(pts))
	for i, p := range pts {
		lon[i], lat[i] = e7(p[0]), e7(p[1])
	}
	return NewGraph(lat, lon, edges)
}

func pathLen(pts []geo.Point) float64 {
	var d float64
	for i := 1; i < len(pts); i++ {
		d += geo.Haversine(pts[i-1], pts[i])
	}
	return d
}

func minDist(pts []geo.Point, p geo.Point) float64 {
	best := math.Inf(1)
	for _, q := range pts {
		best = math.Min(best, geo.Haversine(p, q))
	}
	return best
}

// lineGraph: one rail edge, 760 m long, along lat 46.5.
func lineGraph() *Graph {
	return mkGraph([]geo.Point{{6.0, 46.5}, {6.01, 46.5}}, []EdgeIn{{0, 1, KindRail, false, StructNone}})
}

func TestRadius(t *testing.T) {
	for m, want := range map[gtfs.Mode]float64{
		gtfs.ModeRail: 150, gtfs.ModeTram: 60, gtfs.ModeMetro: 100, gtfs.ModeFunicular: 100, gtfs.ModeBus: 40,
	} {
		if got := Radius(KindsFor(m)); got != want {
			t.Fatal(m, got, want)
		}
	}
	if Radius(KindBus) != 40 || Radius(KindRail) != 150 || Radius(KindTram) != 60 || Radius(0) != 0 {
		t.Fatal("single-kind radii")
	}
}

func TestLeg_FollowsTrack(t *testing.T) {
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.01, 46.5}, {6.01, 46.51}},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}})
	a, b := geo.Point{6.0005, 46.5001}, geo.Point{6.0101, 46.5095}
	pts, res := NewRouter(g).Leg(a, b, KindsFor(gtfs.ModeRail))
	if res != LegRouted {
		t.Fatal(res)
	}
	if minDist(pts, g.Point(1)) > 1 {
		t.Fatal(pts)
	}
	// geometry starts and ends at the snapped points, not at graph nodes
	if geo.Haversine(pts[0], geo.Point{6.0005, 46.5}) > 1 || geo.Haversine(pts[len(pts)-1], geo.Point{6.01, 46.5095}) > 1 {
		t.Fatal(pts)
	}
	// length = remaining part of edge 0-1 + whole edge 1-2 part: 0.0095 of lat degrees
	want := geo.Haversine(geo.Point{6.0005, 46.5}, g.Point(1)) + geo.Haversine(g.Point(1), geo.Point{6.01, 46.5095})
	if math.Abs(pathLen(pts)-want) > 1 {
		t.Fatal(pathLen(pts), want)
	}
}

func TestLeg_FarStopFallsBack(t *testing.T) {
	pts, res := NewRouter(lineGraph()).Leg(geo.Point{6.0, 46.5018}, geo.Point{6.01, 46.5}, KindsFor(gtfs.ModeRail))
	if res != LegNoMatch || pts != nil { // 200 m > 150 m rail radius
		t.Fatal(res)
	}
}

func TestLeg_KindFilter(t *testing.T) {
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.01, 46.5}}, []EdgeIn{{0, 1, KindTram, false, StructNone}})
	a, b := geo.Point{6.001, 46.50005}, geo.Point{6.009, 46.50005}
	r := NewRouter(g)
	if _, res := r.Leg(a, b, KindsFor(gtfs.ModeRail)); res != LegNoMatch {
		t.Fatal(res)
	}
	if _, res := r.Leg(a, b, KindsFor(gtfs.ModeTram)); res != LegRouted {
		t.Fatal(res)
	}
	if _, res := r.Leg(a, b, 0); res != LegNoMatch {
		t.Fatal(res)
	}
}

func TestLeg_BridgeNotTaken(t *testing.T) {
	// line 1 runs west-east, line 2 north-south through its middle; no shared node
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.02, 46.5}, {6.01, 46.49}, {6.01, 46.51}},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}})
	pts, res := NewRouter(g).Leg(geo.Point{6.002, 46.50004}, geo.Point{6.018, 46.50004}, KindRail)
	if res != LegRouted {
		t.Fatal(res)
	}
	for _, p := range pts {
		if d := math.Abs(p[1]-46.5) * 111195; d > 1 {
			t.Fatal(p, d)
		}
	}
	if pathLen(pts) < 1000 {
		t.Fatal(pathLen(pts))
	}
}

func TestLeg_DisconnectedFallsBack(t *testing.T) {
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.01, 46.5}, {6.014, 46.5}, {6.02, 46.5}},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}})
	r := NewRouter(g)
	pts, res := r.Leg(geo.Point{6.0095, 46.50003}, geo.Point{6.0145, 46.50003}, KindRail)
	if res != LegNoPath || pts != nil {
		t.Fatal(res)
	}
	if r.visited.Load() != 0 {
		t.Fatal(r.visited.Load())
	}
}

func TestLeg_TooLong(t *testing.T) {
	// edges 0-1 and 2-3 are 80 m apart on the same line; the only connection
	// is a 2 km detour 1-4-5-2
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.001, 46.5}, {6.002, 46.5}, {6.003, 46.5}, {6.001, 46.51}, {6.002, 46.51}},
		[]EdgeIn{{0, 1, KindBus, false, StructNone}, {2, 3, KindBus, false, StructNone}, {1, 4, KindBus, false, StructNone}, {4, 5, KindBus, false, StructNone}, {5, 2, KindBus, false, StructNone}})
	pts, res := NewRouter(g).Leg(geo.Point{6.0009, 46.5}, geo.Point{6.0021, 46.5}, KindBus)
	if res != LegTooLong || pts != nil {
		t.Fatal(res)
	}
}

func TestLeg_TooLongWhenFoundPathExceedsThreeTimesStraight(t *testing.T) {
	// detour of about 240 m against a 76 m straight line: inside the search
	// bound (3*76+80) but longer than 3x straight
	g := mkGraph([]geo.Point{{6.0, 46.5}, {6.001, 46.5}, {6.002, 46.5}, {6.003, 46.5}, {6.001, 46.50075}, {6.002, 46.50075}},
		[]EdgeIn{{0, 1, KindBus, false, StructNone}, {2, 3, KindBus, false, StructNone}, {1, 4, KindBus, false, StructNone}, {4, 5, KindBus, false, StructNone}, {5, 2, KindBus, false, StructNone}})
	_, res := NewRouter(g).Leg(geo.Point{6.001, 46.5}, geo.Point{6.002, 46.5}, KindBus)
	if res != LegTooLong {
		t.Fatal(res)
	}
}

// dualCarriageway: north road westbound, south road eastbound, 20 m apart,
// each a single edge about 2 km long, joined at both ends.
func dualCarriageway() *Graph {
	return mkGraph(
		[]geo.Point{{6.0, 46.50018}, {6.026, 46.50018}, {6.0, 46.5}, {6.026, 46.5}},
		[]EdgeIn{{1, 0, KindBus, true, StructNone}, {2, 3, KindBus, true, StructNone}, {0, 2, KindBus, false, StructNone}, {1, 3, KindBus, false, StructNone}})
}

func TestLeg_BusPicksRightCarriageway(t *testing.T) {
	stopA, stopB := geo.Point{6.010, 46.500126}, geo.Point{6.012, 46.500126}
	r := NewRouter(dualCarriageway())
	pts, res := r.Leg(stopA, stopB, KindBus)
	if res != LegRouted || pathLen(pts) > 1.2*geo.Haversine(stopA, stopB) {
		t.Fatal(res, pathLen(pts))
	}
	for _, p := range pts {
		if math.Abs(p[1]-46.5) > 1e-7 { // on the eastbound (south) road
			t.Fatal(p)
		}
	}
	// the other way is westbound: it must use the north road
	pts, res = r.Leg(stopB, stopA, KindBus)
	if res != LegRouted || pathLen(pts) > 1.2*geo.Haversine(stopA, stopB) {
		t.Fatal(res, pathLen(pts))
	}
	for _, p := range pts {
		if math.Abs(p[1]-46.50018) > 1e-7 {
			t.Fatal(p)
		}
	}
}

func TestLeg_OneWayRespectedForBusNotRail(t *testing.T) {
	pts := []geo.Point{{6.0, 46.5}, {6.01, 46.5}}
	a, b := geo.Point{6.001, 46.50003}, geo.Point{6.009, 46.50003}
	bus := NewRouter(mkGraph(pts, []EdgeIn{{0, 1, KindBus, true, StructNone}}))
	if p, res := bus.Leg(a, b, KindBus); res != LegRouted || len(p) < 2 {
		t.Fatal(res)
	}
	if p, res := bus.Leg(b, a, KindBus); res == LegRouted || p != nil {
		t.Fatal(res)
	}
	rail := NewRouter(mkGraph(pts, []EdgeIn{{0, 1, KindRail, false, StructNone}}))
	for _, ab := range [][2]geo.Point{{a, b}, {b, a}} {
		if _, res := rail.Leg(ab[0], ab[1], KindsFor(gtfs.ModeRail)); res != LegRouted {
			t.Fatal(res)
		}
	}
}

func TestLeg_MixedDirectionKinds(t *testing.T) {
	// tram street (both ways) that carries a bus route only from node 1 to node 0
	r := NewRouter(tramBusWest())
	east, west := geo.Point{6.012, 46.50003}, geo.Point{6.002, 46.50003}
	pts, res := r.Leg(east, west, KindBus) // permitted direction
	if res != LegRouted {
		t.Fatal(res)
	}
	if math.Abs(pathLen(pts)-geo.Haversine(east, west)) > 2 {
		t.Fatal(pathLen(pts))
	}
	if _, res = r.Leg(west, east, KindBus); res == LegRouted {
		t.Fatal("routed against the bus direction")
	}
	if _, res = r.Leg(west, east, KindTram); res != LegRouted { // tram runs both ways
		t.Fatal(res)
	}
}

func TestLeg_SameEdgeWithPartialEnds(t *testing.T) {
	r := NewRouter(lineGraph())
	a, b := geo.Point{6.002, 46.50003}, geo.Point{6.006, 46.50003}
	pts, res := r.Leg(a, b, KindRail)
	if res != LegRouted || len(pts) != 2 {
		t.Fatal(res, pts)
	}
	if want := geo.Haversine(geo.Point{6.002, 46.5}, geo.Point{6.006, 46.5}); math.Abs(pathLen(pts)-want) > 0.5 {
		t.Fatal(pathLen(pts), want)
	}
}

func gridGraph(rows, cols int, spacing float64) *Graph {
	dLat := spacing / 111195.0802
	dLon := spacing / 76541.6423
	pts := make([]geo.Point, 0, rows*cols)
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			pts = append(pts, geo.Point{6.0 + float64(c)*dLon, 46.0 + float64(r)*dLat})
		}
	}
	var edges []EdgeIn
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			n := uint32(r*cols + c)
			if c+1 < cols {
				edges = append(edges, EdgeIn{n, n + 1, KindRail, false, StructNone})
			}
			if r+1 < rows {
				edges = append(edges, EdgeIn{n, n + uint32(cols), KindRail, false, StructNone})
			}
		}
	}
	return mkGraph(pts, edges)
}

// corner returns a point 5 m off a grid corner: 0 south-west, 1 south-east,
// 2 north-east, 3 north-west.
func corner(g *Graph, i int) geo.Point {
	last := uint32(len(g.Lat) - 1)
	cols := uint32(math.Sqrt(float64(len(g.Lat))))
	n := [4]uint32{0, cols - 1, last, last - cols + 1}[i]
	p := g.Point(n)
	return geo.Point{p[0], p[1] + 5/111195.0802}
}

func TestLeg_LongLegBounded(t *testing.T) {
	g := gridGraph(300, 300, 1000) // 90,000 nodes, 1 km spacing rail grid
	start := time.Now()
	_, res := NewRouter(g).Leg(corner(g, 0), corner(g, 2), KindRail)
	if res != LegRouted || time.Since(start) > 2*time.Second {
		t.Fatal(res, time.Since(start))
	}
}

func TestLeg_SameProjectedPointIsOnePoint(t *testing.T) {
	r := NewRouter(lineGraph())
	// two different stops on opposite sides of the line, projecting to the
	// same point: a zero-length route is no route
	if pts, res := r.Leg(geo.Point{6.004, 46.50003}, geo.Point{6.004, 46.49997}, KindRail); res == LegRouted {
		t.Fatal(res, pts)
	}
	// the very same stop twice: the one projected point
	pts, res := r.Leg(geo.Point{6.004, 46.50003}, geo.Point{6.004, 46.50003}, KindRail)
	if res != LegRouted || len(pts) != 1 {
		t.Fatal(res, pts)
	}
}

func TestLeg_SameEdgeReversedOrder(t *testing.T) {
	r := NewRouter(lineGraph())
	a, b := geo.Point{6.002, 46.50003}, geo.Point{6.006, 46.50003}
	pts, res := r.Leg(b, a, KindRail)
	if res != LegRouted || len(pts) != 2 {
		t.Fatal(res, pts)
	}
	if geo.Haversine(pts[0], geo.Point{6.006, 46.5}) > 0.5 || geo.Haversine(pts[1], geo.Point{6.002, 46.5}) > 0.5 {
		t.Fatal(pts)
	}
	if pts[1][0] >= pts[0][0] { // runs west, toward the target
		t.Fatal(pts)
	}
}

// m converts local metres east/north of (6.0, 46.5) to a point.
func m(x, y float64) geo.Point { return geo.Point{6.0 + x/76541.6423, 46.5 + y/111195.0802} }

func TestLeg_FarTargetSnapKeepsHeuristicAdmissible(t *testing.T) {
	// Target b is 145 m (radius is 150) off edge n2-n3 and only that edge is
	// within the radius; it snaps 150 m from n2 and 50 m from n3. From S the
	// track runs 290 m north to n1, then 504 m to n2 or 564 m to n3 (turns at
	// n2 and n3 are 85 and 118 degrees, both legal for rail). Plain haversine
	// overestimates the rest at n3 (153 m against 50 m) more than at n2 (209 m
	// against 150 m), so it settles n2 first (f 1002 against 1006), finds
	// 944 m via n2 and prunes the optimal 904 m via n3. Both routes carry the
	// same target snap penalty (2 x 145 m); the heuristic |n b| + minSnap (298 m
	// at n3 against a true 340 m, 354 m at n2 against 440 m) stays below the
	// penalised remaining cost, so the optimum holds.
	pts := []geo.Point{m(-60, -800), m(-60, -500), m(0, 0), m(200, 0)}
	g := mkGraph(pts, []EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {1, 3, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}})
	a, b := m(-60, -790), m(150, 145)
	got, res := NewRouter(g).Leg(a, b, KindRail)
	if res != LegRouted {
		t.Fatal(res)
	}
	want := geo.Haversine(a, pts[1]) + geo.Haversine(pts[1], pts[3]) + 50
	if l := pathLen(got); l > want+2 {
		t.Fatalf("path %.1f m, optimal %.1f m", l, want)
	}
}

func TestLeg_ConcurrentMatchesSerial(t *testing.T) {
	g := gridGraph(40, 40, 500)
	r := NewRouter(g)
	type pair struct{ a, b geo.Point }
	var pairs []pair
	for i := 0; i < 12; i++ {
		f := float64(i)
		pairs = append(pairs, pair{
			geo.Point{6.0 + (3+f)*0.0065 + 0.00002, 46.0 + (2+2*f)*0.0045 + 0.00004},
			geo.Point{6.0 + (30-f)*0.0065 + 0.00002, 46.0 + (35-f)*0.0045 + 0.00004},
		})
	}
	type out struct {
		pts []geo.Point
		res LegResult
	}
	want := make([]out, len(pairs))
	for i, p := range pairs {
		want[i].pts, want[i].res = r.Leg(p.a, p.b, KindRail)
		if want[i].res != LegRouted {
			t.Fatal(i, want[i].res)
		}
	}
	var wg sync.WaitGroup
	errs := make(chan string, 8*len(pairs)*5)
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for round := 0; round < 5; round++ { // scratch buffers are reused across calls
				for k := range pairs {
					i := (k + w) % len(pairs)
					pts, res := r.Leg(pairs[i].a, pairs[i].b, KindRail)
					if res != want[i].res || !reflect.DeepEqual(pts, want[i].pts) {
						errs <- fmt.Sprintf("worker %d pair %d differs", w, i)
					}
				}
			}
		}(w)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
}

// parallelTracks: track A at y=0 bulges 60 m south between x=0 and x=1000
// (1007 m), track B runs straight at y=140 (1000 m). With split, B has a node
// at x=500 so the search, not directLeg, finds its route.
func parallelTracks(split bool) *Graph {
	pts := []geo.Point{m(-100, 0), m(0, 0), m(500, -60), m(1000, 0), m(1100, 0), m(-100, 140), m(1100, 140), m(500, 140)}
	edges := []EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}, {3, 4, KindRail, false, StructNone}}
	if split {
		edges = append(edges, EdgeIn{5, 7, KindRail, false, StructNone}, EdgeIn{7, 6, KindRail, false, StructNone})
	} else {
		edges = append(edges, EdgeIn{5, 6, KindRail, false, StructNone})
	}
	return mkGraph(pts, edges)
}

func TestLeg_NearTrackBeatsShorterFarTrack(t *testing.T) {
	for _, split := range []bool{false, true} {
		r := NewRouter(parallelTracks(split))
		for _, ab := range [][2]geo.Point{{m(0, 5), m(1000, 5)}, {m(1000, 5), m(0, 5)}} {
			pts, res := r.Leg(ab[0], ab[1], KindRail)
			if res != LegRouted {
				t.Fatal(split, res)
			}
			for _, p := range pts {
				if p[1] > m(0, 70)[1] {
					t.Fatalf("split %v: path uses the far track B: %v", split, pts)
				}
			}
			if geo.Haversine(pts[0], ab[0]) > 6 || geo.Haversine(pts[len(pts)-1], ab[1]) > 6 {
				t.Fatalf("split %v: ends not at the 5 m snaps: %v", split, pts)
			}
		}
	}
}

func TestLeg_StopBetweenTwoEdgesOfOneLine(t *testing.T) {
	// one line in three edges; stop a sits 5 m off the node joining the first two
	g := mkGraph([]geo.Point{m(0, 0), m(300, 0), m(600, 0), m(900, 0)},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}})
	pts, res := NewRouter(g).Leg(m(300, 5), m(800, 5), KindRail)
	if res != LegRouted {
		t.Fatal(res)
	}
	if math.Abs(pathLen(pts)-500) > 1 {
		t.Fatal(pathLen(pts), pts)
	}
}

func TestLeg_CutOffUsesPlainLength(t *testing.T) {
	// stops 100 m apart, both 60 m off the line: plain length 100 m (under
	// 3 x 100 m), penalised 340 m (over it). Routed, with and without search.
	// The split node sits near b: one midway would let both stops snap onto
	// it, a zero-length leg that is cheaper once penalised (4 x 78 m).
	for _, split := range []bool{false, true} {
		pts := []geo.Point{m(-500, 0), m(500, 0)}
		edges := []EdgeIn{{0, 1, KindRail, false, StructNone}}
		if split {
			pts = append(pts, m(95, 0))
			edges = []EdgeIn{{0, 2, KindRail, false, StructNone}, {2, 1, KindRail, false, StructNone}}
		}
		got, res := NewRouter(mkGraph(pts, edges)).Leg(m(0, 60), m(100, 60), KindRail)
		// split: b snaps to the node (60.2 m off), plain 95 m, penalised 335 m
		if l := pathLen(got); res != LegRouted || l < 94 || l > 101 {
			t.Fatal(split, res, pathLen(got))
		}
	}
}

// yJunction: a stem from the south reaches J at the origin; a branch leaves J
// south-west to K, a 143-degree turn from the stem. extra adds nodes/edges
// (node indices continue at 3).
func yJunction(k Kinds, extraPts []geo.Point, extra [][2]uint32) *Graph {
	pts := append([]geo.Point{m(0, -500), m(0, 0), m(-300, -400)}, extraPts...)
	edges := []EdgeIn{{0, 1, k, false, StructNone}, {1, 2, k, false, StructNone}}
	for _, e := range extra {
		edges = append(edges, EdgeIn{e[0], e[1], k, false, StructNone})
	}
	return mkGraph(pts, edges)
}

// Stops for yJunction: a on the stem 100 m before J (64 m from the branch,
// outside the 60 m tram radius), b on the branch 400 m from J.
var yA, yB = m(5, -100), m(-237, -324)

func TestLeg_RailAvoidsAcuteTurn(t *testing.T) {
	if _, res := NewRouter(yJunction(KindTram, nil, nil)).Leg(yA, yB, KindTram); res == LegRouted {
		t.Fatal("tram took the acute turn at J")
	}
	pts, res := NewRouter(yJunction(KindBus, nil, nil)).Leg(yA, yB, KindBus)
	if want := 100 + 400.0; res != LegRouted || math.Abs(pathLen(pts)-want) > 2 {
		t.Fatal("bus", res, pathLen(pts), want)
	}

	// a balloon loop north of J: J-N, N-L1-L2-L3-N, no turn above 90 degrees
	loop := []geo.Point{m(0, 20), m(20, 40), m(0, 60), m(-20, 40)}
	g := yJunction(KindTram, loop, [][2]uint32{{1, 3}, {3, 4}, {4, 5}, {5, 6}, {6, 3}})
	pts, res = NewRouter(g).Leg(yA, yB, KindTram)
	if want := 100 + 20 + 4*math.Hypot(20, 20) + 20 + 400; res != LegRouted || math.Abs(pathLen(pts)-want) > 3 {
		t.Fatal("balloon", res, pathLen(pts), want)
	}
}

func TestLeg_RailNeverReversesInsideLeg(t *testing.T) {
	// a dead-end spur continues north from J to D: the only way onto the branch
	// is to reverse at D, which a leg never does
	g := yJunction(KindTram, []geo.Point{m(0, 50)}, [][2]uint32{{1, 3}})
	if pts, res := NewRouter(g).Leg(yA, yB, KindTram); res == LegRouted {
		t.Fatal("reversed at the stub", pathLen(pts))
	}
	// with the balloon loop as well, the route takes the loop, not the shorter stub
	loop := []geo.Point{m(0, 20), m(20, 40), m(0, 60), m(-20, 40)}
	// nodes 3..6 the loop, 7 a stub leaving J to the south-east
	g = yJunction(KindTram, append(loop, m(40, -20)), [][2]uint32{{1, 3}, {3, 4}, {4, 5}, {5, 6}, {6, 3}, {1, 7}})
	pts, res := NewRouter(g).Leg(yA, yB, KindTram)
	if want := 100 + 20 + 4*math.Hypot(20, 20) + 20 + 400; res != LegRouted || math.Abs(pathLen(pts)-want) > 3 {
		t.Fatal(res, pathLen(pts), want)
	}
	if minDist(pts, m(40, -20)) < 20 {
		t.Fatal("entered the stub", pts)
	}
}

func TestLeg_SwitchAtStopNodeAllowsAnyHeading(t *testing.T) {
	// mainline C(0,500) - J(0,0) - A(0,-500), branch J - B(100,500) on the C
	// side. Node order puts C-J first, so the old one-hit-per-point rule kept
	// C-J, arriving at J from C, and J -> B was a 169-degree turn.
	g := mkGraph([]geo.Point{m(0, 500), m(0, 0), m(0, -500), m(100, 500)},
		[]EdgeIn{{0, 1, KindTram, false, StructNone}, {1, 2, KindTram, false, StructNone}, {1, 3, KindTram, false, StructNone}})
	a, b := m(-40, 0), m(82, 400) // a projects onto J for all three edges
	pts, res := NewRouter(g).Leg(a, b, KindTram)
	if res != LegRouted {
		t.Fatal(res)
	}
	if want := geo.Haversine(m(0, 0), m(80, 400)); math.Abs(pathLen(pts)-want) > 3 {
		t.Fatal(pathLen(pts), want, pts)
	}
}

func TestLeg_ShortEdgeHeadings(t *testing.T) {
	// a straight west-east line with a 0.36 m jog that points back by 124 degrees
	g := mkGraph([]geo.Point{m(-500, 0), m(0, 0), m(-0.2, 0.3), m(500, 0.3)},
		[]EdgeIn{{0, 1, KindTram, false, StructNone}, {1, 2, KindTram, false, StructNone}, {2, 3, KindTram, false, StructNone}})
	if pts, res := NewRouter(g).Leg(m(-300, 3), m(300, 3), KindTram); res != LegRouted || math.Abs(pathLen(pts)-600) > 2 {
		t.Fatal("jog blocked the straight run", res, pathLen(pts))
	}
	// a 150-degree turn split over two 1 m edges (75 degrees at each node)
	turn := func(deg, d float64) geo.Point {
		r := deg * math.Pi / 180
		return geo.Point{d * math.Cos(r), d * math.Sin(r)}
	}
	p2, p3 := turn(75, 1), turn(75, 1)
	p3 = geo.Point{p2[0] + turn(150, 1)[0], p2[1] + turn(150, 1)[1]}
	p4 := geo.Point{p3[0] + turn(150, 1000)[0], p3[1] + turn(150, 1000)[1]}
	b := geo.Point{p3[0] + turn(150, 600)[0], p3[1] + turn(150, 600)[1] + 3}
	g = mkGraph([]geo.Point{m(-600, 0), m(0, 0), m(p2[0], p2[1]), m(p3[0], p3[1]), m(p4[0], p4[1])},
		[]EdgeIn{{0, 1, KindTram, false, StructNone}, {1, 2, KindTram, false, StructNone}, {2, 3, KindTram, false, StructNone}, {3, 4, KindTram, false, StructNone}})
	if pts, res := NewRouter(g).Leg(m(-300, 5), m(b[0], b[1]), KindTram); res == LegRouted {
		t.Fatal("took the 150-degree turn over short edges", pathLen(pts))
	}
}

func TestLeg_CutOffFallsBackToPassingCandidate(t *testing.T) {
	// straight 10 m. Direct: 10 m on the bottom edge, 20 m off at each end
	// (penalised 90). Search: a and b sit on nodes N1 and N4 (offset 0) of the
	// detour N1-N2-N3-N4 (75 m plain, penalised 75) which fails 3 x 10 m.
	g := mkGraph([]geo.Point{m(-50, 0), m(0, 0), m(-10, -20), m(20, -20), m(10, 0), m(60, 0)},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}, {3, 4, KindRail, false, StructNone}, {4, 5, KindRail, false, StructNone}})
	pts, res := NewRouter(g).Leg(m(0, 0), m(10, 0), KindRail)
	if res != LegRouted || math.Abs(pathLen(pts)-10) > 0.5 || math.Abs(pts[0][1]-m(0, -20)[1]) > 1e-6 {
		t.Fatal(res, pathLen(pts), pts)
	}
}

func TestLeg_TurnVerdictIndependentOfApproach(t *testing.T) {
	// Two tracks from S meet at M and share the 3 m edge M-X; at X a branch
	// leaves 110 degrees to the right. The cheaper approach A2 arrives at M
	// heading 60 degrees; measured along that history over 10 m the move at X
	// would be about 153 degrees. Along the graph the walk back from X stops
	// at the branch M, the heading is M -> X (east) and the move is legal.
	// X is a switch: the track also runs on east to Z.
	dir := func(deg, d float64) (float64, float64) {
		r := deg * math.Pi / 180
		return d * math.Cos(r), d * math.Sin(r)
	}
	yx, yy := dir(-110, 400)
	bx, by := dir(-110, 150)
	g := mkGraph([]geo.Point{m(-300, -5), m(-5, -8.66), m(0, 0), m(3, 0), m(3+yx, yy), m(-150, 40), m(-20, 0), m(400, 0)},
		[]EdgeIn{{0, 1, KindTram, false, StructNone}, {1, 2, KindTram, false, StructNone}, {2, 3, KindTram, false, StructNone}, {3, 4, KindTram, false, StructNone},
			{0, 5, KindTram, false, StructNone}, {5, 6, KindTram, false, StructNone}, {6, 2, KindTram, false, StructNone}, {3, 7, KindTram, false, StructNone}})
	pts, res := NewRouter(g).Leg(m(-300, -2), m(3+bx, by), KindTram)
	if res != LegRouted {
		t.Fatal(res)
	}
	if want := geo.Haversine(m(-300, -5), m(-5, -8.66)) + 10 + 3 + 150; math.Abs(pathLen(pts)-want) > 3 {
		t.Fatal(pathLen(pts), want)
	}
}

// busAndRoad is a bus-route road 0-1-2 bending 300 m north, and a plain road
// 0-3-2 straight between its ends that runs on 1 km east to node 4.
func busAndRoad() *Graph {
	return mkGraph([]geo.Point{m(0, 0), m(500, 300), m(1000, 0), m(500, 0), m(2000, 0)},
		[]EdgeIn{{0, 1, KindBus, false, StructNone}, {1, 2, KindBus, false, StructNone}, {0, 3, KindRoad, false, StructNone}, {3, 2, KindRoad, false, StructNone}, {2, 4, KindRoad, false, StructNone}})
}

func TestLeg_BusKeepsToRouteWaysWhenTheyConnect(t *testing.T) {
	pts, res := NewRouter(busAndRoad()).Leg(m(0, 5), m(1000, 5), KindBus)
	if res != LegRouted || minDist(pts, m(500, 300)) > 1 {
		t.Fatal(res, pts)
	}
}

func TestLeg_BusFallsBackToOtherRoads(t *testing.T) {
	r := NewRouter(busAndRoad())
	// the second stop is on a road no bus relation covers
	a, b := m(0, 5), m(1900, 5)
	pts, res := r.Leg(a, b, KindBus)
	if res != LegRouted || math.Abs(pathLen(pts)-1900) > 5 {
		t.Fatal(res, pathLen(pts), pts)
	}
	// rail never takes a road
	if _, res := r.Leg(a, b, KindsFor(gtfs.ModeRail)); res == LegRouted {
		t.Fatal(res)
	}
}
