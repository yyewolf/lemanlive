package index

import (
	"slices"
	"sort"
	"strings"

	"lemanlive/internal/gtfs"
	"lemanlive/internal/timetable"
)

// forecourtMetres is how far from a rail station a stop named after it may
// lie and still be the same place. On the real feed the stops that fit the
// name rule lie within 300 m but for a handful (see the README).
const forecourtMetres = 300

// stationWords are the words that mean "the railway station" in a stop's
// name, in the feed's four languages, folded.
var stationWords = map[string]bool{
	"bahnhof": true, "hauptbahnhof": true, "hbf": true, "hb": true, "bhf": true, "bahnhofplatz": true,
	"gare": true, "stazione": true, "staziun": true, "station": true,
}

// stationPhrases are the station squares, which count as the station word:
// "Sion, place de la Gare" is where the buses stop in front of Sion station.
// A street does not ("rue de la Gare" runs on for a kilometre).
var stationPhrases = strings.NewReplacer(
	" place de la gare ", " gare ",
	" pl de la gare ", " gare ",
	" pl gare ", " gare ",
	" piazza della stazione ", " gare ",
	" piazzale della stazione ", " gare ",
	" piazza stazione ", " gare ",
	" piazzale stazione ", " gare ",
)

// stationTokens splits a folded name into words, a station square as one.
func stationTokens(fold string) []string {
	return strings.Fields(stationPhrases.Replace(" " + fold + " "))
}

// forecourtOf reports whether stop (a folded name) names the stop in front of
// the rail station rail (a folded name).
func forecourtOf(rail, stop string) bool {
	return forecourtTokens(stationTokens(rail), stationTokens(stop))
}

// forecourtTokens holds the naming rule. Either the stop's name is the rail
// station's followed by a station word ("Genève" and "Genève, gare Cornavin",
// "Lugano" and "Lugano, Stazione Nord": what comes after only says which side
// of the station), or the two names are the same once the station words are
// taken out ("Zürich HB" and "Zürich, Bahnhofplatz/HB", "Basel SBB" and
// "Basel, Bahnhof SBB"). A stop named after something else near the station
// ("Zürich, Sihlquai/HB") stays apart.
func forecourtTokens(rail, stop []string) bool {
	if len(rail) == 0 {
		return false
	}
	if len(stop) > len(rail) && stationWords[stop[len(rail)]] && slices.Equal(stop[:len(rail)], rail) {
		return true
	}
	if !slices.ContainsFunc(stop, func(w string) bool { return stationWords[w] }) {
		return false
	}
	i := 0
	for _, w := range stop {
		if stationWords[w] {
			continue
		}
		for i < len(rail) && stationWords[rail[i]] {
			i++
		}
		if i == len(rail) || rail[i] != w {
			return false
		}
		i++
	}
	for i < len(rail) && stationWords[rail[i]] {
		i++
	}
	return i == len(rail) && !allStationWords(rail)
}

func allStationWords(words []string) bool {
	return !slices.ContainsFunc(words, func(w string) bool { return !stationWords[w] })
}

// forecourts finds the stations to merge: nothing in the feed links the tram
// and bus stop in front of a rail station to it (they have different station
// numbers), so a station with no train joins the nearest rail station within
// forecourtMetres whose name it carries (forecourtTokens). The result maps
// each station to the one it becomes part of, itself for most. Modes must be
// set and Lon, Lat be the stations' middles.
func forecourts(stations []Station) []int32 {
	into := make([]int32, len(stations))
	type railStation struct {
		lat, lon float64
		i        int32
		words    []string
	}
	var rails []railStation
	for i := range stations {
		into[i] = int32(i)
		if s := &stations[i]; s.Modes.Has(gtfs.ModeRail) {
			rails = append(rails, railStation{s.Lat, s.Lon, int32(i), stationTokens(s.fold)})
		}
	}
	sort.Slice(rails, func(a, b int) bool { return rails[a].lat < rails[b].lat })
	const latSpan = forecourtMetres / 111_000.0 // a degree of latitude is 111 km and more
	for i := range stations {
		s := &stations[i]
		if s.Modes.Has(gtfs.ModeRail) {
			continue
		}
		words := stationTokens(s.fold)
		if !slices.ContainsFunc(words, func(w string) bool { return stationWords[w] }) {
			continue
		}
		best := float64(forecourtMetres)
		from := sort.Search(len(rails), func(k int) bool { return rails[k].lat >= s.Lat-latSpan })
		for _, r := range rails[from:] {
			if r.lat > s.Lat+latSpan {
				break
			}
			d := timetable.Haversine([2]float64{s.Lon, s.Lat}, [2]float64{r.lon, r.lat})
			if d <= best && forecourtTokens(r.words, words) {
				best, into[i] = d, r.i
			}
		}
	}
	return into
}
