package timetable

import (
	"math"

	"lemanlive/internal/geo"
)

// Joint clean-up: where two legs meet at a stop, an out-and-back artefact (the
// path runs past the joint and comes straight back) is trimmed. Legs are only
// cut; a cut point is interpolated on the leg's own polyline.
const (
	jointTurn  = 120 // degrees: a sharper change of direction at a joint is a reversal
	jointMatch = 2   // metres: two polylines closer than this run over each other
	maxStub    = 40  // metres: a longer overlap or stub is a genuine reversal and is kept
	headSpan   = 5   // metres over which a leg's direction at the joint is measured
	minKeep    = 1   // metres: a cut never comes closer than this to a leg's far end
	window     = maxStub + headSpan + 1
)

// trimEnabled lets tests compare a path with and without the clean-up.
var trimEnabled = true

// trimJoints cuts the out-and-back artefacts at the interior stops of one
// sequence. legs[i] is the routed polyline of the leg from stop i to stop i+1,
// or nil when that leg is straight; same(i) says stops i and i+1 are the same
// stop (a zero-length leg, skipped when pairing legs at a joint); point(i) is
// stop i's own coordinate. Changed legs are fresh slices (legs are shared
// between sequences) and keep at least 2 distinct points.
func trimJoints(legs [][]geo.Point, same func(i int) bool, point func(i int) geo.Point) {
	if !trimEnabled {
		return
	}
	var real []int // legs between different stops, in order
	for i := range legs {
		if !same(i) {
			real = append(real, i)
		}
	}
	for r := 1; r < len(real); r++ {
		i, j := real[r-1], real[r] // arriving and departing leg at one stop
		arr, dep := legs[i], legs[j]
		switch {
		case len(arr) > 1 && len(dep) > 1:
			legs[i], legs[j] = trimOverlap(arr, dep)
		case len(arr) > 1 && len(dep) == 0: // dep straight: it ends at the next stop's point
			end := point(j + 1)
			if r+1 < len(real) && len(legs[real[r+1]]) > 0 {
				end = legs[real[r+1]][0]
			}
			legs[i] = trimTail(arr, end)
		case len(arr) == 0 && len(dep) > 1: // arr straight: it starts at the previous stop's point
			start := point(i)
			if r >= 2 && len(legs[real[r-2]]) > 0 {
				prev := legs[real[r-2]]
				start = prev[len(prev)-1]
			}
			kd := headTo(dep, window) // trim the reversed head only
			rev := reverse(dep[:kd+1])
			if t := trimTail(rev, start); &t[0] != &rev[0] { // trimTail returns its input when it cuts nothing
				legs[j] = append(reverse(t), dep[kd+1:]...)
			}
		}
	}
}

// trimOverlap cuts the arriving leg's tail and the departing leg's head where
// they run back over each other for less than maxStub metres and then
// diverge, joining them where the departing leg leaves the arriving leg's
// track. If either leg runs out while they still coincide, or they coincide
// for maxStub metres, it is a genuine reversal and nothing is cut. Only the
// last and first window metres are copied and walked.
func trimOverlap(arr, dep []geo.Point) ([]geo.Point, []geo.Point) {
	ka, kd := tailFrom(arr, window), headTo(dep, window)
	tail, head := reverse(arr[ka:]), dep[:kd+1] // both start at the joint
	if turnDeg(pointAt(tail, headSpan), arr[len(arr)-1], dep[0], pointAt(head, headSpan)) <= jointTurn {
		return arr, dep
	}
	overlap, diverged := 0.0, false
	for s := 1.0; s <= maxStub; s++ {
		p, ok1 := pointAtOK(tail, s)
		q, ok2 := pointAtOK(head, s)
		if !ok1 || !ok2 {
			return arr, dep // a leg ends inside the shared stretch: a reversal
		}
		if geo.Haversine(p, q) > jointMatch {
			diverged = true
			break
		}
		overlap = s
	}
	if !diverged || overlap == 0 {
		return arr, dep // no shared stretch, or one of maxStub metres or more
	}
	if polyLen(arr)-overlap < minKeep || polyLen(dep)-overlap < minKeep {
		return arr, dep
	}
	newArr := append(append([]geo.Point(nil), arr[:ka]...), cutTail(arr[ka:], polyLen(arr[ka:])-overlap)...)
	newDep := append(cutHead(dep[:kd+1], overlap), dep[kd+1:]...)
	return dedupe(newArr), dedupe(newDep)
}

// trimTail cuts a leg's tail back to the point nearest p when the path would
// otherwise turn back by more than jointTurn degrees towards p at the leg's
// end, the cut-off stub is shorter than maxStub, and the cut stays at least
// minKeep metres from the leg's start.
func trimTail(leg []geo.Point, p geo.Point) []geo.Point {
	last := leg[len(leg)-1]
	k := tailFrom(leg, window)
	tail := leg[k:]
	if p == last || turnDeg(pointAt(reverse(tail), headSpan), last, last, p) <= jointTurn {
		return leg
	}
	total := polyLen(tail)
	best, bestAt := math.Inf(1), total
	var s float64
	for i := 1; i < len(tail); i++ {
		l := geo.Haversine(tail[i-1], tail[i])
		if s+l >= total-maxStub {
			_, t, d := geo.Project(p, tail[i-1], tail[i])
			if d < best {
				best, bestAt = d, s+t*l
			}
		}
		s += l
	}
	stub := total - bestAt
	if stub <= 0 || stub >= maxStub || polyLen(leg)-stub < minKeep {
		return leg
	}
	return dedupe(append(append([]geo.Point(nil), leg[:k]...), cutTail(tail, bestAt)...))
}

// tailFrom returns the index from which p's tail spans at least span metres
// (0 when p is shorter).
func tailFrom(p []geo.Point, span float64) int {
	var d float64
	for k := len(p) - 1; k > 0; k-- {
		d += geo.Haversine(p[k-1], p[k])
		if d >= span {
			return k - 1
		}
	}
	return 0
}

// headTo returns the index up to which p's head spans at least span metres
// (the last index when p is shorter).
func headTo(p []geo.Point, span float64) int {
	var d float64
	for k := 1; k < len(p); k++ {
		d += geo.Haversine(p[k-1], p[k])
		if d >= span {
			return k
		}
	}
	return len(p) - 1
}

func dedupe(p []geo.Point) []geo.Point {
	out := p[:0:0]
	for _, q := range p {
		if len(out) == 0 || out[len(out)-1] != q {
			out = append(out, q)
		}
	}
	return out
}

// turnDeg is the change of direction in degrees between a -> b and c -> d.
func turnDeg(a, b, c, d geo.Point) float64 {
	cos := math.Cos(b[1] * math.Pi / 180)
	x1, y1 := (b[0]-a[0])*cos, b[1]-a[1]
	x2, y2 := (d[0]-c[0])*cos, d[1]-c[1]
	if x1 == 0 && y1 == 0 || x2 == 0 && y2 == 0 {
		return 0
	}
	return math.Abs(math.Atan2(x1*y2-y1*x2, x1*x2+y1*y2)) * 180 / math.Pi
}

func polyLen(p []geo.Point) float64 {
	var d float64
	for k := 1; k < len(p); k++ {
		d += geo.Haversine(p[k-1], p[k])
	}
	return d
}

// pointAtOK returns the point s metres along p, and false when p is shorter.
func pointAtOK(p []geo.Point, s float64) (geo.Point, bool) {
	for k := 1; k < len(p); k++ {
		l := geo.Haversine(p[k-1], p[k])
		if s <= l {
			if l == 0 {
				return p[k], true
			}
			f := s / l
			return geo.Point{p[k-1][0] + f*(p[k][0]-p[k-1][0]), p[k-1][1] + f*(p[k][1]-p[k-1][1])}, true
		}
		s -= l
	}
	return p[len(p)-1], false
}

// pointAt is pointAtOK clamped to p's end.
func pointAt(p []geo.Point, s float64) geo.Point {
	q, _ := pointAtOK(p, s)
	return q
}

// cutTail returns a copy of p from its start to s metres along it.
func cutTail(p []geo.Point, s float64) []geo.Point {
	out := []geo.Point{p[0]}
	for k := 1; k < len(p); k++ {
		l := geo.Haversine(p[k-1], p[k])
		if s < l {
			break
		}
		out = append(out, p[k])
		s -= l
	}
	if q := pointAt(p, polyLen(out)+s); q != out[len(out)-1] && s > 0 {
		out = append(out, q)
	}
	return out
}

// cutHead returns a copy of p from s metres along it to its end.
func cutHead(p []geo.Point, s float64) []geo.Point {
	return reverse(cutTail(reverse(p), polyLen(p)-s))
}

func reverse(p []geo.Point) []geo.Point {
	out := make([]geo.Point, len(p))
	for i, q := range p {
		out[len(p)-1-i] = q
	}
	return out
}
