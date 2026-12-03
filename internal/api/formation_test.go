package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"

	"lemanlive/internal/formation"
	"lemanlive/internal/timetable"
)

// fakeFormations answers every lookup with j (or err) and records the last call.
type fakeFormations struct {
	j     *formation.Journey
	err   error
	calls int
	evu   string
	num   int
	day   time.Time
}

func (f *fakeFormations) Lookup(_ context.Context, evu string, number int, day time.Time) (*formation.Journey, error) {
	f.calls++
	f.evu, f.num, f.day = evu, number, day
	return f.j, f.err
}

// The mini feed's t_rail is SZU train 1 over GE (8501008), LPR (8501009) and
// ANN (8501010), 08:00, 08:10, 08:20. The locomotive leaves at LPR.
var szu = &formation.Journey{
	Stops: []int{8501008, 8501009, 8501010},
	Cars: []formation.Car{
		{Length: 26.8, Type: "Bt(2E)Fam", EVN: "1", Second: 59, From: 0, To: 2},
		{Length: 26.8, Type: "A(2E)", EVN: "2", First: 86, Restaurant: true, From: 0, To: 2},
		{Length: 18.5, Type: "Re460", EVN: "3", Closed: true, Traction: true, From: 0, To: 1},
	},
}

type reply struct {
	code   int
	body   string
	header http.Header
}

func getFormation(t *testing.T, now time.Time, f *fakeFormations, id string) reply {
	t.Helper()
	h, a := newAPI(t, now, NoDelays{})
	if f != nil {
		a.SetFormations(f)
	}
	rr := h.Get("/api/trips/" + id + "/formation")
	return reply{rr.Code, rr.Body.String(), rr.Header()}
}

func TestFormationEndpoint(t *testing.T) {
	f := &fakeFormations{j: szu}
	r := getFormation(t, at(8, 5), f, "ch:20261202:t_rail")
	if r.code != 200 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	if cc := r.header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
	var got FormationDTO
	if err := json.Unmarshal([]byte(r.body), &got); err != nil {
		t.Fatal(err)
	}
	want := []CarDTO{
		{Length: 26.8, Type: "Bt(2E)Fam", Second: 59},
		{Length: 26.8, Type: "A(2E)", First: 86, Restaurant: true},
		{Length: 18.5, Type: "Re460", Closed: true, Traction: true},
	}
	if got.Source != "SBB formation data" || got.Length != 72.1 || len(got.Cars) != 3 {
		t.Fatalf("got %+v", got)
	}
	for i := range want {
		if got.Cars[i] != want[i] {
			t.Errorf("car %d = %+v, want %+v", i, got.Cars[i], want[i])
		}
	}
	for _, name := range []string{`"cars"`, `"length"`, `"type"`, `"first"`, `"second"`, `"restaurant"`, `"closed"`, `"traction"`, `"source"`} {
		if !strings.Contains(r.body, name) {
			t.Errorf("no %s in %s", name, r.body)
		}
	}
	if f.evu != "SZU" || f.num != 1 {
		t.Errorf("asked for %s %d", f.evu, f.num)
	}
	// the locomotive leaves at LPR (08:10): this answer is good until then
	if want := at(8, 10).Unix(); got.ValidUntil != want {
		t.Errorf("validUntil = %d, want %d", got.ValidUntil, want)
	}
}

func TestFormationFollowsTheLeg(t *testing.T) {
	// 08:15 is between LPR and ANN: the locomotive left at LPR, and nothing changes after.
	r := getFormation(t, at(8, 15), &fakeFormations{j: szu}, "ch:20261202:t_rail")
	var got FormationDTO
	if r.code != 200 || json.Unmarshal([]byte(r.body), &got) != nil || len(got.Cars) != 2 || got.Length != 53.6 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	if got.ValidUntil != 0 || strings.Contains(r.body, "validUntil") {
		t.Errorf("validUntil set for a train that never changes again: %s", r.body)
	}
	// before the trip starts, the first leg's cars
	r = getFormation(t, at(7, 0), &fakeFormations{j: szu}, "ch:20261202:t_rail")
	if json.Unmarshal([]byte(r.body), &got); len(got.Cars) != 3 {
		t.Errorf("before departure: %s", r.body)
	}
	// a delay of 12 minutes keeps the train on the first leg at 08:15, and moves validUntil with it
	h, a := newAPI(t, at(8, 15), fixedDelays{delays: [][2]int32{{0, 0}, {720, 720}, {720, 720}}})
	a.SetFormations(&fakeFormations{j: szu})
	rr := h.Get("/api/trips/ch:20261202:t_rail/formation")
	got = FormationDTO{}
	if json.Unmarshal(rr.Body.Bytes(), &got); len(got.Cars) != 3 || got.ValidUntil != at(8, 22).Unix() {
		t.Errorf("delayed: %s", rr.Body)
	}
}

func TestFormationNoPortionChangeLeavesValidUntilOut(t *testing.T) {
	j := &formation.Journey{Stops: szu.Stops, Cars: szu.Cars[:2]}
	r := getFormation(t, at(8, 5), &fakeFormations{j: j}, "ch:20261202:t_rail")
	if r.code != 200 || strings.Contains(r.body, "validUntil") {
		t.Errorf("%d %s", r.code, r.body)
	}
}

func TestFormationNotAvailable(t *testing.T) {
	var many []formation.Car
	for i := range 21 {
		many = append(many, formation.Car{Type: "B", EVN: fmt.Sprint(i), Length: 20, From: 0, To: 3})
	}
	var long []formation.Car
	for i := range 17 {
		long = append(long, formation.Car{Type: "B", EVN: fmt.Sprint(i), Length: 26, From: 0, To: 3}) // 442 m
	}
	for _, c := range []struct {
		name string
		f    *fakeFormations
		id   string
	}{
		{"off", nil, "ch:20261202:t_rail"},
		{"tram", &fakeFormations{j: szu}, "ch:20261202:t_tram_freq%230"},
		{"unknown trip", &fakeFormations{j: szu}, "ch:20261202:nope"},
		{"not found upstream", &fakeFormations{err: formation.ErrNotFound}, "ch:20261202:t_rail"},
		{"nothing on the leg", &fakeFormations{j: &formation.Journey{Stops: szu.Stops, Cars: []formation.Car{{EVN: "x", Length: 20, From: 2, To: 3}}}}, "ch:20261202:t_rail"},
		{"no common stop", &fakeFormations{j: &formation.Journey{Stops: []int{1, 2}, Cars: szu.Cars}}, "ch:20261202:t_rail"},
		{"too many cars", &fakeFormations{j: &formation.Journey{Stops: szu.Stops, Cars: many}}, "ch:20261202:t_rail"},
		{"too long", &fakeFormations{j: &formation.Journey{Stops: szu.Stops, Cars: long}}, "ch:20261202:t_rail"},
	} {
		r := getFormation(t, at(8, 5), c.f, c.id)
		if r.code != 404 {
			t.Errorf("%s: %d, want 404", c.name, r.code)
		}
		if cc := r.header.Get("Cache-Control"); cc != "no-store" {
			t.Errorf("%s: Cache-Control = %q on the 404", c.name, cc)
		}
		if c.name == "tram" && c.f.calls != 0 {
			t.Errorf("the tram was looked up")
		}
	}
}

func TestFormationUnavailableIs503(t *testing.T) {
	for _, err := range []error{formation.ErrUnavailable, errors.New("boom")} {
		r := getFormation(t, at(8, 5), &fakeFormations{err: err}, "ch:20261202:t_rail")
		if r.code != 503 || r.header.Get("Retry-After") != "60" || r.header.Get("Cache-Control") != "no-store" {
			t.Errorf("%v: %d, Retry-After %q, Cache-Control %q", err, r.code, r.header.Get("Retry-After"), r.header.Get("Cache-Control"))
		}
	}
}

func TestFormationOnlyForTheSwissFeed(t *testing.T) {
	s := timetable.NewStore(t.TempDir())
	cfgs := []timetable.FeedConfig{{ID: "xx", Name: "Other", StaticURL: fixtureZip(t), Attribution: "x"}}
	if err := s.Rebuild(context.Background(), cfgs, at(12, 0)); err != nil {
		t.Fatal(err)
	}
	a := New(s, NoDelays{}, func() time.Time { return at(8, 5) })
	f := &fakeFormations{j: szu}
	a.SetFormations(f)
	_, h := humatest.New(t)
	a.Register(h)
	if rr := h.Get("/api/trips/xx:20261202:t_rail/formation"); rr.Code != 404 || f.calls != 0 {
		t.Errorf("%d, %d lookups", rr.Code, f.calls)
	}
}

func TestFormationUsesServiceDayOfTheTrip(t *testing.T) {
	// 00:30 on 2 December: the 23:50 train belongs to 1 December.
	// (t_night calls at GE, ANN, LPR)
	f := &fakeFormations{j: &formation.Journey{Stops: []int{8501008, 8501010, 8501009}, Cars: szu.Cars[:2]}}
	r := getFormation(t, at(0, 30), f, "ch:20261201:t_night")
	if r.code != 200 {
		t.Fatalf("%d %s", r.code, r.body)
	}
	if got := f.day.In(zurich).Format("2006-01-02"); got != "2026-12-01" || f.num != 2 {
		t.Errorf("asked for day %s train %d, want 2026-12-01 train 2", got, f.num)
	}
}

func TestFormationKeyNotInResponse(t *testing.T) {
	r := getFormation(t, at(8, 5), &fakeFormations{err: errors.New("Bearer secret-key")}, "ch:20261202:t_rail")
	if r.code != 503 || strings.Contains(r.body, "secret-key") {
		t.Errorf("%d %s", r.code, r.body)
	}
}
