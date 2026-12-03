package journey

import (
	"errors"
	"math"
	"slices"
	"sort"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/timetable"
)

var (
	// ErrNoStopNear means no stop lies within MaxAccessRadius of the origin.
	ErrNoStopNear = errors.New("no stop near the origin")
	// ErrNoJourney means the destination cannot be reached within Horizon of
	// the asked time with the timetable days that are loaded.
	ErrNoJourney = errors.New("no journey found")
)

// Place is an end of a leg: a stop, or the origin (Stop is -1, Name empty).
type Place struct {
	Stop     int32
	Name     string
	Lat, Lon float64
}

// Leg is one walk or one ride of a journey. Times are unix seconds, scheduled.
type Leg struct {
	Walk     bool
	From, To Place
	Dep, Arr int64

	// walk legs
	Metres  int // straight line
	Seconds int

	// ride legs
	Trip          int // index into the snapshot's trips
	Board, Alight int // positions in the trip's Stops
}

type Journey struct {
	Dep, Arr int64 // unix seconds
	Rides    int   // vehicles used; changes are Rides-1
	Legs     []Leg
}

type Options struct {
	// Alternatives is how many later journeys to return after the best one.
	Alternatives int
	// Cancelled, when set, is asked about each trip a journey would ride; a
	// journey using a cancelled trip is planned again without it.
	Cancelled func(*timetable.Trip) bool
}

const inf = math.MaxInt32

// maxReplans bounds how often one journey is planned again around cancelled trips.
const maxReplans = 6

// Plan returns the journey from (lat, lon) that reaches any stop of dest (see
// Resolve) earliest when leaving at or after at, and after it up to
// opt.Alternatives journeys that leave later; all arrive within Horizon of at.
// Among journeys arriving at the
// same time the one with fewer vehicles wins, and each journey leaves as late
// as its connections allow.
func (ix *Index) Plan(lat, lon float64, dest []int32, at time.Time, opt Options) ([]Journey, error) {
	n := int32(len(ix.snap.Stops))
	if len(dest) == 0 || len(ix.routeTrips) == 0 {
		return nil, ErrNoJourney
	}
	for _, d := range dest {
		if d < 0 || d >= n {
			return nil, ErrNoJourney
		}
	}
	// A time far from the loaded days cannot be served and would not fit the
	// 32-bit times; the loaded days span well under five days after the epoch.
	rel := at.Unix() - ix.epoch
	if rel < -Horizon || rel > 5*86400 {
		return nil, ErrNoJourney
	}

	sc := ix.scratch()
	defer ix.pool.Put(sc)

	origin := geo.Point{lon, lat}
	for r := float64(AccessRadius); ; r *= 2 {
		sc.near = ix.grid.within(sc.near[:0], origin, r)
		if len(sc.near) > 0 {
			break
		}
		if r >= MaxAccessRadius {
			return nil, ErrNoStopNear
		}
	}

	q := &query{ix: ix, sc: sc, origin: origin, dest: dest, cancelled: opt.Cancelled, limit: int32(rel) + Horizon}
	first, ok := q.plan(int32(rel), true)
	if !ok {
		return nil, ErrNoJourney
	}
	out := []Journey{first}
	// Each later journey is the best one leaving just after the one before it.
	// One that arrives no later with no more vehicles makes the earlier one
	// pointless (same arrival, more waiting) and takes its place.
	for tries := 0; len(out) <= opt.Alternatives && tries < 3*opt.Alternatives+3; tries++ {
		last := &out[len(out)-1]
		if last.Rides == 0 {
			break // nothing leaves "later" than a walk
		}
		next, ok := q.plan(int32(last.Dep-ix.epoch)+1, false)
		if !ok {
			break
		}
		if next.Arr <= last.Arr && next.Rides <= last.Rides {
			*last = next
		} else {
			out = append(out, next)
		}
	}
	return out, nil
}

// query is one call of Plan: several searches from the same origin to the same
// destination.
type query struct {
	ix        *Index
	sc        *scratch
	origin    geo.Point
	dest      []int32
	cancelled func(*timetable.Trip) bool
	banned    map[int32]struct{} // trips found cancelled
	limit     int32              // no journey may arrive at or after this, seconds after the epoch
}

// plan searches from time tau and plans again while the result rides a
// cancelled trip.
func (q *query) plan(tau int32, direct bool) (Journey, bool) {
	for range maxReplans {
		j, ok := q.search(tau, direct)
		if !ok {
			return Journey{}, false
		}
		clean := true
		if q.cancelled != nil {
			for _, l := range j.Legs {
				if !l.Walk && q.cancelled(&q.ix.snap.Trips[l.Trip]) {
					if q.banned == nil {
						q.banned = map[int32]struct{}{}
					}
					q.banned[int32(l.Trip)] = struct{}{}
					clean = false
				}
			}
		}
		if clean {
			return j, true
		}
	}
	return Journey{}, false
}

func (q *query) isBanned(trip int32) bool {
	if q.banned == nil {
		return false
	}
	_, ok := q.banned[trip]
	return ok
}

// round holds what round k knows about each stop.
type round struct {
	// ready is when a passenger can board at the stop: after the walk from the
	// origin (round 0), or after getting off the k-th vehicle, walking here if
	// need be, and the change time.
	ready []int32
	// walkFrom is the stop the passenger got off at before walking here, or -1
	// when ready comes from a vehicle arriving at this very stop.
	walkFrom []int32
	// The best arrival of a k-th vehicle at this stop.
	rideArr, rideTrip     []int32
	rideBoard, rideAlight []uint16
}

// scratch is the working memory of a search, reused between queries.
type scratch struct {
	rounds    [MaxRides + 1]round
	best      []int32 // earliest ready time over all rounds so far
	egress    []int32 // walking seconds to the destination, inf when too far
	egressTo  []int32 // the destination stop that walk leads to
	egressSet []int32 // stops with an egress, to reset
	marked    []int32 // stops improved in the current round
	isMarked  []bool
	routeFrom []int32 // per route: first position to scan from, -1 when not queued
	routeQ    []int32
	near      []neighbour // stops around the origin
	rides     []ride
}

func (ix *Index) scratch() *scratch {
	if sc, ok := ix.pool.Get().(*scratch); ok {
		return sc
	}
	n := len(ix.snap.Stops)
	sc := &scratch{
		best: make([]int32, n), egress: make([]int32, n), egressTo: make([]int32, n),
		isMarked: make([]bool, n), routeFrom: make([]int32, len(ix.routeTripOff)-1),
	}
	fill(sc.egress, inf)
	fill(sc.routeFrom, -1)
	return sc
}

func fill(s []int32, v int32) {
	for i := range s {
		s[i] = v
	}
}

// round returns round k with every stop unreached. Rounds are allocated on
// first use: most journeys need two or three.
func (sc *scratch) round(k int) *round {
	r := &sc.rounds[k]
	if r.ready == nil {
		n := len(sc.best)
		r.ready, r.walkFrom = make([]int32, n), make([]int32, n)
		if k > 0 {
			r.rideArr, r.rideTrip = make([]int32, n), make([]int32, n)
			r.rideBoard, r.rideAlight = make([]uint16, n), make([]uint16, n)
		}
	}
	fill(r.ready, inf)
	return r
}

func (sc *scratch) mark(s int32) {
	if !sc.isMarked[s] {
		sc.isMarked[s] = true
		sc.marked = append(sc.marked, s)
	}
}

// ride is one vehicle of a found journey, before it becomes legs.
type ride struct {
	trip          int32
	board, alight int
	walkFrom      int32 // stop walked from to the board stop; -1 for none or the origin
	walkSecs      int32 // walking time before boarding
}

// search runs RAPTOR from time tau (seconds after the epoch). direct allows a
// journey made only on foot.
func (q *query) search(tau int32, direct bool) (Journey, bool) {
	ix, sc := q.ix, q.sc
	trips := ix.snap.Trips
	fill(sc.best, inf)

	// Where a journey may end: at a destination stop, or a short walk from one.
	for _, d := range q.dest {
		sc.egress[d], sc.egressTo[d] = 0, d
		sc.egressSet = append(sc.egressSet, d)
	}
	for _, d := range q.dest {
		for _, f := range ix.foot[ix.footOff[d]:ix.footOff[d+1]] {
			if f.secs < sc.egress[f.to] {
				if sc.egress[f.to] == inf {
					sc.egressSet = append(sc.egressSet, f.to)
				}
				sc.egress[f.to], sc.egressTo[f.to] = f.secs, d
			}
		}
	}
	defer func() {
		for _, s := range sc.egressSet {
			sc.egress[s] = inf
		}
		sc.egressSet = sc.egressSet[:0]
		for _, s := range sc.marked {
			sc.isMarked[s] = false
		}
		sc.marked = sc.marked[:0]
	}()

	// target is the earliest arrival at the destination found so far; nothing
	// arriving at or after it anywhere is worth following. It starts at the
	// horizon of the asked time, for the later alternatives too.
	target := q.limit
	targetRound, targetStop := -1, int32(-1)
	directTo, directMetres := int32(-1), 0.0
	if direct {
		for _, d := range q.dest {
			if m := geo.Haversine(q.origin, ix.point(d)); directTo < 0 || m < directMetres {
				directTo, directMetres = d, m
			}
		}
		if arr := tau + walkSecs(directMetres); directMetres <= DirectWalkRadius && arr < target {
			target, targetRound = arr, 0
		}
	}

	r0 := sc.round(0)
	for _, a := range sc.near {
		t := tau + walkSecs(a.metres)
		r0.ready[a.stop], r0.walkFrom[a.stop] = t, -1
		sc.best[a.stop] = t
		sc.mark(a.stop)
	}

	prev := r0
	for k := 1; k <= MaxRides && len(sc.marked) > 0; k++ {
		rk := sc.round(k)

		// Queue each route that calls at a stop improved in the last round,
		// from the first such stop on.
		for _, s := range sc.marked {
			sc.isMarked[s] = false
			for _, sr := range ix.stopRoutes[ix.stopRouteOff[s]:ix.stopRouteOff[s+1]] {
				if from := sc.routeFrom[sr.route]; from < 0 {
					sc.routeFrom[sr.route] = sr.pos
					sc.routeQ = append(sc.routeQ, sr.route)
				} else if sr.pos < from {
					sc.routeFrom[sr.route] = sr.pos
				}
			}
		}
		sc.marked = sc.marked[:0]

		for _, r := range sc.routeQ {
			p0 := int(sc.routeFrom[r])
			sc.routeFrom[r] = -1
			stops := ix.routeStops[ix.routeStopOff[r]:ix.routeStopOff[r+1]]
			rt := ix.routeTrips[ix.routeTripOff[r]:ix.routeTripOff[r+1]]
			// cur is the trip the passenger sits in (index in rt), boarded at
			// position board; -1 before any could be boarded.
			cur, board := -1, 0
			var curStops []timetable.StopTime
			var curBase int32
			for p := p0; p < len(stops); p++ {
				s := stops[p]
				if cur >= 0 {
					arr := curBase + curStops[p].Arr
					if arr < target && arr+MinChange < sc.best[s] {
						rk.rideArr[s], rk.rideTrip[s] = arr, rt[cur].trip
						rk.rideBoard[s], rk.rideAlight[s] = uint16(board), uint16(p)
						rk.ready[s], rk.walkFrom[s] = arr+MinChange, -1
						sc.best[s] = arr + MinChange
						sc.mark(s)
						if e := sc.egress[s]; e != inf && arr+e < target {
							target, targetRound, targetStop = arr+e, k, s
						}
					}
				}
				// Can an earlier trip be caught here?
				ready := prev.ready[s]
				if ready == inf || p == len(stops)-1 {
					continue
				}
				hi := len(rt)
				if cur >= 0 {
					if ready > curBase+curStops[p].Dep {
						continue
					}
					hi = cur
				}
				e := sort.Search(hi, func(i int) bool {
					return rt[i].base+trips[rt[i].trip].Stops[p].Dep >= ready
				})
				for e < hi && q.isBanned(rt[e].trip) {
					e++
				}
				if e < hi {
					cur, board = e, p
					curStops, curBase = trips[rt[e].trip].Stops, rt[e].base
				}
			}
		}
		sc.routeQ = sc.routeQ[:0]

		// Walk on from the stops a vehicle just reached.
		// (stops marked from here on were walked to, and are not walked on from)
		for i, n := 0, len(sc.marked); i < n; i++ {
			s := sc.marked[i]
			off := rk.rideArr[s]
			for _, f := range ix.foot[ix.footOff[s]:ix.footOff[s+1]] {
				arr := off + f.secs
				if arr >= target {
					continue
				}
				if t := arr + MinChange; t < sc.best[f.to] {
					rk.ready[f.to], rk.walkFrom[f.to] = t, s
					sc.best[f.to] = t
					sc.mark(f.to)
				}
			}
		}
		prev = rk
	}

	switch {
	case targetRound < 0:
		return Journey{}, false
	case targetRound == 0:
		secs := walkSecs(directMetres)
		dep := ix.epoch + int64(tau)
		leg := Leg{Walk: true, From: q.originPlace(), To: ix.place(directTo), Dep: dep, Arr: dep + int64(secs),
			Metres: int(math.Round(directMetres)), Seconds: int(secs)}
		return Journey{Dep: leg.Dep, Arr: leg.Arr, Legs: []Leg{leg}}, true
	}

	// Follow the labels back from the destination to the origin.
	rides := sc.rides[:0]
	s := targetStop
	for k := targetRound; k >= 1; k-- {
		rk := &sc.rounds[k]
		rd := ride{trip: rk.rideTrip[s], board: int(rk.rideBoard[s]), alight: int(rk.rideAlight[s]), walkFrom: -1}
		b := int32(trips[rd.trip].Stops[rd.board].Stop)
		before := &sc.rounds[k-1]
		switch {
		case k == 1:
			rd.walkSecs = before.ready[b] - tau
			s = b
		case before.walkFrom[b] >= 0:
			rd.walkFrom = before.walkFrom[b]
			rd.walkSecs = before.ready[b] - MinChange - before.rideArr[rd.walkFrom]
			s = rd.walkFrom
		default:
			s = b
		}
		rides = append(rides, rd)
	}
	slices.Reverse(rides)
	sc.rides = rides
	q.leaveLate(rides)
	return q.legs(rides, targetStop), true
}

// leaveLate moves every ride but the last to the latest trip of its route that
// still makes the next ride. The search finds the earliest arrival, which
// tends to leave at once and wait at a change; this turns that wait into a
// later departure without changing the stops, the changes or the arrival.
func (q *query) leaveLate(rides []ride) {
	ix := q.ix
	trips := ix.snap.Trips
	for i := len(rides) - 2; i >= 0; i-- {
		rd, next := &rides[i], &rides[i+1]
		nt := &trips[next.trip]
		limit := ix.base(nt.Day) + nt.Stops[next.board].Dep - MinChange - next.walkSecs

		r := ix.tripRoute[rd.trip]
		rt := ix.routeTrips[ix.routeTripOff[r]:ix.routeTripOff[r+1]]
		at := slices.IndexFunc(rt, func(t tripRef) bool { return t.trip == rd.trip })
		for e := at + 1; at >= 0 && e < len(rt); e++ {
			if rt[e].base+trips[rt[e].trip].Stops[rd.alight].Arr > limit {
				break
			}
			if !q.isBanned(rt[e].trip) {
				rd.trip = rt[e].trip
			}
		}
	}
}

func (ix *Index) place(s int32) Place {
	st := &ix.snap.Stops[s]
	return Place{Stop: s, Name: st.Name, Lat: st.Lat, Lon: st.Lon}
}

func (q *query) originPlace() Place {
	return Place{Stop: -1, Lat: q.origin[1], Lon: q.origin[0]}
}

// legs turns the rides into walk and ride legs with their times. last is the
// stop the final ride ends at.
func (q *query) legs(rides []ride, last int32) Journey {
	ix, sc := q.ix, q.sc
	trips := ix.snap.Trips
	j := Journey{Rides: len(rides)}
	walk := func(from, to Place, dep int64, secs int32) {
		m := geo.Haversine(geo.Point{from.Lon, from.Lat}, geo.Point{to.Lon, to.Lat})
		j.Legs = append(j.Legs, Leg{Walk: true, From: from, To: to, Dep: dep, Arr: dep + int64(secs),
			Metres: int(math.Round(m)), Seconds: int(secs)})
	}
	var arr int64 // when the previous ride arrived
	for i, rd := range rides {
		t := &trips[rd.trip]
		base := ix.epoch + int64(ix.base(t.Day))
		from, to := int32(t.Stops[rd.board].Stop), int32(t.Stops[rd.alight].Stop)
		dep := base + int64(t.Stops[rd.board].Dep)
		switch {
		case i == 0 && rd.walkSecs > 0:
			// timed to reach the stop as the vehicle leaves, not to wait there
			walk(q.originPlace(), ix.place(from), dep-int64(rd.walkSecs), rd.walkSecs)
		case rd.walkFrom >= 0:
			walk(ix.place(rd.walkFrom), ix.place(from), arr, rd.walkSecs)
		}
		arr = base + int64(t.Stops[rd.alight].Arr)
		j.Legs = append(j.Legs, Leg{From: ix.place(from), To: ix.place(to), Dep: dep, Arr: arr,
			Trip: int(rd.trip), Board: rd.board, Alight: rd.alight})
	}
	if to := sc.egressTo[last]; to != last {
		walk(ix.place(last), ix.place(to), arr, sc.egress[last])
	}
	j.Dep, j.Arr = j.Legs[0].Dep, j.Legs[len(j.Legs)-1].Arr
	return j
}
