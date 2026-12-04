package timetable

import (
	"bufio"
	"context"
	"encoding/gob"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
)

// CacheVersion is bumped whenever the snapshot.gob layout changes.
const CacheVersion = 6

const (
	rebuildHour, rebuildMinute = 3, 30
	checkEvery                 = time.Hour
	cacheChunk                 = 20000
)

var zurich = mustLoc("Europe/Zurich")

func mustLoc(name string) *time.Location {
	loc, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return loc
}

// Store holds the current Snapshot behind an atomic pointer.
type Store struct {
	cacheDir string
	cur      atomic.Pointer[Snapshot]
	ready    atomic.Bool

	rebuildMu sync.Mutex // one rebuild at a time

	mu      sync.Mutex
	onSwap  []func(*Snapshot)
	lastErr string
	lastAt  time.Time

	router  LegRouter // nil: straight lines between stops
	graphID string    // identifies the graph behind router; "" when none

	now   func() time.Time
	after func(time.Duration) <-chan time.Time
}

func NewStore(cacheDir string) *Store {
	s := &Store{cacheDir: cacheDir, now: time.Now, after: time.After}
	s.cur.Store(&Snapshot{ByID: map[string]int{}})
	return s
}

// SetClock replaces the clock used to pick service days and schedule rebuilds
// (default time.Now). Call it before Run; it is not safe to call concurrently.
func (s *Store) SetClock(now func() time.Time) { s.now = now }

// SetRouter sets the router that ApplyGeometry uses on each rebuild; nil keeps
// straight lines. graphID identifies the graph (empty with a nil router); it is
// saved in the cache so Run can tell that the graph changed since the cache was
// written. Call it before Run; it is not safe to call concurrently.
func (s *Store) SetRouter(r LegRouter, graphID string) { s.router, s.graphID = r, graphID }

// Snapshot never returns nil; before the first load it is empty.
func (s *Store) Snapshot() *Snapshot { return s.cur.Load() }

// Ready is true once Run has finished its start-up load attempt, successful or not.
func (s *Store) Ready() bool { return s.ready.Load() }

// OnSwap registers fn to be called after each snapshot swap.
func (s *Store) OnSwap(fn func(*Snapshot)) {
	s.mu.Lock()
	s.onSwap = append(s.onSwap, fn)
	s.mu.Unlock()
}

// LastError returns the message and time of the last failure, or "" after a
// successful rebuild.
func (s *Store) LastError() (string, time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastErr, s.lastAt
}

func (s *Store) setError(err error) {
	s.mu.Lock()
	s.lastErr, s.lastAt = err.Error(), s.now()
	s.mu.Unlock()
}

func (s *Store) swap(snap *Snapshot) {
	s.cur.Store(snap)
	s.mu.Lock()
	fns := append([]func(*Snapshot){}, s.onSwap...)
	s.mu.Unlock()
	for _, fn := range fns {
		fn(snap)
	}
}

// geometryID identifies what the paths of a build are routed with: the graph
// and, with one, the line trace sources of cfgs. "" means straight lines.
func (s *Store) geometryID(cfgs []FeedConfig) string {
	if s.router == nil {
		return s.graphID
	}
	return s.graphID + tracesID(cfgs)
}

func (s *Store) cachePath() string { return filepath.Join(s.cacheDir, "snapshot.gob") }

// Rebuild downloads (when changed) and builds every feed for yesterday, today
// and tomorrow, swaps the snapshot in, then writes the cache file. If the build fails the
// current snapshot stays and LastError is set; if only the cache write fails
// the new snapshot is kept, the error is recorded and nil is returned.
func (s *Store) Rebuild(ctx context.Context, cfgs []FeedConfig, now time.Time) error {
	s.rebuildMu.Lock()
	defer s.rebuildMu.Unlock()
	snap, err := s.build(ctx, cfgs, now)
	if err != nil {
		s.setError(err)
		return err
	}
	s.mu.Lock()
	s.lastErr, s.lastAt = "", time.Time{}
	s.mu.Unlock()
	s.swap(snap)
	// The snapshot is good even when it cannot be cached: a full disk must not
	// throw it away or trigger hourly rebuilds.
	if err := writeCache(s.cachePath(), snap); err != nil {
		slog.Warn("snapshot cache not written", "err", err)
		s.setError(err)
	}
	snap = nil
	debug.FreeOSMemory() // the old snapshot is garbage now; give it back
	return nil
}

func (s *Store) build(ctx context.Context, cfgs []FeedConfig, now time.Time) (*Snapshot, error) {
	today := gtfs.DayOf(now, zurich)
	days := []gtfs.Day{today.Add(-1), today, today.Add(1)}
	var feeds []*FeedData
	for _, cfg := range cfgs {
		path, _, err := Download(ctx, cfg, s.cacheDir)
		if err != nil {
			return nil, err
		}
		fd, err := BuildFeed(cfg, path, days, zurich)
		if err != nil {
			return nil, fmt.Errorf("build %s: %w", cfg.ID, err)
		}
		if s.router != nil && len(cfg.Traces) > 0 {
			var credits []string
			fd.Traces, credits = LoadTraces(ctx, cfg, s.cacheDir, now)
			for _, c := range credits {
				fd.Info.Attribution += "; " + c
			}
		}
		ApplyGeometry(fd, s.router)
		fd.Traces = nil
		feeds = append(feeds, fd)
	}
	snap := Assemble(feeds, now)
	snap.GraphID = s.geometryID(cfgs)
	clear(feeds) // Assemble copied the trips; let the feed data go
	return snap, nil
}

// LoadCache replaces the snapshot with cacheDir/snapshot.gob. A missing,
// foreign-version or corrupt file is an error and leaves the snapshot alone.
func (s *Store) LoadCache() error {
	snap, err := readCache(s.cachePath())
	if err != nil {
		return err
	}
	s.swap(snap)
	return nil
}

// Run loads the cache, rebuilds when it is missing or out of date, then
// rebuilds daily at 03:30 Zurich and checks for a new download hourly. It
// blocks until ctx is done.
func (s *Store) Run(ctx context.Context, cfgs []FeedConfig) {
	if err := s.LoadCache(); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			slog.Info("no snapshot cache")
		} else {
			slog.Warn("snapshot cache unusable", "err", err)
		}
	}
	now := s.now()
	if newestDay(s.Snapshot()) < gtfs.DayOf(now, zurich) {
		s.rebuild(ctx, cfgs)
	} else if cached := s.Snapshot(); len(cached.Trips) > 0 && cached.GraphID != s.geometryID(cfgs) {
		slog.Info("track graph or line traces changed since the cache was written, rebuilding", "was", cached.GraphID, "now", s.geometryID(cfgs))
		s.rebuild(ctx, cfgs)
	}
	s.ready.Store(true)

	daily := s.after(NextRebuild(now).Sub(now))
	hourly := s.after(checkEvery)
	retry := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-daily:
			retry = !s.rebuild(ctx, cfgs)
			now = s.now()
			daily = s.after(NextRebuild(now).Sub(now))
		case <-hourly:
			if retry || s.anyChanged(ctx, cfgs) {
				retry = !s.rebuild(ctx, cfgs)
			}
			hourly = s.after(checkEvery)
		}
	}
}

func (s *Store) rebuild(ctx context.Context, cfgs []FeedConfig) bool {
	if err := s.Rebuild(ctx, cfgs, s.now()); err != nil {
		slog.Error("rebuild failed, keeping current snapshot", "err", err)
		return false
	}
	slog.Info("snapshot rebuilt", "trips", len(s.Snapshot().Trips))
	return true
}

func (s *Store) anyChanged(ctx context.Context, cfgs []FeedConfig) bool {
	changed := false
	for _, cfg := range cfgs {
		_, c, err := Download(ctx, cfg, s.cacheDir)
		if err != nil {
			slog.Warn("feed check failed", "feed", cfg.ID, "err", err)
			s.setError(err)
			continue
		}
		changed = changed || c
	}
	return changed
}

func newestDay(snap *Snapshot) gtfs.Day {
	var d gtfs.Day
	for i := range snap.Trips {
		d = max(d, snap.Trips[i].Day)
	}
	return d
}

// NextRebuild returns the first 03:30 Europe/Zurich strictly after now.
func NextRebuild(now time.Time) time.Time {
	y, m, d := now.In(zurich).Date()
	t := time.Date(y, m, d, rebuildHour, rebuildMinute, 0, 0, zurich)
	if !t.After(now) {
		t = time.Date(y, m, d+1, rebuildHour, rebuildMinute, 0, 0, zurich)
	}
	return t
}

// Cache layout: a header, then Stops lists, paths and trips in chunks so no
// single gob message holds the whole snapshot. Trips share their Stops and
// Path slices; the cache keeps each distinct slice once and trips refer to it
// by index, so the loaded snapshot is not larger than the built one.

type cacheHeader struct {
	Version                int
	Built                  time.Time
	Feeds                  []FeedInfo
	GraphID                string // graph the paths were routed with; "" for none
	Stops                  []Stop
	NLists, NPaths, NTrips int
}

type cacheTrip struct {
	Trip
	StopsIdx, PathIdx int32 // -1 when empty
}

func writeCache(path string, snap *Snapshot) (err error) {
	tmp := path + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return fmt.Errorf("write snapshot cache: %w", err)
	}
	defer func() {
		if err != nil {
			f.Close()
			os.Remove(tmp)
		}
	}()
	bw := bufio.NewWriterSize(f, 1<<20)
	enc := gob.NewEncoder(bw)

	type key[T any] struct {
		p *T
		n int
	}
	var (
		lists   [][]StopTime
		paths   [][][2]float64
		structs [][]railgraph.Span // per path
		listIdx = map[key[StopTime]]int32{}
		pathIdx = map[key[[2]float64]]int32{}
	)
	idx := make([][2]int32, len(snap.Trips)) // stops list, path
	for i := range snap.Trips {
		t := &snap.Trips[i]
		idx[i] = [2]int32{-1, -1}
		if len(t.Stops) > 0 {
			k := key[StopTime]{&t.Stops[0], len(t.Stops)}
			n, ok := listIdx[k]
			if !ok {
				n = int32(len(lists))
				listIdx[k] = n
				lists = append(lists, t.Stops)
			}
			idx[i][0] = n
		}
		if len(t.Path) > 0 {
			k := key[[2]float64]{&t.Path[0], len(t.Path)}
			n, ok := pathIdx[k]
			if !ok {
				n = int32(len(paths))
				pathIdx[k] = n
				paths = append(paths, t.Path)
				structs = append(structs, t.Structs)
			}
			idx[i][1] = n
		}
	}

	h := cacheHeader{CacheVersion, snap.Built, snap.Feeds, snap.GraphID, snap.Stops, len(lists), len(paths), len(snap.Trips)}
	if err = enc.Encode(h); err != nil {
		return fmt.Errorf("write snapshot cache: %w", err)
	}
	for _, step := range []func() error{
		func() error { return encodeChunks(enc, lists) },
		func() error { return encodeChunks(enc, paths) },
		func() error { return encodeChunks(enc, structs) },
		func() error {
			for lo := 0; lo < len(snap.Trips); lo += cacheChunk {
				hi := min(lo+cacheChunk, len(snap.Trips))
				chunk := make([]cacheTrip, hi-lo)
				for i := lo; i < hi; i++ {
					t := snap.Trips[i]
					t.Stops, t.Path, t.Structs = nil, nil, nil
					chunk[i-lo] = cacheTrip{t, idx[i][0], idx[i][1]}
				}
				if err := enc.Encode(chunk); err != nil {
					return err
				}
			}
			return nil
		},
	} {
		if err = step(); err != nil {
			return fmt.Errorf("write snapshot cache: %w", err)
		}
	}
	if err = bw.Flush(); err != nil {
		return fmt.Errorf("write snapshot cache: %w", err)
	}
	if err = f.Close(); err != nil {
		return fmt.Errorf("write snapshot cache: %w", err)
	}
	if err = os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("write snapshot cache: %w", err)
	}
	return nil
}

func encodeChunks[T any](enc *gob.Encoder, items []T) error {
	for len(items) > 0 {
		n := min(cacheChunk, len(items))
		if err := enc.Encode(items[:n]); err != nil {
			return err
		}
		items = items[n:]
	}
	return nil
}

func decodeChunks[T any](dec *gob.Decoder, n int) ([]T, error) {
	out := make([]T, 0, n)
	for len(out) < n {
		var chunk []T // fresh each time: gob would reuse a non-nil slice
		if err := dec.Decode(&chunk); err != nil {
			return nil, err
		}
		if len(chunk) == 0 {
			return nil, errors.New("empty chunk")
		}
		out = append(out, chunk...)
	}
	return out, nil
}

func readCache(path string) (snap *Snapshot, err error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	defer f.Close()
	defer func() {
		if r := recover(); r != nil { // gob can panic on damaged input
			snap, err = nil, fmt.Errorf("read snapshot cache: corrupt: %v", r)
		}
	}()
	dec := gob.NewDecoder(bufio.NewReaderSize(f, 1<<20))
	var h cacheHeader
	if err := dec.Decode(&h); err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	if h.Version != CacheVersion {
		return nil, fmt.Errorf("read snapshot cache: version %d, want %d", h.Version, CacheVersion)
	}
	lists, err := decodeChunks[[]StopTime](dec, h.NLists)
	if err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	paths, err := decodeChunks[[][2]float64](dec, h.NPaths)
	if err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	structs, err := decodeChunks[[]railgraph.Span](dec, h.NPaths)
	if err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	cts, err := decodeChunks[cacheTrip](dec, h.NTrips)
	if err != nil {
		return nil, fmt.Errorf("read snapshot cache: %w", err)
	}
	snap = &Snapshot{Built: h.Built, Feeds: h.Feeds, GraphID: h.GraphID, Stops: h.Stops,
		Trips: make([]Trip, len(cts)), ByID: make(map[string]int, len(cts))}
	strs := map[string]string{} // gob allocates every string; share the repeated ones
	in := func(s string) string {
		if v, ok := strs[s]; ok {
			return v
		}
		strs[s] = s
		return s
	}
	for i := range cts {
		t := cts[i].Trip
		if si := cts[i].StopsIdx; si >= 0 {
			if int(si) >= len(lists) {
				return nil, errors.New("read snapshot cache: bad stops index")
			}
			t.Stops = lists[si]
		}
		if pi := cts[i].PathIdx; pi >= 0 {
			if int(pi) >= len(paths) {
				return nil, errors.New("read snapshot cache: bad path index")
			}
			t.Path, t.Structs = paths[pi], structs[pi]
		}
		t.Feed, t.GTFSTripID, t.Line, t.Category = in(t.Feed), in(t.GTFSTripID), in(t.Line), in(t.Category)
		t.Headsign, t.Operator, t.Color = in(t.Headsign), in(t.Operator), in(t.Color)
		t.AgencyID = in(t.AgencyID)
		snap.Trips[i] = t
		snap.ByID[t.ID] = i
		cts[i] = cacheTrip{} // release as we go
	}
	return snap, nil
}
