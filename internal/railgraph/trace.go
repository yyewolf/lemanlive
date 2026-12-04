package railgraph

import (
	"math"

	"lemanlive/internal/geo"
)

// EdgeSet is a set of directed edges of one Graph. The nil set holds every edge.
type EdgeSet struct {
	edges map[uint32]struct{}
}

func (s *EdgeSet) has(e uint32) bool {
	if s == nil {
		return true
	}
	_, ok := s.edges[e]
	return ok
}

// Len returns the number of directed edges in the set.
func (s *EdgeSet) Len() int {
	if s == nil {
		return 0
	}
	return len(s.edges)
}

// traceCell is the cell size in degrees of the index EdgesOn makes of a
// trace's segments: about 50 m, so a point is compared with a few of them.
const traceCell = 0.0005

// EdgesOn returns the directed edges with a kind of ks that lie on the
// polylines lines ([lon, lat] points): both ends and the middle are within tol
// metres of them. A line's published trace (a public-transport operator's
// drawing of where its vehicles drive) picks the roads or tracks of that line
// this way. The pieces of lines may come in any order and direction; a
// direction of an edge the graph does not have (a one-way street) is not
// added. An edge that only crosses the trace or touches it at one end is not
// on it.
func (g *Graph) EdgesOn(lines [][]geo.Point, ks Kinds, tol float64) *EdgeSet {
	set := &EdgeSet{edges: map[uint32]struct{}{}}
	const mPerDeg = 111195.0802
	type seg struct{ a, b geo.Point }
	index := map[[2]int32][]seg{}
	cells := map[[2]int32]struct{}{} // graph grid cells the trace runs through
	cell := func(deg float64) int32 { return int32(math.Floor(deg / traceCell)) }
	for _, line := range lines {
		for i := 1; i < len(line); i++ {
			a, b := line[i-1], line[i]
			padLat := tol / mPerDeg
			padLon := padLat / math.Max(math.Cos(a[1]*math.Pi/180), 0.01)
			lo := geo.Point{math.Min(a[0], b[0]) - padLon, math.Min(a[1], b[1]) - padLat}
			hi := geo.Point{math.Max(a[0], b[0]) + padLon, math.Max(a[1], b[1]) + padLat}
			for x := cell(lo[0]); x <= cell(hi[0]); x++ {
				for y := cell(lo[1]); y <= cell(hi[1]); y++ {
					index[[2]int32{x, y}] = append(index[[2]int32{x, y}], seg{a, b})
				}
			}
			for x := cellOf(lo[0]); x <= cellOf(hi[0]); x++ {
				for y := cellOf(lo[1]); y <= cellOf(hi[1]); y++ {
					cells[[2]int32{x, y}] = struct{}{}
				}
			}
		}
	}
	near := func(p geo.Point) bool {
		for _, s := range index[[2]int32{cell(p[0]), cell(p[1])}] {
			if _, _, d := geo.Project(p, s.a, s.b); d <= tol {
				return true
			}
		}
		return false
	}
	for c := range cells {
		for _, e := range g.grid[c] {
			from, to := g.edgeFrom(e), g.To[e]
			rev, hasRev := g.edgeBetween(to, from)
			fwd := g.Kind[e]&ks != 0
			bwd := hasRev && g.Kind[rev]&ks != 0
			if !fwd && !bwd {
				continue
			}
			a, b := g.Point(from), g.Point(to)
			if !near(a) || !near(b) || !near(geo.Point{(a[0] + b[0]) / 2, (a[1] + b[1]) / 2}) {
				continue
			}
			if fwd {
				set.edges[e] = struct{}{}
			}
			if bwd {
				set.edges[rev] = struct{}{}
			}
		}
	}
	return set
}

// NewEdgeSet returns the set of the given directed edges.
func NewEdgeSet(edges ...uint32) *EdgeSet {
	s := &EdgeSet{edges: make(map[uint32]struct{}, len(edges))}
	for _, e := range edges {
		s.edges[e] = struct{}{}
	}
	return s
}
