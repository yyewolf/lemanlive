package api

import (
	"context"
	"time"
)

type statusOut struct{ Body StatusResponse }

const staleAfter = 5 * time.Minute

func (a *API) getStatus(context.Context, *struct{}) (*statusOut, error) {
	now := a.clock()
	return &statusOut{StatusResponse{Now: unixSeconds(now), Feeds: a.feedStatuses(now)}}, nil
}

// feedStatuses is the per-feed status shared by /api/status and the stream.
func (a *API) feedStatuses(now time.Time) []FeedStatus {
	st := a.st.Load()
	errMsg, _ := a.store.LastError()
	feeds := []FeedStatus{}
	for _, f := range st.snap.Feeds {
		fs := FeedStatus{
			ID: f.ID, Name: f.Name, Attribution: f.Attribution, Version: f.Version,
			Built: st.snap.Built, Trips: f.Trips, Skipped: f.Skipped, Error: errMsg,
			Realtime: "off",
		}
		if lastOK, enabled := a.delays.FeedStatus(f.ID); enabled {
			age := now.Sub(lastOK)
			fs.Realtime = "stale"
			if !lastOK.IsZero() && age < staleAfter {
				fs.Realtime = "live"
			}
			if !lastOK.IsZero() {
				fs.RealtimeAge = age.Seconds()
			}
		}
		feeds = append(feeds, fs)
	}
	return feeds
}

func unixSeconds(t time.Time) float64 { return float64(t.UnixMilli()) / 1000 }
