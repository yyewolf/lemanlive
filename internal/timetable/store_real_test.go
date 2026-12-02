package timetable

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestStore_Real rebuilds the real feed through a file static_url and times
// the cache. Run with LEMANLIVE_REAL_ZIP=<path to ch.zip> go test -run Store_Real -timeout 20m -v.
func TestStore_Real(t *testing.T) {
	zip := os.Getenv("LEMANLIVE_REAL_ZIP")
	if zip == "" {
		t.Skip("LEMANLIVE_REAL_ZIP not set")
	}
	abs, err := filepath.Abs(zip)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cfgs := []FeedConfig{{ID: "ch", Name: "Swiss GTFS", StaticURL: "file://" + abs}}
	s := NewStore(dir)
	start := time.Now()
	if err := s.Rebuild(context.Background(), cfgs, time.Now()); err != nil {
		t.Fatal(err)
	}
	total := time.Since(start)
	fi, err := os.Stat(filepath.Join(dir, "snapshot.gob"))
	if err != nil {
		t.Fatal(err)
	}
	n := len(s.Snapshot().Trips)
	start = time.Now()
	if err := writeCache(filepath.Join(dir, "again.gob"), s.Snapshot()); err != nil {
		t.Fatal(err)
	}
	write := time.Since(start)
	s2 := NewStore(dir)
	start = time.Now()
	if err := s2.LoadCache(); err != nil {
		t.Fatal(err)
	}
	t.Logf("rebuild %s, cache %d MiB, write %s, load %s, trips %d -> %d",
		total.Round(time.Second), fi.Size()>>20, write.Round(time.Millisecond), time.Since(start).Round(time.Millisecond), n, len(s2.Snapshot().Trips))
	if len(s2.Snapshot().Trips) != n {
		t.Error("trip count differs after load")
	}
}
