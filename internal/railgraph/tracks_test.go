package railgraph

import (
	"math"
	"testing"

	"lemanlive/internal/geo"
)

func TestTracksIn(t *testing.T) {
	// a rail line east with a tunnel from 300 to 600 m, and a bus road beside it
	g := line(StructTunnel, KindRail)
	all := g.TracksIn(east(-50, -50)[0], east(-50, -50)[1], east(1050, 50)[0], east(1050, 50)[1], KindsTrack)
	if len(all) != 10 {
		t.Fatalf("%d edges, want 10 (each undirected edge once)", len(all))
	}
	tunnels := 0
	for _, e := range all {
		if e.Kind != KindRail {
			t.Errorf("edge %d-%d kind %b, want rail", e.From, e.To, e.Kind)
		}
		if e.Struct == StructTunnel {
			tunnels++
		}
	}
	if tunnels != 3 {
		t.Errorf("%d tunnel edges, want 3", tunnels)
	}
	if got := g.TracksIn(east(-50, -50)[0], east(-50, -50)[1], east(1050, 50)[0], east(1050, 50)[1], KindBus); len(got) != 0 {
		t.Errorf("%d bus edges on a rail line", len(got))
	}
	// far away: nothing
	if got := g.TracksIn(7, 47, 7.01, 47.01, KindsTrack); len(got) != 0 {
		t.Errorf("%d edges far from the line", len(got))
	}
}

func TestTileLines(t *testing.T) {
	// the line east from (6.5, 46.5): 0-1000 m, nodes every 100 m, a tunnel on 300-600 m
	g := line(StructTunnel, KindRail)
	z := 10
	n := 1 << z
	x := int((6.5 + 180) / 360 * float64(n))
	lat := 46.5 * math.Pi / 180
	y := int((1 - math.Log(math.Tan(lat)+1/math.Cos(lat))/math.Pi) / 2 * float64(n))
	lines := g.TileLines(z, x, y, KindsTrack, 5)
	// the open track, the tunnel, the open track: three lines, straight, so two points each
	if len(lines) != 3 {
		t.Fatalf("%d lines, want 3: %+v", len(lines), lines)
	}
	structs := map[Structure]int{}
	for _, l := range lines {
		structs[l.Struct]++
		if len(l.Pts) != 2 {
			t.Errorf("line of %d points, want 2 (straight, simplified)", len(l.Pts))
		}
	}
	if structs[StructTunnel] != 1 || structs[StructNone] != 2 {
		t.Errorf("structures %v", structs)
	}
	// a tile off the line owns none of it
	if got := g.TileLines(z, x+2, y, KindsTrack, 5); len(got) != 0 {
		t.Errorf("%d lines in a tile off the line", len(got))
	}
}

func TestSimplify(t *testing.T) {
	pts := []geo.Point{east(0, 0), east(50, 0.5), east(100, 0), east(150, 30), east(200, 0)}
	got := simplify(pts, 2)
	if len(got) != 4 || got[1] != pts[2] {
		t.Errorf("simplify kept %v", got)
	}
}

func TestTracksInKeepsOneWayKinds(t *testing.T) {
	g := mkGraph([]geo.Point{east(0, 0), east(100, 0)}, []EdgeIn{{0, 1, KindTram, true, StructNone}})
	got := g.TracksIn(east(-10, -10)[0], east(-10, -10)[1], east(110, 10)[0], east(110, 10)[1], KindsTrack)
	if len(got) != 1 || got[0].Kind != KindTram {
		t.Fatalf("got %+v, want the one tram edge", got)
	}
}
