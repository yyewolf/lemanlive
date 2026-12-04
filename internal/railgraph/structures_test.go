package railgraph

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/paulmach/osm"

	"lemanlive/internal/geo"
)

const mPerDegLat = 111195.0802

// east returns the point x metres east and y metres north of (6.5, 46.5).
func east(x, y float64) geo.Point {
	return geo.Point{6.5 + x/(mPerDegLat*math.Cos(46.5*math.Pi/180)), 46.5 + y/mPerDegLat}
}

// line is a straight track east, nodes every 100 m from 0 to 1000 m, with the
// edges from 300 to 600 m carried by st.
func line(st Structure, ks Kinds) *Graph {
	var pts []geo.Point
	var edges []EdgeIn
	for i := 0; i <= 10; i++ {
		pts = append(pts, east(float64(i)*100, 0))
		if i > 0 {
			s := StructNone
			if i > 3 && i <= 6 {
				s = st
			}
			edges = append(edges, EdgeIn{uint32(i - 1), uint32(i), ks, false, s})
		}
	}
	return mkGraph(pts, edges)
}

func TestStructureOf(t *testing.T) {
	for _, c := range []struct {
		tags osm.Tags
		want Structure
	}{
		{osm.Tags{{Key: "railway", Value: "rail"}}, StructNone},
		{osm.Tags{{Key: "tunnel", Value: "yes"}}, StructTunnel},
		{osm.Tags{{Key: "tunnel", Value: "building_passage"}}, StructTunnel},
		{osm.Tags{{Key: "tunnel", Value: "avalanche_protector"}}, StructNone},
		{osm.Tags{{Key: "tunnel", Value: "no"}, {Key: "bridge", Value: "viaduct"}}, StructBridge},
		{osm.Tags{{Key: "bridge", Value: "yes"}}, StructBridge},
		{osm.Tags{{Key: "bridge", Value: "no"}}, StructNone},
	} {
		if got := structureOf(c.tags); got != c.want {
			t.Errorf("%v: %d, want %d", c.tags, got, c.want)
		}
	}
}

func TestNewGraph_StructBothWays(t *testing.T) {
	g := line(StructTunnel, KindRail)
	// the edges 4->5 and 5->4 are in the tunnel; 0->1 is not
	for _, pair := range [][2]uint32{{4, 5}, {5, 4}} {
		e, ok := g.edgeBetween(pair[0], pair[1])
		if !ok || g.StructOf(e) != StructTunnel {
			t.Fatalf("%v: %v", pair, g.StructOf(e))
		}
	}
	if e, _ := g.edgeBetween(0, 1); g.StructOf(e) != StructNone {
		t.Fatal("0-1 is not in the tunnel")
	}
}

func TestWriteLoad_KeepsStructAndReadsVersion1(t *testing.T) {
	g := line(StructBridge, KindRail)
	p := filepath.Join(t.TempDir(), "g.bin")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := g.Write(f); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	back, err := Load(p)
	if err != nil || !reflect.DeepEqual(back.Struct, g.Struct) {
		t.Fatalf("%v %v", err, back.Struct)
	}

	// the same graph in the version 1 layout: no Struct array
	var raw bytes.Buffer
	zw := gzip.NewWriter(&raw)
	if _, err := zw.Write([]byte(magic)); err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{uint32(1), uint32(len(g.Lat)), uint32(len(g.To)), g.Lat, g.Lon, g.Off, g.To, g.Kind} {
		if err := binary.Write(zw, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	p1 := filepath.Join(t.TempDir(), "v1.bin")
	if err := os.WriteFile(p1, raw.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	old, err := Load(p1)
	if err != nil || !reflect.DeepEqual(old.To, g.To) {
		t.Fatal(err)
	}
	if old.Structures([]geo.Point{east(0, 0), east(1000, 0)}, KindRail) != nil {
		t.Fatal("a version 1 graph has no structures")
	}
}

func TestStructures_FindsTheTunnelAlongThePath(t *testing.T) {
	g := line(StructTunnel, KindRail)
	// the path runs 2 m beside the track (rounding, simplification) and stops short of its ends
	got := g.Structures([]geo.Point{east(50, 2), east(950, 2)}, KindRail)
	if len(got) != 1 || got[0].Kind != StructTunnel {
		t.Fatalf("%+v", got)
	}
	// the tunnel is 300 to 600 m along the track: 250 to 550 m along the path, to a sample (10 m)
	if math.Abs(float64(got[0].From)-250) > 10 || math.Abs(float64(got[0].To)-550) > 10 {
		t.Fatalf("%+v", got)
	}
}

func TestStructures_IgnoresWhatTheVehicleDoesNotUse(t *testing.T) {
	g := line(StructTunnel, KindRail)
	if s := g.Structures([]geo.Point{east(0, 0), east(1000, 0)}, KindBus); s != nil {
		t.Fatalf("a bus does not drive in a rail tunnel: %+v", s)
	}
	if s := g.Structures([]geo.Point{east(0, 0), east(1000, 0)}, 0); s != nil {
		t.Fatalf("a straight mode has no graph: %+v", s)
	}
	// a path crossing the tunnel at right angles (a road over it) is not in it
	if s := g.Structures([]geo.Point{east(450, -300), east(450, 300)}, KindRail); s != nil {
		t.Fatalf("crossing: %+v", s)
	}
	// a path 20 m away is on no track
	if s := g.Structures([]geo.Point{east(0, 20), east(1000, 20)}, KindRail); s != nil {
		t.Fatalf("away: %+v", s)
	}
}

func TestStructures_BridgesAShortGapAndDropsTinySpans(t *testing.T) {
	// tunnel 300-600 m, but 440-460 m of it is not tagged (two ways, one untagged node pair)
	var pts []geo.Point
	var edges []EdgeIn
	xs := []float64{0, 300, 440, 460, 600, 1000, 1010, 2000}
	sts := []Structure{StructNone, StructTunnel, StructNone, StructTunnel, StructNone, StructBridge, StructNone}
	for i, x := range xs {
		pts = append(pts, east(x, 0))
		if i > 0 {
			edges = append(edges, EdgeIn{uint32(i - 1), uint32(i), KindRail, false, sts[i-1]})
		}
	}
	got := mkGraph(pts, edges).Structures([]geo.Point{east(0, 0), east(2000, 0)}, KindRail)
	// one tunnel; the 10 m bridge at 1000 m is dropped
	if len(got) != 1 || got[0].Kind != StructTunnel || math.Abs(float64(got[0].From)-300) > 10 || math.Abs(float64(got[0].To)-600) > 10 {
		t.Fatalf("%+v", got)
	}
}
