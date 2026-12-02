package timetable

import (
	"fmt"
	"math"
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
	pts  []geo.Point
}

func (rr *recordingRouter) Leg(a, b geo.Point, ks railgraph.Kinds) ([]geo.Point, railgraph.LegResult) {
	pts, res := rr.r.Leg(a, b, ks)
	rr.mu.Lock()
	rr.legs = append(rr.legs, recordedLeg{a, b, ks, res, pts})
	rr.mu.Unlock()
	return pts, res
}

// peaks are the largest values a sampler saw during one phase.
type peaks struct{ sys, heap, rss uint64 } // bytes

// currentRSS is the resident set size of this process in bytes (Linux), or 0.
func currentRSS() uint64 {
	b, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0
	}
	var size, resident uint64
	if _, err := fmt.Sscan(string(b), &size, &resident); err != nil {
		return 0
	}
	return resident * uint64(os.Getpagesize())
}

// peakSampler records the largest Sys, HeapInuse and resident size seen every
// 10 ms until stop is called.
func peakSampler() (stop func() peaks) {
	var p peaks
	done := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		var ms runtime.MemStats
		for {
			runtime.ReadMemStats(&ms)
			p = peaks{max(p.sys, ms.Sys), max(p.heap, ms.HeapInuse), max(p.rss, currentRSS())}
			select {
			case <-done:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}()
	return func() peaks { close(done); <-finished; return p }
}

// TestGeometryReal routes the real Swiss feed over the real graph. Run from
// the repository root with (go test runs in the package directory, so the
// paths must be absolute):
//
//	LEMANLIVE_REAL_ZIP=$PWD/cache/ch.zip LEMANLIVE_REAL_GRAPH=$PWD/cache/graph.bin go test -count=1 -run GeometryReal -timeout 20m -v ./internal/timetable/
//
// Asserted: graph load under 5 s, the whole rebuild (BuildFeed, ApplyGeometry,
// Assemble) under 90 s, and the peak HeapInuse of the routed rebuild at most
// 800 MiB above the same rebuild without a router. HeapInuse is asserted because
// it is exact and per phase; the process resident size (the budget's "peak RSS
// growth") is logged next to it for both phases, not asserted, because the Go
// runtime keeps freed pages and RSS then lags behind the heap. Sampling is every
// 10 ms.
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
	baseSnap := Assemble([]*FeedData{base}, time.Now())
	baseTime := time.Since(start)
	basePeak := stop()
	nTrips := len(baseSnap.Trips)
	base, baseSnap = nil, nil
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
	geometry := time.Since(start) - built
	snap := Assemble([]*FeedData{fd}, time.Now())
	total := time.Since(start)
	routedPeak := stop()
	t.Logf("load %s; rebuild without router %s; routed rebuild %s = BuildFeed %s + geometry %s + Assemble %s",
		load.Round(time.Millisecond), baseTime.Round(time.Second), total.Round(time.Second), built.Round(time.Second),
		geometry.Round(time.Second), (total - built - geometry).Round(time.Millisecond))
	t.Logf("peak HeapInuse %d MiB routed, %d MiB baseline, delta %d MiB (asserted, limit 800)",
		routedPeak.heap>>20, basePeak.heap>>20, int64(routedPeak.heap>>20)-int64(basePeak.heap>>20))
	t.Logf("peak RSS %d MiB routed, %d MiB baseline, delta %d MiB (logged only)",
		routedPeak.rss>>20, basePeak.rss>>20, int64(routedPeak.rss>>20)-int64(basePeak.rss>>20))
	t.Logf("peak Sys %d MiB routed, %d MiB baseline, delta %d MiB (logged only); trips %d -> %d",
		routedPeak.sys>>20, basePeak.sys>>20, int64(routedPeak.sys>>20)-int64(basePeak.sys>>20), nTrips, len(snap.Trips))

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
	short, collisions := 0, 0
	for _, st := range fd.Stops {
		prefix := st.Didok[:min(2, len(st.Didok))]
		if len(st.Didok) < 2 {
			short++
		}
		k := geo.Point{st.Lon, st.Lat}
		if old, ok := country[k]; !ok {
			country[k] = prefix
		} else if old != prefix {
			collisions++
		}
	}
	t.Logf("stops %d: %d with an empty or one-character didok; %d stop pairs share coordinates but differ in country prefix (the first one wins)",
		len(fd.Stops), short, collisions)
	add := func(m map[railgraph.Kinds]*tally, l recordedLeg) {
		if m[l.ks] == nil {
			m[l.ks] = &tally{}
		}
		m[l.ks].add(l.res)
	}
	all, swiss := map[railgraph.Kinds]*tally{}, map[railgraph.Kinds]*tally{}
	railPairs := map[string]*tally{}
	inCoverage, other := map[railgraph.Kinds]int{}, map[railgraph.Kinds]int{}
	railKs := railgraph.KindsFor(gtfs.ModeRail)
	for _, l := range rr.legs {
		add(all, l)
		ca, cb := country[l.a], country[l.b]
		if ca == "85" && cb == "85" {
			add(swiss, l)
			inCoverage[l.ks]++
		} else {
			other[l.ks]++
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
	for _, m := range []struct {
		name string
		mode gtfs.Mode
	}{{"rail", gtfs.ModeRail}, {"tram", gtfs.ModeTram}, {"metro", gtfs.ModeMetro}, {"funicular", gtfs.ModeFunicular}, {"bus", gtfs.ModeBus}} {
		ks := railgraph.KindsFor(m.mode)
		t.Logf("legs %-9s Swiss-Swiss %d, other %d (excluded from the bars)", m.name, inCoverage[ks], other[ks])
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
	logSwissFailures(t, "rail", fd, g, rr.legs, country, railKs)
	logContinuity(t, fd, g, rr.legs)
	if load > 5*time.Second {
		t.Errorf("graph load took %s, want at most 5 s", load)
	}
	if total > 90*time.Second {
		t.Errorf("rebuild took %s (BuildFeed %s, geometry %s), want at most 90 s", total, built, geometry)
	}
	if routedPeak.heap > basePeak.heap+800<<20 {
		t.Errorf("peak HeapInuse %d MiB is more than 800 MiB above the baseline %d MiB", routedPeak.heap>>20, basePeak.heap>>20)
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
// each result, with the distance from each end to the nearest edge of the mode
// (label says which; a stop farther than the mode's match radius cannot match).
func logSwissFailures(t *testing.T, label string, fd *FeedData, g *railgraph.Graph, legs []recordedLeg, country map[geo.Point]string, ks railgraph.Kinds) {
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
		sort.Slice(bad, func(i, j int) bool {
			if bad[i].a != bad[j].a {
				return bad[i].a[0] < bad[j].a[0] || bad[i].a[0] == bad[j].a[0] && bad[i].a[1] < bad[j].a[1]
			}
			return bad[i].b[0] < bad[j].b[0] || bad[i].b[0] == bad[j].b[0] && bad[i].b[1] < bad[j].b[1]
		})
		t.Logf("%s legs between Swiss stops with result %v: %d", label, res, len(bad))
		step := max(1, len(bad)/10)
		for i, shown := 0, 0; i < len(bad) && shown < 10; i, shown = i+step, shown+1 {
			l := bad[i]
			t.Logf("  %v: %q %v -> %q %v, nearest %s edge %.0f m / %.0f m",
				res, names[l.a], l.a, names[l.b], l.b, label, nearestEdge(g, l.a, ks), nearestEdge(g, l.b, ks))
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

// modeNames lists the routed modes in log order.
var modeNames = []struct {
	name string
	mode gtfs.Mode
}{{"rail", gtfs.ModeRail}, {"tram", gtfs.ModeTram}, {"metro", gtfs.ModeMetro}, {"funicular", gtfs.ModeFunicular}, {"bus", gtfs.ModeBus}}

// logContinuity logs, per mode over distinct paths, (a) interior stops whose
// arriving routed leg ends more than 20 m from where the departing routed leg
// starts, and (b) path vertices turning by more than 150 degrees that are not a
// genuine reversal at a stop (the departing leg retraces the arriving one).
func logContinuity(t *testing.T, fd *FeedData, g *railgraph.Graph, legs []recordedLeg) {
	ng := newNodeGrid(g)
	type lk struct {
		a, b geo.Point
		ks   railgraph.Kinds
	}
	routed := map[lk][]geo.Point{}
	for _, l := range legs {
		if l.res == railgraph.LegRouted && len(l.pts) > 0 {
			routed[lk{l.a, l.b, l.ks}] = l.pts
		}
	}
	pt := func(i uint32) geo.Point { return geo.Point{fd.Stops[i].Lon, fd.Stops[i].Lat} }
	leg := func(tr *Trip, i int) []geo.Point { // leg from stop i to i+1, or nil
		if i < 0 || i+1 >= len(tr.Stops) || tr.Stops[i].Stop == tr.Stops[i+1].Stop {
			return nil
		}
		return routed[lk{pt(tr.Stops[i].Stop), pt(tr.Stops[i+1].Stop), railgraph.KindsFor(tr.Mode)}]
	}
	type gapEx struct {
		name, mode string
		gap        float64
	}
	type foldEx struct {
		mode, leg string
		diag      foldDiag
		at        geo.Point
		turn      float64
	}
	type stat struct {
		interior, gaps, folds, foldsAtStop, paths, foldPaths, genuine int
		causes                                                        map[string]int
	}
	stats := map[gtfs.Mode]*stat{}
	var gaps []gapEx
	var folds []foldEx
	seen := map[*[2]float64]bool{}
	for i := range fd.Trips {
		tr := &fd.Trips[i]
		if len(tr.Path) == 0 || seen[&tr.Path[0]] {
			continue
		}
		seen[&tr.Path[0]] = true
		mname := ""
		for _, m := range modeNames {
			if m.mode == tr.Mode {
				mname = m.name
			}
		}
		if mname == "" {
			continue
		}
		st := stats[tr.Mode]
		if st == nil {
			st = &stat{causes: map[string]int{}}
			stats[tr.Mode] = st
		}
		st.paths++
		// (a) snap agreement.
		for j := 1; j+1 < len(tr.Stops); j++ {
			st.interior++
			arr, dep := leg(tr, j-1), leg(tr, j)
			if len(arr) == 0 || len(dep) == 0 {
				continue
			}
			if d := geo.Haversine(arr[len(arr)-1], dep[0]); d > 20 {
				st.gaps++
				gaps = append(gaps, gapEx{fd.Stops[tr.Stops[j].Stop].Name, mname, d})
			}
		}
		// (b) fold-backs. Path vertex of each stop: its Dist on the cumulative length.
		cum := make([]float32, len(tr.Path))
		var c float64
		for k := 1; k < len(tr.Path); k++ {
			c += geo.Haversine(tr.Path[k-1], tr.Path[k])
			cum[k] = float32(c)
		}
		reversal := map[int]bool{} // path vertices at a stop whose departing leg retraces the arriving one
		atStop := map[int]int{}    // path vertices within one of a stop's vertex -> that stop
		k := 0
		for j := 1; j+1 < len(tr.Stops); j++ {
			for k < len(cum)-1 && cum[k] < tr.Stops[j].Dist {
				k++
			}
			for v := max(0, k-1); v <= min(len(cum)-1, k+1); v++ {
				atStop[v] = j
			}
			if retraces(leg(tr, j-1), leg(tr, j)) || tr.Stops[j-1].Stop == tr.Stops[j+1].Stop {
				for v := max(0, k-1); v <= min(len(cum)-1, k+1); v++ {
					reversal[v] = true
				}
			}
		}
		hit := false
		for v := 1; v+1 < len(tr.Path); v++ {
			turn := turnAngle(tr.Path[v-1], tr.Path[v], tr.Path[v+1])
			if turn > 150 && reversal[v] {
				st.genuine++
			}
			if turn > 150 && !reversal[v] {
				st.folds++
				js, isStop := atStop[v]
				if isStop {
					st.foldsAtStop++
				}
				hit = true
				j := sort.Search(len(tr.Stops), func(j int) bool { return tr.Stops[j].Dist > cum[v] })
				legName := fd.Stops[tr.Stops[max(0, j-1)].Stop].Name + " -> " + fd.Stops[tr.Stops[min(len(tr.Stops)-1, j)].Stop].Name
				d := diagnoseFold(g, ng, railgraph.KindsFor(tr.Mode), tr.Path, v)
				if d.cause == "other" && isStop { // where two legs join at a stop
					switch n := btoi(len(leg(tr, js-1)) > 0) + btoi(len(leg(tr, js)) > 0); n {
					case 2:
						d.cause = "stop_joint_routed"
					case 1:
						d.cause = "stop_joint_straight"
					default:
						d.cause = "stop_joint_both_straight"
					}
				}
				st.causes[d.cause]++
				folds = append(folds, foldEx{mname, legName, d, tr.Path[v], turn})
			}
		}
		if hit {
			st.foldPaths++
		}
	}
	for _, m := range modeNames {
		st := stats[m.mode]
		if st == nil {
			continue
		}
		t.Logf("continuity %-9s interior stops %d, arrival/departure gap > 20 m %d (%.2f%%); fold-back vertices %d (%d next to a stop) in %d of %d paths (%.2f%%)",
			m.name, st.interior, st.gaps, pct(st.gaps, st.interior), st.folds, st.foldsAtStop, st.foldPaths, st.paths, pct(st.foldPaths, st.paths))
	}
	for _, m := range modeNames {
		if st := stats[m.mode]; st != nil && (st.folds > 0 || st.genuine > 0) {
			t.Logf("fold causes %-9s topology_gap %d, stub_excursion %d, kind_boundary %d, other %d (at a stop where two routed legs join %d, where a straight and a routed leg join %d, where two straight legs join %d, inside a leg %d); genuine reversals at stops %d",
				m.name, st.causes["topology_gap"], st.causes["stub_excursion"], st.causes["kind_boundary"],
				st.causes["other"]+st.causes["stop_joint_routed"]+st.causes["stop_joint_straight"]+st.causes["stop_joint_both_straight"],
				st.causes["stop_joint_routed"], st.causes["stop_joint_straight"], st.causes["stop_joint_both_straight"], st.causes["other"], st.genuine)
		}
	}
	// Per mode: the 15 largest gaps at distinct stops, and 15 fold-backs spread
	// over the list sorted by position.
	sort.Slice(gaps, func(i, j int) bool { return gaps[i].gap > gaps[j].gap })
	sort.Slice(folds, func(i, j int) bool {
		if folds[i].at != folds[j].at {
			return folds[i].at[0] < folds[j].at[0] || folds[i].at[0] == folds[j].at[0] && folds[i].at[1] < folds[j].at[1]
		}
		return folds[i].leg < folds[j].leg
	})
	for _, m := range modeNames {
		shown := map[string]bool{}
		for _, g := range gaps {
			if len(shown) == 15 {
				break
			}
			if g.mode == m.name && !shown[g.name] {
				shown[g.name] = true
				t.Logf("  gap %6.0f m %-9s %q", g.gap, g.mode, g.name)
			}
		}
		var sel []foldEx
		for _, f := range folds {
			if f.mode == m.name {
				sel = append(sel, f)
			}
		}
		step := max(1, len(sel)/10)
		for i, k := 0, 0; i < len(sel) && k < 10; i, k = i+step, k+1 {
			f := sel[i]
			t.Logf("  fold-back %-9s at lat,lon %.5f,%.5f turn %.0f° %s (degree %d/%d all kinds, unconnected node %.1f m, excursion %.0f m) on %s",
				f.mode, f.at[1], f.at[0], f.turn, f.diag.cause, f.diag.degKs, f.diag.degAll, f.diag.gap, f.diag.excursion, f.leg)
		}
	}
}

// nodeGrid buckets graph nodes in cells of 0.001 degrees.
type nodeGrid map[[2]int32][]uint32

func newNodeGrid(g *railgraph.Graph) nodeGrid {
	ng := nodeGrid{}
	for n := range g.Lat {
		k := [2]int32{g.Lon[n] / 10000, g.Lat[n] / 10000}
		ng[k] = append(ng[k], uint32(n))
	}
	return ng
}

// near calls fn for every node within about 100 m of p.
func (ng nodeGrid) near(p geo.Point, fn func(n uint32)) {
	cx, cy := int32(math.Floor(p[0]*1000)), int32(math.Floor(p[1]*1000))
	for x := cx - 1; x <= cx+1; x++ {
		for y := cy - 1; y <= cy+1; y++ {
			for _, n := range ng[[2]int32{x, y}] {
				fn(n)
			}
		}
	}
}

// foldDiag explains one fold-back vertex.
type foldDiag struct {
	cause          string  // topology_gap, kind_boundary, stub_excursion or other
	degKs, degAll  int     // distinct neighbours over the mode's kinds and over all kinds
	gap, excursion float64 // metres: nearest unconnected node with a mode kind; path retraced after the fold
}

// diagnoseFold classifies the fold at path[v]. The graph node is the nearest
// one within 3 m (paths are rounded to 1e-5 degrees). A compatible node under
// 2 m away that is neither it nor a neighbour is a topology gap; a node whose
// only edge of the mode's kinds continues as another kind is a kind boundary;
// a node with one neighbour over the mode's kinds is a stub end.
func diagnoseFold(g *railgraph.Graph, ng nodeGrid, ks railgraph.Kinds, path [][2]float64, v int) foldDiag {
	d := foldDiag{cause: "other", gap: math.Inf(1)}
	p := geo.Point(path[v])
	node, best := uint32(math.MaxUint32), 3.0
	ng.near(p, func(n uint32) {
		if h := geo.Haversine(p, g.Point(n)); h < best {
			node, best = n, h
		}
	})
	// excursion: path length after the fold that stays within 10 m of the path before it
	for k := v + 1; k < len(path) && d.excursion < 2000; k++ {
		in := false
		for j := max(1, v-50); j <= v; j++ {
			if _, _, x := geo.Project(path[k], path[j-1], path[j]); x < 10 {
				in = true
				break
			}
		}
		if !in {
			break
		}
		d.excursion += geo.Haversine(path[k-1], path[k])
	}
	if node == math.MaxUint32 {
		return d
	}
	nb := map[uint32]bool{}
	nbKs := map[uint32]bool{}
	for e := g.Off[node]; e < g.Off[node+1]; e++ {
		nb[g.To[e]] = true
		if g.Kind[e]&ks != 0 {
			nbKs[g.To[e]] = true
		}
	}
	d.degKs, d.degAll = len(nbKs), len(nb)
	ng.near(p, func(n uint32) {
		if n == node || nb[n] {
			return
		}
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks != 0 {
				d.gap = math.Min(d.gap, geo.Haversine(g.Point(node), g.Point(n)))
				return
			}
		}
	})
	switch {
	case d.gap < 2:
		d.cause = "topology_gap"
	case d.degKs <= 1 && d.degAll > d.degKs:
		d.cause = "kind_boundary"
	case d.degKs <= 1:
		d.cause = "stub_excursion"
	}
	return d
}

func pct(a, b int) float64 {
	if b == 0 {
		return 0
	}
	return 100 * float64(a) / float64(b)
}

// turnAngle is the change of heading at b in degrees (0 straight on, 180 back).
func turnAngle(a, b, c geo.Point) float64 {
	cos := math.Cos(b[1] * math.Pi / 180)
	x1, y1 := (b[0]-a[0])*cos, b[1]-a[1]
	x2, y2 := (c[0]-b[0])*cos, c[1]-b[1]
	h := math.Abs(math.Atan2(x1*y2-y1*x2, x1*x2+y1*y2)) * 180 / math.Pi
	return h
}

// retraces reports whether the departing leg starts back along the arriving
// one: its point about 30 m in lies within 10 m of the arriving leg.
func retraces(arr, dep []geo.Point) bool {
	if len(arr) < 2 || len(dep) < 2 {
		return false
	}
	probe := dep[len(dep)-1]
	var d float64
	for k := 1; k < len(dep); k++ {
		d += geo.Haversine(dep[k-1], dep[k])
		if d >= 30 {
			probe = dep[k]
			break
		}
	}
	for k := 1; k < len(arr); k++ {
		if _, _, x := geo.Project(probe, arr[k-1], arr[k]); x < 10 {
			return true
		}
	}
	return false
}

func btoi(b bool) int {
	if b {
		return 1
	}
	return 0
}
