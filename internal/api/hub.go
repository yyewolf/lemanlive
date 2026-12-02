package api

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/index"
	"lemanlive/internal/realtime"
	"lemanlive/internal/timetable"
)

// subBuffer is the number of events queued per subscriber before it is
// disconnected.
const subBuffer = 256

type subscriber struct {
	box   index.Box
	modes func(gtfs.Mode) bool
	ch    chan any // event payloads, never closed
	done  chan struct{}
	once  sync.Once
}

// wants reports whether a trip is inside the subscriber's box and zoom level.
func (s *subscriber) wants(t *timetable.Trip) bool {
	b := t.BBox
	return s.modes(t.Mode) &&
		b[0] <= s.box.MaxLon && b[2] >= s.box.MinLon &&
		b[1] <= s.box.MaxLat && b[3] >= s.box.MinLat
}

// close ends the subscriber's connection; the client reconnects and refetches.
func (s *subscriber) close() { s.once.Do(func() { close(s.done) }) }

// enqueue never blocks: a full buffer disconnects the subscriber.
func (s *subscriber) enqueue(ev any) {
	select {
	case <-s.done:
		return
	default:
	}
	select {
	case s.ch <- ev:
	default:
		slog.Warn("stream subscriber too slow, closing", "buffer", subBuffer)
		s.close()
	}
}

// Hub fans real-time changes and periodic events out to stream subscribers.
type Hub struct {
	a *API

	mu      sync.Mutex
	subs    map[*subscriber]struct{}
	stopped bool // set when Run ends: new subscribers are refused

	tickMu   sync.Mutex // lastTick and lastRT belong to the ticker loop
	lastTick int64
	lastRT   map[string]string
}

func newHub(a *API) *Hub {
	return &Hub{a: a, subs: map[*subscriber]struct{}{}, lastTick: a.clock().Unix()}
}

func (h *Hub) add(box index.Box, modes func(gtfs.Mode) bool) *subscriber {
	s := &subscriber{box: box, modes: modes, ch: make(chan any, subBuffer), done: make(chan struct{})}
	h.mu.Lock()
	h.subs[s] = struct{}{}
	if h.stopped {
		s.close()
	}
	h.mu.Unlock()
	return s
}

func (h *Hub) remove(s *subscriber) {
	h.mu.Lock()
	delete(h.subs, s)
	h.mu.Unlock()
	s.close()
}

func (h *Hub) subscribers() []*subscriber {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]*subscriber, 0, len(h.subs))
	for s := range h.subs {
		out = append(out, s)
	}
	return out
}

// closeAll disconnects every subscriber (snapshot swap).
func (h *Hub) closeAll() {
	for _, s := range h.subscribers() {
		s.close()
	}
}

func (h *Hub) broadcast(ev any) {
	for _, s := range h.subscribers() {
		s.enqueue(ev)
	}
}

// OnChanges is the realtime.Store subscriber. It returns quickly: it only
// queues events, and drops changes for trips missing from the snapshot.
func (h *Hub) OnChanges(_ string, changes []realtime.Change) {
	subs := h.subscribers()
	if len(subs) == 0 {
		return
	}
	snap := h.a.st.Load().snap
	for _, c := range changes {
		i, ok := snap.ByID[c.TripID]
		if !ok {
			continue
		}
		t := &snap.Trips[i]
		var ev any
		for _, s := range subs {
			if !s.wants(t) {
				continue
			}
			if ev == nil {
				if c.Cancelled {
					ev = CancelEvent{ID: c.TripID}
				} else if len(c.Delays) == len(t.Stops) && len(c.Delays) > 0 {
					ev = DelayEvent{ID: c.TripID, Delays: c.Delays}
				} else {
					break
				}
			}
			s.enqueue(ev)
		}
	}
}

// Run sends clock (and status when a feed's real-time state changed) on
// clockTick and new trips on tripTick until ctx ends.
func (h *Hub) Run(ctx context.Context, clockTick, tripTick <-chan time.Time) {
	for {
		select {
		case <-ctx.Done():
			// let http.Server.Shutdown finish: end every stream, refuse new ones
			h.mu.Lock()
			h.stopped = true
			h.mu.Unlock()
			h.closeAll()
			return
		case <-clockTick:
			h.tickClock()
		case <-tripTick:
			h.tickTrips()
		}
	}
}

func (h *Hub) tickClock() {
	now := h.a.clock()
	h.broadcast(ClockEvent{Now: unixSeconds(now)})

	feeds := h.a.feedStatuses(now)
	cur := make(map[string]string, len(feeds))
	for _, f := range feeds {
		cur[f.ID] = f.Realtime
	}
	h.tickMu.Lock()
	changed := h.lastRT != nil && !sameState(h.lastRT, cur)
	h.lastRT = cur
	h.tickMu.Unlock()
	if changed {
		h.broadcast(StatusEvent{Feeds: feeds})
	}
}

func sameState(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

// tickTrips announces trips whose start entered the 600 s window since the
// previous tick.
func (h *Hub) tickTrips() {
	now := h.a.clock().Unix()
	h.tickMu.Lock()
	from := h.lastTick + windowSeconds
	h.lastTick = now
	h.tickMu.Unlock()

	st := h.a.st.Load()
	subs := h.subscribers()
	if len(subs) == 0 {
		return
	}
	for _, i := range st.idx.StartingBetween(from, now+windowSeconds) {
		t := &st.snap.Trips[i]
		var ev any
		for _, s := range subs {
			if !s.wants(t) {
				continue
			}
			if ev == nil {
				dto := toDTO(t)
				dto.Delays, dto.Cancelled = h.a.delaysFor(t)
				ev = TripEvent{Trip: dto}
			}
			s.enqueue(ev)
		}
	}
}
