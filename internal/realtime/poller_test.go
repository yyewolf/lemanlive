package realtime

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// timer replaces time.After: each wait is reported on calls and released by fire.
type timer struct {
	calls chan time.Duration
	fire  chan time.Time
}

func newTimer() *timer { return &timer{make(chan time.Duration), make(chan time.Time)} }

func (tm *timer) after(d time.Duration) <-chan time.Time {
	tm.calls <- d
	return tm.fire
}

func (tm *timer) waitPoll(t *testing.T) time.Duration {
	t.Helper()
	select {
	case d := <-tm.calls:
		return d
	case <-time.After(5 * time.Second):
		t.Fatal("poller did not reach its wait")
		return 0
	}
}

func startPoll(t *testing.T, s *Store, url string) (*timer, func()) {
	t.Helper()
	tm := newTimer()
	s.after = tm.after
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	cfg := chCfg
	cfg.RealtimeURL, cfg.AuthHeader, cfg.AuthPrefix, cfg.PollSeconds = url, "Authorization", "Bearer ", 30
	go func() { Poll(ctx, cfg, "k3y", s); close(done) }()
	return tm, func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("Poll did not return after cancel")
		}
	}
}

func TestPoll_BadResponses(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	s.timeout = 100 * time.Millisecond
	var now atomic.Int64
	now.Store(testNow.Unix())
	s.clock = func() time.Time { return time.Unix(now.Load(), 0) }

	good := mustMarshal(t, tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}))
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch n.Add(1) {
		case 1:
			w.Write(good)
		case 2:
			http.Error(w, "no", http.StatusUnauthorized)
		case 3:
			w.Header().Set("Content-Type", "text/html")
			w.Write([]byte("<html><body>maintenance</body></html>"))
		case 4:
			w.Write(good[:len(good)-3])
		case 5:
			time.Sleep(400 * time.Millisecond) // past the timeout
			w.Write(good)
		default:
			w.Write(good)
		}
	}))
	defer srv.Close()
	tm, stop := startPoll(t, s, srv.URL)
	defer stop()

	tm.waitPoll(t)
	first, enabled := s.FeedStatus("ch")
	if !enabled || !first.Equal(testNow) {
		t.Fatalf("after good response: %v %v", first, enabled)
	}
	for i := 2; i <= 5; i++ {
		now.Add(30)
		tm.fire <- time.Time{}
		tm.waitPoll(t)
		if got, _ := s.FeedStatus("ch"); !got.Equal(first) {
			t.Errorf("response %d advanced the last good time to %v", i, got)
		}
		if delays, _, ok := s.For(tr5); !ok || delays[0] != [2]int32{60, 60} {
			t.Errorf("response %d lost the delays: %v %v", i, delays, ok)
		}
	}
	now.Add(5 * 60)
	if at, _ := s.FeedStatus("ch"); testNow.Add(5*time.Minute).Sub(at) < 5*time.Minute {
		t.Error("clock did not move past the stale limit")
	}
	// a good response afterwards recovers
	tm.fire <- time.Time{}
	tm.waitPoll(t)
	if got, _ := s.FeedStatus("ch"); got.Equal(first) {
		t.Error("good response after failures did not update the time")
	}
}

func TestPoll_SendsAuthHeader(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	good := mustMarshal(t, tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}))
	var gotB atomic.Value
	b := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotB.Store(r.Header.Get("Authorization"))
		w.Write(good)
	}))
	defer b.Close()
	var gotA atomic.Value
	a := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotA.Store(r.Header.Get("Authorization"))
		http.Redirect(w, r, strings.Replace(b.URL, "127.0.0.1", "localhost", 1)+"/signed?sig=x", http.StatusFound)
	}))
	defer a.Close()
	tm, stop := startPoll(t, s, a.URL)
	defer stop()
	tm.waitPoll(t)
	if got, _ := gotA.Load().(string); got != "Bearer k3y" {
		t.Errorf("first host got Authorization %q", got)
	}
	if got, ok := gotB.Load().(string); !ok || got != "" {
		t.Errorf("redirected host got Authorization %q (reached: %v)", got, ok)
	}
	if _, ok := s.FeedStatus("ch"); !ok {
		t.Error("not enabled")
	}
	if at, _ := s.FeedStatus("ch"); at.IsZero() {
		t.Error("redirected response was not applied")
	}
}

func TestPoll_RateLimit(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	good := mustMarshal(t, tripMsg("tr5", "20261202", false, stu{seq: 1, dep: d(60)}))
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		w.Header().Set("X-Ratelimit-Limit", "5")
		w.Header().Set("X-Ratelimit-Remaining", "0")
		w.Header().Set("X-Ratelimit-Reset", strconv.FormatInt(testNow.Add(90*time.Second).Unix(), 10))
		w.Write(good)
	}))
	defer srv.Close()
	tm, stop := startPoll(t, s, srv.URL)
	defer stop()
	if d := tm.waitPoll(t); d != 90*time.Second {
		t.Errorf("wait after remaining 0 = %v, want 90s (the reset)", d)
	}
	if n.Load() != 1 {
		t.Errorf("%d requests before the reset", n.Load())
	}
}

func TestPoll_429IsAFailure(t *testing.T) {
	s, _ := newTestStore(t, map[string]int{"tr5": 5})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	tm, stop := startPoll(t, s, srv.URL)
	defer stop()
	if d := tm.waitPoll(t); d != 30*time.Second {
		t.Errorf("wait = %v, want the poll interval", d)
	}
	if at, enabled := s.FeedStatus("ch"); !at.IsZero() || !enabled {
		t.Errorf("FeedStatus = %v %v", at, enabled)
	}
}
