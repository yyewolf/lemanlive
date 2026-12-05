package api

import (
	"context"
	"math"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"lemanlive/internal/geo"
	"lemanlive/internal/index"
	"lemanlive/internal/railgraph"
)

// maxTrackBox is the widest box (degrees, each way) /api/tracks answers: a few
// kilometres around the view at the zoom where the client draws the track.
const maxTrackBox = 0.15

// Tracks is the track network: *railgraph.Graph is one.
type Tracks interface {
	TracksIn(minLon, minLat, maxLon, maxLat float64, ks railgraph.Kinds) []railgraph.TrackEdge
	Point(n uint32) geo.Point
}

// SetTracks enables /api/tracks. Call it before serving; without it the
// endpoint answers 404.
func (a *API) SetTracks(t Tracks) { a.tracks = t }

type tracksIn struct {
	BBox string `query:"bbox" required:"true" doc:"minLon,minLat,maxLon,maxLat, at most 0.15 degrees each way"`
}

type tracksOut struct{ Body TracksResponse }

func (a *API) listTracks(_ context.Context, in *tracksIn) (*tracksOut, error) {
	box, err := index.ParseBox(in.BBox)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if box.MaxLon-box.MinLon > maxTrackBox || box.MaxLat-box.MinLat > maxTrackBox {
		return nil, huma.Error422UnprocessableEntity("box: at most 0.15 degrees each way")
	}
	if a.tracks == nil {
		return nil, huma.Error404NotFound("no track graph")
	}
	edges := a.tracks.TracksIn(box.MinLon, box.MinLat, box.MaxLon, box.MaxLat, railgraph.KindsTrack)
	resp := TracksResponse{Nodes: []float64{}, Edges: make([]int, 0, 4*len(edges))}
	ids := make(map[uint32]int, len(edges))
	node := func(n uint32) int {
		i, ok := ids[n]
		if !ok {
			i = len(ids)
			ids[n] = i
			p := a.tracks.Point(n)
			// 5 decimals, as the paths are encoded: a node and the path vertex on it are then the same point
			resp.Nodes = append(resp.Nodes, math.Round(p[0]*1e5)/1e5, math.Round(p[1]*1e5)/1e5)
		}
		return i
	}
	for _, e := range edges {
		resp.Edges = append(resp.Edges, node(e.From), node(e.To), int(e.Kind), int(e.Struct))
	}
	return &tracksOut{Body: resp}, nil
}

// registerTracks adds /api/tracks to api.
func (a *API) registerTracks(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-tracks", Method: http.MethodGet, Path: "/api/tracks",
		Summary: "The track network in a box: every rail, tram, metro and funicular track, tunnels and bridges marked",
	}, a.listTracks)
}
