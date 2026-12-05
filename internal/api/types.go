package api

import (
	"context"
	"time"

	"lemanlive/internal/formation"
)

// Delays is implemented by realtime.Store (Task 7).
type Delays interface {
	// For returns per-stop {arr, dep} delays in seconds for a trip id.
	For(tripID string) (delays [][2]int32, cancelled bool, ok bool)
	// FeedStatus reports the last good real-time response and whether real-time is enabled for the feed.
	FeedStatus(feed string) (lastOK time.Time, enabled bool)
}

// NoDelays is a Delays with no real-time data.
type NoDelays struct{}

func (NoDelays) For(string) ([][2]int32, bool, bool) { return nil, false, false }
func (NoDelays) FeedStatus(string) (time.Time, bool) { return time.Time{}, false }

type TripDTO struct {
	ID       string `json:"id"`
	Line     string `json:"line"`
	Category string `json:"category"`
	Mode     string `json:"mode"` // rail|tram|metro|bus|boat|funicular|cablecar
	Color    string `json:"color,omitempty"`
	Operator string `json:"operator"`
	Headsign string `json:"headsign"`
	// Path is the encoded polyline (precision 5). It is inline in a single-trip
	// response and in SSE "trip" events; a /api/trips list omits it and sets
	// PathRef instead. A client uses Path when it is non-empty, otherwise
	// the list's Paths[PathRef].
	Path string `json:"path,omitempty"`
	// PathRef indexes TripsResponse.Paths. Always present, so 0 is a valid
	// reference in a list; meaningless (0) when Path is inline.
	PathRef int          `json:"pathRef"`
	T0      int64        `json:"t0"`               // unix seconds of service-day midnight
	Stops   [][3]float64 `json:"stops"`            // per stop: arr, dep (s after t0, scheduled), dist (whole metres)
	Delays  [][2]int32   `json:"delays,omitempty"` // per stop: arr, dep delay (s)
	// Structs are the tunnels and bridges along the path: from, to (whole
	// metres along it, as stop distances), kind (1 tunnel, 2 bridge).
	Structs   [][3]float64 `json:"structs,omitempty"`
	Cancelled bool         `json:"cancelled,omitempty"`
}

// Formations is implemented by *formation.Client.
type Formations interface {
	// Lookup returns the whole journey of a train for a service day; see formation.Journey.OnLeg.
	Lookup(ctx context.Context, evu string, number int, day time.Time) (*formation.Journey, error)
}

// CarDTO is one car of a train formation.
type CarDTO struct {
	Length     float64 `json:"length"` // metres
	Type       string  `json:"type"`
	First      int     `json:"first"`  // seats in 1st class
	Second     int     `json:"second"` // seats in 2nd class
	Restaurant bool    `json:"restaurant"`
	Closed     bool    `json:"closed"`
	Traction   bool    `json:"traction"` // a locomotive or power car: no seats
}

// FormationDTO is the composition of a train on its current leg, front car first.
type FormationDTO struct {
	Cars   []CarDTO `json:"cars"`
	Length float64  `json:"length"` // metres, all cars
	Source string   `json:"source"`
	// ValidUntil (unix seconds) is when the set of cars changes at a later stop; absent when it never does.
	ValidUntil int64 `json:"validUntil,omitempty"`
}

type TripsResponse struct {
	Now float64 `json:"now"` // unix seconds, ms precision
	// Paths holds each distinct encoded polyline of Trips once; trips with the
	// same stop sequence refer to the same entry through TripDTO.PathRef.
	Paths []string  `json:"paths"`
	Trips []TripDTO `json:"trips"`
}

type StopDetail struct {
	ID       string `json:"id"` // the stop's station, as /api/stops/{id} takes it
	Name     string `json:"name"`
	Arr      int64  `json:"arr"` // scheduled, unix seconds
	Dep      int64  `json:"dep"`
	ArrDelay int32  `json:"arrDelay"`
	DepDelay int32  `json:"depDelay"`
}

type TripDetail struct {
	TripDTO
	StopList     []StopDetail `json:"stopList"`
	Position     *[2]float64  `json:"position,omitempty"` // [lon, lat]
	PositionNote string       `json:"positionNote"`
}

// StopDTO is a station: the platforms of one place under one name.
type StopDTO struct {
	// ID is stable between timetable versions where the feed has a Didok
	// number (the Swiss feed does), else it is the feed's own station or stop id.
	ID    string   `json:"id"`
	Name  string   `json:"name"`
	Lon   float64  `json:"lon"`
	Lat   float64  `json:"lat"`
	Modes []string `json:"modes"` // rail|tram|metro|bus|boat|funicular|cablecar, those that call here
}

type StopsResponse struct {
	Stops []StopDTO `json:"stops"` // busiest first
	// Truncated says the box held more stations than one answer carries.
	Truncated bool `json:"truncated"`
}

type StopSearchResponse struct {
	Stops []StopDTO `json:"stops"` // best match first
}

// Departure is one trip leaving a stop.
type Departure struct {
	Trip     string `json:"trip"` // trip id, as /api/trips/{id} takes it
	Line     string `json:"line"`
	Category string `json:"category"`
	Mode     string `json:"mode"`
	Color    string `json:"color,omitempty"`
	Headsign string `json:"headsign"`
	Operator string `json:"operator"`
	Platform string `json:"platform,omitempty"`
	Time     int64  `json:"time"`     // scheduled departure, unix seconds
	Delay    int32  `json:"delay"`    // departure delay (s); 0 without real-time data
	Realtime bool   `json:"realtime"` // the server has real-time data for this trip
	// Cancelled trips stay on the board so a rider sees that theirs does not run.
	Cancelled bool `json:"cancelled,omitempty"`
}

// StopBoard is a stop with what leaves it next, ordered by expected departure.
type StopBoard struct {
	StopDTO
	Now        float64     `json:"now"` // unix seconds, ms precision
	Departures []Departure `json:"departures"`
}

type FeedStatus struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Attribution string         `json:"attribution"`
	Version     string         `json:"version"`
	Built       time.Time      `json:"built"`
	Trips       int            `json:"trips"`
	Realtime    string         `json:"realtime"` // "live" | "stale" | "off"
	RealtimeAge float64        `json:"realtimeAge"`
	Skipped     map[string]int `json:"skipped"`
	// Geometry counts track-routing outcomes per leg (routed, no_match,
	// no_path, too_long, straight_mode) and distinct paths; absent without a router.
	Geometry map[string]int `json:"geometry,omitempty"`
	Error    string         `json:"error"`
}

type StatusResponse struct {
	Now   float64      `json:"now"`
	Feeds []FeedStatus `json:"feeds"`
	// Error is why the timetable is missing or stale, with URLs removed. It is
	// the only place a load failure shows up while no snapshot has any feed.
	Error string `json:"error"`
}

type DelayEvent struct {
	ID     string     `json:"id"`
	Delays [][2]int32 `json:"delays"`
}

type CancelEvent struct {
	ID string `json:"id"`
}

type TripEvent struct {
	Trip TripDTO `json:"trip"`
}

type StatusEvent struct {
	Feeds []FeedStatus `json:"feeds"`
}

type ClockEvent struct {
	Now float64 `json:"now"`
}

// TracksResponse is the track network in a box (/api/tracks).
type TracksResponse struct {
	Nodes []float64 `json:"nodes" doc:"lon and lat of each node in turn, 5 decimals as in the paths"`
	Edges []int     `json:"edges" doc:"four numbers per undirected edge: its two nodes (indexes into nodes, by pairs), its kinds (bits: 1 rail, 2 narrow gauge, 4 light rail, 8 tram, 16 metro, 32 funicular) and what carries it (0 the ground, 1 a tunnel, 2 a bridge)"`
}

// TrackTile is the tracks of one map tile (/api/tracks/{z}/{x}/{y}).
type TrackTile struct {
	Lines   []string `json:"lines" doc:"each run of track between junctions, simplified, as a precision-5 Google polyline"`
	Kinds   []int    `json:"kinds" doc:"per line its kinds (bits as in TracksResponse)"`
	Structs []int    `json:"structs" doc:"per line what carries it (0 the ground, 1 a tunnel, 2 a bridge)"`
}
