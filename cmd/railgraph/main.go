// Command railgraph extracts a track and bus-road graph from OpenStreetMap files.
//
//	railgraph -o ./cache/graph.bin a.osm.pbf [b.osm.pbf ...]
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"lemanlive/internal/railgraph"
)

func main() {
	out := flag.String("o", "./cache/graph.bin", "output graph file")
	flag.Parse()
	if flag.NArg() == 0 {
		fmt.Fprintln(os.Stderr, "usage: railgraph -o graph.bin <a.osm.pbf> [b.osm.pbf ...]")
		os.Exit(2)
	}
	if err := run(*out, flag.Args()); err != nil {
		slog.Error("railgraph failed", "err", err)
		os.Exit(1)
	}
}

func run(out string, inputs []string) error {
	var srcs []railgraph.Source
	for _, p := range inputs {
		if strings.HasSuffix(p, ".osm") {
			srcs = append(srcs, railgraph.XMLSource(p))
		} else {
			srcs = append(srcs, railgraph.PBFSource(p))
		}
	}
	g, st, err := railgraph.FromOSM(context.Background(), srcs)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return fmt.Errorf("create output dir: %w", err)
	}
	tmp := out + ".tmp"
	if err := writeGraph(g, tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, out); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("rename %s: %w", tmp, err)
	}
	slog.Info("graph written", "out", out, "nodes", st.Nodes, "edges", st.Edges,
		"rail_ways", st.RailWays, "bus_ways", st.BusWays, "missing_nodes", st.MissingNodes)
	return nil
}

func writeGraph(g *railgraph.Graph, path string) error {
	f, err := os.Create(path)
	if err != nil {
		return fmt.Errorf("create %s: %w", path, err)
	}
	if err := g.Write(f); err != nil {
		f.Close()
		os.Remove(path)
		return fmt.Errorf("write %s: %w", path, err)
	}
	if err := f.Close(); err != nil {
		os.Remove(path)
		return fmt.Errorf("close %s: %w", path, err)
	}
	return nil
}
