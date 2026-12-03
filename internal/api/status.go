package api

import (
	"context"
	"regexp"
	"strings"
	"time"
)

type statusOut struct{ Body StatusResponse }

const staleAfter = 5 * time.Minute

func (a *API) getStatus(context.Context, *struct{}) (*statusOut, error) {
	now := a.clock()
	errMsg, _ := a.store.LastError()
	return &statusOut{StatusResponse{Now: unixSeconds(now), Feeds: a.feedStatuses(now), Error: sanitizeError(errMsg)}}, nil
}

var (
	urlRe   = regexp.MustCompile(`"?[A-Za-z][A-Za-z0-9+.-]*://[^\s"']*"?`)
	queryRe = regexp.MustCompile(`\S*[?&]\w[\w.-]*=\S*`)
	addrRe  = regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}(:\d+)?`) // IPv4 with optional port
)

// sanitizeError removes URLs and query-string-like text from an error message
// before it reaches a client: download errors wrap signed URLs.
func sanitizeError(msg string) string {
	msg = urlRe.ReplaceAllString(msg, "")
	msg = queryRe.ReplaceAllString(msg, "")
	msg = addrRe.ReplaceAllString(msg, "")
	msg = strings.Join(strings.Fields(msg), " ")
	return strings.ReplaceAll(msg, " :", ":")
}

// feedStatuses is the per-feed status shared by /api/status and the stream.
func (a *API) feedStatuses(now time.Time) []FeedStatus {
	st := a.st.Load()
	errMsg, _ := a.store.LastError()
	feeds := []FeedStatus{}
	for _, f := range st.snap.Feeds {
		fs := FeedStatus{
			ID: f.ID, Name: f.Name, Attribution: f.Attribution, Version: f.Version,
			Built: st.snap.Built, Trips: f.Trips, Skipped: f.Skipped, Geometry: f.Geometry, Error: sanitizeError(errMsg),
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
