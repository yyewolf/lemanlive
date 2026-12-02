package timetable

import (
	"math"
	"runtime"
	"sync"
	"sync/atomic"

	"lemanlive/internal/geo"
	"lemanlive/internal/railgraph"
)

// LegRouter is satisfied by *railgraph.Router; tests use a fake.
type LegRouter interface {
	Leg(a, b geo.Point, ks railgraph.Kinds) ([]geo.Point, railgraph.LegResult)
}

// legKey identifies one cached leg.
type legKey struct {
	from, to uint32
	ks       railgraph.Kinds
}

type legVal struct {
	pts []geo.Point
	res railgraph.LegResult
}

// seqKey identifies a distinct (kinds, stop sequence) as a string of bytes.
type seqKey string

// seqOut is the shared result for one stop sequence.
type seqOut struct {
	ks    railgraph.Kinds
	stops []uint32
	path  [][2]float64
	dist  []float32
	bbox  [4]float64
}

// stopsKey identifies one shared Stops slice (all trips sharing it share the
// sequence and mode).
type stopsKey struct {
	first *StopTime
	n     int
	ks    railgraph.Kinds
}

// ApplyGeometry replaces each trip's straight Path with a routed one, rewrites
// StopTime.Dist and Trip.BBox. Trips with the same (kinds, stop sequence) share
// one Path slice and one Stops-Dist computation. Legs are cached per
// (from stop, to stop, kinds) and computed on GOMAXPROCS workers. r == nil is a no-op.
// Counts go to fd.Info.Geometry with keys "routed", "no_match", "no_path",
// "too_long", "straight_mode" (legs), and "paths" (distinct paths).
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
	for i := range fd.Trips {
		t := &fd.Trips[i]
		if len(t.Stops) < 2 {
			continue
		}
		sk := stopsKey{&t.Stops[0], len(t.Stops), railgraph.KindsFor(t.Mode)}
		if _, ok := byStops[sk]; ok {
			continue
		}
		buf := make([]byte, 1, 1+4*len(t.Stops))
		buf[0] = byte(sk.ks)
		for _, s := range t.Stops {
			buf = append(buf, byte(s.Stop), byte(s.Stop>>8), byte(s.Stop>>16), byte(s.Stop>>24))
		}
		so, ok := seqs[seqKey(buf)]
		if !ok {
			so = &seqOut{ks: sk.ks, stops: make([]uint32, len(t.Stops))}
			for j, s := range t.Stops {
				so.stops[j] = s.Stop
			}
			seqs[seqKey(buf)] = so
		}
		byStops[sk] = so
		distinct = append(distinct, shared{t.Stops, so})
	}

	legs := computeLegs(fd, seqs, r)

	counts := map[string]int{"routed": 0, "no_match": 0, "no_path": 0, "too_long": 0, "straight_mode": 0}
	for k, v := range legs {
		switch {
		case k.ks == 0:
			counts["straight_mode"]++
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
		buildPath(fd, so, legs)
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
		so := byStops[stopsKey{&t.Stops[0], len(t.Stops), railgraph.KindsFor(t.Mode)}]
		t.Path, t.BBox = so.path, so.bbox
	}
}

// computeLegs routes every distinct leg of every sequence on GOMAXPROCS workers.
func computeLegs(fd *FeedData, seqs map[seqKey]*seqOut, r LegRouter) map[legKey]legVal {
	set := make(map[legKey]struct{})
	for _, so := range seqs {
		for i := 1; i < len(so.stops); i++ {
			if so.stops[i-1] != so.stops[i] {
				set[legKey{so.stops[i-1], so.stops[i], so.ks}] = struct{}{}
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
	for w := 0; w < runtime.GOMAXPROCS(0); w++ {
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
				vals[i].pts, vals[i].res = r.Leg(a, b, k.ks)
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

// buildPath fills so.path, so.dist and so.bbox.
func buildPath(fd *FeedData, so *seqOut, legs map[legKey]legVal) {
	pts := make([]geo.Point, 0, 2*len(so.stops))
	idx := make([]int, len(so.stops))
	add := func(p geo.Point) {
		p = geo.Round5(p)
		if n := len(pts); n == 0 || pts[n-1] != p {
			pts = append(pts, p)
		}
	}
	add(stopPoint(fd, so.stops[0]))
	idx[0] = len(pts) - 1
	for i := 1; i < len(so.stops); i++ {
		if so.stops[i-1] != so.stops[i] {
			for _, p := range legs[legKey{so.stops[i-1], so.stops[i], so.ks}].pts {
				add(p)
			}
		}
		add(stopPoint(fd, so.stops[i]))
		idx[i] = len(pts) - 1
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
