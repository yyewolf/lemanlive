package index

import (
	"math"
	"math/rand"
	"reflect"
	"sort"
	"testing"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

func trip(mode gtfs.Mode, start, end int64, path ...[2]float64) timetable.Trip {
	t := timetable.Trip{Mode: mode, Start: start, End: end, Path: path}
	if len(path) > 0 {
		t.BBox = [4]float64{path[0][0], path[0][1], path[0][0], path[0][1]}
	}
	for _, p := range path {
		t.BBox[0] = math.Min(t.BBox[0], p[0])
		t.BBox[1] = math.Min(t.BBox[1], p[1])
		t.BBox[2] = math.Max(t.BBox[2], p[0])
		t.BBox[3] = math.Max(t.BBox[3], p[1])
	}
	return t
}

func allModes(gtfs.Mode) bool { return true }

func snap(trips ...timetable.Trip) *timetable.Snapshot {
	sort.SliceStable(trips, func(i, j int) bool { return trips[i].Start < trips[j].Start })
	return &timetable.Snapshot{Trips: trips}
}

func TestQuerySpatial(t *testing.T) {
	box := Box{6, 46, 7, 47}
	s := snap(
		trip(gtfs.ModeRail, 0, 100, [2]float64{5, 46.5}, [2]float64{8, 46.5}),                                             // 0 crosses, no stop inside
		trip(gtfs.ModeRail, 1, 100, [2]float64{5, 45}, [2]float64{8, 48}),                                                 // 1 diagonal passing through the box
		trip(gtfs.ModeRail, 2, 100, [2]float64{5.5, 47.5}, [2]float64{7.5, 45.5}),                                         // 2 diagonal: misses corner? see below
		trip(gtfs.ModeRail, 3, 100, [2]float64{6.5, 46.5}, [2]float64{6.6, 46.6}),                                         // 3 inside
		trip(gtfs.ModeRail, 4, 100, [2]float64{7, 46.5}, [2]float64{8, 46.5}),                                             // 4 touches edge
		trip(gtfs.ModeRail, 5, 100, [2]float64{5, 47.9}, [2]float64{8, 47.9}),                                             // 5 far away
		trip(gtfs.ModeRail, 6, 100, [2]float64{6.5, 46.5}),                                                                // 6 single point inside
		trip(gtfs.ModeRail, 7, 100, [2]float64{5, 45.9}, [2]float64{5.9, 46}, [2]float64{5.9, 47.5}, [2]float64{8, 47.5}), // 7 bbox overlaps, path does not cross
		trip(gtfs.ModeRail, 8, 100), // 8 empty path
	)
	// Trip 2 runs from (5.5,47.5) to (7.5,45.5): at lon 6 lat is 47.0 -> touches corner (6,47).
	got := New(s).Query(box, 0, 1000, allModes)
	want := []int{0, 1, 2, 3, 4, 6}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestQueryBBoxOverlapPathMisses(t *testing.T) {
	// L-shaped path around the box's top-left corner.
	s := snap(trip(gtfs.ModeRail, 0, 100, [2]float64{5, 45}, [2]float64{5, 48}, [2]float64{8, 48}))
	if got := New(s).Query(Box{6, 46, 7, 47}, 0, 100, allModes); len(got) != 0 {
		t.Fatalf("got %v want none", got)
	}
}

func TestQueryTimeEdges(t *testing.T) {
	p := [][2]float64{{6.5, 46.5}, {6.6, 46.6}}
	s := snap(
		trip(gtfs.ModeRail, 1000, 2000, p...), // 0
		trip(gtfs.ModeRail, 1001, 2000, p...), // 1
		trip(gtfs.ModeRail, 100, 5599, p...),  // 2: End+3600 = 9199
		trip(gtfs.ModeRail, 100, 5600, p...),  // 3: End+3600 = 9200
	)
	box := Box{6, 46, 7, 47}
	ix := New(s)
	// Sorted by Start: [0] End 5599, [1] End 5600. from=9200: [0] (9199) excluded, [1] (9200) included.
	if got := ix.Query(box, 9200, 9300, allModes); !reflect.DeepEqual(got, []int{1}) {
		t.Fatalf("lower edge: got %v", got)
	}
	// to=1000: Start <= to inclusive -> trips with Start 100 and 1000, not 1001.
	if got := ix.Query(box, 0, 1000, allModes); !reflect.DeepEqual(got, []int{0, 1, 2}) {
		t.Fatalf("upper edge: got %v", got)
	}
}

func TestQueryMode(t *testing.T) {
	p := [][2]float64{{6.5, 46.5}, {6.6, 46.6}}
	s := snap(trip(gtfs.ModeRail, 0, 10, p...), trip(gtfs.ModeBus, 1, 10, p...))
	got := New(s).Query(Box{6, 46, 7, 47}, 0, 10, ModesForZoom(5))
	if !reflect.DeepEqual(got, []int{0}) {
		t.Fatalf("got %v", got)
	}
}

func TestStartingBetween(t *testing.T) {
	p := [][2]float64{{6.5, 46.5}, {6.6, 46.6}}
	s := snap(trip(gtfs.ModeRail, 10, 20, p...), trip(gtfs.ModeRail, 20, 30, p...),
		trip(gtfs.ModeRail, 20, 30, p...), trip(gtfs.ModeRail, 30, 40, p...), trip(gtfs.ModeRail, 40, 50, p...))
	ix := New(s)
	if got := ix.StartingBetween(10, 30); !reflect.DeepEqual(got, []int{1, 2, 3}) {
		t.Fatalf("got %v", got)
	}
	if got := ix.StartingBetween(50, 60); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
	if got := ix.StartingBetween(0, 100); len(got) != 5 {
		t.Fatalf("got %v", got)
	}
}

func TestEmptySnapshot(t *testing.T) {
	ix := New(&timetable.Snapshot{})
	if got := ix.Query(Box{0, 0, 1, 1}, 0, 1, allModes); len(got) != 0 {
		t.Fatal(got)
	}
	if got := ix.StartingBetween(0, 1); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestQueryMatchesBruteForce(t *testing.T) {
	s := synth(3000, rand.New(rand.NewSource(1)))
	ix := New(s)
	rng := rand.New(rand.NewSource(2))
	for i := 0; i < 200; i++ {
		x, y := 5.9+rng.Float64()*4, 45.8+rng.Float64()*1.8
		box := Box{x, y, x + rng.Float64()*1.5 + 0.01, y + rng.Float64()*0.8 + 0.01}
		from := int64(rng.Intn(72 * 3600))
		to := from + int64(rng.Intn(3000))
		var want []int
		for j := range s.Trips {
			tr := &s.Trips[j]
			if tr.Start <= to && tr.End+maxDelay >= from && pathCrosses(tr.Path, box) {
				want = append(want, j)
			}
		}
		got := ix.Query(box, from, to, allModes)
		if len(got) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got, want)) {
			t.Fatalf("box %v [%d,%d]: got %v want %v", box, from, to, got, want)
		}
	}
}

func TestModesForZoom(t *testing.T) {
	rail := []gtfs.Mode{gtfs.ModeRail}
	mid := []gtfs.Mode{gtfs.ModeTram, gtfs.ModeMetro, gtfs.ModeBoat, gtfs.ModeFunicular, gtfs.ModeCableCar}
	check := func(zoom float64, m gtfs.Mode, want bool) {
		t.Helper()
		if got := ModesForZoom(zoom)(m); got != want {
			t.Errorf("zoom %v mode %d: got %v want %v", zoom, m, got, want)
		}
	}
	for _, m := range rail {
		check(8.9, m, true)
		check(9, m, true)
		check(11, m, true)
	}
	for _, m := range mid {
		check(8.9, m, false)
		check(9, m, true)
		check(10.9, m, true)
	}
	check(10.9, gtfs.ModeBus, false)
	check(9, gtfs.ModeBus, false)
	check(11, gtfs.ModeBus, true)
	check(15, gtfs.ModeBus, true)
}

func TestParseBox(t *testing.T) {
	b, err := ParseBox("6.0, 46.0,7.5,47")
	if err != nil || b != (Box{6, 46, 7.5, 47}) {
		t.Fatalf("got %v %v", b, err)
	}
	for _, s := range []string{
		"", "1,2,3", "1,2,3,4,5", "a,2,3,4", "7,46,6,47", "6,47,7,46", "6,46,6,47", "6,46,7,46",
		"-181,46,7,47", "6,46,181,47", "6,-91,7,47", "6,46,7,91", "NaN,46,7,47", "6,46,Inf,47",
	} {
		if _, err := ParseBox(s); err == nil {
			t.Errorf("ParseBox(%q) should fail", s)
		}
	}
}

func TestPad(t *testing.T) {
	got := Box{6, 46, 7, 47}.Pad(0.2)
	want := Box{5.8, 45.8, 7.2, 47.2}
	if math.Abs(got.MinLon-want.MinLon)+math.Abs(got.MinLat-want.MinLat)+
		math.Abs(got.MaxLon-want.MaxLon)+math.Abs(got.MaxLat-want.MaxLat) > 1e-9 {
		t.Fatalf("got %v want %v", got, want)
	}
	if g := (Box{-179.9, -89.9, 179.9, 89.9}).Pad(0.2); g != (Box{-180, -90, 180, 90}) {
		t.Fatalf("clamp: %v", g)
	}
}

// synth builds n trips over Switzerland: 5-30 points spanning 5-100 km, starts over 72 h.
func synth(n int, rng *rand.Rand) *timetable.Snapshot {
	trips := make([]timetable.Trip, n)
	for i := range trips {
		np := 5 + rng.Intn(26)
		km := 5 + rng.Float64()*95
		lon := 5.9 + rng.Float64()*4.6
		lat := 45.8 + rng.Float64()*2
		ang := rng.Float64() * 2 * math.Pi
		dlon := math.Cos(ang) * km / 77 / float64(np-1)
		dlat := math.Sin(ang) * km / 111 / float64(np-1)
		path := make([][2]float64, np)
		for k := range path {
			path[k] = [2]float64{lon + float64(k)*dlon + (rng.Float64()-0.5)*0.01, lat + float64(k)*dlat + (rng.Float64()-0.5)*0.01}
		}
		start := int64(rng.Intn(72 * 3600))
		trips[i] = trip(gtfs.Mode(rng.Intn(7)), start, start+int64(km*60), path...)
	}
	return snap(trips...)
}

func BenchmarkQuery(b *testing.B) {
	s := synth(300000, rand.New(rand.NewSource(1)))
	ix := New(s)
	from := int64(36 * 3600)
	to := from + 600
	cases := []struct {
		name string
		box  Box
	}{
		{"country", Box{5.9, 45.8, 10.5, 47.8}},
		{"city", Box{5.95, 46.1, 6.35, 46.3}}, // 0.4 x 0.2 around Geneva
	}
	for _, c := range cases {
		b.Run(c.name, func(b *testing.B) {
			var n int
			for i := 0; i < b.N; i++ {
				n = len(ix.Query(c.box, from, to, allModes))
			}
			b.ReportMetric(float64(n), "results")
		})
	}
}

func BenchmarkNew(b *testing.B) {
	s := synth(300000, rand.New(rand.NewSource(1)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		New(s)
	}
}
