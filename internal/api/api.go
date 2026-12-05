// Package api serves the HTTP API and the embedded frontend.
package api

import (
	"bytes"
	"context"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"sync/atomic"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humago"
	"github.com/danielgtaylor/huma/v2/sse"

	"lemanlive/internal/index"
	"lemanlive/internal/journey"
	"lemanlive/internal/timetable"
	"lemanlive/web"
)

var zurich = func() *time.Location {
	loc, err := time.LoadLocation("Europe/Zurich")
	if err != nil {
		panic(err)
	}
	return loc
}()

// state pairs a snapshot with its index so a request never sees a mix.
type state struct {
	snap  *timetable.Snapshot
	idx   *index.Index
	stops *index.Stops
}

func newState(s *timetable.Snapshot) *state {
	return &state{snap: s, idx: index.New(s), stops: index.NewStops(s)}
}

type API struct {
	store     *timetable.Store
	delays    Delays
	clock     func() time.Time
	st        atomic.Pointer[state]
	front     fs.FS
	hub       *Hub
	forms     Formations // nil: no formation data
	tracks    Tracks     // nil: no track graph
	tileCache tileCache
	jny       atomic.Pointer[journey.Index]
}

// New builds the API and keeps its index in step with store snapshots.
func New(store *timetable.Store, delays Delays, clock func() time.Time) *API {
	a := &API{store: store, delays: delays, clock: clock}
	if sub, err := fs.Sub(web.Dist, "dist"); err == nil {
		a.front = sub
	}
	a.hub = newHub(a)
	store.OnSwap(func(s *timetable.Snapshot) { a.st.Store(newState(s)) })
	store.OnSwap(func(*timetable.Snapshot) { a.hub.closeAll() })
	if a.st.Load() == nil {
		s := store.Snapshot()
		a.st.CompareAndSwap(nil, newState(s))
	}
	a.initJourneys()
	return a
}

// Hub returns the hub that fans real-time changes out to stream subscribers.
func (a *API) Hub() *Hub { return a.hub }

// SetFormations enables /api/trips/{id}/formation. Call it before serving;
// without it the endpoint answers 404.
func (a *API) SetFormations(f Formations) { a.forms = f }

// SetFrontend replaces the filesystem served at "/" (index.html fallback).
func (a *API) SetFrontend(f fs.FS) { a.front = f }

// Register adds every API operation to api.
func (a *API) Register(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-trips", Method: http.MethodGet, Path: "/api/trips",
		Summary: "Trips active in a box during the next 10 minutes",
	}, a.listTrips)
	huma.Register(api, huma.Operation{
		OperationID: "get-trip", Method: http.MethodGet, Path: "/api/trips/{id}",
		Summary: "One trip with its stops and estimated position",
	}, a.getTrip)
	huma.Register(api, huma.Operation{
		OperationID: "get-trip-formation", Method: http.MethodGet, Path: "/api/trips/{id}/formation",
		Summary: "Cars of a train on its current leg, front first; 404 when unknown",
	}, a.getFormation)
	huma.Register(api, huma.Operation{
		OperationID: "list-stops", Method: http.MethodGet, Path: "/api/stops",
		Summary: "Stations in a box, fewer kinds when zoomed out",
	}, a.listStops)
	huma.Register(api, huma.Operation{
		OperationID: "search-stops", Method: http.MethodGet, Path: "/api/stops/search",
		Summary: "Stations by name",
	}, a.searchStops)
	huma.Register(api, huma.Operation{
		OperationID: "get-stop", Method: http.MethodGet, Path: "/api/stops/{id}",
		Summary: "One station with its next departures",
	}, a.getStop)
	huma.Register(api, huma.Operation{
		OperationID: "get-status", Method: http.MethodGet, Path: "/api/status",
		Summary: "Feed and real-time status",
	}, a.getStatus)
	a.registerJourneys(api)
	a.registerTracks(api)
	a.registerTrackTiles(api)
	sse.Register(api, huma.Operation{
		OperationID: "stream", Method: http.MethodGet, Path: "/api/stream",
		Summary: "Server-sent events: delay changes, new trips, status and clock",
	}, map[string]any{
		"delay": DelayEvent{}, "cancel": CancelEvent{}, "trip": TripEvent{},
		"status": StatusEvent{}, "clock": ClockEvent{},
	}, a.stream)
	huma.Register(api, huma.Operation{
		OperationID: "healthz", Method: http.MethodGet, Path: "/healthz",
		Summary: "Liveness once the start-up load is done",
	}, a.healthz)
}

// Handler serves the API (gzip for JSON) and the frontend.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	cfg := huma.DefaultConfig("LemanLive", "1.0.0")
	cfg.DocsPath = ""
	cfg.CreateHooks = nil // no $schema links: they only add bytes
	a.Register(humago.New(mux, cfg))
	mux.HandleFunc("/", a.serveFrontend)
	return gzipJSON(mux)
}

type healthOut struct {
	Status      int
	ContentType string `header:"Content-Type"`
	Body        []byte
}

func (a *API) healthz(context.Context, *struct{}) (*healthOut, error) {
	if a.store.Ready() {
		return &healthOut{Status: http.StatusOK, ContentType: "text/plain; charset=utf-8", Body: []byte("ok")}, nil
	}
	return &healthOut{Status: http.StatusServiceUnavailable, ContentType: "text/plain; charset=utf-8", Body: []byte("loading")}, nil
}

func (a *API) serveFrontend(w http.ResponseWriter, r *http.Request) {
	if a.front == nil || strings.HasPrefix(r.URL.Path, "/api/") {
		http.NotFound(w, r)
		return
	}
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	b, err := fs.ReadFile(a.front, name)
	if err != nil {
		// a stale page asking for a deleted hashed file must get a 404, not HTML it would try to run
		if strings.HasPrefix(name, "assets/") && path.Ext(name) != "" {
			http.NotFound(w, r)
			return
		}
		name = "index.html"
		if b, err = fs.ReadFile(a.front, name); err != nil {
			http.Error(w, "frontend not built", http.StatusNotFound)
			return
		}
	}
	switch {
	case name == "index.html" || name == "sw.js" || name == "manifest.webmanifest":
		// revalidated every time: a browser must see a new worker, manifest or shell at once
		w.Header().Set("Cache-Control", "no-cache")
	case strings.HasPrefix(name, "assets/"):
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable") // content-hashed names
	}
	if name == "manifest.webmanifest" {
		w.Header().Set("Content-Type", "application/manifest+json")
	}
	if a.servePrecompressed(w, r, name) {
		return
	}
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(b))
}
