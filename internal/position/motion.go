package position

import (
	"math"

	"lemanlive/internal/gtfs"
)

// Profile is how a kind of vehicle is drawn moving.
type Profile struct {
	Accel    float64 // m/s², speeding up and braking
	MaxSpeed float64 // m/s; a timetable asking for more is re-spread (see Motion)
	Dwell    float64 // seconds held at a stop the timetable gives no dwell
}

// The same table is in web/src/lib/position.ts: change both together.
var profiles = [...]Profile{
	gtfs.ModeRail:      {Accel: 0.5, MaxSpeed: 90, Dwell: 20},
	gtfs.ModeTram:      {Accel: 1, MaxSpeed: 20, Dwell: 15},
	gtfs.ModeMetro:     {Accel: 1, MaxSpeed: 25, Dwell: 15},
	gtfs.ModeBus:       {Accel: 1, MaxSpeed: 28, Dwell: 12},
	gtfs.ModeBoat:      {Accel: 0.2, MaxSpeed: 15},
	gtfs.ModeFunicular: {Accel: 0.5, MaxSpeed: 12},
	gtfs.ModeCableCar:  {Accel: 0.5, MaxSpeed: 12},
}

// ProfileOf returns the profile of a mode (the bus's for an unknown one).
func ProfileOf(m gtfs.Mode) Profile {
	if int(m) < len(profiles) {
		return profiles[m]
	}
	return profiles[gtfs.ModeBus]
}

// dwellShare is the most of a leg's time a made-up dwell may take.
const dwellShare = 0.15

// minTime is the least time a leg of d metres takes from standstill to
// standstill: up to top speed, cruise, brake; a short one never gets there.
func (p Profile) minTime(d float64) float64 {
	d = math.Abs(d)
	if p.Accel <= 0 || p.MaxSpeed <= 0 {
		return 0
	}
	if d >= p.MaxSpeed*p.MaxSpeed/p.Accel {
		return d/p.MaxSpeed + p.MaxSpeed/p.Accel
	}
	return 2 * math.Sqrt(d/p.Accel)
}

// Motion turns timings (delays applied) into the movement to draw. The
// published times stay what panels show; these are only for the position.
//
// Timetables are in whole minutes, so two stops often share a minute and the
// leg between them has no time at all. Each leg gets at least the time the
// profile needs to drive it, taken from the neighbouring legs by moving the
// stops in between as little as possible (least squares; the first departure
// and the last arrival stay). A trip that cannot be driven in its time at all
// is left as published.
//
// Then a stop with less dwell than the profile's (most have none: arrival
// equals departure) gets the difference by arriving earlier, out of the time
// the leg into it can spare and at most dwellShare of it. The last stop is
// left alone.
func Motion(eff []Timing, p Profile) []Run {
	out := make([]Run, len(eff))
	for i, s := range eff {
		out[i] = Run{Arr: float64(s.Arr), Dep: float64(s.Dep), Dist: s.Dist}
	}
	if len(out) < 2 {
		return out
	}
	respread(out, p)
	for i := 1; i < len(out)-1; i++ {
		s := &out[i]
		leg := s.Arr - out[i-1].Dep
		spare := leg - p.minTime(s.Dist-out[i-1].Dist)
		if w := min(p.Dwell-(s.Dep-s.Arr), dwellShare*leg, spare); w > 0 {
			s.Arr -= w
		}
	}
	return out
}

// respread gives every leg its minimum time. The events of a trip are its
// departures and arrivals in order, 2n-2 of them: event 2i-1 is the arrival
// at stop i and event 2i its departure. With need[k] the least time from the
// first event to event k, the slack time[k]-need[k] has to be non-decreasing:
// the closest such sequence is found by pooling adjacent violators.
func respread(stops []Run, p Profile) {
	m := 2*len(stops) - 2
	at := func(k int) *float64 {
		if k%2 == 1 {
			return &stops[(k+1)/2].Arr
		}
		return &stops[k/2].Dep
	}
	need := make([]float64, m)
	sorted := true
	for k := 1; k < m; k++ {
		need[k] = need[k-1]
		if k%2 == 1 {
			i := (k + 1) / 2
			need[k] += p.minTime(stops[i].Dist - stops[i-1].Dist)
		}
		if *at(k)-need[k] < *at(k - 1)-need[k-1] {
			sorted = false
		}
	}
	if sorted {
		return
	}
	low, high := *at(0), *at(m - 1)-need[m-1]
	if high < low {
		return
	}
	type pool struct {
		from, to int
		sum      float64
	}
	var pools []pool
	for k := 1; k < m-1; k++ {
		pools = append(pools, pool{k, k, *at(k) - need[k]})
		for len(pools) > 1 {
			a, b := &pools[len(pools)-2], pools[len(pools)-1]
			if a.sum/float64(a.to-a.from+1) <= b.sum/float64(b.to-b.from+1) {
				break
			}
			a.to, a.sum = b.to, a.sum+b.sum
			pools = pools[:len(pools)-1]
		}
	}
	for _, q := range pools {
		level := max(low, min(high, q.sum/float64(q.to-q.from+1)))
		for k := q.from; k <= q.to; k++ {
			*at(k) = level + need[k]
		}
	}
}
