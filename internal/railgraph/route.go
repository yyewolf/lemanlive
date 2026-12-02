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
// It keeps one scratch per concurrent caller it has seen, for its lifetime: a
// sync.Pool would drop them at each GC and reallocate tens of MB per search
// burst, which showed as hundreds of MB of extra peak heap during a rebuild.
type Router struct {
	g       *Graph
	mu      sync.Mutex
	free    []*scratch
	visited atomic.Int64 // states settled by all searches so far
}

// NewRouter returns a Router over g.
func NewRouter(g *Graph) *Router {
	return &Router{g: g}
}

func (r *Router) getScratch() *scratch {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n := len(r.free); n > 0 {
		s := r.free[n-1]
		r.free = r.free[:n-1]
		return s
	}
	// Bus searches run on nodes, rail searches on directed edges (see Leg).
	n := max(len(r.g.Lat), len(r.g.To))
	return &scratch{stamp: make([]uint32, n), dist: make([]float32, n), prev: make([]uint32, n)}
}

func (r *Router) putScratch(s *scratch) {
	r.mu.Lock()
	r.free = append(r.free, s)
	r.mu.Unlock()
}

const noPrev = math.MaxUint32

// maxTurn is the sharpest change of heading, in degrees, a rail search takes
// at a node; turning back is only allowed at a dead end.
const maxTurn = 120

type heapItem struct {
	f    float32
	n    uint32 // search state
	from uint32 // node before the state's node (edge states only)
}

// scratch holds per-search arrays of 12 bytes per state. A state's dist and
// prev are valid when its stamp is gen (reached) or gen+1 (settled).
type scratch struct {
	stamp []uint32
	dist  []float32
	prev  []uint32
	gen   uint32
	heap  []heapItem
}

func (s *scratch) reset() {
	s.gen += 2
	if s.gen >= math.MaxUint32-1 { // about to wrap: stamps are ambiguous, clear once
		clear(s.stamp)
		s.gen = 2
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

// seed is a search start: the state reached by leaving a source candidate.
type seed struct {
	state, from uint32
	src         int
	cost        float32 // along-edge length to the state's node plus the source snap penalty
}

// Leg returns the path from a to b over edges whose Kind&ks != 0, starting at
// the projection of a and ending at the projection of b (a and b themselves are
// not included). Among the candidate snaps it picks the route of least length
// plus snapPenalty times both stop-to-edge offsets. A route over rail kinds
// (ks without KindBus) never turns by more than maxTurn degrees at a node and
// turns back only at a dead end. Consecutive points are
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

	// Rail searches run on directed edges (state e = standing on To[e] having
	// come along e) so the turn at each node is known; bus searches run on
	// nodes. Both index the same scratch arrays.
	turns := ks&KindBus == 0
	node := func(st uint32) uint32 {
		if turns {
			return g.To[st]
		}
		return st
	}

	s := r.getScratch()
	defer r.putScratch(s)
	s.reset()

	relax := func(st uint32, cost float32, prev, from uint32) {
		if s.stamp[st] == s.gen && cost >= s.dist[st] {
			return
		}
		s.stamp[st], s.dist[st], s.prev[st] = s.gen, cost, prev
		s.push(heapItem{cost + h(node(st)), st, from})
	}
	var seeds []seed
	for i, c := range srcs {
		l := float64(g.Len[c.E])
		pen := snapPenalty * c.Dist
		if c.Fwd {
			st := c.To
			if turns {
				st = c.E
			}
			seeds = append(seeds, seed{st, c.From, i, float32((1-c.T)*l + pen)})
		}
		if c.Bwd {
			st := c.From
			if turns {
				st, _ = g.edgeBetween(c.To, c.From) // exists: Bwd was read from it
			}
			seeds = append(seeds, seed{st, c.To, i, float32(c.T*l + pen)})
		}
	}
	for _, sd := range seeds {
		relax(sd.state, sd.cost, noPrev, sd.from)
	}
	turnOK := func(p, n, q uint32) bool {
		return !turns || g.turnOK(p, n, q, ks)
	}

	bestState, bestDst := uint32(0), -1
	boundHit := false
	var settled int64
	for len(s.heap) > 0 {
		it := s.pop()
		if s.stamp[it.n] == s.gen+1 {
			continue
		}
		if float64(it.f) > bound {
			boundHit = true
			break
		}
		if it.f >= best {
			break
		}
		st, n := it.n, node(it.n)
		s.stamp[st] = s.gen + 1
		settled++
		for j, d := range dsts { // finishing here means entering the target edge from this node
			l := float64(g.Len[d.E])
			pen := snapPenalty * d.Dist
			if d.Fwd && d.From == n && turnOK(it.from, n, d.To) {
				if c := s.dist[st] + float32(d.T*l+pen); c < best {
					best, bestState, bestDst = c, st, j
				}
			}
			if d.Bwd && d.To == n && turnOK(it.from, n, d.From) {
				if c := s.dist[st] + float32((1-d.T)*l+pen); c < best {
					best, bestState, bestDst = c, st, j
				}
			}
		}
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks == 0 {
				continue
			}
			m := g.To[e]
			next := m
			if turns {
				next = e
			}
			if s.stamp[next] != s.gen+1 && turnOK(it.from, n, m) {
				relax(next, s.dist[st]+g.Len[e], st, n)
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

	// Walk back from the target state to the seed that started the path.
	var states []uint32
	for st := bestState; ; st = s.prev[st] {
		states = append(states, st)
		if s.prev[st] == noPrev {
			break
		}
	}
	start := states[len(states)-1]
	src, srcCost := -1, float32(math.Inf(1))
	for _, sd := range seeds {
		if sd.state == start && sd.cost < srcCost {
			src, srcCost = sd.src, sd.cost
		}
	}
	plain := float64(best) - snapPenalty*(srcs[src].Dist+dsts[bestDst].Dist)
	if plain > 3*straight {
		return nil, LegTooLong
	}
	pts = append(pts, srcs[src].Q)
	for i := len(states) - 1; i >= 0; i-- {
		pts = append(pts, g.Point(node(states[i])))
	}
	pts = append(pts, dsts[bestDst].Q)
	return dedupePoints(pts), LegRouted
}

// turnOK reports whether a rail route may go p -> n -> q: a change of heading
// of at most maxTurn degrees, or straight back (q == p) when n has no other
// edge of kinds ks (a dead end).
func (g *Graph) turnOK(p, n, q uint32, ks Kinds) bool {
	if q == p {
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks != 0 && g.To[e] != p {
				return false
			}
		}
		return true
	}
	a, b, c := g.Point(p), g.Point(n), g.Point(q)
	cos := math.Cos(b[1] * math.Pi / 180)
	x1, y1 := (b[0]-a[0])*cos, b[1]-a[1]
	x2, y2 := (c[0]-b[0])*cos, c[1]-b[1]
	turn := math.Abs(math.Atan2(x1*y2-y1*x2, x1*x2+y1*y2)) * 180 / math.Pi
	return turn <= maxTurn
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
