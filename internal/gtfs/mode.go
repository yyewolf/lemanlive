package gtfs

// Mode is a drawn vehicle category.
type Mode uint8

const (
	ModeRail Mode = iota
	ModeTram
	ModeMetro
	ModeBus
	ModeBoat
	ModeFunicular
	ModeCableCar
)

// ModeOf maps basic and extended route_type. ok is false for types not drawn.
func ModeOf(routeType int) (Mode, bool) {
	switch t := routeType; {
	case t == 2, t >= 100 && t <= 199:
		return ModeRail, true
	case t == 0, t >= 900 && t <= 999:
		return ModeTram, true
	case t == 1, t >= 400 && t <= 499:
		return ModeMetro, true
	case t == 3, t == 11, t >= 200 && t <= 299, t >= 700 && t <= 899:
		return ModeBus, true
	case t == 4, t >= 1000 && t <= 1199:
		return ModeBoat, true
	case t == 7, t >= 1400 && t <= 1499:
		return ModeFunicular, true
	case t == 5, t == 6, t == 12, t >= 1300 && t <= 1399:
		return ModeCableCar, true
	}
	return 0, false
}
