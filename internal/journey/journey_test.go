package journey

import (
	"errors"
	"sync"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

var zurich = func() *time.Location {
	loc, err := time.LoadLocation("Europe/Zurich")
	if err != nil {
		panic(err)
	}
	return loc
}()

const day = gtfs.Day(20261202)

// world is a small hand-built timetable. Stops lie on one meridian, so a
// difference of 0.001 degrees of latitude is about 111 m of walking.
type world struct {
	t     *testing.T
	stops []timetable.Stop
	trips []timetable.Trip
}

func (w *world) stop(id string, lat float64) *world {
	w.stops = append(w.stops, timetable.Stop{ID: id, Name: "Stop " + id, Lat: lat, Lon: 6.1})
	return w
}

// platform adds a stop that shares a station (Didok number) with others.
func (w *world) platform(id, didok string, lat float64) *world {
	w.stops = append(w.stops, timetable.Stop{ID: id, Name: "Station " + didok, Didok: didok, Lat: lat, Lon: 6.1})
	return w
}

func hm(h, m int) int32 { return int32(h*3600 + m*60) }

// trip adds a run on service day d calling at the stops in order; times are
// "arrive = depart" at each call, in seconds after the service-day midnight.
func (w *world) trip(id string, d gtfs.Day, calls ...any) *world {
	var sts []timetable.StopTime
	for i := 0; i+1 < len(calls); i += 2 {
		name, at := calls[i].(string), calls[i+1].(int32)
		idx := -1
		for k, s := range w.stops {
			if s.ID == name {
				idx = k
			}
		}
		if idx < 0 {
			w.t.Fatalf("unknown stop %q", name)
		}
		sts = append(sts, timetable.StopTime{Stop: uint32(idx), Arr: at, Dep: at})
	}
	t0 := d.Midnight(zurich).Unix()
	w.trips = append(w.trips, timetable.Trip{
		ID: id, Feed: "t", GTFSTripID: id, Day: d, Line: id, Mode: gtfs.ModeBus, Stops: sts,
		Start: t0 + int64(sts[0].Dep), End: t0 + int64(sts[len(sts)-1].Arr),
	})
	return w
}

func (w *world) index() *Index {
	snap := timetable.Assemble([]*timetable.FeedData{{Stops: w.stops, Trips: w.trips}}, time.Now())
	return New(snap, zurich)
}

func clock(h, m int) time.Time { return time.Date(2026, 12, 2, h, m, 0, 0, zurich) }

// plan asks for the best journey from a point on the meridian to a stop.
func plan(t *testing.T, ix *Index, lat float64, to string, at time.Time, opt Options) []Journey {
	t.Helper()
	js, err := tryPlan(ix, lat, to, at, opt)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	return js
}

func tryPlan(ix *Index, lat float64, to string, at time.Time, opt Options) ([]Journey, error) {
	dest := ix.Resolve(to)
	if dest == nil {
		return nil, errors.New("unknown stop " + to)
	}
	return ix.Plan(lat, 6.1, dest, at, opt)
}

// shape renders a journey as "walk ride:<trip> ..." for compact assertions.
func shape(ix *Index, j Journey) string {
	out := ""
	for i, l := range j.Legs {
		if i > 0 {
			out += " "
		}
		if l.Walk {
			out += "walk"
		} else {
			out += "ride:" + ix.snap.Trips[l.Trip].ID
		}
	}
	return out
}

func wantArr(t *testing.T, j Journey, at time.Time) {
	t.Helper()
	if j.Arr != at.Unix() {
		t.Errorf("arrival = %s, want %s", time.Unix(j.Arr, 0).In(zurich).Format("15:04:05"), at.Format("15:04:05"))
	}
}

// checkChain verifies what every journey must satisfy: legs follow one another
// in time and place and the totals match the legs.
func checkChain(t *testing.T, ix *Index, j Journey) {
	t.Helper()
	if len(j.Legs) == 0 {
		t.Fatal("journey without legs")
	}
	if j.Dep != j.Legs[0].Dep || j.Arr != j.Legs[len(j.Legs)-1].Arr {
		t.Errorf("journey %d..%d does not match its legs %d..%d", j.Dep, j.Arr, j.Legs[0].Dep, j.Legs[len(j.Legs)-1].Arr)
	}
	rides := 0
	for i, l := range j.Legs {
		if l.Arr < l.Dep {
			t.Errorf("leg %d arrives before it leaves", i)
		}
		if !l.Walk {
			rides++
			tr := ix.snap.Trips[l.Trip]
			if l.Board >= l.Alight {
				t.Errorf("leg %d boards at %d, alights at %d", i, l.Board, l.Alight)
			}
			if int32(tr.Stops[l.Board].Stop) != l.From.Stop || int32(tr.Stops[l.Alight].Stop) != l.To.Stop {
				t.Errorf("leg %d: places do not match the trip's stops", i)
			}
		}
		if i == 0 {
			continue
		}
		p := j.Legs[i-1]
		if l.Dep < p.Arr {
			t.Errorf("leg %d leaves at %d before leg %d arrives at %d", i, l.Dep, i-1, p.Arr)
		}
		if p.To.Stop != l.From.Stop {
			t.Errorf("leg %d starts at stop %d but leg %d ended at %d", i, l.From.Stop, i-1, p.To.Stop)
		}
		if !l.Walk && !p.Walk && l.Dep-p.Arr < MinChange {
			t.Errorf("leg %d: change of %d s is under the minimum", i, l.Dep-p.Arr)
		}
	}
	if rides != j.Rides {
		t.Errorf("Rides = %d, legs have %d", j.Rides, rides)
	}
}

func TestDirectRide(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	ix := w.index()
	// 0.001 degrees north of A: about 111 m, 121 s on foot
	js := plan(t, ix, 46.201, "B", clock(7, 50), Options{})
	j := js[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "walk ride:bus1" {
		t.Fatalf("legs = %q", got)
	}
	wantArr(t, j, clock(8, 30))
	walk := j.Legs[0]
	if walk.Metres < 105 || walk.Metres > 118 {
		t.Errorf("walk = %d m, want about 111", walk.Metres)
	}
	if walk.From.Stop != -1 || walk.To.Name != "Stop A" {
		t.Errorf("walk goes %+v -> %+v", walk.From, walk.To)
	}
	// the walk is timed to end when the bus leaves, not when the user asked
	if walk.Arr != clock(8, 0).Unix() || walk.Dep != walk.Arr-int64(walk.Seconds) {
		t.Errorf("walk %d..%d (%d s), want it to end at 08:00", walk.Dep, walk.Arr, walk.Seconds)
	}
	ride := j.Legs[1]
	if ride.Dep != clock(8, 0).Unix() || ride.Arr != clock(8, 30).Unix() || ride.Board != 0 || ride.Alight != 1 {
		t.Errorf("ride = %+v", ride)
	}
}

func TestTooLateForTheWalk(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("early", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("late", day, "A", hm(9, 0), "B", hm(9, 30))
	ix := w.index()
	// the walk takes about 2 minutes: leaving at 07:59 misses the 08:00
	j := plan(t, ix, 46.201, "B", clock(7, 59), Options{})[0]
	if got := shape(ix, j); got != "walk ride:late" {
		t.Fatalf("legs = %q", got)
	}
}

func TestOneChange(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("bus2", day, "B", hm(8, 35), "C", hm(9, 0))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1 ride:bus2" {
		t.Fatalf("legs = %q", got)
	}
	if j.Rides != 2 {
		t.Errorf("Rides = %d", j.Rides)
	}
	wantArr(t, j, clock(9, 0))
}

func TestMinimumChangeTimeMissesConnection(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("tight", day, "B", hm(8, 31), "C", hm(8, 50)) // 1 minute: not enough
	w.trip("next", day, "B", hm(8, 45), "C", hm(9, 10))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1 ride:next" {
		t.Fatalf("legs = %q", got)
	}
}

func TestExactMinimumChangeIsEnough(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("just", day, "B", hm(8, 32), "C", hm(8, 50))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	if got := shape(ix, j); got != "ride:bus1 ride:just" {
		t.Fatalf("legs = %q", got)
	}
}

func TestWalkBetweenStops(t *testing.T) {
	w := &world{t: t}
	// B2 is 0.002 degrees (about 222 m, 241 s of walking) from B
	w.stop("A", 46.200).stop("B", 46.300).stop("B2", 46.302).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("tooSoon", day, "B2", hm(8, 35), "C", hm(8, 50)) // walk + change needs 6 min
	w.trip("ok", day, "B2", hm(8, 37), "C", hm(9, 0))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1 walk ride:ok" {
		t.Fatalf("legs = %q", got)
	}
	walk := j.Legs[1]
	if walk.From.Name != "Stop B" || walk.To.Name != "Stop B2" || walk.Metres < 215 || walk.Metres > 230 {
		t.Errorf("walk = %+v", walk)
	}
	if walk.Dep != clock(8, 30).Unix() || walk.Seconds < 235 || walk.Seconds > 250 {
		t.Errorf("walk leaves at %d for %d s", walk.Dep, walk.Seconds)
	}
}

func TestStopsTooFarApartAreNotWalked(t *testing.T) {
	w := &world{t: t}
	// B2 is about 1.1 km from B: beyond the footpath radius
	w.stop("A", 46.200).stop("B", 46.300).stop("B2", 46.310).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("far", day, "B2", hm(10, 0), "C", hm(10, 30))
	ix := w.index()
	if _, err := tryPlan(ix, 46.200, "C", clock(7, 50), Options{}); !errors.Is(err, ErrNoJourney) {
		t.Fatalf("err = %v, want ErrNoJourney", err)
	}
}

func TestAfterMidnight(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	// a night bus of the 2 December service day, running at 00:10 on the 3rd
	w.trip("night", day, "A", hm(24, 10), "B", hm(24, 40))
	// the first bus of the 3 December service day
	w.trip("morning", day.Add(1), "A", hm(5, 0), "B", hm(5, 30))
	ix := w.index()
	at := time.Date(2026, 12, 3, 0, 5, 0, 0, zurich)
	j := plan(t, ix, 46.200, "B", at, Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:night" {
		t.Fatalf("legs = %q", got)
	}
	wantArr(t, j, time.Date(2026, 12, 3, 0, 40, 0, 0, zurich))

	// after the night bus has left, the next service day's first bus is the answer
	at = time.Date(2026, 12, 3, 0, 15, 0, 0, zurich)
	j = plan(t, ix, 46.200, "B", at, Options{})[0]
	if got := shape(ix, j); got != "ride:morning" {
		t.Fatalf("legs = %q", got)
	}
	wantArr(t, j, time.Date(2026, 12, 3, 5, 30, 0, 0, zurich))
}

func TestChangeAcrossServiceDays(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("late", day, "A", hm(23, 30), "B", hm(24, 5))
	w.trip("first", day.Add(1), "B", hm(0, 10), "C", hm(0, 40))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(23, 0), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:late ride:first" {
		t.Fatalf("legs = %q", got)
	}
	wantArr(t, j, time.Date(2026, 12, 3, 0, 40, 0, 0, zurich))
}

func TestSameTripOnTwoDaysSharesStopTimes(t *testing.T) {
	// The snapshot shares one Stops slice between the days a GTFS trip runs.
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("d1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("d2", day.Add(1), "A", hm(8, 0), "B", hm(8, 30))
	w.trips[1].Stops = w.trips[0].Stops
	ix := w.index()
	j := plan(t, ix, 46.200, "B", clock(9, 0), Options{})[0]
	if got := shape(ix, j); got != "ride:d2" {
		t.Fatalf("legs = %q", got)
	}
	wantArr(t, j, time.Date(2026, 12, 3, 8, 30, 0, 0, zurich))
}

func TestDestinationReachedOnFoot(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.203)
	w.trip("away", day, "A", hm(8, 0), "A", hm(8, 1)) // nothing runs to B
	ix := w.index()
	j := plan(t, ix, 46.200, "B", clock(8, 0), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "walk" {
		t.Fatalf("legs = %q", got)
	}
	if j.Rides != 0 || j.Legs[0].From.Stop != -1 || j.Legs[0].To.Name != "Stop B" {
		t.Errorf("journey = %+v", j)
	}
	if j.Dep != clock(8, 0).Unix() || j.Legs[0].Metres < 325 || j.Legs[0].Metres > 345 {
		t.Errorf("walk = %+v", j.Legs[0])
	}
}

func TestWalkingBeatsWaiting(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.203)
	w.trip("slow", day, "A", hm(9, 0), "B", hm(9, 2))
	ix := w.index()
	j := plan(t, ix, 46.200, "B", clock(8, 0), Options{})[0]
	if got := shape(ix, j); got != "walk" {
		t.Fatalf("legs = %q", got)
	}
}

func TestEgressWalkFromNearbyStop(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("D", 46.302)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("pad", day, "D", hm(3, 0), "D", hm(3, 1))
	ix := w.index()
	j := plan(t, ix, 46.200, "D", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1 walk" {
		t.Fatalf("legs = %q", got)
	}
	last := j.Legs[1]
	if last.To.Name != "Stop D" || last.Arr != clock(8, 30).Unix()+int64(last.Seconds) {
		t.Errorf("egress = %+v", last)
	}
}

func TestAnyPlatformOfTheStationCounts(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200)
	w.platform("S:1", "8500001", 46.3000).platform("S:2", "8500001", 46.3005)
	w.trip("bus1", day, "A", hm(8, 0), "S:2", hm(8, 30))
	w.trip("pad", day, "S:1", hm(3, 0), "A", hm(3, 30))
	ix := w.index()
	j := plan(t, ix, 46.200, "S:1", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1" {
		t.Fatalf("legs = %q, want the ride to end the journey at the other platform", got)
	}
	wantArr(t, j, clock(8, 30))
}

func TestPlatformsFarApartStillInterchange(t *testing.T) {
	w := &world{t: t}
	// two platforms of one station 550 m apart: beyond the footpath radius
	w.stop("A", 46.200).stop("C", 46.400)
	w.platform("S:1", "8500001", 46.300).platform("S:2", "8500001", 46.305)
	w.trip("bus1", day, "A", hm(8, 0), "S:1", hm(8, 30))
	w.trip("bus2", day, "S:2", hm(8, 45), "C", hm(9, 0))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:bus1 walk ride:bus2" {
		t.Fatalf("legs = %q", got)
	}
}

func TestFewerChangesAmongEqualArrivals(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("x1", day, "A", hm(8, 0), "B", hm(8, 20))
	w.trip("x2", day, "B", hm(8, 30), "C", hm(9, 0))
	w.trip("direct", day, "A", hm(8, 5), "C", hm(9, 0))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	if got := shape(ix, j); got != "ride:direct" {
		t.Fatalf("legs = %q", got)
	}
}

func TestEarlierArrivalWinsOverFewerChanges(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("x1", day, "A", hm(8, 0), "B", hm(8, 20))
	w.trip("x2", day, "B", hm(8, 30), "C", hm(8, 55))
	w.trip("direct", day, "A", hm(8, 5), "C", hm(9, 0))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	if got := shape(ix, j); got != "ride:x1 ride:x2" {
		t.Fatalf("legs = %q", got)
	}
}

func TestLeavesAsLateAsTheConnectionAllows(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("b0800", day, "A", hm(8, 0), "B", hm(8, 20))
	w.trip("b0810", day, "A", hm(8, 10), "B", hm(8, 30))
	w.trip("b0820", day, "A", hm(8, 20), "B", hm(8, 40))
	w.trip("b0830", day, "A", hm(8, 30), "B", hm(8, 50)) // arrives 08:50: under 2 min before 08:51
	w.trip("train", day, "B", hm(8, 51), "C", hm(9, 30))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	checkChain(t, ix, j)
	if got := shape(ix, j); got != "ride:b0820 ride:train" {
		t.Fatalf("legs = %q, want the last bus that still makes the train", got)
	}
	if j.Dep != clock(8, 20).Unix() {
		t.Errorf("journey leaves at %d", j.Dep)
	}
}

func TestOvertakingTripsOfOnePattern(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("slow", day, "A", hm(8, 0), "B", hm(8, 40), "C", hm(9, 30))
	w.trip("fast", day, "A", hm(8, 10), "B", hm(8, 20), "C", hm(8, 40))
	ix := w.index()
	j := plan(t, ix, 46.200, "C", clock(7, 50), Options{})[0]
	if got := shape(ix, j); got != "ride:fast" {
		t.Fatalf("from A: legs = %q", got)
	}
	// From B at 08:25 only the slow one is still to come.
	j = plan(t, ix, 46.300, "C", clock(8, 25), Options{})[0]
	if got := shape(ix, j); got != "ride:slow" {
		t.Fatalf("from B: legs = %q", got)
	}
}

func TestBoardsMidRouteAndCountsStops(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400).stop("D", 46.500)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 10), "C", hm(8, 20), "D", hm(8, 30))
	ix := w.index()
	j := plan(t, ix, 46.300, "D", clock(8, 0), Options{})[0]
	checkChain(t, ix, j)
	ride := j.Legs[len(j.Legs)-1]
	if ride.Board != 1 || ride.Alight != 3 {
		t.Errorf("board %d alight %d, want 1 and 3", ride.Board, ride.Alight)
	}
}

func TestNoJourney(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("back", day, "C", hm(8, 0), "B", hm(8, 30)) // C is only left, never reached
	ix := w.index()
	if _, err := tryPlan(ix, 46.200, "C", clock(7, 50), Options{}); !errors.Is(err, ErrNoJourney) {
		t.Fatalf("err = %v, want ErrNoJourney", err)
	}
	// the last bus has gone
	if _, err := tryPlan(ix, 46.200, "B", clock(8, 1), Options{}); !errors.Is(err, ErrNoJourney) {
		t.Fatalf("err = %v, want ErrNoJourney", err)
	}
}

func TestNoStopNearOrigin(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	ix := w.index()
	if _, err := tryPlan(ix, 47.0, "B", clock(7, 50), Options{}); !errors.Is(err, ErrNoStopNear) {
		t.Fatalf("err = %v, want ErrNoStopNear", err)
	}
}

func TestAccessRadiusWidens(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	ix := w.index()
	// 0.02 degrees is about 2.2 km: outside the first radius, inside a wider one
	j := plan(t, ix, 46.180, "B", clock(7, 0), Options{})[0]
	if got := shape(ix, j); got != "walk ride:bus1" {
		t.Fatalf("legs = %q", got)
	}
}

func TestOutsideLoadedDays(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	ix := w.index()
	for _, at := range []time.Time{clock(8, 0).AddDate(1, 0, 0), clock(8, 0).AddDate(-1, 0, 0)} {
		if _, err := tryPlan(ix, 46.200, "B", at, Options{}); !errors.Is(err, ErrNoJourney) {
			t.Fatalf("at %s: err = %v, want ErrNoJourney", at, err)
		}
	}
}

func TestCancelledTripIsAvoided(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("gone", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("runs", day, "A", hm(8, 20), "B", hm(8, 50))
	ix := w.index()
	opt := Options{Cancelled: func(tr *timetable.Trip) bool { return tr.ID == "gone" }}
	j := plan(t, ix, 46.200, "B", clock(7, 50), opt)[0]
	if got := shape(ix, j); got != "ride:runs" {
		t.Fatalf("legs = %q", got)
	}
}

func TestLaterAlternatives(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("b1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("b2", day, "A", hm(8, 20), "B", hm(8, 50))
	w.trip("b3", day, "A", hm(8, 40), "B", hm(9, 10))
	w.trip("b4", day, "A", hm(9, 0), "B", hm(9, 30))
	ix := w.index()
	js := plan(t, ix, 46.201, "B", clock(7, 50), Options{Alternatives: 2})
	if len(js) != 3 {
		t.Fatalf("%d journeys, want 3", len(js))
	}
	for i, want := range []string{"walk ride:b1", "walk ride:b2", "walk ride:b3"} {
		checkChain(t, ix, js[i])
		if got := shape(ix, js[i]); got != want {
			t.Errorf("journey %d = %q, want %q", i, got, want)
		}
	}
	// fewer are returned when the day runs out
	js = plan(t, ix, 46.201, "B", clock(8, 45), Options{Alternatives: 2})
	if len(js) != 1 {
		t.Fatalf("%d journeys, want 1", len(js))
	}
}

func TestAlternativesStayWithinTheHorizon(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300)
	w.trip("today", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("tomorrow", day.Add(1), "A", hm(8, 0), "B", hm(8, 30))
	ix := w.index()
	// the same train a day later arrives 24 h 40 min after the asked time
	js := plan(t, ix, 46.200, "B", clock(7, 50), Options{Alternatives: 2})
	if len(js) != 1 || shape(ix, js[0]) != "ride:today" {
		t.Fatalf("%d journeys, first %q; want only today's", len(js), shape(ix, js[0]))
	}
	// asked later, tomorrow's is within reach and is the best
	js = plan(t, ix, 46.200, "B", clock(8, 35), Options{Alternatives: 2})
	if len(js) != 1 || shape(ix, js[0]) != "ride:tomorrow" {
		t.Fatalf("%d journeys, first %q; want tomorrow's", len(js), shape(ix, js[0]))
	}
}

func TestLaterDepartureWithSameArrivalReplacesTheFirst(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	// Two ways to the 09:00 train: an early bus, or a later tram on another line.
	w.stop("A2", 46.201)
	w.trip("bus", day, "A", hm(8, 0), "B", hm(8, 20))
	w.trip("tram", day, "A2", hm(8, 30), "B", hm(8, 50))
	w.trip("train", day, "B", hm(9, 0), "C", hm(9, 30))
	ix := w.index()
	js := plan(t, ix, 46.200, "C", clock(7, 50), Options{Alternatives: 1})
	if got := shape(ix, js[0]); got != "walk ride:tram ride:train" {
		t.Fatalf("first journey = %q, want the one that leaves later for the same arrival", got)
	}
}

func TestResolve(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200)
	w.platform("S:1", "8500001", 46.3000).platform("S:2", "8500001", 46.3005)
	w.trip("bus1", day, "A", hm(8, 0), "S:1", hm(8, 30), "S:2", hm(8, 31))
	ix := w.index()
	if got := ix.Resolve("nope"); got != nil {
		t.Errorf("unknown id resolved to %v", got)
	}
	if got := ix.Resolve("A"); len(got) != 1 {
		t.Errorf("A resolved to %v", got)
	}
	got := ix.Resolve("S:2")
	if len(got) != 2 || ix.snap.Stops[got[0]].ID != "S:2" {
		t.Errorf("S:2 resolved to %v, want both platforms with S:2 first", got)
	}
	// a station number names every platform of the station
	if got := ix.Resolve("8500001"); len(got) != 2 {
		t.Errorf("station number resolved to %v", got)
	}
}

// The stops API names a station without a station number by its parent_station.
func TestResolve_ParentStation(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200)
	w.stops = append(w.stops,
		timetable.Stop{ID: "P:1", Name: "Quay", Parent: "ParentP", Lat: 46.3000, Lon: 6.1},
		timetable.Stop{ID: "P:2", Name: "Quay", Parent: "ParentP", Lat: 46.3005, Lon: 6.1})
	w.trip("bus1", day, "A", hm(8, 0), "P:1", hm(8, 30), "P:2", hm(8, 31))
	ix := w.index()
	if got := ix.Resolve("ParentP"); len(got) != 2 {
		t.Errorf("parent station resolved to %v, want both of its stops", got)
	}
}

func TestEmptySnapshot(t *testing.T) {
	ix := New(&timetable.Snapshot{ByID: map[string]int{}}, zurich)
	if got := ix.Resolve("A"); got != nil {
		t.Errorf("resolved %v in an empty snapshot", got)
	}
	if _, err := ix.Plan(46.2, 6.1, []int32{0}, clock(8, 0), Options{}); err == nil {
		t.Error("planned a journey in an empty snapshot")
	}
}

func TestConcurrentPlans(t *testing.T) {
	w := &world{t: t}
	w.stop("A", 46.200).stop("B", 46.300).stop("C", 46.400)
	w.trip("bus1", day, "A", hm(8, 0), "B", hm(8, 30))
	w.trip("bus2", day, "B", hm(8, 35), "C", hm(9, 0))
	w.trip("bus3", day, "A", hm(8, 10), "B", hm(8, 40))
	ix := w.index()
	var wg sync.WaitGroup
	for g := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			to, want := "C", clock(9, 0)
			if g%2 == 1 {
				to, want = "B", clock(8, 30)
			}
			for range 200 {
				js, err := tryPlan(ix, 46.200, to, clock(7, 50), Options{Alternatives: 1})
				if err != nil || js[0].Arr != want.Unix() {
					t.Errorf("to %s: %v %+v", to, err, js)
					return
				}
			}
		}()
	}
	wg.Wait()
}
