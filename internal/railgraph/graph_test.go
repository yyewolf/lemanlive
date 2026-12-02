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
	"testing"

	"lemanlive/internal/gtfs"
)

func square() *Graph { // 4 nodes ~111 m apart, rail ring 0-1-2-3-0, plus bus one-way 0->2
	lat := []int32{465000000, 465010000, 465010000, 465000000}
	lon := []int32{60000000, 60000000, 60014300, 60014300}
	return NewGraph(lat, lon, []EdgeIn{{0, 1, KindRail, false}, {1, 2, KindRail, false},
		{2, 3, KindRail, false}, {3, 0, KindRail, false}, {0, 2, KindBus, true}})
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
	g := NewGraph(lat, lon, []EdgeIn{{0, 1, KindRail, false}, {1, 0, KindTram, false}, {1, 2, KindRail, true}})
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
