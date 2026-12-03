package api

import (
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestAcceptsEncoding(t *testing.T) {
	for _, c := range []struct {
		header, enc string
		want        bool
	}{
		{"gzip, deflate, br, zstd", "br", true},
		{"gzip, deflate, br, zstd", "gzip", true},
		{"gzip", "br", false},
		{"", "gzip", false},
		{"BR", "br", true},
		{"br;q=0, gzip", "br", false},
		{"br;q=0, gzip", "gzip", true},
		{"gzip ; q=0.5", "gzip", true},
		{"gzip;q=0.0", "gzip", false},
		{"x-gzip, brotli", "gzip", false},
		{"x-gzip, brotli", "br", false},
		{"*", "br", false}, // a wildcard is not taken as a wish for brotli
		{"identity", "gzip", false},
	} {
		if got := acceptsEncoding(c.header, c.enc); got != c.want {
			t.Errorf("acceptsEncoding(%q, %q) = %v, want %v", c.header, c.enc, got, c.want)
		}
	}
}

// The build writes app.js.br and app.js.gz beside app.js (web/scripts/compress.mjs); the handler serves the
// one the browser accepts.
func TestFrontendPrecompressed(t *testing.T) {
	a := New(loadedStore(t), NoDelays{}, func() time.Time { return at(8, 10) })
	a.SetFrontend(fstest.MapFS{
		"index.html":               {Data: []byte("<html>app</html>")},
		"assets/app-abc.js":        {Data: []byte("identity js")},
		"assets/app-abc.js.br":     {Data: []byte("BR")},
		"assets/app-abc.js.gz":     {Data: []byte("GZIP")},
		"assets/worker-abc.mjs":    {Data: []byte("identity mjs")},
		"assets/worker-abc.mjs.br": {Data: []byte("BRMJS")},
		"assets/style-abc.css":     {Data: []byte("identity css")},
		"assets/style-abc.css.gz":  {Data: []byte("GZCSS")},
		"assets/font-abc.woff2":    {Data: []byte("font")},
		"assets/font-abc.woff2.br": {Data: []byte("never served")},
		"manifest.webmanifest":     {Data: []byte("{}")},
		"manifest.webmanifest.br":  {Data: []byte("BRM")},
		"sw.js":                    {Data: []byte("sw")},
		"sw.js.gz":                 {Data: []byte("GZSW")},
	})
	srv := a.Handler()
	const immutable = "public, max-age=31536000, immutable"
	for _, c := range []struct {
		name, method, path, accept, rng string
		code                            int
		body, enc, ctype, cache, length string
		vary                            bool
	}{
		{name: "brotli preferred", path: "/assets/app-abc.js", accept: "gzip, deflate, br, zstd", code: 200, body: "BR", enc: "br", ctype: "text/javascript", cache: immutable, length: "2", vary: true},
		{name: "gzip when no brotli", path: "/assets/app-abc.js", accept: "gzip, deflate", code: 200, body: "GZIP", enc: "gzip", ctype: "text/javascript", cache: immutable, length: "4", vary: true},
		{name: "brotli refused with q=0", path: "/assets/app-abc.js", accept: "br;q=0, gzip", code: 200, body: "GZIP", enc: "gzip", ctype: "text/javascript", cache: immutable, length: "4", vary: true},
		{name: "no Accept-Encoding", path: "/assets/app-abc.js", code: 200, body: "identity js", ctype: "text/javascript", cache: immutable, length: "11", vary: true},
		{name: "range gets the plain file", path: "/assets/app-abc.js", accept: "gzip, br", rng: "bytes=0-7", code: 206, body: "identity", ctype: "text/javascript", cache: immutable, length: "8", vary: true},
		{name: "mjs keeps its script type", path: "/assets/worker-abc.mjs", accept: "br", code: 200, body: "BRMJS", enc: "br", ctype: "text/javascript", cache: immutable, length: "5", vary: true},
		{name: "only gzip built", path: "/assets/style-abc.css", accept: "gzip, br", code: 200, body: "GZCSS", enc: "gzip", ctype: "text/css", cache: immutable, length: "5", vary: true},
		{name: "only gzip built, brotli asked", path: "/assets/style-abc.css", accept: "br", code: 200, body: "identity css", ctype: "text/css", cache: immutable, length: "12", vary: true},
		{name: "a font is never looked up", path: "/assets/font-abc.woff2", accept: "gzip, br", code: 200, body: "font", cache: immutable, length: "4"},
		{name: "manifest keeps its type", path: "/manifest.webmanifest", accept: "br", code: 200, body: "BRM", enc: "br", ctype: "application/manifest+json", cache: "no-cache", length: "3", vary: true},
		{name: "worker", path: "/sw.js", accept: "gzip", code: 200, body: "GZSW", enc: "gzip", ctype: "text/javascript", cache: "no-cache", length: "4", vary: true},
		{name: "shell without variants", path: "/", accept: "gzip, br", code: 200, body: "<html>app</html>", ctype: "text/html", cache: "no-cache", length: "16", vary: true},
		{name: "route falls back to the shell", path: "/some/route", accept: "gzip, br", code: 200, body: "<html>app</html>", ctype: "text/html", cache: "no-cache", length: "16", vary: true},
		{name: "HEAD", method: "HEAD", path: "/assets/app-abc.js", accept: "br", code: 200, body: "", enc: "br", ctype: "text/javascript", cache: immutable, length: "2", vary: true},
		{name: "a variant asked for by name is not a page", path: "/assets/gone-abc.js.br", accept: "br", code: 404},
	} {
		method := c.method
		if method == "" {
			method = "GET"
		}
		req := httptest.NewRequest(method, c.path, nil)
		if c.accept != "" {
			req.Header.Set("Accept-Encoding", c.accept)
		}
		if c.rng != "" {
			req.Header.Set("Range", c.rng)
		}
		rr := httptest.NewRecorder()
		srv.ServeHTTP(rr, req)
		h := rr.Header()
		if rr.Code != c.code {
			t.Errorf("%s: code %d, want %d", c.name, rr.Code, c.code)
			continue
		}
		if c.code == 404 {
			continue
		}
		if rr.Body.String() != c.body {
			t.Errorf("%s: body %q, want %q", c.name, rr.Body, c.body)
		}
		if got := h.Get("Content-Encoding"); got != c.enc {
			t.Errorf("%s: Content-Encoding %q, want %q", c.name, got, c.enc)
		}
		if c.ctype != "" && !strings.HasPrefix(h.Get("Content-Type"), c.ctype) {
			t.Errorf("%s: Content-Type %q, want %q", c.name, h.Get("Content-Type"), c.ctype)
		}
		if got := h.Get("Cache-Control"); got != c.cache {
			t.Errorf("%s: Cache-Control %q, want %q", c.name, got, c.cache)
		}
		if got := h.Get("Content-Length"); got != c.length {
			t.Errorf("%s: Content-Length %q, want %q", c.name, got, c.length)
		}
		if got := strings.Contains(strings.Join(h.Values("Vary"), ","), "Accept-Encoding"); got != c.vary {
			t.Errorf("%s: Vary %q, want Accept-Encoding: %v", c.name, h.Values("Vary"), c.vary)
		}
		if c.enc != "" && h.Get("Accept-Ranges") != "" {
			t.Errorf("%s: a compressed answer offers ranges: %q", c.name, h.Get("Accept-Ranges"))
		}
	}
}
