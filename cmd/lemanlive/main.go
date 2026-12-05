// Command lemanlive serves the LemanLive API and web map.
package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/caarlos0/env/v11"
	"github.com/joho/godotenv"

	"lemanlive/internal/api"
	"lemanlive/internal/formation"
	"lemanlive/internal/railgraph"
	"lemanlive/internal/realtime"
	"lemanlive/internal/timetable"
)

// version is set at release time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `usage:
  lemanlive                serve the API and the map
  lemanlive update-graph   download the published track graph to LEMANLIVE_GRAPH`

func main() {
	var err error
	switch args := os.Args[1:]; {
	case len(args) == 0:
		slog.Info("lemanlive starting", "version", version)
		err = run()
	case len(args) == 1 && args[0] == "update-graph":
		err = updateGraph()
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		slog.Error("lemanlive failed", "err", err)
		os.Exit(1)
	}
}

// updateGraph replaces the graph at LEMANLIVE_GRAPH with the one CI publishes
// for this build's format version, unless it is the same already. A running
// server keeps its graph until it restarts.
func updateGraph() error {
	conf, err := loadConfig()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	slog.Info("checking the published track graph", "url", conf.GraphURL, "path", conf.Graph)
	updated, err := railgraph.Fetch(ctx, &http.Client{Timeout: 15 * time.Minute}, conf.GraphURL, conf.Graph)
	if err != nil {
		return fmt.Errorf("update graph: %w", err)
	}
	if updated {
		slog.Info("track graph updated; restart the server to use it", "path", conf.Graph)
	} else {
		slog.Info("track graph already up to date", "path", conf.Graph)
	}
	return nil
}

// loadConfig reads ./.env, then the environment.
func loadConfig() (config, error) {
	// Variables already set in the environment win over .env. A missing .env is normal.
	if err := godotenv.Load(".env"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		// godotenv parse errors quote the offending file text, which can hold secret
		// values, so only the file-access error is logged verbatim.
		var pathErr *fs.PathError
		if errors.As(err, &pathErr) {
			slog.Warn("could not read .env", "err", err)
		} else {
			slog.Warn("could not parse .env", "err", fmt.Sprintf("%T", err))
		}
	}
	var conf config
	if err := env.Parse(&conf); err != nil {
		return conf, fmt.Errorf("read environment: %w", err)
	}
	if conf.GraphURL == "" {
		conf.GraphURL = railgraph.ReleaseURL(railgraph.DefaultReleaseBase)
	}
	return conf, nil
}

func run() error {
	conf, err := loadConfig()
	if err != nil {
		return err
	}
	cacheDir, addr := conf.Cache, conf.Addr

	cfgs, err := timetable.LoadConfig(conf.Feeds)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	clock, fake, err := newClock(conf.FakeNow, time.Now, time.Now())
	if err != nil {
		return err
	}
	if fake {
		slog.Warn("fake clock active: LEMANLIVE_FAKE_NOW is for tests only", "start", clock())
	}
	store := timetable.NewStore(cacheDir)
	store.SetClock(clock)
	rt := realtime.NewStore(store, clock)
	a := api.New(store, rt, clock)
	rt.Subscribe(a.Hub().OnChanges)
	if conf.FormationKey != "" {
		a.SetFormations(formation.New(conf.FormationKey))
	} else {
		slog.Info("train formations off: OTD_FORMATION_KEY is empty")
	}
	// The id is read before the graph, so a file replaced during the load gets
	// an id that does not match the cached snapshot and is re-routed next start.
	graphID := graphFileID(conf.Graph)
	graph := loadGraph(conf.Graph)
	var router timetable.LegRouter
	if graph != nil {
		router = railgraph.NewRouter(graph)
		a.SetTracks(graph) // the client draws the track from it
	}
	store.SetRouter(identifiedRouter(router, graphID, conf.Graph))
	go store.Run(ctx, cfgs)
	go runHub(ctx, a.Hub())
	for _, cfg := range cfgs {
		if cfg.RealtimeURL == "" {
			continue
		}
		key := ""
		if cfg.AuthEnv != "" {
			if key = os.Getenv(cfg.AuthEnv); key == "" {
				slog.Warn("real-time disabled: key variable is empty", "feed", cfg.ID, "env", cfg.AuthEnv)
				continue
			}
		}
		go func() {
			// nothing to match updates against before the first snapshot
			for !store.Ready() {
				select {
				case <-ctx.Done():
					return
				case <-time.After(500 * time.Millisecond):
				}
			}
			realtime.Poll(ctx, cfg, key, rt)
		}()
	}

	srv := &http.Server{Addr: addr, Handler: a.Handler(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	slog.Info("listening", "addr", addr)

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdown); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// runHub drives the stream hub: clock and status every 15 s, new trips every 60 s.
func runHub(ctx context.Context, h *api.Hub) {
	clock, trips := time.NewTicker(15*time.Second), time.NewTicker(time.Minute)
	defer clock.Stop()
	defer trips.Stop()
	h.Run(ctx, clock.C, trips.C)
}

// config is the process configuration read from the environment. Per-feed
// API keys are looked up by the auth_env names in feeds.yaml instead.
type config struct {
	Cache string `env:"LEMANLIVE_CACHE" envDefault:"./cache"`
	Feeds string `env:"LEMANLIVE_FEEDS" envDefault:"./feeds.yaml"`
	Addr  string `env:"LEMANLIVE_ADDR" envDefault:":8080"`
	// Graph is the track graph built by `make graph`; absent means straight lines.
	Graph string `env:"LEMANLIVE_GRAPH" envDefault:"./cache/graph.bin"`
	// GraphURL is where update-graph downloads the graph; its checksum is GraphURL.sha256.
	GraphURL string `env:"LEMANLIVE_GRAPH_URL"`
	// FormationKey is the key of the Train Formation Service; empty switches formations off.
	FormationKey string `env:"OTD_FORMATION_KEY"`
	// FakeNow is an RFC 3339 instant for tests; the clock then starts there and keeps running.
	FakeNow string `env:"LEMANLIVE_FAKE_NOW"`
}

// newClock returns real when fakeNow is empty. Otherwise it returns a clock that
// reads fakeNow plus the time real() has advanced since start.
func newClock(fakeNow string, real func() time.Time, start time.Time) (clock func() time.Time, fake bool, err error) {
	if fakeNow == "" {
		return real, false, nil
	}
	at, err := time.Parse(time.RFC3339, fakeNow)
	if err != nil {
		return nil, false, fmt.Errorf("LEMANLIVE_FAKE_NOW: %w", err)
	}
	return func() time.Time { return at.Add(real().Sub(start)) }, true, nil
}

// loadGraph loads the track graph at path. It returns nil, after exactly one
// warning, when the file is missing, unreadable or of another format version, so
// the server then draws straight lines between stops.
func loadGraph(path string) *railgraph.Graph {
	g, err := railgraph.Load(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		slog.Warn("track graph not found, using straight lines (build it with make graph)", "path", path)
		return nil
	case errors.Is(err, railgraph.ErrFormat):
		slog.Warn("track graph has another format version, using straight lines (rebuild it with make graph)", "path", path, "err", err)
		return nil
	case err != nil:
		slog.Warn("track graph unreadable, using straight lines", "path", path, "err", err)
		return nil
	}
	slog.Info("track graph loaded", "path", path)
	return g
}

// identifiedRouter returns r with its graph id, or no router and an empty id
// when there is no router or, after a warning, when the id is empty: a routed
// snapshot cached without an id could not tell a later graph change.
func identifiedRouter(r timetable.LegRouter, id, path string) (timetable.LegRouter, string) {
	if r != nil && id == "" {
		slog.Warn("track graph loaded but its file cannot be identified, using straight lines", "path", path)
		r = nil
	}
	if r == nil {
		return nil, ""
	}
	return r, id
}

// graphFileID identifies the graph file by size and modification time; it is ""
// when the file cannot be read.
func graphFileID(path string) string {
	fi, err := os.Stat(path)
	if err != nil {
		return ""
	}
	return fmt.Sprintf("%d-%d", fi.Size(), fi.ModTime().UnixNano())
}
