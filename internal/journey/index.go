// Package journey plans passenger journeys over a timetable snapshot: from a
// coordinate, on foot to nearby stops, by one or more vehicles with changes,
// to a destination station, arriving as early as possible.
//
// # Algorithm
//
// The planner is RAPTOR (Delling, Pajor, Werneck: "Round-Based Public Transit
// Routing"). Round k finds the earliest arrival at every stop using exactly k
// vehicles, by scanning each route that touches a stop improved in round k-1.
//
// RAPTOR was chosen over the Connection Scan Algorithm for three reasons:
//
//   - Memory. CSA needs every connection (one hop of one trip between two
//     stops) in one array sorted by departure: about 10 million of them for
//     three service days of the Swiss feed, 20 bytes each. RAPTOR only needs
//     to know which trips run the same stop sequence and reads the times from
//     the snapshot's own stop lists, so its index is a few integers per trip
//     and per pattern stop.
//   - It gives the number of changes for free: the rounds are the vehicles
//     used, so "fewest changes among equal arrivals" needs no extra criterion.
//   - A query only looks at routes near stops it has reached, instead of every
//     connection of the country after the departure time.
//
// # Model
//
// A route is a set of trips that call at the same stops in the same order and
// never overtake one another, sorted by departure. Trips of one stop sequence
// that do overtake (an express and a stopping train with the same calls) are
// put in separate routes, because the scan relies on "a later trip is later
// at every stop".
//
// Times are int32 seconds after the midnight of the earliest service day in
// the snapshot. A trip's times are relative to its own service day, so each
// route entry carries that day's offset: a 24:10 call of yesterday's night bus
// and a 00:10 call of today's first bus compare correctly, and the 23 or 25
// hour days of a clock change are handled because the offsets come from real
// service-day midnights.
//
// Walking: a transfer between two stops takes MinChange plus the walking time
// (also MinChange at one and the same stop). Stops within FootpathRadius of one
// another are connected, and so are all platforms of one station however far
// apart. Walking time is the straight-line distance times Detour at WalkSpeed.
// The walk from the origin and the walk to the destination have no change
// time added.
//
// The plan uses the scheduled times. Live delays are not planned with: they
// break the "never overtake" order the scan relies on and would need the
// index rebuilt on every delay message. The caller attaches the current delay
// to each ridden leg instead, and can name cancelled trips to be avoided.
package journey

import (
	"hash/maphash"
	"math"
	"slices"
	"sort"
	"sync"
	"time"
	"unsafe"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

const (
	// WalkSpeed is the walking speed in metres per second.
	WalkSpeed = 1.2
	// Detour scales a straight-line distance to a walked one.
	Detour = 1.3
	// FootpathRadius is how far apart, in straight-line metres, two stops may
	// be for a change on foot between them, and how far from the destination a
	// journey may end.
	FootpathRadius = 400
	// AccessRadius is how far from the origin, in straight-line metres, the
	// first stop may be. When no stop is that close it is doubled, up to
	// MaxAccessRadius.
	AccessRadius    = 1000
	MaxAccessRadius = 4000
	// DirectWalkRadius is how far the destination may be for a journey made
	// only on foot to be considered.
	DirectWalkRadius = 2000
	// MinChange is the least time in seconds between getting off one vehicle
	// and boarding the next, on top of any walking.
	MinChange = 120
	// MaxRides is the most vehicles one journey uses.
	MaxRides = 8
	// Horizon is how long after the asked time, in seconds, a journey may arrive.
	Horizon = 24 * 3600
)

// tripRef is one trip of a route.
type tripRef struct {
	trip int32 // index into Snapshot.Trips
	base int32 // the trip's service-day midnight, seconds after Index.epoch
}

// stopRoute says that a route calls at a stop, and where in its sequence.
type stopRoute struct{ route, pos int32 }

// footpath is a walk from one stop to another; secs is the walking time alone.
type footpath struct{ to, secs int32 }

// Index is the per-snapshot data the planner needs, in flat slices (offsets
// into shared arrays, no per-trip allocations). It refers to the snapshot's
// trips and stops and copies no stop times. Safe for concurrent queries.
type Index struct {
	snap  *timetable.Snapshot
	loc   *time.Location
	epoch int64 // unix seconds of the earliest service-day midnight

	// Route r calls at routeStops[routeStopOff[r]:routeStopOff[r+1]] and is
	// run by routeTrips[routeTripOff[r]:routeTripOff[r+1]], earliest first.
	routeStopOff []int32
	routeStops   []int32
	routeTripOff []int32
	routeTrips   []tripRef

	// Stop s is served by stopRoutes[stopRouteOff[s]:stopRouteOff[s+1]].
	stopRouteOff []int32
	stopRoutes   []stopRoute

	// Walks from stop s are foot[footOff[s]:footOff[s+1]].
	footOff []int32
	foot    []footpath

	tripRoute []int32 // trip -> its route

	// Stops of one station (same Didok number) are consecutive in
	// stationStops; station[s] is the group of stop s.
	station      []int32
	stationOff   []int32
	stationStops []int32

	byID    []int32 // stops sorted by ID
	byDidok []int32 // one stop per station that has a number, sorted by it

	grid grid
	pool sync.Pool // *scratch
}

// New builds the index of snap. loc is the timezone of the feed's service days.
func New(snap *timetable.Snapshot, loc *time.Location) *Index {
	ix := &Index{snap: snap, loc: loc}
	ix.buildRoutes()
	ix.buildStations()
	ix.grid = newGrid(snap.Stops)
	ix.buildFootpaths()
	n := len(snap.Stops)
	ix.byID = make([]int32, n)
	for i := range ix.byID {
		ix.byID[i] = int32(i)
	}
	slices.SortFunc(ix.byID, func(a, b int32) int {
		if c := cmpString(snap.Stops[a].ID, snap.Stops[b].ID); c != 0 {
			return c
		}
		return int(a - b)
	})
	return ix
}

func cmpString(a, b string) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// Stats describes the size of an index.
type Stats struct {
	Stops, Routes, RouteStops, Trips, Footpaths int
	Bytes                                       int // memory held by the index, the snapshot excluded
}

func (ix *Index) Stats() Stats {
	size := func(n int, elem uintptr) int { return n * int(elem) }
	b := size(cap(ix.routeStopOff), 4) + size(cap(ix.routeStops), 4) +
		size(cap(ix.routeTripOff), 4) + size(cap(ix.routeTrips), unsafe.Sizeof(tripRef{})) +
		size(cap(ix.stopRouteOff), 4) + size(cap(ix.stopRoutes), unsafe.Sizeof(stopRoute{})) +
		size(cap(ix.footOff), 4) + size(cap(ix.foot), unsafe.Sizeof(footpath{})) +
		size(cap(ix.tripRoute), 4) + size(cap(ix.station), 4) + size(cap(ix.stationOff), 4) +
		size(cap(ix.stationStops), 4) + size(cap(ix.byID), 4) + size(cap(ix.byDidok), 4) +
		ix.grid.bytes()
	return Stats{
		Stops: len(ix.snap.Stops), Routes: len(ix.routeTripOff) - 1, RouteStops: len(ix.routeStops),
		Trips: len(ix.routeTrips), Footpaths: len(ix.foot), Bytes: b,
	}
}

// Stop returns the snapshot's stop with index s.
func (ix *Index) Stop(s int32) *timetable.Stop { return &ix.snap.Stops[s] }

// Trip returns the snapshot's trip with index t.
func (ix *Index) Trip(t int) *timetable.Trip { return &ix.snap.Trips[t] }

// Resolve turns the id of a destination into the stops that count as
// "arrived": every platform of the station that stop belongs to, the named
// stop first. id is a timetable.Stop.ID, a station (Didok) number, or failing
// both a parent_station id: the three shapes a station id of the stops API
// takes. It returns nil for an unknown id.
//
// This is the only place that knows how a public stop id maps to stops.
func (ix *Index) Resolve(id string) []int32 {
	stops := ix.snap.Stops
	s := int32(-1)
	if i, ok := sort.Find(len(ix.byID), func(i int) int { return cmpString(id, stops[ix.byID[i]].ID) }); ok {
		s = ix.byID[i]
	} else if i, ok := sort.Find(len(ix.byDidok), func(i int) int { return cmpString(id, stops[ix.byDidok[i]].Didok) }); ok && id != "" {
		s = ix.byDidok[i]
	}
	if s < 0 {
		return ix.childrenOf(id)
	}
	out := []int32{s}
	for _, m := range ix.stationOf(s) {
		if m != s {
			out = append(out, m)
		}
	}
	return out
}

// childrenOf returns the stops whose parent_station is id: how the stops API
// names a station that has no station number. A scan, since such ids are rare
// and one pass over the stops costs far less than a search.
func (ix *Index) childrenOf(id string) []int32 {
	if id == "" {
		return nil
	}
	var out []int32
	for i := range ix.snap.Stops {
		if ix.snap.Stops[i].Parent == id {
			out = append(out, int32(i))
		}
	}
	return out
}

// stationOf returns every stop of the station of s, s included.
func (ix *Index) stationOf(s int32) []int32 {
	g := ix.station[s]
	return ix.stationStops[ix.stationOff[g]:ix.stationOff[g+1]]
}

func (ix *Index) point(s int32) geo.Point {
	st := &ix.snap.Stops[s]
	return geo.Point{st.Lon, st.Lat}
}

// walkSecs is the time to walk a straight-line distance of metres.
func walkSecs(metres float64) int32 {
	return int32(math.Ceil(metres * Detour / WalkSpeed))
}

// base returns the service-day midnight of d in seconds after the epoch.
func (ix *Index) base(d gtfs.Day) int32 {
	return int32(d.Midnight(ix.loc).Unix() - ix.epoch)
}

func (ix *Index) buildRoutes() {
	trips := ix.snap.Trips
	ix.tripRoute = make([]int32, len(trips))
	ix.stopRouteOff = make([]int32, len(ix.snap.Stops)+1)
	ix.routeStopOff, ix.routeTripOff = []int32{0}, []int32{0}
	if len(trips) == 0 {
		return
	}

	bases := map[gtfs.Day]int64{}
	first := int64(math.MaxInt64)
	for i := range trips {
		d := trips[i].Day
		if _, ok := bases[d]; !ok {
			bases[d] = d.Midnight(ix.loc).Unix()
			first = min(first, bases[d])
		}
	}
	ix.epoch = first

	// Trips of one GTFS trip on several days share one Stops slice, so the
	// stop sequence of each distinct slice is hashed once.
	type listKey struct {
		p *timetable.StopTime
		n int
	}
	var (
		seed      = maphash.MakeSeed()
		listPat   = map[listKey]int32{}
		byHash    = map[uint64][]int32{} // hash of a stop sequence -> patterns
		patStops  [][]timetable.StopTime // one stop list per pattern
		patOfTrip = make([]int32, len(trips))
		patCount  []int32
	)
	sameStops := func(a, b []timetable.StopTime) bool {
		if len(a) != len(b) {
			return false
		}
		for i := range a {
			if a[i].Stop != b[i].Stop {
				return false
			}
		}
		return true
	}
	for i := range trips {
		st := trips[i].Stops
		if len(st) < 2 {
			patOfTrip[i] = -1
			continue
		}
		k := listKey{&st[0], len(st)}
		p, ok := listPat[k]
		if !ok {
			var h maphash.Hash
			h.SetSeed(seed)
			for _, s := range st {
				h.Write([]byte{byte(s.Stop), byte(s.Stop >> 8), byte(s.Stop >> 16), byte(s.Stop >> 24)})
			}
			sum := h.Sum64()
			p = -1
			for _, c := range byHash[sum] {
				if sameStops(patStops[c], st) {
					p = c
					break
				}
			}
			if p < 0 {
				p = int32(len(patStops))
				patStops = append(patStops, st)
				patCount = append(patCount, 0)
				byHash[sum] = append(byHash[sum], p)
			}
			listPat[k] = p
		}
		patOfTrip[i] = p
		patCount[p]++
	}
	listPat, byHash = nil, nil

	// Group the trips by pattern.
	patOff := make([]int32, len(patStops)+1)
	for p, c := range patCount {
		patOff[p+1] = patOff[p] + c
	}
	members := make([]tripRef, patOff[len(patStops)])
	fill := slices.Clone(patOff[:len(patStops)])
	for i := range trips {
		if p := patOfTrip[i]; p >= 0 {
			members[fill[p]] = tripRef{int32(i), int32(bases[trips[i].Day] - ix.epoch)}
			fill[p]++
		}
	}
	patOfTrip, fill = nil, nil

	// Split each pattern into routes whose trips never overtake one another:
	// each trip, earliest first, joins the first route whose last trip it does
	// not pass at any stop.
	dep0 := func(r tripRef) int32 { return r.base + trips[r.trip].Stops[0].Dep }
	follows := func(a, b tripRef) bool { // b is nowhere before a
		sa, sb := trips[a.trip].Stops, trips[b.trip].Stops
		d := b.base - a.base
		for i := range sa {
			if sb[i].Arr+d < sa[i].Arr || sb[i].Dep+d < sa[i].Dep {
				return false
			}
		}
		return true
	}
	ix.routeTrips = make([]tripRef, 0, len(members))
	var open [][]tripRef // routes of the pattern being split
	for p := range patStops {
		m := members[patOff[p]:patOff[p+1]]
		slices.SortFunc(m, func(a, b tripRef) int {
			if c := int(dep0(a)) - int(dep0(b)); c != 0 {
				return c
			}
			return int(a.trip - b.trip)
		})
		open = open[:0]
		for _, tr := range m {
			placed := false
			for i := range open {
				if follows(open[i][len(open[i])-1], tr) {
					open[i] = append(open[i], tr)
					placed = true
					break
				}
			}
			if !placed {
				open = append(open, []tripRef{tr})
			}
		}
		for _, rt := range open {
			r := int32(len(ix.routeTripOff) - 1)
			for _, tr := range rt {
				ix.tripRoute[tr.trip] = r
			}
			ix.routeTrips = append(ix.routeTrips, rt...)
			ix.routeTripOff = append(ix.routeTripOff, int32(len(ix.routeTrips)))
			for _, s := range patStops[p] {
				ix.routeStops = append(ix.routeStops, int32(s.Stop))
				ix.stopRouteOff[s.Stop+1]++
			}
			ix.routeStopOff = append(ix.routeStopOff, int32(len(ix.routeStops)))
		}
	}
	ix.routeStops = slices.Clip(ix.routeStops)
	ix.routeStopOff = slices.Clip(ix.routeStopOff)
	ix.routeTripOff = slices.Clip(ix.routeTripOff)

	for s := range ix.snap.Stops {
		ix.stopRouteOff[s+1] += ix.stopRouteOff[s]
	}
	ix.stopRoutes = make([]stopRoute, len(ix.routeStops))
	next := slices.Clone(ix.stopRouteOff[:len(ix.snap.Stops)])
	for r := 0; r+1 < len(ix.routeStopOff); r++ {
		for i := ix.routeStopOff[r]; i < ix.routeStopOff[r+1]; i++ {
			s := ix.routeStops[i]
			ix.stopRoutes[next[s]] = stopRoute{int32(r), i - ix.routeStopOff[r]}
			next[s]++
		}
	}
}

// buildStations groups the stops that share a Didok number; a stop without one
// is a station of its own.
func (ix *Index) buildStations() {
	stops := ix.snap.Stops
	ix.station = make([]int32, len(stops))
	groups := map[string]int32{}
	var counts []int32
	for i := range stops {
		g, ok := int32(len(counts)), false
		if d := stops[i].Didok; d != "" {
			if g, ok = groups[d]; !ok {
				g = int32(len(counts))
				groups[d] = g
				ix.byDidok = append(ix.byDidok, int32(i))
			}
		}
		if !ok {
			counts = append(counts, 0)
		}
		counts[g]++
		ix.station[i] = g
	}
	ix.stationOff = make([]int32, len(counts)+1)
	for g, c := range counts {
		ix.stationOff[g+1] = ix.stationOff[g] + c
	}
	ix.stationStops = make([]int32, len(stops))
	next := slices.Clone(ix.stationOff[:len(counts)])
	for i := range stops {
		g := ix.station[i]
		ix.stationStops[next[g]] = int32(i)
		next[g]++
	}
	slices.SortFunc(ix.byDidok, func(a, b int32) int { return cmpString(stops[a].Didok, stops[b].Didok) })
	ix.byDidok = slices.Clip(ix.byDidok)
}

// buildFootpaths connects each stop to the stops within FootpathRadius and to
// the other platforms of its station.
func (ix *Index) buildFootpaths() {
	n := len(ix.snap.Stops)
	ix.footOff = make([]int32, n+1)
	var near []neighbour
	for s := int32(0); s < int32(n); s++ {
		p := ix.point(s)
		near = ix.grid.within(near[:0], p, FootpathRadius)
		for _, nb := range near {
			if nb.stop != s {
				ix.foot = append(ix.foot, footpath{nb.stop, walkSecs(nb.metres)})
			}
		}
		for _, m := range ix.stationOf(s) {
			if m == s {
				continue
			}
			if d := geo.Haversine(p, ix.point(m)); d > FootpathRadius {
				ix.foot = append(ix.foot, footpath{m, walkSecs(d)})
			}
		}
		ix.footOff[s+1] = int32(len(ix.foot))
	}
	ix.foot = slices.Clip(ix.foot)
}
