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

	// Routed share per mode, over distinct legs.
	type tally struct{ routed, noMatch, noPath, tooLong int }
	byKs := map[railgraph.Kinds]*tally{}
	for _, l := range rr.legs {
		c := byKs[l.ks]
		if c == nil {
			c = &tally{}
			byKs[l.ks] = c
		}
		switch l.res {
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
	share := func(ks railgraph.Kinds) float64 {
		c := byKs[ks]
		if c == nil || c.routed+c.noMatch+c.noPath+c.tooLong == 0 {
			return 0
		}
		return float64(c.routed) / float64(c.routed+c.noMatch+c.noPath+c.tooLong)
	}
	for _, m := range []struct {
		name string
		mode gtfs.Mode
	}{{"rail", gtfs.ModeRail}, {"tram", gtfs.ModeTram}, {"metro", gtfs.ModeMetro}, {"funicular", gtfs.ModeFunicular}, {"bus", gtfs.ModeBus}} {
		c := byKs[railgraph.KindsFor(m.mode)]
		if c == nil {
			continue
		}
		t.Logf("legs %-9s routed %d no_match %d no_path %d too_long %d (%.1f%% routed)",
			m.name, c.routed, c.noMatch, c.noPath, c.tooLong, 100*share(railgraph.KindsFor(m.mode)))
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

	if rail := share(railgraph.KindsFor(gtfs.ModeRail)); rail <= 0.90 {
		t.Errorf("rail legs routed %.1f%%, want more than 90%%", 100*rail)
		logUnrouted(t, fd, g, rr.legs, railgraph.KindsFor(gtfs.ModeRail))
	}
	if bus := share(railgraph.KindsFor(gtfs.ModeBus)); bus <= 0.70 {
		t.Errorf("bus legs routed %.1f%%, want more than 70%%", 100*bus)
		logUnrouted(t, fd, g, rr.legs, railgraph.KindsFor(gtfs.ModeBus))
	}
	if load > 5*time.Second || total-built > 90*time.Second {
		t.Errorf("load %s, geometry %s: over budget (load 5s, geometry 90s)", load, total-built)
	}
	if heap > baseHeap+800<<20 {
		t.Errorf("peak heap %d MiB is more than 800 MiB above the baseline %d MiB", heap>>20, baseHeap>>20)
	}
}

// logUnrouted separates the unrouted legs of a mode into those with both ends
// within about a kilometre of an edge the mode may use (a matching or routing
// failure) and those with an end beyond the graph's coverage, then logs about
// 20 evenly spaced legs of the first group with the distance from each end to
// the nearest compatible edge.
func logUnrouted(t *testing.T, fd *FeedData, g *railgraph.Graph, legs []recordedLeg, ks railgraph.Kinds) {
	type cell [2]int32
	cellOf := func(p geo.Point) cell { return cell{int32(p[0] * 100), int32(p[1] * 100)} }
	have := map[cell]bool{}
	for n := range g.Lat {
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks != 0 {
				have[cellOf(g.Point(uint32(n)))] = true
			}
		}
	}
	near := func(p geo.Point) bool {
		c := cellOf(p)
		for dx := int32(-1); dx <= 1; dx++ {
			for dy := int32(-1); dy <= 1; dy++ {
				if have[cell{c[0] + dx, c[1] + dy}] {
					return true
				}
			}
		}
		return false
	}
	var covered []recordedLeg
	total, outside := 0, 0
	for _, l := range legs {
		if l.ks != ks || l.res == railgraph.LegRouted {
			continue
		}
		total++
		if near(l.a) && near(l.b) {
			covered = append(covered, l)
		} else {
			outside++
		}
	}
	t.Logf("unrouted legs for kinds %b: %d, of which %d have an end with no compatible edge node within about 1 km, %d have both ends near one", ks, total, outside, len(covered))
	sort.Slice(covered, func(i, j int) bool {
		return fmt.Sprint(covered[i].a, covered[i].b) < fmt.Sprint(covered[j].a, covered[j].b)
	})
	names := map[geo.Point]string{}
	for _, s := range fd.Stops {
		names[geo.Point{s.Lon, s.Lat}] = s.Name
	}
	step := max(1, len(covered)/20)
	for i := 0; i < len(covered); i += step {
		l := covered[i]
		t.Logf("unrouted %v: %q %v -> %q %v, nearest compatible edge %.0f m / %.0f m",
			l.res, names[l.a], l.a, names[l.b], l.b, nearestEdge(g, l.a, ks), nearestEdge(g, l.b, ks))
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
