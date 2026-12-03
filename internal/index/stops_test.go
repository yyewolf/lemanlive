package index

import (
	"reflect"
	"testing"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

const (
	day1 = gtfs.Day(20261202)
	day2 = gtfs.Day(20261203)
	mid1 = int64(1_000_000) // any instant: the index only needs Start - first departure
	mid2 = mid1 + 86400
)

// stopsSnap is a small network: a rail station with two platforms and a
// Didok, a tram stop grouped by parent, and lone bus stops.
//
//	0, 1  "Genève" platforms 7 and 8 (Didok 8501008)
//	2, 3  "Bel-Air" platforms A and B (parent P_BA)
//	4     "Lancy, Mairie" (bus, no group)
//	5     "Zürich HB" (Didok 8503000)
//	6     "Genève-Sécheron" (Didok 8501023)
func stopsSnap() *timetable.Snapshot {
	s := &timetable.Snapshot{Stops: []timetable.Stop{
		{ID: "ge:7", Name: "Genève", Didok: "8501008", Parent: "P_GE", Platform: "7", Lon: 6.1420, Lat: 46.2100},
		{ID: "ge:8", Name: "Genève", Didok: "8501008", Parent: "P_GE", Platform: "8", Lon: 6.1430, Lat: 46.2110},
		{ID: "ba:a", Name: "Genève, Bel-Air", Parent: "P_BA", Platform: "A", Lon: 6.1430, Lat: 46.2040},
		{ID: "ba:b", Name: "Genève, Bel-Air", Parent: "P_BA", Platform: "B", Lon: 6.1434, Lat: 46.2044},
		{ID: "lm", Name: "Lancy, Mairie", Lon: 6.12, Lat: 46.18},
		{ID: "zh", Name: "Zürich HB", Didok: "8503000", Lon: 8.54, Lat: 47.378},
		{ID: "se", Name: "Genève-Sécheron", Didok: "8501023", Lon: 6.144, Lat: 46.222},
	}}
	add := func(id string, mode gtfs.Mode, day gtfs.Day, mid int64, stops []timetable.StopTime) {
		s.Trips = append(s.Trips, timetable.Trip{
			ID: id, Day: day, Mode: mode, Stops: stops,
			Start: mid + int64(stops[0].Dep), End: mid + int64(stops[len(stops)-1].Arr),
		})
	}
	// one stop list shared by both days, as the builder does
	ic := []timetable.StopTime{{Stop: 0, Arr: 8 * 3600, Dep: 8 * 3600}, {Stop: 5, Arr: 11 * 3600, Dep: 11 * 3600}}
	add("ic:1", gtfs.ModeRail, day1, mid1, ic)
	add("ic:2", gtfs.ModeRail, day2, mid2, ic)
	// calls at Sécheron and ends at Genève platform 8: an arrival there, not a departure
	add("re:1", gtfs.ModeRail, day1, mid1, []timetable.StopTime{
		{Stop: 5, Arr: 6 * 3600, Dep: 6 * 3600}, {Stop: 6, Arr: 8*3600 + 50*60, Dep: 8*3600 + 51*60}, {Stop: 1, Arr: 9 * 3600, Dep: 9 * 3600}})
	add("s:1", gtfs.ModeRail, day1, mid1, []timetable.StopTime{
		{Stop: 1, Arr: 8*3600 + 30*60, Dep: 8*3600 + 30*60}, {Stop: 6, Arr: 8*3600 + 35*60, Dep: 8*3600 + 35*60}})
	// after midnight of day1's service: 24:10 on day1 is 00:10 on day2
	add("night:1", gtfs.ModeRail, day1, mid1, []timetable.StopTime{
		{Stop: 0, Arr: 24*3600 + 600, Dep: 24*3600 + 600}, {Stop: 6, Arr: 24*3600 + 900, Dep: 24*3600 + 900}})
	add("tram:1", gtfs.ModeTram, day1, mid1, []timetable.StopTime{
		{Stop: 2, Arr: 8 * 3600, Dep: 8 * 3600}, {Stop: 3, Arr: 8*3600 + 60, Dep: 8*3600 + 120}, {Stop: 4, Arr: 9 * 3600, Dep: 9 * 3600}})
	add("bus:1", gtfs.ModeBus, day1, mid1, []timetable.StopTime{
		{Stop: 4, Arr: 8 * 3600, Dep: 8 * 3600}, {Stop: 2, Arr: 8*3600 + 600, Dep: 8*3600 + 600}})
	return s
}

func stationID(t *testing.T, x *Stops, id string) int {
	t.Helper()
	i, ok := x.ByID(id)
	if !ok {
		t.Fatalf("no station %q", id)
	}
	return i
}

func TestStops_GroupsPlatforms(t *testing.T) {
	x := NewStops(stopsSnap())
	if x.Len() != 5 {
		t.Fatalf("%d stations, want 5", x.Len())
	}
	ge := x.Station(stationID(t, x, "8501008"))
	if ge.Name != "Genève" || !near(ge.Lon, 6.1425) || !near(ge.Lat, 46.2105) {
		t.Errorf("Genève = %+v, want the middle of its platforms", ge)
	}
	if ge.Modes != ModeSetOf(gtfs.ModeRail) {
		t.Errorf("Genève modes %b, want rail only", ge.Modes)
	}
	// no Didok: the parent station names the group
	ba := x.Station(stationID(t, x, "P_BA"))
	if ba.Modes != ModeSetOf(gtfs.ModeTram, gtfs.ModeBus) {
		t.Errorf("Bel-Air modes %b, want tram and bus", ba.Modes)
	}
	// neither: the stop stands alone under its own id
	if lm := x.Station(stationID(t, x, "lm")); lm.Modes != ModeSetOf(gtfs.ModeTram, gtfs.ModeBus) {
		t.Errorf("Lancy modes %b, want tram and bus (a trip ending there still serves it)", lm.Modes)
	}
	if a, b := x.Of(0), x.Of(1); a != b || a != stationID(t, x, "8501008") {
		t.Errorf("platforms 0 and 1 map to stations %d and %d", a, b)
	}
}

func near(a, b float64) bool { return a-b < 1e-9 && b-a < 1e-9 }

func TestStops_BusiestFirst(t *testing.T) {
	x := NewStops(stopsSnap())
	for i := 1; i < x.Len(); i++ {
		if x.Station(i-1).Weight < x.Station(i).Weight {
			t.Errorf("station %d (weight %d) comes before %d (weight %d)", i-1, x.Station(i-1).Weight, i, x.Station(i).Weight)
		}
	}
	// Genève: ic on two days, s:1 and night:1; the terminating re:1 does not count
	if w := x.Station(stationID(t, x, "8501008")).Weight; w != 4 {
		t.Errorf("Genève weight %d, want 4 departures", w)
	}
}

func TestStops_InBox(t *testing.T) {
	x := NewStops(stopsSnap())
	geneva := Box{6.0, 46.1, 6.3, 46.3}
	names := func(ids []int) []string {
		out := []string{}
		for _, i := range ids {
			out = append(out, x.Station(i).ID)
		}
		return out
	}
	all, cut := x.InBox(geneva, AllModes, 100)
	if len(all) != 4 || cut {
		t.Errorf("Geneva box: %v truncated=%v, want the 4 Geneva stations", names(all), cut)
	}
	rail, _ := x.InBox(geneva, ModeSetOf(gtfs.ModeRail), 100)
	if got := names(rail); !reflect.DeepEqual(got, []string{"8501008", "8501023"}) {
		t.Errorf("rail in Geneva = %v", got)
	}
	// the limit keeps the busiest
	one, cut := x.InBox(geneva, AllModes, 1)
	if got := names(one); !reflect.DeepEqual(got, []string{"8501008"}) || !cut {
		t.Errorf("limit 1 = %v truncated=%v, want Genève and truncated", got, cut)
	}
	if none, _ := x.InBox(geneva, 0, 100); len(none) != 0 {
		t.Errorf("no modes asked, got %v", names(none))
	}
}

func TestStopModesForZoom(t *testing.T) {
	rail, bus, tram := ModeSetOf(gtfs.ModeRail), ModeSetOf(gtfs.ModeBus), ModeSetOf(gtfs.ModeTram)
	cases := []struct {
		zoom            float64
		rail, tram, bus bool
	}{
		{7.9, false, false, false},
		{8, true, false, false},
		{10.9, true, false, false},
		{11, true, true, false},
		{12.9, true, true, false},
		{13, true, true, true},
		{18, true, true, true},
	}
	for _, c := range cases {
		m := StopModesForZoom(c.zoom)
		if got := [3]bool{m&rail != 0, m&tram != 0, m&bus != 0}; got != [3]bool{c.rail, c.tram, c.bus} {
			t.Errorf("zoom %v: rail, tram, bus = %v", c.zoom, got)
		}
	}
}

func TestStops_Departures(t *testing.T) {
	snap := stopsSnap()
	x := NewStops(snap)
	ge := stationID(t, x, "8501008")
	ids := func(ds []Departure) []string {
		out := []string{}
		for _, d := range ds {
			out = append(out, snap.Trips[d.Trip].ID)
		}
		return out
	}
	// 07:00 to 10:00 on day 1: both platforms, in time order, without the train that ends here
	got := x.Departures(ge, mid1+7*3600, mid1+10*3600)
	if !reflect.DeepEqual(ids(got), []string{"ic:1", "s:1"}) {
		t.Fatalf("morning departures = %v", ids(got))
	}
	if got[0].Time != mid1+8*3600 || got[0].Pos != 0 || got[1].Time != mid1+8*3600+30*60 {
		t.Errorf("times or positions wrong: %+v", got)
	}
	// the window's ends are included
	if got := x.Departures(ge, mid1+8*3600, mid1+8*3600); len(got) != 1 {
		t.Errorf("window of one second at 08:00: %v", ids(got))
	}
	// day 2 from midnight: yesterday's 24:10 run, then day 2's own run of the shared stop list
	got = x.Departures(ge, mid2, mid2+9*3600)
	if !reflect.DeepEqual(ids(got), []string{"night:1", "ic:2"}) {
		t.Errorf("day 2 departures = %v", ids(got))
	}
	// a stop in the middle of a trip departs at its Dep, not its Arr
	ba := stationID(t, x, "P_BA")
	got = x.Departures(ba, mid1, mid1+86400)
	if !reflect.DeepEqual(ids(got), []string{"tram:1", "tram:1"}) || got[1].Time != mid1+8*3600+120 || got[1].Pos != 1 {
		t.Errorf("Bel-Air departures = %v %+v", ids(got), got)
	}
}

func TestStops_Search(t *testing.T) {
	x := NewStops(stopsSnap())
	search := func(q string) []string {
		out := []string{}
		for _, i := range x.Search(q, 10) {
			out = append(out, x.Station(i).Name)
		}
		return out
	}
	cases := []struct {
		q    string
		want []string
	}{
		// accents and case do not matter; rail stations come before the tram stop
		{"geneve", []string{"Genève", "Genève-Sécheron", "Genève, Bel-Air"}},
		{"GENÈVE", []string{"Genève", "Genève-Sécheron", "Genève, Bel-Air"}},
		{"zurich", []string{"Zürich HB"}},
		{"Zürich", []string{"Zürich HB"}},
		// a later word, and a piece of a word
		{"bel", []string{"Genève, Bel-Air"}},
		{"cheron", []string{"Genève-Sécheron"}},
		{"mairie lancy", []string{"Lancy, Mairie"}},
		// every word must match
		{"geneve hb", []string{}},
		// nothing found as typed: the words people add for "station" are left out or put the feed's way
		{"gare de zurich", []string{"Zürich HB"}},
		{"zürich hauptbahnhof", []string{"Zürich HB"}},
		{"bahnhof secheron", []string{"Genève-Sécheron"}},
		// then one slip per word is forgiven: a letter missing, added, wrong or swapped
		{"zurihc", []string{"Zürich HB"}},
		{"secheon", []string{"Genève-Sécheron"}},
		{"mairi lancey", []string{"Lancy, Mairie"}},
		// short words are too easy to hit by accident
		{"zur hx", []string{}},
		{"xyzzy", []string{}},
		{"", []string{}},
		{" ,- ", []string{}},
	}
	for _, c := range cases {
		if got := search(c.q); !reflect.DeepEqual(got, c.want) {
			t.Errorf("search %q = %v, want %v", c.q, got, c.want)
		}
	}
	if got := x.Search("geneve", 2); len(got) != 2 {
		t.Errorf("limit 2 gave %d", len(got))
	}
	// a name that starts with the query beats one that only contains it
	if got := search("se"); len(got) == 0 || got[0] != "Genève-Sécheron" {
		// "Sécheron" starts a word; nothing starts with "se" outright
		t.Errorf("search se = %v", got)
	}
}

func TestFold(t *testing.T) {
	cases := map[string]string{
		"Genève, gare Cornavin": "geneve gare cornavin",
		"Zürich HB":             "zurich hb",
		"St-Légier-Gare":        "st legier gare",
		"  Bâle  (SBB) ":        "bale sbb",
		"Fribourg/Freiburg":     "fribourg freiburg",
		"Straße":                "strasse",
		"Œuvre":                 "oeuvre",
	}
	for in, want := range cases {
		if got := Fold(in); got != want {
			t.Errorf("Fold(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestStops_Empty(t *testing.T) {
	x := NewStops(&timetable.Snapshot{})
	if x.Len() != 0 || len(x.Search("a", 5)) != 0 {
		t.Error("an empty snapshot has stations")
	}
	if ids, cut := x.InBox(Box{0, 0, 10, 10}, AllModes, 5); len(ids) != 0 || cut {
		t.Error("an empty snapshot has stations in a box")
	}
}
