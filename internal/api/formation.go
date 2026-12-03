package api

import (
	"context"
	"math"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/formation"
	"lemanlive/internal/position"
	"lemanlive/internal/timetable"
)

const formationSource = "SBB formation data"

type formationOut struct {
	CacheControl string `header:"Cache-Control"`
	Body         FormationDTO
}

// getFormation answers 404 whenever there is nothing to show: the feature is
// off, the trip is not a mapped rail trip with a train number, or the service
// knows nothing about it (or is unreachable).
func (a *API) getFormation(ctx context.Context, in *tripIn) (*formationOut, error) {
	notFound := huma.Error404NotFound("no formation")
	st := a.st.Load()
	i, found := st.snap.ByID[in.ID]
	if !found {
		return nil, huma.Error404NotFound("unknown trip")
	}
	if a.forms == nil {
		return nil, notFound
	}
	t := &st.snap.Trips[i]
	evu, ok := formation.EVU(t.AgencyID, t.Mode)
	number, err := strconv.Atoi(t.Number)
	if !ok || err != nil || number <= 0 || len(t.Stops) < 2 {
		return nil, notFound
	}
	// The service day is the trip's own, not today's: a train that left before
	// midnight still belongs to yesterday's day.
	cars, err := a.forms.Lookup(ctx, evu, number, t.Day.Midnight(zurich))
	if err != nil {
		return nil, notFound
	}
	uics := make([]int, len(t.Stops))
	for k, s := range t.Stops {
		uics[k], _ = strconv.Atoi(strings.TrimSpace(st.snap.Stops[s.Stop].Didok))
	}
	cars = formation.OnLeg(cars, uics, a.currentLeg(t))
	if len(cars) == 0 {
		return nil, notFound
	}
	out := FormationDTO{Cars: make([]CarDTO, len(cars)), Source: formationSource}
	var length float64
	for k, c := range cars {
		out.Cars[k] = CarDTO{Length: c.Length, Type: c.Type, First: c.First, Second: c.Second, Restaurant: c.Restaurant, Closed: c.Closed}
		length += c.Length
	}
	out.Length = math.Round(length*10) / 10
	return &formationOut{CacheControl: "no-store", Body: out}, nil
}

// currentLeg is the index of the stop the train last left or is leaving next:
// it runs from stop leg to stop leg+1. It counts real-time delays, and is the
// first leg before the trip starts and the last after it ends.
func (a *API) currentLeg(t *timetable.Trip) int {
	delays, _ := a.delaysFor(t)
	if delays == nil {
		delays = make([][2]int32, len(t.Stops))
	}
	eff := position.Effective(scheduled(t), delays)
	now := unixSeconds(a.clock()) - float64(t.Day.Midnight(zurich).Unix())
	for k := 0; k+1 < len(eff); k++ {
		if now < float64(eff[k+1].Arr) {
			return k
		}
	}
	return len(eff) - 2
}
