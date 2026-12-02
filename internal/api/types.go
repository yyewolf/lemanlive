package api

import "time"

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
	ID        string       `json:"id"`
	Line      string       `json:"line"`
	Category  string       `json:"category"`
	Mode      string       `json:"mode"` // rail|tram|metro|bus|boat|funicular|cablecar
	Color     string       `json:"color,omitempty"`
	Operator  string       `json:"operator"`
	Headsign  string       `json:"headsign"`
	Path      string       `json:"path"`             // encoded polyline, precision 5
	T0        int64        `json:"t0"`               // unix seconds of service-day midnight
	Stops     [][3]float64 `json:"stops"`            // per stop: arr, dep (s after t0, scheduled), dist (m)
	Delays    [][2]int32   `json:"delays,omitempty"` // per stop: arr, dep delay (s)
	Cancelled bool         `json:"cancelled,omitempty"`
}

type TripsResponse struct {
	Now   float64   `json:"now"` // unix seconds, ms precision
	Trips []TripDTO `json:"trips"`
}

type StopDetail struct {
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
	Error       string         `json:"error"`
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
