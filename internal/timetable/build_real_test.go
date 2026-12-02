package timetable

import (
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"lemanlive/internal/gtfs"
)

// TestBuildFeed_Real builds the real Swiss feed. Run it with
// LEMANLIVE_REAL_ZIP=<path to ch.zip> go test -run Real -timeout 20m -v.
func TestBuildFeed_Real(t *testing.T) {
	path := os.Getenv("LEMANLIVE_REAL_ZIP")
	if path == "" {
		t.Skip("LEMANLIVE_REAL_ZIP not set")
	}
	today := gtfs.DayOf(time.Now(), zurich)
	days := []gtfs.Day{today.Add(-1), today, today.Add(1)}

	var peak uint64
	done := make(chan struct{})
	go func() {
		var ms runtime.MemStats
		for {
			runtime.ReadMemStats(&ms)
			peak = max(peak, ms.Sys)
			select {
			case <-done:
				return
			case <-time.After(200 * time.Millisecond):
			}
		}
	}()

	start := time.Now()
	fd, err := BuildFeed(FeedConfig{ID: "ch", Name: "Swiss GTFS"}, path, days, zurich)
	elapsed := time.Since(start)
	close(done)
	if err != nil {
		t.Fatal(err)
	}
	skips := 0
	for _, n := range fd.Info.Skipped {
		skips += n
	}
	hwm := ""
	if b, err := os.ReadFile("/proc/self/status"); err == nil { // Linux only; peak resident set
		for _, l := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(l, "VmHWM:") {
				hwm = strings.TrimSpace(strings.TrimPrefix(l, "VmHWM:"))
			}
		}
	}
	t.Logf("peak resident (VmHWM) = %s", hwm)
	t.Logf("days=%v duration=%s trips=%d stops=%d skipped=%v peak_sys=%d MiB",
		days, elapsed.Round(time.Second), len(fd.Trips), len(fd.Stops), fd.Info.Skipped, peak>>20)
	if len(fd.Trips) < 100000 {
		t.Errorf("only %d trips, want more than 100000", len(fd.Trips))
	}
	if skips*100 > len(fd.Trips) {
		t.Errorf("%d skips are 1%% or more of %d trips", skips, len(fd.Trips))
	}
}
