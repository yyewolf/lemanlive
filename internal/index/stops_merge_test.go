package index

import (
	"reflect"
	"testing"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

func TestForecourtOf(t *testing.T) {
	cases := []struct {
		rail, stop string
		want       bool
	}{
		// the rail station's name, then a word that means station
		{"Genève", "Genève, gare Cornavin", true},
		{"Lausanne", "Lausanne, gare", true},
		{"Bern", "Bern, Bahnhof", true},
		{"Bern", "Bern, Hauptbahnhof", true},
		{"Lugano", "Lugano, Stazione Nord", true},
		{"Lugano", "Lugano Stazione (funicolare)", true},
		{"Scuol-Tarasp", "Scuol-Tarasp, staziun", true},
		{"Morges", "MORGES, GARE", true},
		{"Sion", "Sion, place de la Gare", true},
		{"Locarno", "Locarno, Piazza Stazione", true},
		// the same place once the station words are taken out of both names
		{"Zürich HB", "Zürich, Bahnhofplatz/HB", true},
		{"Basel SBB", "Basel, Bahnhof SBB", true},
		{"Brig Bahnhofplatz", "Brig, Bahnhof", true},
		// another place in the same town
		{"Genève", "Genève, Bel-Air", false},
		{"Genève", "Genève-Sécheron, gare", false},
		{"Zürich HB", "Zürich, Sihlquai/HB", false},
		// a street or a junction named after the station is not the station
		{"Nyon", "Nyon, rue de la Gare", false},
		{"Thun", "Thun, Bahnhofstrasse", false},
		{"Aigle", "Aigle, bif. gare", false},
		// the station word must be a word, and the name must be whole
		{"Gare", "Garette, gare", false},
		{"Bern", "Bernex, gare", false},
		{"Genève", "Genève", false},
	}
	for _, c := range cases {
		if got := forecourtOf(Fold(c.rail), Fold(c.stop)); got != c.want {
			t.Errorf("forecourtOf(%q, %q) = %v, want %v", c.rail, c.stop, got, c.want)
		}
	}
}

// mergeSnap is a rail station with stops around it:
//
//	0, 1  "Genève" platforms (Didok 8501008), rail
//	2     "Genève, gare Cornavin" (Didok 8587057), tram and bus, 80 m away
//	3     "Genève, gare routière" (no group), bus, 250 m away
//	4     "Genève, Bel-Air", tram: another place
//	5     "Genève, gare des Eaux-Vives", bus: the right name, 2 km away
//	6     "Lancy-Pont-Rouge" (Didok 8516155), rail
//	7     "Lancy-Pont-Rouge, gare" (Didok 8516155x), rail by mistake: a rail
//	      station never joins another
func mergeSnap() *timetable.Snapshot {
	s := &timetable.Snapshot{Stops: []timetable.Stop{
		{ID: "ge:7", Name: "Genève", Didok: "8501008", Platform: "7", Lon: 6.1420, Lat: 46.2100},
		{ID: "ge:8", Name: "Genève", Didok: "8501008", Platform: "8", Lon: 6.1430, Lat: 46.2110},
		{ID: "co", Name: "Genève, gare Cornavin", Didok: "8587057", Lon: 6.1425, Lat: 46.2098},
		{ID: "gr", Name: "Genève, gare routière", Lon: 6.1450, Lat: 46.2095},
		{ID: "ba", Name: "Genève, Bel-Air", Lon: 6.1430, Lat: 46.2040},
		{ID: "ev", Name: "Genève, gare des Eaux-Vives", Lon: 6.1660, Lat: 46.2005},
		{ID: "pr", Name: "Lancy-Pont-Rouge", Didok: "8516155", Lon: 6.1250, Lat: 46.1860},
		{ID: "prg", Name: "Lancy-Pont-Rouge, gare", Didok: "8516155x", Lon: 6.1252, Lat: 46.1861},
	}}
	add := func(id string, mode gtfs.Mode, stops ...timetable.StopTime) {
		s.Trips = append(s.Trips, timetable.Trip{
			ID: id, Day: day1, Mode: mode, Stops: stops,
			Start: mid1 + int64(stops[0].Dep), End: mid1 + int64(stops[len(stops)-1].Arr),
		})
	}
	at := func(stop uint32, h, m int) timetable.StopTime {
		return timetable.StopTime{Stop: stop, Arr: int32(h*3600 + m*60), Dep: int32(h*3600 + m*60)}
	}
	add("ic", gtfs.ModeRail, at(0, 8, 0), at(6, 8, 5), at(7, 8, 6))
	add("re", gtfs.ModeRail, at(7, 8, 1), at(6, 8, 2), at(1, 8, 20))
	add("bus", gtfs.ModeBus, at(3, 8, 5), at(2, 8, 7), at(5, 8, 30))
	add("tram", gtfs.ModeTram, at(2, 8, 10), at(4, 8, 15))
	add("bus2", gtfs.ModeBus, at(5, 9, 0), at(3, 9, 30))
	return s
}

func TestStops_MergesForecourtIntoRailStation(t *testing.T) {
	snap := mergeSnap()
	x := NewStops(snap)
	// Genève (with Cornavin and the bus station), Bel-Air, Eaux-Vives, and the two Lancy
	if x.Len() != 5 {
		t.Fatalf("%d stations, want 5", x.Len())
	}
	ge := stationID(t, x, "8501008")
	s := x.Station(ge)
	if s.Name != "Genève" || s.ID != "8501008" {
		t.Errorf("the merged station is %q (%s), want the rail station's name and id", s.Name, s.ID)
	}
	if !near(s.Lon, 6.1425) || !near(s.Lat, 46.2105) {
		t.Errorf("the merged station sits at %v, %v, want the rail station's place", s.Lon, s.Lat)
	}
	if s.Modes != ModeSetOf(gtfs.ModeRail, gtfs.ModeTram, gtfs.ModeBus) {
		t.Errorf("modes %b, want rail, tram and bus", s.Modes)
	}
	// ic 08:00, bus 08:05 and 08:07, tram 08:10; re and bus2 end here
	if s.Weight != 4 {
		t.Errorf("weight %d, want 4", s.Weight)
	}
	var ids []string
	for _, d := range x.Departures(ge, mid1, mid1+86400) {
		ids = append(ids, snap.Trips[d.Trip].ID)
	}
	if want := []string{"ic", "bus", "bus", "tram"}; !reflect.DeepEqual(ids, want) {
		t.Errorf("one board: %v, want %v", ids, want)
	}

	// the absorbed stops' ids still find the station
	for _, id := range []string{"8587057", "gr"} {
		if i, ok := x.ByID(id); !ok || i != ge {
			t.Errorf("ByID(%q) = %d, %v, want the merged station %d", id, i, ok, ge)
		}
	}
	for stop := range uint32(4) {
		if x.Of(stop) != ge {
			t.Errorf("stop %d is of station %d, want %d", stop, x.Of(stop), ge)
		}
	}
	// rail platforms first: the first member names the station
	if got := x.Members(ge); !reflect.DeepEqual(got, []int32{0, 1, 2, 3}) {
		t.Errorf("members %v, want the platforms then the forecourt stops", got)
	}
	if got := x.Members(stationID(t, x, "ba")); !reflect.DeepEqual(got, []int32{4}) {
		t.Errorf("Bel-Air members %v", got)
	}

	// too far, and rail stations stay apart
	if i, _ := x.ByID("ev"); i == ge {
		t.Error("a stop 2 km away joined the station")
	}
	if a, b := stationID(t, x, "8516155"), stationID(t, x, "8516155x"); a == b {
		t.Error("two rail stations were merged")
	}
}

func TestStops_SearchFindsMergedStationUnderEitherName(t *testing.T) {
	x := NewStops(mergeSnap())
	names := func(q string) []string {
		out := []string{}
		for _, i := range x.Search(q, 10) {
			out = append(out, x.Station(i).Name)
		}
		return out
	}
	if got := names("cornavin"); !reflect.DeepEqual(got, []string{"Genève"}) {
		t.Errorf("search cornavin = %v, want the merged station", got)
	}
	if got := names("gare routiere"); !reflect.DeepEqual(got, []string{"Genève"}) {
		t.Errorf("search gare routiere = %v", got)
	}
	// once, however many of its names match
	got := names("geneve")
	if want := []string{"Genève", "Genève, gare des Eaux-Vives", "Genève, Bel-Air"}; !reflect.DeepEqual(got, want) {
		t.Errorf("search geneve = %v, want %v", got, want)
	}
}

// The nearest rail station whose name fits takes the stop.
func TestStops_NearestRailStationWins(t *testing.T) {
	s := &timetable.Snapshot{Stops: []timetable.Stop{
		{ID: "a", Name: "Bulle", Didok: "1", Lon: 7.0570, Lat: 46.6180},
		{ID: "b", Name: "Bulle", Didok: "2", Lon: 7.0580, Lat: 46.6180},
		{ID: "g", Name: "Bulle, gare", Lon: 7.0578, Lat: 46.6180},
	}}
	for i, stops := range [][]uint32{{0, 1}, {1, 0}, {2, 0}} {
		mode := gtfs.ModeRail
		if i == 2 {
			mode = gtfs.ModeBus
		}
		s.Trips = append(s.Trips, timetable.Trip{ID: string(rune('x' + i)), Day: day1, Mode: mode, Start: mid1, End: mid1 + 60,
			Stops: []timetable.StopTime{{Stop: stops[0]}, {Stop: stops[1], Arr: 60, Dep: 60}}})
	}
	x := NewStops(s)
	if got, want := x.Of(2), stationID(t, x, "2"); got != want {
		t.Errorf("Bulle, gare joined station %d, want the nearer one %d", got, want)
	}
}
