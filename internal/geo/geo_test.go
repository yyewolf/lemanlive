package geo

import (
	"math"
	"reflect"
	"testing"
)

func TestSimplify_KeepsPinnedDropsNoise(t *testing.T) {
	// straight east line at lat 46.5 with a 2 m wiggle at index 2 and a pinned stop at index 3
	pts := []Point{{6.0, 46.5}, {6.001, 46.5}, {6.002, 46.500018}, {6.003, 46.5}, {6.004, 46.5}}
	out, pin := Simplify(pts, 5, []int{0, 3, 4})
	if len(out) != 3 || !reflect.DeepEqual(pin, []int{0, 1, 2}) {
		t.Fatal(out, pin)
	}
	out, _ = Simplify([]Point{{6.0, 46.5}, {6.001, 46.5001}, {6.002, 46.5}}, 5, []int{0, 2}) // 11 m bump
	if len(out) != 3 {
		t.Fatal("11 m deviation must survive 5 m tolerance")
	}
}

func TestProject_ClampsToSegment(t *testing.T) {
	_, tt, _ := Project(Point{5.99, 46.5}, Point{6.0, 46.5}, Point{6.01, 46.5})
	if tt != 0 {
		t.Fatal(tt)
	}
	_, tt, d := Project(Point{6.005, 46.5009}, Point{6.0, 46.5}, Point{6.01, 46.5})
	if math.Abs(tt-0.5) > 1e-6 || math.Abs(d-100) > 1 {
		t.Fatal(tt, d)
	}
}

func TestHaversine_GenevaLausanne(t *testing.T) {
	d := Haversine(Point{6.1423, 46.2102}, Point{6.6291, 46.5168})
	if math.Abs(d-51_000) > 1_000 {
		t.Fatal(d)
	}
}

func TestRound5(t *testing.T) {
	if got := Round5(Point{6.1234567, 46.5000049}); got != (Point{6.12346, 46.5}) {
		t.Fatal(got)
	}
}
