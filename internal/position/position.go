// Package position computes where a vehicle is along its path at a given time.
package position

import "math"

// Timing is one stop with delays already applied. Seconds from service-day midnight.
type Timing struct {
	Arr, Dep int32
	Dist     float64 // metres along the path
}

// Run is one stop of a vehicle's drawn movement: a Timing whose times may
// fall between two seconds (see Motion).
type Run struct {
	Arr, Dep float64
	Dist     float64 // metres along the path
}

// Ease maps linear progress 0..1 to eased progress: 3t²-2t³.
func Ease(t float64) float64 {
	return 3*t*t - 2*t*t*t
}

// DistanceAt returns metres along the path at time now.
// ok is false before the first Dep or after the last Arr; dist is then clamped
// to the first or last stop's Dist. Dwelling (Arr <= now <= Dep) holds at the
// stop's Dist. Between two stops the vehicle speeds up at accel (m/s²),
// cruises and brakes at the same rate; a leg too short in time for that
// speeds up for its first half and brakes for the second.
func DistanceAt(stops []Run, now, accel float64) (dist float64, ok bool) {
	if len(stops) == 0 {
		return 0, false
	}
	if now < stops[0].Dep {
		return stops[0].Dist, false
	}
	if last := stops[len(stops)-1]; now > last.Arr {
		return last.Dist, false
	}
	for i, s := range stops {
		if now >= s.Arr && now <= s.Dep {
			return s.Dist, true
		}
		if i+1 < len(stops) {
			next := stops[i+1]
			if now > s.Dep && now < next.Arr {
				return s.Dist + covered(next.Dist-s.Dist, next.Arr-s.Dep, now-s.Dep, accel), true
			}
		}
	}
	return 0, false
}

// covered is how far into a leg of d metres (signed) driven in total seconds
// the vehicle is after elapsed seconds.
func covered(d, total, elapsed, accel float64) float64 {
	length := math.Abs(d)
	if length == 0 {
		return 0
	}
	ramp, peak := total/2, 2*length/total
	if disc := accel*accel*total*total - 4*accel*length; accel > 0 && disc >= 0 {
		peak = (accel*total - math.Sqrt(disc)) / 2
		ramp = peak / accel
	}
	var c float64
	switch left := total - elapsed; {
	case elapsed < ramp:
		c = peak * elapsed * elapsed / (2 * ramp)
	case left < ramp:
		c = length - peak*left*left/(2*ramp)
	default:
		c = peak * (elapsed - ramp/2)
	}
	return math.Copysign(c, d)
}

// Effective applies per-stop delays to scheduled timings and forces times to
// be non-decreasing (a stop can never be reached before the previous departure).
// delays[i] = {arrDelay, depDelay} in seconds; len(delays) == len(sched).
func Effective(sched []Timing, delays [][2]int32) []Timing {
	out := make([]Timing, len(sched))
	prev := int32(math.MinInt32)
	for i, s := range sched {
		arr := s.Arr + delays[i][0]
		dep := s.Dep + delays[i][1]
		if arr < prev {
			arr = prev
		}
		if dep < arr {
			dep = arr
		}
		out[i] = Timing{Arr: arr, Dep: dep, Dist: s.Dist}
		prev = dep
	}
	return out
}
