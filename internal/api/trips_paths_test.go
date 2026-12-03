package api

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/index"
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
	api.st.Store(&state{snap, index.New(snap)})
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
	a.st.Store(&state{&snap, a.st.Load().idx})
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
