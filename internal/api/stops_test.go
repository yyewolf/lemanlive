package api

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
)

func getJSON[T any](t *testing.T, h humatest.TestAPI, url string) T {
	t.Helper()
	rr := h.Get(url)
	if rr.Code != 200 {
		t.Fatalf("%s: %d %s", url, rr.Code, rr.Body)
	}
	var v T
	if err := json.Unmarshal(rr.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func stopNames(stops []StopDTO) map[string][]string {
	out := map[string][]string{}
	for _, s := range stops {
		out[s.Name] = s.Modes
	}
	return out
}

func TestStopsInBox(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	r := getJSON[StopsResponse](t, h, "/api/stops?bbox="+geneva+"&zoom=14")
	want := map[string][]string{
		"Genève, gare Cornavin": {"rail", "tram"},
		"Lancy-Pont-Rouge":      {"rail"},
		"Annemasse":             {"rail"},
		"Plainpalais":           {"tram"},
	}
	if got := stopNames(r.Stops); !reflect.DeepEqual(got, want) || r.Truncated {
		t.Errorf("zoom 14: %v truncated=%v", got, r.Truncated)
	}
	// busiest first, with the stable id and the station's place
	if s := r.Stops[0]; s.ID != "8501008" || s.Lon != 6.1424 || s.Lat != 46.2102 {
		t.Errorf("first stop = %+v, want Cornavin 8501008", s)
	}
	// a stop without a Didok number or parent keeps its own id
	for _, s := range r.Stops {
		if s.Name == "Plainpalais" && s.ID != "PLA" {
			t.Errorf("Plainpalais id %q", s.ID)
		}
	}

	// zoomed out: rail stations only, then nothing
	r = getJSON[StopsResponse](t, h, "/api/stops?bbox="+geneva+"&zoom=9")
	if got := stopNames(r.Stops); len(got) != 3 || got["Plainpalais"] != nil {
		t.Errorf("zoom 9: %v, want the three rail stations", got)
	}
	r = getJSON[StopsResponse](t, h, "/api/stops?bbox="+geneva+"&zoom=6")
	if r.Stops == nil || len(r.Stops) != 0 {
		t.Errorf("zoom 6: %v, want an empty list (not null)", r.Stops)
	}
	// a box elsewhere
	if r := getJSON[StopsResponse](t, h, "/api/stops?bbox=8,47,9,48&zoom=14"); len(r.Stops) != 0 {
		t.Errorf("Zurich box: %v", r.Stops)
	}
	if rr := h.Get("/api/stops?bbox=1,2,3&zoom=14"); rr.Code != 422 {
		t.Errorf("bad box: %d", rr.Code)
	}
}

func TestStopBoard(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	b := getJSON[StopBoard](t, h, "/api/stops/8501008")
	if b.ID != "8501008" || b.Name != "Genève, gare Cornavin" || !reflect.DeepEqual(b.Modes, []string{"rail", "tram"}) {
		t.Errorf("stop = %+v", b.StopDTO)
	}
	if b.Now != float64(at(8, 10).Unix()) {
		t.Errorf("now = %v", b.Now)
	}
	// 08:10: the 08:00 train has left; the trams of 10:00 to 10:20 are within four hours, the 23:50 train is not
	var ids []string
	for _, d := range b.Departures {
		ids = append(ids, d.Trip)
	}
	want := []string{"ch:20261202:t_tram_freq#0", "ch:20261202:t_tram_freq#1", "ch:20261202:t_tram_freq#2"}
	if !reflect.DeepEqual(ids, want) {
		t.Fatalf("departures = %v, want %v", ids, want)
	}
	d := b.Departures[0]
	wantD := Departure{
		Trip: "ch:20261202:t_tram_freq#0", Line: "12", Category: "T", Mode: "tram", Headsign: "Plainpalais",
		Operator: d.Operator, Platform: "3", Time: at(10, 0).Unix(),
	}
	if d != wantD || d.Operator == "" {
		t.Errorf("first departure = %+v, want %+v", d, wantD)
	}
}

func TestStopBoard_MiddleStopAndTerminus(t *testing.T) {
	h, _ := newAPI(t, at(8, 5), NoDelays{})
	b := getJSON[StopBoard](t, h, "/api/stops/8501009") // Lancy-Pont-Rouge
	if len(b.Departures) != 1 || b.Departures[0].Trip != "ch:20261202:t_rail" || b.Departures[0].Time != at(8, 10).Unix() {
		t.Errorf("Lancy departures = %+v", b.Departures)
	}
	// Annemasse: the train ends there, so nothing leaves; the list is empty, not null
	rr := h.Get("/api/stops/8501010")
	if rr.Code != 200 {
		t.Fatal(rr.Code)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(rr.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	if string(raw["departures"]) != "[]" {
		t.Errorf("Annemasse departures = %s, want []", raw["departures"])
	}
}

func TestStopBoard_AfterMidnight(t *testing.T) {
	// 00:10 on the 2nd: the night train of the 1st leaves Annemasse at 24:30
	now := time.Date(2026, 12, 2, 0, 10, 0, 0, zurich)
	h, _ := newAPI(t, now, NoDelays{})
	b := getJSON[StopBoard](t, h, "/api/stops/8501010")
	if len(b.Departures) != 1 || b.Departures[0].Trip != "ch:20261201:t_night" || b.Departures[0].Time != now.Unix()+20*60 {
		t.Errorf("Annemasse at 00:10 = %+v", b.Departures)
	}
}

func TestStopBoard_Delays(t *testing.T) {
	// the 08:00 train leaves 15 minutes late: at 08:10 it is still on the board, first
	late := fixedDelays{delays: [][2]int32{{0, 900}, {900, 900}, {900, 900}}}
	h, _ := newAPI(t, at(8, 10), late)
	b := getJSON[StopBoard](t, h, "/api/stops/8501008")
	if len(b.Departures) != 4 {
		t.Fatalf("%d departures, want the late train and three trams", len(b.Departures))
	}
	d := b.Departures[0]
	if d.Trip != "ch:20261202:t_rail" || d.Time != at(8, 0).Unix() || d.Delay != 900 || !d.Realtime || d.Cancelled {
		t.Errorf("late train = %+v", d)
	}
	// the trams have two stops: the three-stop delays do not fit them and are dropped
	if t1 := b.Departures[1]; t1.Realtime || t1.Delay != 0 {
		t.Errorf("tram = %+v, want no real-time", t1)
	}
	// once its late departure has passed it is gone
	h, _ = newAPI(t, at(8, 16), late)
	if b := getJSON[StopBoard](t, h, "/api/stops/8501008"); len(b.Departures) != 3 {
		t.Errorf("at 08:16: %+v", b.Departures)
	}
	// a cancelled trip stays, marked
	h, _ = newAPI(t, at(7, 50), fixedDelays{cancelled: true, force: true})
	b = getJSON[StopBoard](t, h, "/api/stops/8501008")
	if len(b.Departures) == 0 || !b.Departures[0].Cancelled {
		t.Errorf("cancelled = %+v", b.Departures)
	}
}

func TestStopBoard_Unknown(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	if rr := h.Get("/api/stops/nope"); rr.Code != 404 {
		t.Errorf("unknown stop: %d", rr.Code)
	}
}

func TestStopSearch(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	r := getJSON[StopSearchResponse](t, h, "/api/stops/search?q=geneve")
	if len(r.Stops) != 1 || r.Stops[0].ID != "8501008" || r.Stops[0].Name != "Genève, gare Cornavin" {
		t.Errorf("geneve = %+v", r.Stops)
	}
	// a later word, upper case; "Lancy-Pont-Rouge" has no "ann"
	r = getJSON[StopSearchResponse](t, h, "/api/stops/search?q=ANN")
	if len(r.Stops) != 1 || r.Stops[0].Name != "Annemasse" {
		t.Errorf("ANN = %+v", r.Stops)
	}
	r = getJSON[StopSearchResponse](t, h, "/api/stops/search?q=a&limit=2")
	if len(r.Stops) != 2 {
		t.Errorf("limit 2 = %+v", r.Stops)
	}
	r = getJSON[StopSearchResponse](t, h, "/api/stops/search?q=zzz")
	if r.Stops == nil || len(r.Stops) != 0 {
		t.Errorf("zzz = %+v, want an empty list (not null)", r.Stops)
	}
	if rr := h.Get("/api/stops/search"); rr.Code != 422 {
		t.Errorf("no q: %d", rr.Code)
	}
}

func TestTripStopListHasStopIDs(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	d := getJSON[TripDetail](t, h, "/api/trips/ch:20261202:t_tram_freq%230")
	if len(d.StopList) != 2 || d.StopList[0].ID != "8501008" || d.StopList[1].ID != "PLA" {
		t.Errorf("stop list = %+v", d.StopList)
	}
}
