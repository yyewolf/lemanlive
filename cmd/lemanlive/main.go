// Command lemanlive serves the LemanLive API and web map.
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/caarlos0/env/v11"

	"lemanlive/internal/api"
	"lemanlive/internal/realtime"
	"lemanlive/internal/timetable"
)

func main() {
	if err := run(); err != nil {
		slog.Error("lemanlive failed", "err", err)
		os.Exit(1)
	}
}

func run() error {
	if err := loadDotEnv(".env"); err != nil {
		slog.Warn("could not read .env", "err", err)
	}
	var conf config
	if err := env.Parse(&conf); err != nil {
		return fmt.Errorf("read environment: %w", err)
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

	store := timetable.NewStore(cacheDir)
	rt := realtime.NewStore(store, time.Now)
	a := api.New(store, rt, time.Now)
	rt.Subscribe(a.Hub().OnChanges)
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
}

// loadDotEnv reads KEY=VALUE lines from path into the environment without
// overriding variables that are already set. A missing file is not an error.
// Values are never logged.
func loadDotEnv(path string) error {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		if !ok || k == "" {
			continue
		}
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		if _, set := os.LookupEnv(k); !set {
			os.Setenv(k, v)
		}
	}
	return sc.Err()
}
