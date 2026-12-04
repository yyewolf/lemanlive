package railgraph

import (
	"math"

	"lemanlive/internal/geo"
)

// Span is a stretch of a path carried by a tunnel or a bridge, in metres along
// the path (haversine between its points, as stop distances are measured).
type Span struct {
	From, To float32
	Kind     Structure
}

const (
	// structStep is how far apart the path is sampled.
	structStep = 10.0
	// structRadius is how far from a sample the edge under it may be: paths
	// are rounded to about 1 m and simplified within 5 m of the track.
	structRadius = 8.0
	// structAngle is the largest angle (degrees) between the path and the edge
	// under it: a road crossing over a tunnel is not the tunnel.
	structAngle = 30.0
	// structGap is the most of unmatched or other path (metres) inside one
	// span: a sample off the track (a simplified curve) does not split it.
	structGap = 25.0
	// structMin is the shortest span kept, metres: a culvert under the line or
	// a few metres of mistagged way are not worth drawing.
	structMin = 20.0
)

// Structures returns the tunnels and bridges along path, a polyline drawn over
// edges of kinds ks, in order. Each sample takes the structure of the nearest
// edge of ks within structRadius that runs along the path; runs of one
// structure become spans reaching halfway to the samples either side.
func (g *Graph) Structures(path []geo.Point, ks Kinds) []Span {
	if ks == 0 || len(path) < 2 || len(g.Struct) == 0 {
		return nil
	}
	type sample struct {
		at float64
		st Structure
		ok bool // an edge was found
	}
	var samples []sample
	cur := noEdge
	var along float64
	for i := 1; i < len(path); i++ {
		a, b := path[i-1], path[i]
		l := geo.Haversine(a, b)
		if l == 0 {
			continue
		}
		n := max(1, int(math.Round(l/structStep)))
		for k := 0; k < n; k++ {
			t := (float64(k) + 0.5) / float64(n)
			p := geo.Point{a[0] + t*(b[0]-a[0]), a[1] + t*(b[1]-a[1])}
			cur = g.edgeUnder(p, a, b, ks, cur)
			s := sample{at: along + t*l}
			if cur != noEdge {
				s.st, s.ok = g.StructOf(cur), true
			}
			samples = append(samples, s)
		}
		along += l
	}
	total := float32(along)

	var spans []Span
	for i := 0; i < len(samples); {
		if samples[i].st == StructNone {
			i++
			continue
		}
		kind := samples[i].st
		last := i
		for j := i + 1; j < len(samples) && samples[j].at-samples[last].at <= structGap+structStep; j++ {
			if samples[j].st == kind {
				last = j
			}
		}
		from := samples[i].at - structStep/2
		if i > 0 {
			from = (samples[i-1].at + samples[i].at) / 2
		}
		to := samples[last].at + structStep/2
		if last+1 < len(samples) {
			to = (samples[last].at + samples[last+1].at) / 2
		}
		sp := Span{float32(max(from, 0)), min(float32(to), total), kind}
		if n := len(spans); n > 0 && spans[n-1].Kind == kind && sp.From-spans[n-1].To <= structGap {
			spans[n-1].To = sp.To
		} else {
			spans = append(spans, sp)
		}
		i = last + 1
	}
	out := spans[:0]
	for _, sp := range spans {
		if sp.To-sp.From >= structMin {
			out = append(out, sp)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

const noEdge = ^uint32(0)

// edgeUnder returns the directed edge of ks nearest p within structRadius that
// runs along the segment a-b, or noEdge. It follows the track of the previous
// answer (that edge and those at its ends) while one of them is in reach, and
// searches the grid only when none is: consecutive samples are nearly always on
// the same track, and a parallel one a few metres off is not a reason to switch.
func (g *Graph) edgeUnder(p, a, b geo.Point, ks Kinds, prev uint32) uint32 {
	cosLat := math.Cos(p[1] * math.Pi / 180)
	hx, hy := (b[0]-a[0])*cosLat, b[1]-a[1]
	hl := math.Hypot(hx, hy)
	best, bestD := noEdge, structRadius
	try := func(e uint32) {
		from, to := g.edgeFrom(e), g.To[e]
		if !g.allows(e, from, to, ks) {
			return
		}
		pa, pb := g.Point(from), g.Point(to)
		ex, ey := (pb[0]-pa[0])*cosLat, pb[1]-pa[1]
		el := math.Hypot(ex, ey)
		if el == 0 || hl == 0 || math.Abs(hx*ex+hy*ey)/(hl*el) < math.Cos(structAngle*math.Pi/180) {
			return
		}
		if _, _, d := geo.Project(p, pa, pb); d < bestD || d == bestD && e < best {
			best, bestD = e, d
		}
	}
	if prev != noEdge {
		try(prev)
		for _, n := range [2]uint32{g.edgeFrom(prev), g.To[prev]} {
			for e := g.Off[n]; e < g.Off[n+1]; e++ {
				try(e)
			}
		}
		if best != noEdge {
			return best // still on the track it was on: no need to look further
		}
	}
	const mPerDeg = 111195.0802
	dLat := structRadius / mPerDeg
	dLon := dLat / math.Max(cosLat, 0.01)
	for x := cellOf(p[0] - dLon); x <= cellOf(p[0]+dLon); x++ {
		for y := cellOf(p[1] - dLat); y <= cellOf(p[1]+dLat); y++ {
			for _, e := range g.grid[[2]int32{x, y}] {
				try(e)
			}
		}
	}
	return best
}

// allows says whether some direction of edge e (from -> to) carries a kind of ks.
func (g *Graph) allows(e, from, to uint32, ks Kinds) bool {
	if g.Kind[e]&ks != 0 {
		return true
	}
	r, ok := g.edgeBetween(to, from)
	return ok && g.Kind[r]&ks != 0
}

// Structures is Graph.Structures on the router's graph.
func (r *Router) Structures(path []geo.Point, ks Kinds) []Span {
	return r.g.Structures(path, ks)
}
