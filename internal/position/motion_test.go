package position

import (
	"encoding/json"
	"math"
	"os"
	"testing"

	"lemanlive/internal/gtfs"
)

type motionVector struct {
	Name    string `json:"name"`
	Profile struct {
		Accel    float64 `json:"accel"`
		MaxSpeed float64 `json:"maxSpeed"`
		Dwell    float64 `json:"dwell"`
	} `json:"profile"`
	Stops []vectorStop `json:"stops"`
	Want  []struct {
		Arr, Dep, Dist float64
	} `json:"want"`
}

func TestMotionVectors(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/motion_vectors.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vectors []motionVector
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}
	if len(vectors) == 0 {
		t.Fatal("no vectors loaded")
	}
	for _, v := range vectors {
		t.Run(v.Name, func(t *testing.T) {
			got := Motion(toTimings(v.Stops), Profile{Accel: v.Profile.Accel, MaxSpeed: v.Profile.MaxSpeed, Dwell: v.Profile.Dwell})
			if len(got) != len(v.Want) {
				t.Fatalf("len = %d, want %d", len(got), len(v.Want))
			}
			for i, w := range v.Want {
				g := got[i]
				if math.Abs(g.Arr-w.Arr) > 1e-6 || math.Abs(g.Dep-w.Dep) > 1e-6 || g.Dist != w.Dist {
					t.Errorf("stop %d = %+v, want %+v", i, g, w)
				}
			}
		})
	}
}

// Whatever the timetable, the drawn movement keeps the first departure and
// the last arrival, never goes back in time, and never jumps: with a
// drivable timetable no leg needs more than the profile's top speed.
func TestMotionInvariants(t *testing.T) {
	p := ProfileOf(gtfs.ModeBus)
	// minute-rounded bus timetable with two zero-second legs
	in := []Timing{{0, 0, 0}, {60, 60, 350}, {60, 60, 800}, {120, 120, 1100}, {240, 240, 1900}, {240, 240, 2300}, {300, 300, 2600}}
	got := Motion(in, p)
	if got[0].Dep != 0 || got[len(got)-1].Arr != 300 {
		t.Fatalf("ends moved: %+v", got)
	}
	for i := range got {
		if got[i].Dep < got[i].Arr {
			t.Errorf("stop %d leaves before it arrives: %+v", i, got[i])
		}
		if i == 0 {
			continue
		}
		dt := got[i].Arr - got[i-1].Dep
		d := got[i].Dist - got[i-1].Dist
		if dt <= 0 || d/dt > p.MaxSpeed {
			t.Errorf("leg %d: %.0f m in %.1f s", i, d, dt)
		}
	}
	// and the position never jumps: at most top speed between two samples
	prev, _ := DistanceAt(got, 0, p.Accel)
	for now := 0.5; now <= 300; now += 0.5 {
		d, ok := DistanceAt(got, now, p.Accel)
		if !ok {
			t.Fatalf("not running at %.1f", now)
		}
		if d < prev-1e-9 || d-prev > p.MaxSpeed*0.5+1e-6 {
			t.Fatalf("at %.1f s: %.1f m after %.1f m", now, d, prev)
		}
		prev = d
	}
}

func TestMotionShortInputs(t *testing.T) {
	if got := Motion(nil, ProfileOf(gtfs.ModeRail)); len(got) != 0 {
		t.Fatalf("nil: %+v", got)
	}
	got := Motion([]Timing{{5, 9, 3}}, ProfileOf(gtfs.ModeRail))
	if len(got) != 1 || got[0] != (Run{5, 9, 3}) {
		t.Fatalf("one stop: %+v", got)
	}
}
