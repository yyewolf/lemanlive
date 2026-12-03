package formation

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testKey = "test-key-do-not-leak"

var day = time.Date(2026, 12, 3, 12, 0, 0, 0, zurich)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (f *fakeClock) now() time.Time { f.mu.Lock(); defer f.mu.Unlock(); return f.t }
func (f *fakeClock) add(d time.Duration) {
	f.mu.Lock()
	f.t = f.t.Add(d)
	f.mu.Unlock()
}

// upstream serves the recorded samples by train number; other numbers get 404.
// status overrides the answer for every request when not 0.
type upstream struct {
	*httptest.Server
	calls  atomic.Int32
	status atomic.Int32
	last   atomic.Pointer[http.Request]
	gate   chan struct{} // when set, answers wait for it to close
}

func newUpstream(t *testing.T) *upstream {
	t.Helper()
	u := &upstream{}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u.calls.Add(1)
		u.last.Store(r.Clone(context.Background()))
		if u.gate != nil {
			<-u.gate
		}
		if s := int(u.status.Load()); s != 0 {
			http.Error(w, "boom", s)
			return
		}
		b, err := os.ReadFile("testdata/formations_vehicle_based-" + r.URL.Query().Get("trainNumber") + ".json")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Write(b)
	}))
	t.Cleanup(u.Close)
	return u
}

func newClient(u *upstream, clk *fakeClock) *Client {
	return New(testKey, WithBaseURL(u.URL+"/formation"), WithHTTPClient(u.Client()), WithClock(clk.now))
}

func total(cars []Car) float64 {
	var s float64
	for _, c := range cars {
		s += c.Length
	}
	return s
}

func TestLookupParsesSamples(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	for _, w := range []struct {
		number int
		cars   int
		length float64
	}{
		{710, 32, 802.4}, // two formations of 16 cars: before and after Genève
		{2518, 8, 206.1},
		{96243, 10, 255.31},
	} {
		cars, err := c.Lookup(context.Background(), "SBBP", w.number, day)
		if err != nil {
			t.Fatalf("%d: %v", w.number, err)
		}
		if len(cars) != w.cars || math.Abs(total(cars)-w.length) > 0.01 {
			t.Errorf("%d: %d cars, %.2f m; want %d, %.2f", w.number, len(cars), total(cars), w.cars, w.length)
		}
	}
	cars, _ := c.Lookup(context.Background(), "SBBP", 2518, day)
	if got := cars[0]; got.Type != "Bt(2E)Fam" || got.Length != 26.8 || got.First != 0 || got.Second != 59 ||
		got.Restaurant || got.Closed || got.FromUIC != 8505000 || got.ToUIC != 8501026 {
		t.Errorf("first car = %+v", got)
	}
	if got := cars[7]; got.Type != "Re460" || got.First != 0 || got.Second != 0 {
		t.Errorf("last car = %+v", got)
	}
}

func TestLookupRequest(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); err != nil {
		t.Fatal(err)
	}
	r := u.last.Load()
	if r.Header.Get("Authorization") != "Bearer "+testKey {
		t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
	}
	q := r.URL.Query()
	if q.Get("evu") != "SBBP" || q.Get("operationDate") != "2026-12-03" || q.Get("trainNumber") != "2518" {
		t.Errorf("query = %v", q)
	}
	if strings.Contains(r.URL.String(), testKey) {
		t.Error("the key is in the URL")
	}
}

func TestLookupServiceDayIsZurichDate(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	midnight := time.Date(2026, 12, 3, 0, 0, 0, 0, zurich) // 23:00 the day before in UTC
	if _, err := c.Lookup(context.Background(), "SBBP", 2518, midnight.UTC()); err != nil {
		t.Fatal(err)
	}
	if got := u.last.Load().URL.Query().Get("operationDate"); got != "2026-12-03" {
		t.Errorf("operationDate = %s", got)
	}
}

func TestCacheHit(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for range 3 {
		if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); err != nil {
			t.Fatal(err)
		}
	}
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d upstream calls, want 1", n)
	}
	clk.add(29 * time.Minute)
	c.Lookup(context.Background(), "SBBP", 2518, day)
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls after 29 min, want 1", n)
	}
	clk.add(2 * time.Minute)
	c.Lookup(context.Background(), "SBBP", 2518, day)
	if n := u.calls.Load(); n != 2 {
		t.Fatalf("%d calls after 31 min, want 2", n)
	}
	// another day, another operator: another entry
	c.Lookup(context.Background(), "SBBP", 2518, day.AddDate(0, 0, 1))
	c.Lookup(context.Background(), "BLSP", 2518, day)
	if n := u.calls.Load(); n != 4 {
		t.Fatalf("%d calls, want 4", n)
	}
}

func TestNotFoundCachedSixHours(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for range 3 {
		if _, err := c.Lookup(context.Background(), "SBBP", 99999, day); !errors.Is(err, ErrNotFound) {
			t.Fatalf("err = %v, want ErrNotFound", err)
		}
	}
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls, want 1", n)
	}
	clk.add(5*time.Hour + 59*time.Minute)
	c.Lookup(context.Background(), "SBBP", 99999, day)
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls before 6 h, want 1", n)
	}
	clk.add(2 * time.Minute)
	c.Lookup(context.Background(), "SBBP", 99999, day)
	if n := u.calls.Load(); n != 2 {
		t.Fatalf("%d calls after 6 h, want 2", n)
	}
}

func TestRestaurantAndClosedFlags(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"formations":[{"formationVehicles":[
			{"position":2,"vehicleIdentifier":{"typeCodeName":"WR"},"vehicleProperties":{"length":26.4,"numberRestaurantSpace":24,"closed":true}},
			{"position":1,"vehicleIdentifier":{"typeCodeName":"A"},"vehicleProperties":{"length":26.4,"number1class":54}}]}]}`))
	}))
	defer srv.Close()
	cars, err := New(testKey, WithBaseURL(srv.URL)).Lookup(context.Background(), "SBBP", 1, day)
	if err != nil || len(cars) != 2 {
		t.Fatalf("%v %v", cars, err)
	}
	if cars[0].Type != "A" || cars[0].First != 54 || cars[0].Restaurant || cars[0].Closed {
		t.Errorf("car 1 = %+v (sorted by position)", cars[0])
	}
	if cars[1].Type != "WR" || !cars[1].Restaurant || !cars[1].Closed {
		t.Errorf("car 2 = %+v", cars[1])
	}
}

func TestEmptyAnswerIsNotFound(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"formations":[]}`))
	}))
	defer srv.Close()
	c := New(testKey, WithBaseURL(srv.URL))
	if _, err := c.Lookup(context.Background(), "SBBP", 1, day); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v", err)
	}
}

func TestErrorCachedTwoMinutes(t *testing.T) {
	u := newUpstream(t)
	u.status.Store(500)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for range 3 {
		if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("err = %v, want ErrUnavailable", err)
		}
	}
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls, want 1", n)
	}
	u.status.Store(0)
	clk.add(119 * time.Second)
	if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("still cached error expected, got %v", err)
	}
	clk.add(2 * time.Second)
	if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); err != nil {
		t.Fatalf("retry after 2 min: %v", err)
	}
	if n := u.calls.Load(); n != 2 {
		t.Fatalf("%d calls, want 2", n)
	}
}

func TestTimeoutIsUnavailable(t *testing.T) {
	u := newUpstream(t)
	u.gate = make(chan struct{})
	defer close(u.gate)
	c := newClient(u, &fakeClock{t: day})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if _, err := c.Lookup(ctx, "SBBP", 2518, day); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("err = %v", err)
	}
}

func TestConcurrentLookupsShareOneCall(t *testing.T) {
	u := newUpstream(t)
	u.gate = make(chan struct{})
	c := newClient(u, &fakeClock{t: day})
	var wg sync.WaitGroup
	errs := make(chan error, 20)
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := c.Lookup(context.Background(), "SBBP", 2518, day)
			errs <- err
		}()
	}
	deadline := time.Now().Add(5 * time.Second)
	for u.calls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond) // let the others join
	close(u.gate)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Error(err)
		}
	}
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d upstream calls, want 1", n)
	}
}

func TestMinuteBudget(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for i := range perMinute {
		if _, err := c.Lookup(context.Background(), "SBBP", 1000+i, day); !errors.Is(err, ErrNotFound) {
			t.Fatalf("call %d: %v", i, err)
		}
	}
	if _, err := c.Lookup(context.Background(), "SBBP", 5000, day); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("41st call: %v, want ErrUnavailable", err)
	}
	if n := u.calls.Load(); n != perMinute {
		t.Fatalf("%d upstream calls, want %d", n, perMinute)
	}
	// cached answers stay free while over budget
	if _, err := c.Lookup(context.Background(), "SBBP", 1000, day); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cached answer over budget: %v", err)
	}
	clk.add(61 * time.Second)
	if _, err := c.Lookup(context.Background(), "SBBP", 5000, day); !errors.Is(err, ErrNotFound) {
		t.Fatalf("after the minute: %v", err)
	}
}

func TestDayBudget(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: time.Date(2026, 12, 3, 8, 0, 0, 0, zurich)}
	c := newClient(u, clk)
	c.dayCount, c.day = perDay-1, "2026-12-03"
	if _, err := c.Lookup(context.Background(), "SBBP", 1, day); !errors.Is(err, ErrNotFound) {
		t.Fatalf("last call of the day: %v", err)
	}
	clk.add(time.Hour)
	if _, err := c.Lookup(context.Background(), "SBBP", 2, day); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("over the day budget: %v", err)
	}
	clk.t = time.Date(2026, 12, 4, 0, 5, 0, 0, zurich) // next Zurich day
	if _, err := c.Lookup(context.Background(), "SBBP", 2, day); !errors.Is(err, ErrNotFound) {
		t.Fatalf("next day: %v", err)
	}
}

func TestEntryLimitDropsOldest(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for i := range maxEntries + 5 {
		c.mu.Lock()
		c.sent = nil // the budget is not under test here
		c.mu.Unlock()
		c.Lookup(context.Background(), "SBBP", 10000+i, day)
	}
	c.mu.Lock()
	n, _, oldest := len(c.entries), 0, c.entries["SBBP|10000|2026-12-03"]
	c.mu.Unlock()
	if n != maxEntries || oldest != nil {
		t.Fatalf("%d entries, oldest kept = %v", n, oldest != nil)
	}
}

func TestOff(t *testing.T) {
	var nilClient *Client
	if _, err := nilClient.Lookup(context.Background(), "SBBP", 1, day); !errors.Is(err, ErrUnavailable) {
		t.Errorf("nil client: %v", err)
	}
	u := newUpstream(t)
	c := New("", WithBaseURL(u.URL))
	if _, err := c.Lookup(context.Background(), "SBBP", 1, day); !errors.Is(err, ErrUnavailable) || u.calls.Load() != 0 {
		t.Errorf("no key: %v, %d calls", err, u.calls.Load())
	}
}

func TestKeyNeverInErrors(t *testing.T) {
	for _, status := range []int{401, 403, 429, 500, 502} {
		u := newUpstream(t)
		u.status.Store(int32(status))
		c := newClient(u, &fakeClock{t: day})
		_, err := c.Lookup(context.Background(), "SBBP", 2518, day)
		if err == nil || strings.Contains(err.Error(), testKey) {
			t.Errorf("status %d: err = %v", status, err)
		}
	}
	// a dead server: the transport error must not leak either
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	c := New(testKey, WithBaseURL(url))
	_, err := c.Lookup(context.Background(), "SBBP", 1, day)
	if !errors.Is(err, ErrUnavailable) || strings.Contains(fmt.Sprint(err), testKey) {
		t.Errorf("dead server: %v", err)
	}
}

func TestOnLeg(t *testing.T) {
	// Stops A B C D E; a front portion rides A..E, a rear portion A..C and
	// another joins at C.
	stops := []int{1, 2, 3, 4, 5}
	cars := []Car{
		{Type: "front1", FromUIC: 1, ToUIC: 5},
		{Type: "front2", FromUIC: 1, ToUIC: 5},
		{Type: "rear1", FromUIC: 1, ToUIC: 3},
		{Type: "rear2", FromUIC: 1, ToUIC: 3},
		{Type: "late", FromUIC: 3, ToUIC: 5},
		{Type: "open"}, // unknown ends: always on
	}
	names := func(cs []Car) string {
		var s []string
		for _, c := range cs {
			s = append(s, c.Type)
		}
		return strings.Join(s, ",")
	}
	for leg, want := range map[int]string{
		0: "front1,front2,rear1,rear2,open", // A to B
		1: "front1,front2,rear1,rear2,open", // B to C: the rear portion still rides
		2: "front1,front2,late,open",        // C to D: it left at C, another joined
		3: "front1,front2,late,open",
	} {
		if got := names(OnLeg(cars, stops, leg)); got != want {
			t.Errorf("leg %d: %s, want %s", leg, got, want)
		}
	}
	// a car whose ends are not among the trip's stops stays on
	if got := OnLeg([]Car{{FromUIC: 99, ToUIC: 98}}, stops, 1); len(got) != 1 {
		t.Errorf("unknown ends: %v", got)
	}
}

func TestOnLegSample710(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	cars, err := c.Lookup(context.Background(), "SBBP", 710, day)
	if err != nil {
		t.Fatal(err)
	}
	// St. Gallen, ..., Genève, Genève-Aéroport
	stops := []int{8506302, 8506210, 8501008, 8501026}
	for leg, want := range []int{16, 16, 16} {
		got := OnLeg(cars, stops, leg)
		if len(got) != want || got[0].Type != "Bt2(502)" {
			t.Errorf("leg %d: %d cars", leg, len(got))
		}
	}
	if got := OnLeg(cars, stops, 1); got[0].ToUIC != 8501008 {
		t.Errorf("leg 1 uses the second formation: %+v", got[0])
	}
	if got := OnLeg(cars, stops, 2); got[0].FromUIC != 8501008 {
		t.Errorf("leg 2 uses the second formation: %+v", got[0])
	}
}
