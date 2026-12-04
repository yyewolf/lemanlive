package timetable

import (
	"fmt"
	"os"

	"gopkg.in/yaml.v3"
)

// FeedConfig describes one GTFS feed.
type FeedConfig struct {
	ID          string `yaml:"id"`
	Name        string `yaml:"name"`
	StaticURL   string `yaml:"static_url"`
	RealtimeURL string `yaml:"realtime_url"`
	AuthHeader  string `yaml:"auth_header"` // header name, e.g. "Authorization"
	AuthPrefix  string `yaml:"auth_prefix"` // e.g. "Bearer "
	AuthEnv     string `yaml:"auth_env"`    // env var holding the key
	PollSeconds int    `yaml:"poll_seconds"`
	Attribution string `yaml:"attribution"`
	// Traces are published line traces: where they cover a line of the feed,
	// its vehicles follow them (see ApplyGeometry).
	Traces []TraceConfig `yaml:"traces"`
}

// TraceConfig is one source of line traces: a GeoJSON FeatureCollection of
// LineString or MultiLineString features in WGS 84, one or more per line.
type TraceConfig struct {
	URL          string `yaml:"url"`           // http(s) URL, file:// URL or plain path
	Operator     string `yaml:"operator"`      // agency_name of the trips the traces are for
	LineProperty string `yaml:"line_property"` // feature property holding the route_short_name
	Attribution  string `yaml:"attribution"`   // added to the feed's while the traces are in use
}

// LoadConfig reads the feeds listed under the top-level "feeds" key.
func LoadConfig(path string) ([]FeedConfig, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read feed config: %w", err)
	}
	var doc struct {
		Feeds []FeedConfig `yaml:"feeds"`
	}
	if err := yaml.Unmarshal(b, &doc); err != nil {
		return nil, fmt.Errorf("parse feed config %s: %w", path, err)
	}
	seen := map[string]bool{}
	for i, f := range doc.Feeds {
		if f.ID == "" || f.StaticURL == "" {
			return nil, fmt.Errorf("feed config %s: feed %d needs id and static_url", path, i)
		}
		if seen[f.ID] {
			return nil, fmt.Errorf("feed config %s: duplicate feed id %q", path, f.ID)
		}
		seen[f.ID] = true
		for j, tc := range f.Traces {
			if tc.URL == "" || tc.Operator == "" || tc.LineProperty == "" {
				return nil, fmt.Errorf("feed config %s: trace %d of feed %q needs url, operator and line_property", path, j, f.ID)
			}
		}
	}
	return doc.Feeds, nil
}
