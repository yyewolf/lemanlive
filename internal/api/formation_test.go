package api

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"lemanlive/internal/formation"
)

// fakeFormations answers every lookup with cars (or err) and records the last call.
type fakeFormations struct {
	cars  []formation.Car
	err   error
	calls int
	evu   string
	num   int
	day   time.Time
}

func (f *fakeFormations) Lookup(_ context.Context, evu string, number int, day time.Time) ([]formation.Car, error) {
	f.calls++
	f.evu, f.num, f.day = evu, number, day
	return f.cars, f.err
}

// The mini feed's t_rail is SZU train 1 over GE (8501008), LPR (8501009) and
// ANN (8501010), 08:00, 08:10, 08:20.
var szuCars = []formation.Car{
	{Length: 26.8, Type: "Bt(2E)Fam", Second: 59, FromUIC: 8501008, ToUIC: 8501010},
	{Length: 26.8, Type: "A(2E)", First: 86, Restaurant: true, FromUIC: 8501008, ToUIC: 8501010},
	{Length: 18.5, Type: "Re460", Closed: true, FromUIC: 8501008, ToUIC: 8501009}, // leaves at LPR
}

func getFormation(t *testing.T, now time.Time, f *fakeFormations, id string) (code int, body string, header string) {
	t.Helper()
	h, a := newAPI(t, now, NoDelays{})
	if f != nil {
		a.SetFormations(f)
	}
	rr := h.Get("/api/trips/" + id + "/formation")
	return rr.Code, rr.Body.String(), rr.Header().Get("Cache-Control")
}

func TestFormationEndpoint(t *testing.T) {
	f := &fakeFormations{cars: szuCars}
	code, body, cc := getFormation(t, at(8, 5), f, "ch:20261202:t_rail")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
	var got FormationDTO
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	want := FormationDTO{Source: "SBB formation data", Length: 72.1, Cars: []CarDTO{
		{Length: 26.8, Type: "Bt(2E)Fam", Second: 59},
		{Length: 26.8, Type: "A(2E)", First: 86, Restaurant: true},
		{Length: 18.5, Type: "Re460", Closed: true},
	}}
	if got.Source != want.Source || got.Length != want.Length || len(got.Cars) != 3 {
		t.Fatalf("got %+v", got)
	}
	for i := range want.Cars {
		if got.Cars[i] != want.Cars[i] {
			t.Errorf("car %d = %+v, want %+v", i, got.Cars[i], want.Cars[i])
		}
	}
	for _, name := range []string{`"cars"`, `"length"`, `"type"`, `"first"`, `"second"`, `"restaurant"`, `"closed"`, `"source"`} {
		if !strings.Contains(body, name) {
			t.Errorf("no %s in %s", name, body)
		}
	}
	if f.evu != "SZU" || f.num != 1 {
		t.Errorf("asked for %s %d", f.evu, f.num)
	}
}

func TestFormationFollowsTheLeg(t *testing.T) {
	// 08:15 is between LPR and ANN: the locomotive left at LPR.
	code, body, _ := getFormation(t, at(8, 15), &fakeFormations{cars: szuCars}, "ch:20261202:t_rail")
	var got FormationDTO
	if code != 200 || json.Unmarshal([]byte(body), &got) != nil || len(got.Cars) != 2 || got.Length != 53.6 {
		t.Fatalf("%d %s", code, body)
	}
	// before the trip starts, the first leg's cars
	_, body, _ = getFormation(t, at(7, 0), &fakeFormations{cars: szuCars}, "ch:20261202:t_rail")
	if json.Unmarshal([]byte(body), &got); len(got.Cars) != 3 {
		t.Errorf("before departure: %s", body)
	}
	// a delay of 12 minutes keeps the train on the first leg at 08:15
	h, a := newAPI(t, at(8, 15), fixedDelays{delays: [][2]int32{{0, 0}, {720, 720}, {720, 720}}})
	a.SetFormations(&fakeFormations{cars: szuCars})
	rr := h.Get("/api/trips/ch:20261202:t_rail/formation")
	if json.Unmarshal(rr.Body.Bytes(), &got); len(got.Cars) != 3 {
		t.Errorf("delayed: %s", rr.Body)
	}
}

func TestFormationNotAvailable(t *testing.T) {
	for _, c := range []struct {
		name string
		f    *fakeFormations
		id   string
	}{
		{"off", nil, "ch:20261202:t_rail"},
		{"tram", &fakeFormations{cars: szuCars}, "ch:20261202:t_tram_freq#0"},
		{"unknown trip", &fakeFormations{cars: szuCars}, "ch:20261202:nope"},
		{"not found upstream", &fakeFormations{err: formation.ErrNotFound}, "ch:20261202:t_rail"},
		{"upstream down", &fakeFormations{err: errors.New("boom")}, "ch:20261202:t_rail"},
		{"nothing on the leg", &fakeFormations{cars: []formation.Car{{FromUIC: 8501010, ToUIC: 8501011}}}, "ch:20261202:t_rail"},
	} {
		code, _, _ := getFormation(t, at(8, 5), c.f, c.id)
		if code != 404 {
			t.Errorf("%s: %d, want 404", c.name, code)
		}
		if c.f != nil && c.name == "tram" && c.f.calls != 0 {
			t.Errorf("the tram was looked up")
		}
	}
}

func TestFormationUsesServiceDayOfTheTrip(t *testing.T) {
	// 00:30 on 2 December: the 23:50 train belongs to 1 December.
	f := &fakeFormations{cars: szuCars}
	code, body, _ := getFormation(t, at(0, 30), f, "ch:20261201:t_night")
	if code != 200 {
		t.Fatalf("%d %s", code, body)
	}
	if got := f.day.In(zurich).Format("2006-01-02"); got != "2026-12-01" || f.num != 2 {
		t.Errorf("asked for day %s train %d, want 2026-12-01 train 2", got, f.num)
	}
}

func TestFormationKeyNotInResponse(t *testing.T) {
	code, body, _ := getFormation(t, at(8, 5), &fakeFormations{err: errors.New("Bearer secret-key")}, "ch:20261202:t_rail")
	if code != 404 || strings.Contains(body, "secret-key") {
		t.Errorf("%d %s", code, body)
	}
}
