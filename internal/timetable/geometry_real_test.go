package timetable

import (
	"fmt"
	"os"
	"runtime"
	"sort"
	"sync"
	"testing"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
)

// recordingRouter forwards to a Router and remembers every distinct leg it was
// asked for (ApplyGeometry caches legs, so each is asked once).
type recordingRouter struct {
	r    LegRouter
	mu   sync.Mutex
	legs []recordedLeg
}

type tally struct{ routed, noMatch, noPath, tooLong int }

type recordedLeg struct {
	a, b geo.Point
	ks   railgraph.Kinds
	res  railgraph.LegResult
}

func (rr *recordingRouter) Leg(a, b geo.Point, ks railgraph.Kinds) ([]geo.Point, railgraph.LegResult) {
	pts, res := rr.r.Leg(a, b, ks)
	rr.mu.Lock()
	rr.legs = append(rr.legs, recordedLeg{a, b, ks, res})
	rr.mu.Unlock()
	return pts, res
}

// peakSampler records the largest Sys and HeapInuse seen until stop is called.
func peakSampler() (stop func() (sys, heap uint64)) {
	var sys, heap uint64
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		var ms runtime.MemStats
		for {
			runtime.ReadMemStats(&ms)
			sys, heap = max(sys, ms.Sys), max(heap, ms.HeapInuse)
			select {
			case <-done:
				return
			case <-time.After(100 * time.Millisecond):
			}
		}
	}()
	return func() (uint64, uint64) { close(done); <-finished; return sys, heap }
}

// TestGeometryReal routes the real Swiss feed over the real graph. Run with
// LEMANLIVE_REAL_ZIP=./cache/ch.zip LEMANLIVE_REAL_GRAPH=./cache/graph.bin go test -run GeometryReal -timeout 20m -v ./internal/timetable/
func TestGeometryReal(t *testing.T) {
	zip, gpath := os.Getenv("LEMANLIVE_REAL_ZIP"), os.Getenv("LEMANLIVE_REAL_GRAPH")
	if zip == "" || gpath == "" {
		t.Skip("LEMANLIVE_REAL_ZIP and LEMANLIVE_REAL_GRAPH not set")
	}
	today := gtfs.DayOf(time.Now(), zurich)
	days := []gtfs.Day{today.Add(-1), today, today.Add(1)}
	cfg := FeedConfig{ID: "ch", Name: "Swiss GTFS"}

	// Baseline: the same build without a router. Heap-in-use is sampled per
	// phase because Sys never shrinks, so a later phase would hide behind it.
	stop := peakSampler()
	start := time.Now()
	base, err := BuildFeed(cfg, zip, days, zurich)
	if err != nil {
		t.Fatal(err)
	}
	ApplyGeometry(base, nil)
	baseTime := time.Since(start)
	baseSys, baseHeap := stop()
	nTrips := len(base.Trips)
	base = nil
	runtime.GC()

	start = time.Now()
	g, err := railgraph.Load(gpath)
	if err != nil {
		t.Fatal(err)
	}
	load := time.Since(start)
	rr := &recordingRouter{r: railgraph.NewRouter(g)}
	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	t.Logf("heap in use after loading the graph: %d MiB", after.HeapInuse>>20)

	stop = peakSampler()
	start = time.Now()
	fd, err := BuildFeed(cfg, zip, days, zurich)
	if err != nil {
		t.Fatal(err)
	}
	built := time.Since(start)
	ApplyGeometry(fd, rr)
	total := time.Since(start)
	sys, heap := stop()
	t.Logf("load %s, rebuild without router %s, BuildFeed %s, geometry %s, rebuild with router %s",
		load.Round(time.Millisecond), baseTime.Round(time.Second), built.Round(time.Second), (total - built).Round(time.Second), total.Round(time.Second))
	t.Logf("peak Sys %d MiB (baseline %d), peak HeapInuse %d MiB (baseline %d), trips %d -> %d",
		sys>>20, baseSys>>20, heap>>20, baseHeap>>20, nTrips, len(fd.Trips))

	// Quality: Dist never decreases along any trip.
	bad := 0
	for _, tr := range fd.Trips {
		for i := 1; i < len(tr.Stops); i++ {
			if tr.Stops[i].Dist < tr.Stops[i-1].Dist {
				bad++
				break
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d trips have a decreasing Dist", bad)
	}

	// Routed share per mode, over distinct legs: all legs, and legs between two
	// Swiss stops (the graph covers Switzerland and Rhône-Alpes only). A stop is
	// Swiss when its didok number starts with the UIC country code 85; the feed's
	// stop ids are SLOIDs, so the number is read from Stop.Didok.
	country := map[geo.Point]string{}
	for _, s := range fd.Stops {
		if _, ok := country[geo.Point{s.Lon, s.Lat}]; !ok {
			country[geo.Point{s.Lon, s.Lat}] = s.Didok[:min(2, len(s.Didok))]
		}
	}
	add := func(m map[railgraph.Kinds]*tally, l recordedLeg) {
		if m[l.ks] == nil {
			m[l.ks] = &tally{}
		}
		m[l.ks].add(l.res)
	}
	all, swiss := map[railgraph.Kinds]*tally{}, map[railgraph.Kinds]*tally{}
	railPairs := map[string]*tally{}
	railKs := railgraph.KindsFor(gtfs.ModeRail)
	for _, l := range rr.legs {
		add(all, l)
		ca, cb := country[l.a], country[l.b]
		if ca == "85" && cb == "85" {
			add(swiss, l)
		}
		if l.ks == railKs {
			k := min(ca, cb) + "-" + max(ca, cb)
			if railPairs[k] == nil {
				railPairs[k] = &tally{}
			}
			railPairs[k].add(l.res)
		}
	}
	share := func(m map[railgraph.Kinds]*tally, ks railgraph.Kinds) float64 {
		c := m[ks]
		if c == nil || c.routed+c.noMatch+c.noPath+c.tooLong == 0 {
			return 0
		}
		return float64(c.routed) / float64(c.routed+c.noMatch+c.noPath+c.tooLong)
	}
	for _, m := range []struct {
		name string
		mode gtfs.Mode
	}{{"rail", gtfs.ModeRail}, {"tram", gtfs.ModeTram}, {"metro", gtfs.ModeMetro}, {"funicular", gtfs.ModeFunicular}, {"bus", gtfs.ModeBus}} {
		ks := railgraph.KindsFor(m.mode)
		for _, v := range []struct {
			name string
			m    map[railgraph.Kinds]*tally
		}{{"all legs", all}, {"Swiss-Swiss", swiss}} {
			if c := v.m[ks]; c != nil {
				t.Logf("legs %-9s %-11s routed %d no_match %d no_path %d too_long %d (%.1f%% routed)",
					m.name, v.name, c.routed, c.noMatch, c.noPath, c.tooLong, 100*share(v.m, ks))
			}
		}
	}
	var pairs []string
	for k := range railPairs {
		pairs = append(pairs, k)
	}
	sort.Slice(pairs, func(i, j int) bool { return railPairs[pairs[i]].total() > railPairs[pairs[j]].total() })
	for _, k := range pairs {
		c := railPairs[k]
		t.Logf("rail legs by country prefix pair %-7s routed %5d no_match %4d no_path %d too_long %d", k, c.routed, c.noMatch, c.noPath, c.tooLong)
	}
	points := 0
	paths := map[*[2]float64]bool{}
	for _, tr := range fd.Trips {
		if len(tr.Path) > 0 && !paths[&tr.Path[0]] {
			paths[&tr.Path[0]] = true
			points += len(tr.Path)
		}
	}
	t.Logf("geometry %v, distinct paths %d, points %d", fd.Info.Geometry, len(paths), points)

	if rail := share(swiss, railKs); rail <= 0.90 {
		t.Errorf("rail legs between Swiss stops routed %.1f%%, want more than 90%% (all legs: %.1f%%)", 100*rail, 100*share(all, railKs))
	}
	if bus := share(swiss, railgraph.KindsFor(gtfs.ModeBus)); bus <= 0.70 {
		t.Errorf("bus legs between Swiss stops routed %.1f%%, want more than 70%% (all legs: %.1f%%)", 100*bus, 100*share(all, railgraph.KindsFor(gtfs.ModeBus)))
	}
	logSwissFailures(t, fd, g, rr.legs, country, railKs)
	if load > 5*time.Second || total-built > 90*time.Second {
		t.Errorf("load %s, geometry %s: over budget (load 5s, geometry 90s)", load, total-built)
	}
	if heap > baseHeap+800<<20 {
		t.Errorf("peak heap %d MiB is more than 800 MiB above the baseline %d MiB", heap>>20, baseHeap>>20)
	}
}

func (c *tally) add(res railgraph.LegResult) {
	switch res {
	case railgraph.LegRouted:
		c.routed++
	case railgraph.LegNoMatch:
		c.noMatch++
	case railgraph.LegNoPath:
		c.noPath++
	case railgraph.LegTooLong:
		c.tooLong++
	}
}

func (c *tally) total() int { return c.routed + c.noMatch + c.noPath + c.tooLong }

// logSwissFailures names up to 10 unrouted legs between two Swiss stops for
// each result, with the distance from each end to the nearest edge the mode may
// use (a rail stop farther than its 150 m match radius cannot match).
func logSwissFailures(t *testing.T, fd *FeedData, g *railgraph.Graph, legs []recordedLeg, country map[geo.Point]string, ks railgraph.Kinds) {
	names := map[geo.Point]string{}
	for _, s := range fd.Stops {
		names[geo.Point{s.Lon, s.Lat}] = s.Name
	}
	for _, res := range []railgraph.LegResult{railgraph.LegTooLong, railgraph.LegNoMatch, railgraph.LegNoPath} {
		var bad []recordedLeg
		for _, l := range legs {
			if l.ks == ks && l.res == res && country[l.a] == "85" && country[l.b] == "85" {
				bad = append(bad, l)
			}
		}
		sort.Slice(bad, func(i, j int) bool { return fmt.Sprint(bad[i].a, bad[i].b) < fmt.Sprint(bad[j].a, bad[j].b) })
		t.Logf("rail legs between Swiss stops with result %v: %d", res, len(bad))
		step := max(1, len(bad)/10)
		for i, shown := 0, 0; i < len(bad) && shown < 10; i, shown = i+step, shown+1 {
			l := bad[i]
			t.Logf("  %v: %q %v -> %q %v, nearest rail edge %.0f m / %.0f m",
				res, names[l.a], l.a, names[l.b], l.b, nearestEdge(g, l.a, ks), nearestEdge(g, l.b, ks))
		}
	}
}

// nearestEdge is the brute-force distance in metres from p to the closest
// edge of the graph with a kind in ks.
func nearestEdge(g *railgraph.Graph, p geo.Point, ks railgraph.Kinds) float64 {
	best := 1e18
	for n := range g.Lat {
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks == 0 {
				continue
			}
			a, b := g.Point(uint32(n)), g.Point(g.To[e])
			if _, _, d := geo.Project(p, a, b); d < best {
				best = d
			}
		}
	}
	return best
}
