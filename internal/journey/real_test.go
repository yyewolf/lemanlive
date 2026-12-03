package journey

import (
	"errors"
	"math/rand"
	"os"
	"runtime"
	"slices"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

func heapInUse() uint64 {
	runtime.GC()
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	return ms.HeapAlloc
}

// TestPlanReal plans known journeys on the real snapshot and reports the
// index size and the query times. Run with
// LEMANLIVE_REAL_CACHE=<directory holding snapshot.gob> go test -run PlanReal -v ./internal/journey/
func TestPlanReal(t *testing.T) {
	dir := os.Getenv("LEMANLIVE_REAL_CACHE")
	if dir == "" {
		t.Skip("LEMANLIVE_REAL_CACHE not set")
	}
	store := timetable.NewStore(dir)
	if err := store.LoadCache(); err != nil {
		t.Fatal(err)
	}
	snap := store.Snapshot()

	before := heapInUse()
	start := time.Now()
	ix := New(snap, zurich)
	built := time.Since(start)
	after := heapInUse()
	st := ix.Stats()
	t.Logf("index: built in %s; %d stops, %d routes, %d route stops, %d trips, %d footpaths",
		built.Round(time.Millisecond), st.Stops, st.Routes, st.RouteStops, st.Trips, st.Footpaths)
	t.Logf("index memory: %.1f MiB by its slices, %.1f MiB of heap growth", float64(st.Bytes)/(1<<20), float64(int64(after)-int64(before))/(1<<20))
	if st.Trips < len(snap.Trips)*99/100 {
		t.Errorf("only %d of %d trips are in a route", st.Trips, len(snap.Trips))
	}

	// 08:00 on the middle service day of the snapshot
	var days []gtfs.Day
	for i := range snap.Trips {
		if d := snap.Trips[i].Day; !slices.Contains(days, d) {
			days = append(days, d)
		}
	}
	slices.Sort(days)
	at := days[len(days)/2].Midnight(zurich).Add(8 * time.Hour)

	byName := func(name string) string {
		// the stop of that name with the most routes, so a station rather than a bus bay
		best, bestN := "", int32(-1)
		for i := range snap.Stops {
			if snap.Stops[i].Name == name {
				if n := ix.stopRouteOff[i+1] - ix.stopRouteOff[i]; n > bestN {
					best, bestN = snap.Stops[i].ID, n
				}
			}
		}
		if best == "" {
			t.Fatalf("no stop named %q", name)
		}
		return best
	}

	// a point on Place de Cornavin, in front of Geneva's main station
	const lat, lon = 46.2095, 6.1420
	for _, c := range []struct {
		to       string
		max      time.Duration // plausible upper bound from leaving to arriving
		maxRides int
	}{
		{"Lausanne", 75 * time.Minute, 1},
		{"Annemasse", 50 * time.Minute, 2},
		{"Genève, Bel-Air", 20 * time.Minute, 1},
		{"Genève, Plainpalais", 25 * time.Minute, 2},
		{"Zürich HB", 3*time.Hour + 15*time.Minute, 2},
		{"Zermatt", 4*time.Hour + 30*time.Minute, 4},
		{"St. Moritz", 7 * time.Hour, 5},
	} {
		dest := ix.Resolve(byName(c.to))
		start := time.Now()
		js, err := ix.Plan(lat, lon, dest, at, Options{Alternatives: 2})
		took := time.Since(start)
		if err != nil {
			t.Errorf("%s: %v", c.to, err)
			continue
		}
		for i, j := range js {
			checkChain(t, ix, j)
			if i > 0 && j.Dep <= js[i-1].Dep {
				t.Errorf("%s: alternative %d does not leave later", c.to, i)
			}
		}
		j := js[0]
		dur := time.Duration(j.Arr-j.Dep) * time.Second
		if j.Dep < at.Unix() || dur <= 0 || dur > c.max || j.Rides > c.maxRides {
			t.Errorf("%s: implausible: leaves %s, takes %s with %d rides (want under %s, at most %d rides)",
				c.to, time.Unix(j.Dep, 0).In(zurich).Format("15:04"), dur, j.Rides, c.max, c.maxRides)
		}
		if got := ix.snap.Stops[j.Legs[len(j.Legs)-1].To.Stop].Name; got != c.to {
			t.Errorf("%s: journey ends at %q", c.to, got)
		}
		t.Logf("%-20s %d journeys in %5.1f ms; best: %s", c.to, len(js), float64(took.Microseconds())/1000, describe(ix, j))
	}

	// Timing and sanity over random pairs anywhere in the feed, one search each.
	rng := rand.New(rand.NewSource(1))
	var times []time.Duration
	found, none := 0, 0
	inCH := func(s *timetable.Stop) bool {
		return s.Lat > 45.8 && s.Lat < 47.8 && s.Lon > 5.9 && s.Lon < 10.5
	}
	for len(times) < 300 {
		a, b := &snap.Stops[rng.Intn(len(snap.Stops))], &snap.Stops[rng.Intn(len(snap.Stops))]
		if !inCH(a) || !inCH(b) {
			continue // keep to Switzerland: stops abroad have a handful of trains
		}
		start := time.Now()
		js, err := ix.Plan(a.Lat, a.Lon, ix.Resolve(b.ID), at, Options{})
		times = append(times, time.Since(start))
		switch {
		case errors.Is(err, ErrNoJourney):
			none++
		case err != nil:
			t.Errorf("%s -> %s: %v", a.Name, b.Name, err)
		default:
			found++
			checkChain(t, ix, js[0])
			if js[0].Dep < at.Unix() || js[0].Arr > at.Unix()+Horizon {
				t.Errorf("%s -> %s: outside the asked window", a.Name, b.Name)
			}
		}
	}
	slices.Sort(times)
	var sum time.Duration
	for _, d := range times {
		sum += d
	}
	t.Logf("random pairs in Switzerland: %d found, %d without a journey; mean %s, median %s, p95 %s, max %s",
		found, none, (sum / time.Duration(len(times))).Round(10*time.Microsecond), times[len(times)/2].Round(10*time.Microsecond),
		times[len(times)*95/100].Round(10*time.Microsecond), times[len(times)-1].Round(10*time.Microsecond))
	if found < len(times)*8/10 {
		t.Errorf("only %d of %d random pairs have a journey", found, len(times))
	}
	if p95 := times[len(times)*95/100]; p95 > 200*time.Millisecond {
		t.Errorf("p95 query time %s, want under 200 ms", p95)
	}
	runtime.KeepAlive(ix)
}

func describe(ix *Index, j Journey) string {
	clock := func(u int64) string { return time.Unix(u, 0).In(zurich).Format("15:04") }
	out := clock(j.Dep) + " -> " + clock(j.Arr) + ":"
	for _, l := range j.Legs {
		if l.Walk {
			out += " walk " + (time.Duration(l.Seconds) * time.Second).String()
			continue
		}
		tr := ix.snap.Trips[l.Trip]
		out += " [" + tr.Category + " " + tr.Line + " " + clock(l.Dep) + " " + l.From.Name + " > " + clock(l.Arr) + " " + l.To.Name + "]"
	}
	return out
}
