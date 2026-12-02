package realtime

import (
	"reflect"
	"testing"
	"time"
)

const tr5 = "ch:20261202:tr5"

func TestApply_Expand(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	changes, unmatched := s.Apply("ch", tripMsg("tr5", "20261202", false,
		stu{seq: 2, dep: d(120)}, stu{seq: 4, arr: d(30)}))
	if unmatched != 0 {
		t.Errorf("unmatched = %d", unmatched)
	}
	want := [][2]int32{{0, 0}, {120, 120}, {120, 120}, {30, 30}, {30, 30}}
	got, cancelled, ok := s.For(tr5)
	if !ok || cancelled || !reflect.DeepEqual(got, want) {
		t.Errorf("For = %v %v %v, want %v", got, cancelled, ok, want)
	}
	if len(changes) != 1 || changes[0].TripID != tr5 || !reflect.DeepEqual(changes[0].Delays, want) {
		t.Errorf("changes = %+v", changes)
	}
}

func TestApply_Diff(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5, "tr3": 3})
	a := merge(tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}), tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(0)}))
	if ch, _ := s.Apply("ch", a); len(ch) != 2 {
		t.Fatalf("first apply: %d changes, want 2", len(ch))
	}
	if ch, _ := s.Apply("ch", a); len(ch) != 0 {
		t.Errorf("same message again: %+v", ch)
	}
	b := merge(tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(90)}), tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(0)}))
	ch, _ := s.Apply("ch", b)
	if len(ch) != 1 || ch[0].TripID != tr5 || ch[0].Delays[0] != [2]int32{90, 90} {
		t.Errorf("changed delay: %+v", ch)
	}
}

func TestApply_Subscribe(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	var calls int
	var feed string
	s.Subscribe(func(f string, ch []Change) { calls++; feed = f })
	m := tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)})
	s.Apply("ch", m)
	s.Apply("ch", m)
	if calls != 1 || feed != "ch" {
		t.Errorf("calls = %d feed = %q, want 1 call for ch", calls, feed)
	}
}

func TestApply_Cancel(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	ch, _ := s.Apply("ch", tripMsg("tr5", "20261202", true))
	if len(ch) != 1 || !ch[0].Cancelled || len(ch[0].Delays) != 5 {
		t.Errorf("changes = %+v", ch)
	}
	delays, cancelled, ok := s.For(tr5)
	if !ok || !cancelled || len(delays) != 5 {
		t.Errorf("For = %v %v %v", delays, cancelled, ok)
	}
}

func TestApply_Unmatched(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	m := merge(
		tripMsg("nope", "20261202", false, stu{seq: 1, dep: d(60)}),
		tripMsg("tr5", "20261202", false, stu{seq: 2, id: "9999999", dep: d(60)}, stu{seq: 9, dep: d(5)}),
	)
	ch, unmatched := s.Apply("ch", m)
	if unmatched != 2 { // unknown trip, sequence out of range without a stop id
		t.Errorf("unmatched = %d, want 2", unmatched)
	}
	if len(ch) != 1 {
		t.Errorf("changes = %+v", ch)
	}
	if _, _, ok := s.For("ch:20261202:nope"); ok {
		t.Error("unknown trip has delays")
	}
}

func TestApply_NoStartDate(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5}) // runs 10:00-10:40, now is 10:15
	ch, unmatched := s.Apply("ch", tripMsg("tr5", "", false, stu{seq: 1, dep: d(60)}))
	if unmatched != 0 || len(ch) != 1 || ch[0].TripID != tr5 {
		t.Errorf("changes = %+v unmatched = %d", ch, unmatched)
	}
	// a trip that does not run near now is not matched on any day
	s2, _ := newTestStore(t, map[string]int{"tr5": 5})
	s2.clock = func() time.Time { return time.Date(2026, 12, 2, 18, 0, 0, 0, zurich) }
	ch, unmatched = s2.Apply("ch", tripMsg("tr5", "", false, stu{seq: 1, dep: d(60)}))
	if unmatched != 1 || len(ch) != 0 {
		t.Errorf("far from now: changes = %+v unmatched = %d", ch, unmatched)
	}
}

func TestApply_NoStartDateYesterday(t *testing.T) {
	// 00:30 on the 3rd: only the trip of the 2nd, which ran after midnight, is active
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	s.clock = func() time.Time { return time.Date(2026, 12, 3, 10, 5, 0, 0, zurich) }
	ch, _ := s.Apply("ch", tripMsg("tr5", "", false, stu{seq: 1, dep: d(60)}))
	if len(ch) != 1 || ch[0].TripID != "ch:20261203:tr5" {
		t.Errorf("changes = %+v", ch)
	}
}

func TestApply_SnapshotSwapDropsOldTrips(t *testing.T) {
	s, tt := newTestStore(t, map[string]int{"tr5": 5, "tr3": 3})
	s.Apply("ch", merge(
		tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}),
		tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(60)})))
	rebuild(t, tt, map[string]int{"tr3": 3})
	if _, _, ok := s.For(tr5); ok {
		t.Error("trip gone from the snapshot still has delays")
	}
	if _, _, ok := s.For("ch:20261202:tr3"); !ok {
		t.Error("trip still in the snapshot lost its delays")
	}
}

func TestApply_AbsentTripKeepsDelays(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5, "tr3": 3})
	s.Apply("ch", merge(
		tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}),
		tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(60)})))
	ch, _ := s.Apply("ch", tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(60)}))
	if len(ch) != 0 {
		t.Errorf("changes = %+v", ch)
	}
	if got, _, ok := s.For(tr5); !ok || got[0] != [2]int32{60, 60} {
		t.Errorf("For = %v %v", got, ok)
	}
}

func TestApply_StopIDByDidok(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	ch, unmatched := s.Apply("ch", tripMsg("tr5", "20261202", false,
		stu{id: "850003", dep: d(100)}, stu{id: "123", dep: d(5)}))
	if unmatched != 1 {
		t.Errorf("unmatched = %d, want 1", unmatched)
	}
	want := [][2]int32{{0, 0}, {0, 0}, {100, 100}, {100, 100}, {100, 100}}
	if len(ch) != 1 || !reflect.DeepEqual(ch[0].Delays, want) {
		t.Errorf("changes = %+v, want %v", ch, want)
	}
}

func TestApply_SequenceNotDense(t *testing.T) {
	// the stop id wins over a sequence that does not equal position+1
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	ch, unmatched := s.Apply("ch", tripMsg("tr5", "20261202", false, stu{seq: 40, id: "850004", dep: d(70)}))
	want := [][2]int32{{0, 0}, {0, 0}, {0, 0}, {70, 70}, {70, 70}}
	if unmatched != 0 || len(ch) != 1 || !reflect.DeepEqual(ch[0].Delays, want) {
		t.Errorf("changes = %+v unmatched = %d", ch, unmatched)
	}
}

func TestApply_SkippedIgnoredAndMissingSide(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	ch, _ := s.Apply("ch", tripMsg("tr5", "20261202", false,
		stu{seq: 2, dep: d(50), skipped: true}, stu{seq: 3, arr: d(40)}))
	want := [][2]int32{{0, 0}, {0, 0}, {40, 40}, {40, 40}, {40, 40}}
	if len(ch) != 1 || !reflect.DeepEqual(ch[0].Delays, want) {
		t.Errorf("changes = %+v, want %v", ch, want)
	}
}

func TestApply_AbsoluteTimeOnly(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	mid := time.Date(2026, 12, 2, 12, 0, 0, 0, zurich).Add(-12 * time.Hour)
	sched := mid.Add(10*time.Hour + 20*time.Minute) // stop 3: 10:20
	ch, _ := s.Apply("ch", tripMsg("tr5", "20261202", false,
		stu{seq: 3, arrT: sched.Add(90 * time.Second).Unix(), depT: sched.Add(150 * time.Second).Unix()}))
	want := [][2]int32{{0, 0}, {0, 0}, {90, 150}, {150, 150}, {150, 150}}
	if len(ch) != 1 || !reflect.DeepEqual(ch[0].Delays, want) {
		t.Errorf("changes = %+v, want %v", ch, want)
	}
}

func TestFeedStatus(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	if _, enabled := s.FeedStatus("ch"); enabled {
		t.Error("enabled before polling started")
	}
	s.Apply("ch", tripMsg("tr5", "20261202", false))
	if at, _ := s.FeedStatus("ch"); !at.Equal(testNow) {
		t.Errorf("last ok = %v", at)
	}
}

func TestApply_PlatformStopIDFallsBackToSequence(t *testing.T) {
	// the real feed also sends platform ids that are no didok number
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	ch, unmatched := s.Apply("ch", tripMsg("tr5", "20261202", false, stu{seq: 3, id: "ch:1:sloid:3:0:5", dep: d(40)}))
	want := [][2]int32{{0, 0}, {0, 0}, {40, 40}, {40, 40}, {40, 40}}
	if unmatched != 0 || len(ch) != 1 || !reflect.DeepEqual(ch[0].Delays, want) {
		t.Errorf("changes = %+v unmatched = %d", ch, unmatched)
	}
}

func TestApply_SwapWithDifferentStopCount(t *testing.T) {
	s, tt := newTestStore(t, map[string]int{"tr5": 5, "tr3": 3})
	s.Apply("ch", merge(
		tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}),
		tripMsg("tr3", "20261202", false, stu{seq: 1, dep: d(60)})))
	rebuild(t, tt, map[string]int{"tr5": 4, "tr3": 3}) // tr5 survives with 4 stops
	if got, _, ok := s.For(tr5); ok {
		t.Errorf("trip with a new stop count kept its old array: %v", got)
	}
	if _, _, ok := s.For("ch:20261202:tr3"); !ok {
		t.Error("unchanged trip lost its delays")
	}
	s.mu.RLock()
	_, kept := s.trips[tr5]
	s.mu.RUnlock()
	if kept {
		t.Error("stale state not dropped on swap")
	}
	ch, _ := s.Apply("ch", tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}))
	if got, _, ok := s.For(tr5); !ok || len(got) != 4 || len(ch) != 1 {
		t.Errorf("new update: %v %v %+v", got, ok, ch)
	}
}
