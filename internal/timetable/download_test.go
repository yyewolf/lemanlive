package timetable

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

// countingTransport counts the body bytes the client actually reads.
type countingTransport struct{ read atomic.Int64 }

func (c *countingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err == nil && resp.StatusCode == http.StatusOK {
		resp.Body = &countedBody{resp.Body, c}
	}
	return resp, err
}

type countedBody struct {
	inner io.ReadCloser
	c     *countingTransport
}

func (b *countedBody) Read(p []byte) (int, error) {
	n, err := b.inner.Read(p)
	b.c.read.Add(int64(n))
	return n, err
}
func (b *countedBody) Close() error { return b.inner.Close() }

// feedServer redirects /permalink to /download/<name>?sig=<n>, a dated path
// with a signature that changes on every request, like the real feed.
type feedServer struct {
	*httptest.Server
	name    atomic.Value // dated file name served
	body    atomic.Value // []byte
	status  atomic.Int32
	sig     atomic.Int64
	etagged atomic.Bool
}

func newFeedServer(t *testing.T, name string, body []byte) *feedServer {
	t.Helper()
	fs := &feedServer{}
	fs.name.Store(name)
	fs.body.Store(body)
	mux := http.NewServeMux()
	mux.HandleFunc("/permalink", func(w http.ResponseWriter, r *http.Request) {
		if fs.status.Load() != 0 {
			http.Error(w, "down", int(fs.status.Load()))
			return
		}
		http.Redirect(w, r, "/download/"+fs.name.Load().(string), http.StatusFound)
	})
	mux.HandleFunc("/download/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("sig") == "" {
			http.Redirect(w, r, r.URL.Path+"?sig="+string(rune('a'+fs.sig.Add(1)%26)), http.StatusFound)
			return
		}
		if fs.etagged.Load() {
			w.Header().Set("ETag", `"v1"`)
		}
		b := fs.body.Load().([]byte)
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		w.Write(b)
	})
	fs.Server = httptest.NewServer(mux)
	t.Cleanup(fs.Close)
	return fs
}

func withTransport(t *testing.T) *countingTransport {
	t.Helper()
	ct := &countingTransport{}
	old := httpClient
	httpClient = &http.Client{Transport: ct}
	t.Cleanup(func() { httpClient = old })
	return ct
}

func TestDownload_Unchanged(t *testing.T) {
	ct := withTransport(t)
	body := make([]byte, 1<<20)
	srv := newFeedServer(t, "gtfs_20261128.zip", body)
	cfg := FeedConfig{ID: "ch", StaticURL: srv.URL + "/permalink"}
	dir := t.TempDir()

	path, changed, err := Download(context.Background(), cfg, dir)
	if err != nil || !changed || path != filepath.Join(dir, "ch.zip") {
		t.Fatalf("first: %q %v %v", path, changed, err)
	}
	if got := ct.read.Load(); got != int64(len(body)) {
		t.Fatalf("first call read %d bytes, want %d", got, len(body))
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("tmp file left behind: %v", err)
	}
	fi1, _ := os.Stat(path)

	ct.read.Store(0)
	path2, changed, err := Download(context.Background(), cfg, dir) // new signature in the query
	if err != nil || changed || path2 != path {
		t.Fatalf("second: %q %v %v", path2, changed, err)
	}
	if got := ct.read.Load(); got != 0 {
		t.Errorf("unchanged check read %d body bytes", got)
	}
	fi2, _ := os.Stat(path)
	if !fi2.ModTime().Equal(fi1.ModTime()) {
		t.Error("zip was rewritten")
	}

	srv.name.Store("gtfs_20261201.zip") // new dated file name
	if _, changed, err = Download(context.Background(), cfg, dir); err != nil || !changed {
		t.Fatalf("renamed: %v %v", changed, err)
	}
}

func TestDownload_MissingZipRedownloads(t *testing.T) {
	srv := newFeedServer(t, "a.zip", []byte("zipdata"))
	cfg := FeedConfig{ID: "ch", StaticURL: srv.URL + "/permalink"}
	dir := t.TempDir()
	path, _, err := Download(context.Background(), cfg, dir)
	if err != nil {
		t.Fatal(err)
	}
	os.Remove(path)
	if _, changed, err := Download(context.Background(), cfg, dir); err != nil || !changed {
		t.Fatalf("got %v %v", changed, err)
	}
}

func TestDownload_ETag(t *testing.T) {
	srv := newFeedServer(t, "a.zip", []byte("zipdata"))
	srv.etagged.Store(true)
	cfg := FeedConfig{ID: "ch", StaticURL: srv.URL + "/permalink"}
	dir := t.TempDir()
	Download(context.Background(), cfg, dir)
	if _, changed, _ := Download(context.Background(), cfg, dir); changed {
		t.Fatal("same path and etag reported changed")
	}
	m, _ := readMeta(filepath.Join(dir, "ch.meta.json"))
	m.ETag = `"old"`
	writeMeta(filepath.Join(dir, "ch.meta.json"), m)
	if _, changed, _ := Download(context.Background(), cfg, dir); !changed {
		t.Fatal("different etag reported unchanged")
	}
}

func TestDownload_AdoptsHandFetchedZip(t *testing.T) {
	body := []byte("0123456789")
	srv := newFeedServer(t, "a.zip", body)
	cfg := FeedConfig{ID: "ch", StaticURL: srv.URL + "/permalink"}
	dir := t.TempDir()
	zp := filepath.Join(dir, "ch.zip")
	os.WriteFile(zp, body, 0o644)
	if _, changed, err := Download(context.Background(), cfg, dir); err != nil || changed {
		t.Fatalf("same size: changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "ch.meta.json")); err != nil {
		t.Errorf("meta not written: %v", err)
	}

	dir2 := t.TempDir()
	os.WriteFile(filepath.Join(dir2, "ch.zip"), []byte("other size"+"!"), 0o644)
	if _, changed, err := Download(context.Background(), cfg, dir2); err != nil || !changed {
		t.Fatalf("different size: changed=%v err=%v", changed, err)
	}
	if b, _ := os.ReadFile(filepath.Join(dir2, "ch.zip")); string(b) != string(body) {
		t.Errorf("zip not replaced: %q", b)
	}
}

func TestDownload_Errors(t *testing.T) {
	srv := newFeedServer(t, "a.zip", []byte("x"))
	srv.status.Store(500)
	cfg := FeedConfig{ID: "ch", StaticURL: srv.URL + "/permalink"}
	if _, _, err := Download(context.Background(), cfg, t.TempDir()); err == nil {
		t.Error("500: want error")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	srv.status.Store(0)
	if _, _, err := Download(ctx, cfg, t.TempDir()); err == nil {
		t.Error("cancelled: want error")
	}
}

func TestDownload_LocalFile(t *testing.T) {
	src := filepath.Join(t.TempDir(), "feed.zip")
	os.WriteFile(src, []byte("abc"), 0o644)
	dir := t.TempDir()
	for _, u := range []string{src, "file://" + src} {
		cfg := FeedConfig{ID: "ch", StaticURL: u}
		os.Remove(filepath.Join(dir, "ch.meta.json"))
		path, changed, err := Download(context.Background(), cfg, dir)
		if err != nil || !changed || path != src {
			t.Fatalf("%s first: %q %v %v", u, path, changed, err)
		}
		if _, changed, _ = Download(context.Background(), cfg, dir); changed {
			t.Errorf("%s: unchanged file reported changed", u)
		}
	}
	later := time.Now().Add(time.Hour)
	os.Chtimes(src, later, later)
	if _, changed, _ := Download(context.Background(), FeedConfig{ID: "ch", StaticURL: src}, dir); !changed {
		t.Error("new mtime not detected")
	}
	os.WriteFile(src, []byte("abcd"), 0o644)
	os.Chtimes(src, later, later)
	if _, changed, _ := Download(context.Background(), FeedConfig{ID: "ch", StaticURL: src}, dir); !changed {
		t.Error("new size not detected")
	}
	if _, err := os.Stat(filepath.Join(dir, "ch.zip")); err == nil {
		t.Error("local source was copied")
	}
}

func stallServer(t *testing.T, stallHeaders bool) (*httptest.Server, FeedConfig) {
	t.Helper()
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !stallHeaders {
			w.Header().Set("Content-Length", "1000000")
			w.WriteHeader(http.StatusOK)
			w.Write([]byte("partial"))
			w.(http.Flusher).Flush()
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	return srv, FeedConfig{ID: "ch", StaticURL: srv.URL + "/x"}
}

func TestDownload_StalledServerTimesOut(t *testing.T) {
	for _, tc := range []struct {
		name         string
		stallHeaders bool
	}{{"headers", true}, {"body", false}} {
		t.Run(tc.name, func(t *testing.T) {
			_, cfg := stallServer(t, tc.stallHeaders)
			oldC, oldI := httpClient, idleTimeout
			httpClient, idleTimeout = newHTTPClient(100*time.Millisecond), 200*time.Millisecond
			t.Cleanup(func() { httpClient, idleTimeout = oldC, oldI })

			dir := t.TempDir()
			done := make(chan error, 1)
			go func() { _, _, err := Download(context.Background(), cfg, dir); done <- err }()
			select {
			case err := <-done:
				if err == nil {
					t.Fatal("stalled download succeeded")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("stalled download did not time out")
			}
			if _, err := os.Stat(filepath.Join(dir, "ch.zip.tmp")); !os.IsNotExist(err) {
				t.Errorf("tmp left behind: %v", err)
			}
		})
	}
}
