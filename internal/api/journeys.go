package api

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/journey"
	"lemanlive/internal/timetable"
)

// journeyAlternatives is how many later journeys follow the best one.
const journeyAlternatives = 2

// PlaceDTO is an end of a journey leg. ID is the stop id, absent for the origin.
type PlaceDTO struct {
	ID   string  `json:"id,omitempty"`
	Name string  `json:"name"`
	Lat  float64 `json:"lat"`
	Lon  float64 `json:"lon"`
}

// JourneyLegDTO is one walk or one ride. Times are scheduled, in unix seconds.
type JourneyLegDTO struct {
	Kind string   `json:"kind" enum:"walk,ride"`
	From PlaceDTO `json:"from"`
	To   PlaceDTO `json:"to"`
	Dep  int64    `json:"dep"`
	Arr  int64    `json:"arr"`
	// Walk legs: straight-line metres and walking seconds (0 on ride legs).
	Metres  int `json:"metres"`
	Seconds int `json:"seconds"`
	// Trip is set on ride legs only.
	Trip *LegTripDTO `json:"trip,omitempty"`
}

// LegTripDTO is the vehicle of a ride leg.
type LegTripDTO struct {
	ID       string `json:"id"`
	Line     string `json:"line"`
	Category string `json:"category"`
	Mode     string `json:"mode"` // as TripDTO.Mode
	Color    string `json:"color,omitempty"`
	Headsign string `json:"headsign"`
	Operator string `json:"operator"`
	// Board and Alight index the trip's stops as /api/trips/{id} lists them,
	// so the leg's part of the path can be cut out. Stops counts the calls
	// strictly between them.
	Board  int `json:"board"`
	Alight int `json:"alight"`
	Stops  int `json:"stops"`
	// Live delay in seconds when leaving the board stop and reaching the
	// alight stop; both absent when the trip has no real-time data. The plan
	// itself uses the timetable.
	DepDelay *int32 `json:"depDelay,omitempty"`
	ArrDelay *int32 `json:"arrDelay,omitempty"`
}

type JourneyDTO struct {
	Dep     int64           `json:"dep"`     // unix seconds, leaving the origin
	Arr     int64           `json:"arr"`     // unix seconds, at the destination
	Changes int             `json:"changes"` // vehicles used minus one; 0 for a walk
	Legs    []JourneyLegDTO `json:"legs"`
}

type JourneysResponse struct {
	Now  float64  `json:"now"` // unix seconds, ms precision
	At   int64    `json:"at"`  // the asked departure time, unix seconds
	From PlaceDTO `json:"from"`
	To   PlaceDTO `json:"to"`
	// Journeys holds the earliest arrival first, then later departures. It is
	// empty when the destination cannot be reached within 24 hours.
	Journeys []JourneyDTO `json:"journeys"`
}

type journeysIn struct {
	From string `query:"from" required:"true" doc:"origin as lat,lon" example:"46.2102,6.1424"`
	To   string `query:"to" required:"true" doc:"destination stop id; any platform of its station counts"`
	At   string `query:"at" doc:"earliest departure, RFC 3339; default now"`
}

type journeysOut struct{ Body JourneysResponse }

// initJourneys builds the planner's index and rebuilds it for each new snapshot.
func (a *API) initJourneys() {
	a.store.OnSwap(func(s *timetable.Snapshot) { a.jny.Store(journey.New(s, zurich)) })
	if a.jny.Load() == nil {
		a.jny.CompareAndSwap(nil, journey.New(a.store.Snapshot(), zurich))
	}
}

func (a *API) registerJourneys(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "plan-journeys", Method: http.MethodGet, Path: "/api/journeys",
		Summary: "Earliest-arrival journeys from a coordinate to a stop, on the timetable",
	}, a.planJourneys)
}

// destinationStops turns the public id of a destination into the planner's
// stops. A station id of the stops API (also the id of a stop merged into a
// rail station) answers every stop of that station, the rail platforms and
// the stops in front of them, the station's own platforms first: arriving at
// "Genève, gare Cornavin" is arriving at "Genève". Any other id, a single
// platform's for one, goes to the planner's own Resolve.
func destinationStops(ix *journey.Index, st *state, id string) []int32 {
	// The two indexes follow the store by separate hooks; station members are
	// stop numbers and only mean something in the snapshot they were built on.
	if n := len(st.snap.Stops); n > 0 && ix.Stop(0) == &st.snap.Stops[0] {
		if i, ok := st.stops.ByID(id); ok {
			return slices.Clone(st.stops.Members(i))
		}
	}
	return ix.Resolve(id)
}

func parseLatLon(s string) (lat, lon float64, err error) {
	a, b, ok := strings.Cut(s, ",")
	if !ok {
		return 0, 0, errors.New("from: want lat,lon")
	}
	lat, err1 := strconv.ParseFloat(strings.TrimSpace(a), 64)
	lon, err2 := strconv.ParseFloat(strings.TrimSpace(b), 64)
	if err1 != nil || err2 != nil || math.IsNaN(lat) || math.IsNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180 {
		return 0, 0, errors.New("from: want lat,lon in degrees")
	}
	return lat, lon, nil
}

func (a *API) planJourneys(_ context.Context, in *journeysIn) (*journeysOut, error) {
	lat, lon, err := parseLatLon(in.From)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	now := a.clock()
	at := now
	if in.At != "" {
		if at, err = time.Parse(time.RFC3339, in.At); err != nil {
			return nil, huma.Error422UnprocessableEntity("at: want an RFC 3339 time")
		}
	}
	ix := a.jny.Load()
	dest := destinationStops(ix, a.st.Load(), in.To)
	if dest == nil {
		return nil, huma.Error404NotFound("unknown stop")
	}
	resp := JourneysResponse{
		Now: unixSeconds(now), At: at.Unix(),
		From: PlaceDTO{Lat: lat, Lon: lon}, To: placeDTO(ix, journey.Place{Stop: dest[0]}),
		Journeys: []JourneyDTO{},
	}
	js, err := ix.Plan(lat, lon, dest, at, journey.Options{
		Alternatives: journeyAlternatives,
		Cancelled: func(t *timetable.Trip) bool {
			_, cancelled := a.delaysFor(t)
			return cancelled
		},
	})
	switch {
	case errors.Is(err, journey.ErrNoStopNear):
		return nil, huma.Error422UnprocessableEntity(
			fmt.Sprintf("from: no stop within %d km of the origin", journey.MaxAccessRadius/1000))
	case errors.Is(err, journey.ErrNoJourney):
		return &journeysOut{resp}, nil
	case err != nil:
		return nil, huma.Error500InternalServerError("journey planning failed")
	}
	for _, j := range js {
		dto := JourneyDTO{Dep: j.Dep, Arr: j.Arr, Changes: max(0, j.Rides-1), Legs: make([]JourneyLegDTO, len(j.Legs))}
		for i, l := range j.Legs {
			dto.Legs[i] = a.legDTO(ix, l)
		}
		resp.Journeys = append(resp.Journeys, dto)
	}
	return &journeysOut{resp}, nil
}

func placeDTO(ix *journey.Index, p journey.Place) PlaceDTO {
	if p.Stop < 0 {
		return PlaceDTO{Lat: p.Lat, Lon: p.Lon}
	}
	s := ix.Stop(p.Stop)
	return PlaceDTO{ID: s.ID, Name: s.Name, Lat: s.Lat, Lon: s.Lon}
}

func (a *API) legDTO(ix *journey.Index, l journey.Leg) JourneyLegDTO {
	dto := JourneyLegDTO{From: placeDTO(ix, l.From), To: placeDTO(ix, l.To), Dep: l.Dep, Arr: l.Arr}
	if l.Walk {
		dto.Kind, dto.Metres, dto.Seconds = "walk", l.Metres, l.Seconds
		return dto
	}
	t := ix.Trip(l.Trip)
	mode := "bus"
	if int(t.Mode) < len(modeNames) {
		mode = modeNames[t.Mode]
	}
	dto.Kind = "ride"
	dto.Trip = &LegTripDTO{
		ID: t.ID, Line: t.Line, Category: t.Category, Mode: mode, Color: t.Color,
		Headsign: t.Headsign, Operator: t.Operator,
		Board: l.Board, Alight: l.Alight, Stops: l.Alight - l.Board - 1,
	}
	if delays, _ := a.delaysFor(t); delays != nil {
		dep, arr := delays[l.Board][1], delays[l.Alight][0]
		dto.Trip.DepDelay, dto.Trip.ArrDelay = &dep, &arr
	}
	return dto
}
