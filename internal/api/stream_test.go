package api

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/index"
	"lemanlive/internal/realtime"
)

type sseEvent struct{ name, data string }

type streamEnv struct {
	t       *testing.T
	a       *API
	srv     *httptest.Server
	clockCh chan time.Time
	tripCh  chan time.Time
	now     atomic.Int64
	rt      atomic.Value // realtime state served by FeedStatus
}

type switchDelays struct{ env *streamEnv }

func (switchDelays) For(string) ([][2]int32, bool, bool) { return nil, false, false }
func (d switchDelays) FeedStatus(string) (time.Time, bool) {
	if d.env.rt.Load().(bool) {
		return time.Unix(d.env.now.Load(), 0), true
	}
	return time.Time{}, true
}

func newStreamEnv(t *testing.T, start time.Time) *streamEnv {
	t.Helper()
	env := &streamEnv{t: t, clockCh: make(chan time.Time), tripCh: make(chan time.Time)}
	env.now.Store(start.Unix())
	env.rt.Store(true)
	env.a = New(loadedStore(t), switchDelays{env}, func() time.Time { return time.Unix(env.now.Load(), 0).In(zurich) })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { env.a.Hub().Run(ctx, env.clockCh, env.tripCh); close(done) }()
	env.srv = httptest.NewServer(env.a.Handler())
	t.Cleanup(func() { env.srv.Close(); cancel(); <-done })
	return env
}

func (e *streamEnv) tick(ch chan time.Time, now time.Time) {
	e.now.Store(now.Unix())
	ch <- now
}

// connect opens a stream and returns its events; ctx cancel ends it.
func (e *streamEnv) connect(query string) (<-chan sseEvent, context.CancelFunc) {
	e.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, e.srv.URL+"/api/stream?"+query, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	if resp.StatusCode != 200 {
		e.t.Fatalf("status %d", resp.StatusCode)
	}
	out := make(chan sseEvent, 1024)
	go func() {
		defer close(out)
		defer resp.Body.Close()
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(nil, 1<<20)
		var ev sseEvent
		for sc.Scan() {
			switch line := sc.Text(); {
			case strings.HasPrefix(line, "event: "):
				ev.name = line[7:]
			case strings.HasPrefix(line, "data: "):
				ev.data = line[6:]
			case line == "":
				out <- ev
				ev = sseEvent{}
			}
		}
	}()
	e.t.Cleanup(cancel)
	return out, cancel
}

func next(t *testing.T, ch <-chan sseEvent) sseEvent {
	t.Helper()
	select {
	case ev, ok := <-ch:
		if !ok {
			t.Fatal("stream closed")
		}
		return ev
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for event")
	}
	return sseEvent{}
}

func expectNone(t *testing.T, ch <-chan sseEvent) {
	t.Helper()
	select {
	case ev := <-ch:
		t.Fatalf("unexpected event %+v", ev)
	case <-time.After(30 * time.Millisecond):
	}
}

func waitSubs(t *testing.T, h *Hub, n int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(h.subscribers()) == n {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("subscribers = %d, want %d", len(h.subscribers()), n)
}

const far = "9.0,47.0,9.5,47.3"

func TestStreamConnectClockThenStatus(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	ch, _ := env.connect("bbox=" + geneva + "&zoom=12")
	ck := next(t, ch)
	if ck.name != "clock" {
		t.Fatalf("first = %+v", ck)
	}
	var c ClockEvent
	json.Unmarshal([]byte(ck.data), &c)
	if c.Now != float64(at(8, 10).Unix()) {
		t.Errorf("now = %v", c.Now)
	}
	st := next(t, ch)
	var s StatusEvent
	if st.name != "status" || json.Unmarshal([]byte(st.data), &s) != nil || len(s.Feeds) != 1 || s.Feeds[0].Realtime != "live" {
		t.Fatalf("second = %+v", st)
	}
}

func TestStreamBadBox(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	for _, q := range []string{"bbox=nope", "bbox=" + geneva + "&zoom=40", ""} {
		resp, err := http.Get(env.srv.URL + "/api/stream?" + q)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 422 {
			t.Errorf("%q: status %d", q, resp.StatusCode)
		}
	}
}

func TestStreamDelayFilters(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	in, _ := env.connect("bbox=" + geneva + "&zoom=12")
	out, _ := env.connect("bbox=" + far + "&zoom=12")
	rail, _ := env.connect("bbox=" + geneva + "&zoom=8")
	for _, c := range []<-chan sseEvent{in, out, rail} {
		next(t, c)
		next(t, c)
	}
	waitSubs(t, env.a.Hub(), 3)

	st := env.a.st.Load()
	railID, busID := "ch:20261202:t_rail", ""
	for _, tr := range st.snap.Trips {
		if tr.Mode == gtfs.ModeTram {
			busID = tr.ID // a non-rail trip, filtered out at zoom 8
		}
	}
	if busID == "" {
		t.Fatal("no tram in fixture")
	}
	nStops := len(st.snap.Trips[st.snap.ByID[railID]].Stops)
	d := make([][2]int32, nStops)
	d[1] = [2]int32{60, 90}
	busStops := len(st.snap.Trips[st.snap.ByID[busID]].Stops)
	env.a.Hub().OnChanges("ch", []realtime.Change{
		{TripID: "ch:20261202:unknown", Delays: d},
		{TripID: busID, Delays: make([][2]int32, busStops)},
		{TripID: railID, Delays: d},
	})
	// zoom-12 subscriber sees the tram first, then the rail trip
	if ev := next(t, in); ev.name != "delay" || !strings.Contains(ev.data, busID) {
		t.Fatalf("in bus = %+v", ev)
	}
	ev := next(t, in)
	var de DelayEvent
	if ev.name != "delay" || json.Unmarshal([]byte(ev.data), &de) != nil || de.ID != railID || de.Delays[1] != [2]int32{60, 90} {
		t.Fatalf("in rail = %+v", ev)
	}
	expectNone(t, in)
	expectNone(t, out)
	// zoom 8: rail only
	if ev := next(t, rail); ev.name != "delay" || !strings.Contains(ev.data, railID) {
		t.Fatalf("rail = %+v", ev)
	}
	expectNone(t, rail)

	env.a.Hub().OnChanges("ch", []realtime.Change{{TripID: railID, Cancelled: true}})
	if ev := next(t, in); ev.name != "cancel" || !strings.Contains(ev.data, railID) {
		t.Fatalf("cancel = %+v", ev)
	}
}

func TestStreamTripEntersWindow(t *testing.T) {
	env := newStreamEnv(t, time.Date(2026, 12, 2, 7, 49, 30, 0, zurich))
	in, _ := env.connect("bbox=" + geneva + "&zoom=12")
	out, _ := env.connect("bbox=" + far + "&zoom=12")
	for _, c := range []<-chan sseEvent{in, out} {
		next(t, c)
		next(t, c)
	}
	waitSubs(t, env.a.Hub(), 2)
	// t_rail starts 08:00:00, 9.5 min after this tick
	env.tick(env.tripCh, time.Date(2026, 12, 2, 7, 50, 30, 0, zurich))
	ev := next(t, in)
	var te TripEvent
	if ev.name != "trip" || json.Unmarshal([]byte(ev.data), &te) != nil || te.Trip.ID != "ch:20261202:t_rail" || te.Trip.Path == "" {
		t.Fatalf("trip = %+v", ev)
	}
	expectNone(t, out)
	// the same window is not announced twice
	env.tick(env.tripCh, time.Date(2026, 12, 2, 7, 51, 30, 0, zurich))
	expectNone(t, in)
}

func TestStreamClockAndStatusChange(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	ch, _ := env.connect("bbox=" + geneva + "&zoom=12")
	next(t, ch)
	next(t, ch)
	waitSubs(t, env.a.Hub(), 1)

	env.tick(env.clockCh, at(8, 10).Add(15*time.Second))
	if ev := next(t, ch); ev.name != "clock" {
		t.Fatalf("ev = %+v", ev)
	}
	expectNone(t, ch) // first tick only records the state
	env.tick(env.clockCh, at(8, 10).Add(30*time.Second))
	if ev := next(t, ch); ev.name != "clock" {
		t.Fatalf("ev = %+v", ev)
	}
	expectNone(t, ch) // unchanged: no status
	env.rt.Store(false)
	env.tick(env.clockCh, at(8, 10).Add(45*time.Second))
	if ev := next(t, ch); ev.name != "clock" {
		t.Fatalf("ev = %+v", ev)
	}
	if ev := next(t, ch); ev.name != "status" || !strings.Contains(ev.data, `"stale"`) {
		t.Fatalf("ev = %+v", ev)
	}
}

func TestStreamSlowSubscriberDropped(t *testing.T) {
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.DiscardHandler))
	defer slog.SetDefault(prev)
	env := newStreamEnv(t, at(8, 10))
	h := env.a.Hub()
	world := index.Box{MinLon: -180, MinLat: -90, MaxLon: 180, MaxLat: 90}
	slow := h.add(world, index.ModesForZoom(12))
	fast := h.add(world, index.ModesForZoom(12))
	var consumed atomic.Int64
	go func() { // fast keeps draining
		for {
			select {
			case <-fast.ch:
				consumed.Add(1)
			case <-fast.done:
				return
			}
		}
	}()

	st := env.a.st.Load()
	id := "ch:20261202:t_rail"
	d := make([][2]int32, len(st.snap.Trips[st.snap.ByID[id]].Stops))
	var sent int64
	// send queues n events; it returns once the reader consumed all of them,
	// so the draining subscriber never holds more than n queued events.
	send := func(n int) {
		changes := make([]realtime.Change, n)
		for i := range changes {
			changes[i] = realtime.Change{TripID: id, Delays: d}
		}
		finished := make(chan struct{})
		go func() { h.OnChanges("ch", changes); close(finished) }()
		select {
		case <-finished:
		case <-time.After(3 * time.Second):
			t.Fatal("OnChanges blocked on a slow subscriber")
		}
		sent += int64(n)
		for deadline := time.Now().Add(3 * time.Second); consumed.Load() != sent; {
			if time.Now().After(deadline) {
				t.Fatalf("reader consumed %d of %d", consumed.Load(), sent)
			}
			time.Sleep(time.Millisecond)
		}
	}
	closed := func(s *subscriber) bool {
		select {
		case <-s.done:
			return true
		default:
			return false
		}
	}

	send(subBuffer / 2)
	send(subBuffer / 2) // slow now holds exactly 256: full but not over the limit
	if closed(slow) || len(slow.ch) != subBuffer {
		t.Fatalf("slow closed=%v queued=%d after %d events", closed(slow), len(slow.ch), subBuffer)
	}
	send(1) // the 257th queued event
	if !closed(slow) {
		t.Fatal("slow subscriber not closed after 257 queued events")
	}
	if closed(fast) {
		t.Fatal("draining subscriber was closed")
	}
	if len(slow.ch) != subBuffer {
		t.Errorf("queued = %d, want %d", len(slow.ch), subBuffer)
	}
	h.remove(slow)
	h.remove(fast)
}

func TestStreamDisconnectReleasesSubscriber(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	ch, cancel := env.connect("bbox=" + geneva + "&zoom=12")
	next(t, ch)
	waitSubs(t, env.a.Hub(), 1)
	cancel()
	waitSubs(t, env.a.Hub(), 0)
}

func TestStreamClosedOnSnapshotSwap(t *testing.T) {
	env := newStreamEnv(t, at(8, 10))
	ch, _ := env.connect("bbox=" + geneva + "&zoom=12")
	next(t, ch)
	next(t, ch)
	waitSubs(t, env.a.Hub(), 1)
	env.a.hub.closeAll() // what the OnSwap callback does
	deadline := time.After(3 * time.Second)
	for {
		select {
		case _, ok := <-ch:
			if !ok {
				waitSubs(t, env.a.Hub(), 0)
				return
			}
		case <-deadline:
			t.Fatal("stream still open after swap")
		}
	}
}

func TestStreamEndsWhenHubStops(t *testing.T) {
	a := New(loadedStore(t), NoDelays{}, func() time.Time { return at(8, 10) })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { a.Hub().Run(ctx, nil, nil); close(done) }()
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()

	open := func() *http.Response {
		resp, err := http.Get(srv.URL + "/api/stream?bbox=" + geneva)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}
	resp := open()
	defer resp.Body.Close()
	waitSubs(t, a.Hub(), 1)
	cancel()
	<-done

	ended := make(chan struct{})
	go func() { io.Copy(io.Discard, resp.Body); close(ended) }()
	select {
	case <-ended:
	case <-time.After(3 * time.Second):
		t.Fatal("open stream not closed after hub stopped")
	}
	waitSubs(t, a.Hub(), 0)

	late := open() // arrives after shutdown: closed at once
	defer late.Body.Close()
	ended = make(chan struct{})
	go func() { io.Copy(io.Discard, late.Body); close(ended) }()
	select {
	case <-ended:
	case <-time.After(3 * time.Second):
		t.Fatal("late subscriber not closed")
	}
	waitSubs(t, a.Hub(), 0)
}
