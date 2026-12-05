package api

import (
	"reflect"
	"testing"

	"lemanlive/internal/geo"
	"lemanlive/internal/railgraph"
)

// fakeTracks is a Y: a rail line from node 10 to 11 to 12, a tram branch 11 to
// 13 in a tunnel; it records the box it was asked for.
type fakeTracks struct{ box [4]float64 }

func (f *fakeTracks) TracksIn(minLon, minLat, maxLon, maxLat float64, ks railgraph.Kinds) []railgraph.TrackEdge {
	f.box = [4]float64{minLon, minLat, maxLon, maxLat}
	if ks != railgraph.KindsTrack {
		return nil
	}
	return []railgraph.TrackEdge{
		{From: 10, To: 11, Kind: railgraph.KindRail},
		{From: 11, To: 12, Kind: railgraph.KindRail},
		{From: 11, To: 13, Kind: railgraph.KindTram, Struct: railgraph.StructTunnel},
	}
}

func (f *fakeTracks) Point(n uint32) geo.Point {
	return geo.Point{6.1 + float64(n)*0.0012345678, 46.2 + float64(n)*0.0001}
}

// fakeTileTracks also gives tile lines: one rail line per tile, a tram line too from zoom 10.
type fakeTileTracks struct {
	fakeTracks
	calls int
}

func (f *fakeTileTracks) TileLines(z, x, y int, ks railgraph.Kinds, tol float64) []railgraph.TrackLine {
	f.calls++
	out := []railgraph.TrackLine{{Pts: []geo.Point{{6.1, 46.2}, {6.2, 46.25}}, Kind: railgraph.KindRail}}
	if ks&railgraph.KindTram != 0 {
		out = append(out, railgraph.TrackLine{Pts: []geo.Point{{6.14, 46.2}, {6.15, 46.21}}, Kind: railgraph.KindTram, Struct: railgraph.StructTunnel})
	}
	if tol <= 0 {
		out = nil
	}
	return out
}

func TestTrackTiles(t *testing.T) {
	h, a := newAPI(t, at(8, 10), NoDelays{})
	if rr := h.Get("/api/tracks/10/530/360"); rr.Code != 404 {
		t.Errorf("without a graph: %d, want 404", rr.Code)
	}
	f := &fakeTileTracks{}
	a.SetTracks(f)
	rr := h.Get("/api/tracks/10/530/360")
	if rr.Code != 200 || rr.Header().Get("Cache-Control") != "public, max-age=86400" {
		t.Fatalf("%d %q", rr.Code, rr.Header().Get("Cache-Control"))
	}
	tile := getJSON[TrackTile](t, h, "/api/tracks/10/530/360")
	if len(tile.Lines) != 2 || !reflect.DeepEqual(tile.Kinds, []int{1, 8}) || !reflect.DeepEqual(tile.Structs, []int{0, 1}) {
		t.Errorf("zoom 10 tile: %+v", tile)
	}
	if tile.Lines[0] != "_m~xG_lfd@owH_pR" { // (6.1, 46.2) -> (6.2, 46.25), precision 5
		t.Errorf("line %q", tile.Lines[0])
	}
	if f.calls != 1 {
		t.Errorf("%d builds for two requests of one tile, want 1 (cached)", f.calls)
	}
	if low := getJSON[TrackTile](t, h, "/api/tracks/8/132/90"); len(low.Lines) != 1 {
		t.Errorf("zoom 8: %d lines, want the rail line only (no trams below zoom 10)", len(low.Lines))
	}
	for _, url := range []string{"/api/tracks/4/8/5", "/api/tracks/15/0/0", "/api/tracks/10/1024/0"} {
		if rr := h.Get(url); rr.Code != 422 {
			t.Errorf("%s: %d, want 422", url, rr.Code)
		}
	}
}

func TestTracks(t *testing.T) {
	h, a := newAPI(t, at(8, 10), NoDelays{})
	if rr := h.Get("/api/tracks?bbox=6.1,46.2,6.2,46.3"); rr.Code != 404 {
		t.Errorf("without a graph: %d, want 404", rr.Code)
	}
	f := &fakeTracks{}
	a.SetTracks(f)
	r := getJSON[TracksResponse](t, h, "/api/tracks?bbox=6.1,46.2,6.2,46.3")
	if f.box != [4]float64{6.1, 46.2, 6.2, 46.3} {
		t.Errorf("asked for %v", f.box)
	}
	// each node once, in order of first use, rounded to 5 decimals as the paths are
	wantNodes := []float64{6.11235, 46.201, 6.11358, 46.2011, 6.11481, 46.2012, 6.11605, 46.2013}
	if len(r.Nodes) != len(wantNodes) {
		t.Fatalf("nodes %v", r.Nodes)
	}
	for i := range wantNodes {
		if d := r.Nodes[i] - wantNodes[i]; d > 1e-9 || d < -1e-9 {
			t.Errorf("node coordinate %d = %v, want %v", i, r.Nodes[i], wantNodes[i])
		}
	}
	want := []int{0, 1, 1, 0, 1, 2, 1, 0, 1, 3, 8, 1}
	if !reflect.DeepEqual(r.Edges, want) {
		t.Errorf("edges %v, want %v", r.Edges, want)
	}
	if rr := h.Get("/api/tracks?bbox=6,46,6.5,46.3"); rr.Code != 422 {
		t.Errorf("box too wide: %d, want 422", rr.Code)
	}
	if rr := h.Get("/api/tracks?bbox=6,46"); rr.Code != 422 {
		t.Errorf("bad box: %d, want 422", rr.Code)
	}
}
