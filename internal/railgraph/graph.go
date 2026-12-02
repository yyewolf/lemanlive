// Package railgraph is an immutable routing graph of rail tracks and bus roads.
package railgraph

import (
	"math"
	"sort"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
)

// Kinds is a bitmask of edge kinds.
type Kinds uint8

const (
	KindRail Kinds = 1 << iota
	KindNarrowGauge
	KindLightRail
	KindTram
	KindSubway
	KindFunicular
	KindBus
)

// KindsFor returns the allowed kinds for a mode; 0 means "always straight".
func KindsFor(m gtfs.Mode) Kinds {
	switch m {
	case gtfs.ModeRail:
		return KindRail | KindNarrowGauge | KindLightRail
	case gtfs.ModeTram:
		return KindTram | KindLightRail | KindNarrowGauge
	case gtfs.ModeMetro:
		return KindSubway | KindLightRail | KindNarrowGauge
	case gtfs.ModeFunicular:
		return KindFunicular | KindNarrowGauge
	case gtfs.ModeBus:
		return KindBus
	}
	return 0
}

// gridCell is the grid index cell size in degrees.
const gridCell = 0.005

// Graph is an immutable directed graph in CSR form. A two-way OSM edge is
// stored as two directed edges.
type Graph struct {
	Lat, Lon []int32   // E7 degrees, per node
	Off      []uint32  // len nodes+1; edges of node n are Off[n]:Off[n+1]
	To       []uint32  // per directed edge
	Kind     []Kinds   // per directed edge
	Len      []float32 // metres, computed at Load/Finish, not stored
	Comp     []uint32  // weakly connected component per node, computed at Load/Finish

	// grid maps a cell to the directed edges (by index) of the undirected
	// edges crossing it.
	grid map[[2]int32][]uint32
}

// EdgeIn is an input edge; From and To are node indices.
type EdgeIn struct {
	From, To uint32
	Kind     Kinds
	OneWay   bool
}

// NewGraph builds the CSR, merges duplicate node pairs (OR of kinds), then Finish.
func NewGraph(lat, lon []int32, edges []EdgeIn) *Graph {
	type pair struct{ from, to uint32 }
	merged := make(map[pair]Kinds, 2*len(edges))
	for _, e := range edges {
		merged[pair{e.From, e.To}] |= e.Kind
		if !e.OneWay {
			merged[pair{e.To, e.From}] |= e.Kind
		}
	}
	pairs := make([]pair, 0, len(merged))
	for p := range merged {
		pairs = append(pairs, p)
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].from != pairs[j].from {
			return pairs[i].from < pairs[j].from
		}
		return pairs[i].to < pairs[j].to
	})
	g := &Graph{
		Lat: lat, Lon: lon,
		Off:  make([]uint32, len(lat)+1),
		To:   make([]uint32, len(pairs)),
		Kind: make([]Kinds, len(pairs)),
	}
	for i, p := range pairs {
		g.Off[p.from+1]++
		g.To[i] = p.to
		g.Kind[i] = merged[p]
	}
	for n := range lat {
		g.Off[n+1] += g.Off[n]
	}
	g.Finish()
	return g
}

// Finish computes Len, Comp and the grid index from the stored arrays.
func (g *Graph) Finish() {
	nodes := len(g.Lat)
	g.Len = make([]float32, len(g.To))
	g.grid = make(map[[2]int32][]uint32)
	parent := make([]uint32, nodes)
	for i := range parent {
		parent[i] = uint32(i)
	}
	var find func(uint32) uint32
	find = func(x uint32) uint32 {
		for parent[x] != x {
			parent[x] = parent[parent[x]]
			x = parent[x]
		}
		return x
	}
	for n := 0; n < nodes; n++ {
		a := g.Point(uint32(n))
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			m := g.To[e]
			b := g.Point(m)
			g.Len[e] = float32(geo.Haversine(a, b))
			if ra, rb := find(uint32(n)), find(m); ra != rb {
				parent[ra] = rb
			}
			if uint32(n) < m || !g.hasEdge(m, uint32(n)) { // index each undirected edge once
				g.indexEdge(e, a, b)
			}
		}
	}
	g.Comp = make([]uint32, nodes)
	for n := range g.Comp {
		g.Comp[n] = find(uint32(n))
	}
}

func (g *Graph) hasEdge(from, to uint32) bool {
	for e := g.Off[from]; e < g.Off[from+1]; e++ {
		if g.To[e] == to {
			return true
		}
	}
	return false
}

func (g *Graph) indexEdge(e uint32, a, b geo.Point) {
	x0, x1 := cellOf(math.Min(a[0], b[0])), cellOf(math.Max(a[0], b[0]))
	y0, y1 := cellOf(math.Min(a[1], b[1])), cellOf(math.Max(a[1], b[1]))
	for x := x0; x <= x1; x++ {
		for y := y0; y <= y1; y++ {
			k := [2]int32{x, y}
			g.grid[k] = append(g.grid[k], e)
		}
	}
}

func cellOf(deg float64) int32 { return int32(math.Floor(deg / gridCell)) }

// Point returns node n as a [lon, lat] point in degrees.
func (g *Graph) Point(n uint32) geo.Point {
	return geo.Point{float64(g.Lon[n]) / 1e7, float64(g.Lat[n]) / 1e7}
}
