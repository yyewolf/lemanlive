package railgraph

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// DefaultReleaseBase is where CI publishes a graph per format version, on the
// release graph-v<FormatVersion> (.github/workflows/graph.yml).
const DefaultReleaseBase = "https://github.com/yyewolf/lemanlive/releases/download"

// ReleaseURL is the URL of the published graph this build can read.
func ReleaseURL(base string) string {
	return fmt.Sprintf("%s/graph-v%d/graph.bin", strings.TrimRight(base, "/"), FormatVersion)
}

// Fetch downloads the graph at url to dest, checked against url+".sha256" and
// for this format version, and moves it into place in one rename. It reports
// false, downloading nothing more, when dest already has the published content.
// On any error dest is left as it was.
func Fetch(ctx context.Context, client *http.Client, url, dest string) (updated bool, err error) {
	want, err := fetchSum(ctx, client, url+".sha256")
	if err != nil {
		return false, err
	}
	if have, err := fileSum(dest); err == nil && have == want {
		return false, nil
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return false, err
	}

	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return false, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".graph-*.tmp")
	if err != nil {
		return false, err
	}
	defer func() {
		if err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()

	body, err := get(ctx, client, url)
	if err != nil {
		return false, err
	}
	defer func() { _ = body.Close() }()
	h := sha256.New()
	if _, err = io.Copy(io.MultiWriter(tmp, h), body); err != nil {
		return false, fmt.Errorf("download %s: %w", url, err)
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != want {
		return false, fmt.Errorf("download %s: checksum %s, published %s", url, got, want)
	}
	if err = checkHeader(tmp); err != nil {
		return false, err
	}
	if err = tmp.Sync(); err != nil {
		return false, err
	}
	if err = tmp.Close(); err != nil {
		return false, err
	}
	if err = os.Chmod(tmp.Name(), 0o644); err != nil {
		return false, err
	}
	if err = os.Rename(tmp.Name(), dest); err != nil {
		return false, err
	}
	return true, nil
}

func get(ctx context.Context, client *http.Client, url string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("download %s: %s", url, resp.Status)
	}
	return resp.Body, nil
}

// fetchSum reads a sha256sum line ("<hex>  graph.bin").
func fetchSum(ctx context.Context, client *http.Client, url string) (string, error) {
	body, err := get(ctx, client, url)
	if err != nil {
		return "", err
	}
	defer func() { _ = body.Close() }()
	b, err := io.ReadAll(io.LimitReader(body, 1024))
	if err != nil {
		return "", fmt.Errorf("download %s: %w", url, err)
	}
	fields := strings.Fields(string(b))
	if len(fields) == 0 || len(fields[0]) != sha256.Size*2 {
		return "", fmt.Errorf("download %s: not a sha256 line", url)
	}
	if _, err := hex.DecodeString(fields[0]); err != nil {
		return "", fmt.Errorf("download %s: not a sha256 line", url)
	}
	return strings.ToLower(fields[0]), nil
}

func fileSum(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// checkHeader reads the magic and version at the start of f, as Load does,
// without loading the graph.
func checkHeader(f *os.File) error {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	zr, err := gzip.NewReader(bufio.NewReader(f))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrFormat, err)
	}
	head := make([]byte, len(magic))
	var version uint32
	if _, err := io.ReadFull(zr, head); err != nil || string(head) != magic {
		return fmt.Errorf("%w: bad magic", ErrFormat)
	}
	if err := binary.Read(zr, binary.LittleEndian, &version); err != nil || version != FormatVersion {
		return fmt.Errorf("%w: version %d", ErrFormat, version)
	}
	return nil
}
