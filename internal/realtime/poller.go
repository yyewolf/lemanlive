package realtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"time"

	gtfsrt "github.com/MobilityData/gtfs-realtime-bindings/golang/gtfs"
	"google.golang.org/protobuf/proto"

	"lemanlive/internal/timetable"
)

const (
	maxBody     = 64 << 20
	defaultPoll = 30 * time.Second
)

// Poll fetches cfg.RealtimeURL every cfg.PollSeconds until ctx ends and feeds
// each good response to s.Apply. key may be empty for feeds without auth. A
// failed poll is logged and the previous delays stay.
func Poll(ctx context.Context, cfg timetable.FeedConfig, key string, s *Store) {
	s.setEnabled(cfg.ID)
	interval := time.Duration(cfg.PollSeconds) * time.Second
	if interval <= 0 {
		interval = defaultPoll
	}
	for {
		wait := interval
		reset, limited, err := s.pollOnce(ctx, cfg, key)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			slog.Warn("realtime poll failed", "feed", cfg.ID, "err", err)
		}
		if limited {
			wait = max(wait, reset.Sub(s.clock()))
		}
		select {
		case <-ctx.Done():
			return
		case <-s.after(wait):
		}
	}
}

// pollOnce makes one request. limited is true when the response said no
// requests remain; reset is then when they do again.
func (s *Store) pollOnce(ctx context.Context, cfg timetable.FeedConfig, key string) (reset time.Time, limited bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.RealtimeURL, nil)
	if err != nil {
		return reset, false, fmt.Errorf("realtime %s: %w", cfg.ID, err)
	}
	if cfg.AuthHeader != "" && key != "" {
		req.Header.Set(cfg.AuthHeader, cfg.AuthPrefix+key)
	}
	client := s.client
	if client == nil {
		client = &http.Client{Timeout: s.timeout}
	}
	resp, err := client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) { // the URL may carry a signature: keep only the cause
			err = ue.Err
		}
		return reset, false, fmt.Errorf("realtime %s: %w", cfg.ID, err)
	}
	defer resp.Body.Close()
	reset, limited = rateLimit(resp.Header)

	if resp.StatusCode != http.StatusOK {
		return reset, limited, fmt.Errorf("realtime %s: HTTP %d", cfg.ID, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil {
		return reset, limited, fmt.Errorf("realtime %s: read body: %w", cfg.ID, err)
	}
	if len(body) > maxBody {
		return reset, limited, fmt.Errorf("realtime %s: body over %d bytes", cfg.ID, maxBody)
	}
	var msg gtfsrt.FeedMessage
	if err := proto.Unmarshal(body, &msg); err != nil {
		return reset, limited, fmt.Errorf("realtime %s: decode: %w", cfg.ID, err)
	}
	if msg.GetHeader() == nil {
		return reset, limited, fmt.Errorf("realtime %s: not a feed message", cfg.ID)
	}
	s.Apply(cfg.ID, &msg)
	return reset, limited, nil
}

// rateLimit reads X-Ratelimit-Remaining and X-Ratelimit-Reset (unix seconds).
func rateLimit(h http.Header) (reset time.Time, exhausted bool) {
	rem, err := strconv.Atoi(h.Get("X-Ratelimit-Remaining"))
	if err != nil || rem > 0 {
		return time.Time{}, false
	}
	at, err := strconv.ParseInt(h.Get("X-Ratelimit-Reset"), 10, 64)
	if err != nil {
		return time.Time{}, false
	}
	return time.Unix(at, 0), true
}
