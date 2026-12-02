package timetable

import "lemanlive/internal/geo"

// Haversine returns the great-circle distance in metres between two
// [lon, lat] points.
func Haversine(a, b [2]float64) float64 { return geo.Haversine(a, b) }
