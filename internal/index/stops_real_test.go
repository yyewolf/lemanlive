package index

import (
	"os"
	"runtime"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

// stopsHeapBudget is what the stations and their departures may hold on top
// of the snapshot (measured: see the README).
const stopsHeapBudget = 64 << 20

// TestStopsReal builds the stations of the real Swiss feed and checks what
// they cost and that well-known ones come out whole. Run it with
// LEMANLIVE_REAL_ZIP=<path to ch.zip> go test ./internal/index -run StopsReal -timeout 20m -v.
func TestStopsReal(t *testing.T) {
	path := os.Getenv("LEMANLIVE_REAL_ZIP")
	if path == "" {
		t.Skip("LEMANLIVE_REAL_ZIP not set")
	}
	zurich, err := time.LoadLocation("Europe/Zurich")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	today := gtfs.DayOf(now, zurich)
	fd, err := timetable.BuildFeed(timetable.FeedConfig{ID: "ch", Name: "Swiss GTFS"}, path, []gtfs.Day{today.Add(-1), today, today.Add(1)}, zurich)
	if err != nil {
		t.Fatal(err)
	}
	snap := timetable.Assemble([]*timetable.FeedData{fd}, now)
	fd = nil

	heap := func() uint64 {
		runtime.GC()
		runtime.GC()
		var ms runtime.MemStats
		runtime.ReadMemStats(&ms)
		return ms.HeapAlloc
	}
	before := heap()
	start := time.Now()
	x := NewStops(snap)
	took := time.Since(start)
	held := int64(heap()) - int64(before)
	t.Logf("%d stops -> %d stations, %d departure entries for %d trips, built in %s, holds %d MiB",
		len(snap.Stops), x.Len(), len(x.deps), len(snap.Trips), took.Round(time.Millisecond), held>>20)
	if held > stopsHeapBudget {
		t.Errorf("the stops index holds %d MiB, budget %d MiB", held>>20, stopsHeapBudget>>20)
	}

	ge, ok := x.ByID("8501008")
	if !ok {
		t.Fatal("no station 8501008 (Genève)")
	}
	s := x.Station(ge)
	if s.Name != "Genève" || !s.Modes.Has(gtfs.ModeRail) || s.Lon < 6.13 || s.Lon > 6.15 || s.Lat < 46.20 || s.Lat > 46.22 {
		t.Errorf("Genève = %+v", *s)
	}
	start = time.Now()
	deps := x.Departures(ge, now.Unix()-3600, now.Unix()+4*3600)
	t.Logf("Genève: weight %d, %d departures in a five-hour window, found in %s", s.Weight, len(deps), time.Since(start))
	for i := 1; i < len(deps); i++ {
		if deps[i].Time < deps[i-1].Time {
			t.Fatal("departures out of order")
		}
	}
	for _, d := range deps {
		tr := &snap.Trips[d.Trip]
		if x.Of(tr.Stops[d.Pos].Stop) != ge || d.Pos == len(tr.Stops)-1 {
			t.Fatalf("departure %+v is not a departure from Genève", d)
		}
	}

	for q, want := range map[string]string{"geneve": "Genève", "zurich hb": "Zürich HB", "lausanne": "Lausanne", "bern": "Bern"} {
		start = time.Now()
		got := x.Search(q, 10)
		if len(got) == 0 || x.Station(got[0]).Name != want {
			t.Errorf("search %q: first is %v, want %s", q, got, want)
		}
		names := []string{}
		for _, i := range got {
			names = append(names, x.Station(i).Name)
		}
		t.Logf("search %q in %s: %q", q, time.Since(start), names)
	}

	// how far the platforms of one station lie from its middle: a group that
	// spans kilometres would mean the grouping key joins places it should not
	far, worst := 0, ""
	var worstD float64
	for i := range snap.Stops {
		st := &snap.Stops[i]
		c := x.Station(x.Of(uint32(i)))
		d := timetable.Haversine([2]float64{st.Lon, st.Lat}, [2]float64{c.Lon, c.Lat})
		if d > 500 {
			far++
		}
		if d > worstD {
			worstD, worst = d, c.Name+" ("+c.ID+")"
		}
	}
	t.Logf("%d of %d platforms are more than 500 m from their station's middle; the farthest is %.0f m at %s", far, len(snap.Stops), worstD, worst)
	if far*200 > len(snap.Stops) {
		t.Errorf("%d platforms far from their station: the grouping is wrong", far)
	}

	for _, z := range []float64{8, 11, 13} {
		ids, cut := x.InBox(Box{5.9, 45.8, 10.5, 47.9}, StopModesForZoom(z), 1<<30)
		t.Logf("all of Switzerland at zoom %v: %d stations (truncated=%v)", z, len(ids), cut)
	}
}
