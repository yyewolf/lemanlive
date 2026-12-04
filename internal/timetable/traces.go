package timetable

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"lemanlive/internal/geo"
)

// Trace is where the vehicles of one line drive, as its operator publishes
// it: polylines in any order and direction, for both directions of the line.
type Trace struct {
	Operator string        // agency_name of the trips it is for
	Line     string        // lineKey of the route_short_name
	Lines    [][]geo.Point // [lon, lat]
}

// traceMaxAge is how long a downloaded trace file is used before it is
// fetched again. Line traces change with the network, a few times a year.
const traceMaxAge = 7 * 24 * time.Hour

// traceTol is how far (metres) a road or track may be from a trace and still
// be the one it draws. The Geneva traces lie within a metre of OpenStreetMap
// along a street, but cut across roundabouts and junctions by up to 7 m: at
// 6 m the roads on a trace did not join up there.
const traceTol = 10

// lineKey makes line names from two sources comparable: "02" and "2", "e"
// and "E" are the same line.
func lineKey(s string) string {
	s = strings.ToUpper(strings.TrimSpace(s))
	if t := strings.TrimLeft(s, "0"); t != "" || s == "" {
		return t
	}
	return "0"
}

// ParseTraces reads a GeoJSON FeatureCollection of LineString and
// MultiLineString features in WGS 84. The property prop of a feature names
// its line; features of one line are merged, in order of first appearance.
// Features without it or without a line geometry are skipped. No usable
// feature at all is an error (a service answering with an error document).
func ParseTraces(r io.Reader, operator, prop string) ([]Trace, error) {
	var doc struct {
		Features []struct {
			Properties map[string]any `json:"properties"`
			Geometry   *struct {
				Type        string          `json:"type"`
				Coordinates json.RawMessage `json:"coordinates"`
			} `json:"geometry"`
		} `json:"features"`
	}
	if err := json.NewDecoder(r).Decode(&doc); err != nil {
		return nil, fmt.Errorf("parse traces: %w", err)
	}
	var out []Trace
	at := map[string]int{}
	for _, f := range doc.Features {
		if f.Geometry == nil {
			continue
		}
		var name string
		switch v := f.Properties[prop].(type) {
		case string:
			name = v
		case float64:
			name = fmt.Sprint(v)
		}
		key := lineKey(name)
		if key == "" {
			continue
		}
		var parts [][][]float64
		switch f.Geometry.Type {
		case "LineString":
			var one [][]float64
			if json.Unmarshal(f.Geometry.Coordinates, &one) == nil {
				parts = [][][]float64{one}
			}
		case "MultiLineString":
			_ = json.Unmarshal(f.Geometry.Coordinates, &parts)
		}
		for _, part := range parts {
			line := make([]geo.Point, 0, len(part))
			for _, c := range part {
				if len(c) >= 2 {
					line = append(line, geo.Point{c[0], c[1]})
				}
			}
			if len(line) < 2 {
				continue
			}
			i, ok := at[key]
			if !ok {
				i = len(out)
				at[key] = i
				out = append(out, Trace{Operator: operator, Line: key})
			}
			out[i].Lines = append(out[i].Lines, line)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("parse traces: no line features")
	}
	return out, nil
}

// LoadTraces returns the line traces of a feed and the attributions of the
// sources that gave some. Each source is kept in dir and fetched again when
// the copy is older than traceMaxAge; a source that cannot be fetched or read
// is served from the copy, and without one it is left out with a warning:
// its lines are then routed like any other.
func LoadTraces(ctx context.Context, cfg FeedConfig, dir string, now time.Time) (traces []Trace, credits []string) {
	for i, tc := range cfg.Traces {
		ts, err := loadTrace(ctx, tc, filepath.Join(dir, fmt.Sprintf("%s.traces-%d.geojson", cfg.ID, i)), now)
		if err != nil {
			slog.Warn("line traces unavailable", "feed", cfg.ID, "operator", tc.Operator, "err", err)
		}
		if len(ts) == 0 {
			continue
		}
		traces = append(traces, ts...)
		if tc.Attribution != "" {
			credits = append(credits, tc.Attribution)
		}
	}
	return traces, credits
}

func loadTrace(ctx context.Context, tc TraceConfig, path string, now time.Time) ([]Trace, error) {
	read := func(p string) ([]Trace, error) {
		f, err := os.Open(p)
		if err != nil {
			return nil, err
		}
		defer func() { _ = f.Close() }()
		return ParseTraces(f, tc.Operator, tc.LineProperty)
	}
	if local, ok := localPath(tc.URL); ok {
		return read(local)
	}
	if fi, err := os.Stat(path); err == nil && now.Sub(fi.ModTime()) < traceMaxAge {
		if ts, err := read(path); err == nil {
			return ts, nil
		}
	}
	ts, err := fetchTrace(ctx, tc, path, read)
	if err != nil {
		if old, oerr := read(path); oerr == nil {
			return old, fmt.Errorf("using the copy of an earlier download: %w", err)
		}
		return nil, err
	}
	return ts, nil
}

// fetchTrace downloads tc.URL and, when it parses, puts it at path.
func fetchTrace(ctx context.Context, tc TraceConfig, path string, read func(string) ([]Trace, error)) ([]Trace, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, tc.URL, nil)
	if err != nil {
		return nil, err
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("unexpected status %s", resp.Status)
	}
	tmp := path + ".tmp"
	if _, err := copyToFile(tmp, resp.Body); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	ts, err := read(tmp)
	if err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	return ts, nil
}

// tracesID identifies the trace sources of cfgs for the snapshot cache: ""
// without any, so that adding, removing or changing one rebuilds the paths.
func tracesID(cfgs []FeedConfig) string {
	h := fnv.New64a()
	n := 0
	for _, cfg := range cfgs {
		for _, tc := range cfg.Traces {
			for _, part := range []string{cfg.ID, tc.URL, tc.Operator, tc.LineProperty} {
				_, _ = h.Write([]byte(part + "\x00"))
			}
			n++
		}
	}
	if n == 0 {
		return ""
	}
	return fmt.Sprintf("+traces:%x", h.Sum64())
}
