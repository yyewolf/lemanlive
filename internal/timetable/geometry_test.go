package timetable

import (
	"math"
	"reflect"
	"runtime"
	"sync"
	"testing"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
)

// fakeRouter maps (from, to) points to canned legs; unknown pairs are NoMatch.
type fakeRouter struct {
	mu    sync.Mutex
	calls int
	legs  map[[2]geo.Point]fakeLeg
}

type fakeLeg struct {
	pts []geo.Point
	res railgraph.LegResult
}

func (f *fakeRouter) Leg(a, b geo.Point, _ railgraph.Kinds) ([]geo.Point, railgraph.LegResult) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	l, ok := f.legs[[2]geo.Point{a, b}]
	if !ok {
		return nil, railgraph.LegNoMatch
	}
	return l.pts, l.res
}

// Stops lie roughly 1.1 km apart along a parallel; the fake tracks wiggle.
var (
	ptA = geo.Point{6.10000, 46.20000}
	ptB = geo.Point{6.11500, 46.20000}
	ptC = geo.Point{6.13000, 46.20000}
)

func feedOf(stops []geo.Point) *FeedData {
	fd := &FeedData{}
	for i, p := range stops {
		fd.Stops = append(fd.Stops, Stop{ID: string(rune('A' + i)), Lon: p[0], Lat: p[1]})
	}
	return fd
}

func addTrip(fd *FeedData, mode gtfs.Mode, id string, seq ...uint32) {
	st := make([]StopTime, len(seq))
	path := make([][2]float64, len(seq))
	for i, s := range seq {
		st[i] = StopTime{Stop: s, Arr: int32(i * 60), Dep: int32(i * 60)}
		path[i] = [2]float64{fd.Stops[s].Lon, fd.Stops[s].Lat}
	}
	fd.Trips = append(fd.Trips, Trip{ID: id, Mode: mode, Stops: st, Path: path})
}

func rev(p []geo.Point) []geo.Point {
	o := make([]geo.Point, len(p))
	for i, x := range p {
		o[len(p)-1-i] = x
	}
	return o
}

func cumHaversine(p [][2]float64) float64 {
	var d float64
	for i := 1; i < len(p); i++ {
		d += geo.Haversine(p[i-1], p[i])
	}
	return d
}

func dists(t Trip) []float64 {
	d := make([]float64, len(t.Stops))
	for i, s := range t.Stops {
		d[i] = float64(s.Dist)
	}
	return d
}

// decodeForTest mirrors web/src/lib/polyline.ts.
func decodeForTest(s string) [][2]float64 {
	var out [][2]float64
	var lat, lon, i int
	next := func() int {
		var res, shift int
		for {
			b := int(s[i]) - 63
			i++
			res |= (b & 0x1f) << shift
			shift += 5
			if b < 0x20 {
				break
			}
		}
		if res&1 != 0 {
			return ^(res >> 1)
		}
		return res >> 1
	}
	for i < len(s) {
		lat += next()
		lon += next()
		out = append(out, [2]float64{float64(lon) / 1e5, float64(lat) / 1e5})
	}
	return out
}

func r5(p geo.Point) geo.Point { return geo.Round5(p) }

// mid returns a point offset from the A-B line so the leg is a real bend.
func bend(a, b geo.Point, dlat float64) geo.Point {
	return geo.Point{(a[0] + b[0]) / 2, (a[1]+b[1])/2 + dlat}
}

// snap returns where the real router would put a stop: beside it, on the track.
func snap(p geo.Point) geo.Point { return geo.Point{p[0], p[1] + 0.0009} } // about 100 m

func routes() *fakeRouter {
	bAB := bend(snap(ptA), snap(ptB), 0.001)
	bBC := bend(snap(ptB), snap(ptC), 0.001)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	ab := []geo.Point{snap(ptA), bAB, snap(ptB)}
	bc := []geo.Point{snap(ptB), bBC, {snap(ptC)[0] + 0.01, snap(ptC)[1]}} // overshoots C, which is a terminus
	f.legs[[2]geo.Point{ptA, ptB}] = fakeLeg{ab, railgraph.LegRouted}
	f.legs[[2]geo.Point{ptB, ptA}] = fakeLeg{rev(ab), railgraph.LegRouted}
	f.legs[[2]geo.Point{ptB, ptC}] = fakeLeg{bc, railgraph.LegRouted}
	f.legs[[2]geo.Point{ptC, ptB}] = fakeLeg{rev(bc), railgraph.LegRouted}
	return f
}

func TestApply_ReversalAndRepeatStop(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2, 1)
	ApplyGeometry(fd, routes())
	d := dists(fd.Trips[0])
	if d[0] != 0 {
		t.Fatal("first dist must be 0", d)
	}
	for i := 1; i < len(d); i++ {
		if d[i] < d[i-1] {
			t.Fatal("decreasing", d)
		}
	}
	if math.Abs((d[3]-d[2])-(d[2]-d[1])) > 1 {
		t.Fatal("return leg must equal outbound leg", d)
	}
	tr := fd.Trips[0]
	assertStopsOnPath(t, tr)
}

// assertStopsOnPath checks every stop's Dist matches a vertex of the polyline.
func assertStopsOnPath(t *testing.T, tr Trip) {
	t.Helper()
	dec := decodeForTest(EncodePolyline(tr.Path))
	cum := make([]float64, len(dec))
	for i := 1; i < len(dec); i++ {
		cum[i] = cum[i-1] + geo.Haversine(dec[i-1], dec[i])
	}
	for _, s := range tr.Stops {
		found := false
		for _, c := range cum {
			if math.Abs(c-float64(s.Dist)) < 0.5 {
				found = true
			}
		}
		if !found {
			t.Fatalf("stop %d at dist %v is not on the polyline", s.Stop, s.Dist)
		}
	}
}

func contains(path [][2]float64, p geo.Point) bool {
	for _, q := range path {
		if q == r5(p) {
			return true
		}
	}
	return false
}

func TestApply_MixedFallback(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	f := routes()
	delete(f.legs, [2]geo.Point{ptB, ptC})
	ApplyGeometry(fd, f)
	g := fd.Info.Geometry
	if g["routed"] != 1 || g["no_match"] != 1 {
		t.Fatal(g)
	}
	tr := fd.Trips[0]
	last := tr.Path[len(tr.Path)-2:]
	if last[0] != r5(snap(ptB)) || last[1] != r5(ptC) {
		t.Fatal("B->C must be a straight segment from B's snap to C", last)
	}
	if len(tr.Path) != 4 { // snapA, bend, snapB, C
		t.Fatal(tr.Path)
	}
	d := dists(tr)
	if d[0] != 0 || d[1] <= d[0] || d[2] <= d[1] {
		t.Fatal(d)
	}
	assertStopsOnPath(t, tr)
	if tr.BBox[3] < ptA[1]+0.001-1e-9 {
		t.Fatal("bbox must cover the routed bend", tr.BBox)
	}
}

func TestApply_BoatAndCableCarStayStraight(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeBoat, "t", 0, 1, 2)
	f := routes()
	ApplyGeometry(fd, f)
	if f.calls != 0 {
		t.Fatal("router called", f.calls)
	}
	want := [][2]float64{r5(ptA), r5(ptB), r5(ptC)}
	got := fd.Trips[0].Path
	if len(got) != 3 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatal(got)
	}
	if fd.Info.Geometry["straight_mode"] != 2 {
		t.Fatal(fd.Info.Geometry)
	}
}

func TestApply_SharedPathAcrossTrips(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1, 2)
	addTrip(fd, gtfs.ModeRail, "t2", 0, 1, 2) // own Stops slice, same sequence
	fd.Trips[1].Stops[0].Dep = 999
	f := routes()
	ApplyGeometry(fd, f)
	if &fd.Trips[0].Path[0] != &fd.Trips[1].Path[0] {
		t.Fatal("path not shared")
	}
	if f.calls != 2 {
		t.Fatal("legs not cached", f.calls)
	}
	if fd.Info.Geometry["paths"] != 1 {
		t.Fatal(fd.Info.Geometry)
	}
	a, b := dists(fd.Trips[0]), dists(fd.Trips[1])
	for i := range a {
		if a[i] != b[i] {
			t.Fatal(a, b)
		}
	}
	if fd.Trips[1].Stops[0].Dep != 999 {
		t.Fatal("times must be untouched")
	}
}

func TestApply_ModeSplitsSharing(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1)
	addTrip(fd, gtfs.ModeBoat, "t2", 0, 1)
	ApplyGeometry(fd, routes())
	if len(fd.Trips[0].Path) == len(fd.Trips[1].Path) {
		t.Fatal("rail should be routed (3 points), boat straight (2)")
	}
	if fd.Info.Geometry["paths"] != 2 {
		t.Fatal(fd.Info.Geometry)
	}
}

func TestApply_DistMatchesDecodedPolyline(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeTram, "t", 0, 1, 2)
	ApplyGeometry(fd, routes())
	tr := fd.Trips[0]
	decoded := decodeForTest(EncodePolyline(tr.Path))
	if math.Abs(cumHaversine(decoded)-float64(tr.Stops[len(tr.Stops)-1].Dist)) > 0.5 {
		t.Fatal(cumHaversine(decoded), tr.Stops)
	}
}

func TestApply_SimplifiesAt5m(t *testing.T) {
	line := func(bendDLat float64) *fakeRouter {
		var pts []geo.Point
		for i := 0; i <= 99; i++ {
			f := float64(i) / 99
			p := geo.Point{ptA[0] + f*(ptB[0]-ptA[0]), ptA[1]}
			if i%2 == 1 && i < 99 { // ends stay on the snaps
				p[1] += 0.00001 // about 1.1 m
			}
			p[1] += bendDLat * (1 - math.Abs(float64(i-50))/50) // triangular bump
			pts = append(pts, p)
		}
		r := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
		r.legs[[2]geo.Point{ptA, ptB}] = fakeLeg{pts, railgraph.LegRouted}
		return r
	}
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1)
	ApplyGeometry(fd, line(0))
	if got := fd.Trips[0].Path; len(got) != 2 || got[0] != r5(ptA) || got[1] != r5(ptB) {
		t.Fatal(got)
	}
	fd = feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1)
	ApplyGeometry(fd, line(0.00011)) // about 12 m
	if len(fd.Trips[0].Path) != 3 {
		t.Fatal(fd.Trips[0].Path)
	}
}

func TestApply_NilRouterNoop(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1)
	fd.Trips[0].Stops[1].Dist = 123
	ApplyGeometry(fd, nil)
	if len(fd.Trips[0].Path) != 2 || fd.Trips[0].Stops[1].Dist != 123 || fd.Info.Geometry != nil {
		t.Fatal(fd.Trips[0])
	}
}

func TestApply_ConsecutiveSameStop(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t", 0, 0, 1)
	ApplyGeometry(fd, routes())
	d := dists(fd.Trips[0])
	if d[0] != 0 || d[1] != 0 || d[2] <= 0 {
		t.Fatal(d)
	}
	assertStopsOnPath(t, fd.Trips[0])
}

// routedLeg adds a routed leg from the snap of a through interior to the snap of b.
func routedLeg(f *fakeRouter, a, b geo.Point, interior ...geo.Point) {
	pts := append(append([]geo.Point{snap(a)}, interior...), snap(b))
	f.legs[[2]geo.Point{a, b}] = fakeLeg{pts, railgraph.LegRouted}
}

func TestApply_NoSpurAtStops(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	routedLeg(f, ptA, ptB)
	routedLeg(f, ptB, ptC)
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	for _, p := range []geo.Point{ptA, ptB, ptC} {
		if contains(tr.Path, p) {
			t.Fatal("stop coordinates in path", tr.Path)
		}
	}
	want := geo.Haversine(snap(ptA), snap(ptC))
	if got := cumHaversine(tr.Path); math.Abs(got-want) > 1 {
		t.Fatal("spur: length", got, "want", want)
	}
	if d := dists(tr); math.Abs(d[2]-want) > 1 || d[0] != 0 {
		t.Fatal(d)
	}
}

func TestApply_MixedMiddleStopsUseSnaps(t *testing.T) {
	stops := []geo.Point{ptA, ptB, ptC, {6.14500, 46.20000}}
	ptD := stops[3]
	fd := feedOf(stops)
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2, 3)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	routedLeg(f, ptA, ptB)
	routedLeg(f, ptC, ptD)
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	want := [][2]float64{r5(snap(ptA)), r5(snap(ptB)), r5(snap(ptC)), r5(snap(ptD))}
	if len(tr.Path) != 4 {
		t.Fatal(tr.Path)
	}
	for i := range want {
		if tr.Path[i] != want[i] {
			t.Fatal(tr.Path)
		}
	}
	for _, p := range stops {
		if contains(tr.Path, p) {
			t.Fatal("own coordinates present", tr.Path)
		}
	}
	assertStopsOnPath(t, tr)
}

func TestApply_UnroutedAroundStopUsesOwnCoords(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	ApplyGeometry(fd, &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}})
	tr := fd.Trips[0]
	if len(tr.Path) != 3 || tr.Path[1] != r5(ptB) {
		t.Fatal(tr.Path)
	}
}

func TestApply_ArrivalAndDepartureSnapsDiffer(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	arrive := geo.Point{ptB[0] - 0.0002, ptB[1] + 0.0009}
	depart := geo.Point{ptB[0] + 0.0002, ptB[1] + 0.0013} // off the line, survives simplification
	f.legs[[2]geo.Point{ptA, ptB}] = fakeLeg{[]geo.Point{snap(ptA), arrive}, railgraph.LegRouted}
	f.legs[[2]geo.Point{ptB, ptC}] = fakeLeg{[]geo.Point{depart, snap(ptC)}, railgraph.LegRouted}
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	want := [][2]float64{r5(snap(ptA)), r5(arrive), r5(depart), r5(snap(ptC))}
	if len(tr.Path) != 4 {
		t.Fatal(tr.Path)
	}
	for i := range want {
		if tr.Path[i] != want[i] {
			t.Fatal(tr.Path)
		}
	}
	if d := float64(tr.Stops[1].Dist); math.Abs(d-geo.Haversine(want[0], want[1])) > 0.5 {
		t.Fatal("stop dist must be at the arriving end", d)
	}
}

func TestApply_OnePointLeg(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	f.legs[[2]geo.Point{ptA, ptB}] = fakeLeg{[]geo.Point{snap(ptA)}, railgraph.LegRouted}
	routedLeg(f, ptB, ptC)
	ApplyGeometry(fd, f)
	d := dists(fd.Trips[0])
	for i := 1; i < len(d); i++ {
		if d[i] < d[i-1] {
			t.Fatal(d)
		}
	}
	// the one-point leg A-B counts as unrouted: straight from A to B's departing snap
	if want := geo.Haversine(r5(ptA), r5(snap(ptB))); math.Abs(d[1]-want) > 1 || d[2] <= d[1] {
		t.Fatal(d, want)
	}
}

// concurrencyRouter records the most simultaneous Leg calls.
type concurrencyRouter struct {
	mu        sync.Mutex
	cur, peak int
}

func (c *concurrencyRouter) Leg(a, b geo.Point, _ railgraph.Kinds) ([]geo.Point, railgraph.LegResult) {
	c.mu.Lock()
	c.cur++
	c.peak = max(c.peak, c.cur)
	c.mu.Unlock()
	time.Sleep(2 * time.Millisecond)
	c.mu.Lock()
	c.cur--
	c.mu.Unlock()
	return []geo.Point{a, b}, railgraph.LegRouted
}

func TestApplyGeometry_CapsWorkers(t *testing.T) {
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(16))
	build := func() *FeedData {
		var pts []geo.Point
		for i := 0; i < 40; i++ {
			pts = append(pts, geo.Point{6.1 + float64(i)*0.01, 46.2})
		}
		fd := feedOf(pts)
		for i := uint32(0); i+1 < 40; i++ {
			addTrip(fd, gtfs.ModeRail, "t", i, i+1)
		}
		return fd
	}
	cr := &concurrencyRouter{}
	fd := build()
	ApplyGeometry(fd, cr)
	if cr.peak > maxRouteWorkers {
		t.Errorf("%d legs routed at once, want at most %d", cr.peak, maxRouteWorkers)
	}
	if fd.Info.Geometry["routed"] != 39 {
		t.Errorf("geometry %v, want 39 routed", fd.Info.Geometry)
	}
	// Same results with a single worker.
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	fd2 := build()
	ApplyGeometry(fd2, &concurrencyRouter{})
	for i := range fd.Trips {
		a, b := fd.Trips[i], fd2.Trips[i]
		if !reflect.DeepEqual(a.Path, b.Path) || a.BBox != b.BBox {
			t.Fatalf("trip %d: path differs between 16 and 1 procs", i)
		}
		for j := range a.Stops {
			if a.Stops[j].Dist != b.Stops[j].Dist {
				t.Fatalf("trip %d stop %d: Dist %v and %v differ between 16 and 1 procs", i, j, a.Stops[j].Dist, b.Stops[j].Dist)
			}
		}
	}
}

func TestApply_ZeroLengthLegBetweenDifferentStopsIsStraight(t *testing.T) {
	// A and B both project to the same track point: the leg is one point.
	mid := geo.Point{6.1075, 46.2005}
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{{ptA, ptB}: {[]geo.Point{mid}, railgraph.LegRouted}}}
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	if !reflect.DeepEqual(tr.Path, [][2]float64{r5(ptA), r5(ptB)}) {
		t.Fatal(tr.Path)
	}
	if fd.Info.Geometry["routed"] != 0 || fd.Info.Geometry["no_path"] != 1 {
		t.Fatal(fd.Info.Geometry)
	}
}

func TestApply_PathCollapsingOnRoundingFallsBackToStops(t *testing.T) {
	// a routed leg whose two points round to one 1e-5 degree point
	p, q := geo.Point{6.107501, 46.200001}, geo.Point{6.107502, 46.200002}
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{{ptA, ptB}: {[]geo.Point{p, q}, railgraph.LegRouted}}}
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	if !reflect.DeepEqual(tr.Path, [][2]float64{r5(ptA), r5(ptB)}) {
		t.Fatal(tr.Path)
	}
	if tr.Stops[1].Dist <= 0 {
		t.Fatal(tr.Stops)
	}
}

func TestApply_AllStopsAtOnePointGiveOnePoint(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptA})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1)
	ApplyGeometry(fd, &fakeRouter{})
	if tr := fd.Trips[0]; len(tr.Path) != 1 || tr.Stops[1].Dist != 0 {
		t.Fatal(tr.Path, tr.Stops)
	}
}

// mm converts local metres east/north of (6.1, 46.2) to a point.
func mm(x, y float64) geo.Point { return geo.Point{6.1 + x/77066.6, 46.2 + y/111195.0802} }

// jointTrip routes A -> B -> C with the given legs (nil = unrouted) and
// returns the trip after ApplyGeometry, checking the shared invariants: Dist
// non-decreasing and every Dist the cumulative length at a path vertex.
func jointTrip(t *testing.T, stops [3]geo.Point, ab, bc []geo.Point) Trip {
	t.Helper()
	fd := feedOf(stops[:])
	addTrip(fd, gtfs.ModeRail, "t", 0, 1, 2)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	if ab != nil {
		f.legs[[2]geo.Point{stops[0], stops[1]}] = fakeLeg{ab, railgraph.LegRouted}
	}
	if bc != nil {
		f.legs[[2]geo.Point{stops[1], stops[2]}] = fakeLeg{bc, railgraph.LegRouted}
	}
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	cum := []float64{0}
	for i := 1; i < len(tr.Path); i++ {
		cum = append(cum, cum[i-1]+geo.Haversine(tr.Path[i-1], tr.Path[i]))
	}
	for i, s := range tr.Stops {
		if i > 0 && s.Dist < tr.Stops[i-1].Dist {
			t.Fatal("Dist decreases", tr.Stops)
		}
		found := false
		for _, c := range cum {
			found = found || float32(c) == s.Dist
		}
		if !found {
			t.Fatal("Dist not at a vertex", s.Dist, cum)
		}
	}
	return tr
}

func maxX(path [][2]float64) float64 {
	m := math.Inf(-1)
	for _, p := range path {
		m = math.Max(m, p[0])
	}
	return m
}

func TestApply_TrimsShortOverlapAtRoutedJoint(t *testing.T) {
	// AB runs east to x=120; BC first comes back 10 m along it, then turns north
	stops := [3]geo.Point{mm(0, 3), mm(120, 3), mm(110, 100)}
	tr := jointTrip(t, stops,
		[]geo.Point{mm(0, 0), mm(100, 0), mm(120, 0)},
		[]geo.Point{mm(120, 0), mm(110, 0), mm(110, 100)})
	if x := maxX(tr.Path); x > mm(111, 0)[0] {
		t.Fatalf("stub kept: max x %.6f, path %v", x, tr.Path)
	}
	if d := float64(tr.Stops[1].Dist); math.Abs(d-109) > 1.5 {
		t.Fatal("B should sit at the cut", d)
	}
}

func TestApply_KeepsGenuineReversal(t *testing.T) {
	// BC goes 100 m back along AB: a terminus reversal, left as it is
	stops := [3]geo.Point{mm(0, 3), mm(100, 3), mm(0, 4)}
	tr := jointTrip(t, stops,
		[]geo.Point{mm(0, 0), mm(100, 0)},
		[]geo.Point{mm(100, 0), mm(0, 0)})
	if math.Abs(maxX(tr.Path)-r5(mm(100, 0))[0]) > 1e-9 || math.Abs(float64(tr.Stops[1].Dist)-100) > 1.5 {
		t.Fatal(tr.Path, tr.Stops)
	}
}

func TestApply_TrimsStubAtStraightJoint(t *testing.T) {
	// AB routed to x=130; BC is straight to C at (95, 50), turning back 125
	// degrees: the 35 m stub beyond C's foot is cut
	stops := [3]geo.Point{mm(0, 3), mm(130, 3), mm(95, 50)}
	tr := jointTrip(t, stops, []geo.Point{mm(0, 0), mm(100, 0), mm(130, 0)}, nil)
	if x := maxX(tr.Path); x > mm(96, 0)[0] {
		t.Fatalf("stub kept: max x %.6f, path %v", x, tr.Path)
	}
	if d := float64(tr.Stops[1].Dist); math.Abs(d-95) > 1.5 {
		t.Fatal("B should sit at the foot", d)
	}
	// the mirror: AB straight from A at (35, 50) to B, BC routed with a stub
	stops = [3]geo.Point{mm(35, 50), mm(0, 3), mm(130, 3)}
	tr = jointTrip(t, stops, nil, []geo.Point{mm(0, 0), mm(30, 0), mm(130, 0)})
	if p := tr.Path[1]; math.Abs(p[0]-r5(mm(35, 0))[0]) > 2e-5 {
		t.Fatal("head stub kept", tr.Path)
	}
}

// seqTrip routes one trip over stops (by index seq) with the given routed legs
// (keyed by the leg's first position in seq), with joint trimming on or off,
// and checks Dist is non-decreasing and at path vertices.
func seqTrip(t *testing.T, trim bool, stops []geo.Point, seq []uint32, legs map[int][]geo.Point) Trip {
	t.Helper()
	trimEnabled = trim
	defer func() { trimEnabled = true }()
	fd := feedOf(stops)
	addTrip(fd, gtfs.ModeRail, "t", seq...)
	f := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{}}
	for i, pts := range legs {
		f.legs[[2]geo.Point{stops[seq[i]], stops[seq[i+1]]}] = fakeLeg{pts, railgraph.LegRouted}
	}
	ApplyGeometry(fd, f)
	tr := fd.Trips[0]
	cum := []float64{0}
	for i := 1; i < len(tr.Path); i++ {
		cum = append(cum, cum[i-1]+geo.Haversine(tr.Path[i-1], tr.Path[i]))
	}
	for i, s := range tr.Stops {
		if i > 0 && s.Dist < tr.Stops[i-1].Dist {
			t.Fatal("Dist decreases", tr.Stops)
		}
		found := false
		for _, c := range cum {
			found = found || float32(c) == s.Dist
		}
		if !found {
			t.Fatal("Dist not at a vertex", s.Dist, cum)
		}
	}
	return tr
}

// sameTrip asserts the trip is exactly what it is without trimming.
func sameTrip(t *testing.T, stops []geo.Point, seq []uint32, legs map[int][]geo.Point) Trip {
	t.Helper()
	got, want := seqTrip(t, true, stops, seq, legs), seqTrip(t, false, stops, seq, legs)
	if !reflect.DeepEqual(got.Path, want.Path) || !reflect.DeepEqual(got.Stops, want.Stops) {
		t.Fatalf("trimmed:\n%v %v\nuntrimmed:\n%v %v", got.Path, got.Stops, want.Path, want.Stops)
	}
	return got
}

func TestApply_ShortReversalLegKept(t *testing.T) {
	// A->B 200 m east, B->C 30 m straight back west along the same track
	stops := []geo.Point{mm(0, 3), mm(200, 3), mm(170, 3)}
	sameTrip(t, stops, []uint32{0, 1, 2}, map[int][]geo.Point{
		0: {mm(0, 0), mm(200, 0)}, 1: {mm(200, 0), mm(170, 0)}})
}

func TestApply_ShortLegWithStraightNeighbourBehindKept(t *testing.T) {
	// a 30 m routed leg; the straight neighbour's other stop lies behind its start
	stops := []geo.Point{mm(0, 3), mm(30, 3), mm(-20, 10)}
	sameTrip(t, stops, []uint32{0, 1, 2}, map[int][]geo.Point{0: {mm(0, 0), mm(30, 0)}})
}

func TestApply_OverlapThreshold(t *testing.T) {
	legs := func(back float64) map[int][]geo.Point {
		return map[int][]geo.Point{
			0: {mm(0, 0), mm(100, 0), mm(200, 0)},
			1: {mm(200, 0), mm(200-back, 0), mm(200-back, 100)}}
	}
	// 37.5 m back plus the 2 m tolerance: an artefact under 40 m, trimmed
	stops := []geo.Point{mm(0, 3), mm(200, 3), mm(162.5, 100)}
	tr := seqTrip(t, true, stops, []uint32{0, 1, 2}, legs(37.5))
	if x := maxX(tr.Path); x > mm(165, 0)[0] {
		t.Fatalf("39 m overlap not trimmed: %v", tr.Path)
	}
	// 45 m back: a reversal, kept
	stops = []geo.Point{mm(0, 3), mm(200, 3), mm(155, 100)}
	sameTrip(t, stops, []uint32{0, 1, 2}, legs(45))
}

func TestApply_TwoTrimmedJointsAroundShortLeg(t *testing.T) {
	// B and C both have a 10 m out-and-back; the 40 m leg B->C between them
	// keeps at least two distinct points and C stays after B
	stops := []geo.Point{mm(0, 3), mm(100, 3), mm(100, 33), mm(90, 200)}
	tr := seqTrip(t, true, stops, []uint32{0, 1, 2, 3}, map[int][]geo.Point{
		0: {mm(0, 0), mm(100, 0)},
		1: {mm(100, 0), mm(90, 0), mm(90, 30), mm(100, 30)},
		2: {mm(100, 30), mm(90, 30), mm(90, 200)}})
	if x := maxX(tr.Path[1:]); x > mm(92, 0)[0] {
		t.Fatalf("stubs kept: %v", tr.Path)
	}
	if d := tr.Stops[2].Dist - tr.Stops[1].Dist; d < 20 {
		t.Fatal("short leg collapsed", tr.Stops)
	}
}

func TestApply_RepeatedStopJointTrimmed(t *testing.T) {
	// A, B, B, C: the joint is A->B / B->C across the zero-length B->B
	stops := []geo.Point{mm(0, 3), mm(120, 3), mm(110, 100)}
	tr := seqTrip(t, true, stops, []uint32{0, 1, 1, 2}, map[int][]geo.Point{
		0: {mm(0, 0), mm(100, 0), mm(120, 0)},
		2: {mm(120, 0), mm(110, 0), mm(110, 100)}})
	if x := maxX(tr.Path); x > mm(111, 0)[0] {
		t.Fatalf("stub kept: %v", tr.Path)
	}
	if tr.Stops[1].Dist != tr.Stops[2].Dist || math.Abs(float64(tr.Stops[1].Dist)-109) > 1.5 {
		t.Fatal(tr.Stops)
	}
}

// spanRouter is a fakeRouter that also reports one tunnel on every path it is asked about.
type spanRouter struct {
	*fakeRouter
	asked []railgraph.Kinds
	mu    sync.Mutex
}

func (s *spanRouter) Structures(path []geo.Point, ks railgraph.Kinds) []railgraph.Span {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.asked = append(s.asked, ks)
	return []railgraph.Span{{From: 100, To: 300, Kind: railgraph.StructTunnel}}
}

func TestApply_StructuresSharedWithThePath(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1, 2)
	addTrip(fd, gtfs.ModeRail, "t2", 0, 1, 2)
	addTrip(fd, gtfs.ModeBoat, "boat", 0, 1) // straight: no graph, no structures
	r := &spanRouter{fakeRouter: routes()}
	ApplyGeometry(fd, r)
	a, b := fd.Trips[0].Structs, fd.Trips[1].Structs
	if len(a) != 1 || a[0].Kind != railgraph.StructTunnel || &a[0] != &b[0] {
		t.Fatalf("%+v %+v", a, b)
	}
	if fd.Trips[2].Structs != nil {
		t.Fatal("a boat has no tunnels")
	}
	if len(r.asked) != 1 || r.asked[0] != railgraph.KindsFor(gtfs.ModeRail) {
		t.Fatalf("asked %v: once per distinct path, with the mode's kinds", r.asked)
	}
}

func TestApply_PlainLegRouterHasNoStructures(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeRail, "t1", 0, 1, 2)
	ApplyGeometry(fd, routes())
	if fd.Trips[0].Structs != nil {
		t.Fatal(fd.Trips[0].Structs)
	}
}
