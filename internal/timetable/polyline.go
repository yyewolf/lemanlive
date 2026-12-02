package timetable

import (
	"math"
	"strings"
)

// EncodePolyline encodes [lon, lat] points as a Google polyline, precision 5.
func EncodePolyline(path [][2]float64) string {
	var sb strings.Builder
	var prevLat, prevLon int64
	for _, p := range path {
		lat := int64(math.Round(p[1] * 1e5))
		lon := int64(math.Round(p[0] * 1e5))
		writePolylineValue(&sb, lat-prevLat)
		writePolylineValue(&sb, lon-prevLon)
		prevLat, prevLon = lat, lon
	}
	return sb.String()
}

func writePolylineValue(sb *strings.Builder, v int64) {
	u := uint64(v) << 1
	if v < 0 {
		u = ^u
	}
	for u >= 0x20 {
		sb.WriteByte(byte((0x20 | u&0x1f) + 63))
		u >>= 5
	}
	sb.WriteByte(byte(u + 63))
}
