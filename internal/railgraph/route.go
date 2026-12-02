package railgraph

import (
	"math"
	"sync"
	"sync/atomic"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
)

// maxCandidates is the number of nearest edges tried per stop.
const maxCandidates = 4

// matchRadii are the stop match radii in metres per mode.
var matchRadii = []struct {
	mode   gtfs.Mode
	radius float64
}{
	{gtfs.ModeRail, 150},
	{gtfs.ModeTram, 60},
	{gtfs.ModeMetro, 100},
	{gtfs.ModeFunicular, 100},
	{gtfs.ModeBus, 40},
}

// Radius returns the match radius in metres for a kind set: the largest radius
// of any mode whose KindsFor equals ks. A set that is no mode's exact set (a
// single kind, say) falls back to the largest radius of any mode sharing a
// kind with it; an empty set gives 0.
func Radius(ks Kinds) float64 {
	var exact, shared float64
	for _, m := range matchRadii {
		mk := KindsFor(m.mode)
		if mk == ks {
			exact = math.Max(exact, m.radius)
		}
		if mk&ks != 0 {
			shared = math.Max(shared, m.radius)
		}
	}
	if exact > 0 {
		return exact
	}
	return shared
}

// LegResult says why a leg was or was not routed.
type LegResult int

const (
	LegRouted LegResult = iota
	LegNoMatch
	LegNoPath
	LegTooLong
)

// Router finds paths between stops over a Graph. It is safe for concurrent use.
type Router struct {
	g       *Graph
	pool    sync.Pool
	visited atomic.Int64 // nodes settled by all searches so far
}

// NewRouter returns a Router over g.
func NewRouter(g *Graph) *Router {
	r := &Router{g: g}
	r.pool.New = func() any {
		n := len(g.Lat)
		return &scratch{seen: make([]uint32, n), done: make([]uint32, n), dist: make([]float32, n), prev: make([]uint32, n)}
	}
	return r
}

const noPrev = math.MaxUint32

type heapItem struct {
	f float32
	n uint32
}

// scratch holds per-search arrays, valid where the stamp equals gen.
type scratch struct {
	seen, done []uint32
	dist       []float32
	prev       []uint32
	gen        uint32
	heap       []heapItem
}

func (s *scratch) reset() {
	s.gen++
	if s.gen == 0 { // wrapped: stamps are ambiguous, clear once
		clear(s.seen)
		clear(s.done)
		s.gen = 1
	}
	s.heap = s.heap[:0]
}

func (s *scratch) push(it heapItem) {
	s.heap = append(s.heap, it)
	i := len(s.heap) - 1
	for i > 0 {
		p := (i - 1) / 2
		if s.heap[p].f <= s.heap[i].f {
			break
		}
		s.heap[p], s.heap[i] = s.heap[i], s.heap[p]
		i = p
	}
}

func (s *scratch) pop() heapItem {
	top := s.heap[0]
	last := len(s.heap) - 1
	s.heap[0] = s.heap[last]
	s.heap = s.heap[:last]
	i := 0
	for {
		l, m := 2*i+1, i
		if l < last && s.heap[l].f < s.heap[m].f {
			m = l
		}
		if l+1 < last && s.heap[l+1].f < s.heap[m].f {
			m = l + 1
		}
		if m == i {
			return top
		}
		s.heap[m], s.heap[i] = s.heap[i], s.heap[m]
		i = m
	}
}

// snapPenalty weighs how far a stop is from the edge it snaps to: choosing a
// route costs its length plus snapPenalty times each end's stop-to-edge offset,
// so a far parallel track only wins when it saves more than twice the extra
// offset. The penalty only steers the choice; the cut-offs use plain length.
const snapPenalty = 2

// seed is a search start: the node reached by leaving a source candidate.
type seed struct {
	node uint32
	src  int
	cost float32 // along-edge length to node plus the source snap penalty
}

// Leg returns the path from a to b over edges whose Kind&ks != 0, starting at
// the projection of a and ending at the projection of b (a and b themselves are
// not included). Among the candidate snaps it picks the route of least length
// plus snapPenalty times both stop-to-edge offsets. Consecutive points are
// never equal: a zero-length leg is the one projected point. On anything but
// LegRouted, pts is nil and the caller draws a straight line.
func (r *Router) Leg(a, b geo.Point, ks Kinds) (pts []geo.Point, res LegResult) {
	g := r.g
	radius := Radius(ks)
	if ks == 0 || radius == 0 {
		return nil, LegNoMatch
	}
	srcs := g.nearEdges(a, radius, ks, maxCandidates)
	dsts := g.nearEdges(b, radius, ks, maxCandidates)
	if len(srcs) == 0 || len(dsts) == 0 {
		return nil, LegNoMatch
	}
	srcs, dsts = sameComponent(g, srcs, dsts)
	if len(srcs) == 0 {
		return nil, LegNoPath
	}
	straight := geo.Haversine(a, b)

	// A source and target on the same edge give a candidate without search;
	// it competes with the search results on the same penalised cost.
	best, direct, directLen := directLeg(g, srcs, dsts)

	minSnap := math.Inf(1)
	for _, d := range dsts {
		minSnap = math.Min(minSnap, d.Dist)
	}
	// Admissible: a path from n ends at some target projection Q, |Q b| = d.Dist,
	// and costs at least |n Q| + snapPenalty*d.Dist. By the triangle inequality
	// |n Q| >= |n b| - d.Dist, so the rest costs at least
	// |n b| + (snapPenalty-1)*d.Dist >= |n b| + minSnap (snapPenalty >= 2).
	// Haversine is also consistent (|n b| <= len(n m) + |m b|), so settled
	// nodes are final.
	h := func(n uint32) float32 {
		return float32(geo.Haversine(g.Point(n), b) + minSnap)
	}
	// Penalties add at most snapPenalty*radius per end, so a partial cost f
	// above this cannot become a path of plain length 3*straight + 2*radius.
	bound := 3*straight + 2*radius + 2*snapPenalty*radius

	s := r.pool.Get().(*scratch)
	defer r.pool.Put(s)
	s.reset()

	relax := func(n uint32, cost float32, prev uint32) {
		if s.seen[n] == s.gen && cost >= s.dist[n] {
			return
		}
		s.seen[n], s.dist[n], s.prev[n] = s.gen, cost, prev
		s.push(heapItem{cost + h(n), n})
	}
	var seeds []seed
	for i, c := range srcs {
		l := float64(g.Len[c.E])
		pen := snapPenalty * c.Dist
		if c.Fwd {
			seeds = append(seeds, seed{c.To, i, float32((1-c.T)*l + pen)})
		}
		if c.Bwd {
			seeds = append(seeds, seed{c.From, i, float32(c.T*l + pen)})
		}
	}
	for _, sd := range seeds {
		relax(sd.node, sd.cost, noPrev)
	}

	bestNode, bestDst := uint32(0), -1
	boundHit := false
	var settled int64
	for len(s.heap) > 0 {
		it := s.pop()
		if s.done[it.n] == s.gen {
			continue
		}
		if float64(it.f) > bound {
			boundHit = true
			break
		}
		if it.f >= best {
			break
		}
		n := it.n
		s.done[n] = s.gen
		settled++
		for j, d := range dsts { // finishing here means entering the target edge from this node
			l := float64(g.Len[d.E])
			pen := snapPenalty * d.Dist
			if d.Fwd && d.From == n {
				if c := s.dist[n] + float32(d.T*l+pen); c < best {
					best, bestNode, bestDst = c, n, j
				}
			}
			if d.Bwd && d.To == n {
				if c := s.dist[n] + float32((1-d.T)*l+pen); c < best {
					best, bestNode, bestDst = c, n, j
				}
			}
		}
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks == 0 {
				continue
			}
			if m := g.To[e]; s.done[m] != s.gen {
				relax(m, s.dist[n]+g.Len[e], n)
			}
		}
	}
	r.visited.Add(settled)

	if bestDst < 0 {
		switch {
		case direct != nil && directLen <= 3*straight:
			return direct, LegRouted
		case direct != nil || boundHit:
			return nil, LegTooLong
		}
		return nil, LegNoPath
	}

	// Walk back from the target node to the seed that started the path.
	var nodes []uint32
	for n := bestNode; ; n = s.prev[n] {
		nodes = append(nodes, n)
		if s.prev[n] == noPrev {
			break
		}
	}
	start := nodes[len(nodes)-1]
	src, srcCost := -1, float32(math.Inf(1))
	for _, sd := range seeds {
		if sd.node == start && sd.cost < srcCost {
			src, srcCost = sd.src, sd.cost
		}
	}
	plain := float64(best) - snapPenalty*(srcs[src].Dist+dsts[bestDst].Dist)
	if plain > 3*straight {
		return nil, LegTooLong
	}
	pts = append(pts, srcs[src].Q)
	for i := len(nodes) - 1; i >= 0; i-- {
		pts = append(pts, g.Point(nodes[i]))
	}
	pts = append(pts, dsts[bestDst].Q)
	return dedupePoints(pts), LegRouted
}

// sameComponent drops candidates whose component no candidate on the other
// side shares, so a pair that cannot connect is never searched.
func sameComponent(g *Graph, srcs, dsts []edgeHit) (s, d []edgeHit) {
	has := func(hs []edgeHit, c uint32) bool {
		for _, h := range hs {
			if g.Comp[h.To] == c {
				return true
			}
		}
		return false
	}
	for _, h := range srcs {
		if has(dsts, g.Comp[h.To]) {
			s = append(s, h)
		}
	}
	for _, h := range dsts {
		if has(srcs, g.Comp[h.To]) {
			d = append(d, h)
		}
	}
	return s, d
}

// directLeg handles a source and a target on the same edge, reached in a
// permitted direction without leaving the edge. It returns the cheapest such
// leg by length plus snap penalties (cost +Inf and nil when there is none) and
// its plain length. When both stops project to the same point the leg is the
// single point (never two identical points).
func directLeg(g *Graph, srcs, dsts []edgeHit) (cost float32, pts []geo.Point, length float64) {
	best := math.Inf(1)
	for _, s := range srcs {
		for _, d := range dsts {
			if s.E != d.E {
				continue
			}
			if (s.Fwd && s.T <= d.T) || (s.Bwd && d.T <= s.T) {
				l := math.Abs(d.T-s.T) * float64(g.Len[s.E])
				if c := l + snapPenalty*(s.Dist+d.Dist); c < best {
					best, pts, length = c, []geo.Point{s.Q, d.Q}, l
				}
			}
		}
	}
	if pts != nil {
		pts = dedupePoints(pts)
	}
	return float32(best), pts, length
}

func dedupePoints(pts []geo.Point) []geo.Point {
	out := pts[:1]
	for _, p := range pts[1:] {
		if p != out[len(out)-1] {
			out = append(out, p)
		}
	}
	return out
}
