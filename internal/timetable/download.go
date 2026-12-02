package timetable

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// A stalled server must not block the store loop. Headers must arrive within
// headerTimeout, and the transfer is cancelled after idleTimeout without a
// byte, so a slow but moving 278 MB download is never cut off.
const (
	headerTimeout = time.Minute
	dialTimeout   = 30 * time.Second
)

var (
	httpClient  = newHTTPClient(headerTimeout)
	idleTimeout = 2 * time.Minute
)

func newHTTPClient(header time.Duration) *http.Client {
	return &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		TLSHandshakeTimeout:   dialTimeout,
		ResponseHeaderTimeout: header,
	}}
}

// idleBody cancels the request when no read completes within the idle limit.
type idleBody struct {
	io.ReadCloser
	timer *time.Timer
	idle  time.Duration
}

func (b *idleBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	b.timer.Reset(b.idle)
	return n, err
}

// dlMeta is stored in dir/<id>.meta.json next to the zip.
type dlMeta struct {
	URLPath string `json:"url_path,omitempty"` // final response path, query stripped
	ETag    string `json:"etag,omitempty"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"mod_time,omitempty"` // local sources only, unix nanoseconds
}

// Download fetches cfg.StaticURL into dir/<id>.zip unless the remote file is
// unchanged: same final redirected URL path (which carries the dated file
// name, the query is a rotating signature) and same ETag when both sides have
// one. A file:// URL or plain path is used in place and compared by
// modification time and size. It returns the zip path and whether it changed.
func Download(ctx context.Context, cfg FeedConfig, dir string) (path string, changed bool, err error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
	}
	metaPath := filepath.Join(dir, cfg.ID+".meta.json")
	old, hasMeta := readMeta(metaPath)

	if local, ok := localPath(cfg.StaticURL); ok {
		fi, err := os.Stat(local)
		if err != nil {
			return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
		}
		m := dlMeta{Size: fi.Size(), ModTime: fi.ModTime().UnixNano()}
		if hasMeta && old == m {
			return local, false, nil
		}
		return local, true, writeMeta(metaPath, m)
	}

	zipPath := filepath.Join(dir, cfg.ID+".zip")
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	watchdog := time.AfterFunc(idleTimeout, cancel)
	defer watchdog.Stop()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, cfg.StaticURL, nil)
	if err != nil {
		return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
	}
	defer resp.Body.Close() // unchanged: closed unread
	resp.Body = &idleBody{resp.Body, watchdog, idleTimeout}
	if resp.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("download %s: unexpected status %s", cfg.ID, resp.Status)
	}
	m := dlMeta{URLPath: resp.Request.URL.Path, ETag: resp.Header.Get("ETag"), Size: resp.ContentLength}

	if fi, err := os.Stat(zipPath); err == nil {
		switch {
		case hasMeta:
			if old.URLPath == m.URLPath && (old.ETag == "" || m.ETag == "" || old.ETag == m.ETag) {
				return zipPath, false, nil
			}
		case m.Size > 0 && m.Size == fi.Size(): // a zip put there by hand
			m.Size = fi.Size()
			return zipPath, false, writeMeta(metaPath, m)
		}
	}

	tmp := zipPath + ".tmp"
	n, err := copyToFile(tmp, resp.Body)
	if err == nil && resp.ContentLength >= 0 && n != resp.ContentLength {
		err = io.ErrUnexpectedEOF
	}
	if err != nil {
		os.Remove(tmp)
		return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
	}
	if err := os.Rename(tmp, zipPath); err != nil {
		os.Remove(tmp)
		return "", false, fmt.Errorf("download %s: %w", cfg.ID, err)
	}
	m.Size = n
	return zipPath, true, writeMeta(metaPath, m)
}

// localPath reports whether raw names a local file (file:// URL or plain path).
func localPath(raw string) (string, bool) {
	if strings.HasPrefix(raw, "http://") || strings.HasPrefix(raw, "https://") {
		return "", false
	}
	if u, err := url.Parse(raw); err == nil && u.Scheme == "file" {
		return u.Path, true
	}
	return raw, true
}

func copyToFile(path string, r io.Reader) (int64, error) {
	f, err := os.Create(path)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(f, r)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return n, err
}

func readMeta(path string) (dlMeta, bool) {
	var m dlMeta
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &m) != nil {
		return dlMeta{}, false
	}
	return m, true
}

func writeMeta(path string, m dlMeta) error {
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return errors.Join(err, os.Remove(tmp))
	}
	return nil
}
