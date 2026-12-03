package index

import (
	"cmp"
	"slices"
	"sort"
	"strings"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

// ModeSet is a set of gtfs.Mode, one bit each.
type ModeSet uint8

// AllModes has every mode.
const AllModes ModeSet = 0xff

// ModeSetOf returns the set holding modes.
func ModeSetOf(modes ...gtfs.Mode) ModeSet {
	var s ModeSet
	for _, m := range modes {
		s |= 1 << m
	}
	return s
}

// Has reports whether m is in the set.
func (s ModeSet) Has(m gtfs.Mode) bool { return s&(1<<m) != 0 }

// Zoom levels from which stations of a kind are listed (see StopModesForZoom).
const (
	StopsRailZoom = 8  // below it nothing is listed
	StopsCityZoom = 11 // tram, metro, boat, funicular and cable car stops join
	StopsBusZoom  = 13 // every stop
)

// StopModesForZoom returns the modes a station must have one of to be listed
// at a map zoom: nothing below 8 (a country fits the screen and stations would
// only be noise), rail stations from 8, every mode but bus from 11, and bus
// stops from 13. The frontend draws by the same rule (web/src/lib/stops.ts).
func StopModesForZoom(zoom float64) ModeSet {
	switch {
	case zoom < StopsRailZoom:
		return 0
	case zoom < StopsCityZoom:
		return ModeSetOf(gtfs.ModeRail)
	case zoom < StopsBusZoom:
		return AllModes &^ ModeSetOf(gtfs.ModeBus)
	}
	return AllModes
}

// Station is what a rider calls a stop: the platforms of one place under one
// name. GTFS has one stop per platform; the map and the departure board show
// the station. A stop in front of a rail station ("Genève, gare Cornavin" by
// "Genève") is part of that station: see forecourts.
type Station struct {
	// ID is the Didok number when the feed has one (it is the same for every
	// platform and does not change between timetable versions), else the
	// parent_station id, else the stop's own id.
	ID, Name string
	Lon, Lat float64  // the middle of its platforms
	Modes    ModeSet  // modes of the trips that call here
	Weight   int32    // departures over the snapshot's days: how busy it is
	fold     string   // Name folded for search
	alias    []string // folded names of the stops merged into it
}

// Departure is one scheduled departure from a station.
type Departure struct {
	Trip int   // index into Snapshot.Trips
	Pos  int   // index into that trip's Stops
	Time int64 // scheduled, unix seconds
}

// depEntry is one departure of a stop list. Trips of the same GTFS trip on
// different days share one stop list, so the entry is stored once for all of
// them: 8 bytes per stop of a distinct list, a third of one entry per trip.
type depEntry struct {
	trip int32  // the first trip that uses the list; the others follow through Stops.next
	pos  uint16 // index into its Stops
}

type serviceDay struct {
	day gtfs.Day
	mid int64 // unix seconds of the day's service midnight
}

// Stops groups the snapshot's stops into stations and answers which are in a
// map box, which match a name, and what leaves one next. It references the
// snapshot's trips and never copies stop lists. Safe for concurrent queries.
type Stops struct {
	trips    []timetable.Trip
	stations []Station // busiest first
	byID     map[string]int32
	of       []int32 // snapshot stop -> station

	// Station i is made of the snapshot stops mem[memOff[i]:memOff[i+1]], its
	// own platforms before the stops merged into it.
	memOff, mem []int32
	days        []serviceDay

	// Station i departs at deps[off[i]:off[i+1]], ascending by time of day.
	off  []int32
	deps []depEntry
	next []int32 // per trip: the next trip with the same stop list, -1 at the end
}

func stationKey(s *timetable.Stop) string {
	switch {
	case s.Didok != "":
		return s.Didok
	case s.Parent != "":
		return s.Parent
	}
	return s.ID
}

// NewStops builds the stations and their departures for s. s.Trips must be
// sorted by Start and not mutated.
func NewStops(s *timetable.Snapshot) *Stops {
	x := &Stops{trips: s.Trips, byID: map[string]int32{}}

	// Stations in stop order first; they are sorted by weight below.
	of := make([]int32, len(s.Stops))
	var members []int32
	for i := range s.Stops {
		st := &s.Stops[i]
		key := stationKey(st)
		n, ok := x.byID[key]
		if !ok {
			n = int32(len(x.stations))
			x.byID[key] = n
			x.stations = append(x.stations, Station{ID: key, Name: st.Name})
			members = append(members, 0)
		}
		of[i] = n
		x.stations[n].Lon += st.Lon
		x.stations[n].Lat += st.Lat
		members[n]++
	}
	for i := range x.stations {
		x.stations[i].Lon /= float64(members[i])
		x.stations[i].Lat /= float64(members[i])
		x.stations[i].fold = Fold(x.stations[i].Name)
	}

	// One walk over the trips: modes, weights, the service days, and the
	// chains of trips that share a stop list.
	type listKey struct {
		first *timetable.StopTime
		n     int
	}
	x.next = make([]int32, len(s.Trips))
	last := make(map[listKey]int32)
	first := make([]bool, len(s.Trips)) // the trip is the first of its stop list
	counts := make([]int32, len(x.stations)+1)
	mids := map[gtfs.Day]int64{}
	for i := range s.Trips {
		t := &s.Trips[i]
		x.next[i] = -1
		if len(t.Stops) == 0 {
			continue
		}
		if _, ok := mids[t.Day]; !ok {
			mids[t.Day] = t.Start - int64(t.Stops[0].Dep)
		}
		key := listKey{&t.Stops[0], len(t.Stops)}
		if prev, ok := last[key]; ok {
			x.next[prev] = int32(i)
		} else {
			first[i] = true
		}
		last[key] = int32(i)
		end := len(t.Stops) - 1 // the last stop is an arrival only
		for k, st := range t.Stops {
			n := of[st.Stop]
			x.stations[n].Modes |= 1 << t.Mode
			if k < end {
				x.stations[n].Weight++
				if first[i] && k <= 0xffff {
					counts[n]++
				}
			}
		}
	}
	for d, mid := range mids {
		x.days = append(x.days, serviceDay{d, mid})
	}
	slices.SortFunc(x.days, func(a, b serviceDay) int { return cmp.Compare(a.day, b.day) })

	// A stop in front of a rail station becomes part of it: its modes, its
	// departures and its name for search. The rail station keeps its own id,
	// name and place.
	into := forecourts(x.stations)
	for a, h := range into {
		if int(h) == a {
			continue
		}
		host, part := &x.stations[h], &x.stations[a]
		host.Modes |= part.Modes
		host.Weight += part.Weight
		host.alias = append(host.alias, part.fold)
		counts[h] += counts[a]
	}

	// Busiest first, so a capped list keeps the stations that matter.
	order := make([]int32, 0, len(x.stations))
	for i, h := range into {
		if int(h) == i {
			order = append(order, int32(i))
		}
	}
	slices.SortFunc(order, func(a, b int32) int {
		if c := cmp.Compare(x.stations[b].Weight, x.stations[a].Weight); c != 0 {
			return c
		}
		return cmp.Compare(x.stations[a].ID, x.stations[b].ID)
	})
	sorted := make([]Station, len(order))
	newOf := make([]int32, len(into))
	x.off = make([]int32, len(order)+1)
	for to, from := range order {
		sorted[to] = x.stations[from]
		newOf[from] = int32(to)
		x.off[to+1] = x.off[to] + counts[from]
	}
	for a, h := range into {
		newOf[a] = newOf[h]
	}
	// The id of a merged stop stays known, so an old link finds the station.
	for id, n := range x.byID {
		x.byID[id] = newOf[n]
	}
	x.stations = sorted

	x.memOff = make([]int32, len(order)+1)
	for _, n := range of {
		x.memOff[newOf[n]+1]++
	}
	for i := range order {
		x.memOff[i+1] += x.memOff[i]
	}
	x.mem = make([]int32, len(of))
	at := slices.Clone(x.memOff[:len(order)])
	for _, own := range []bool{true, false} {
		for i, n := range of {
			if (into[n] == n) == own {
				x.mem[at[newOf[n]]] = int32(i)
				at[newOf[n]]++
			}
		}
	}
	for i := range of {
		of[i] = newOf[of[i]]
	}
	x.of = of

	x.deps = make([]depEntry, x.off[len(order)])
	fill := make([]int32, len(order))
	for i := range s.Trips {
		if !first[i] {
			continue
		}
		t := &s.Trips[i]
		for k := 0; k < len(t.Stops)-1 && k <= 0xffff; k++ {
			n := of[t.Stops[k].Stop]
			x.deps[x.off[n]+fill[n]] = depEntry{int32(i), uint16(k)}
			fill[n]++
		}
	}
	for n := range order {
		seg := x.deps[x.off[n]:x.off[n+1]]
		slices.SortFunc(seg, func(a, b depEntry) int {
			if c := cmp.Compare(x.depOf(a), x.depOf(b)); c != 0 {
				return c
			}
			return cmp.Compare(a.trip, b.trip)
		})
	}
	return x
}

// depOf is the entry's departure in seconds from its service-day midnight.
func (x *Stops) depOf(e depEntry) int64 { return int64(x.trips[e.trip].Stops[e.pos].Dep) }

// Len is the number of stations.
func (x *Stops) Len() int { return len(x.stations) }

// Station returns station i; the result must not be modified.
func (x *Stops) Station(i int) *Station { return &x.stations[i] }

// ByID finds a station by its id, or by the id a stop merged into it would
// have had on its own.
func (x *Stops) ByID(id string) (int, bool) {
	i, ok := x.byID[id]
	return int(i), ok
}

// Of returns the station of a snapshot stop (an index into Snapshot.Stops).
func (x *Stops) Of(stop uint32) int { return int(x.of[stop]) }

// Members returns the snapshot stops of a station, its own platforms first;
// the result must not be modified.
func (x *Stops) Members(station int) []int32 {
	return x.mem[x.memOff[station]:x.memOff[station+1]]
}

// InBox returns up to limit stations inside box (edges included) that have
// one of modes, busiest first. truncated says that more were left out.
func (x *Stops) InBox(box Box, modes ModeSet, limit int) (ids []int, truncated bool) {
	if modes == 0 {
		return nil, false
	}
	// A plain scan: the stations of a country are a few tens of thousands,
	// which is tens of microseconds, less than a grid would save.
	for i := range x.stations {
		s := &x.stations[i]
		if s.Modes&modes == 0 || s.Lon < box.MinLon || s.Lon > box.MaxLon || s.Lat < box.MinLat || s.Lat > box.MaxLat {
			continue
		}
		if len(ids) >= limit {
			return ids, true
		}
		ids = append(ids, i)
	}
	return ids, false
}

// Departures returns the scheduled departures of a station with a time in
// [from, to] (unix seconds), earliest first. A trip that ends at the station
// is not a departure.
func (x *Stops) Departures(station int, from, to int64) []Departure {
	seg := x.deps[x.off[station]:x.off[station+1]]
	var out []Departure
	// The entries hold times of day; each service day sees its own window.
	for _, d := range x.days {
		lo, hi := from-d.mid, to-d.mid
		i := sort.Search(len(seg), func(i int) bool { return x.depOf(seg[i]) >= lo })
		for ; i < len(seg); i++ {
			dep := x.depOf(seg[i])
			if dep > hi {
				break
			}
			for ti := seg[i].trip; ti >= 0; ti = x.next[ti] {
				if x.trips[ti].Day == d.day {
					out = append(out, Departure{Trip: int(ti), Pos: int(seg[i].pos), Time: d.mid + dep})
					break
				}
			}
		}
	}
	slices.SortFunc(out, func(a, b Departure) int {
		if c := cmp.Compare(a.Time, b.Time); c != 0 {
			return c
		}
		return cmp.Compare(a.Trip, b.Trip)
	})
	return out
}

// Search returns up to limit stations whose name matches q, best first.
// Case, accents and punctuation do not matter and every word of q must be in
// the name; a station is also found under the names of the stops merged into
// it. A name that starts with q comes before one where the words of q
// start words, which comes before one that only contains them; within each,
// rail stations first, then the busiest.
func (x *Stops) Search(q string, limit int) []int {
	fq := Fold(q)
	if fq == "" || limit <= 0 {
		return nil
	}
	words := strings.Fields(fq)
	type hit struct {
		tier int8
		i    int32
	}
	var hits []hit
	collect := func(rank func(name string) int8) {
		for i := range x.stations {
			tier := rank(x.stations[i].fold)
			for _, a := range x.stations[i].alias {
				if t := rank(a); t >= 0 && (tier < 0 || t < tier) {
					tier = t
				}
			}
			if tier >= 0 {
				hits = append(hits, hit{tier, int32(i)})
			}
		}
	}
	collect(func(name string) int8 { return matchTier(name, fq, words) })
	// Nothing as typed. People write "gare de Lausanne" and "Zürich Hauptbahnhof"
	// where the feed says "Lausanne" and "Zürich HB", and they mistype: try
	// the query without its station words, then with one slip per word.
	if len(hits) == 0 {
		if plain := plainStationWords(words); plain != nil {
			pq := strings.Join(plain, " ")
			collect(func(name string) int8 { return matchTier(name, pq, plain) })
			words = plain
		}
	}
	if len(hits) == 0 {
		collect(func(name string) int8 { return fuzzyTier(name, words) })
	}
	rail := ModeSetOf(gtfs.ModeRail)
	slices.SortFunc(hits, func(a, b hit) int {
		if c := cmp.Compare(a.tier, b.tier); c != 0 {
			return c
		}
		sa, sb := &x.stations[a.i], &x.stations[b.i]
		if c := cmp.Compare(sb.Modes&rail, sa.Modes&rail); c != 0 {
			return c
		}
		return cmp.Compare(a.i, b.i) // stations are stored busiest first
	})
	if len(hits) > limit {
		hits = hits[:limit]
	}
	out := make([]int, len(hits))
	for k, h := range hits {
		out[k] = int(h.i)
	}
	return out
}

// matchTier ranks a folded name against a folded query: 0 the name starts
// with the query, 1 every query word starts a word of the name, 2 every query
// word is somewhere in the name, -1 no match.
func matchTier(name, query string, words []string) int8 {
	if strings.HasPrefix(name, query) {
		return 0
	}
	tier := int8(1)
	for _, w := range words {
		if strings.HasPrefix(name, w) || strings.Contains(name, " "+w) {
			continue
		}
		if !strings.Contains(name, w) {
			return -1
		}
		tier = 2
	}
	return tier
}

// stationFiller holds the folded words people put around a station's name
// that the feed leaves out; stationSame the ones it writes another way.
var (
	stationFiller = map[string]bool{
		"gare": true, "de": true, "du": true, "des": true, "la": true, "le": true, "les": true,
		"bahnhof": true, "bhf": true, "station": true, "stazione": true, "di": true, "arret": true, "haltestelle": true,
	}
	stationSame = map[string]string{"hauptbahnhof": "hb", "hbf": "hb", "saint": "st", "sankt": "st", "sainte": "ste"}
)

// plainStationWords is words without the fillers and with the feed's spellings,
// or nil when that changes nothing or leaves nothing.
func plainStationWords(words []string) []string {
	out := make([]string, 0, len(words))
	changed := false
	for _, w := range words {
		if stationFiller[w] {
			changed = true
			continue
		}
		if s, ok := stationSame[w]; ok {
			w, changed = s, true
		}
		out = append(out, w)
	}
	if !changed || len(out) == 0 {
		return nil
	}
	return out
}

// fuzzyTier is 3 when every query word starts a word of the name give or take
// one slip (a letter missing, added, wrong, or two swapped), -1 otherwise.
// Words under four letters must match as they are, and at least one word must
// be long enough to have been mistyped.
func fuzzyTier(name string, words []string) int8 {
	parts := strings.Fields(name)
	long := false
	for _, w := range words {
		ok := false
		for _, p := range parts {
			if strings.HasPrefix(p, w) || (len(w) >= 4 && nearPrefix(p, w)) {
				ok = true
				break
			}
		}
		if !ok {
			return -1
		}
		long = long || len(w) >= 4
	}
	if !long {
		return -1
	}
	return 3
}

// nearPrefix reports whether w is within one slip of a prefix of p. The
// first letter must be right: a search that forgives it finds far too much.
func nearPrefix(p, w string) bool {
	if p == "" || p[0] != w[0] {
		return false
	}
	for _, n := range [...]int{len(w) - 1, len(w), len(w) + 1} {
		if n >= 1 && n <= len(p) && oneSlip(p[:n], w) {
			return true
		}
	}
	return false
}

// oneSlip reports whether a and b (folded, so one byte per letter) differ by
// at most one insertion, deletion, substitution or swap of neighbours.
func oneSlip(a, b string) bool {
	if len(a) > len(b) {
		a, b = b, a
	}
	if len(b)-len(a) > 1 {
		return false
	}
	i := 0
	for i < len(a) && a[i] == b[i] {
		i++
	}
	if len(a) == len(b) {
		if i == len(a) || a[i+1:] == b[i+1:] {
			return true
		}
		return i+1 < len(a) && a[i] == b[i+1] && a[i+1] == b[i] && a[i+2:] == b[i+2:]
	}
	return a[i:] == b[i+1:]
}

// folds maps the accented letters of the feed's languages (and their
// neighbours') to plain ones. Anything else that is not a letter or a digit
// becomes a space.
var folds = map[rune]string{
	'à': "a", 'á': "a", 'â': "a", 'ã': "a", 'ä': "a", 'å': "a", 'ā': "a", 'ă': "a", 'ą': "a",
	'ç': "c", 'ć': "c", 'č': "c", 'ď': "d", 'đ': "d",
	'è': "e", 'é': "e", 'ê': "e", 'ë': "e", 'ē': "e", 'ė': "e", 'ę': "e", 'ě': "e",
	'ğ': "g", 'ì': "i", 'í': "i", 'î': "i", 'ï': "i", 'ī': "i", 'ı': "i",
	'ł': "l", 'ľ': "l", 'ñ': "n", 'ń': "n", 'ň': "n",
	'ò': "o", 'ó': "o", 'ô': "o", 'õ': "o", 'ö': "o", 'ø': "o", 'ō': "o", 'ő': "o",
	'ř': "r", 'ś': "s", 'š': "s", 'ş': "s", 'ș': "s", 'ť': "t", 'ț': "t",
	'ù': "u", 'ú': "u", 'û': "u", 'ü': "u", 'ū': "u", 'ů': "u", 'ű': "u",
	'ý': "y", 'ÿ': "y", 'ź': "z", 'ż': "z", 'ž': "z",
	'ß': "ss", 'æ': "ae", 'œ': "oe",
}

// Fold lower-cases s, strips accents and turns every run of other characters
// into one space, so "Genève, gare" and "geneve gare" compare equal.
func Fold(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	space := false
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
		case folds[r] != "":
		default:
			space = b.Len() > 0
			continue
		}
		if space {
			b.WriteByte(' ')
			space = false
		}
		if f := folds[r]; f != "" {
			b.WriteString(f)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}
