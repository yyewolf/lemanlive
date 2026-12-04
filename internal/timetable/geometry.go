package timetable

import (
	"math"
	"runtime"
	"sync"
	"sync/atomic"

	"lemanlive/internal/geo"
	"lemanlive/internal/railgraph"
)

// maxRouteWorkers caps the goroutines that route legs. Each one holds router
// scratch of 12 bytes per search state, a state being a node for bus and a
// directed edge for rail (about 54 MB on the Swiss graph's 4.5 million), and
// the GC lets the heap grow to twice what is live, so each worker costs about
// 80 MB of peak for a few seconds saved (3 s on 12 workers, 6 s on 2).
const maxRouteWorkers = 2

// LegRouter is satisfied by *railgraph.Router; tests use a fake.
type LegRouter interface {
	Leg(a, b geo.Point, ks railgraph.Kinds) ([]geo.Point, railgraph.LegResult)
}

// TraceRouter is a LegRouter that can also keep a leg to a line's published
// trace; *railgraph.Router is one.
type TraceRouter interface {
	LegRouter
	LegOn(a, b geo.Point, ks railgraph.Kinds, only *railgraph.EdgeSet) ([]geo.Point, railgraph.LegResult)
	EdgesOn(lines [][]geo.Point, ks railgraph.Kinds, tol float64) *railgraph.EdgeSet
}

// StructureRouter is a LegRouter that can also tell the tunnels and bridges
// along a routed path; *railgraph.Router is one.
type StructureRouter interface {
	LegRouter
	Structures(path []geo.Point, ks railgraph.Kinds) []railgraph.Span
}

// legKey identifies one cached leg. trace is 0 or names the edge set of the
// line's trace (see traceSets): two lines may drive between the same two
// stops by different streets.
type legKey struct {
	from, to uint32
	ks       railgraph.Kinds
	trace    uint16
}

type legVal struct {
	pts    []geo.Point
	res    railgraph.LegResult
	traced bool // routed on the line's trace
}

// traceSets gives each (trace, kinds) in use the edges of the graph on it.
type traceSets struct {
	r    TraceRouter
	by   map[[2]string]int // operator, lineKey -> index into traces
	all  []Trace
	ids  map[[2]int]uint16 // trace index, kinds -> id; 0 when no edge is on it
	sets []*railgraph.EdgeSet
}

func newTraceSets(traces []Trace, r LegRouter) *traceSets {
	tr, ok := r.(TraceRouter)
	if !ok || len(traces) == 0 {
		return nil
	}
	ts := &traceSets{r: tr, by: map[[2]string]int{}, all: traces, ids: map[[2]int]uint16{}, sets: []*railgraph.EdgeSet{nil}}
	for i, t := range traces {
		ts.by[[2]string{t.Operator, t.Line}] = i
	}
	return ts
}

// onTrace widens a mode's kinds for routing on a trace: the trace says which
// roads a bus takes, so it need not be a road of a bus route relation.
func onTrace(ks railgraph.Kinds) railgraph.Kinds {
	if ks == railgraph.KindBus {
		return railgraph.KindBus | railgraph.KindRoad
	}
	return ks
}

// idFor returns the id of the edge set for t's line, 0 without one.
func (ts *traceSets) idFor(t *Trip, ks railgraph.Kinds) uint16 {
	if ts == nil || ks == 0 {
		return 0
	}
	i, ok := ts.by[[2]string{t.Operator, lineKey(t.Line)}]
	if !ok {
		return 0
	}
	k := [2]int{i, int(ks)}
	id, ok := ts.ids[k]
	if !ok {
		if set := ts.r.EdgesOn(ts.all[i].Lines, onTrace(ks), traceTol); set.Len() > 0 && len(ts.sets) < 1<<16 {
			id = uint16(len(ts.sets))
			ts.sets = append(ts.sets, set)
		}
		ts.ids[k] = id
	}
	return id
}

// seqKey identifies a distinct (kinds, stop sequence) as a string of bytes.
type seqKey string

// seqOut is the shared result for one stop sequence.
type seqOut struct {
	ks    railgraph.Kinds
	trace uint16
	stops []uint32
	path  [][2]float64
	dist  []float32
	bbox  [4]float64
	spans []railgraph.Span // tunnels and bridges along path
}

// stopsKey identifies one shared Stops slice as one line drives it (all trips
// sharing it share the sequence and mode; trips of two lines may share it).
type stopsKey struct {
	first *StopTime
	n     int
	ks    railgraph.Kinds
	trace uint16
}

// ApplyGeometry replaces each trip's straight Path with a routed one, rewrites
// StopTime.Dist and Trip.BBox. Trips with the same (kinds, stop sequence) share
// one Path slice and one Stops-Dist computation. Legs are cached per
// (from stop, to stop, kinds) while the paths are built, and computed on
// min(GOMAXPROCS, maxRouteWorkers) workers. r == nil is a no-op.
// Where fd.Traces has the published trace of a trip's line (same operator and
// line name) and r is a TraceRouter, a leg is first routed over the roads or
// tracks on that trace alone, and like any other leg where that fails.
// Counts go to fd.Info.Geometry with keys "routed", "traced" (routed on a
// trace), "no_match", "no_path", "too_long", "straight_mode" (legs), and
// "paths" (distinct paths).
func ApplyGeometry(fd *FeedData, r LegRouter) {
	if r == nil {
		return
	}
	// Group trips by sequence; remember each distinct Stops slice once.
	seqs := make(map[seqKey]*seqOut)
	byStops := make(map[stopsKey]*seqOut)
	type shared struct {
		stops []StopTime
		so    *seqOut
	}
	var distinct []shared
	traces := newTraceSets(fd.Traces, r)
	keyOf := func(t *Trip) stopsKey {
		ks := railgraph.KindsFor(t.Mode)
		return stopsKey{&t.Stops[0], len(t.Stops), ks, traces.idFor(t, ks)}
	}
	for i := range fd.Trips {
		t := &fd.Trips[i]
		if len(t.Stops) < 2 {
			continue
		}
		sk := keyOf(t)
		if _, ok := byStops[sk]; ok {
			continue
		}
		buf := make([]byte, 3, 3+4*len(t.Stops))
		buf[0], buf[1], buf[2] = byte(sk.ks), byte(sk.trace), byte(sk.trace>>8)
		for _, s := range t.Stops {
			buf = append(buf, byte(s.Stop), byte(s.Stop>>8), byte(s.Stop>>16), byte(s.Stop>>24))
		}
		so, ok := seqs[seqKey(buf)]
		if !ok {
			so = &seqOut{ks: sk.ks, trace: sk.trace, stops: make([]uint32, len(t.Stops))}
			for j, s := range t.Stops {
				so.stops[j] = s.Stop
			}
			seqs[seqKey(buf)] = so
		}
		byStops[sk] = so
		distinct = append(distinct, shared{t.Stops, so})
	}

	legs := computeLegs(fd, seqs, r, traces)

	counts := map[string]int{"routed": 0, "traced": 0, "no_match": 0, "no_path": 0, "too_long": 0, "straight_mode": 0}
	for k, v := range legs {
		switch {
		case k.ks == 0:
			counts["straight_mode"]++
		case v.traced:
			counts["traced"]++
		case v.res == railgraph.LegRouted:
			counts["routed"]++
		case v.res == railgraph.LegNoMatch:
			counts["no_match"]++
		case v.res == railgraph.LegNoPath:
			counts["no_path"]++
		case v.res == railgraph.LegTooLong:
			counts["too_long"]++
		}
	}
	counts["paths"] = len(seqs)
	fd.Info.Geometry = counts

	for _, so := range seqs {
		buildPath(fd, so, legs, false)
	}
	if sr, ok := r.(StructureRouter); ok {
		findStructures(seqs, sr)
	}
	for _, d := range distinct {
		for i := range d.stops {
			d.stops[i].Dist = d.so.dist[i]
		}
	}
	for i := range fd.Trips {
		t := &fd.Trips[i]
		if len(t.Stops) < 2 {
			continue
		}
		so := byStops[keyOf(t)]
		t.Path, t.BBox, t.Structs = so.path, so.bbox, so.spans
	}
}

// findStructures fills the spans of every routed sequence, on GOMAXPROCS
// workers (the graph is only read).
func findStructures(seqs map[seqKey]*seqOut, sr StructureRouter) {
	all := make([]*seqOut, 0, len(seqs))
	for _, so := range seqs {
		if so.ks != 0 && len(so.path) >= 2 {
			all = append(all, so)
		}
	}
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < runtime.GOMAXPROCS(0); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1) - 1)
				if i >= len(all) {
					return
				}
				so := all[i]
				so.spans = sr.Structures(so.path, onTrace(so.ks))
			}
		}()
	}
	wg.Wait()
}

// computeLegs routes every distinct leg of every sequence on at most maxRouteWorkers goroutines.
func computeLegs(fd *FeedData, seqs map[seqKey]*seqOut, r LegRouter, traces *traceSets) map[legKey]legVal {
	set := make(map[legKey]struct{})
	for _, so := range seqs {
		for i := 1; i < len(so.stops); i++ {
			if so.stops[i-1] != so.stops[i] {
				set[legKey{so.stops[i-1], so.stops[i], so.ks, so.trace}] = struct{}{}
			}
		}
	}
	keys := make([]legKey, 0, len(set))
	for k := range set {
		keys = append(keys, k)
	}
	vals := make([]legVal, len(keys))
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < min(runtime.GOMAXPROCS(0), maxRouteWorkers); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1) - 1)
				if i >= len(keys) {
					return
				}
				k := keys[i]
				if k.ks == 0 {
					continue // straight mode: the router is never asked
				}
				a, b := stopPoint(fd, k.from), stopPoint(fd, k.to)
				if k.trace != 0 {
					if pts, res := traces.r.LegOn(a, b, onTrace(k.ks), traces.sets[k.trace]); res == railgraph.LegRouted && len(pts) >= 2 {
						vals[i] = legVal{pts, res, true}
						continue
					}
				}
				vals[i].pts, vals[i].res = r.Leg(a, b, k.ks)
				if vals[i].res == railgraph.LegRouted && len(vals[i].pts) < 2 {
					// both stops snap to one point: no path between them, draw it straight
					vals[i].pts, vals[i].res = nil, railgraph.LegNoPath
				}
			}
		}()
	}
	wg.Wait()
	out := make(map[legKey]legVal, len(keys))
	for i, k := range keys {
		out[k] = vals[i]
	}
	return out
}

func stopPoint(fd *FeedData, i uint32) geo.Point {
	return geo.Point{fd.Stops[i].Lon, fd.Stops[i].Lat}
}

// buildPath fills so.path, so.dist and so.bbox. A router leg runs from the
// snap of its first stop to the snap of its second, never through the stops'
// own coordinates, so a stop's path point is the snapped end of its arriving
// routed leg, else the snapped start of its departing routed leg, else its own
// coordinates. If arrival and departure snaps differ both are in the path and
// the stop sits at the arrival. Unrouted legs are straight between those points.
// Before that, trimJoints cuts out-and-back stubs at joints, and a trimmed
// stop sits at the cut. After a straight-joint trim the cut is the kept path's
// point nearest the other stop's foot, which is the kept point nearest the
// stop's snap (the snap lay on the removed stub). After a routed-joint trim
// the cut is where the two legs diverge, also the kept point nearest the snap
// up to the jointMatch (2 m) tolerance of where divergence is detected.
// With straight set every leg is unrouted. A routed path that rounds to a
// single point is rebuilt straight, so stops at distinct rounded coordinates
// always give at least two points; stops all at one point give one.
func buildPath(fd *FeedData, so *seqOut, legs map[legKey]legVal, straight bool) {
	pts := make([]geo.Point, 0, 2*len(so.stops))
	idx := make([]int, len(so.stops))
	add := func(p geo.Point) {
		p = geo.Round5(p)
		if n := len(pts); n == 0 || pts[n-1] != p {
			pts = append(pts, p)
		}
	}
	// legPts[i] is the routed polyline of leg i (stop i to stop i+1), or nil,
	// with out-and-back artefacts at the joints trimmed (see trimJoints).
	legPts := make([][]geo.Point, max(0, len(so.stops)-1))
	for i := range legPts {
		if straight || so.stops[i] == so.stops[i+1] || so.ks == 0 {
			continue
		}
		if l := legs[legKey{so.stops[i], so.stops[i+1], so.ks, so.trace}]; l.res == railgraph.LegRouted {
			legPts[i] = l.pts
		}
	}
	trimJoints(legPts, func(i int) bool { return so.stops[i] == so.stops[i+1] }, func(i int) geo.Point { return stopPoint(fd, so.stops[i]) })
	routed := func(i int) []geo.Point {
		if i < 0 || i >= len(legPts) {
			return nil
		}
		return legPts[i]
	}
	for i := range so.stops {
		if i > 0 && so.stops[i-1] == so.stops[i] {
			idx[i] = idx[i-1] // repeated stop: same point, zero-length leg
			continue
		}
		last := i
		for last+1 < len(so.stops) && so.stops[last+1] == so.stops[i] {
			last++
		}
		arr, dep := routed(i-1), routed(last)
		switch {
		case len(arr) > 0:
			add(arr[len(arr)-1])
			idx[i] = len(pts) - 1
			if len(dep) > 0 {
				add(dep[0])
			}
		case len(dep) > 0:
			add(dep[0])
			idx[i] = len(pts) - 1
		default:
			add(stopPoint(fd, so.stops[i]))
			idx[i] = len(pts) - 1
		}
		for k := 1; k < len(dep)-1; k++ {
			add(dep[k])
		}
	}
	if len(pts) < 2 && !straight {
		buildPath(fd, so, legs, true)
		return
	}
	pts, idx = geo.Simplify(pts, 5, idx)

	cum := make([]float64, len(pts))
	for i := 1; i < len(pts); i++ {
		cum[i] = cum[i-1] + geo.Haversine(pts[i-1], pts[i])
	}
	so.dist = make([]float32, len(idx))
	for i, j := range idx {
		so.dist[i] = float32(cum[j])
	}
	so.path = pts
	so.bbox = [4]float64{math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)}
	for _, p := range pts {
		so.bbox = [4]float64{min(so.bbox[0], p[0]), min(so.bbox[1], p[1]), max(so.bbox[2], p[0]), max(so.bbox[3], p[1])}
	}
}
