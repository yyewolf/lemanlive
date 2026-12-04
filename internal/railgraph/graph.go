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
	KindBus  // a road some bus or trolleybus route relation runs on
	KindRoad // any other road a bus can drive on: the fallback where no relation covers a stop
)

// Structure says what carries an edge: plain ground, a tunnel or a bridge.
type Structure uint8

const (
	StructNone Structure = iota
	StructTunnel
	StructBridge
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
	Lat, Lon []int32     // E7 degrees, per node
	Off      []uint32    // len nodes+1; edges of node n are Off[n]:Off[n+1]
	To       []uint32    // per directed edge
	Kind     []Kinds     // per directed edge
	Struct   []Structure // per directed edge; nil or shorter in a graph read from a version 1 file: none
	Len      []float32   // metres, computed at Load/Finish, not stored
	Comp     []uint32    // weakly connected component per node, computed at Load/Finish

	// core is one past the last directed edge with a kind other than KindRoad,
	// computed at Load/Finish. FromOSM numbers the nodes of rail and bus-route
	// ways first, so those edges fill a short prefix and a search that does not
	// use KindRoad needs scratch for that prefix only (see Router).
	core int

	// grid maps a cell to the directed edges (by index) of the undirected
	// edges crossing it.
	grid map[[2]int32][]uint32
}

// EdgeIn is an input edge; From and To are node indices.
type EdgeIn struct {
	From, To uint32
	Kind     Kinds
	OneWay   bool
	Struct   Structure // the same both ways
}

// NewGraph builds the CSR, merges duplicate node pairs (OR of kinds), then Finish.
func NewGraph(lat, lon []int32, edges []EdgeIn) *Graph {
	type pair struct{ from, to uint32 }
	merged := make(map[pair]Kinds, 2*len(edges))
	structs := make(map[pair]Structure)
	put := func(p pair, e EdgeIn) {
		merged[p] |= e.Kind
		if e.Struct != StructNone && structs[p] == StructNone { // two ways on one node pair: the first tagged one
			structs[p] = e.Struct
		}
	}
	for _, e := range edges {
		put(pair{e.From, e.To}, e)
		if !e.OneWay {
			put(pair{e.To, e.From}, e)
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
		Off:    make([]uint32, len(lat)+1),
		To:     make([]uint32, len(pairs)),
		Kind:   make([]Kinds, len(pairs)),
		Struct: make([]Structure, len(pairs)),
	}
	for i, p := range pairs {
		g.Off[p.from+1]++
		g.To[i] = p.to
		g.Kind[i] = merged[p]
		g.Struct[i] = structs[p]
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
	g.core = 0
	for e := len(g.Kind) - 1; e >= 0; e-- {
		if g.Kind[e]&^KindRoad != 0 {
			g.core = e + 1
			break
		}
	}
}

func (g *Graph) hasEdge(from, to uint32) bool {
	_, ok := g.edgeBetween(from, to)
	return ok
}

// edgeBetween returns the directed edge from -> to, if there is one.
func (g *Graph) edgeBetween(from, to uint32) (uint32, bool) {
	for e := g.Off[from]; e < g.Off[from+1]; e++ {
		if g.To[e] == to {
			return e, true
		}
	}
	return 0, false
}

// edgeFrom returns the source node of directed edge e (CSR has no from array).
func (g *Graph) edgeFrom(e uint32) uint32 {
	return uint32(sort.Search(len(g.Lat), func(n int) bool { return g.Off[n+1] > e }))
}

// edgeHit is a candidate edge near a query point. The grid indexes one
// directed edge per undirected edge, so Fwd and Bwd carry the permitted kinds
// of both directions: Fwd means From -> To is allowed, Bwd means To -> From.
type edgeHit struct {
	E        uint32 // directed edge From -> To held by the grid
	From, To uint32
	Fwd, Bwd bool
	Q        geo.Point // closest point on the edge
	T        float64   // fraction of From -> To at Q
	Dist     float64   // metres from the query point to Q
	// AtNode is set when Q is an end node N of the edge (T is 0 or 1). The
	// router then treats the hit as the node itself: a route may leave or
	// reach it by any permitted edge, so one hit stands for all edges there.
	AtNode bool
	N      uint32
}

// nearEdges returns up to limit edges within radius metres of p that allow
// some kind of ks in at least one direction (and are in only, when it is not
// nil), nearest first. Hits projecting
// onto the same node count once (see edgeHit.AtNode), and hits of one
// short-edged switch, or of one track (an edge and its end nodes), share a
// slot; hits whose projections merely coincide, like tracks crossing on a
// bridge, are all kept. Up to limit slots are filled.
func (g *Graph) nearEdges(p geo.Point, radius float64, ks Kinds, only *EdgeSet, limit int) []edgeHit {
	const mPerDeg = 111195.0802
	dLat := radius / mPerDeg
	dLon := dLat / math.Max(math.Cos(p[1]*math.Pi/180), 0.01)
	var hits []edgeHit
	for x := cellOf(p[0] - dLon); x <= cellOf(p[0]+dLon); x++ {
		for y := cellOf(p[1] - dLat); y <= cellOf(p[1]+dLat); y++ {
			for _, e := range g.grid[[2]int32{x, y}] {
				if h, ok := g.hit(e, p, radius, ks, only); ok && !hasHit(hits, e) {
					hits = append(hits, h)
				}
			}
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Dist != hits[j].Dist {
			return hits[i].Dist < hits[j].Dist
		}
		return hits[i].E < hits[j].E
	})
	// A hit on an edge sharing a node with a kept hit's edge, projecting within
	// 2 m of it (the short edges and nodes of one switch), is kept, as it may
	// offer other headings, but does not take a slot: a parallel track a few
	// metres away still gets one. Tracks crossing without a shared node do.
	// Nor does a hit on an end node of an edge a kept hit projects into: it is
	// that same track one edge on, however far along. Otherwise each track of
	// a station took two slots (the edge beside the stop and the next edge's
	// node), and four slots reached only the two nearest tracks.
	kept := hits[:0]
	slots := 0
	for _, h := range hits {
		dup, free := false, false
		for _, k := range kept {
			dup = dup || h.AtNode && k.AtNode && h.N == k.N
			shared := h.From == k.From || h.From == k.To || h.To == k.From || h.To == k.To
			free = free || shared && geo.Haversine(h.Q, k.Q) <= 2
			free = free || h.AtNode && !k.AtNode && (h.N == k.From || h.N == k.To)
		}
		switch {
		case dup:
		case free && len(kept) < 2*limit:
			kept = append(kept, h)
		case slots < limit:
			kept = append(kept, h)
			slots++
		}
	}
	return kept
}

func hasHit(hits []edgeHit, e uint32) bool {
	for _, h := range hits {
		if h.E == e {
			return true
		}
	}
	return false
}

func (g *Graph) hit(e uint32, p geo.Point, radius float64, ks Kinds, only *EdgeSet) (edgeHit, bool) {
	from, to := g.edgeFrom(e), g.To[e]
	h := edgeHit{E: e, From: from, To: to, Fwd: g.Kind[e]&ks != 0 && only.has(e)}
	if r, ok := g.edgeBetween(to, from); ok {
		h.Bwd = g.Kind[r]&ks != 0 && only.has(r)
	}
	if !h.Fwd && !h.Bwd {
		return h, false
	}
	h.Q, h.T, h.Dist = geo.Project(p, g.Point(from), g.Point(to))
	switch h.T {
	case 0:
		h.AtNode, h.N, h.Q = true, from, g.Point(from)
	case 1:
		h.AtNode, h.N, h.Q = true, to, g.Point(to)
	}
	return h, h.Dist <= radius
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

// StructOf returns what carries directed edge e.
func (g *Graph) StructOf(e uint32) Structure {
	if int(e) < len(g.Struct) {
		return g.Struct[e]
	}
	return StructNone
}

// Point returns node n as a [lon, lat] point in degrees.
func (g *Graph) Point(n uint32) geo.Point {
	return geo.Point{float64(g.Lon[n]) / 1e7, float64(g.Lat[n]) / 1e7}
}
