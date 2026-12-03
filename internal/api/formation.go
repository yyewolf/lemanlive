package api

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/formation"
	"lemanlive/internal/position"
	"lemanlive/internal/timetable"
)

const (
	formationSource = "SBB formation data"
	swissFeed       = "ch" // the feed whose agency ids the EVU table is built from
)

type formationOut struct {
	CacheControl string `header:"Cache-Control"`
	Body         FormationDTO
}

// formationError answers with no-store on it too; the 503 asks the client to come back in a minute.
func formationError(err huma.StatusError, retryAfter string) error {
	h := http.Header{"Cache-Control": {"no-store"}}
	if retryAfter != "" {
		h.Set("Retry-After", retryAfter)
	}
	return huma.ErrorWithHeaders(err, h)
}

// getFormation answers 404 when there is nothing to show: the feature is off,
// the trip is not a Swiss rail trip with a mapped agency and a train number, or
// the service knows nothing about it. It answers 503 when the service could not
// be asked (budget spent, down, slow), so a client does not mistake that for "no data".
func (a *API) getFormation(ctx context.Context, in *tripIn) (*formationOut, error) {
	notFound := formationError(huma.Error404NotFound("no formation"), "")
	st := a.st.Load()
	i, found := st.snap.ByID[in.ID]
	if !found {
		return nil, formationError(huma.Error404NotFound("unknown trip"), "")
	}
	if a.forms == nil {
		return nil, notFound
	}
	t := &st.snap.Trips[i]
	evu, ok := formation.EVU(t.AgencyID, t.Mode)
	number, err := strconv.Atoi(t.Number)
	if t.Feed != swissFeed || !ok || err != nil || number <= 0 || len(t.Stops) < 2 {
		return nil, notFound
	}
	// The service day is the trip's own, not today's: a train that left before
	// midnight still belongs to yesterday's day.
	j, err := a.forms.Lookup(ctx, evu, number, t.Day.Midnight(zurich))
	switch {
	case errors.Is(err, formation.ErrNotFound):
		return nil, notFound
	case err != nil:
		return nil, formationError(huma.Error503ServiceUnavailable("formation service unavailable"), "60")
	}
	uics := make([]int, len(t.Stops))
	for k, s := range t.Stops {
		uics[k], _ = strconv.Atoi(strings.TrimSpace(st.snap.Stops[s.Stop].Didok))
	}
	eff := a.effectiveTimes(t)
	cars, changeAt, ok := j.OnLeg(uics, currentLeg(t, eff, a.clock()))
	if !ok || len(cars) == 0 {
		return nil, notFound
	}
	var length float64
	for _, c := range cars {
		length += c.Length
	}
	if length > formation.MaxLength || len(cars) > formation.MaxCars {
		slog.Warn("formation not plausible, not shown", "evu", evu, "train", number, "cars", len(cars), "metres", int(length))
		return nil, notFound
	}
	out := FormationDTO{Cars: make([]CarDTO, len(cars)), Source: formationSource, Length: math.Round(length*10) / 10}
	for k, c := range cars {
		out.Cars[k] = CarDTO{Length: c.Length, Type: c.Type, First: c.First, Second: c.Second, Restaurant: c.Restaurant, Closed: c.Closed, Traction: c.Traction}
	}
	if changeAt >= 0 {
		out.ValidUntil = t.Day.Midnight(zurich).Unix() + int64(eff[changeAt].Arr)
	}
	return &formationOut{CacheControl: "no-store", Body: out}, nil
}

// effectiveTimes are the trip's stop times with real-time delays applied.
func (a *API) effectiveTimes(t *timetable.Trip) []position.Timing {
	delays, _ := a.delaysFor(t)
	if delays == nil {
		delays = make([][2]int32, len(t.Stops))
	}
	return position.Effective(scheduled(t), delays)
}

// currentLeg is the index of the stop the train last left or is leaving next:
// it runs from stop leg to stop leg+1. It is the first leg before the trip
// starts and the last after it ends.
func currentLeg(t *timetable.Trip, eff []position.Timing, now time.Time) int {
	sec := unixSeconds(now) - float64(t.Day.Midnight(zurich).Unix())
	for k := 0; k+1 < len(eff); k++ {
		if sec < float64(eff[k+1].Arr) {
			return k
		}
	}
	return len(eff) - 2
}
