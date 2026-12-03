package timetable

import (
	"archive/zip"
	"fmt"
	"log/slog"
	"math"
	"math/bits"
	"sort"
	"strconv"
	"strings"
	"time"

	"lemanlive/internal/gtfs"
)

// Skip reasons, the keys of FeedInfo.Skipped.
const (
	skipUnknownStop  = "unknown_stop"
	skipBadCoords    = "bad_coords"
	skipBadTime      = "bad_time"
	skipSingleStop   = "single_stop"
	skipTimeGoesBack = "time_goes_back"
	skipModeNotDrawn = "mode_not_drawn"
)

const maxDays = 32 // one bit per day in a trip's service mask

type route struct {
	line, category, operator, agency, color string
	mode                                    gtfs.Mode
}

type tripRec struct {
	id, headsign, number string
	route                *route
	mask                 uint32 // bit i set: service runs on days[i]
	bad                  string // first skip reason found while reading stop_times
}

type stopRow struct {
	trip     int32
	seq      int32
	stop     uint32
	arr, dep int32
}

type freq struct{ start, end, headway int32 }

// interner returns one shared copy of each distinct string it sees.
type interner map[string]string

func (in interner) get(s string) string {
	if v, ok := in[s]; ok {
		return v
	}
	s = strings.Clone(s)
	in[s] = s
	return s
}

// BuildFeed reads the GTFS zip at zipPath and returns the trips whose service
// runs on any of days.
func BuildFeed(cfg FeedConfig, zipPath string, days []gtfs.Day, loc *time.Location) (*FeedData, error) {
	if len(days) == 0 || len(days) > maxDays {
		return nil, fmt.Errorf("build feed %s: need 1 to %d days, got %d", cfg.ID, maxDays, len(days))
	}
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return nil, fmt.Errorf("open gtfs zip %s: %w", zipPath, err)
	}
	defer zr.Close()
	b := &builder{cfg: cfg, days: days, loc: loc, files: map[string]*zip.File{}, skipped: map[string]int{}}
	for _, f := range zr.File {
		b.files[f.Name] = f
	}
	return b.build()
}

type builder struct {
	cfg     FeedConfig
	days    []gtfs.Day
	loc     *time.Location
	files   map[string]*zip.File
	skipped map[string]int

	routes    map[string]*route
	trips     []tripRec
	tripIdx   map[string]int32
	stops     []Stop
	stopOK    []bool
	stopIdx   map[string]uint32
	freqs     map[int32][]freq
	rows      []stopRow
	version   string
	operators map[string]string
}

// read streams one file of the zip through fn. A missing file is an error
// only when required.
func (b *builder) read(name string, required bool, fn func(gtfs.Row) error) error {
	f, ok := b.files[name]
	if !ok {
		if required {
			return fmt.Errorf("gtfs zip has no %s", name)
		}
		return nil
	}
	rc, err := f.Open()
	if err != nil {
		return fmt.Errorf("open %s: %w", name, err)
	}
	defer rc.Close()
	skipped, err := gtfs.ReadCSV(rc, fn)
	if skipped > 0 {
		slog.Warn("malformed csv rows skipped", "feed", b.cfg.ID, "file", name, "rows", skipped)
	}
	if err != nil {
		return fmt.Errorf("read %s: %w", name, err)
	}
	return nil
}

func (b *builder) build() (*FeedData, error) {
	steps := []func() error{
		b.readFeedInfo, b.readAgencies, b.readRoutes, b.readTrips,
		b.readStops, b.readFrequencies, b.readStopTimes,
	}
	for _, step := range steps {
		if err := step(); err != nil {
			return nil, fmt.Errorf("build feed %s: %w", b.cfg.ID, err)
		}
	}
	return b.assemble(), nil
}

func (b *builder) readFeedInfo() error {
	return b.read("feed_info.txt", false, func(r gtfs.Row) error {
		if b.version == "" {
			b.version = strings.Clone(r.Get("feed_version"))
		}
		return nil
	})
}

func (b *builder) readAgencies() error {
	b.operators = map[string]string{}
	return b.read("agency.txt", true, func(r gtfs.Row) error {
		name := strings.Clone(r.Get("agency_name"))
		b.operators[strings.Clone(r.Get("agency_id"))] = name
		if _, ok := b.operators[""]; !ok {
			b.operators[""] = name // default for routes without agency_id
		}
		return nil
	})
}

func (b *builder) readRoutes() error {
	b.routes = map[string]*route{}
	return b.read("routes.txt", true, func(r gtfs.Row) error {
		rt, err := strconv.Atoi(r.Get("route_type"))
		mode, ok := gtfs.ModeOf(rt)
		if err != nil || !ok {
			b.skipped[skipModeNotDrawn]++
			return nil
		}
		color := r.Get("route_color")
		if len(color) == 6 {
			color = "#" + strings.ToLower(color)
		} else {
			color = ""
		}
		b.routes[strings.Clone(r.Get("route_id"))] = &route{
			line:     strings.Clone(r.Get("route_short_name")),
			category: strings.Clone(r.Get("route_desc")),
			operator: b.operators[r.Get("agency_id")],
			agency:   strings.Clone(r.Get("agency_id")),
			color:    color,
			mode:     mode,
		}
		return nil
	})
}

func (b *builder) readTrips() error {
	from, to := b.days[0], b.days[0]
	for _, d := range b.days {
		from, to = min(from, d), max(to, d)
	}
	cal := gtfs.NewCalendar(from, to)
	if err := b.read("calendar.txt", false, func(r gtfs.Row) error { cal.AddCalendarRow(r); return nil }); err != nil {
		return err
	}
	if err := b.read("calendar_dates.txt", false, func(r gtfs.Row) error { cal.AddCalendarDateRow(r); return nil }); err != nil {
		return err
	}

	masks := map[string]uint32{} // service_id -> days it runs
	headsigns := interner{}
	b.tripIdx = map[string]int32{}
	return b.read("trips.txt", true, func(r gtfs.Row) error {
		rt, ok := b.routes[r.Get("route_id")]
		if !ok {
			return nil // route not drawn (counted once per route) or unknown
		}
		service := r.Get("service_id")
		mask, ok := masks[service]
		if !ok {
			for i, d := range b.days {
				if cal.Active(service, d) {
					mask |= 1 << i
				}
			}
			masks[strings.Clone(service)] = mask
		}
		if mask == 0 {
			return nil
		}
		id := strings.Clone(r.Get("trip_id"))
		b.tripIdx[id] = int32(len(b.trips))
		b.trips = append(b.trips, tripRec{id: id, headsign: headsigns.get(r.Get("trip_headsign")), number: strings.Clone(r.Get("trip_short_name")), route: rt, mask: mask})
		return nil
	})
}

func (b *builder) readStops() error {
	b.stopIdx = map[string]uint32{}
	return b.read("stops.txt", true, func(r gtfs.Row) error {
		lat, err1 := strconv.ParseFloat(r.Get("stop_lat"), 64)
		lon, err2 := strconv.ParseFloat(r.Get("stop_lon"), 64)
		ok := err1 == nil && err2 == nil && !(lat == 0 && lon == 0) &&
			lat >= 30 && lat <= 65 && lon >= -15 && lon <= 35
		id := strings.Clone(r.Get("stop_id"))
		b.stopIdx[id] = uint32(len(b.stops))
		b.stops = append(b.stops, Stop{
			ID: id, Name: strings.Clone(r.Get("stop_name")), Didok: strings.Clone(r.Get("didok")),
			Parent: strings.Clone(r.Get("parent_station")), Platform: strings.Clone(r.Get("platform_code")),
			Lat: lat, Lon: lon,
		})
		b.stopOK = append(b.stopOK, ok)
		return nil
	})
}

func (b *builder) readFrequencies() error {
	b.freqs = map[int32][]freq{}
	return b.read("frequencies.txt", false, func(r gtfs.Row) error {
		idx, ok := b.tripIdx[r.Get("trip_id")]
		if !ok {
			return nil
		}
		start, ok1 := gtfs.ParseTime(r.Get("start_time"))
		end, ok2 := gtfs.ParseTime(r.Get("end_time"))
		headway, err := strconv.Atoi(r.Get("headway_secs"))
		if !ok1 || !ok2 || err != nil || headway <= 0 {
			return nil
		}
		b.freqs[idx] = append(b.freqs[idx], freq{start, end, int32(headway)})
		return nil
	})
}

func (b *builder) readStopTimes() error {
	b.rows = make([]stopRow, 0, len(b.trips)*16)
	lastID, lastIdx := "", int32(-1)
	return b.read("stop_times.txt", true, func(r gtfs.Row) error {
		if id := r.Get("trip_id"); id != lastID || lastIdx < 0 {
			lastID = id
			idx, ok := b.tripIdx[id]
			if !ok {
				idx = -1
			}
			lastIdx = idx
		}
		if lastIdx < 0 {
			return nil
		}
		tr := &b.trips[lastIdx]
		if tr.bad != "" {
			return nil
		}
		stop, ok := b.stopIdx[r.Get("stop_id")]
		if !ok {
			tr.bad = skipUnknownStop
			return nil
		}
		if !b.stopOK[stop] {
			tr.bad = skipBadCoords
			return nil
		}
		arrS, depS := r.Get("arrival_time"), r.Get("departure_time")
		if arrS == "" {
			arrS = depS
		}
		if depS == "" {
			depS = arrS
		}
		arr, ok1 := gtfs.ParseTime(arrS)
		dep, ok2 := gtfs.ParseTime(depS)
		seq, err := strconv.Atoi(r.Get("stop_sequence"))
		if !ok1 || !ok2 || err != nil {
			tr.bad = skipBadTime
			return nil
		}
		b.rows = append(b.rows, stopRow{trip: lastIdx, seq: int32(seq), stop: stop, arr: arr, dep: dep})
		return nil
	})
}

// assemble groups the stop_times rows per trip and builds the trips.
func (b *builder) assemble() *FeedData {
	rows := b.rows
	less := func(i, j int) bool {
		if rows[i].trip != rows[j].trip {
			return rows[i].trip < rows[j].trip
		}
		return rows[i].seq < rows[j].seq
	}
	if !sort.SliceIsSorted(rows, less) { // the real feed already is
		sort.SliceStable(rows, less)
	}

	var (
		out      []Trip
		outStops []Stop
		remap    = make([]uint32, len(b.stops))
		built    = time.Now()
	)
	for i := range remap {
		remap[i] = math.MaxUint32
	}
	skip := func(reason string, mask uint32) { b.skipped[reason] += bits.OnesCount32(mask) }

	process := func(ti int32, group []stopRow) {
		tr := &b.trips[ti]
		switch {
		case tr.bad != "":
			skip(tr.bad, tr.mask)
			return
		case len(group) < 2:
			skip(skipSingleStop, tr.mask)
			return
		}
		prev := group[0].arr
		for _, g := range group {
			if g.arr < prev || g.dep < g.arr {
				skip(skipTimeGoesBack, tr.mask)
				return
			}
			prev = g.dep
		}

		base := make([]StopTime, len(group))
		path := make([][2]float64, len(group))
		bbox := [4]float64{math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)}
		var dist float64
		for i, g := range group {
			if remap[g.stop] == math.MaxUint32 {
				remap[g.stop] = uint32(len(outStops))
				outStops = append(outStops, b.stops[g.stop])
			}
			s := b.stops[g.stop]
			path[i] = [2]float64{s.Lon, s.Lat}
			if i > 0 {
				dist += Haversine(path[i-1], path[i])
			}
			base[i] = StopTime{Stop: remap[g.stop], Arr: g.arr, Dep: g.dep, Dist: float32(dist)}
			bbox = [4]float64{min(bbox[0], s.Lon), min(bbox[1], s.Lat), max(bbox[2], s.Lon), max(bbox[3], s.Lat)}
		}
		firstDep, lastArr := base[0].Dep, base[len(base)-1].Arr

		emit := func(suffix string, stops []StopTime, shift int32) {
			for di, day := range b.days {
				if tr.mask&(1<<di) == 0 {
					continue
				}
				mid := day.Midnight(b.loc).Unix()
				out = append(out, Trip{
					ID:         b.cfg.ID + ":" + strconv.Itoa(int(day)) + ":" + tr.id + suffix,
					Feed:       b.cfg.ID,
					GTFSTripID: tr.id,
					Day:        day,
					Line:       tr.route.line,
					Category:   tr.route.category,
					Headsign:   tr.headsign,
					Operator:   tr.route.operator,
					AgencyID:   tr.route.agency,
					Number:     tr.number,
					Color:      tr.route.color,
					Mode:       tr.route.mode,
					Stops:      stops,
					Path:       path,
					Start:      mid + int64(firstDep+shift),
					End:        mid + int64(lastArr+shift),
					BBox:       bbox,
				})
			}
		}

		fs := b.freqs[ti]
		if len(fs) == 0 {
			emit("", base, 0) // days share Stops and Path
			return
		}
		n := 0
		for _, f := range fs {
			for t := f.start; t < f.end; t += f.headway {
				shift := t - firstDep
				shifted := make([]StopTime, len(base))
				for i, s := range base {
					s.Arr += shift
					s.Dep += shift
					shifted[i] = s
				}
				emit("#"+strconv.Itoa(n), shifted, shift)
				n++
			}
		}
	}

	for start := 0; start < len(rows); {
		end := start + 1
		for end < len(rows) && rows[end].trip == rows[start].trip {
			end++
		}
		process(rows[start].trip, rows[start:end])
		start = end
	}
	// Trips with no stop_times row at all (or only rows dropped as bad).
	b.rows = nil
	seen := make([]bool, len(b.trips))
	for i := range rows {
		seen[rows[i].trip] = true
	}
	for i := range b.trips {
		if !seen[i] {
			if b.trips[i].bad != "" {
				b.skipped[b.trips[i].bad] += bits.OnesCount32(b.trips[i].mask)
			} else {
				b.skipped[skipSingleStop] += bits.OnesCount32(b.trips[i].mask)
			}
		}
	}

	info := FeedInfo{
		ID: b.cfg.ID, Name: b.cfg.Name, Attribution: b.cfg.Attribution,
		Version: b.version, Built: built, Trips: len(out), Skipped: b.skipped,
	}
	return &FeedData{Info: info, Stops: outStops, Trips: out}
}
