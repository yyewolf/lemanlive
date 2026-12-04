package api

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
	"lemanlive/internal/timetable"
)

// pathsAPI serves a hand-built snapshot with three trips on 2026-12-02: a and
// b share one stop sequence (and so one Path slice) at different times, c runs
// another sequence.
func pathsAPI(t *testing.T) (*API, [][2]float64, [][2]float64) {
	t.Helper()
	pathAB := [][2]float64{{6.10, 46.20}, {6.12, 46.21}, {6.14, 46.22}}
	pathC := [][2]float64{{6.10, 46.20}, {6.13, 46.20}}
	day := gtfs.DayOf(at(8, 0), zurich)
	mid := at(0, 0).Unix()
	mk := func(id string, start int32, path [][2]float64, dist []float32) timetable.Trip {
		st := make([]timetable.StopTime, len(dist))
		for i, d := range dist {
			st[i] = timetable.StopTime{Stop: uint32(i), Arr: start + int32(i)*300, Dep: start + int32(i)*300 + 20, Dist: d}
		}
		return timetable.Trip{
			ID: id, Day: day, Mode: gtfs.ModeBus, Stops: st, Path: path,
			Start: mid + int64(start), End: mid + int64(start) + int64(len(dist)-1)*300,
			BBox: [4]float64{6.10, 46.20, 6.14, 46.22},
		}
	}
	a := mk("a", 8*3600, pathAB, []float32{0.4, 1500.5, 3000.49})
	b := mk("b", 8*3600+120, pathAB, []float32{0.4, 1500.5, 3000.49})
	c := mk("c", 8*3600+60, pathC, []float32{0, 2399.6})
	// Trips must be sorted by Start: a, c, b.
	snap := &timetable.Snapshot{Stops: []timetable.Stop{{Name: "S0"}, {Name: "S1"}, {Name: "S2"}}, Trips: []timetable.Trip{a, c, b}, ByID: map[string]int{"a": 0, "c": 1, "b": 2}}
	api := New(loadedStore(t), NoDelays{}, func() time.Time { return at(8, 3) })
	api.st.Store(newState(snap))
	return api, pathAB, pathC
}

func TestListTrips_SharedPathsOnce(t *testing.T) {
	a, pathAB, pathC := pathsAPI(t)
	out, err := a.listTrips(nil, &tripsIn{BBox: "6.0,46.1,6.4,46.3", Zoom: 12})
	if err != nil {
		t.Fatal(err)
	}
	r := out.Body
	if len(r.Trips) != 3 {
		t.Fatalf("trips = %d", len(r.Trips))
	}
	byID := map[string]TripDTO{}
	for _, tr := range r.Trips {
		byID[tr.ID] = tr
		if tr.Path != "" {
			t.Errorf("%s: inline path %q in a list response", tr.ID, tr.Path)
		}
	}
	if len(r.Paths) != 2 {
		t.Fatalf("paths = %d, want 2: %q", len(r.Paths), r.Paths)
	}
	if byID["a"].PathRef != byID["b"].PathRef {
		t.Errorf("a and b refs differ: %d %d", byID["a"].PathRef, byID["b"].PathRef)
	}
	if byID["c"].PathRef == byID["a"].PathRef {
		t.Errorf("c shares a's ref %d", byID["c"].PathRef)
	}
	if got, want := r.Paths[byID["a"].PathRef], timetable.EncodePolyline(pathAB); got != want {
		t.Errorf("a path = %q, want %q", got, want)
	}
	if got, want := r.Paths[byID["c"].PathRef], timetable.EncodePolyline(pathC); got != want {
		t.Errorf("c path = %q, want %q", got, want)
	}
}

// byIDDelays has delay data for the trips it names only.
type byIDDelays map[string][][2]int32

func (d byIDDelays) For(id string) ([][2]int32, bool, bool) { v, ok := d[id]; return v, false, ok }
func (byIDDelays) FeedStatus(string) (time.Time, bool)      { return at(8, 8), true }

// A trip whose scheduled end is past and that has no delay data is not sent
// (the client would drop it on its first frame), nor is a path only it used.
// With delay data it is judged by its delayed end, as before.
func TestListTrips_SkipsTripsAlreadyOver(t *testing.T) {
	a, pathAB, pathC := pathsAPI(t)
	// a ends 08:10:00, c 08:06:00, b 08:12:00.
	a.clock = func() time.Time { return at(8, 11) }
	ids := func(r TripsResponse) string {
		var out []string
		for _, tr := range r.Trips {
			out = append(out, tr.ID)
		}
		return strings.Join(out, ",")
	}
	out, err := a.listTrips(nil, &tripsIn{BBox: "6.0,46.1,6.4,46.3", Zoom: 12})
	if err != nil {
		t.Fatal(err)
	}
	r := out.Body
	if got := ids(r); got != "b" {
		t.Fatalf("trips = %q, want b", got)
	}
	if len(r.Paths) != 1 || r.Paths[0] != timetable.EncodePolyline(pathAB) || r.Trips[0].PathRef != 0 {
		t.Errorf("paths = %q ref %d, want only b's", r.Paths, r.Trips[0].PathRef)
	}

	// c is 6 minutes late at its last stop: arrives 08:12, still running.
	a.delays = byIDDelays{"c": {{0, 0}, {360, 360}}}
	out, _ = a.listTrips(nil, &tripsIn{BBox: "6.0,46.1,6.4,46.3", Zoom: 12})
	r = out.Body
	if got := ids(r); got != "c,b" {
		t.Fatalf("with c late: trips = %q, want c,b", got)
	}
	if len(r.Paths) != 2 || r.Paths[find(r, "c").PathRef] != timetable.EncodePolyline(pathC) {
		t.Errorf("with c late: paths = %q", r.Paths)
	}

	// A trip ending in this very second is still sent.
	a.delays = NoDelays{}
	a.clock = func() time.Time { return at(8, 10) }
	out, _ = a.listTrips(nil, &tripsIn{BBox: "6.0,46.1,6.4,46.3", Zoom: 12})
	if got := ids(out.Body); got != "a,b" {
		t.Errorf("at a's last arrival: trips = %q, want a,b", got)
	}
}

func TestListTrips_WireShape(t *testing.T) {
	a, _, _ := pathsAPI(t)
	out, _ := a.listTrips(nil, &tripsIn{BBox: "6.0,46.1,6.4,46.3", Zoom: 12})
	raw, err := json.Marshal(out.Body)
	if err != nil {
		t.Fatal(err)
	}
	s := string(raw)
	if !strings.Contains(s, `"paths":["`) {
		t.Errorf("no paths array: %s", s)
	}
	if strings.Contains(s, `"path":`) {
		t.Errorf("list response has an inline path: %s", s)
	}
	if n := strings.Count(s, `"pathRef":`); n != 3 {
		t.Errorf("pathRef on %d trips, want 3: %s", n, s)
	}
	// Whole metres: integers, no fraction or exponent.
	if !strings.Contains(s, `"stops":[[28800,28820,0],[29100,29120,1501],[29400,29420,3000]]`) {
		t.Errorf("stops not whole metres: %s", s)
	}
}

func TestWholeMetres(t *testing.T) {
	for _, c := range []struct {
		in   float32
		want float64
	}{{0, 0}, {0.4, 0}, {0.5, 1}, {1500.5, 1501}, {3000.49, 3000}, {2399.6, 2400}} {
		tr := &timetable.Trip{Stops: []timetable.StopTime{{Dist: c.in}}}
		if got := toDTO(tr).Stops[0][2]; got != c.want {
			t.Errorf("dist %v -> %v, want %v", c.in, got, c.want)
		}
	}
}

func TestInlinePathKept(t *testing.T) {
	a, pathAB, _ := pathsAPI(t)
	// The single-trip endpoint and SSE events (toDTO) keep an inline path.
	out, err := a.getTrip(nil, &tripIn{ID: "a"})
	if err != nil {
		t.Fatal(err)
	}
	if want := timetable.EncodePolyline(pathAB); out.Body.Path != want || out.Body.PathRef != 0 {
		t.Errorf("detail path = %q ref %d", out.Body.Path, out.Body.PathRef)
	}
}

func TestStatus_Geometry(t *testing.T) {
	a, _, _ := pathsAPI(t)
	snap := *a.st.Load().snap
	snap.Feeds = []timetable.FeedInfo{
		{ID: "ch", Geometry: map[string]int{"routed": 7, "no_match": 1, "no_path": 2, "too_long": 3, "straight_mode": 4, "paths": 5}},
		{ID: "none"},
	}
	a.st.Store(&state{snap: &snap, idx: a.st.Load().idx, stops: a.st.Load().stops})
	out, err := a.getStatus(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(out.Body)
	s := string(raw)
	want := `"geometry":{"no_match":1,"no_path":2,"paths":5,"routed":7,"straight_mode":4,"too_long":3}`
	if !strings.Contains(s, want) {
		t.Errorf("status = %s, want %s", s, want)
	}
	if strings.Count(s, `"geometry"`) != 1 {
		t.Errorf("a feed without counts must omit geometry: %s", s)
	}
}

func TestStructsWholeMetres(t *testing.T) {
	tr := &timetable.Trip{Structs: []railgraph.Span{{From: 120.4, To: 980.6, Kind: railgraph.StructTunnel}, {From: 1500, To: 1600, Kind: railgraph.StructBridge}}}
	if got := toDTO(tr).Structs; !reflect.DeepEqual(got, [][3]float64{{120, 981, 1}, {1500, 1600, 2}}) {
		t.Fatal(got)
	}
	b, _ := json.Marshal(toDTO(&timetable.Trip{}))
	if strings.Contains(string(b), "structs") {
		t.Fatalf("a trip without structures sends none: %s", b)
	}
}
