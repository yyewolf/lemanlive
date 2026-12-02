package api

import (
	"context"
	"time"
)

type statusOut struct{ Body StatusResponse }

const staleAfter = 5 * time.Minute

func (a *API) getStatus(context.Context, *struct{}) (*statusOut, error) {
	now := a.clock()
	st := a.st.Load()
	errMsg, _ := a.store.LastError()
	out := StatusResponse{Now: unixSeconds(now), Feeds: []FeedStatus{}}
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
		out.Feeds = append(out.Feeds, fs)
	}
	return &statusOut{out}, nil
}

func unixSeconds(t time.Time) float64 { return float64(t.UnixMilli()) / 1000 }
