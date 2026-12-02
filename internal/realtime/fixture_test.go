package realtime

import (
	"archive/zip"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	gtfsrt "github.com/MobilityData/gtfs-realtime-bindings/golang/gtfs"
	"google.golang.org/protobuf/proto"

	"lemanlive/internal/timetable"
)

// testNow is 2026-12-02 10:15 in Zurich; trip "tr5" runs 10:00 to 10:40.
var testNow = time.Date(2026, 12, 2, 10, 15, 0, 0, zurich)

var chCfg = timetable.FeedConfig{ID: "ch", Name: "Mini"}

// feedFiles returns stops.txt and stop_times.txt for the given trips; every
// trip has n stops with didok 85000<i> and times 10:00 + 10 min * i.
func feedFiles(trips map[string]int) (stops, stopTimes, tripsTxt string) {
	stops = "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station,platform_code,original_stop_id,didok\n"
	for i := 1; i <= 6; i++ {
		stops += fmt.Sprintf("\"ch:1:sloid:%d\",\"Stop %d\",\"46.%d\",\"6.%d\",\"\",\"\",\"\",\"\",\"85000%d\"\n", i, i, i, i, i)
	}
	stopTimes = "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
	tripsTxt = "route_id,service_id,trip_id,trip_headsign\n"
	for id, n := range trips {
		tripsTxt += fmt.Sprintf("\"R_RAIL\",\"WD\",\"%s\",\"Head\"\n", id)
		for i := 0; i < n; i++ {
			t := 10*60 + 10*i
			stopTimes += fmt.Sprintf("\"%s\",\"%02d:%02d:00\",\"%02d:%02d:00\",\"ch:1:sloid:%d\",\"%d\"\n", id, t/60, t%60, t/60, t%60, i+1, i+1)
		}
	}
	return
}

// newTT builds a timetable store from the mini feed with the given trips
// (trip id -> stop count), valid on every day.
func newTT(t *testing.T, trips map[string]int) *timetable.Store {
	t.Helper()
	tt := timetable.NewStore(t.TempDir())
	rebuild(t, tt, trips)
	return tt
}

// rebuild swaps tt's snapshot for one built from the given trips.
func rebuild(t *testing.T, tt *timetable.Store, trips map[string]int) {
	t.Helper()
	src := t.TempDir()
	entries, err := os.ReadDir("../timetable/testdata/feed-mini")
	if err != nil {
		t.Fatal(err)
	}
	stops, stopTimes, tripsTxt := feedFiles(trips)
	override := map[string]string{"stops.txt": stops, "stop_times.txt": stopTimes, "trips.txt": tripsTxt}
	zpath := filepath.Join(src, "feed.zip")
	out, err := os.Create(zpath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(out)
	for _, e := range entries {
		if e.Name() == "frequencies.txt" {
			continue
		}
		b, err := os.ReadFile("../timetable/testdata/feed-mini/" + e.Name())
		if err != nil {
			t.Fatal(err)
		}
		if o, ok := override[e.Name()]; ok {
			b = []byte(o)
		}
		w, _ := zw.Create(e.Name())
		w.Write(b)
	}
	zw.Close()
	out.Close()
	cfg := chCfg
	cfg.StaticURL = zpath
	if err := tt.Rebuild(context.Background(), []timetable.FeedConfig{cfg}, testNow); err != nil {
		t.Fatal(err)
	}
}

func newTestStore(t *testing.T, trips map[string]int) (*Store, *timetable.Store) {
	t.Helper()
	tt := newTT(t, trips)
	return NewStore(tt, func() time.Time { return testNow }), tt
}

// stu is a stop time update: seq 0 omits stop_sequence, empty id omits stop_id.
type stu struct {
	seq        uint32
	id         string
	arr, dep   *int32
	arrT, depT int64
	skipped    bool
}

func d(v int32) *int32 { return &v }

func tripMsg(tripID, startDate string, cancelled bool, ups ...stu) *gtfsrt.FeedMessage {
	td := &gtfsrt.TripDescriptor{TripId: proto.String(tripID)}
	if startDate != "" {
		td.StartDate = proto.String(startDate)
	}
	if cancelled {
		td.ScheduleRelationship = gtfsrt.TripDescriptor_CANCELED.Enum()
	}
	tu := &gtfsrt.TripUpdate{Trip: td}
	for _, u := range ups {
		s := &gtfsrt.TripUpdate_StopTimeUpdate{}
		if u.seq != 0 {
			s.StopSequence = proto.Uint32(u.seq)
		}
		if u.id != "" {
			s.StopId = proto.String(u.id)
		}
		if u.arr != nil || u.arrT != 0 {
			s.Arrival = &gtfsrt.TripUpdate_StopTimeEvent{Delay: u.arr}
			if u.arrT != 0 {
				s.Arrival.Time = proto.Int64(u.arrT)
			}
		}
		if u.dep != nil || u.depT != 0 {
			s.Departure = &gtfsrt.TripUpdate_StopTimeEvent{Delay: u.dep}
			if u.depT != 0 {
				s.Departure.Time = proto.Int64(u.depT)
			}
		}
		if u.skipped {
			s.ScheduleRelationship = gtfsrt.TripUpdate_StopTimeUpdate_SKIPPED.Enum()
		}
		tu.StopTimeUpdate = append(tu.StopTimeUpdate, s)
	}
	return &gtfsrt.FeedMessage{
		Header: &gtfsrt.FeedHeader{GtfsRealtimeVersion: proto.String("2.0")},
		Entity: []*gtfsrt.FeedEntity{{Id: proto.String(tripID), TripUpdate: tu}},
	}
}

func merge(msgs ...*gtfsrt.FeedMessage) *gtfsrt.FeedMessage {
	out := &gtfsrt.FeedMessage{Header: msgs[0].Header}
	for _, m := range msgs {
		out.Entity = append(out.Entity, m.Entity...)
	}
	return out
}

func mustMarshal(t *testing.T, m *gtfsrt.FeedMessage) []byte {
	t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
