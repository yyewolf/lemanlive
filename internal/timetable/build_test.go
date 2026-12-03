package timetable

import (
	"archive/zip"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
)

// zipDir zips the files of dir into a temp zip and returns its path.
func zipDir(t *testing.T, dir string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "feed.zip")
	out, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(out)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		w, err := zw.Create(e.Name())
		if err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(b); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

var chCfg = FeedConfig{ID: "ch", Name: "Mini", Attribution: "mini attribution"}

func build(t *testing.T, days ...gtfs.Day) *FeedData {
	t.Helper()
	fd, err := BuildFeed(chCfg, zipDir(t, "testdata/feed-mini"), days, zurich)
	if err != nil {
		t.Fatal(err)
	}
	return fd
}

var threeDays = []gtfs.Day{20261201, 20261202, 20261203}

func tripsByGTFS(fd *FeedData, id string) map[string]Trip {
	m := map[string]Trip{}
	for _, tr := range fd.Trips {
		if tr.GTFSTripID == id {
			m[tr.ID] = tr
		}
	}
	return m
}

func TestBuildFeed_Basics(t *testing.T) {
	fd := build(t, threeDays...)
	got := tripsByGTFS(fd, "t_rail")
	if len(got) != 3 {
		t.Fatalf("t_rail appears %d times, want 3", len(got))
	}
	for _, id := range []string{"ch:20261201:t_rail", "ch:20261202:t_rail", "ch:20261203:t_rail"} {
		if _, ok := got[id]; !ok {
			t.Errorf("missing %s", id)
		}
	}
	tr := got["ch:20261201:t_rail"]
	if tr.Feed != "ch" || tr.Line != "S10" || tr.Category != "S" || tr.Headsign != "Annemasse" ||
		tr.Operator != "Sihltal-Zürich-Uetliberg-Bahn" || tr.AgencyID != "78" || tr.Number != "1" || tr.Mode != gtfs.ModeRail || tr.Color != "" || tr.Day != 20261201 {
		t.Errorf("unexpected trip fields: %+v", tr)
	}
	if len(tr.Stops) != 3 || len(tr.Path) != 3 {
		t.Fatalf("stops = %d path = %d, want 3 and 3", len(tr.Stops), len(tr.Path))
	}
	want := Haversine(tr.Path[0], tr.Path[1]) + Haversine(tr.Path[1], tr.Path[2])
	if d := math.Abs(float64(tr.Stops[2].Dist) - want); d > 1 {
		t.Errorf("Stops[2].Dist = %v, want %v", tr.Stops[2].Dist, want)
	}
	if tr.Stops[0].Dist != 0 {
		t.Errorf("Stops[0].Dist = %v", tr.Stops[0].Dist)
	}
	mid := gtfs.Day(20261201).Midnight(zurich).Unix()
	if tr.Start != mid+8*3600 || tr.End != mid+8*3600+20*60 {
		t.Errorf("Start/End = %d/%d", tr.Start, tr.End)
	}
	if fd.Stops[tr.Stops[0].Stop].Name != "Genève, gare Cornavin" {
		t.Errorf("first stop = %+v", fd.Stops[tr.Stops[0].Stop])
	}
	if tr.BBox != [4]float64{6.1247, 46.1856, 6.2364, 46.2102} {
		t.Errorf("BBox = %v", tr.BBox)
	}
	if fd.Info.ID != "ch" || fd.Info.Name != "Mini" || fd.Info.Attribution != "mini attribution" ||
		fd.Info.Version != "v-mini" || fd.Info.Trips != len(fd.Trips) || fd.Info.Built.IsZero() {
		t.Errorf("info = %+v", fd.Info)
	}
}

func TestBuildFeed_PastMidnight(t *testing.T) {
	fd := build(t, threeDays...)
	tr, ok := tripsByGTFS(fd, "t_night")["ch:20261201:t_night"]
	if !ok {
		t.Fatal("t_night missing")
	}
	wantEnd := time.Date(2026, 12, 2, 1, 10, 0, 0, zurich).Unix()
	if tr.End != wantEnd {
		t.Errorf("End = %d, want %d", tr.End, wantEnd)
	}
	probe := time.Date(2026, 12, 2, 0, 30, 0, 0, zurich).Unix()
	if !(tr.Start <= probe && probe <= tr.End) {
		t.Errorf("trip %d..%d does not overlap 00:30", tr.Start, tr.End)
	}
}

func TestBuildFeed_Frequencies(t *testing.T) {
	fd := build(t, threeDays...)
	got := tripsByGTFS(fd, "t_tram_freq")
	if len(got) != 9 {
		t.Fatalf("%d copies, want 9", len(got))
	}
	mid := gtfs.Day(20261202).Midnight(zurich).Unix()
	for n, dep := range []int64{10 * 3600, 10*3600 + 600, 10*3600 + 1200} {
		id := "ch:20261202:t_tram_freq#" + string(rune('0'+n))
		tr, ok := got[id]
		if !ok {
			t.Fatalf("missing %s", id)
		}
		if tr.Start != mid+dep {
			t.Errorf("%s Start = %d, want %d", id, tr.Start, mid+dep)
		}
		if tr.End != mid+dep+300 || tr.Stops[0].Dep != int32(dep) {
			t.Errorf("%s End = %d Dep = %d", id, tr.End, tr.Stops[0].Dep)
		}
		if tr.Mode != gtfs.ModeTram {
			t.Errorf("mode = %v", tr.Mode)
		}
	}
}

func TestBuildFeed_Skips(t *testing.T) {
	fd := build(t, threeDays...)
	want := map[string]int{"bad_coords": 3, "single_stop": 3, "time_goes_back": 3, "mode_not_drawn": 1}
	if len(fd.Info.Skipped) != len(want) {
		t.Errorf("Skipped = %v, want %v", fd.Info.Skipped, want)
	}
	for k, v := range want {
		if fd.Info.Skipped[k] != v {
			t.Errorf("Skipped[%s] = %d, want %d", k, fd.Info.Skipped[k], v)
		}
	}
	for _, id := range []string{"t_bad_stop", "t_single", "t_back", "t_taxi"} {
		if n := len(tripsByGTFS(fd, id)); n != 0 {
			t.Errorf("%s present %d times", id, n)
		}
	}
}

func TestBuildFeed_CalendarDates(t *testing.T) {
	if n := len(tripsByGTFS(build(t, threeDays...), "t_x")); n != 0 {
		t.Errorf("t_x present %d times on weekdays", n)
	}
	fd := build(t, 20261204, 20261205)
	got := tripsByGTFS(fd, "t_x")
	if _, ok := got["ch:20261205:t_x"]; !ok || len(got) != 1 {
		t.Errorf("t_x = %v", got)
	}
}

func TestEncodePolyline(t *testing.T) {
	got := EncodePolyline([][2]float64{{-120.2, 38.5}, {-120.95, 40.7}, {-126.453, 43.252}})
	if want := "_p~iF~ps|U_ulLnnqC_mqNvxq`@"; got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestAssemble(t *testing.T) {
	a := &FeedData{
		Info:  FeedInfo{ID: "a", Trips: 2},
		Stops: []Stop{{ID: "a1"}, {ID: "a2"}},
		Trips: []Trip{
			{ID: "a:1:x", Start: 500, Stops: []StopTime{{Stop: 0}, {Stop: 1}}},
			{ID: "a:1:y", Start: 100, Stops: []StopTime{{Stop: 1}, {Stop: 0}}},
		},
	}
	b := &FeedData{
		Info:  FeedInfo{ID: "b", Trips: 1},
		Stops: []Stop{{ID: "b1"}, {ID: "b2"}},
		Trips: []Trip{{ID: "b:1:z", Start: 300, Stops: []StopTime{{Stop: 1}, {Stop: 0}}}},
	}
	now := time.Now()
	s := Assemble([]*FeedData{a, b}, now)
	if !s.Built.Equal(now) || len(s.Feeds) != 2 || len(s.Stops) != 4 || len(s.Trips) != 3 {
		t.Fatalf("snapshot = %+v", s)
	}
	for i := 1; i < len(s.Trips); i++ {
		if s.Trips[i-1].Start > s.Trips[i].Start {
			t.Error("trips not sorted by Start")
		}
	}
	for id, i := range s.ByID {
		if s.Trips[i].ID != id {
			t.Errorf("ByID[%s] = %d -> %s", id, i, s.Trips[i].ID)
		}
	}
	z := s.Trips[s.ByID["b:1:z"]]
	if s.Stops[z.Stops[0].Stop].ID != "b2" || s.Stops[z.Stops[1].Stop].ID != "b1" {
		t.Errorf("b trip stops not re-indexed: %+v", z.Stops)
	}
	y := s.Trips[s.ByID["a:1:y"]]
	if s.Stops[y.Stops[0].Stop].ID != "a2" {
		t.Errorf("a trip stops wrongly re-indexed: %+v", y.Stops)
	}
	// the inputs must stay untouched
	if b.Trips[0].Stops[0].Stop != 1 {
		t.Error("Assemble mutated its input")
	}
}

func TestBuildFeed_KeepsDidok(t *testing.T) {
	fd := build(t, threeDays...)
	tr := tripsByGTFS(fd, "t_rail")["ch:20261202:t_rail"]
	if got := fd.Stops[tr.Stops[0].Stop].Didok; got != "8501008" {
		t.Errorf("Didok of first stop = %q, want 8501008", got)
	}
	tr = tripsByGTFS(fd, "t_tram_freq")["ch:20261202:t_tram_freq#0"]
	if got := fd.Stops[tr.Stops[1].Stop].Didok; got != "" {
		t.Errorf("Didok of a stop without one = %q, want empty", got)
	}
}

func TestBuildFeed_KeepsParentAndPlatform(t *testing.T) {
	fd := build(t, threeDays...)
	tr := tripsByGTFS(fd, "t_rail")["ch:20261202:t_rail"]
	first := fd.Stops[tr.Stops[0].Stop]
	if first.Parent != "ParentGE" || first.Platform != "3" {
		t.Errorf("first stop parent %q platform %q, want ParentGE and 3", first.Parent, first.Platform)
	}
	if s := fd.Stops[tr.Stops[1].Stop]; s.Parent != "" || s.Platform != "" {
		t.Errorf("a stop without them has parent %q platform %q", s.Parent, s.Platform)
	}
}
