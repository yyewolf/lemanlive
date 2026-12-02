// Package index answers "which trips cross this map box during this time
// window" over an in-memory timetable snapshot.
package index

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

// maxDelay is how long after its scheduled End a trip may still be on the map.
const maxDelay = 3600

// cellSize is the grid pitch in degrees.
const cellSize = 0.25

// Box is a lon/lat rectangle.
type Box struct{ MinLon, MinLat, MaxLon, MaxLat float64 }

// Pad grows each side by frac of the box's width/height, clamped to valid lon/lat.
func (b Box) Pad(frac float64) Box {
	dx := (b.MaxLon - b.MinLon) * frac
	dy := (b.MaxLat - b.MinLat) * frac
	return Box{
		MinLon: math.Max(-180, b.MinLon-dx),
		MinLat: math.Max(-90, b.MinLat-dy),
		MaxLon: math.Min(180, b.MaxLon+dx),
		MaxLat: math.Min(90, b.MaxLat+dy),
	}
}

// ParseBox parses "minLon,minLat,maxLon,maxLat".
func ParseBox(s string) (Box, error) {
	parts := strings.Split(s, ",")
	if len(parts) != 4 {
		return Box{}, fmt.Errorf("box: want 4 comma-separated numbers, got %d", len(parts))
	}
	var v [4]float64
	for i, p := range parts {
		f, err := strconv.ParseFloat(strings.TrimSpace(p), 64)
		if err != nil {
			return Box{}, fmt.Errorf("box: %w", err)
		}
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return Box{}, fmt.Errorf("box: invalid number %q", p)
		}
		v[i] = f
	}
	b := Box{v[0], v[1], v[2], v[3]}
	if b.MinLon < -180 || b.MaxLon > 180 || b.MinLat < -90 || b.MaxLat > 90 {
		return Box{}, fmt.Errorf("box: coordinates out of range")
	}
	if b.MinLon >= b.MaxLon || b.MinLat >= b.MaxLat {
		return Box{}, fmt.Errorf("box: min must be less than max")
	}
	return b, nil
}

// ModesForZoom returns the mode filter for a map zoom level.
func ModesForZoom(zoom float64) func(gtfs.Mode) bool {
	switch {
	case zoom < 9:
		return func(m gtfs.Mode) bool { return m == gtfs.ModeRail }
	case zoom < 11:
		return func(m gtfs.Mode) bool { return m != gtfs.ModeBus }
	}
	return func(gtfs.Mode) bool { return true }
}

// Index is a uniform grid over trip bounding boxes, stored in CSR form. It
// references the snapshot's trips and never copies paths. Safe for
// concurrent queries.
type Index struct {
	trips  []timetable.Trip
	maxDur int64 // longest End-Start, bounds how far back in Start a match can be

	// Grid of cols x rows cells starting at cell (x0, y0). Cell c holds
	// ids[off[c]:off[c+1]], ascending trip indexes, hence ascending Start.
	x0, y0     int
	cols, rows int
	off        []int32
	ids        []int32
}

func cellOf(v, origin float64) int { return int(math.Floor((v - origin) / cellSize)) }

func lonCell(v float64) int { return cellOf(v, -180) }
func latCell(v float64) int { return cellOf(v, -90) }

// tripCells returns the inclusive cell range of a trip's bbox.
func tripCells(t *timetable.Trip) (x0, y0, x1, y1 int) {
	return lonCell(t.BBox[0]), latCell(t.BBox[1]), lonCell(t.BBox[2]), latCell(t.BBox[3])
}

// New builds the index for s. s.Trips must be sorted by Start and not mutated.
func New(s *timetable.Snapshot) *Index {
	ix := &Index{trips: s.Trips}
	minX, minY, maxX, maxY := math.MaxInt, math.MaxInt, math.MinInt, math.MinInt
	for i := range s.Trips {
		t := &s.Trips[i]
		if len(t.Path) == 0 {
			continue
		}
		if d := t.End - t.Start; d > ix.maxDur {
			ix.maxDur = d
		}
		x0, y0, x1, y1 := tripCells(t)
		minX, minY = min(minX, x0), min(minY, y0)
		maxX, maxY = max(maxX, x1), max(maxY, y1)
	}
	if minX > maxX {
		return ix
	}
	ix.x0, ix.y0 = minX, minY
	ix.cols, ix.rows = maxX-minX+1, maxY-minY+1
	ix.off = make([]int32, ix.cols*ix.rows+1)
	// Two passes: count, then fill.
	for i := range s.Trips {
		t := &s.Trips[i]
		if len(t.Path) == 0 {
			continue
		}
		x0, y0, x1, y1 := tripCells(t)
		for y := y0; y <= y1; y++ {
			for x := x0; x <= x1; x++ {
				ix.off[(y-ix.y0)*ix.cols+(x-ix.x0)+1]++
			}
		}
	}
	for c := 1; c < len(ix.off); c++ {
		ix.off[c] += ix.off[c-1]
	}
	ix.ids = make([]int32, ix.off[len(ix.off)-1])
	fill := make([]int32, ix.cols*ix.rows)
	for i := range s.Trips {
		t := &s.Trips[i]
		if len(t.Path) == 0 {
			continue
		}
		x0, y0, x1, y1 := tripCells(t)
		for y := y0; y <= y1; y++ {
			for x := x0; x <= x1; x++ {
				c := (y-ix.y0)*ix.cols + (x - ix.x0)
				ix.ids[ix.off[c]+fill[c]] = int32(i)
				fill[c]++
			}
		}
	}
	return ix
}

// Query returns indexes into s.Trips, ascending and without duplicates, of
// trips with a path segment crossing box (edges included), an allowed mode,
// Start <= to and End+maxDelay >= from.
func (ix *Index) Query(box Box, from, to int64, mode func(gtfs.Mode) bool) []int {
	var out []int
	if ix.cols == 0 {
		return out
	}
	qx0, qy0 := max(lonCell(box.MinLon), ix.x0), max(latCell(box.MinLat), ix.y0)
	qx1, qy1 := min(lonCell(box.MaxLon), ix.x0+ix.cols-1), min(latCell(box.MaxLat), ix.y0+ix.rows-1)
	// Cell lists are ordered by Start, so only a Start window needs scanning.
	minStart := from - maxDelay - ix.maxDur
	for y := qy0; y <= qy1; y++ {
		for x := qx0; x <= qx1; x++ {
			c := (y-ix.y0)*ix.cols + (x - ix.x0)
			cell := ix.ids[ix.off[c]:ix.off[c+1]]
			lo := sort.Search(len(cell), func(i int) bool { return ix.trips[cell[i]].Start >= minStart })
			for _, id := range cell[lo:] {
				t := &ix.trips[id]
				if t.Start > to {
					break
				}
				if t.End+maxDelay < from || !mode(t.Mode) {
					continue
				}
				if t.BBox[0] > box.MaxLon || t.BBox[2] < box.MinLon || t.BBox[1] > box.MaxLat || t.BBox[3] < box.MinLat {
					continue
				}
				// A trip spans several cells: handle it only in the first
				// cell it shares with the query, so results are unique.
				tx0, ty0, _, _ := tripCells(t)
				if x != max(tx0, qx0) || y != max(ty0, qy0) {
					continue
				}
				if pathCrosses(t.Path, box) {
					out = append(out, int(id))
				}
			}
		}
	}
	sort.Ints(out)
	return out
}

// StartingBetween returns trips with Start in (a, b], ascending.
func (ix *Index) StartingBetween(a, b int64) []int {
	n := len(ix.trips)
	lo := sort.Search(n, func(i int) bool { return ix.trips[i].Start > a })
	hi := sort.Search(n, func(i int) bool { return ix.trips[i].Start > b })
	if hi <= lo {
		return nil
	}
	out := make([]int, hi-lo)
	for i := range out {
		out[i] = lo + i
	}
	return out
}

func pathCrosses(path [][2]float64, b Box) bool {
	if len(path) == 1 {
		return inBox(path[0], b)
	}
	for i := 1; i < len(path); i++ {
		if segmentHits(path[i-1], path[i], b) {
			return true
		}
	}
	return false
}

func inBox(p [2]float64, b Box) bool {
	return p[0] >= b.MinLon && p[0] <= b.MaxLon && p[1] >= b.MinLat && p[1] <= b.MaxLat
}

// segmentHits reports whether segment p-q intersects b, edges included
// (Liang-Barsky clipping).
func segmentHits(p, q [2]float64, b Box) bool {
	t0, t1 := 0.0, 1.0
	dx, dy := q[0]-p[0], q[1]-p[1]
	clip := func(d, dist float64) bool { // dist: p's signed distance inside the edge
		if d == 0 {
			return dist >= 0
		}
		r := dist / d
		if d < 0 {
			if r > t1 {
				return false
			}
			t0 = math.Max(t0, r)
		} else {
			if r < t0 {
				return false
			}
			t1 = math.Min(t1, r)
		}
		return true
	}
	return clip(-dx, p[0]-b.MinLon) && clip(dx, b.MaxLon-p[0]) &&
		clip(-dy, p[1]-b.MinLat) && clip(dy, b.MaxLat-p[1])
}
