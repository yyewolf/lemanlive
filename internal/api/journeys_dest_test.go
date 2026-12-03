package api

import (
	"reflect"
	"testing"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/journey"
	"lemanlive/internal/timetable"
)

// forecourtSnap is a rail station with its tram stop in front, which the
// stops index merges into it, and a stop elsewhere.
func forecourtSnap() *timetable.Snapshot {
	const mid = int64(1_796_166_000) // any instant
	s := &timetable.Snapshot{Stops: []timetable.Stop{
		{ID: "ge:7", Name: "Genève", Didok: "8501008", Platform: "7", Lon: 6.1420, Lat: 46.2100},
		{ID: "ge:8", Name: "Genève", Didok: "8501008", Platform: "8", Lon: 6.1430, Lat: 46.2110},
		{ID: "co", Name: "Genève, gare Cornavin", Didok: "8587057", Lon: 6.1425, Lat: 46.2098},
		{ID: "ba", Name: "Genève, Bel-Air", Lon: 6.1430, Lat: 46.2040},
	}}
	for i, tr := range []struct {
		mode gtfs.Mode
		a, b uint32
	}{{gtfs.ModeRail, 0, 1}, {gtfs.ModeRail, 1, 0}, {gtfs.ModeTram, 2, 3}, {gtfs.ModeTram, 3, 2}} {
		dep := int32(8*3600 + i*60)
		s.Trips = append(s.Trips, timetable.Trip{
			ID: string(rune('a' + i)), Day: 20261202, Mode: tr.mode, Start: mid + int64(dep), End: mid + int64(dep) + 300,
			Stops: []timetable.StopTime{{Stop: tr.a, Arr: dep, Dep: dep}, {Stop: tr.b, Arr: dep + 300, Dep: dep + 300}},
		})
	}
	return s
}

func TestDestinationStopsCoverTheMergedStation(t *testing.T) {
	snap := forecourtSnap()
	st, ix := newState(snap), journey.New(snap, zurich)
	cases := []struct {
		id   string
		want []int32
	}{
		// the station: its platforms, then the stop in front of it
		{"8501008", []int32{0, 1, 2}},
		// an old link to the merged stop means the same station
		{"8587057", []int32{0, 1, 2}},
		// one platform: the planner's own answer, that platform's station
		{"ge:8", []int32{1, 0}},
		{"ba", []int32{3}},
		{"nope", nil},
		{"", nil},
	}
	for _, c := range cases {
		if got := destinationStops(ix, st, c.id); !reflect.DeepEqual(got, c.want) {
			t.Errorf("destinationStops(%q) = %v, want %v", c.id, got, c.want)
		}
	}

	// A planner index of another snapshot numbers its stops differently: the
	// station's members must not be used with it.
	other := forecourtSnap()
	other.Stops = append([]timetable.Stop{{ID: "x", Name: "Elsewhere", Lon: 7, Lat: 47}}, other.Stops...)
	for i := range other.Trips {
		for k := range other.Trips[i].Stops {
			other.Trips[i].Stops[k].Stop++
		}
	}
	if got := destinationStops(journey.New(other, zurich), st, "8501008"); !reflect.DeepEqual(got, []int32{1, 2}) {
		t.Errorf("with another snapshot's planner: %v, want its own platforms 1 and 2", got)
	}
}
