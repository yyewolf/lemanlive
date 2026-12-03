package main

import (
	"bytes"
	"compress/gzip"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/caarlos0/env/v11"
	"github.com/joho/godotenv"

	"lemanlive/internal/railgraph"
)

func TestDotEnvLoad(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("LL_NEW=from-file\nLL_SET=from-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	// t.Setenv restores the original state at cleanup; Unsetenv makes LL_NEW unset for the test.
	t.Setenv("LL_NEW", "")
	os.Unsetenv("LL_NEW")
	t.Setenv("LL_SET", "from-env")

	if err := godotenv.Load(".env"); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("LL_NEW"); got != "from-file" {
		t.Errorf("LL_NEW = %q, want %q", got, "from-file")
	}
	if got := os.Getenv("LL_SET"); got != "from-env" {
		t.Errorf("LL_SET = %q, want %q (already-set variable must win)", got, "from-env")
	}
}

func TestConfigDefaultsAndOverride(t *testing.T) {
	// An empty value is treated as unset by env.Parse, so defaults apply regardless of the shell.
	for _, k := range []string{"LEMANLIVE_CACHE", "LEMANLIVE_FEEDS", "LEMANLIVE_ADDR"} {
		t.Setenv(k, "")
	}
	var c config
	if err := env.Parse(&c); err != nil {
		t.Fatal(err)
	}
	if c.Cache != "./cache" || c.Feeds != "./feeds.yaml" || c.Addr != ":8080" {
		t.Errorf("defaults = %+v", c)
	}
	t.Setenv("LEMANLIVE_ADDR", ":9")
	if err := env.Parse(&c); err != nil || c.Addr != ":9" {
		t.Errorf("override = %+v, %v", c, err)
	}
}

func TestNewClock(t *testing.T) {
	start := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	real := func() time.Time { return start.Add(90 * time.Second) }

	clock, fake, err := newClock("", real, start)
	if err != nil || fake || !clock().Equal(real()) {
		t.Errorf("empty = %v, %v, %v; want the real clock", clock(), fake, err)
	}

	clock, fake, err = newClock("2026-12-02T08:10:00+01:00", real, start)
	if err != nil || !fake {
		t.Fatalf("fake = %v, %v", fake, err)
	}
	want := time.Date(2026, 12, 2, 7, 11, 30, 0, time.UTC) // 08:10 +01:00 plus 90 s since start
	if !clock().Equal(want) {
		t.Errorf("clock() = %v, want %v", clock(), want)
	}

	if _, _, err := newClock("yesterday", real, start); err == nil {
		t.Error("newClock accepted a non-RFC 3339 value")
	}
}

func TestLoadGraph_MissingOrOld(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	if loadRouter(filepath.Join(t.TempDir(), "none.bin")) != nil {
		t.Fatal("missing file: want nil router")
	}
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte("LLRG\x00\x00\x00\x00"))
	zw.Close()
	old := filepath.Join(t.TempDir(), "old.bin")
	if err := os.WriteFile(old, gz.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	if loadRouter(old) != nil {
		t.Fatal("old format: want nil router")
	}
	if strings.Count(buf.String(), "level=WARN") != 2 { // one per call
		t.Fatal(buf.String())
	}
}

func TestConfig_GraphDefault(t *testing.T) {
	t.Setenv("LEMANLIVE_GRAPH", "") // registers the restore; Unsetenv then makes it truly unset
	os.Unsetenv("LEMANLIVE_GRAPH")
	var conf config
	if err := env.Parse(&conf); err != nil {
		t.Fatal(err)
	}
	if conf.Graph != "./cache/graph.bin" {
		t.Fatalf("Graph = %q", conf.Graph)
	}
}

func TestGraphFileID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "g.bin")
	if got := graphFileID(path); got != "" {
		t.Fatalf("missing file: %q", got)
	}
	if err := os.WriteFile(path, []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := graphFileID(path)
	if a == "" || a != graphFileID(path) {
		t.Fatalf("unstable id %q", a)
	}
	if err := os.WriteFile(path, []byte("longer content"), 0o600); err != nil {
		t.Fatal(err)
	}
	if b := graphFileID(path); b == a {
		t.Fatalf("id unchanged after rewrite: %q", b)
	}
}

func TestIdentifiedRouter(t *testing.T) {
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	r := railgraph.NewRouter(railgraph.NewGraph(nil, nil, nil))
	if got, id := identifiedRouter(r, "", "g.bin"); got != nil || id != "" {
		t.Fatal("empty id: want no router", got, id)
	}
	if strings.Count(buf.String(), "level=WARN") != 1 {
		t.Fatal(buf.String())
	}
	if got, id := identifiedRouter(nil, "1-2", "g.bin"); got != nil || id != "" {
		t.Fatal("no router: want empty id", id)
	}
	if got, id := identifiedRouter(r, "1-2", "g.bin"); got != r || id != "1-2" {
		t.Fatal(got, id)
	}
}

func TestConfig_GraphURL(t *testing.T) {
	t.Chdir(t.TempDir()) // no .env
	t.Setenv("LEMANLIVE_GRAPH_URL", "")
	c, err := loadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if want := "https://github.com/yyewolf/lemanlive/releases/download/graph-v1/graph.bin"; c.GraphURL != want {
		t.Errorf("default GraphURL = %q, want %q", c.GraphURL, want)
	}
	t.Setenv("LEMANLIVE_GRAPH_URL", "https://mirror.test/graph.bin")
	if c, err = loadConfig(); err != nil || c.GraphURL != "https://mirror.test/graph.bin" {
		t.Errorf("override = %q, %v", c.GraphURL, err)
	}
}
