package api

import (
	"cmp"
	"context"
	"math"
	"slices"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/index"
)

const (
	// maxStops caps a /api/stops answer; the busiest stations are kept. A
	// full answer is about 35 KB gzipped.
	maxStops = 1500
	// A departure board holds the next maxDepartures departures that leave
	// within departureHorizon. Trains already due are looked for up to
	// departureLookback back, so a late one stays on the board until it leaves.
	maxDepartures     = 20
	departureHorizon  = 4 * 3600
	departureLookback = 3600
	maxSearch         = 20
)

type stopsIn struct {
	BBox string  `query:"bbox" required:"true" doc:"minLon,minLat,maxLon,maxLat"`
	Zoom float64 `query:"zoom" minimum:"0" maximum:"22" default:"12" doc:"map zoom: rail stations from 8, tram, metro, boat and cable stops from 11, bus stops from 13"`
}

type stopsOut struct{ Body StopsResponse }

type stopIn struct {
	ID string `path:"id"`
}

type stopOut struct{ Body StopBoard }

type stopSearchIn struct {
	Q     string `query:"q" required:"true" minLength:"1" maxLength:"100" doc:"part of a stop name; case and accents do not matter"`
	Limit int    `query:"limit" minimum:"1" maximum:"20" default:"10"`
}

type stopSearchOut struct{ Body StopSearchResponse }

func stopDTO(s *index.Station) StopDTO {
	modes := make([]string, 0, 2)
	for m, name := range modeNames {
		if s.Modes.Has(gtfs.Mode(m)) {
			modes = append(modes, name)
		}
	}
	// 6 decimals are 0.1 m; the mean of the platforms has many more
	return StopDTO{ID: s.ID, Name: s.Name, Lon: math.Round(s.Lon*1e6) / 1e6, Lat: math.Round(s.Lat*1e6) / 1e6, Modes: modes}
}

func (a *API) listStops(_ context.Context, in *stopsIn) (*stopsOut, error) {
	box, err := index.ParseBox(in.BBox)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	st := a.st.Load()
	ids, truncated := st.stops.InBox(box, index.StopModesForZoom(in.Zoom), maxStops)
	resp := StopsResponse{Stops: make([]StopDTO, len(ids)), Truncated: truncated}
	for k, i := range ids {
		resp.Stops[k] = stopDTO(st.stops.Station(i))
	}
	return &stopsOut{resp}, nil
}

func (a *API) searchStops(_ context.Context, in *stopSearchIn) (*stopSearchOut, error) {
	st := a.st.Load()
	ids := st.stops.Search(in.Q, min(in.Limit, maxSearch))
	resp := StopSearchResponse{Stops: make([]StopDTO, len(ids))}
	for k, i := range ids {
		resp.Stops[k] = stopDTO(st.stops.Station(i))
	}
	return &stopSearchOut{resp}, nil
}

func (a *API) getStop(_ context.Context, in *stopIn) (*stopOut, error) {
	st := a.st.Load()
	i, found := st.stops.ByID(in.ID)
	if !found {
		return nil, huma.Error404NotFound("unknown stop")
	}
	now := a.clock()
	from := now.Unix()
	board := StopBoard{StopDTO: stopDTO(st.stops.Station(i)), Now: unixSeconds(now), Departures: []Departure{}}
	type row struct {
		Departure
		at int64 // expected departure
	}
	var rows []row
	for _, d := range st.stops.Departures(i, from-departureLookback, from+departureHorizon) {
		t := &st.snap.Trips[d.Trip]
		delays, cancelled := a.delaysFor(t)
		var delay int32
		if delays != nil {
			delay = delays[d.Pos][1]
		}
		at := d.Time + int64(delay)
		if at < from {
			continue // gone
		}
		headsign := t.Headsign
		if headsign == "" {
			headsign = st.snap.Stops[t.Stops[len(t.Stops)-1].Stop].Name
		}
		rows = append(rows, row{Departure{
			Trip: t.ID, Line: t.Line, Category: t.Category, Mode: modeName(t.Mode), Color: t.Color,
			Headsign: headsign, Operator: t.Operator, Platform: st.snap.Stops[t.Stops[d.Pos].Stop].Platform,
			Time: d.Time, Delay: delay, Realtime: delays != nil, Cancelled: cancelled,
		}, at})
	}
	// by the time they are expected to leave; the index gave scheduled order
	slices.SortStableFunc(rows, func(x, y row) int { return cmp.Compare(x.at, y.at) })
	for _, r := range rows[:min(len(rows), maxDepartures)] {
		board.Departures = append(board.Departures, r.Departure)
	}
	return &stopOut{board}, nil
}
