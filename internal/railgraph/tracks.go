package railgraph

import "sort"

// KindsTrack are the kinds of edge that are tracks: every one but the roads.
const KindsTrack = KindRail | KindNarrowGauge | KindLightRail | KindTram | KindSubway | KindFunicular

// TrackEdge is one undirected edge between two nodes: the kinds of both its
// directions and what carries it.
type TrackEdge struct {
	From, To uint32
	Kind     Kinds
	Struct   Structure
}

// TracksIn returns every undirected edge with some kind of ks that has a grid
// cell in common with the box, each once, in a stable order. An edge that runs
// out of the box is returned whole.
func (g *Graph) TracksIn(minLon, minLat, maxLon, maxLat float64, ks Kinds) []TrackEdge {
	seen := make(map[uint32]struct{})
	var out []TrackEdge
	for x := cellOf(minLon); x <= cellOf(maxLon); x++ {
		for y := cellOf(minLat); y <= cellOf(maxLat); y++ {
			for _, e := range g.grid[[2]int32{x, y}] {
				if _, ok := seen[e]; ok {
					continue
				}
				seen[e] = struct{}{}
				from, to := g.edgeFrom(e), g.To[e]
				kind := g.Kind[e]
				if r, ok := g.edgeBetween(to, from); ok {
					kind |= g.Kind[r]
				}
				if kind&ks == 0 {
					continue
				}
				out = append(out, TrackEdge{From: from, To: to, Kind: kind & ks, Struct: g.StructOf(e)})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].From != out[j].From {
			return out[i].From < out[j].From
		}
		return out[i].To < out[j].To
	})
	return out
}
