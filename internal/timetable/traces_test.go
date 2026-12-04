package timetable

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lemanlive/internal/geo"
	"lemanlive/internal/gtfs"
	"lemanlive/internal/railgraph"
)

const tracesJSON = `{"type":"FeatureCollection","features":[
 {"type":"Feature","properties":{"LIGNE":"02","DIRECTION":"x"},"geometry":{"type":"LineString","coordinates":[[6.1,46.2],[6.11,46.2]]}},
 {"type":"Feature","properties":{"LIGNE":"2","DIRECTION":"y"},"geometry":{"type":"MultiLineString","coordinates":[[[6.11,46.2],[6.12,46.2]],[[6.13,46.2],[6.12,46.2,400]]]}},
 {"type":"Feature","properties":{"LIGNE":" e "},"geometry":{"type":"LineString","coordinates":[[6.2,46.3],[6.21,46.3]]}},
 {"type":"Feature","properties":{"LIGNE":12},"geometry":{"type":"LineString","coordinates":[[6.3,46.3],[6.31,46.3]]}},
 {"type":"Feature","properties":{"OTHER":"7"},"geometry":{"type":"LineString","coordinates":[[6.2,46.3],[6.21,46.3]]}},
 {"type":"Feature","properties":{"LIGNE":"9"},"geometry":{"type":"Point","coordinates":[6.2,46.3]}},
 {"type":"Feature","properties":{"LIGNE":"8"},"geometry":{"type":"LineString","coordinates":[[6.2,46.3]]}},
 {"type":"Feature","properties":{"LIGNE":"3"},"geometry":null}
]}`

func TestParseTraces(t *testing.T) {
	got, err := ParseTraces(strings.NewReader(tracesJSON), "TPG", "LIGNE")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("got %d traces: %+v", len(got), got)
	}
	// in order of first appearance; "02" and "2" are one line, its pieces kept apart
	if got[0].Operator != "TPG" || got[0].Line != "2" || len(got[0].Lines) != 3 {
		t.Errorf("line 2: %+v", got[0])
	}
	if want := []geo.Point{{6.13, 46.2}, {6.12, 46.2}}; len(got[0].Lines[2]) != 2 || got[0].Lines[2][0] != want[0] || got[0].Lines[2][1] != want[1] {
		t.Errorf("third piece: %v", got[0].Lines[2])
	}
	if got[1].Line != "E" || got[2].Line != "12" {
		t.Errorf("lines: %q %q", got[1].Line, got[2].Line)
	}
	if _, err := ParseTraces(strings.NewReader(`{"error":{"code":400}}`), "TPG", "LIGNE"); err == nil {
		t.Error("no features: want an error")
	}
	if _, err := ParseTraces(strings.NewReader(`[`), "TPG", "LIGNE"); err == nil {
		t.Error("bad JSON: want an error")
	}
}

func TestLineKey(t *testing.T) {
	for in, want := range map[string]string{"02": "2", " e ": "E", "0": "0", "000": "0", "G+": "G+", "10": "10", "": ""} {
		if got := lineKey(in); got != want {
			t.Errorf("lineKey(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestLoadTraces(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src.geojson")
	if err := os.WriteFile(src, []byte(tracesJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := FeedConfig{ID: "ch", Traces: []TraceConfig{
		{URL: src, Operator: "TPG", LineProperty: "LIGNE", Attribution: "Line traces: SITG"},
		{URL: filepath.Join(dir, "missing.geojson"), Operator: "X", LineProperty: "L", Attribution: "never shown"},
	}}
	traces, credits := LoadTraces(context.Background(), cfg, dir, time.Now())
	if len(traces) != 3 || len(credits) != 1 || credits[0] != "Line traces: SITG" {
		t.Fatalf("traces %d, credits %v", len(traces), credits)
	}
}

// traceRouter is a fakeRouter that also routes on traces: LegOn answers from
// on, and records the kinds it was asked with.
type traceRouter struct {
	*fakeRouter
	on     map[[2]geo.Point]fakeLeg
	asked  []railgraph.Kinds
	traced [][]geo.Point // the lines EdgesOn was given, flattened per call
}

func (f *traceRouter) LegOn(a, b geo.Point, ks railgraph.Kinds, only *railgraph.EdgeSet) ([]geo.Point, railgraph.LegResult) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, ks)
	if only.Len() == 0 {
		panic("LegOn without a set")
	}
	l, ok := f.on[[2]geo.Point{a, b}]
	if !ok {
		return nil, railgraph.LegNoPath
	}
	return l.pts, l.res
}

func (f *traceRouter) EdgesOn(lines [][]geo.Point, _ railgraph.Kinds, _ float64) *railgraph.EdgeSet {
	var flat []geo.Point
	for _, l := range lines {
		flat = append(flat, l...)
	}
	f.traced = append(f.traced, flat)
	if len(flat) == 0 {
		return railgraph.NewEdgeSet()
	}
	return railgraph.NewEdgeSet(1)
}

func onPath(path [][2]float64, p geo.Point) bool {
	for _, q := range path {
		if geo.Haversine(q, p) < 2 {
			return true
		}
	}
	return false
}

func TestApply_LineTraceWinsForItsLineOnly(t *testing.T) {
	north, south := bend(ptA, ptB, 0.002), bend(ptA, ptB, -0.002)
	r := &traceRouter{
		fakeRouter: &fakeRouter{legs: map[[2]geo.Point]fakeLeg{
			{ptA, ptB}: {[]geo.Point{ptA, north, ptB}, railgraph.LegRouted},
			{ptB, ptC}: {[]geo.Point{ptB, bend(ptB, ptC, 0.002), ptC}, railgraph.LegRouted},
		}},
		on: map[[2]geo.Point]fakeLeg{
			{ptA, ptB}: {[]geo.Point{ptA, south, ptB}, railgraph.LegRouted},
			// B to C: the trace has a gap, LegOn finds nothing
		},
	}
	fd := feedOf([]geo.Point{ptA, ptB, ptC})
	addTrip(fd, gtfs.ModeBus, "traced", 0, 1, 2)
	addTrip(fd, gtfs.ModeBus, "same line, other operator", 0, 1, 2)
	addTrip(fd, gtfs.ModeBus, "other line", 0, 1, 2)
	fd.Trips[0].Operator, fd.Trips[0].Line = "TPG", "02"
	fd.Trips[1].Operator, fd.Trips[1].Line = "Other", "2"
	fd.Trips[2].Operator, fd.Trips[2].Line = "TPG", "3"
	fd.Traces = []Trace{{Operator: "TPG", Line: "2", Lines: [][]geo.Point{{ptA, south, ptB}}}}

	ApplyGeometry(fd, r)

	if p := fd.Trips[0].Path; !onPath(p, south) || onPath(p, north) {
		t.Errorf("traced trip does not follow the trace: %v", p)
	}
	if !onPath(fd.Trips[0].Path, bend(ptB, ptC, 0.002)) {
		t.Errorf("leg the trace cannot route did not fall back: %v", fd.Trips[0].Path)
	}
	for _, i := range []int{1, 2} {
		if p := fd.Trips[i].Path; !onPath(p, north) || onPath(p, south) {
			t.Errorf("trip %q took the trace: %v", fd.Trips[i].ID, p)
		}
	}
	if &fd.Trips[1].Path[0] != &fd.Trips[2].Path[0] {
		t.Error("trips without a trace no longer share a path")
	}
	for _, ks := range r.asked {
		if ks != railgraph.KindBus|railgraph.KindRoad {
			t.Errorf("a bus was routed on its trace with kinds %b", ks)
		}
	}
	g := fd.Info.Geometry
	if g["traced"] != 1 || g["routed"] != 3 || g["paths"] != 2 {
		t.Errorf("counts: %v", g)
	}
	if len(r.traced) != 1 {
		t.Errorf("EdgesOn called %d times, want once per line and kinds", len(r.traced))
	}
}

func TestApply_TracesIgnoredByAPlainRouter(t *testing.T) {
	fd := feedOf([]geo.Point{ptA, ptB})
	addTrip(fd, gtfs.ModeBus, "t", 0, 1)
	fd.Trips[0].Operator, fd.Trips[0].Line = "TPG", "2"
	fd.Traces = []Trace{{Operator: "TPG", Line: "2", Lines: [][]geo.Point{{ptA, ptB}}}}
	r := &fakeRouter{legs: map[[2]geo.Point]fakeLeg{{ptA, ptB}: {[]geo.Point{ptA, bend(ptA, ptB, 0.002), ptB}, railgraph.LegRouted}}}
	ApplyGeometry(fd, r)
	if !onPath(fd.Trips[0].Path, bend(ptA, ptB, 0.002)) || fd.Info.Geometry["traced"] != 0 {
		t.Errorf("path %v counts %v", fd.Trips[0].Path, fd.Info.Geometry)
	}
}
