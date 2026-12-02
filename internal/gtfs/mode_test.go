package gtfs

import "testing"

func TestModeOf(t *testing.T) {
	for _, c := range []struct {
		rt   int
		want Mode
		ok   bool
	}{
		{2, ModeRail, true}, {109, ModeRail, true},
		{0, ModeTram, true}, {900, ModeTram, true},
		{1, ModeMetro, true}, {401, ModeMetro, true},
		{3, ModeBus, true}, {11, ModeBus, true}, {250, ModeBus, true}, {700, ModeBus, true}, {899, ModeBus, true},
		{4, ModeBoat, true}, {1000, ModeBoat, true}, {1199, ModeBoat, true},
		{7, ModeFunicular, true}, {1400, ModeFunicular, true},
		{5, ModeCableCar, true}, {6, ModeCableCar, true}, {12, ModeCableCar, true}, {1300, ModeCableCar, true},
		{1501, 0, false}, {1700, 0, false}, {8, 0, false},
	} {
		m, ok := ModeOf(c.rt)
		if ok != c.ok || (ok && m != c.want) {
			t.Errorf("ModeOf(%d) = %v, %v", c.rt, m, ok)
		}
	}
}
