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
		stops  int
	}{
		{710, 32, 802.4, 15}, // two formations of 16 cars: before and after Genève
		{2518, 8, 206.1, 11},
		{96243, 10, 255.31, 3},
	} {
		j, err := c.Lookup(context.Background(), "SBBP", w.number, day)
		if err != nil {
			t.Fatalf("%d: %v", w.number, err)
		}
		if len(j.Cars) != w.cars || math.Abs(total(j.Cars)-w.length) > 0.01 || len(j.Stops) != w.stops {
			t.Errorf("%d: %d cars, %.2f m, %d stops; want %d, %.2f, %d", w.number, len(j.Cars), total(j.Cars), len(j.Stops), w.cars, w.length, w.stops)
		}
	}
	j, _ := c.Lookup(context.Background(), "SBBP", 2518, day)
	if got := j.Cars[0]; got.Type != "Bt(2E)Fam" || got.Length != 26.8 || got.First != 0 || got.Second != 59 ||
		got.Restaurant || got.Closed || got.Traction || got.From != 0 || got.To != 10 || got.EVN != "50 85 26-94 935-1" {
		t.Errorf("first car = %+v", got)
	}
	if got := j.Cars[7]; got.Type != "Re460" || got.First != 0 || got.Second != 0 || !got.Traction {
		t.Errorf("last car = %+v, want a traction car", got)
	}
}

func TestRestaurantFromTypeName(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	j, err := c.Lookup(context.Background(), "SBBP", 710, day)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, car := range j.Cars {
		if car.Type == "WRB6(502)" {
			n++
			if !car.Restaurant || car.Traction || car.Second != 46 {
				t.Errorf("WRB6 = %+v", car)
			}
		} else if car.Restaurant {
			t.Errorf("%s is no restaurant", car.Type)
		}
	}
	if n != 2 {
		t.Errorf("%d WRB6 cars, want 2 (one per formation)", n)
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

func TestFlagsAndDroppedVehicles(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"formations":[{"formationVehicles":[
			{"position":3,"vehicleIdentifier":{"typeCodeName":"Ge"},"vehicleProperties":{"length":0}},
			{"position":2,"vehicleIdentifier":{"typeCodeName":"WR"},"vehicleProperties":{"length":26.4,"numberRestaurantSpace":24,"closed":true}},
			{"position":4,"vehicleIdentifier":{"typeCodeName":"D"},"vehicleProperties":{"length":20}},
			{"position":5,"vehicleIdentifier":{"typeCodeName":"Re 4/4"},"vehicleProperties":{"length":15}},
			{"position":1,"vehicleIdentifier":{"typeCodeName":"A"},"vehicleProperties":{"length":26.4,"number1class":54}}]}]}`))
	}))
	defer srv.Close()
	j, err := New(testKey, WithBaseURL(srv.URL)).Lookup(context.Background(), "SBBP", 1, day)
	if err != nil || len(j.Cars) != 4 {
		t.Fatalf("%v %v", j, err)
	}
	cars := j.Cars
	if cars[0].Type != "A" || cars[0].First != 54 || cars[0].Restaurant || cars[0].Closed || cars[0].Traction {
		t.Errorf("car 1 = %+v (sorted by position)", cars[0])
	}
	if cars[1].Type != "WR" || !cars[1].Restaurant || !cars[1].Closed || cars[1].Traction {
		t.Errorf("car 2 = %+v: a closed restaurant car stays in the count", cars[1])
	}
	if cars[2].Type != "D" || cars[2].Traction {
		t.Errorf("baggage car = %+v", cars[2])
	}
	if !cars[3].Traction {
		t.Errorf("locomotive = %+v", cars[3])
	}
	for _, c := range cars {
		if c.Type == "Ge" {
			t.Error("the zero-length vehicle was kept")
		}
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

func TestBadRequestMeansNoDataFor30Minutes(t *testing.T) {
	u := newUpstream(t)
	u.status.Store(400)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	for range 3 {
		if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); !errors.Is(err, ErrNotFound) {
			t.Fatalf("err = %v, want ErrNotFound", err)
		}
	}
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls, want 1", n)
	}
	clk.add(29 * time.Minute)
	c.Lookup(context.Background(), "SBBP", 2518, day)
	if n := u.calls.Load(); n != 1 {
		t.Fatalf("%d calls after 29 min, want 1", n)
	}
	u.status.Store(0)
	clk.add(2 * time.Minute)
	if _, err := c.Lookup(context.Background(), "SBBP", 2518, day); err != nil {
		t.Fatalf("data appeared: %v", err)
	}
}

func TestTooManyRequestsIsUnavailableForTwoMinutes(t *testing.T) {
	u := newUpstream(t)
	u.status.Store(429)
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
	clk.add(121 * time.Second)
	c.Lookup(context.Background(), "SBBP", 2518, day)
	if n := u.calls.Load(); n != 2 {
		t.Fatalf("%d calls after 2 min, want 2", n)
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

func names(cs []Car) string {
	var s []string
	for _, c := range cs {
		s = append(s, c.Type)
	}
	return strings.Join(s, ",")
}

// three 8-car sets stacked in one response, each covering a third of the journey
func stacked() *Journey {
	j := &Journey{Stops: []int{1, 2, 3, 4, 5, 6, 7}}
	for set, span := range [][2]int{{0, 2}, {2, 4}, {4, 6}} {
		for i := range 8 {
			j.Cars = append(j.Cars, Car{Type: fmt.Sprintf("s%dc%d", set, i), EVN: fmt.Sprintf("%d-%d", set, i), Length: 25, Second: 80, From: span[0], To: span[1]})
		}
	}
	return j
}

func TestOnLegOnlyTheCoveringFormation(t *testing.T) {
	j := stacked()
	trip := []int{1, 2, 3, 4, 5, 6, 7}
	for leg, set := range map[int]string{0: "s0c0", 1: "s0c0", 2: "s1c0", 3: "s1c0", 4: "s2c0", 5: "s2c0"} {
		cars, _, ok := j.OnLeg(trip, leg)
		if !ok || len(cars) != 8 || cars[0].Type != set {
			t.Errorf("leg %d: %d cars starting %s, want 8 starting %s", leg, len(cars), cars[0].Type, set)
		}
	}
	// the set changes where the next formation takes over
	if _, at, _ := j.OnLeg(trip, 0); at != 2 {
		t.Errorf("changeAt from leg 0 = %d, want 2", at)
	}
	if _, at, _ := j.OnLeg(trip, 5); at != -1 {
		t.Errorf("changeAt on the last leg = %d, want -1", at)
	}
}

func TestOnLegPortionThatLeaves(t *testing.T) {
	j := &Journey{Stops: []int{1, 2, 3, 4, 5}, Cars: []Car{
		{Type: "front", EVN: "f", Length: 25, Second: 1, From: 0, To: 4},
		{Type: "rear", EVN: "r", Length: 25, Second: 1, From: 0, To: 2}, // leaves at stop 3 (index 2)
	}}
	trip := []int{1, 2, 3, 4, 5}
	if cars, at, _ := j.OnLeg(trip, 0); len(cars) != 2 || at != 2 {
		t.Errorf("leg 0: %s, changeAt %d; want 2 cars, 2", names(cars), at)
	}
	if cars, at, _ := j.OnLeg(trip, 2); names(cars) != "front" || at != -1 {
		t.Errorf("leg 2: %s, changeAt %d; want front, -1", names(cars), at)
	}
}

func TestOnLegTripStopsMissingFromTheJourney(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	j, err := c.Lookup(context.Background(), "SBBP", 710, day)
	if err != nil {
		t.Fatal(err)
	}
	// Genève (8501008) is not among the trip's stops: before and after it, the same 16 vehicles
	for _, trip := range [][]int{
		{8506302, 8506210, 8501026}, // St. Gallen first
		{8501118, 8501026},          // Lausanne side
		{8506302, 8501118, 8501026},
	} {
		for leg := range len(trip) - 1 {
			cars, at, ok := j.OnLeg(trip, leg)
			if !ok || len(cars) != 16 || at != -1 || cars[0].Type != "Bt2(502)" {
				t.Errorf("%v leg %d: ok=%v, %d cars, changeAt %d", trip, leg, ok, len(cars), at)
			}
		}
	}
	// with Genève among the stops the leg after it is the second formation, the same vehicles
	trip := []int{8501118, 8501008, 8501026}
	for leg := range 2 {
		cars, at, ok := j.OnLeg(trip, leg)
		if !ok || len(cars) != 16 || at != -1 {
			t.Errorf("leg %d: ok=%v, %d cars, changeAt %d (the same vehicles continue)", leg, ok, len(cars), at)
		}
	}
	// a departure stop the journey lacks: the nearest later one that it has
	if cars, _, ok := j.OnLeg([]int{9999, 8506210, 8501026}, 0); !ok || len(cars) != 16 {
		t.Errorf("nearest later stop: ok=%v, %d cars", ok, len(cars))
	}
	// no stop in common: nothing to say
	if _, _, ok := j.OnLeg([]int{9998, 9999}, 0); ok {
		t.Error("a trip with no stop in the journey was matched")
	}
}

func TestSampleLengthsStaySane(t *testing.T) {
	u := newUpstream(t)
	c := newClient(u, &fakeClock{t: day})
	j, _ := c.Lookup(context.Background(), "SBBP", 2518, day)
	cars, _, _ := j.OnLeg([]int{8505000, 8502007, 8501026}, 0)
	if len(cars) != 8 || total(cars) > MaxLength || len(cars) > MaxCars {
		t.Errorf("%d cars, %.1f m", len(cars), total(cars))
	}
}

func TestDuplicateEVNIsKeptOnce(t *testing.T) {
	j := &Journey{Stops: []int{1, 2}, Cars: []Car{
		{Type: "a", EVN: "x", Length: 25, From: 0, To: 1}, {Type: "a", EVN: "x", Length: 25, From: 0, To: 1}, {Type: "b", Length: 25, From: 0, To: 1}, {Type: "b", Length: 25, From: 0, To: 1},
	}}
	cars, _, _ := j.OnLeg([]int{1, 2}, 0)
	if names(cars) != "a,b,b" {
		t.Errorf("cars = %s; one a (same EVN), both b (no EVN)", names(cars))
	}
}

func TestMixedConcurrentLookups(t *testing.T) {
	u := newUpstream(t)
	clk := &fakeClock{t: day}
	c := newClient(u, clk)
	var wg sync.WaitGroup
	for g := range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 60 {
				n := []int{710, 2518, 96243, 4000 + (g*60+i)%70}[i%4] // samples, and numbers that 404 and spend the budget
				j, err := c.Lookup(context.Background(), "SBBP", n, day)
				if err == nil && (j == nil || len(j.Cars) == 0) {
					t.Errorf("train %d: empty answer without error", n)
				}
				if err != nil && !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrUnavailable) {
					t.Errorf("train %d: %v", n, err)
				}
				if i%20 == 0 {
					clk.add(time.Second)
				}
			}
		}()
	}
	wg.Wait()
	if n := u.calls.Load(); n > perMinute*3 {
		t.Errorf("%d upstream calls, far over the budget", n)
	}
}
