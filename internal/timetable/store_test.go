package timetable

import (
	"context"
	"encoding/gob"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/railgraph"
)

var testNow = time.Date(2026, 12, 2, 12, 0, 0, 0, zurich)

func fixtureServer(t *testing.T) (*feedServer, []FeedConfig) {
	t.Helper()
	body, err := os.ReadFile(zipDir(t, "testdata/feed-mini"))
	if err != nil {
		t.Fatal(err)
	}
	srv := newFeedServer(t, "gtfs_20261128.zip", body)
	return srv, []FeedConfig{{ID: "ch", Name: "Mini", StaticURL: srv.URL + "/permalink", Attribution: "mini attribution"}}
}

func TestStore_RebuildAndCache(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	s := NewStore(dir)
	if snap := s.Snapshot(); snap == nil || len(snap.Trips) != 0 {
		t.Fatalf("initial snapshot = %+v", snap)
	}
	var swaps atomic.Int32
	s.OnSwap(func(*Snapshot) { swaps.Add(1) })
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	a := s.Snapshot()
	if len(a.Trips) == 0 || swaps.Load() != 1 {
		t.Fatalf("trips=%d swaps=%d", len(a.Trips), swaps.Load())
	}
	if msg, _ := s.LastError(); msg != "" {
		t.Errorf("LastError = %q", msg)
	}
	if _, err := os.Stat(filepath.Join(dir, "snapshot.gob.tmp")); !os.IsNotExist(err) {
		t.Errorf("tmp cache left: %v", err)
	}

	s2 := NewStore(dir)
	if err := s2.LoadCache(); err != nil {
		t.Fatal(err)
	}
	b := s2.Snapshot()
	if len(b.Trips) != len(a.Trips) || !b.Built.Equal(a.Built) || len(b.Stops) != len(a.Stops) || len(b.Feeds) != 1 {
		t.Fatalf("loaded trips=%d stops=%d feeds=%d, built trips=%d", len(b.Trips), len(b.Stops), len(b.Feeds), len(a.Trips))
	}
	for i, want := range a.Trips {
		got := b.Trips[i]
		if got.ID != want.ID || got.Start != want.Start || got.BBox != want.BBox || got.Mode != want.Mode ||
			got.Headsign != want.Headsign || got.Number != want.Number || got.AgencyID != want.AgencyID || len(got.Stops) != len(want.Stops) || len(got.Path) != len(want.Path) {
			t.Fatalf("trip %d differs:\n got %+v\nwant %+v", i, got, want)
		}
		for j := range want.Stops {
			if got.Stops[j] != want.Stops[j] || got.Path[j] != want.Path[j] {
				t.Fatalf("trip %d stop %d differs", i, j)
			}
		}
		if b.ByID[want.ID] != i {
			t.Fatalf("ByID[%s] = %d, want %d", want.ID, b.ByID[want.ID], i)
		}
	}
	if tr := b.Trips[b.ByID["ch:20261202:t_rail"]]; tr.Number != "1" || tr.AgencyID != "78" {
		t.Errorf("t_rail number/agency after the round trip = %q/%q, want 1/78", tr.Number, tr.AgencyID)
	}
	// days of one GTFS trip must still share Stops after a round trip
	var first *StopTime
	for _, tr := range b.Trips {
		if tr.GTFSTripID == "t_rail" {
			if first == nil {
				first = &tr.Stops[0]
			} else if first != &tr.Stops[0] {
				t.Error("Stops no longer shared between days")
			}
		}
	}
}

func TestStore_LoadCacheBad(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	s := NewStore(dir)
	if err := s.LoadCache(); err == nil {
		t.Error("missing cache: want error")
	}
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	good, _ := os.ReadFile(filepath.Join(dir, "snapshot.gob"))

	fresh := NewStore(dir)
	os.WriteFile(filepath.Join(dir, "snapshot.gob"), good[:len(good)/2], 0o644)
	if err := fresh.LoadCache(); err == nil {
		t.Error("truncated cache: want error")
	}
	os.WriteFile(filepath.Join(dir, "snapshot.gob"), []byte("not gob at all, just text"), 0o644)
	if err := fresh.LoadCache(); err == nil {
		t.Error("garbage cache: want error")
	}
	if len(fresh.Snapshot().Trips) != 0 {
		t.Error("bad cache changed the snapshot")
	}

	var wrongVersion = cacheHeader{Version: CacheVersion + 1}
	f, _ := os.Create(filepath.Join(dir, "snapshot.gob"))
	if err := encodeHeaderForTest(f, wrongVersion); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if err := fresh.LoadCache(); err == nil {
		t.Error("wrong version: want error")
	}
}

func TestStore_FeedDownWithCache(t *testing.T) {
	srv, cfgs := fixtureServer(t)
	dir := t.TempDir()
	if err := NewStore(dir).Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	srv.status.Store(500)
	s := NewStore(dir)
	if err := s.LoadCache(); err != nil {
		t.Fatal(err)
	}
	n := len(s.Snapshot().Trips)
	if err := s.Rebuild(context.Background(), cfgs, testNow); err == nil {
		t.Fatal("rebuild against a 500 feed succeeded")
	}
	if len(s.Snapshot().Trips) != n || n == 0 {
		t.Errorf("snapshot changed: %d -> %d", n, len(s.Snapshot().Trips))
	}
	if msg, at := s.LastError(); msg == "" || at.IsZero() {
		t.Errorf("LastError = %q, %v", msg, at)
	}
}

func TestStore_FeedDownNoCache(t *testing.T) {
	srv, cfgs := fixtureServer(t)
	srv.status.Store(500)
	s := NewStore(t.TempDir())
	s.now = func() time.Time { return testNow }
	s.after = func(time.Duration) <-chan time.Time { return nil } // never fires
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	waitFor(t, s.Ready)
	snap := s.Snapshot()
	if snap == nil || len(snap.Trips) != 0 {
		t.Errorf("snapshot = %+v", snap)
	}
	if msg, _ := s.LastError(); msg == "" {
		t.Error("LastError empty")
	}
	select {
	case <-done:
		t.Fatal("Run exited")
	case <-time.After(20 * time.Millisecond):
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run ignored cancel")
	}
}

func TestStore_SwapIsAtomic(t *testing.T) {
	_, cfgs := fixtureServer(t)
	s := NewStore(t.TempDir())
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	before := len(s.Snapshot().Trips)
	later := testNow.Add(48 * time.Hour) // days 3..5 instead of 1..3
	var seen sync.Map
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				snap := s.Snapshot()
				seen.Store(len(snap.Trips), true)
				if len(snap.ByID) != len(snap.Trips) {
					t.Errorf("torn snapshot: %d trips, %d ids", len(snap.Trips), len(snap.ByID))
					return
				}
			}
		}()
	}
	if err := s.Rebuild(context.Background(), cfgs, later); err != nil {
		t.Fatal(err)
	}
	close(stop)
	wg.Wait()
	after := len(s.Snapshot().Trips)
	if before == after {
		t.Fatalf("test needs two different trip counts, both %d", before)
	}
	seen.Range(func(k, _ any) bool {
		if n := k.(int); n != before && n != after {
			t.Errorf("reader saw %d trips, want %d or %d", n, before, after)
		}
		return true
	})
}

func TestStore_RunSchedule(t *testing.T) {
	srv, cfgs := fixtureServer(t)
	s := NewStore(t.TempDir())
	s.now = func() time.Time { return testNow }
	hourly, daily := make(chan time.Time), make(chan time.Time)
	var durs sync.Map
	s.after = func(d time.Duration) <-chan time.Time {
		durs.Store(d, true)
		if d == checkEvery {
			return hourly
		}
		return daily
	}
	swapped := make(chan struct{}, 8)
	s.OnSwap(func(*Snapshot) { swapped <- struct{}{} })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	defer func() { cancel(); <-done }()

	expect := func(what string, want bool) {
		t.Helper()
		select {
		case <-swapped:
			if !want {
				t.Fatalf("%s: unexpected swap", what)
			}
		case <-time.After(map[bool]time.Duration{true: 2 * time.Second, false: 50 * time.Millisecond}[want]):
			if want {
				t.Fatalf("%s: no swap", what)
			}
		}
	}
	expect("start-up rebuild", true)
	waitFor(t, s.Ready)
	if want := NextRebuild(testNow).Sub(testNow); want != 15*time.Hour+30*time.Minute {
		t.Errorf("daily wait = %v", want)
	} else if _, ok := durs.Load(want); !ok {
		t.Errorf("daily timer not armed for %v", want)
	}

	hourly <- time.Time{} // feed unchanged
	expect("unchanged hourly check", false)
	srv.name.Store("gtfs_20261201.zip")
	hourly <- time.Time{}
	expect("changed hourly check", true)
	daily <- time.Time{}
	expect("daily rebuild", true)
}

func TestStore_RunUsesFreshCache(t *testing.T) {
	srv, cfgs := fixtureServer(t)
	dir := t.TempDir()
	if err := NewStore(dir).Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	srv.status.Store(500) // a rebuild would fail
	s := NewStore(dir)
	s.now = func() time.Time { return testNow }
	s.after = func(time.Duration) <-chan time.Time { return nil }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	waitFor(t, s.Ready)
	cancel()
	<-done
	if len(s.Snapshot().Trips) == 0 {
		t.Error("cache not served")
	}
	if msg, _ := s.LastError(); msg != "" {
		t.Errorf("rebuild attempted on a fresh cache: %q", msg)
	}
}

func TestNextRebuild(t *testing.T) {
	at := func(y int, m time.Month, d, h, mi int) time.Time { return time.Date(y, m, d, h, mi, 0, 0, zurich) }
	cases := []struct {
		name      string
		now, want time.Time
	}{
		{"morning", at(2026, 12, 2, 1, 0), at(2026, 12, 2, 3, 30)},
		{"just before", at(2026, 12, 2, 3, 29), at(2026, 12, 2, 3, 30)},
		{"exactly", at(2026, 12, 2, 3, 30), at(2026, 12, 3, 3, 30)},
		{"afternoon", at(2026, 12, 2, 12, 0), at(2026, 12, 3, 3, 30)},
		{"month end", at(2026, 12, 31, 23, 0), at(2027, 1, 1, 3, 30)},
		{"before spring forward", at(2026, 3, 28, 22, 0), at(2026, 3, 29, 3, 30)},
		{"spring forward night", at(2026, 3, 29, 1, 0), at(2026, 3, 29, 3, 30)},
		{"after spring forward", at(2026, 3, 29, 4, 0), at(2026, 3, 30, 3, 30)},
		{"fall back night", at(2026, 10, 25, 1, 0), at(2026, 10, 25, 3, 30)},
		{"after fall back", at(2026, 10, 25, 3, 30), at(2026, 10, 26, 3, 30)},
		{"UTC input", time.Date(2026, 12, 2, 2, 31, 0, 0, time.UTC), at(2026, 12, 3, 3, 30)},
	}
	for _, c := range cases {
		if got := NextRebuild(c.now); !got.Equal(c.want) {
			t.Errorf("%s: NextRebuild(%v) = %v, want %v", c.name, c.now, got, c.want)
		}
	}
	// wall clock gap on the DST days is 23 h and 25 h
	if d := NextRebuild(at(2026, 3, 28, 3, 30)).Sub(at(2026, 3, 28, 3, 30)); d != 23*time.Hour {
		t.Errorf("spring forward day gap = %v", d)
	}
	if d := NextRebuild(at(2026, 10, 24, 3, 30)).Sub(at(2026, 10, 24, 3, 30)); d != 25*time.Hour {
		t.Errorf("fall back day gap = %v", d)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for range 400 {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition not reached")
}

func encodeHeaderForTest(f *os.File, h cacheHeader) error { return gob.NewEncoder(f).Encode(h) }

func TestMain(m *testing.M) {
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	os.Exit(m.Run())
}

func TestStore_RunRetriesFailedDailyRebuild(t *testing.T) {
	srv, cfgs := fixtureServer(t)
	dir := t.TempDir()
	if err := NewStore(dir).Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	s := NewStore(dir)
	s.now = func() time.Time { return testNow }
	hourly, daily := make(chan time.Time), make(chan time.Time)
	s.after = func(d time.Duration) <-chan time.Time {
		if d == checkEvery {
			return hourly
		}
		return daily
	}
	swapped := make(chan struct{}, 8)
	s.OnSwap(func(*Snapshot) { swapped <- struct{}{} })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	defer func() { cancel(); <-done }()
	<-swapped // cache loaded, fresh: no rebuild
	waitFor(t, s.Ready)

	srv.status.Store(500)
	daily <- time.Time{}
	waitFor(t, func() bool { msg, _ := s.LastError(); return msg != "" })
	srv.status.Store(0)
	hourly <- time.Time{} // zip unchanged, but the daily rebuild is owed
	select {
	case <-swapped:
	case <-time.After(2 * time.Second):
		t.Fatal("failed daily rebuild was not retried")
	}
}

// A fake clock on 2026-12-05 must select that service day (t_x runs only then),
// both for the start-up freshness check and for the rebuild.
func TestStore_SetClockPicksServiceDays(t *testing.T) {
	_, cfgs := fixtureServer(t)
	s := NewStore(t.TempDir())
	s.SetClock(func() time.Time { return time.Date(2026, 12, 5, 12, 0, 0, 0, zurich) })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	deadline := time.Now().Add(10 * time.Second)
	for !s.Ready() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	found := false
	for _, tr := range s.Snapshot().Trips {
		if tr.ID == "ch:20261205:t_x" {
			found = true
		}
	}
	if !found {
		t.Errorf("t_x on 2026-12-05 not loaded; %d trips", len(s.Snapshot().Trips))
	}
}

func TestStore_CacheWriteFailureKeepsSnapshot(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	s := NewStore(dir)
	// a directory where the cache file goes makes the rename fail
	if err := os.Mkdir(filepath.Join(dir, "snapshot.gob"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "snapshot.gob", "x"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatalf("Rebuild returned %v, want nil: the snapshot is good", err)
	}
	if len(s.Snapshot().Trips) == 0 {
		t.Error("snapshot discarded after cache write failure")
	}
	if msg, _ := s.LastError(); msg == "" {
		t.Error("cache write failure not recorded in LastError")
	}
}

// midRouter returns a leg a, b and a midpoint pushed off the straight line, so
// path simplification keeps it.
type midRouter struct{}

func (midRouter) Leg(a, b geo.Point, _ railgraph.Kinds) ([]geo.Point, railgraph.LegResult) {
	return []geo.Point{a, {(a[0] + b[0]) / 2, (a[1]+b[1])/2 + 0.002}, b}, railgraph.LegRouted
}

func TestCache_RoundTripKeepsRoutedPathsShared(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	s := NewStore(dir)
	s.SetRouter(midRouter{}, "g1")
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	s2 := NewStore(dir)
	if err := s2.LoadCache(); err != nil {
		t.Fatal(err)
	}
	snap2 := s2.Snapshot()
	// find two trips with the same stop sequence (they share one path)
	a, b := -1, -1
	for i, tr := range s.Snapshot().Trips {
		if len(tr.Stops) < 2 || len(tr.Path) != 2*len(tr.Stops)-1 { // skip modes that stay straight
			continue
		}
		for j := i + 1; j < len(s.Snapshot().Trips); j++ {
			if o := s.Snapshot().Trips[j]; len(o.Path) > 0 && &o.Path[0] == &tr.Path[0] {
				a, b = i, j
				break
			}
		}
		if a >= 0 {
			break
		}
	}
	if a < 0 {
		t.Fatal("fixture has no two trips sharing a path")
	}
	if len(snap2.Trips[a].Path) != 2*len(snap2.Trips[a].Stops)-1 {
		t.Fatalf("routed path lost: %d points for %d stops", len(snap2.Trips[a].Path), len(snap2.Trips[a].Stops))
	}
	if &snap2.Trips[a].Path[0] != &snap2.Trips[b].Path[0] {
		t.Fatal("shared path duplicated by the cache")
	}
}

func TestCache_OldVersionRejected(t *testing.T) {
	dir := t.TempDir()
	f, err := os.Create(filepath.Join(dir, "snapshot.gob"))
	if err != nil {
		t.Fatal(err)
	}
	if err := encodeHeaderForTest(f, cacheHeader{Version: 3}); err != nil {
		t.Fatal(err)
	}
	f.Close()
	s := NewStore(dir)
	if err := s.LoadCache(); err == nil {
		t.Fatal("version 3 cache accepted")
	}
	if len(s.Snapshot().Trips) != 0 {
		t.Fatal("snapshot changed")
	}
}

// graphIDRun saves a cache under cacheID, then runs a store with storeID and
// reports whether it rebuilt (the fixture server then holds the feed) and the
// graph id in the cache afterwards.
func graphIDRun(t *testing.T, cacheID, storeID string) (rebuilt bool, served int, after string) {
	t.Helper()
	srv, cfgs := fixtureServer(t)
	dir := t.TempDir()
	first := NewStore(dir)
	if cacheID != "" {
		first.SetRouter(midRouter{}, cacheID)
	}
	if err := first.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	srv.status.Store(500) // a rebuild would fail and set LastError
	s := NewStore(dir)
	if storeID != "" {
		s.SetRouter(midRouter{}, storeID)
	}
	s.now = func() time.Time { return testNow }
	s.after = func(time.Duration) <-chan time.Time { return nil }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	waitFor(t, s.Ready)
	cancel()
	<-done
	msg, _ := s.LastError()
	// a failed rebuild keeps the cached snapshot, which proves it was served
	return msg != "", len(s.Snapshot().Trips), s.Snapshot().GraphID
}

func TestStore_RunRebuildsWhenGraphChanges(t *testing.T) {
	for _, c := range []struct{ name, cache, store string }{
		{"graph added", "", "g1"},
		{"graph removed", "g1", ""},
		{"graph replaced", "g1", "g2"},
	} {
		rebuilt, served, _ := graphIDRun(t, c.cache, c.store)
		if !rebuilt || served == 0 {
			t.Errorf("%s: rebuilt=%v served=%d", c.name, rebuilt, served)
		}
	}
}

func TestStore_RunSameGraphNoRebuild(t *testing.T) {
	for _, id := range []string{"", "g1"} {
		rebuilt, served, after := graphIDRun(t, id, id)
		if rebuilt || served == 0 || after != id {
			t.Errorf("id %q: rebuilt=%v served=%d after=%q", id, rebuilt, served, after)
		}
	}
}

func TestStore_GraphChangeRebuildSavesNewID(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	if err := NewStore(dir).Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	s := NewStore(dir)
	s.SetRouter(midRouter{}, "g1")
	s.now = func() time.Time { return testNow }
	s.after = func(time.Duration) <-chan time.Time { return nil }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx, cfgs); close(done) }()
	waitFor(t, s.Ready)
	cancel()
	<-done
	snap, err := readCache(filepath.Join(dir, "snapshot.gob"))
	if err != nil || snap.GraphID != "g1" {
		t.Fatalf("saved cache: err=%v", err)
	}
}

type tunnelRouter struct{ midRouter }

func (tunnelRouter) Structures(path []geo.Point, ks railgraph.Kinds) []railgraph.Span {
	return []railgraph.Span{{From: 1, To: 50, Kind: railgraph.StructBridge}}
}

func TestCache_RoundTripKeepsStructuresShared(t *testing.T) {
	_, cfgs := fixtureServer(t)
	dir := t.TempDir()
	s := NewStore(dir)
	s.SetRouter(tunnelRouter{}, "g1")
	if err := s.Rebuild(context.Background(), cfgs, testNow); err != nil {
		t.Fatal(err)
	}
	s2 := NewStore(dir)
	if err := s2.LoadCache(); err != nil {
		t.Fatal(err)
	}
	var with int
	for i, tr := range s2.Snapshot().Trips {
		orig := s.Snapshot().Trips[i]
		if !reflect.DeepEqual(tr.Structs, orig.Structs) {
			t.Fatalf("trip %d: %+v, was %+v", i, tr.Structs, orig.Structs)
		}
		if len(tr.Structs) > 0 {
			with++
			if len(tr.Path) == 0 {
				t.Fatal("structures without a path")
			}
		}
	}
	if with == 0 {
		t.Fatal("no trip kept its structures")
	}
}
