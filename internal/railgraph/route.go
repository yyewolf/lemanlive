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
	// Searches run on directed edges (see Leg); all but the road fallback stay
	// within the first g.core of them.
	n := r.g.core
	return &scratch{stamp: make([]uint32, n), dist: make([]float32, n), prev: make([]uint32, n)}
}

// maxFreeScratch is how many scratches the router keeps between searches: the
// routing worker cap of the timetable (maxRouteWorkers). Extra ones, from more
// concurrent callers, are dropped on return.
const maxFreeScratch = 2

func (r *Router) putScratch(s *scratch) {
	r.mu.Lock()
	if len(r.free) < maxFreeScratch {
		r.free = append(r.free, s)
	}
	r.mu.Unlock()
}

const noPrev = math.MaxUint32

// maxTurn is the sharpest change of heading, in degrees, a rail search takes
// at a node. Both headings are measured over at least headingSpan metres where
// the track allows, along the graph and not along the search's path: back
// along the incoming edge and its unbranched continuation behind it, forward
// along the outgoing edge and its unbranched continuation. A sub-metre edge
// inside switch geometry, or a curve drawn as many short edges, then gives the
// heading of the track, not of one tiny segment. Because the verdict for
// (incoming edge, outgoing edge) depends on those two edges only, the
// edge-keyed search stays optimal: a state's cost is all that two histories
// reaching it can differ in.
//
// What remains: the walk stops at a branch, so where the incoming or outgoing
// edge is short and its far end is a switch, the heading spans only that edge.
// Inside a switch the alternatives at the branch are then judged on a short,
// possibly noisy direction; at worst this refuses or allows one move at that
// switch, and the next node, whose heading again spans the track, catches a
// real reversal.
const (
	maxTurn     = 120
	headingSpan = 10
)

type heapItem struct {
	f    float32
	n    uint32 // search state
	from uint32 // node before the state's node (edge states only)
}

// scratch holds the per-search state of each directed edge. A state's dist and
// prev are valid once it is reached; it is settled when popped. Searches that
// stay off KindRoad use the arrays, 12 bytes per edge of the graph's core,
// where a state is reached when its stamp is gen and settled when it is gen+1.
// The road fallback ranges over every edge, four times as many, and runs for
// a few legs in a hundred, so it keeps its states in a map instead.
type scratch struct {
	stamp  []uint32
	dist   []float32
	prev   []uint32
	gen    uint32
	sparse map[uint32]cell // the states of a search over KindRoad; nil otherwise
	cells  map[uint32]cell // the map, kept between searches
	heap   []heapItem
}

type cell struct {
	dist    float32
	prev    uint32
	settled bool
}

func (s *scratch) reset(sparse bool) {
	s.heap = s.heap[:0]
	s.sparse = nil
	if sparse {
		if s.cells == nil {
			s.cells = make(map[uint32]cell)
		}
		clear(s.cells)
		s.sparse = s.cells
		return
	}
	s.gen += 2
	if s.gen >= math.MaxUint32-1 { // about to wrap: stamps are ambiguous, clear once
		clear(s.stamp)
		s.gen = 2
	}
}

// reached says whether st has a cost, and that cost and whether it is settled.
func (s *scratch) reached(st uint32) (dist float32, settled, ok bool) {
	if s.sparse != nil {
		c, ok := s.sparse[st]
		return c.dist, c.settled, ok
	}
	switch s.stamp[st] {
	case s.gen:
		return s.dist[st], false, true
	case s.gen + 1:
		return s.dist[st], true, true
	}
	return 0, false, false
}

func (s *scratch) isSettled(st uint32) bool {
	_, settled, _ := s.reached(st)
	return settled
}

func (s *scratch) reach(st uint32, dist float32, prev uint32) {
	if s.sparse != nil {
		s.sparse[st] = cell{dist: dist, prev: prev}
		return
	}
	s.stamp[st], s.dist[st], s.prev[st] = s.gen, dist, prev
}

func (s *scratch) settle(st uint32) {
	if s.sparse != nil {
		c := s.sparse[st]
		c.settled = true
		s.sparse[st] = c
		return
	}
	s.stamp[st] = s.gen + 1
}

func (s *scratch) prevOf(st uint32) uint32 {
	if s.sparse != nil {
		return s.sparse[st].prev
	}
	return s.prev[st]
}

func (s *scratch) distOf(st uint32) float32 {
	if s.sparse != nil {
		return s.sparse[st].dist
	}
	return s.dist[st]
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

// minLeg is the shortest route between two different stops, in metres: a
// shorter one means both snapped onto (nearly) one point, which says nothing
// about the track between them, and the 1e-5 degree path rounding (about 1 m)
// would collapse it anyway.
const minLeg = 1

// seed is a search start: the state reached by leaving a source candidate.
type seed struct {
	state, from uint32
	src         int
	cost        float32 // along-edge length to the state's node plus the source snap penalty
}

// Leg returns the path from a to b over edges whose Kind&ks != 0, starting at
// the projection of a and ending at the projection of b (a and b themselves are
// not included). Among the candidate snaps it picks the route of least length
// plus snapPenalty times both stop-to-edge offsets whose plain length is at most
// 3 x straight. A route over rail kinds (ks without KindBus) never turns by more
// than maxTurn degrees at a node and never turns back: each leg is searched in
// both directions from its source, so a real train never reverses inside one.
// Consecutive points are never equal: a zero-length leg is the one
// projected point. On anything but LegRouted, pts is nil and the caller draws a
// straight line.
//
// A bus leg (ks == KindBus) is first searched over the roads of bus route
// relations only, which keeps it on the streets buses really use. Where that
// fails (a stop no relation passes, or relations that do not join up) it is
// searched again over those and every other road (KindRoad).
func (r *Router) Leg(a, b geo.Point, ks Kinds) (pts []geo.Point, res LegResult) {
	pts, res = r.leg(a, b, ks, nil)
	if res != LegRouted && ks == KindBus {
		if p, rs := r.leg(a, b, KindBus|KindRoad, nil); rs == LegRouted {
			return p, rs
		}
	}
	return pts, res
}

// LegOn is Leg over the edges of only alone (see Graph.EdgesOn): the route a
// line's official trace gives. Nothing else is tried: where the trace has a
// gap or does not pass a stop the leg is not routed and the caller falls back
// to Leg. A bus is given KindBus|KindRoad, as the trace says which roads it
// uses. A nil set restricts nothing.
func (r *Router) LegOn(a, b geo.Point, ks Kinds, only *EdgeSet) (pts []geo.Point, res LegResult) {
	return r.leg(a, b, ks, only)
}

// EdgesOn is Graph.EdgesOn on the router's graph.
func (r *Router) EdgesOn(lines [][]geo.Point, ks Kinds, tol float64) *EdgeSet {
	return r.g.EdgesOn(lines, ks, tol)
}

func (r *Router) leg(a, b geo.Point, ks Kinds, only *EdgeSet) (pts []geo.Point, res LegResult) {
	g := r.g
	radius := Radius(ks)
	if ks == 0 || radius == 0 {
		return nil, LegNoMatch
	}
	srcs := g.nearEdges(a, radius, ks, only, maxCandidates)
	dsts := g.nearEdges(b, radius, ks, only, maxCandidates)
	if len(srcs) == 0 || len(dsts) == 0 {
		return nil, LegNoMatch
	}
	srcs, dsts = sameComponent(g, srcs, dsts)
	if len(srcs) == 0 {
		return nil, LegNoPath
	}
	straight := geo.Haversine(a, b)
	maxLen := 3 * straight
	tooLong := false

	// A source and target on the same edge (or at the same node) give a
	// candidate without search; it competes on the same penalised cost.
	best := float32(math.Inf(1))
	direct, directCost, directLen := directLeg(g, srcs, dsts, a != b)
	if direct != nil {
		if directLen <= maxLen {
			best = directCost
		} else {
			tooLong = true
		}
	}

	minSnap := math.Inf(1)
	for _, d := range dsts {
		minSnap = math.Min(minSnap, d.Dist)
	}
	// Admissible: a path from n ends at some target projection Q, |Q b| = d.Dist,
	// and costs at least |n Q| + snapPenalty*d.Dist. By the triangle inequality
	// |n Q| >= |n b| - d.Dist, so the rest costs at least
	// |n b| + (snapPenalty-1)*d.Dist >= |n b| + minSnap (snapPenalty >= 2).
	// Haversine is also consistent (|n b| <= len(n m) + |m b|), so settled
	// states are final.
	h := func(n uint32) float32 {
		return float32(geo.Haversine(g.Point(n), b) + minSnap)
	}
	// Penalties add at most snapPenalty*radius per end, so a partial cost f
	// above this cannot become a path of plain length 3*straight + 2*radius.
	bound := maxLen + 2*radius + 2*snapPenalty*radius

	// States are directed edges: state e = standing on To[e] having come along
	// e, so the move at each node is known.
	rail := ks&KindBus == 0

	s := r.getScratch()
	defer r.putScratch(s)
	s.reset(ks&KindRoad != 0)

	relax := func(st uint32, cost float32, prev, from uint32) {
		if d, settled, ok := s.reached(st); ok && (settled || cost >= d) {
			return
		}
		s.reach(st, cost, prev)
		s.push(heapItem{cost + h(g.To[st]), st, from})
	}
	var seeds []seed
	for i, c := range srcs {
		pen := snapPenalty * c.Dist
		if c.AtNode { // standing at the node: leave by any permitted edge, any heading
			for e := g.Off[c.N]; e < g.Off[c.N+1]; e++ {
				if g.Kind[e]&ks != 0 && only.has(e) {
					seeds = append(seeds, seed{e, c.N, i, float32(float64(g.Len[e]) + pen)})
				}
			}
			continue
		}
		l := float64(g.Len[c.E])
		if c.Fwd {
			seeds = append(seeds, seed{c.E, c.From, i, float32((1-c.T)*l + pen)})
		}
		if c.Bwd {
			rev, _ := g.edgeBetween(c.To, c.From) // exists: Bwd was read from it
			seeds = append(seeds, seed{rev, c.To, i, float32(c.T*l + pen)})
		}
	}
	for _, sd := range seeds {
		relax(sd.state, sd.cost, noPrev, sd.from)
	}
	// srcOf walks back from a settled state to the seed that started its path.
	srcOf := func(st uint32) (states []uint32, src int) {
		for ; ; st = s.prevOf(st) {
			states = append(states, st)
			if s.prevOf(st) == noPrev {
				break
			}
		}
		start, srcCost := states[len(states)-1], float32(math.Inf(1))
		for _, sd := range seeds {
			if sd.state == start && sd.cost < srcCost {
				src, srcCost = sd.src, sd.cost
			}
		}
		return states, src
	}
	// moveOK says whether the path ending in state st (arrived at n from p) may
	// continue to q over an edge of length l.
	moveOK := func(st, p, n, q uint32, l float32) bool {
		if q == p {
			return !rail // a bus may turn back anywhere
		}
		if !rail {
			return true
		}
		return turnDeg(g.Point(g.ahead(n, p, g.Len[st], ks)), g.Point(n), g.Point(g.ahead(n, q, l, ks))) <= maxTurn
	}

	bestState, bestDst := uint32(0), -1
	boundHit := false
	var settled int64
	for len(s.heap) > 0 {
		it := s.pop()
		if s.isSettled(it.n) {
			continue
		}
		if float64(it.f) > bound {
			boundHit = true
			break
		}
		if it.f >= best {
			break
		}
		st, n := it.n, g.To[it.n]
		s.settle(st)
		settled++
		for j, d := range dsts {
			var along float64
			switch {
			case d.AtNode && d.N == n: // arriving at the node by any edge
			case !d.AtNode && d.Fwd && d.From == n && moveOK(st, it.from, n, d.To, g.Len[d.E]):
				along = d.T * float64(g.Len[d.E])
			case !d.AtNode && d.Bwd && d.To == n && moveOK(st, it.from, n, d.From, g.Len[d.E]):
				along = (1 - d.T) * float64(g.Len[d.E])
			default:
				continue
			}
			c := s.distOf(st) + float32(along+snapPenalty*d.Dist)
			if c >= best {
				continue
			}
			_, src := srcOf(st)
			plain := float64(c) - snapPenalty*(srcs[src].Dist+d.Dist)
			if plain > maxLen {
				// The cut-off is on plain length: keep looking for a shorter one.
				// Limitation: states are kept by penalised cost, so the same state
				// reached at a higher penalised cost but a shorter plain length
				// (from a farther source snap) was dropped; if the kept one fails
				// here, that one is never tried.
				tooLong = true
				continue
			}
			if plain < minLeg && a != b {
				continue // two different stops on one point: not a route
			}
			best, bestState, bestDst = c, st, j
		}
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if g.Kind[e]&ks == 0 || !only.has(e) {
				continue
			}
			if !s.isSettled(e) && moveOK(st, it.from, n, g.To[e], g.Len[e]) {
				relax(e, s.distOf(st)+g.Len[e], st, n)
			}
		}
	}
	r.visited.Add(settled)

	if bestDst < 0 {
		switch {
		case direct != nil && directLen <= maxLen:
			return direct, LegRouted
		case tooLong || boundHit:
			return nil, LegTooLong
		}
		return nil, LegNoPath
	}

	states, src := srcOf(bestState)
	pts = append(pts, srcs[src].Q)
	for i := len(states) - 1; i >= 0; i-- {
		pts = append(pts, g.Point(g.To[states[i]]))
	}
	pts = append(pts, dsts[bestDst].Q)
	return dedupePoints(pts), LegRouted
}

// ahead returns a node at least headingSpan metres on from n along the edge
// n -> q (of length l) and its continuation while that does not branch, or the
// farthest one reached in 16 edges or before a branch or a dead end.
func (g *Graph) ahead(n, q uint32, l float32, ks Kinds) uint32 {
	prev, cur := n, q
	for k := 0; l < headingSpan && k < 16; k++ {
		next, count := uint32(0), 0
		var nl float32
		for e := g.Off[cur]; e < g.Off[cur+1]; e++ {
			if g.Kind[e]&ks != 0 && g.To[e] != prev {
				next, nl = g.To[e], g.Len[e]
				count++
			}
		}
		if count != 1 {
			break
		}
		prev, cur, l = cur, next, l+nl
	}
	return cur
}

// turnDeg is the change of heading at b in degrees (0 straight on, 180 back).
func turnDeg(a, b, c geo.Point) float64 {
	cos := math.Cos(b[1] * math.Pi / 180)
	x1, y1 := (b[0]-a[0])*cos, b[1]-a[1]
	x2, y2 := (c[0]-b[0])*cos, c[1]-b[1]
	return math.Abs(math.Atan2(x1*y2-y1*x2, x1*x2+y1*y2)) * 180 / math.Pi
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
// permitted direction without leaving the edge, at the same node, or one at a
// node and the other on an edge leaving (or reaching) that node. It returns
// the cheapest such leg by length plus snap penalties (nil when there is none)
// with its cost and plain length. With distinct set (two different stops) a
// leg under minLeg is no leg: the search and the straight fallback take over.
// Otherwise a zero-length leg is the single point.
func directLeg(g *Graph, srcs, dsts []edgeHit, distinct bool) (pts []geo.Point, cost float32, length float64) {
	best := math.Inf(1)
	for _, s := range srcs {
		for _, d := range dsts {
			l := math.Inf(1)
			switch {
			case s.AtNode && d.AtNode:
				if s.N == d.N {
					l = 0
				}
			case s.AtNode: // leave the node along the target's edge
				if d.Fwd && d.From == s.N {
					l = d.T * float64(g.Len[d.E])
				} else if d.Bwd && d.To == s.N {
					l = (1 - d.T) * float64(g.Len[d.E])
				}
			case d.AtNode: // run along the source's edge to the node
				if s.Fwd && s.To == d.N {
					l = (1 - s.T) * float64(g.Len[s.E])
				} else if s.Bwd && s.From == d.N {
					l = s.T * float64(g.Len[s.E])
				}
			case s.E == d.E && ((s.Fwd && s.T <= d.T) || (s.Bwd && d.T <= s.T)):
				l = math.Abs(d.T-s.T) * float64(g.Len[s.E])
			}
			if math.IsInf(l, 1) || l < minLeg && distinct {
				continue
			}
			if c := l + snapPenalty*(s.Dist+d.Dist); c < best {
				best, pts, length = c, []geo.Point{s.Q, d.Q}, l
			}
		}
	}
	if pts != nil {
		pts = dedupePoints(pts)
	}
	return pts, float32(best), length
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
