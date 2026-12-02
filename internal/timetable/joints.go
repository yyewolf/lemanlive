package timetable

import (
	"math"

	"lemanlive/internal/geo"
)

// Joint clean-up: where two legs meet at a stop, an out-and-back artefact (the
// path runs past the joint and comes straight back) is trimmed. No point is
// invented: legs are only cut, at a point on their own polyline.
const (
	jointTurn  = 120 // degrees: a sharper change of direction at a joint is a reversal
	jointMatch = 2   // metres: two polylines closer than this run over each other
	maxStub    = 40  // metres: a longer overlap or stub is a genuine reversal and is kept
	headSpan   = 5   // metres over which a leg's direction at the joint is measured
)

// trimJoints cuts the out-and-back artefacts at the interior stops of one
// sequence. legs[i] is the routed polyline of the leg from stop i to stop i+1,
// or nil when that leg is straight; point(i) is stop i's own coordinate. The
// slices it changes are fresh copies (legs are shared between sequences).
func trimJoints(legs [][]geo.Point, point func(i int) geo.Point) {
	end := func(i int) geo.Point { // where the straight leg i (stop i to i+1) ends
		if i+1 < len(legs) && len(legs[i+1]) > 0 {
			return legs[i+1][0]
		}
		return point(i + 1)
	}
	start := func(i int) geo.Point { // where the straight leg i starts
		if i > 0 && len(legs[i-1]) > 0 {
			return legs[i-1][len(legs[i-1])-1]
		}
		return point(i)
	}
	for i := 1; i < len(legs); i++ {
		arr, dep := legs[i-1], legs[i]
		switch {
		case len(arr) > 1 && len(dep) > 1:
			legs[i-1], legs[i] = trimOverlap(arr, dep)
		case len(arr) > 1 && len(dep) == 0:
			legs[i-1] = trimTail(arr, end(i))
		case len(arr) == 0 && len(dep) > 1:
			legs[i] = reverse(trimTail(reverse(dep), start(i-1)))
		}
	}
}

// trimOverlap cuts the arriving leg's tail and the departing leg's head where
// they run back over each other for less than maxStub metres, joining them
// where the departing leg leaves the arriving leg's track.
func trimOverlap(arr, dep []geo.Point) ([]geo.Point, []geo.Point) {
	rev := reverse(arr)
	if turnDeg(pointAt(rev, headSpan), arr[len(arr)-1], dep[0], pointAt(dep, headSpan)) <= jointTurn {
		return arr, dep
	}
	overlap := 0.0
	for s := 1.0; s <= maxStub; s++ {
		p, ok1 := pointAtOK(rev, s)
		q, ok2 := pointAtOK(dep, s)
		if !ok1 || !ok2 || geo.Haversine(p, q) > jointMatch {
			break
		}
		overlap = s
	}
	if overlap == 0 || overlap >= maxStub {
		return arr, dep // no shared stretch, or a genuine reversal
	}
	return cutTail(arr, polyLen(arr)-overlap), cutHead(dep, overlap)
}

// trimTail cuts a leg's tail back to the point nearest p when the path would
// otherwise turn back by more than jointTurn degrees towards p at the leg's
// end and the cut-off stub is shorter than maxStub.
func trimTail(leg []geo.Point, p geo.Point) []geo.Point {
	last := leg[len(leg)-1]
	if p == last || turnDeg(pointAt(reverse(leg), headSpan), last, last, p) <= jointTurn {
		return leg
	}
	total := polyLen(leg)
	best, bestAt := math.Inf(1), total
	var s float64
	for k := 1; k < len(leg); k++ {
		l := geo.Haversine(leg[k-1], leg[k])
		if s+l >= total-maxStub {
			_, t, d := geo.Project(p, leg[k-1], leg[k])
			if d < best {
				best, bestAt = d, s+t*l
			}
		}
		s += l
	}
	if stub := total - bestAt; stub <= 0 || stub >= maxStub {
		return leg
	}
	return cutTail(leg, bestAt)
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
