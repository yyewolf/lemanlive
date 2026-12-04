package railgraph

import (
	"bytes"
	"compress/gzip"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"testing"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
)

func square() *Graph { // 4 nodes ~111 m apart, rail ring 0-1-2-3-0, plus bus one-way 0->2
	lat := []int32{465000000, 465010000, 465010000, 465000000}
	lon := []int32{60000000, 60000000, 60014300, 60014300}
	return NewGraph(lat, lon, []EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone},
		{2, 3, KindRail, false, StructNone}, {3, 0, KindRail, false, StructNone}, {0, 2, KindBus, true, StructNone}})
}

func gzipBytes(s string) []byte {
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	zw.Write([]byte(s))
	zw.Close()
	return b.Bytes()
}

func truncated(t *testing.T, n int) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := square().Write(&b); err != nil {
		t.Fatal(err)
	}
	zr, err := gzip.NewReader(&b)
	if err != nil {
		t.Fatal(err)
	}
	raw := make([]byte, n)
	if _, err := zr.Read(raw); err != nil {
		t.Fatal(err)
	}
	return gzipBytes(string(raw))
}

func TestNewGraph_CSRAndOneWay(t *testing.T) {
	g := square()
	if len(g.To) != 9 { // 4 two-way rail = 8, plus 1 one-way bus
		t.Fatal(len(g.To))
	}
	if math.Abs(float64(g.Len[g.Off[0]])-111) > 2 {
		t.Fatal(g.Len[g.Off[0]])
	}
}

func TestNewGraph_MergesDuplicatesAndComponents(t *testing.T) {
	lat := []int32{465000000, 465010000, 465020000, 466000000}
	lon := []int32{60000000, 60000000, 60000000, 60000000}
	g := NewGraph(lat, lon, []EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 0, KindTram, false, StructNone}, {1, 2, KindRail, true, StructNone}})
	if len(g.To) != 3 {
		t.Fatal(len(g.To))
	}
	if g.Kind[g.Off[0]] != KindRail|KindTram {
		t.Fatal(g.Kind[g.Off[0]])
	}
	if g.Comp[0] != g.Comp[2] || g.Comp[0] == g.Comp[3] {
		t.Fatal(g.Comp)
	}
}

func TestWriteLoad_RoundTrip(t *testing.T) {
	p := filepath.Join(t.TempDir(), "g.bin")
	f, _ := os.Create(p)
	square().Write(f)
	f.Close()
	g, err := Load(p)
	if err != nil || !reflect.DeepEqual(g.To, square().To) || !reflect.DeepEqual(g.Kind, square().Kind) {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(g.Len, square().Len) || !reflect.DeepEqual(g.Comp, square().Comp) {
		t.Fatal("derived data differs")
	}
}

func TestLoad_RejectsOtherVersion(t *testing.T) {
	// a file whose header says version 0, and a file cut after 10 bytes
	for _, b := range [][]byte{gzipBytes("LLRG\x00\x00\x00\x00"), truncated(t, 10)} {
		p := filepath.Join(t.TempDir(), "g.bin")
		os.WriteFile(p, b, 0o644)
		if _, err := Load(p); !errors.Is(err, ErrFormat) {
			t.Fatal(err)
		}
	}
	if _, err := Load("/nonexistent/g.bin"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal(err)
	}
}

func TestKindsFor(t *testing.T) {
	if KindsFor(gtfs.ModeTram) != KindTram|KindLightRail|KindNarrowGauge {
		t.Fatal()
	}
	if KindsFor(gtfs.ModeBoat) != 0 || KindsFor(gtfs.ModeCableCar) != 0 {
		t.Fatal()
	}
	if KindsFor(gtfs.ModeBus) != KindBus {
		t.Fatal()
	}
	if KindsFor(gtfs.ModeRail) != KindRail|KindNarrowGauge|KindLightRail ||
		KindsFor(gtfs.ModeMetro) != KindSubway|KindLightRail|KindNarrowGauge ||
		KindsFor(gtfs.ModeFunicular) != KindFunicular|KindNarrowGauge {
		t.Fatal()
	}
}

func TestEdgeFrom(t *testing.T) {
	g := square()
	for n := uint32(0); n < 4; n++ {
		for e := g.Off[n]; e < g.Off[n+1]; e++ {
			if got := g.edgeFrom(e); got != n {
				t.Fatalf("edge %d: from %d, want %d", e, got, n)
			}
		}
	}
}

func TestEdgeBetween(t *testing.T) {
	g := square()
	if e, ok := g.edgeBetween(0, 2); !ok || g.To[e] != 2 {
		t.Fatal(e, ok)
	}
	if _, ok := g.edgeBetween(2, 0); ok { // the bus edge is one-way
		t.Fatal("unexpected reverse edge")
	}
}

// tramBusWest: one street 0-1 carrying a tram both ways and a bus route only
// from node 1 to node 0 (the representative n<m direction is tram only).
func tramBusWest() *Graph {
	lat := []int32{465000000, 465000000}
	lon := []int32{60000000, 60143000}
	return NewGraph(lat, lon, []EdgeIn{{0, 1, KindTram, false, StructNone}, {1, 0, KindBus, true, StructNone}})
}

func TestNearEdges_ConsidersBothDirectionKinds(t *testing.T) {
	g := tramBusWest()
	hits := g.nearEdges(geo.Point{6.007, 46.50003}, 40, KindBus, nil, 4)
	if len(hits) != 1 {
		t.Fatal(hits)
	}
	h := hits[0]
	if h.Fwd || !h.Bwd || h.From != 0 || h.To != 1 {
		t.Fatalf("%+v", h)
	}
	if h.Dist < 2 || h.Dist > 5 || math.Abs(h.T-0.49) > 0.01 {
		t.Fatalf("%+v", h)
	}
}

func TestNearEdges_RadiusKindAndLimit(t *testing.T) {
	g := tramBusWest()
	if hits := g.nearEdges(geo.Point{6.007, 46.5002}, 40, KindBus, nil, 4); len(hits) != 1 { // 22 m
		t.Fatal(hits)
	}
	if hits := g.nearEdges(geo.Point{6.007, 46.5005}, 40, KindBus, nil, 4); len(hits) != 0 { // 55 m
		t.Fatal(hits)
	}
	if hits := g.nearEdges(geo.Point{6.007, 46.50003}, 40, KindRail, nil, 4); len(hits) != 0 {
		t.Fatal(hits)
	}
	sq := square() // four rail edges meet around the corner: limit applies, nearest first
	hits := sq.nearEdges(geo.Point{6.0, 46.5}, 150, KindRail, nil, 2)
	if len(hits) != 2 || hits[0].Dist > hits[1].Dist {
		t.Fatal(hits)
	}
}

func TestLoad_HugeHeaderWithoutDataAllocatesLittle(t *testing.T) {
	// valid magic and version, a header claiming 1<<29 nodes and edges, no arrays
	head := []byte("LLRG\x01\x00\x00\x00\x00\x00\x00\x20\x00\x00\x00\x20")
	p := filepath.Join(t.TempDir(), "g.bin")
	if err := os.WriteFile(p, gzipBytes(string(head)), 0o644); err != nil {
		t.Fatal(err)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, err := Load(p)
	runtime.ReadMemStats(&after)
	if !errors.Is(err, ErrFormat) {
		t.Fatal(err)
	}
	if d := after.TotalAlloc - before.TotalAlloc; d > 64<<20 {
		t.Fatalf("allocated %d MiB for an empty file", d>>20)
	}
}

func TestNearEdges_OneHitPerNode(t *testing.T) {
	// track A in two edges meeting at the origin; tracks B, C, D 10, 20 and
	// 30 m north. The stop projects onto the joint: A counts once, as the node.
	g := mkGraph([]geo.Point{m(-500, 0), m(0, 0), m(500, 0), m(-500, 10), m(500, 10), m(-500, 20), m(500, 20), m(-500, 30), m(500, 30)},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {3, 4, KindRail, false, StructNone}, {5, 6, KindRail, false, StructNone}, {7, 8, KindRail, false, StructNone}})
	hits := g.nearEdges(m(0, -3), 150, KindRail, nil, 4)
	if len(hits) != 4 || !hits[0].AtNode || hits[0].N != 1 {
		t.Fatalf("%+v", hits)
	}
	for i, want := range []float64{3, 13, 23, 33} {
		if math.Abs(hits[i].Dist-want) > 0.1 {
			t.Fatalf("%d: %+v", i, hits)
		}
	}
}

func TestNearEdges_BridgeCrossingKeepsBoth(t *testing.T) {
	// two tracks crossing at the origin with no shared node (a bridge)
	g := mkGraph([]geo.Point{m(-500, 0), m(500, 0), m(0, -500), m(0, 500)},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}})
	if hits := g.nearEdges(m(0.2, 0.2), 150, KindRail, nil, 4); len(hits) != 2 || hits[0].AtNode || hits[1].AtNode {
		t.Fatalf("%+v", hits)
	}
}

func TestNearEdges_ShortSwitchTakesOneSlot(t *testing.T) {
	// a switch drawn as two nodes 0.8 m apart (J1, J2), with track running off
	// both, and a parallel track 6 m north. With 2 slots the parallel track
	// still gets one.
	g := mkGraph([]geo.Point{m(-500, 0), m(0, 0), m(0.8, 0), m(500, 0), m(500, -40), m(-500, 6), m(500, 6)},
		[]EdgeIn{{0, 1, KindRail, false, StructNone}, {1, 2, KindRail, false, StructNone}, {2, 3, KindRail, false, StructNone}, {2, 4, KindRail, false, StructNone}, {1, 4, KindRail, false, StructNone}, {5, 6, KindRail, false, StructNone}})
	hits := g.nearEdges(m(0.4, -1), 150, KindRail, nil, 2)
	parallel := false
	for _, h := range hits {
		parallel = parallel || math.Abs(h.Dist-7) < 0.1
	}
	if !parallel {
		t.Fatalf("%+v", hits)
	}
}

func TestNearEdges_EndNodeOfHitEdgeTakesNoSlot(t *testing.T) {
	// five parallel tracks 4 m apart, each with a node 5 m east of the stop:
	// the stop projects into one edge of each track and onto that node for the
	// next edge. The node belongs to the track already hit, so four slots
	// reach four tracks, not two.
	var pts []geo.Point
	var edges []EdgeIn
	for k := 0; k < 5; k++ {
		y, n := float64(4*k), uint32(3*k)
		pts = append(pts, m(-500, y), m(5, y), m(500, y))
		edges = append(edges, EdgeIn{n, n + 1, KindRail, false, StructNone}, EdgeIn{n + 1, n + 2, KindRail, false, StructNone})
	}
	hits := mkGraph(pts, edges).nearEdges(m(0, -2), 150, KindRail, nil, 4)
	var inside []float64
	for _, h := range hits {
		if !h.AtNode {
			inside = append(inside, math.Round(h.Dist))
		}
	}
	if !slices.Equal(inside, []float64{2, 6, 10, 14}) {
		t.Fatalf("tracks hit at %v, want 2 6 10 14: %+v", inside, hits)
	}
}
