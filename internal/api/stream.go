package api

import (
	"context"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/sse"

	"lemanlive/internal/index"
)

// streamPad is the box padding applied to a subscriber's bbox.
const streamPad = 0.2

type streamIn struct {
	BBox string  `query:"bbox" required:"true" doc:"minLon,minLat,maxLon,maxLat"`
	Zoom float64 `query:"zoom" minimum:"0" maximum:"22" default:"12" doc:"map zoom, picks the level of detail"`

	box index.Box
}

// Resolve validates the box before the stream starts, so a bad request gets a
// 422 instead of an empty event stream.
func (in *streamIn) Resolve(huma.Context) []error {
	box, err := index.ParseBox(in.BBox)
	if err != nil {
		return []error{&huma.ErrorDetail{Message: err.Error(), Location: "query.bbox", Value: in.BBox}}
	}
	in.box = box
	return nil
}

func (a *API) stream(ctx context.Context, in *streamIn, send sse.Sender) {
	sub := a.hub.add(in.box.Pad(streamPad), index.ModesForZoom(in.Zoom))
	defer a.hub.remove(sub)

	now := a.clock()
	if send.Data(ClockEvent{Now: unixSeconds(now)}) != nil {
		return
	}
	if send.Data(StatusEvent{Feeds: a.feedStatuses(now)}) != nil {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-sub.done:
			return
		case ev := <-sub.ch:
			if send.Data(ev) != nil {
				return
			}
		}
	}
}
