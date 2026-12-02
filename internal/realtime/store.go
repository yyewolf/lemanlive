// Package realtime polls GTFS-Realtime feeds and keeps per-trip delays.
package realtime

import (
	"net/http"
	"sync"
	"time"

	"lemanlive/internal/timetable"
)

// Change is one trip whose delays or cancellation differ from before.
type Change struct {
	TripID    string
	Delays    [][2]int32 // full per-stop array after the change
	Cancelled bool
}

// tripState is never mutated once stored: readers share the Delays slice.
type tripState struct {
	delays    [][2]int32
	cancelled bool
}

type feedState struct {
	enabled bool
	lastOK  time.Time
}

// Store holds the latest delays of every trip with a real-time update.
type Store struct {
	tt    *timetable.Store
	clock func() time.Time

	mu    sync.RWMutex
	trips map[string]tripState
	feeds map[string]*feedState
	subs  []func(feed string, changes []Change)

	// injectable for tests
	after   func(time.Duration) <-chan time.Time
	timeout time.Duration
	client  *http.Client
}

const requestTimeout = 20 * time.Second

// NewStore returns a Store matching updates against tt's snapshot and
// dropping the state of trips that leave it.
func NewStore(tt *timetable.Store, clock func() time.Time) *Store {
	s := &Store{
		tt: tt, clock: clock,
		trips: map[string]tripState{}, feeds: map[string]*feedState{},
		after: time.After, timeout: requestTimeout,
	}
	tt.OnSwap(s.dropGone)
	return s
}

func (s *Store) dropGone(snap *timetable.Snapshot) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, st := range s.trips {
		if i, ok := snap.ByID[id]; !ok || len(snap.Trips[i].Stops) != len(st.delays) {
			delete(s.trips, id)
		}
	}
}

// For returns the per-stop delays of a trip. The slice is shared and must not
// be modified.
func (s *Store) For(tripID string) (delays [][2]int32, cancelled bool, ok bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st, ok := s.trips[tripID]
	if !ok {
		return nil, false, false
	}
	snap := s.tt.Snapshot() // a swap may not have reached dropGone yet
	if i, in := snap.ByID[tripID]; !in || len(snap.Trips[i].Stops) != len(st.delays) {
		return nil, false, false
	}
	return st.delays, st.cancelled, true
}

// FeedStatus returns the time of the last good response and whether polling
// is enabled for the feed.
func (s *Store) FeedStatus(feed string) (time.Time, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if f := s.feeds[feed]; f != nil {
		return f.lastOK, f.enabled
	}
	return time.Time{}, false
}

// Subscribe registers fn, called synchronously after each Apply that changed
// something, outside the store's lock.
func (s *Store) Subscribe(fn func(feed string, changes []Change)) {
	s.mu.Lock()
	s.subs = append(s.subs, fn)
	s.mu.Unlock()
}

func (s *Store) feed(id string) *feedState { // s.mu held
	f := s.feeds[id]
	if f == nil {
		f = &feedState{}
		s.feeds[id] = f
	}
	return f
}

func (s *Store) setEnabled(feed string) {
	s.mu.Lock()
	s.feed(feed).enabled = true
	s.mu.Unlock()
}
