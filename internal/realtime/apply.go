package realtime

import (
	"log/slog"
	"slices"
	"sort"
	"strconv"
	"time"

	gtfsrt "github.com/MobilityData/gtfs-realtime-bindings/golang/gtfs"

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

const matchSlack = 2 * time.Hour // trips without start_date must run within this of now

type update struct {
	id        string
	delays    [][2]int32
	cancelled bool
}

type stats struct {
	updates, unmatchedTrips, stopUpdates, unmatchedStops, nonzero int
}

// Apply merges msg into feed's state and returns what changed since last
// time. unmatched counts trip updates and stop updates that match nothing in
// the timetable. Trips absent from msg keep their last delays.
func (s *Store) Apply(feed string, msg *gtfsrt.FeedMessage) (changes []Change, unmatched int) {
	snap := s.tt.Snapshot()
	now := s.clock()
	var (
		st   stats
		ups  []update
		seen = map[string]int{}
	)
	for _, e := range msg.GetEntity() {
		tu := e.GetTripUpdate()
		if tu == nil || tu.GetTrip() == nil {
			continue
		}
		st.updates++
		id, trip := resolve(snap, feed, tu.GetTrip(), now)
		if trip == nil {
			st.unmatchedTrips++
			continue
		}
		delays, nStops, bad := expand(snap, trip, tu.GetStopTimeUpdate())
		st.stopUpdates += nStops
		st.unmatchedStops += bad
		u := update{id, delays, tu.GetTrip().GetScheduleRelationship() == gtfsrt.TripDescriptor_CANCELED}
		if i, dup := seen[id]; dup {
			ups[i] = u
			continue
		}
		seen[id] = len(ups)
		ups = append(ups, u)
	}
	for _, u := range ups {
		if slices.ContainsFunc(u.delays, func(d [2]int32) bool { return d != [2]int32{} }) {
			st.nonzero++
		}
	}

	s.mu.Lock()
	cur := s.tt.Snapshot() // a swap may have happened while computing
	for _, u := range ups {
		if i, ok := cur.ByID[u.id]; !ok || len(cur.Trips[i].Stops) != len(u.delays) {
			continue
		}
		old, had := s.trips[u.id]
		if had && old.cancelled == u.cancelled && slices.Equal(old.delays, u.delays) {
			continue
		}
		s.trips[u.id] = tripState{u.delays, u.cancelled}
		changes = append(changes, Change{TripID: u.id, Delays: u.delays, Cancelled: u.cancelled})
	}
	s.feed(feed).lastOK = now
	subs := slices.Clone(s.subs)
	s.mu.Unlock()

	unmatched = st.unmatchedTrips + st.unmatchedStops
	slog.Info("realtime applied", "feed", feed, "trip_updates", st.updates,
		"unmatched_trips", st.unmatchedTrips, "stop_updates", st.stopUpdates,
		"unmatched_stops", st.unmatchedStops, "trips_with_delay", st.nonzero, "changes", len(changes))
	if len(changes) > 0 {
		for _, fn := range subs {
			fn(feed, changes)
		}
	}
	return changes, unmatched
}

// resolve finds the snapshot trip a TripDescriptor refers to.
func resolve(snap *timetable.Snapshot, feed string, td *gtfsrt.TripDescriptor, now time.Time) (string, *timetable.Trip) {
	if td.GetStartDate() != "" {
		id := feed + ":" + td.GetStartDate() + ":" + td.GetTripId()
		if i, ok := snap.ByID[id]; ok {
			return id, &snap.Trips[i]
		}
		return "", nil
	}
	today := gtfs.DayOf(now, zurich)
	for _, day := range []gtfs.Day{today, today.Add(-1)} {
		id := feed + ":" + strconv.Itoa(int(day)) + ":" + td.GetTripId()
		i, ok := snap.ByID[id]
		if !ok {
			continue
		}
		t := &snap.Trips[i]
		if now.Unix() >= t.Start-int64(matchSlack/time.Second) && now.Unix() <= t.End+int64(matchSlack/time.Second) {
			return id, t
		}
	}
	return "", nil
}

type report struct {
	idx      int
	arr, dep int32
}

// expand turns stop time updates into the per-stop delay array of t. It
// returns the number of stop updates considered and how many matched no stop.
func expand(snap *timetable.Snapshot, t *timetable.Trip, ups []*gtfsrt.TripUpdate_StopTimeUpdate) (out [][2]int32, considered, unmatched int) {
	mid := t.Day.Midnight(zurich).Unix()
	var reps []report
	prev := -1
	for _, u := range ups {
		if u.GetScheduleRelationship() == gtfsrt.TripUpdate_StopTimeUpdate_SKIPPED {
			continue
		}
		considered++
		idx := stopIndex(snap, t, u, prev+1)
		if idx < 0 {
			unmatched++
			continue
		}
		prev = idx
		arr, okA := eventDelay(u.GetArrival(), mid, t.Stops[idx].Arr)
		dep, okD := eventDelay(u.GetDeparture(), mid, t.Stops[idx].Dep)
		switch {
		case okA && !okD:
			dep = arr
		case okD && !okA:
			arr = dep
		case !okA && !okD:
			continue
		}
		reps = append(reps, report{idx, arr, dep})
	}
	sort.SliceStable(reps, func(i, j int) bool { return reps[i].idx < reps[j].idx })

	out = make([][2]int32, len(t.Stops))
	var cur [2]int32
	r := 0
	for i := range out {
		for r < len(reps) && reps[r].idx < i {
			r++
		}
		if r < len(reps) && reps[r].idx == i {
			// the last report of a stop wins
			for r+1 < len(reps) && reps[r+1].idx == i {
				r++
			}
			out[i] = [2]int32{reps[r].arr, reps[r].dep}
			cur = [2]int32{reps[r].dep, reps[r].dep}
			continue
		}
		out[i] = cur
	}
	return out, considered, unmatched
}

// eventDelay returns the delay of one arrival or departure: the reported
// delay, else the absolute time minus the scheduled time.
func eventDelay(ev *gtfsrt.TripUpdate_StopTimeEvent, mid int64, sched int32) (int32, bool) {
	if ev == nil {
		return 0, false
	}
	if ev.Delay != nil {
		return ev.GetDelay(), true
	}
	if ev.Time != nil {
		return int32(ev.GetTime() - (mid + int64(sched))), true
	}
	return 0, false
}

// stopIndex finds the position in t.Stops that u refers to, or -1. The
// stop_sequence (1-based, dense in the Swiss feed) is used when present. If
// the stop_id also names another stop of the trip by didok number the id wins,
// which covers feeds whose sequences are not dense; a stop_id that matches no
// didok (the Swiss feed also sends platform ids such as "ch:1:sloid:...") does
// not override the sequence. Without a usable sequence, stop_id is compared
// with the stops' didok number, searching from index from on, then from the start.
func stopIndex(snap *timetable.Snapshot, t *timetable.Trip, u *gtfsrt.TripUpdate_StopTimeUpdate, from int) int {
	id := u.GetStopId()
	seq := -1
	if u.StopSequence != nil {
		if i := int(u.GetStopSequence()) - 1; i >= 0 && i < len(t.Stops) {
			seq = i
			if id == "" || snap.Stops[t.Stops[i].Stop].Didok == id {
				return i
			}
		}
	}
	if id == "" {
		return -1
	}
	for _, rng := range [2][2]int{{from, len(t.Stops)}, {0, min(from, len(t.Stops))}} {
		for i := rng[0]; i < rng[1]; i++ {
			if snap.Stops[t.Stops[i].Stop].Didok == id {
				return i
			}
		}
	}
	return seq
}
