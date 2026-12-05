package api

import (
	"context"
	"math"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/railgraph"
	"lemanlive/internal/timetable"
)

// Track tiles: the track network as lines, one Web Mercator tile at a time, for
// the client to draw the tracks at every zoom. Each run of track between
// junctions is one line, simplified to under a pixel at the tile's zoom. Trams
// are left out below zoom 10, where their lines would only blur the streets.
const (
	minTrackTileZoom = 5
	maxTrackTileZoom = 14
	tramTileZoom     = 10
	// trackTilePx is the simplification tolerance, in pixels of a 512 px tile.
	trackTilePx = 0.75
	// trackTileCache tiles are kept; the cache is emptied when it is full.
	trackTileCache = 4096
)

// TrackLines is what TileLines gives for a tile: *railgraph.Graph does.
type TrackLines interface {
	TileLines(z, x, y int, ks railgraph.Kinds, tol float64) []railgraph.TrackLine
}

type trackTileIn struct {
	Z int `path:"z" minimum:"5" maximum:"14"`
	X int `path:"x" minimum:"0"`
	Y int `path:"y" minimum:"0"`
}

type trackTileOut struct {
	CacheControl string `header:"Cache-Control"`
	Body         TrackTile
}

type tileCache struct {
	mu    sync.Mutex
	tiles map[[3]int]TrackTile
}

func (c *tileCache) get(k [3]int, build func() TrackTile) TrackTile {
	c.mu.Lock()
	t, ok := c.tiles[k]
	c.mu.Unlock()
	if ok {
		return t
	}
	t = build()
	c.mu.Lock()
	if c.tiles == nil || len(c.tiles) >= trackTileCache {
		c.tiles = make(map[[3]int]TrackTile)
	}
	c.tiles[k] = t
	c.mu.Unlock()
	return t
}

func (a *API) trackTile(_ context.Context, in *trackTileIn) (*trackTileOut, error) {
	if n := 1 << in.Z; in.X >= n || in.Y >= n {
		return nil, huma.Error422UnprocessableEntity("tile: x and y must be under 2^z")
	}
	lines, ok := a.tracks.(TrackLines)
	if a.tracks == nil || !ok {
		return nil, huma.Error404NotFound("no track graph")
	}
	t := a.tileCache.get([3]int{in.Z, in.X, in.Y}, func() TrackTile {
		ks := railgraph.KindsTrack
		if in.Z < tramTileZoom {
			ks &^= railgraph.KindTram
		}
		_, minLat, _, maxLat := railgraph.TileBox(in.Z, in.X, in.Y)
		lat := (minLat + maxLat) / 2 * math.Pi / 180
		tol := trackTilePx * 78271.517 * math.Cos(lat) / math.Exp2(float64(in.Z))
		t := TrackTile{Lines: []string{}, Kinds: []int{}, Structs: []int{}}
		for _, l := range lines.TileLines(in.Z, in.X, in.Y, ks, tol) {
			pts := make([][2]float64, len(l.Pts))
			for i, p := range l.Pts {
				pts[i] = [2]float64{p[0], p[1]}
			}
			t.Lines = append(t.Lines, timetable.EncodePolyline(pts))
			t.Kinds = append(t.Kinds, int(l.Kind))
			t.Structs = append(t.Structs, int(l.Struct))
		}
		return t
	})
	// the graph changes with a new release only: a day in the browser's cache
	return &trackTileOut{CacheControl: "public, max-age=86400", Body: t}, nil
}

func (a *API) registerTrackTiles(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "track-tile", Method: http.MethodGet, Path: "/api/tracks/{z}/{x}/{y}",
		Summary: "The tracks of one map tile as simplified lines, for drawing them at every zoom",
	}, a.trackTile)
}
