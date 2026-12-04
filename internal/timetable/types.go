// Package timetable turns GTFS feeds into in-memory trips and snapshots.
package timetable

import (
	"sort"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
)

type Stop struct {
	ID, Name string
	Didok    string // UIC/Didok number, matches the real-time stop_id; may be empty
	Parent   string // parent_station: the station this platform belongs to; may be empty
	Platform string // platform_code, e.g. "7" or "A"; may be empty
	Lat, Lon float64
}

type StopTime struct {
	Stop     uint32  // index into Snapshot.Stops
	Arr, Dep int32   // seconds from service-day midnight
	Dist     float32 // metres along Path
}

// Trip is one run of a vehicle on one service day. Stops and Path are
// read-only and may be shared between trips of the same GTFS trip.
type Trip struct {
	ID         string // "<feed>:<day>:<gtfs trip_id>"
	Feed       string
	GTFSTripID string
	Day        gtfs.Day
	Line       string // route_short_name
	Category   string // route_desc, e.g. "IC", "S", "T"
	Headsign   string
	Operator   string // agency_name
	AgencyID   string // agency_id of the route
	Number     string // trip_short_name; the train number on rail, may be empty
	Color      string // "#rrggbb" from route_color, or "" (frontend picks by mode)
	Mode       gtfs.Mode
	Stops      []StopTime
	Path       [][2]float64 // [lon, lat]; routed polyline; every stop lies on it at StopTime.Dist
	// Structs are the tunnels and bridges along Path, in metres as StopTime.Dist;
	// shared, like Path, by the trips of one stop sequence. Nil on straight paths.
	Structs []railgraph.Span
	Start, End int64        // unix seconds, scheduled first Dep and last Arr
	BBox       [4]float64   // minLon, minLat, maxLon, maxLat
}

type FeedInfo struct {
	ID, Name, Attribution string
	Version               string // feed_info.feed_version
	Built                 time.Time
	Trips                 int
	Skipped               map[string]int // reason -> count
	Geometry              map[string]int // leg outcome -> count
}

type FeedData struct {
	Info  FeedInfo
	Stops []Stop
	Trips []Trip
	// Traces are the published line traces ApplyGeometry routes on; not kept
	// in the snapshot.
	Traces []Trace
}

type Snapshot struct {
	Built time.Time
	Feeds []FeedInfo
	Stops []Stop
	Trips []Trip
	ByID  map[string]int // trip id -> index
	// GraphID identifies the track graph and the line trace sources the paths
	// were routed with; "" for none.
	GraphID string
}

// Assemble merges feeds, re-indexing stops, sorting trips by Start.
func Assemble(feeds []*FeedData, now time.Time) *Snapshot {
	s := &Snapshot{Built: now}
	for _, f := range feeds {
		s.Feeds = append(s.Feeds, f.Info)
		offset := uint32(len(s.Stops))
		s.Stops = append(s.Stops, f.Stops...)
		shifted := make(map[*StopTime][]StopTime) // keeps shared Stops shared
		for _, t := range f.Trips {
			if offset != 0 && len(t.Stops) > 0 {
				key := &t.Stops[0]
				st, ok := shifted[key]
				if !ok {
					st = make([]StopTime, len(t.Stops))
					for i, x := range t.Stops {
						x.Stop += offset
						st[i] = x
					}
					shifted[key] = st
				}
				t.Stops = st
			}
			s.Trips = append(s.Trips, t)
		}
	}
	sort.SliceStable(s.Trips, func(i, j int) bool { return s.Trips[i].Start < s.Trips[j].Start })
	s.ByID = make(map[string]int, len(s.Trips))
	for i := range s.Trips {
		s.ByID[s.Trips[i].ID] = i
	}
	return s
}
