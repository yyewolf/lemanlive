package railgraph

import (
	"testing"

	"lemanlive/internal/geo"
)

// diamond: two ways from node 0 to node 3. North (via 1) are roads of a bus
// relation, south (via 2) ordinary roads, the same length.
func diamond() *Graph {
	return mkGraph([]geo.Point{m(0, 0), m(500, 300), m(500, -300), m(1000, 0)}, []EdgeIn{
		{0, 1, KindBus, false, StructNone}, {1, 3, KindBus, false, StructNone},
		{0, 2, KindRoad, false, StructNone}, {2, 3, KindRoad, false, StructNone},
	})
}

func TestEdgesOn(t *testing.T) {
	g := diamond()
	// the trace is drawn a metre beside the southern roads, in two pieces, one of them backwards
	trace := [][]geo.Point{{m(0, -1), m(250, -151), m(500, -301)}, {m(1000, -1), m(500, -301)}}
	set := g.EdgesOn(trace, KindBus|KindRoad, 5)
	for _, c := range []struct {
		from, to uint32
		want     bool
	}{{0, 2, true}, {2, 0, true}, {2, 3, true}, {3, 2, true}, {0, 1, false}, {1, 3, false}} {
		e, ok := g.edgeBetween(c.from, c.to)
		if !ok {
			t.Fatalf("no edge %d-%d", c.from, c.to)
		}
		if set.has(e) != c.want {
			t.Errorf("edge %d-%d in set = %v, want %v", c.from, c.to, set.has(e), c.want)
		}
	}
	if set.Len() != 4 {
		t.Errorf("Len = %d, want 4", set.Len())
	}
	// an edge that only crosses the trace, or only starts on it, is not on it
	if n := g.EdgesOn([][]geo.Point{{m(250, -400), m(250, 400)}}, KindBus|KindRoad, 5).Len(); n != 0 {
		t.Errorf("crossing trace took %d edges", n)
	}
	// kinds outside ks are left out
	if n := g.EdgesOn(trace, KindBus, 5).Len(); n != 0 {
		t.Errorf("KindBus only took %d edges", n)
	}
	if n := g.EdgesOn(nil, KindBus|KindRoad, 5).Len(); n != 0 {
		t.Errorf("no trace took %d edges", n)
	}
}

func TestLegOn_FollowsTheTrace(t *testing.T) {
	g := diamond()
	r := NewRouter(g)
	a, b := m(0, 0), m(1000, 0)
	// without a trace a bus keeps to the roads of bus relations: north
	pts, res := r.Leg(a, b, KindBus)
	if res != LegRouted || minDist(pts, g.Point(1)) > 1 {
		t.Fatalf("plain leg: %v %v", res, pts)
	}
	south := g.EdgesOn([][]geo.Point{{m(0, 0), m(500, -300), m(1000, 0)}}, KindBus|KindRoad, 5)
	pts, res = r.LegOn(a, b, KindBus|KindRoad, south)
	if res != LegRouted || minDist(pts, g.Point(2)) > 1 || minDist(pts, g.Point(1)) < 100 {
		t.Fatalf("traced leg: %v %v", res, pts)
	}
	// a nil set restricts nothing
	if _, res := r.LegOn(a, b, KindBus|KindRoad, nil); res != LegRouted {
		t.Fatalf("nil set: %v", res)
	}
}

func TestLegOn_TraceWithAGapIsNotRouted(t *testing.T) {
	g := diamond()
	r := NewRouter(g)
	// the trace stops half way: only the first southern road is on it
	half := g.EdgesOn([][]geo.Point{{m(0, 0), m(500, -300)}}, KindBus|KindRoad, 5)
	if half.Len() != 2 {
		t.Fatalf("Len = %d", half.Len())
	}
	if pts, res := r.LegOn(m(0, 0), m(1000, 0), KindBus|KindRoad, half); res == LegRouted {
		t.Fatalf("routed over a gap: %v", pts)
	}
	// a stop the trace does not pass matches nothing
	if _, res := r.LegOn(m(500, 300), m(1000, 0), KindBus|KindRoad, half); res != LegNoMatch {
		t.Fatalf("far stop: %v", res)
	}
}
