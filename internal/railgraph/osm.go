package railgraph

import (
	"context"
	"fmt"
	"io"
	"math"
	"os"
	"runtime"
	"sort"
	"strings"

	"github.com/paulmach/osm"
	"github.com/paulmach/osm/osmpbf"
	"github.com/paulmach/osm/osmxml"
)

// Source opens a fresh scanner over one extract; FromOSM calls it once per pass.
type Source func(ctx context.Context) (osm.Scanner, io.Closer, error)

// PBFSource reads an .osm.pbf extract.
func PBFSource(path string) Source {
	return func(ctx context.Context) (osm.Scanner, io.Closer, error) {
		f, err := os.Open(path)
		if err != nil {
			return nil, nil, err
		}
		return osmpbf.New(ctx, f, runtime.GOMAXPROCS(0)), f, nil
	}
}

// XMLSource reads an .osm XML extract.
func XMLSource(path string) Source {
	return func(ctx context.Context) (osm.Scanner, io.Closer, error) {
		f, err := os.Open(path)
		if err != nil {
			return nil, nil, err
		}
		return osmxml.New(ctx, f), f, nil
	}
}

// Stats counts what FromOSM kept.
type Stats struct{ Nodes, Edges, RailWays, BusWays, RoadWays, MissingNodes int }

var railKinds = map[string]Kinds{
	"rail":         KindRail,
	"narrow_gauge": KindNarrowGauge,
	"light_rail":   KindLightRail,
	"tram":         KindTram,
	"subway":       KindSubway,
	"funicular":    KindFunicular,
}

// notRoad lists highway values that buses cannot use.
var notRoad = map[string]bool{
	"platform": true, "footway": true, "pedestrian": true, "steps": true,
	"path": true, "cycleway": true, "corridor": true, "elevator": true,
}

// roads lists the highway values kept as KindRoad when no bus relation runs
// on the way. Service roads, tracks and the like are left out: they are more
// than a third of all road segments and a bus is rarely on one; a service
// road is kept when it is tagged for buses (see busTagged).
var roads = map[string]bool{
	"motorway": true, "motorway_link": true, "trunk": true, "trunk_link": true,
	"primary": true, "primary_link": true, "secondary": true, "secondary_link": true,
	"tertiary": true, "tertiary_link": true, "unclassified": true, "residential": true,
	"living_street": true, "busway": true, "bus_guideway": true,
}

// busTagged says whether a way is tagged as open to buses.
func busTagged(tags osm.Tags) bool {
	for _, k := range []string{"bus", "psv"} {
		if v := tags.Find(k); v == "yes" || v == "designated" {
			return true
		}
	}
	return false
}

// busDirection is 1 for forward only, -1 for reverse only, 0 for two-way.
// oneway:bus=no and oneway:psv=no make the way two-way for buses.
func busDirection(tags osm.Tags) int8 {
	if tags.Find("oneway:bus") == "no" || tags.Find("oneway:psv") == "no" {
		return 0
	}
	switch tags.Find("oneway") {
	case "yes", "true", "1":
		return 1
	case "-1", "reverse":
		return -1
	case "":
		if tags.Find("junction") == "roundabout" {
			return 1
		}
	}
	return 0
}

// keptWay is a way worth routing over. Its node refs live in FromOSM's
// shared refs slice at [start, end).
type keptWay struct {
	start, end int
	rail       Kinds // rail-family kind, 0 if none
	bus        bool  // in a bus route relation
	road       bool  // another road a bus can use
	dir        int8  // bus and road direction: 1 forward only, -1 reverse only, 0 both
	st         Structure
}

// structureOf reads a way's tunnel or bridge tags. An avalanche gallery is open
// on its valley side (the train is seen through it) and a culvert carries water:
// neither is a tunnel for drawing.
func structureOf(tags osm.Tags) Structure {
	switch t := tags.Find("tunnel"); t {
	case "", "no", "avalanche_protector", "culvert":
	default:
		return StructTunnel
	}
	if b := tags.Find("bridge"); b != "" && b != "no" {
		return StructBridge
	}
	return StructNone
}

// scan runs fn over every object of every source, one source at a time.
func scan(ctx context.Context, srcs []Source, fn func(osm.Object)) error {
	for i, open := range srcs {
		s, c, err := open(ctx)
		if err != nil {
			return fmt.Errorf("open source %d: %w", i, err)
		}
		for s.Scan() {
			fn(s.Object())
		}
		err = s.Err()
		s.Close()
		c.Close()
		if err != nil {
			return fmt.Errorf("scan source %d: %w", i, err)
		}
	}
	return nil
}

// FromOSM runs three streaming passes over all sources: relations (bus way ids),
// ways (kept ways, their node refs, kinds, oneway), nodes (coordinates of
// referenced node ids only). Node ids are deduplicated across sources, so
// overlapping extracts merge. Ways with a missing node are split at the gap.
func FromOSM(ctx context.Context, srcs []Source) (*Graph, Stats, error) {
	var st Stats

	// Pass 1: ways that belong to a bus route relation.
	busWays := map[int64]struct{}{}
	err := scan(ctx, srcs, func(o osm.Object) {
		r, ok := o.(*osm.Relation)
		if !ok || r.Tags.Find("type") != "route" || (r.Tags.Find("route") != "bus" && r.Tags.Find("route") != "trolleybus") {
			return
		}
		for _, m := range r.Members {
			if m.Type == osm.TypeWay && !strings.HasPrefix(m.Role, "platform") && !strings.HasPrefix(m.Role, "stop") {
				busWays[m.Ref] = struct{}{}
			}
		}
	})
	if err != nil {
		return nil, st, fmt.Errorf("relations pass: %w", err)
	}

	// Pass 2: keep rail ways, bus-relation road ways and the other roads a bus can use.
	var (
		ways []keptWay
		refs []int64
		seen = map[int64]struct{}{}
	)
	err = scan(ctx, srcs, func(o osm.Object) {
		w, ok := o.(*osm.Way)
		if !ok {
			return
		}
		rail := railKinds[w.Tags.Find("railway")]
		_, inRel := busWays[int64(w.ID)]
		hw := w.Tags.Find("highway")
		bus := inRel && hw != "" && !notRoad[hw]
		road := !bus && (roads[hw] || hw == "service" && busTagged(w.Tags))
		if rail == 0 && !bus && !road {
			return
		}
		if _, dup := seen[int64(w.ID)]; dup {
			return
		}
		seen[int64(w.ID)] = struct{}{}
		kw := keptWay{start: len(refs), rail: rail, bus: bus, road: road, st: structureOf(w.Tags)}
		for _, n := range w.Nodes {
			refs = append(refs, int64(n.ID))
		}
		kw.end = len(refs)
		if bus || road {
			kw.dir = busDirection(w.Tags)
		}
		if bus {
			st.BusWays++
		}
		if road {
			st.RoadWays++
		}
		if rail != 0 {
			st.RailWays++
		}
		ways = append(ways, kw)
	})
	if err != nil {
		return nil, st, fmt.Errorf("ways pass: %w", err)
	}

	// Sorted unique node ids, searched by binary search.
	ids := append([]int64(nil), refs...)
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	ids = dedupe(ids)
	lat := make([]int32, len(ids))
	lon := make([]int32, len(ids))
	found := make([]bool, len(ids))

	// Pass 3: coordinates of referenced nodes only.
	err = scan(ctx, srcs, func(o osm.Object) {
		n, ok := o.(*osm.Node)
		if !ok {
			return
		}
		i := sort.Search(len(ids), func(i int) bool { return ids[i] >= int64(n.ID) })
		if i < len(ids) && ids[i] == int64(n.ID) {
			lat[i] = int32(math.Round(n.Lat * 1e7))
			lon[i] = int32(math.Round(n.Lon * 1e7))
			found[i] = true
		}
	})
	if err != nil {
		return nil, st, fmt.Errorf("nodes pass: %w", err)
	}

	// Compact to the nodes that exist, those of rail and bus-route ways first:
	// their edges then come first too, and only a search over the other roads
	// reaches past them (see Graph.core).
	core := make([]bool, len(ids))
	for _, w := range ways {
		if w.rail == 0 && !w.bus {
			continue
		}
		for _, id := range refs[w.start:w.end] {
			core[sort.Search(len(ids), func(i int) bool { return ids[i] >= id })] = true
		}
	}
	idx := make([]uint32, len(ids))
	var cl, co []int32
	for _, first := range []bool{true, false} {
		for i := range ids {
			if core[i] != first {
				continue
			}
			if !found[i] {
				st.MissingNodes++
				continue
			}
			idx[i] = uint32(len(cl))
			cl = append(cl, lat[i])
			co = append(co, lon[i])
		}
	}

	var edges []EdgeIn
	lookup := func(id int64) (uint32, bool) {
		i := sort.Search(len(ids), func(i int) bool { return ids[i] >= id })
		return idx[i], found[i]
	}
	for _, w := range ways {
		for k := w.start; k+1 < w.end; k++ {
			a, okA := lookup(refs[k])
			b, okB := lookup(refs[k+1])
			if !okA || !okB { // split at the gap
				continue
			}
			if w.rail != 0 {
				edges = append(edges, EdgeIn{From: a, To: b, Kind: w.rail, Struct: w.st})
			}
			if w.bus || w.road {
				from, to := a, b
				if w.dir < 0 {
					from, to = b, a
				}
				kind := KindBus
				if w.road {
					kind = KindRoad
				}
				edges = append(edges, EdgeIn{From: from, To: to, Kind: kind, OneWay: w.dir != 0, Struct: w.st})
			}
		}
	}
	g := NewGraph(cl, co, edges)
	st.Nodes, st.Edges = len(g.Lat), len(g.To)
	return g, st, nil
}

func dedupe(s []int64) []int64 {
	out := s[:0]
	for i, v := range s {
		if i == 0 || v != s[i-1] {
			out = append(out, v)
		}
	}
	return out
}
