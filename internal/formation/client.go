package formation

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"time"
)

// Car is one vehicle of a train, in the service's own order (position 1 first).
// FromUIC and ToUIC bound the stops between which the car is on the train; 0
// means unknown.
type Car struct {
	Length             float64 // metres
	Type               string  // typeCodeName, e.g. "Bt(2E)Fam"
	First, Second      int     // seats in 1st and 2nd class
	Restaurant, Closed bool
	FromUIC, ToUIC     int
}

var (
	// ErrUnavailable: the feature is off, the request budget is spent or the
	// upstream failed. The caller shows nothing and may retry later.
	ErrUnavailable = errors.New("formation: unavailable")
	// ErrNotFound: the service knows no formation for this train and day.
	ErrNotFound = errors.New("formation: not found")
)

const (
	defaultBase = "https://api.opentransportdata.swiss/formation/v2/formations_vehicle_based"

	perMinute = 40 // the service allows 50
	perDay    = 15000

	foundTTL    = 30 * time.Minute
	notFoundTTL = 6 * time.Hour
	errorTTL    = 2 * time.Minute
	timeout     = 8 * time.Second
	maxEntries  = 2000
)

var zurich = func() *time.Location {
	loc, err := time.LoadLocation("Europe/Zurich")
	if err != nil {
		panic(err)
	}
	return loc
}()

// Option configures a Client.
type Option func(*Client)

// WithBaseURL replaces the service URL (tests).
func WithBaseURL(u string) Option { return func(c *Client) { c.base = u } }

// WithHTTPClient replaces the HTTP client (tests).
func WithHTTPClient(h *http.Client) Option { return func(c *Client) { c.http = h } }

// WithClock replaces the clock used for cache expiry and the request budget.
func WithClock(now func() time.Time) Option { return func(c *Client) { c.now = now } }

// Client asks the Swiss Train Formation Service for one train at a time and
// remembers the answers in memory. A nil Client, or one without a key, answers
// ErrUnavailable. The key is only ever sent in the Authorization header; it is
// in no error, log line or response.
type Client struct {
	key  string
	base string
	http *http.Client
	now  func() time.Time

	mu       sync.Mutex
	entries  map[string]*list.Element // value: *entry; the list is oldest first
	order    *list.List
	inflight map[string]*call
	sent     []time.Time // upstream calls of the last minute
	day      string      // Zurich calendar day of dayCount
	dayCount int
}

type entry struct {
	key     string
	cars    []Car
	err     error // nil, ErrNotFound or ErrUnavailable
	expires time.Time
}

type call struct {
	done chan struct{}
	cars []Car
	err  error
}

// New returns a client for key; an empty key gives a client that is always off.
func New(key string, opts ...Option) *Client {
	c := &Client{
		key: key, base: defaultBase, http: &http.Client{}, now: time.Now,
		entries: map[string]*list.Element{}, order: list.New(), inflight: map[string]*call{},
	}
	for _, o := range opts {
		o(c)
	}
	return c
}

// Lookup returns every vehicle of the train, formation by formation in the
// service's position order, for the service day (its Zurich calendar date). Use
// OnLeg to keep those on the train at a given leg. Concurrent lookups of one
// train share a single upstream call.
func (c *Client) Lookup(ctx context.Context, evu string, number int, day time.Time) ([]Car, error) {
	if c == nil || c.key == "" {
		return nil, ErrUnavailable
	}
	date := day.In(zurich).Format("2006-01-02")
	key := evu + "|" + strconv.Itoa(number) + "|" + date

	c.mu.Lock()
	now := c.now()
	if el, ok := c.entries[key]; ok {
		if e := el.Value.(*entry); now.Before(e.expires) {
			c.mu.Unlock()
			return e.cars, e.err
		}
		c.drop(el)
	}
	cl, joined := c.inflight[key]
	if !joined {
		if !c.allow(now) {
			c.mu.Unlock()
			return nil, ErrUnavailable
		}
		cl = &call{done: make(chan struct{})}
		c.inflight[key] = cl
		// The call outlives this request: other requests may be waiting on it.
		go c.fetch(key, cl, evu, number, date)
	}
	c.mu.Unlock()

	select {
	case <-cl.done:
		return cl.cars, cl.err
	case <-ctx.Done():
		return nil, ErrUnavailable
	}
}

// allow books one upstream call against the minute and day budgets.
func (c *Client) allow(now time.Time) bool {
	cut := now.Add(-time.Minute)
	for len(c.sent) > 0 && !c.sent[0].After(cut) {
		c.sent = c.sent[1:]
	}
	if d := now.In(zurich).Format("2006-01-02"); d != c.day {
		c.day, c.dayCount = d, 0
	}
	if len(c.sent) >= perMinute || c.dayCount >= perDay {
		return false
	}
	c.sent = append(c.sent, now)
	c.dayCount++
	return true
}

func (c *Client) drop(el *list.Element) {
	delete(c.entries, el.Value.(*entry).key)
	c.order.Remove(el)
}

func (c *Client) fetch(key string, cl *call, evu string, number int, date string) {
	cars, err := c.get(evu, number, date)
	ttl := foundTTL
	switch {
	case errors.Is(err, ErrNotFound):
		ttl = notFoundTTL
	case err != nil:
		ttl = errorTTL
	}
	c.mu.Lock()
	delete(c.inflight, key)
	e := &entry{key: key, cars: cars, err: err, expires: c.now().Add(ttl)}
	c.entries[key] = c.order.PushBack(e)
	for c.order.Len() > maxEntries {
		c.drop(c.order.Front())
	}
	c.mu.Unlock()
	cl.cars, cl.err = cars, err
	close(cl.done)
}

type vehicle struct {
	Position          int `json:"position"`
	VehicleIdentifier struct {
		TypeCodeName string `json:"typeCodeName"`
	} `json:"vehicleIdentifier"`
	VehicleProperties struct {
		Length                float64 `json:"length"`
		Number1Class          int     `json:"number1class"`
		Number2Class          int     `json:"number2class"`
		NumberRestaurantSpace int     `json:"numberRestaurantSpace"`
		Closed                bool    `json:"closed"`
		FromStop              struct {
			UIC int `json:"uic"`
		} `json:"fromStop"`
		ToStop struct {
			UIC int `json:"uic"`
		} `json:"toStop"`
	} `json:"vehicleProperties"`
}

type response struct {
	Formations []struct {
		FormationVehicles []vehicle `json:"formationVehicles"`
	} `json:"formations"`
}

// get makes the upstream call. Its errors are sentinels and never carry the
// request, so the key cannot reach a caller or a log through them.
func (c *Client) get(evu string, number int, date string) ([]Car, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	q := url.Values{"evu": {evu}, "operationDate": {date}, "trainNumber": {strconv.Itoa(number)}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"?"+q.Encode(), nil)
	if err != nil {
		return nil, ErrUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Accept", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		slog.Warn("formation request failed", "evu", evu, "train", number)
		return nil, ErrUnavailable
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return nil, ErrNotFound
	case resp.StatusCode != http.StatusOK:
		slog.Warn("formation service answered", "status", resp.StatusCode, "evu", evu, "train", number)
		return nil, ErrUnavailable
	}
	var r response
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&r); err != nil {
		slog.Warn("formation response unreadable", "evu", evu, "train", number)
		return nil, ErrUnavailable
	}
	var cars []Car
	for _, f := range r.Formations {
		vs := f.FormationVehicles
		slices.SortStableFunc(vs, func(a, b vehicle) int { return a.Position - b.Position })
		for _, v := range vs {
			p := v.VehicleProperties
			cars = append(cars, Car{
				Length: p.Length, Type: v.VehicleIdentifier.TypeCodeName,
				First: p.Number1Class, Second: p.Number2Class,
				Restaurant: p.NumberRestaurantSpace > 0, Closed: p.Closed,
				FromUIC: p.FromStop.UIC, ToUIC: p.ToStop.UIC,
			})
		}
	}
	if len(cars) == 0 {
		return nil, ErrNotFound
	}
	return cars, nil
}

// OnLeg returns the cars on the train while it runs from stop leg to stop
// leg+1 of a trip whose stops have the given UIC numbers (0 where unknown). A
// car is on the train from its FromUIC stop to its ToUIC stop; an end that is
// 0 or not among the stops is open, so a car that joined before the trip's first
// stop or leaves after its last one stays on. The order of cars is kept.
func OnLeg(cars []Car, stopUICs []int, leg int) []Car {
	// stop returns the index of uic among the stops, false when it is unknown.
	stop := func(uic int) (int, bool) {
		i := slices.Index(stopUICs, uic)
		return i, uic != 0 && i >= 0
	}
	var out []Car
	for _, c := range cars {
		if i, ok := stop(c.FromUIC); ok && leg < i {
			continue // joins at a later stop
		}
		if i, ok := stop(c.ToUIC); ok && leg >= i {
			continue // left at or before this leg's start
		}
		out = append(out, c)
	}
	return out
}
