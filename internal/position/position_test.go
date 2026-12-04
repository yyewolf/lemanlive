package position

import (
	"encoding/json"
	"math"
	"os"
	"reflect"
	"testing"
)

type vectorStop struct {
	Arr  int32   `json:"arr"`
	Dep  int32   `json:"dep"`
	Dist float64 `json:"dist"`
}

type vector struct {
	Name  string       `json:"name"`
	Stops []vectorStop `json:"stops"`
	Now   float64      `json:"now"`
	Accel float64      `json:"accel"`
	Dist  float64      `json:"dist"`
	OK    bool         `json:"ok"`
}

func toTimings(stops []vectorStop) []Timing {
	out := make([]Timing, len(stops))
	for i, s := range stops {
		out[i] = Timing{Arr: s.Arr, Dep: s.Dep, Dist: s.Dist}
	}
	return out
}

func TestDistanceAtVectors(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/position_vectors.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors []vector
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	if len(vectors) == 0 {
		t.Fatal("no vectors loaded")
	}
	for _, v := range vectors {
		t.Run(v.Name, func(t *testing.T) {
			dist, ok := DistanceAt(runs(toTimings(v.Stops)), v.Now, v.Accel)
			if ok != v.OK {
				t.Fatalf("ok = %v, want %v", ok, v.OK)
			}
			if math.Abs(dist-v.Dist) > 0.01 {
				t.Fatalf("dist = %.4f, want %.4f", dist, v.Dist)
			}
		})
	}
}

func TestEffective(t *testing.T) {
	sched := []Timing{
		{Arr: 0, Dep: 60, Dist: 0},
		{Arr: 160, Dep: 190, Dist: 1000},
		{Arr: 290, Dep: 290, Dist: 3000},
	}

	t.Run("arrival delay raises departure, following stop unchanged", func(t *testing.T) {
		delays := [][2]int32{{0, 0}, {120, 0}, {0, 0}}
		got := Effective(sched, delays)
		if got[1].Arr != 280 || got[1].Dep != 280 {
			t.Fatalf("B = {Arr:%d Dep:%d}, want {Arr:280 Dep:280}", got[1].Arr, got[1].Dep)
		}
		if got[2].Arr != 290 {
			t.Fatalf("C.Arr = %d, want 290", got[2].Arr)
		}
	})

	t.Run("departure delay forces following stop to clamp", func(t *testing.T) {
		delays := [][2]int32{{0, 0}, {0, 200}, {0, 0}}
		got := Effective(sched, delays)
		if got[1].Dep != 390 {
			t.Fatalf("B.Dep = %d, want 390", got[1].Dep)
		}
		if got[2].Arr != 390 || got[2].Arr != got[1].Dep {
			t.Fatalf("C.Arr = %d, want 390 (clamped to B.Dep)", got[2].Arr)
		}
	})

	t.Run("zero delays return input unchanged", func(t *testing.T) {
		delays := [][2]int32{{0, 0}, {0, 0}, {0, 0}}
		got := Effective(sched, delays)
		if !reflect.DeepEqual(got, sched) {
			t.Fatalf("Effective = %+v, want %+v", got, sched)
		}
	})
}

func runs(ts []Timing) []Run {
	out := make([]Run, len(ts))
	for i, s := range ts {
		out[i] = Run{Arr: float64(s.Arr), Dep: float64(s.Dep), Dist: s.Dist}
	}
	return out
}
