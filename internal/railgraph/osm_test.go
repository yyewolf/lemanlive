package railgraph

import (
	"context"
	"math"
	"os"
	"testing"
)

const miniPath = "../../testdata/railgraph/mini.osm"

func mini() []Source { return []Source{XMLSource(miniPath)} }

// nodeAt finds the node at a fixture coordinate.
func nodeAt(t *testing.T, g *Graph, lat, lon float64) uint32 {
	t.Helper()
	la, lo := int32(math.Round(lat*1e7)), int32(math.Round(lon*1e7))
	for n := range g.Lat {
		if g.Lat[n] == la && g.Lon[n] == lo {
			return uint32(n)
		}
	}
	t.Fatalf("no node at %v,%v", lat, lon)
	return 0
}

func edgeExists(g *Graph, from, to uint32) bool {
	for e := g.Off[from]; e < g.Off[from+1]; e++ {
		if g.To[e] == to {
			return true
		}
	}
	return false
}

func build(t *testing.T, srcs []Source) (*Graph, Stats) {
	t.Helper()
	g, st, err := FromOSM(context.Background(), srcs)
	if err != nil {
		t.Fatal(err)
	}
	return g, st
}

func TestFromOSM_KeepsOnlyWantedWays(t *testing.T) {
	g, st := build(t, mini())
	if st.RailWays != 5 || st.BusWays != 11 || st.RoadWays != 1 || st.Nodes != 35 || st.MissingNodes != 0 {
		t.Fatalf("stats %+v", st)
	}
	if st.Nodes != len(g.Lat) || st.Edges != len(g.To) {
		t.Fatalf("stats %+v disagree with graph", st)
	}
	// abandoned rail and a service road no route runs on leave no nodes
	for _, c := range [][2]float64{{46.46, 6.6}, {46.37, 6.6}} {
		if hasNodeAt(g, c[0], c[1]) {
			t.Fatalf("unwanted way node %v kept", c)
		}
	}
}

func TestFromOSM_RoadOutsideRelationsIsRoadNotBus(t *testing.T) {
	g, _ := build(t, mini())
	a, b := nodeAt(t, g, 46.47, 6.6), nodeAt(t, g, 46.47, 6.601) // residential, in no relation
	if kindOf(g, a, b) != KindRoad || kindOf(g, b, a) != KindRoad {
		t.Fatalf("kinds %v %v", kindOf(g, a, b), kindOf(g, b, a))
	}
	a, b = nodeAt(t, g, 46.49, 6.6), nodeAt(t, g, 46.49, 6.601) // primary in a bus relation
	if kindOf(g, a, b) != KindBus {
		t.Fatalf("kind %v", kindOf(g, a, b))
	}
}

func TestFromOSM_BridgeNoJunction(t *testing.T) {
	g, _ := build(t, mini())
	bc := []uint32{nodeAt(t, g, 46.5, 6.601), nodeAt(t, g, 46.5, 6.602)}
	df := []uint32{nodeAt(t, g, 46.4995, 6.6015), nodeAt(t, g, 46.5005, 6.6015), nodeAt(t, g, 46.501, 6.6015)}
	touches := func(n uint32, set []uint32) bool {
		for _, s := range set {
			if n == s || edgeExists(g, n, s) {
				return true
			}
		}
		return false
	}
	for n := range g.Lat {
		if touches(uint32(n), bc) && touches(uint32(n), df) {
			t.Fatalf("bridge became a junction at node %d", n)
		}
	}
	if g.Comp[bc[0]] == g.Comp[df[0]] {
		t.Fatal("bridged ways share a component")
	}
}

func TestFromOSM_OneWayBusOnly(t *testing.T) {
	g, _ := build(t, mini())
	p, q := nodeAt(t, g, 46.48, 6.6), nodeAt(t, g, 46.48, 6.601)
	if !edgeExists(g, p, q) || edgeExists(g, q, p) {
		t.Fatal("one-way bus edge must go P to Q only")
	}
	r, s := nodeAt(t, g, 46.48018, 6.601), nodeAt(t, g, 46.48018, 6.6)
	if !edgeExists(g, r, s) || edgeExists(g, s, r) {
		t.Fatal("one-way bus edge must go R to S only")
	}
	a, b := nodeAt(t, g, 46.5, 6.6), nodeAt(t, g, 46.5, 6.601)
	if !edgeExists(g, b, a) || !edgeExists(g, a, b) {
		t.Fatal("rail must be two-way")
	}
	x, y := nodeAt(t, g, 46.49, 6.6), nodeAt(t, g, 46.49, 6.601)
	if !edgeExists(g, y, x) {
		t.Fatal("bus way without oneway must be two-way")
	}
}

func TestFromOSM_MissingNodeSplitsWay(t *testing.T) {
	const doc = `<osm version="0.6">
<node id="1" lat="46.5" lon="6.60"/><node id="2" lat="46.5" lon="6.61"/>
<node id="4" lat="46.5" lon="6.63"/><node id="5" lat="46.5" lon="6.64"/>
<way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="5"/><tag k="railway" v="rail"/></way>
</osm>`
	path := t.TempDir() + "/gap.osm"
	if err := os.WriteFile(path, []byte(doc), 0o644); err != nil {
		t.Fatal(err)
	}
	g, st := build(t, []Source{XMLSource(path)})
	if st.MissingNodes != 1 || st.Nodes != 4 || st.Edges != 4 {
		t.Fatalf("stats %+v", st)
	}
	if g.Comp[0] == g.Comp[3] {
		t.Fatal("way not split at the missing node")
	}
}

func kindOf(g *Graph, from, to uint32) Kinds {
	for e := g.Off[from]; e < g.Off[from+1]; e++ {
		if g.To[e] == to {
			return g.Kind[e]
		}
	}
	return 0
}

func hasNodeAt(g *Graph, lat, lon float64) bool {
	la, lo := int32(math.Round(lat*1e7)), int32(math.Round(lon*1e7))
	for n := range g.Lat {
		if g.Lat[n] == la && g.Lon[n] == lo {
			return true
		}
	}
	return false
}

func TestFromOSM_BusDirections(t *testing.T) {
	g, _ := build(t, mini())
	pair := func(lat float64) (uint32, uint32) {
		return nodeAt(t, g, lat, 6.600), nodeAt(t, g, lat, 6.601)
	}
	a, b := pair(46.44) // oneway=-1: reversed
	if edgeExists(g, a, b) || !edgeExists(g, b, a) {
		t.Fatal("oneway=-1 must run second node to first only")
	}
	a, b = pair(46.43) // roundabout
	if !edgeExists(g, a, b) || edgeExists(g, b, a) {
		t.Fatal("roundabout must be one-way forward")
	}
	for name, lat := range map[string]float64{
		"oneway:bus=no": 46.42, "oneway=yes + oneway:bus=no": 46.35, "oneway:psv=no": 46.41, "oneway=no roundabout": 46.40, "trolleybus": 46.39,
	} {
		a, b = pair(lat)
		if !edgeExists(g, a, b) || !edgeExists(g, b, a) {
			t.Fatalf("%s must be two-way", name)
		}
		if kindOf(g, a, b) != KindBus {
			t.Fatalf("%s kind %v", name, kindOf(g, a, b))
		}
	}
}

func TestFromOSM_ExcludesPlatformsAndStopRoles(t *testing.T) {
	g, _ := build(t, mini())
	if hasNodeAt(g, 46.38, 6.6) || hasNodeAt(g, 46.37, 6.6) {
		t.Fatal("platform way or platform-role member became part of the graph")
	}
}

func TestFromOSM_Kinds(t *testing.T) {
	g, _ := build(t, mini())
	t1, t2 := nodeAt(t, g, 46.52, 6.6), nodeAt(t, g, 46.52, 6.601)
	if kindOf(g, t1, t2) != KindTram || kindOf(g, t2, t1) != KindTram {
		t.Fatal("tram way must carry the tram kind both ways")
	}
	a, b := nodeAt(t, g, 46.36, 6.6), nodeAt(t, g, 46.36, 6.601)
	if kindOf(g, a, b) != KindRail|KindBus || kindOf(g, b, a) != KindRail|KindBus {
		t.Fatalf("rail+bus way kinds %v %v", kindOf(g, a, b), kindOf(g, b, a))
	}
}

func TestFromOSM_TwoSourcesMerge(t *testing.T) {
	g1, _ := build(t, mini())
	g2, _ := build(t, append(mini(), mini()...))
	if len(g2.Lat) != len(g1.Lat) || len(g2.To) != len(g1.To) {
		t.Fatalf("nodes %d/%d edges %d/%d", len(g2.Lat), len(g1.Lat), len(g2.To), len(g1.To))
	}
}

// Rail kinds are always built two-way (osm.go adds rail edges with OneWay
// false whatever the oneway tag), so the router's back-heading walk always
// finds a predecessor on rail. This holds the invariant over the fixture and
// a tram way tagged oneway=yes.
func TestFromOSM_RailKindsAlwaysTwoWay(t *testing.T) {
	p := t.TempDir() + "/oneway-tram.osm"
	xml := `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
 <node id="1" lat="46.5" lon="6.6" version="1"/>
 <node id="2" lat="46.5" lon="6.601" version="1"/>
 <node id="3" lat="46.501" lon="6.602" version="1"/>
 <way id="1" version="1"><nd ref="1"/><nd ref="2"/><nd ref="3"/><tag k="railway" v="tram"/><tag k="oneway" v="yes"/></way>
</osm>`
	if err := os.WriteFile(p, []byte(xml), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, srcs := range [][]Source{mini(), {XMLSource(p)}} {
		g, _ := build(t, srcs)
		rail := KindRail | KindNarrowGauge | KindLightRail | KindTram | KindSubway | KindFunicular
		for n := range g.Lat {
			for e := g.Off[n]; e < g.Off[n+1]; e++ {
				if k := g.Kind[e] & rail; k != 0 {
					r, ok := g.edgeBetween(g.To[e], uint32(n))
					if !ok || g.Kind[r]&rail != k {
						t.Fatalf("rail edge %d -> %d has no reverse with kinds %b", n, g.To[e], k)
					}
				}
			}
		}
	}
}

func TestFromOSM_RoadOnlyNodesComeLast(t *testing.T) {
	// The router's arrays cover the edges up to the last one that is not a
	// plain road: the nodes only plain roads use must not sit among the others.
	g, _ := build(t, mini())
	a, b := nodeAt(t, g, 46.47, 6.6), nodeAt(t, g, 46.47, 6.601) // residential, in no relation
	if n := uint32(len(g.Lat)); a < n-2 || b < n-2 {
		t.Fatalf("road-only nodes at %d and %d of %d", a, b, n)
	}
	if want := int(g.Off[len(g.Lat)-2]); g.core != want {
		t.Fatalf("core %d, want %d of %d edges", g.core, want, len(g.To))
	}
}
