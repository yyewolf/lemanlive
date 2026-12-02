// Package geo holds pure geometry primitives on [lon, lat] points.
package geo

import (
	"math"
)

const earthRadius = 6371008.8 // metres

// Point is a [lon, lat] pair in degrees.
type Point = [2]float64

// Haversine returns the great-circle distance in metres between two points.
func Haversine(a, b Point) float64 {
	const rad = math.Pi / 180
	dLat := (b[1] - a[1]) * rad
	dLon := (b[0] - a[0]) * rad
	h := math.Sin(dLat/2)*math.Sin(dLat/2) +
		math.Cos(a[1]*rad)*math.Cos(b[1]*rad)*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 2 * earthRadius * math.Asin(math.Sqrt(h))
}

// Round5 rounds both coordinates to 1e-5 degrees.
func Round5(p Point) Point {
	return Point{math.Round(p[0]*1e5) / 1e5, math.Round(p[1]*1e5) / 1e5}
}

// xy projects p to local equirectangular metres, scaling longitude by cosLat.
func xy(p Point, cosLat float64) (x, y float64) {
	const mPerDeg = earthRadius * math.Pi / 180
	return p[0] * mPerDeg * cosLat, p[1] * mPerDeg
}

// Simplify runs Douglas-Peucker with tolerance tol metres (local equirectangular
// projection). Indices in pinned are always kept. Returns the kept points and,
// for each pinned index in order, its index in the output.
func Simplify(pts []Point, tol float64, pinned []int) (out []Point, pinnedOut []int) {
	if len(pts) == 0 {
		return nil, nil
	}
	keep := make([]bool, len(pts))
	keep[0], keep[len(pts)-1] = true, true
	for _, i := range pinned {
		keep[i] = true
	}
	cosLat := math.Cos(pts[0][1] * math.Pi / 180)

	prev := 0
	for i := 1; i < len(pts); i++ {
		if keep[i] {
			dp(pts, prev, i, tol, cosLat, keep)
			prev = i
		}
	}

	newIdx := make([]int, len(pts))
	for i, p := range pts {
		if keep[i] {
			newIdx[i] = len(out)
			out = append(out, p)
		}
	}
	for _, i := range pinned {
		pinnedOut = append(pinnedOut, newIdx[i])
	}
	return out, pinnedOut
}

// dp marks points strictly between lo and hi that must be kept.
func dp(pts []Point, lo, hi int, tol, cosLat float64, keep []bool) {
	if hi-lo < 2 {
		return
	}
	ax, ay := xy(pts[lo], cosLat)
	bx, by := xy(pts[hi], cosLat)
	far, farD := -1, tol
	for i := lo + 1; i < hi; i++ {
		px, py := xy(pts[i], cosLat)
		if d := segDist(px, py, ax, ay, bx, by); d > farD {
			far, farD = i, d
		}
	}
	if far < 0 {
		return
	}
	keep[far] = true
	dp(pts, lo, far, tol, cosLat, keep)
	dp(pts, far, hi, tol, cosLat, keep)
}

func segDist(px, py, ax, ay, bx, by float64) float64 {
	t := segT(px, py, ax, ay, bx, by)
	return math.Hypot(px-(ax+t*(bx-ax)), py-(ay+t*(by-ay)))
}

func segT(px, py, ax, ay, bx, by float64) float64 {
	dx, dy := bx-ax, by-ay
	l2 := dx*dx + dy*dy
	if l2 == 0 {
		return 0
	}
	return math.Max(0, math.Min(1, ((px-ax)*dx+(py-ay)*dy)/l2))
}

// Project returns the closest point to p on segment a-b, the fraction t in [0,1]
// along it, and the distance in metres from p to that point.
func Project(p, a, b Point) (q Point, t, dist float64) {
	cosLat := math.Cos(a[1] * math.Pi / 180)
	px, py := xy(p, cosLat)
	ax, ay := xy(a, cosLat)
	bx, by := xy(b, cosLat)
	t = segT(px, py, ax, ay, bx, by)
	q = Point{a[0] + t*(b[0]-a[0]), a[1] + t*(b[1]-a[1])}
	return q, t, Haversine(p, q)
}
