package railgraph

import (
	"bufio"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
)

// FormatVersion is the version of the file layout written by Write. Version 2
// adds Struct; Load still reads version 1, whose edges then have none.
const FormatVersion uint32 = 2

// ErrFormat is returned by Load for a file that is not a graph of this version.
var ErrFormat = errors.New("railgraph: unknown file format or version")

const magic = "LLRG"

// maxCount bounds the node and edge counts read from a file header.
const maxCount = 1 << 30

// readChunk is how many array elements Load reads and allocates at a time, so
// a header claiming huge counts over a short file fails after a small
// allocation instead of reserving the claimed size up front.
const readChunk = 1 << 20

// Write writes gzip( "LLRG" | FormatVersion | nodes | edges | Lat | Lon | Off | To | Kind | Struct ),
// little-endian. Len, Comp and the grid are not stored.
func (g *Graph) Write(w io.Writer) error {
	zw := gzip.NewWriter(w)
	bw := bufio.NewWriter(zw)
	bw.WriteString(magic)
	st := g.Struct
	if len(st) != len(g.To) {
		st = make([]Structure, len(g.To))
		copy(st, g.Struct)
	}
	for _, v := range []any{FormatVersion, uint32(len(g.Lat)), uint32(len(g.To)), g.Lat, g.Lon, g.Off, g.To, g.Kind, st} {
		if err := binary.Write(bw, binary.LittleEndian, v); err != nil {
			return fmt.Errorf("railgraph: write: %w", err)
		}
	}
	if err := bw.Flush(); err != nil {
		return fmt.Errorf("railgraph: write: %w", err)
	}
	if err := zw.Close(); err != nil {
		return fmt.Errorf("railgraph: write: %w", err)
	}
	return nil
}

// Load reads a graph file. A missing file returns an error matching
// fs.ErrNotExist; a bad magic, version or truncated file wraps ErrFormat.
func Load(path string) (*Graph, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := gzip.NewReader(bufio.NewReader(f))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormat, err)
	}
	r := bufio.NewReader(zr)
	head := make([]byte, len(magic))
	var version, nodes, edges uint32
	if _, err := io.ReadFull(r, head); err != nil || string(head) != magic {
		return nil, fmt.Errorf("%w: bad magic", ErrFormat)
	}
	if err := binary.Read(r, binary.LittleEndian, &version); err != nil || version < 1 || version > FormatVersion {
		return nil, fmt.Errorf("%w: version %d", ErrFormat, version)
	}
	if err := binary.Read(r, binary.LittleEndian, &nodes); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormat, err)
	}
	if err := binary.Read(r, binary.LittleEndian, &edges); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormat, err)
	}
	if nodes > maxCount || edges > maxCount {
		return nil, fmt.Errorf("%w: implausible size", ErrFormat)
	}
	g := &Graph{}
	g.Lat, err = readArray[int32](r, int(nodes), err)
	g.Lon, err = readArray[int32](r, int(nodes), err)
	g.Off, err = readArray[uint32](r, int(nodes)+1, err)
	g.To, err = readArray[uint32](r, int(edges), err)
	g.Kind, err = readArray[Kinds](r, int(edges), err)
	if version >= 2 {
		g.Struct, err = readArray[Structure](r, int(edges), err)
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrFormat, err)
	}
	if g.Off[0] != 0 || g.Off[nodes] != edges {
		return nil, fmt.Errorf("%w: inconsistent offsets", ErrFormat)
	}
	for n := uint32(0); n < nodes; n++ {
		if g.Off[n] > g.Off[n+1] {
			return nil, fmt.Errorf("%w: inconsistent offsets", ErrFormat)
		}
	}
	for _, t := range g.To {
		if t >= nodes {
			return nil, fmt.Errorf("%w: edge target out of range", ErrFormat)
		}
	}
	g.Finish()
	return g, nil
}

// readArray reads n little-endian elements in chunks of readChunk, growing the
// result only as data arrives. The result has exactly n elements. It does
// nothing and returns prev when prev is an earlier read's error.
func readArray[T int32 | uint32 | Kinds | Structure](r io.Reader, n int, prev error) ([]T, error) {
	if prev != nil {
		return nil, prev
	}
	buf := make([]T, min(n, readChunk))
	out := make([]T, 0, min(n, readChunk))
	for len(out) < n {
		k := min(n-len(out), readChunk)
		if err := binary.Read(r, binary.LittleEndian, buf[:k]); err != nil {
			return nil, err
		}
		out = append(out, buf[:k]...)
	}
	if cap(out) > n {
		out = append([]T(nil), out...)
	}
	return out, nil
}
