package api

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/danielgtaylor/huma/v2/humatest"

	"lemanlive/internal/timetable"
)

var geneva = "6.0,46.1,6.4,46.3"

func at(h, m int) time.Time { return time.Date(2026, 12, 2, h, m, 0, 0, zurich) }

type fixedDelays struct {
	delays    [][2]int32
	cancelled bool
	force     bool // report ok even without delays
}

func (f fixedDelays) For(string) ([][2]int32, bool, bool) {
	return f.delays, f.cancelled, f.delays != nil || f.force
}
func (fixedDelays) FeedStatus(string) (time.Time, bool) { return at(8, 8), true }

func fixtureZip(t *testing.T) string {
	t.Helper()
	dir := "../timetable/testdata/feed-mini"
	path := filepath.Join(t.TempDir(), "feed.zip")
	out, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(out)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		b, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		w, _ := zw.Create(e.Name())
		w.Write(b)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	out.Close()
	return path
}

func loadedStore(t *testing.T) *timetable.Store {
	t.Helper()
	s := timetable.NewStore(t.TempDir())
	cfgs := []timetable.FeedConfig{{ID: "ch", Name: "Mini", StaticURL: fixtureZip(t), Attribution: "mini"}}
	if err := s.Rebuild(context.Background(), cfgs, at(12, 0)); err != nil {
		t.Fatal(err)
	}
	return s
}

func newAPI(t *testing.T, now time.Time, d Delays) (humatest.TestAPI, *API) {
	t.Helper()
	a := New(loadedStore(t), d, func() time.Time { return now })
	_, h := humatest.New(t)
	a.Register(h)
	return h, a
}

func getTrips(t *testing.T, h humatest.TestAPI, query string) TripsResponse {
	t.Helper()
	rr := h.Get("/api/trips?" + query)
	if rr.Code != 200 {
		t.Fatalf("%s: %d %s", query, rr.Code, rr.Body)
	}
	var r TripsResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func find(r TripsResponse, id string) *TripDTO {
	for i := range r.Trips {
		if r.Trips[i].ID == id {
			return &r.Trips[i]
		}
	}
	return nil
}

func TestTripsGeneva(t *testing.T) {
	h, a := newAPI(t, at(8, 10), NoDelays{})
	r := getTrips(t, h, "bbox="+geneva+"&zoom=12")
	tr := find(r, "ch:20261202:t_rail")
	if tr == nil {
		t.Fatalf("rail missing: %+v", r.Trips)
	}
	if want := time.Date(2026, 12, 2, 0, 0, 0, 0, zurich).Unix(); tr.T0 != want {
		t.Errorf("t0 = %d, want %d", tr.T0, want)
	}
	if len(tr.Stops) != 3 || tr.Mode != "rail" || tr.Line != "S10" {
		t.Errorf("trip = %+v", tr)
	}
	st := a.st.Load()
	trip := st.snap.Trips[st.snap.ByID[tr.ID]]
	if want := timetable.EncodePolyline(trip.Path); tr.Path != "" || r.Paths[tr.PathRef] != want {
		t.Errorf("path = %q ref %d of %q, want %q", tr.Path, tr.PathRef, r.Paths, want)
	}
	if tr.Stops[1][0] != 600+8*3600 {
		t.Errorf("stop 1 arr = %v", tr.Stops[1][0])
	}
	if r.Now != float64(at(8, 10).Unix()) {
		t.Errorf("now = %v", r.Now)
	}
}

func TestTripsZoomAndPlace(t *testing.T) {
	h, _ := newAPI(t, at(10, 2), NoDelays{})
	z12 := getTrips(t, h, "bbox="+geneva+"&zoom=12")
	if len(z12.Trips) == 0 {
		t.Fatal("no trips at 10:02")
	}
	tram := false
	for _, tr := range z12.Trips {
		tram = tram || tr.Mode == "tram"
	}
	if !tram {
		t.Fatalf("no tram at zoom 12: %+v", z12.Trips)
	}
	for _, tr := range getTrips(t, h, "bbox="+geneva+"&zoom=8").Trips {
		if tr.Mode != "rail" {
			t.Errorf("zoom 8 returned %s", tr.Mode)
		}
	}
	zurichBox := "8.4,47.3,8.7,47.5"
	if n := len(getTrips(t, h, "bbox="+zurichBox).Trips); n != 0 {
		t.Errorf("zurich trips = %d", n)
	}
}

func TestTripsNight(t *testing.T) {
	h, _ := newAPI(t, at(0, 30), NoDelays{})
	if find(getTrips(t, h, "bbox="+geneva), "ch:20261201:t_night") == nil {
		t.Error("night trip missing")
	}
}

func TestTripsInvalid(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	for _, q := range []string{"", "zoom=12", "bbox=1,2,3", "bbox=" + geneva + "&zoom=30", "bbox=" + geneva + "&zoom=-1", "bbox=" + geneva + "&zoom=x"} {
		if rr := h.Get("/api/trips?" + q); rr.Code != 422 {
			t.Errorf("%q: %d", q, rr.Code)
		}
	}
}

func TestTripsDelays(t *testing.T) {
	// Arrives 08:20 + 20 min late: still running at 08:30, dropped if delay is small.
	late := fixedDelays{delays: [][2]int32{{0, 0}, {0, 0}, {1200, 1200}}}
	h, _ := newAPI(t, at(8, 30), late)
	tr := find(getTrips(t, h, "bbox="+geneva), "ch:20261202:t_rail")
	if tr == nil || len(tr.Delays) != 3 || tr.Delays[2][0] != 1200 {
		t.Fatalf("late rail = %+v", tr)
	}
	h, _ = newAPI(t, at(8, 30), fixedDelays{delays: [][2]int32{{0, 0}, {0, 0}, {0, 0}}, cancelled: true})
	tr = find(getTrips(t, h, "bbox="+geneva), "ch:20261202:t_rail")
	if tr != nil {
		t.Errorf("finished trip returned: %+v", tr)
	}
	h, _ = newAPI(t, at(8, 15), fixedDelays{delays: [][2]int32{{0, 0}, {0, 0}, {0, 0}}, cancelled: true})
	if tr = find(getTrips(t, h, "bbox="+geneva), "ch:20261202:t_rail"); tr == nil || !tr.Cancelled {
		t.Errorf("cancelled flag: %+v", tr)
	}
}

func TestTripDetail(t *testing.T) {
	h, a := newAPI(t, at(8, 5), NoDelays{})
	rr := h.Get("/api/trips/ch:20261202:t_rail")
	if rr.Code != 200 {
		t.Fatalf("%d %s", rr.Code, rr.Body)
	}
	var d TripDetail
	if err := json.Unmarshal(rr.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	if d.PositionNote != "estimated position" || len(d.StopList) != 3 || d.StopList[0].Name != "Genève, gare Cornavin" {
		t.Errorf("detail = %+v", d)
	}
	if d.Line != "S10" || d.StopList[0].Dep != at(8, 0).Unix() {
		t.Errorf("detail = %+v", d)
	}
	if d.Position == nil {
		t.Fatal("no position")
	}
	st := a.st.Load()
	tr := st.snap.Trips[st.snap.ByID[d.ID]]
	lo, hi := tr.Path[0], tr.Path[1]
	lon, lat := d.Position[0], d.Position[1]
	if lon < min(lo[0], hi[0]) || lon > max(lo[0], hi[0]) || lat < min(lo[1], hi[1]) || lat > max(lo[1], hi[1]) {
		t.Errorf("position %v not between %v and %v", *d.Position, lo, hi)
	}
	if !bytes.Contains(rr.Body.Bytes(), []byte(`"stopList"`)) || !bytes.Contains(rr.Body.Bytes(), []byte(`"arrDelay"`)) {
		t.Errorf("json names: %s", rr.Body)
	}
}

func TestTripDetailNotRunningAndUnknown(t *testing.T) {
	h, _ := newAPI(t, at(9, 0), NoDelays{})
	var d TripDetail
	rr := h.Get("/api/trips/ch:20261202:t_rail")
	if err := json.Unmarshal(rr.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	if d.Position != nil {
		t.Errorf("position = %v", *d.Position)
	}
	if rr := h.Get("/api/trips/ch:20261202:nope"); rr.Code != 404 {
		t.Errorf("unknown: %d", rr.Code)
	}
}

func TestStatus(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), NoDelays{})
	var s StatusResponse
	rr := h.Get("/api/status")
	if err := json.Unmarshal(rr.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Feeds) != 1 || s.Feeds[0].ID != "ch" || s.Feeds[0].Realtime != "off" || s.Feeds[0].Trips == 0 {
		t.Errorf("status = %+v", s)
	}
	h, _ = newAPI(t, at(8, 10), fixedDelays{})
	json.Unmarshal(h.Get("/api/status").Body.Bytes(), &s)
	if s.Feeds[0].Realtime != "live" || s.Feeds[0].RealtimeAge != 120 {
		t.Errorf("live = %+v", s.Feeds[0])
	}
	h, _ = newAPI(t, at(8, 20), fixedDelays{})
	json.Unmarshal(h.Get("/api/status").Body.Bytes(), &s)
	if s.Feeds[0].Realtime != "stale" {
		t.Errorf("stale = %+v", s.Feeds[0])
	}
}

func TestHealthz(t *testing.T) {
	store := timetable.NewStore(t.TempDir())
	a := New(store, NoDelays{}, time.Now)
	_, h := humatest.New(t)
	a.Register(h)
	if rr := h.Get("/healthz"); rr.Code != 503 {
		t.Errorf("before load: %d", rr.Code)
	}
	cfgs := []timetable.FeedConfig{{ID: "ch", StaticURL: fixtureZip(t)}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { store.Run(ctx, cfgs); close(done) }()
	deadline := time.Now().Add(10 * time.Second)
	for !store.Ready() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	rr := h.Get("/healthz")
	if rr.Code != 200 || rr.Body.String() != "ok" {
		t.Errorf("after load: %d %q", rr.Code, rr.Body)
	}
	cancel()
	<-done
}

func TestIndexFollowsSwap(t *testing.T) {
	store := loadedStore(t)
	a := New(store, NoDelays{}, func() time.Time { return at(8, 10) })
	before := a.st.Load()
	if err := store.Rebuild(context.Background(), []timetable.FeedConfig{{ID: "ch", StaticURL: fixtureZip(t)}}, at(12, 0)); err != nil {
		t.Fatal(err)
	}
	after := a.st.Load()
	if after == before || after.snap != store.Snapshot() {
		t.Error("state not replaced on swap")
	}
}

func TestHandlerFrontendAndGzip(t *testing.T) {
	a := New(loadedStore(t), NoDelays{}, func() time.Time { return at(8, 10) })
	a.SetFrontend(fstest.MapFS{}) // independent of any built web/dist
	srv := a.Handler()

	rr := httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest("GET", "/", nil))
	if rr.Code != 404 {
		t.Errorf("no frontend: %d", rr.Code)
	}

	a.SetFrontend(fstest.MapFS{
		"index.html":    {Data: []byte("<html>app</html>")},
		"assets/app.js": {Data: []byte("js")},
	})
	for path, want := range map[string]string{"/": "<html>app</html>", "/assets/app.js": "js", "/some/route": "<html>app</html>"} {
		rr = httptest.NewRecorder()
		srv.ServeHTTP(rr, httptest.NewRequest("GET", path, nil))
		if rr.Code != 200 || rr.Body.String() != want {
			t.Errorf("%s: %d %q", path, rr.Code, rr.Body)
		}
	}
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, httptest.NewRequest("GET", "/api/nothing", nil))
	if rr.Code != 404 {
		t.Errorf("/api/nothing: %d", rr.Code)
	}

	req := httptest.NewRequest("GET", "/api/trips?bbox="+geneva, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	if rr.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("headers = %v", rr.Header())
	}
	zr, err := gzip.NewReader(rr.Body)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(zr)
	var tr TripsResponse
	if err := json.Unmarshal(raw, &tr); err != nil || find(tr, "ch:20261202:t_rail") == nil {
		t.Errorf("gunzipped body: %v %s", err, raw)
	}

	req = httptest.NewRequest("GET", "/api/trips?bbox="+geneva, nil)
	rr = httptest.NewRecorder()
	srv.ServeHTTP(rr, req)
	if rr.Header().Get("Content-Encoding") != "" {
		t.Error("gzip without Accept-Encoding")
	}
}

func TestFrontendCacheHeaders(t *testing.T) {
	a := New(loadedStore(t), NoDelays{}, func() time.Time { return at(8, 10) })
	a.SetFrontend(fstest.MapFS{
		"index.html":           {Data: []byte("<html>app</html>")},
		"sw.js":                {Data: []byte("sw")},
		"manifest.webmanifest": {Data: []byte("{}")},
		"icon-192.png":         {Data: []byte("png")},
		"assets/app-abc.js":    {Data: []byte("js")},
	})
	srv := a.Handler()
	const immutable = "public, max-age=31536000, immutable"
	for _, c := range []struct{ path, cache, ctype string }{
		{"/sw.js", "no-cache", ""},
		{"/manifest.webmanifest", "no-cache", "application/manifest+json"},
		{"/assets/app-abc.js", immutable, ""},
		{"/", "no-cache", ""},
		{"/some/route", "no-cache", ""},
		{"/icon-192.png", "", ""},
	} {
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, httptest.NewRequest("GET", c.path, nil))
		if rr.Code != 200 || rr.Header().Get("Cache-Control") != c.cache {
			t.Errorf("%s: %d Cache-Control %q, want %q", c.path, rr.Code, rr.Header().Get("Cache-Control"), c.cache)
		}
		if c.ctype != "" && rr.Header().Get("Content-Type") != c.ctype {
			t.Errorf("%s: Content-Type %q, want %q", c.path, rr.Header().Get("Content-Type"), c.ctype)
		}
	}
	// a stale page asking for a deleted hashed file must not get the HTML fallback
	for _, p := range []string{"/assets/gone-123.js", "/assets/gone.css", "/assets/nested/gone.woff2"} {
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, httptest.NewRequest("GET", p, nil))
		if rr.Code != 404 || strings.Contains(rr.Body.String(), "<html") {
			t.Errorf("%s: %d %q", p, rr.Code, rr.Body)
		}
	}
}

func TestGzipSkipsEventStream(t *testing.T) {
	h := gzipJSON(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte("data: x\n\n"))
		w.(http.Flusher).Flush()
	}))
	req := httptest.NewRequest("GET", "/", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Header().Get("Content-Encoding") != "" || rr.Body.String() != "data: x\n\n" {
		t.Errorf("sse: %v %q", rr.Header(), rr.Body)
	}
}

func TestCancelledWithoutDelays(t *testing.T) {
	h, _ := newAPI(t, at(8, 10), fixedDelays{cancelled: true, force: true})
	tr := find(getTrips(t, h, "bbox="+geneva), "ch:20261202:t_rail")
	if tr == nil || !tr.Cancelled || tr.Delays != nil {
		t.Fatalf("list: %+v", tr)
	}
	var d TripDetail
	json.Unmarshal(h.Get("/api/trips/ch:20261202:t_rail").Body.Bytes(), &d)
	if !d.Cancelled {
		t.Errorf("detail not cancelled: %+v", d)
	}
}

func TestStatus_FeedDownNoCache(t *testing.T) {
	dead := httptest.NewServer(http.NotFoundHandler())
	url := dead.URL + "/permalink?sig=SECRETSIG"
	dead.Close() // connection refused; the error wraps a url.Error with the URL
	store := timetable.NewStore(t.TempDir())
	cfg := []timetable.FeedConfig{{ID: "ch", Name: "Swiss", StaticURL: url}}
	if err := store.Rebuild(context.Background(), cfg, at(8, 0)); err == nil {
		t.Fatal("rebuild against a dead feed succeeded")
	}
	a := New(store, NoDelays{}, func() time.Time { return at(8, 10) })
	_, h := humatest.New(t)
	a.Register(h)
	rr := h.Get("/api/status")
	var s StatusResponse
	if err := json.Unmarshal(rr.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	if s.Error == "" {
		t.Fatalf("status has no error: %s", rr.Body)
	}
	for _, bad := range []string{"SECRETSIG", "http://", "127.0.0.1", "?"} {
		if strings.Contains(rr.Body.String(), bad) {
			t.Errorf("status leaks %q: %s", bad, rr.Body)
		}
	}
}

func TestSanitizeError(t *testing.T) {
	for in, want := range map[string]string{
		`download ch: Get "https://x.example/a/b.zip?X-Sig=abc&e=1": dial tcp: refused`: `download ch: Get: dial tcp: refused`,
		`plain failure`: `plain failure`,
		`bad status for https://x.example/p?k=v ok`: `bad status for ok`,
	} {
		if got := sanitizeError(in); got != want {
			t.Errorf("sanitizeError(%q) = %q, want %q", in, got, want)
		}
	}
}
