package journey

import (
	"math"
	"slices"
	"sort"

	"lemanlive/internal/geo"
	"lemanlive/internal/timetable"
)

// Cell size in degrees: about 550 m of latitude, and about 580 m of longitude
// at 46 degrees north. A search works out how many cells its radius spans at
// its own latitude, so the grid is correct anywhere, only less tight away
// from Switzerland.
const (
	cellLat = 0.005
	cellLon = 0.0075
)

const metresPerDegree = 111195.0 // of latitude

// grid finds the stops near a point. Stops are sorted by cell; keys holds the
// distinct cells in order and off where each cell's stops start.
type grid struct {
	stops []timetable.Stop
	keys  []uint64
	off   []int32
	ids   []int32
}

type neighbour struct {
	stop   int32
	metres float64
}

func cellKey(lat, lon float64) uint64 {
	// the offsets keep both parts positive for any valid coordinate
	return uint64(uint32(math.Floor((lat+90)/cellLat)))<<32 | uint64(uint32(math.Floor((lon+180)/cellLon)))
}

func newGrid(stops []timetable.Stop) grid {
	g := grid{stops: stops, ids: make([]int32, len(stops))}
	keyOf := make([]uint64, len(stops))
	for i := range stops {
		g.ids[i] = int32(i)
		keyOf[i] = cellKey(stops[i].Lat, stops[i].Lon)
	}
	slices.SortFunc(g.ids, func(a, b int32) int {
		switch {
		case keyOf[a] < keyOf[b]:
			return -1
		case keyOf[a] > keyOf[b]:
			return 1
		}
		return int(a - b)
	})
	for i, id := range g.ids {
		if i == 0 || keyOf[id] != keyOf[g.ids[i-1]] {
			g.keys = append(g.keys, keyOf[id])
			g.off = append(g.off, int32(i))
		}
	}
	g.off = append(g.off, int32(len(g.ids)))
	g.keys, g.off = slices.Clip(g.keys), slices.Clip(g.off)
	return g
}

func (g *grid) bytes() int { return cap(g.keys)*8 + cap(g.off)*4 + cap(g.ids)*4 }

// within appends to out the stops at most radius metres (straight line) from p.
func (g *grid) within(out []neighbour, p geo.Point, radius float64) []neighbour {
	if len(g.ids) == 0 || math.IsNaN(p[0]) || math.IsNaN(p[1]) {
		return out
	}
	dLat := radius / metresPerDegree
	cos := math.Cos(p[1] * math.Pi / 180)
	if cos < 0.01 {
		cos = 0.01 // next to a pole: search wide rather than divide by zero
	}
	dLon := dLat / cos
	row0, row1 := math.Floor((p[1]-dLat+90)/cellLat), math.Floor((p[1]+dLat+90)/cellLat)
	col0, col1 := math.Floor((p[0]-dLon+180)/cellLon), math.Floor((p[0]+dLon+180)/cellLon)
	if row0 < 0 || col0 < 0 || row1-row0 > 4096 || col1-col0 > 4096 {
		return out // not a place on the map, or an absurd radius
	}
	for row := row0; row <= row1; row++ {
		lo := uint64(uint32(row))<<32 | uint64(uint32(col0))
		hi := uint64(uint32(row))<<32 | uint64(uint32(col1))
		i := sort.Search(len(g.keys), func(i int) bool { return g.keys[i] >= lo })
		for ; i < len(g.keys) && g.keys[i] <= hi; i++ {
			for _, s := range g.ids[g.off[i]:g.off[i+1]] {
				st := &g.stops[s]
				if d := geo.Haversine(p, geo.Point{st.Lon, st.Lat}); d <= radius {
					out = append(out, neighbour{s, d})
				}
			}
		}
	}
	return out
}
