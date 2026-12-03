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
	"strings"
	"sync"
	"time"
)

// Car is one vehicle of a train, in the service's own order (position 1 first).
// From and To are indices into the journey's stops: the car is on the train
// while it runs from stop From to stop To (legs From up to To-1).
type Car struct {
	Length             float64 // metres
	Type               string  // typeCodeName, e.g. "Bt(2E)Fam"
	EVN                string  // vehicle number; "" when the service gives none
	First, Second      int     // seats in 1st and 2nd class
	Restaurant, Closed bool
	Traction           bool // no seats and not a restaurant or baggage car: a locomotive or power car
	From, To           int
}

// Journey is the whole run of a train as the service knows it: the UICs of its
// stops in order, and every vehicle that is on it at some point (portions that
// join or leave included, formation by formation).
type Journey struct {
	Cars  []Car
	Stops []int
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
	noDataTTL   = 30 * time.Minute // HTTP 400: the service has no formation yet; it may appear later in the day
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
	j       *Journey
	err     error // nil, ErrNotFound or ErrUnavailable
	expires time.Time
}

type call struct {
	done chan struct{}
	j    *Journey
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
func (c *Client) Lookup(ctx context.Context, evu string, number int, day time.Time) (*Journey, error) {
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
			return e.j, e.err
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
		return cl.j, cl.err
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
	j, err, noData := c.get(evu, number, date)
	ttl := foundTTL
	switch {
	case noData:
		ttl = noDataTTL
	case errors.Is(err, ErrNotFound):
		ttl = notFoundTTL
	case err != nil:
		ttl = errorTTL
	}
	c.mu.Lock()
	delete(c.inflight, key)
	e := &entry{key: key, j: j, err: err, expires: c.now().Add(ttl)}
	c.entries[key] = c.order.PushBack(e)
	for c.order.Len() > maxEntries {
		c.drop(c.order.Front())
	}
	c.mu.Unlock()
	cl.j, cl.err = j, err
	close(cl.done)
}

type vehicle struct {
	Position          int `json:"position"`
	VehicleIdentifier struct {
		TypeCodeName string `json:"typeCodeName"`
		EVN          string `json:"evn"`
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
	AtStops []struct {
		StopPoint struct {
			UIC int `json:"uic"`
		} `json:"stopPoint"`
	} `json:"formationVehicleAtScheduledStops"`
}

type response struct {
	Formations []struct {
		FormationVehicles []vehicle `json:"formationVehicles"`
	} `json:"formations"`
}

// get makes the upstream call. Its errors are sentinels and never carry the
// request, so the key cannot reach a caller or a log through them.
// noData is true for an HTTP 400 answer: not found, but worth asking again sooner than a 404.
func (c *Client) get(evu string, number int, date string) (j *Journey, err error, noData bool) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	q := url.Values{"evu": {evu}, "operationDate": {date}, "trainNumber": {strconv.Itoa(number)}}
	req, rerr := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"?"+q.Encode(), nil)
	if rerr != nil {
		return nil, ErrUnavailable, false
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Accept", "application/json")
	resp, derr := c.http.Do(req)
	if derr != nil {
		slog.Warn("formation request failed", "evu", evu, "train", number)
		return nil, ErrUnavailable, false
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return nil, ErrNotFound, false
	case resp.StatusCode == http.StatusBadRequest:
		// "There were no formation data." and the like: the train has none (yet)
		slog.Debug("formation service has no data", "evu", evu, "train", number)
		return nil, ErrNotFound, true
	case resp.StatusCode != http.StatusOK:
		slog.Warn("formation service answered", "status", resp.StatusCode, "evu", evu, "train", number)
		return nil, ErrUnavailable, false
	}
	var r response
	if derr := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&r); derr != nil {
		slog.Warn("formation response unreadable", "evu", evu, "train", number)
		return nil, ErrUnavailable, false
	}
	return parse(&r)
}

// parse builds the journey: its stop list is the longest one any vehicle carries.
func parse(r *response) (*Journey, error, bool) {
	j := &Journey{}
	for _, f := range r.Formations {
		for _, v := range f.FormationVehicles {
			if len(v.AtStops) > len(j.Stops) {
				j.Stops = j.Stops[:0]
				for _, s := range v.AtStops {
					j.Stops = append(j.Stops, s.StopPoint.UIC)
				}
			}
		}
	}
	for _, f := range r.Formations {
		vs := f.FormationVehicles
		slices.SortStableFunc(vs, func(a, b vehicle) int { return a.Position - b.Position })
		for _, v := range vs {
			p := v.VehicleProperties
			if !(p.Length > 0) {
				continue // a vehicle without a length cannot be drawn
			}
			typ := v.VehicleIdentifier.TypeCodeName
			restaurant := p.NumberRestaurantSpace > 0 || strings.HasPrefix(typ, "WR")
			from := slices.Index(j.Stops, p.FromStop.UIC)
			if from < 0 || p.FromStop.UIC == 0 {
				from = 0
			}
			to := len(j.Stops)
			if p.ToStop.UIC != 0 {
				if i := slices.Index(j.Stops[from:], p.ToStop.UIC); i >= 0 {
					to = from + i
				}
			}
			j.Cars = append(j.Cars, Car{
				Length: p.Length, Type: typ, EVN: v.VehicleIdentifier.EVN,
				First: p.Number1Class, Second: p.Number2Class,
				Restaurant: restaurant, Closed: p.Closed,
				Traction: p.Number1Class+p.Number2Class == 0 && !restaurant && !strings.HasPrefix(typ, "D"),
				From:     from, To: to,
			})
		}
	}
	if len(j.Cars) == 0 {
		return nil, ErrNotFound, false
	}
	return j, nil, false
}

// Sanity limits for one train on one leg: more than this is not a train the
// map should draw (a response stacking several portions, for instance).
const (
	MaxLength = 420.0 // metres
	MaxCars   = 20
)

// OnLeg returns the cars on the train while the trip runs from its stop leg to
// stop leg+1, front car first as the service orders them, and without a vehicle
// listed twice (same EVN). The leg is found in the journey by the UIC of its
// departure stop, or of the nearest later trip stop the journey has; ok is false
// when it has none. A car is on the leg when From <= leg's index < To.
//
// changeAt is the trip stop from which the set of cars differs from this leg's
// (the first later one), or -1 when it never does.
func (j *Journey) OnLeg(stopUICs []int, leg int) (cars []Car, changeAt int, ok bool) {
	idx, ok := j.legIndex(stopUICs, leg)
	if !ok {
		return nil, -1, false
	}
	cars = j.carsAt(idx)
	changeAt = -1
	for k := leg + 1; k+1 < len(stopUICs); k++ {
		i, found := j.legIndex(stopUICs, k)
		if !found {
			break
		}
		if !sameCars(cars, j.carsAt(i)) {
			changeAt = k
			break
		}
	}
	return cars, changeAt, true
}

func (j *Journey) legIndex(stopUICs []int, leg int) (int, bool) {
	for k := max(leg, 0); k < len(stopUICs); k++ {
		if stopUICs[k] == 0 {
			continue
		}
		if i := slices.Index(j.Stops, stopUICs[k]); i >= 0 {
			return i, true
		}
	}
	return 0, false
}

func (j *Journey) carsAt(idx int) []Car {
	var out []Car
	seen := map[string]bool{}
	for _, c := range j.Cars {
		if idx < c.From || idx >= c.To {
			continue
		}
		if c.EVN != "" {
			if seen[c.EVN] {
				continue
			}
			seen[c.EVN] = true
		}
		out = append(out, c)
	}
	return out
}

func sameCars(a, b []Car) bool {
	return slices.EqualFunc(a, b, func(x, y Car) bool { return x.EVN == y.EVN && x.Type == y.Type && x.Length == y.Length })
}
