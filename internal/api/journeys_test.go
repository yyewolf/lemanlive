package api

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"
)

// a point about 30 m from the fixture's "Genève, gare Cornavin" stop
const nearCornavin = "46.2104,6.1426"

func getJourneys(t *testing.T, h humatest.TestAPI, query string) JourneysResponse {
	t.Helper()
	rr := h.Get("/api/journeys?" + query)
	if rr.Code != 200 {
		t.Fatalf("%s: %d %s", query, rr.Code, rr.Body)
	}
	var r JourneysResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestJourneyDirectRide(t *testing.T) {
	h, _ := newAPI(t, at(7, 50), NoDelays{})
	r := getJourneys(t, h, "from="+nearCornavin+"&to=ANN")
	if r.To.ID != "ANN" || r.To.Name != "Annemasse" || r.At != at(7, 50).Unix() || r.Now != float64(at(7, 50).Unix()) {
		t.Errorf("response head = %+v", r)
	}
	if len(r.Journeys) == 0 {
		t.Fatal("no journey")
	}
	j := r.Journeys[0]
	if j.Arr != at(8, 20).Unix() || j.Changes != 0 || len(j.Legs) != 2 {
		t.Fatalf("journey = %+v", j)
	}
	walk, ride := j.Legs[0], j.Legs[1]
	if walk.Kind != "walk" || walk.From.ID != "" || walk.To.ID != "GE" || walk.Metres < 15 || walk.Metres > 45 ||
		walk.Seconds <= 0 || walk.Arr != at(8, 0).Unix() || walk.Trip != nil {
		t.Errorf("walk = %+v", walk)
	}
	if j.Dep != walk.Dep || walk.Dep != walk.Arr-int64(walk.Seconds) {
		t.Errorf("journey leaves at %d, walk %d..%d", j.Dep, walk.Dep, walk.Arr)
	}
	if ride.Kind != "ride" || ride.From.Name != "Genève, gare Cornavin" || ride.To.ID != "ANN" ||
		ride.Dep != at(8, 0).Unix() || ride.Arr != at(8, 20).Unix() || ride.Trip == nil {
		t.Fatalf("ride = %+v", ride)
	}
	tr := ride.Trip
	if tr.ID != "ch:20261202:t_rail" || tr.Line != "S10" || tr.Mode != "rail" || tr.Headsign != "Annemasse" ||
		tr.Board != 0 || tr.Alight != 2 || tr.Stops != 1 || tr.DepDelay != nil || tr.ArrDelay != nil {
		t.Errorf("trip = %+v", tr)
	}
	// board 0 must be in the JSON: the client indexes the trip's stops with it
	if !strings.Contains(h.Get("/api/journeys?from="+nearCornavin+"&to=ANN").Body.String(), `"board":0`) {
		t.Error(`"board":0 missing from the JSON`)
	}
}

func TestJourneyAtAndAlternatives(t *testing.T) {
	h, _ := newAPI(t, at(7, 50), NoDelays{})
	q := url.Values{"from": {nearCornavin}, "to": {"PLA"}, "at": {at(9, 55).Format(time.RFC3339)}}
	r := getJourneys(t, h, q.Encode())
	if r.At != at(9, 55).Unix() {
		t.Errorf("at = %d", r.At)
	}
	// the tram runs every 10 minutes from 10:00
	if len(r.Journeys) != 3 {
		t.Fatalf("%d journeys, want the best and two later ones", len(r.Journeys))
	}
	for i, want := range []time.Time{at(10, 5), at(10, 15), at(10, 25)} {
		j := r.Journeys[i]
		if j.Arr != want.Unix() || j.Legs[len(j.Legs)-1].Trip.Mode != "tram" {
			t.Errorf("journey %d = %+v", i, j)
		}
	}
}

func TestJourneyDelays(t *testing.T) {
	d := fixedDelays{delays: [][2]int32{{0, 60}, {120, 120}, {180, 240}}}
	h, _ := newAPI(t, at(7, 50), d)
	r := getJourneys(t, h, "from="+nearCornavin+"&to=ANN")
	tr := r.Journeys[0].Legs[1].Trip
	if tr.DepDelay == nil || *tr.DepDelay != 60 || tr.ArrDelay == nil || *tr.ArrDelay != 180 {
		t.Errorf("delays = %v %v, want 60 and 180", tr.DepDelay, tr.ArrDelay)
	}
	// the plan stays on the timetable
	if r.Journeys[0].Arr != at(8, 20).Unix() {
		t.Errorf("arr = %d", r.Journeys[0].Arr)
	}
}

func TestJourneyAvoidsCancelledTrips(t *testing.T) {
	h, _ := newAPI(t, at(7, 50), fixedDelays{cancelled: true, force: true})
	r := getJourneys(t, h, "from="+nearCornavin+"&to=ANN")
	if len(r.Journeys) != 0 {
		t.Errorf("journeys on cancelled trips: %+v", r.Journeys)
	}
}

func TestJourneyNone(t *testing.T) {
	h, _ := newAPI(t, at(7, 50), NoDelays{})
	// from Plainpalais nothing leaves: the tram only ends there
	rr := h.Get("/api/journeys?from=46.1991,6.1420&to=ANN")
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), `"journeys":[]`) {
		t.Fatalf("%d %s", rr.Code, rr.Body)
	}
}

func TestJourneyErrors(t *testing.T) {
	h, _ := newAPI(t, at(7, 50), NoDelays{})
	for _, c := range []struct {
		query  string
		code   int
		detail string
	}{
		{"from=" + nearCornavin + "&to=NOPE", 404, "unknown stop"},
		{"from=47.5,8.5&to=ANN", 422, "no stop within 4 km"},
		{"from=here&to=ANN", 422, "from: want lat,lon"},
		{"from=95,6&to=ANN", 422, "from: want lat,lon"},
		{"from=" + nearCornavin + "&to=ANN&at=tomorrow", 422, "at: want an RFC 3339 time"},
		{"to=ANN", 422, ""},
		{"from=" + nearCornavin, 422, ""},
	} {
		rr := h.Get("/api/journeys?" + c.query)
		if rr.Code != c.code || !strings.Contains(rr.Body.String(), c.detail) {
			t.Errorf("%s: %d %s, want %d with %q", c.query, rr.Code, rr.Body, c.code, c.detail)
		}
	}
}

func TestJourneyIndexFollowsSnapshot(t *testing.T) {
	_, a := newAPI(t, at(7, 50), NoDelays{})
	before := a.jny.Load()
	if err := a.store.LoadCache(); err != nil { // swaps in the snapshot the rebuild cached
		t.Fatal(err)
	}
	if a.jny.Load() == before {
		t.Error("journey index was not rebuilt on a snapshot swap")
	}
}
