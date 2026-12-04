package api

import (
	"context"
	"log/slog"
	"math"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/index"
	"lemanlive/internal/position"
	"lemanlive/internal/timetable"
)

const windowSeconds = 600

var modeNames = [...]string{"rail", "tram", "metro", "bus", "boat", "funicular", "cablecar"}

type tripsIn struct {
	BBox string  `query:"bbox" required:"true" doc:"minLon,minLat,maxLon,maxLat"`
	Zoom float64 `query:"zoom" minimum:"0" maximum:"22" default:"12" doc:"map zoom, picks the level of detail"`
}

type tripsOut struct{ Body TripsResponse }

type tripIn struct {
	ID string `path:"id"`
}

type tripOut struct{ Body TripDetail }

func (a *API) listTrips(_ context.Context, in *tripsIn) (*tripsOut, error) {
	box, err := index.ParseBox(in.BBox)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	now := a.clock()
	st := a.st.Load()
	from := now.Unix()
	ids := st.idx.Query(box.Pad(0.2), from, from+windowSeconds, index.ModesForZoom(in.Zoom))
	resp := TripsResponse{Now: unixSeconds(now), Paths: []string{}, Trips: make([]TripDTO, 0, len(ids))}
	refs := make(map[pathKey]int)
	for _, i := range ids {
		t := &st.snap.Trips[i]
		delays, cancelled := a.delaysFor(t)
		// The index keeps a trip for an hour past its scheduled end, in case it
		// is late. One that is over is not sent: by its delayed end when it has
		// delays, else by its scheduled end. The client drops such a trip on its
		// first frame anyway, and ignores delays for a trip it does not hold, so
		// it sees the same trips; a late trip appears with the first response
		// after its delays arrived, as before.
		if delays != nil && effectiveEnd(t, delays) < from || delays == nil && t.End < from {
			continue
		}
		dto := tripBase(t)
		dto.Delays, dto.Cancelled = delays, cancelled
		k := pathKeyOf(t.Path)
		ref, seen := refs[k]
		if !seen {
			ref = len(resp.Paths)
			refs[k] = ref
			resp.Paths = append(resp.Paths, timetable.EncodePolyline(t.Path))
		}
		dto.PathRef = ref
		resp.Trips = append(resp.Trips, dto)
	}
	return &tripsOut{resp}, nil
}

func (a *API) getTrip(_ context.Context, in *tripIn) (*tripOut, error) {
	st := a.st.Load()
	i, found := st.snap.ByID[in.ID]
	if !found {
		return nil, huma.Error404NotFound("unknown trip")
	}
	t := &st.snap.Trips[i]
	now := a.clock()
	delays, cancelled := a.delaysFor(t)
	dto := toDTO(t)
	dto.Delays, dto.Cancelled = delays, cancelled
	t0 := dto.T0
	d := TripDetail{TripDTO: dto, PositionNote: "estimated position", StopList: make([]StopDetail, len(t.Stops))}
	for k, s := range t.Stops {
		sd := StopDetail{ID: st.stops.Station(st.stops.Of(s.Stop)).ID, Name: st.snap.Stops[s.Stop].Name, Arr: t0 + int64(s.Arr), Dep: t0 + int64(s.Dep)}
		if delays != nil {
			sd.ArrDelay, sd.DepDelay = delays[k][0], delays[k][1]
		}
		d.StopList[k] = sd
	}
	if delays == nil {
		delays = make([][2]int32, len(t.Stops))
	}
	profile := position.ProfileOf(t.Mode)
	moving := position.Motion(position.Effective(scheduled(t), delays), profile)
	if dist, running := position.DistanceAt(moving, unixSeconds(now)-float64(t0), profile.Accel); running {
		d.Position = pointAt(t, dist)
	}
	return &tripOut{d}, nil
}

// delaysFor returns the trip's delays and cancellation. Cancellation is kept
// even when the delay array is absent; an array of the wrong length is dropped.
func (a *API) delaysFor(t *timetable.Trip) (delays [][2]int32, cancelled bool) {
	d, cancelled, ok := a.delays.For(t.ID)
	if !ok {
		return nil, false
	}
	if len(d) != len(t.Stops) {
		if len(d) > 0 {
			slog.Warn("ignoring delays with wrong length", "trip", t.ID, "got", len(d), "want", len(t.Stops))
		}
		d = nil
	}
	return d, cancelled
}

func scheduled(t *timetable.Trip) []position.Timing {
	out := make([]position.Timing, len(t.Stops))
	for i, s := range t.Stops {
		out[i] = position.Timing{Arr: s.Arr, Dep: s.Dep, Dist: float64(s.Dist)}
	}
	return out
}

// effectiveEnd is the unix time of the last arrival with delays applied.
func effectiveEnd(t *timetable.Trip, delays [][2]int32) int64 {
	eff := position.Effective(scheduled(t), delays)
	return t.Day.Midnight(zurich).Unix() + int64(eff[len(eff)-1].Arr)
}

// pointAt interpolates [lon, lat] at dist metres along the trip's path.
func pointAt(t *timetable.Trip, dist float64) *[2]float64 {
	n := min(len(t.Path), len(t.Stops))
	if n == 0 {
		return nil
	}
	for i := 0; i+1 < n; i++ {
		d0, d1 := float64(t.Stops[i].Dist), float64(t.Stops[i+1].Dist)
		if dist <= d1 || i+2 == n {
			f := 0.0
			if d1 > d0 {
				f = math.Min(1, math.Max(0, (dist-d0)/(d1-d0)))
			}
			a, b := t.Path[i], t.Path[i+1]
			return &[2]float64{a[0] + f*(b[0]-a[0]), a[1] + f*(b[1]-a[1])}
		}
	}
	p := t.Path[0]
	return &p
}

// pathKey identifies a Path slice by its backing array: trips with the same stop
// sequence share one slice (and snapshot caches keep it shared), so the
// polyline is encoded and sent once for all of them.
type pathKey struct {
	first *[2]float64
	n     int
}

func pathKeyOf(p [][2]float64) pathKey {
	if len(p) == 0 {
		return pathKey{}
	}
	return pathKey{&p[0], len(p)}
}

func modeName(m gtfs.Mode) string {
	if int(m) < len(modeNames) {
		return modeNames[m]
	}
	return "bus"
}

// toDTO is the trip with its path inline (single-trip detail, SSE events).
func toDTO(t *timetable.Trip) TripDTO {
	dto := tripBase(t)
	dto.Path = timetable.EncodePolyline(t.Path)
	return dto
}

// tripBase is the trip without its path. Stop distances are rounded to whole
// metres: at most 0.5 m off, and 1 byte or 2 fewer per stop than a float.
func tripBase(t *timetable.Trip) TripDTO {
	t0 := t.Day.Midnight(zurich)
	stops := make([][3]float64, len(t.Stops))
	for i, s := range t.Stops {
		stops[i] = [3]float64{float64(s.Arr), float64(s.Dep), math.Round(float64(s.Dist))}
	}
	var structs [][3]float64
	for _, s := range t.Structs {
		structs = append(structs, [3]float64{math.Round(float64(s.From)), math.Round(float64(s.To)), float64(s.Kind)})
	}
	return TripDTO{
		ID: t.ID, Line: t.Line, Category: t.Category, Mode: modeName(t.Mode), Color: t.Color,
		Operator: t.Operator, Headsign: t.Headsign,
		T0: t0.Unix(), Stops: stops, Structs: structs,
	}
}
