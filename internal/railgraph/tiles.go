package railgraph

import (
	"math"

	"lemanlive/internal/geo"
)

// TrackLine is a run of track of one kind and structure, simplified.
type TrackLine struct {
	Pts    []geo.Point
	Kind   Kinds
	Struct Structure
}

// TileBox returns the box (minLon, minLat, maxLon, maxLat) of Web Mercator
// tile z/x/y.
func TileBox(z, x, y int) (minLon, minLat, maxLon, maxLat float64) {
	n := math.Exp2(float64(z))
	lon := func(x float64) float64 { return x/n*360 - 180 }
	lat := func(y float64) float64 { return math.Atan(math.Sinh(math.Pi*(1-2*y/n))) * 180 / math.Pi }
	return lon(float64(x)), lat(float64(y + 1)), lon(float64(x + 1)), lat(float64(y))
}

// TileLines returns the tracks of kinds ks in tile z/x/y as lines, each run
// between junctions (or kind and structure changes) joined into one line and
// simplified to within tol metres. An edge belongs to the tile that holds its
// first node, so neighbouring tiles share nothing; a line may run out of the
// tile to the end of its last edge.
func (g *Graph) TileLines(z, x, y int, ks Kinds, tol float64) []TrackLine {
	minLon, minLat, maxLon, maxLat := TileBox(z, x, y)
	in := func(p geo.Point) bool { return p[0] >= minLon && p[0] < maxLon && p[1] >= minLat && p[1] < maxLat }
	// the tile's edges, undirected, owned by the tile; and per node the edges at it
	type edge struct {
		a, b    uint32
		kind    Kinds
		struct_ Structure
	}
	var edges []edge
	at := make(map[uint32][]int)
	for _, e := range g.TracksIn(minLon, minLat, maxLon, maxLat, ks) {
		a, b := e.From, e.To
		if !in(g.Point(a)) {
			if !in(g.Point(b)) {
				continue
			}
			a, b = b, a // owned through its other node
		}
		at[a] = append(at[a], len(edges))
		at[b] = append(at[b], len(edges))
		edges = append(edges, edge{a, b, e.Kind, e.Struct})
	}
	other := func(i int, n uint32) uint32 {
		if edges[i].a == n {
			return edges[i].b
		}
		return edges[i].a
	}
	through := func(n uint32) bool {
		l := at[n]
		return len(l) == 2 && edges[l[0]].kind == edges[l[1]].kind && edges[l[0]].struct_ == edges[l[1]].struct_
	}
	used := make([]bool, len(edges))
	var out []TrackLine
	walk := func(start uint32, i int) {
		pts := []geo.Point{g.Point(start)}
		n := start
		first := i
		for {
			used[i] = true
			n = other(i, n)
			pts = append(pts, g.Point(n))
			if n == start || !through(n) {
				break
			}
			l := at[n]
			next := l[0]
			if next == i {
				next = l[1]
			}
			if used[next] {
				break
			}
			i = next
		}
		out = append(out, TrackLine{Pts: simplify(pts, tol), Kind: edges[first].kind, Struct: edges[first].struct_})
	}
	// starts: nodes a run does not pass through, in a stable order (the edges are sorted)
	for i, e := range edges {
		for _, n := range [2]uint32{e.a, e.b} {
			if !used[i] && !through(n) {
				walk(n, i)
			}
		}
	}
	for i, e := range edges {
		if !used[i] {
			walk(e.a, i) // loops
		}
	}
	return out
}

// simplify is Douglas-Peucker: the fewest points of pts that stay within tol
// metres of all of them; the ends are kept.
func simplify(pts []geo.Point, tol float64) []geo.Point {
	if len(pts) <= 2 || tol <= 0 {
		return pts
	}
	keep := make([]bool, len(pts))
	keep[0], keep[len(pts)-1] = true, true
	var rec func(i, j int)
	rec = func(i, j int) {
		worst, at := 0.0, -1
		for k := i + 1; k < j; k++ {
			if _, _, d := geo.Project(pts[k], pts[i], pts[j]); d > worst {
				worst, at = d, k
			}
		}
		if at >= 0 && worst > tol {
			keep[at] = true
			rec(i, at)
			rec(at, j)
		}
	}
	rec(0, len(pts)-1)
	out := make([]geo.Point, 0, len(pts))
	for i, p := range pts {
		if keep[i] {
			out = append(out, p)
		}
	}
	return out
}
