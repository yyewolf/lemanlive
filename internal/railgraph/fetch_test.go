package railgraph

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// fetchServer serves body at /graph-v1/graph.bin and sum at its .sha256; it counts
// the requests for graph.bin.
func fetchServer(t *testing.T, body []byte, sum string) (url string, gets *atomic.Int32) {
	t.Helper()
	gets = new(atomic.Int32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/graph-v1/graph.bin":
			gets.Add(1)
			_, _ = w.Write(body)
		case "/graph-v1/graph.bin.sha256":
			_, _ = w.Write([]byte(sum + "  graph.bin\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv.URL + "/graph-v1/graph.bin", gets
}

func smallGraphBytes(t *testing.T) []byte {
	t.Helper()
	g := &Graph{Lat: []int32{462000000, 462100000}, Lon: []int32{61400000, 61500000}, Off: []uint32{0, 1, 2}, To: []uint32{1, 0}, Kind: []Kinds{1, 1}}
	var buf bytes.Buffer
	if err := g.Write(&buf); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sumOf(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestFetchWritesThenSkipsWhenUpToDate(t *testing.T) {
	body := smallGraphBytes(t)
	url, gets := fetchServer(t, body, sumOf(body))
	dest := filepath.Join(t.TempDir(), "sub", "graph.bin")

	updated, err := Fetch(context.Background(), http.DefaultClient, url, dest)
	if err != nil || !updated {
		t.Fatalf("first fetch: updated=%v err=%v", updated, err)
	}
	if _, err := Load(dest); err != nil {
		t.Fatalf("fetched graph does not load: %v", err)
	}

	updated, err = Fetch(context.Background(), http.DefaultClient, url, dest)
	if err != nil || updated {
		t.Fatalf("second fetch: updated=%v err=%v, want up to date", updated, err)
	}
	if n := gets.Load(); n != 1 {
		t.Fatalf("graph.bin downloaded %d times, want 1", n)
	}
	assertNoTemp(t, filepath.Dir(dest))
}

func TestFetchRejectsChecksumMismatch(t *testing.T) {
	body := smallGraphBytes(t)
	url, _ := fetchServer(t, body, strings.Repeat("0", 64))
	dest := filepath.Join(t.TempDir(), "graph.bin")
	if err := os.WriteFile(dest, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := Fetch(context.Background(), http.DefaultClient, url, dest); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("err = %v, want a checksum error", err)
	}
	if b, _ := os.ReadFile(dest); string(b) != "old" {
		t.Fatalf("dest changed to %q", b)
	}
	assertNoTemp(t, filepath.Dir(dest))
}

func TestFetchRejectsOtherFormat(t *testing.T) {
	body := []byte("not a graph at all")
	url, _ := fetchServer(t, body, sumOf(body))
	dest := filepath.Join(t.TempDir(), "graph.bin")

	if _, err := Fetch(context.Background(), http.DefaultClient, url, dest); !errors.Is(err, ErrFormat) {
		t.Fatalf("err = %v, want ErrFormat", err)
	}
	if _, err := os.Stat(dest); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dest written despite bad format: %v", err)
	}
	assertNoTemp(t, filepath.Dir(dest))
}

func TestFetchReportsHTTPError(t *testing.T) {
	url, _ := fetchServer(t, nil, "")
	if _, err := Fetch(context.Background(), http.DefaultClient, url+"-missing", filepath.Join(t.TempDir(), "graph.bin")); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("err = %v, want a 404", err)
	}
}

func TestReleaseURL(t *testing.T) {
	if got, want := ReleaseURL("https://example.test/dl/"), "https://example.test/dl/graph-v2/graph.bin"; got != want {
		t.Fatalf("ReleaseURL = %q, want %q", got, want)
	}
}

func assertNoTemp(t *testing.T, dir string) {
	t.Helper()
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file left behind: %s", e.Name())
		}
	}
}
