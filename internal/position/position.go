// Package position computes where a vehicle is along its path at a given time.
package position

import "math"

// Timing is one stop with delays already applied. Seconds from service-day midnight.
type Timing struct {
	Arr, Dep int32
	Dist     float64 // metres along the path
}

// Ease maps linear progress 0..1 to eased progress: 3t²-2t³.
func Ease(t float64) float64 {
	return 3*t*t - 2*t*t*t
}

// DistanceAt returns metres along the path at time now.
// ok is false before the first Dep or after the last Arr; dist is then clamped
// to the first or last stop's Dist. Dwelling (Arr <= now <= Dep) holds at the
// stop's Dist.
func DistanceAt(stops []Timing, now float64) (dist float64, ok bool) {
	if len(stops) == 0 {
		return 0, false
	}
	if now < float64(stops[0].Dep) {
		return stops[0].Dist, false
	}
	if last := stops[len(stops)-1]; now > float64(last.Arr) {
		return last.Dist, false
	}
	for i, s := range stops {
		if now >= float64(s.Arr) && now <= float64(s.Dep) {
			return s.Dist, true
		}
		if i+1 < len(stops) {
			next := stops[i+1]
			if now > float64(s.Dep) && now < float64(next.Arr) {
				progress := (now - float64(s.Dep)) / float64(next.Arr-s.Dep)
				return s.Dist + Ease(progress)*(next.Dist-s.Dist), true
			}
		}
	}
	return 0, false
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
