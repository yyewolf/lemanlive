package formation

import (
	"testing"

	"lemanlive/internal/gtfs"
)

func TestEVU(t *testing.T) {
	for _, c := range []struct {
		agency string
		mode   gtfs.Mode
		evu    string
		ok     bool
	}{
		{"11", gtfs.ModeRail, "SBBP", true},
		{"78", gtfs.ModeRail, "SZU", true},
		{"73", gtfs.ModeRail, "TRN", true},
		{"823", gtfs.ModeRail, "", false}, // Basler Verkehrsbetriebe: not an EVU we ask
		{"", gtfs.ModeRail, "", false},
		{"11", gtfs.ModeBus, "", false},
		{"11", gtfs.ModeTram, "", false},
	} {
		evu, ok := EVU(c.agency, c.mode)
		if evu != c.evu || ok != c.ok {
			t.Errorf("EVU(%q, %v) = %q, %v; want %q, %v", c.agency, c.mode, evu, ok, c.evu, c.ok)
		}
	}
}
