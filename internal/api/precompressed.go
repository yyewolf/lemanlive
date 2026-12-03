package api

import (
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
)

// compressible is the kinds of frontend file the web build leaves a brotli
// (.br) and a gzip (.gz) copy of, beside the file, when that is smaller: see
// web/scripts/compress.mjs. Other kinds (fonts, images) are compressed already
// and are never looked up.
var compressible = map[string]bool{
	".js": true, ".mjs": true, ".css": true, ".html": true, ".svg": true, ".json": true, ".webmanifest": true,
}

// servePrecompressed answers with the built .br or .gz copy of a frontend
// file when the request accepts one, and reports whether it did. A request
// for a byte range is left to the plain file: a range counts bytes of the
// representation, and the plain one is what every client can ask ranges of.
// Cache-Control is the caller's.
func (a *API) servePrecompressed(w http.ResponseWriter, r *http.Request, name string) bool {
	if !compressible[path.Ext(name)] {
		return false
	}
	// also on the plain answer: a shared cache must not hand one client the copy made for another
	w.Header().Add("Vary", "Accept-Encoding")
	if r.Header.Get("Range") != "" {
		return false
	}
	accept := r.Header.Get("Accept-Encoding")
	for _, v := range [...]struct{ enc, ext string }{{"br", ".br"}, {"gzip", ".gz"}} {
		if !acceptsEncoding(accept, v.enc) {
			continue
		}
		b, err := fs.ReadFile(a.front, name+v.ext)
		if err != nil {
			continue
		}
		h := w.Header()
		if h.Get("Content-Type") == "" {
			h.Set("Content-Type", mime.TypeByExtension(path.Ext(name)))
		}
		h.Set("Content-Encoding", v.enc)
		h.Set("Content-Length", strconv.Itoa(len(b)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			w.Write(b)
		}
		return true
	}
	return false
}

// acceptsEncoding reports whether an Accept-Encoding header names enc with a
// quality above zero. A wildcard does not count.
func acceptsEncoding(header, enc string) bool {
	for _, part := range strings.Split(header, ",") {
		token, params, _ := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(token), enc) {
			continue
		}
		if k, v, ok := strings.Cut(strings.TrimSpace(params), "="); ok && strings.EqualFold(strings.TrimSpace(k), "q") {
			if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
				return false
			}
		}
		return true
	}
	return false
}
