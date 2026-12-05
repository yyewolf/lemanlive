# LemanLive

LemanLive is a Go server and web map that animates public-transport vehicles from timetables. Vehicle positions are estimated from scheduled stop times, adjusted by real-time delays where available. The UI always says "estimated position".

## Run

```
make dev      # go run ./cmd/lemanlive, serves on :8080
make test     # Go tests (and frontend tests once web/package.json exists)
make build    # frontend build, then bin/lemanlive
```

The first start downloads the Swiss GTFS feed (about 280 MB) and builds a snapshot in `cache/`; later starts load the cache. The host needs about 2.8 GB of RAM during a rebuild with the track graph (2.2 GB measured as the peak resident size of the whole server with the earlier, smaller graph, plus about 0.6 GB for the roads it holds now); set `GOMEMLIMIT` on smaller hosts. `/healthz` returns 200 once that start-up load is done.

## Install

LemanLive is a PWA: "Install" or "Add to Home Screen" in a browser puts it on a phone or desktop. A service worker keeps the app shell, the map style and the tiles already viewed (bounded: about 3000 tiles), so with no network the app still opens, to the map you saw, with the status "Reconnecting…" and the vehicles faded out after 60 s. Nothing live works offline: trips, delays and the stream always come from the server and are never cached, and tiles not seen before stay blank. The worker is only built into production builds. After a new deploy the next visit loads the new shell.

## Your position

Opened plainly (no view, trip, stop or route in the URL: a first visit, or the installed app), LemanLive asks the browser for your position and, when it answers, centres the map there at zoom 14. It does not move the map if you moved it or selected something first, or if you are outside Switzerland and its neighbours (longitude 5.5 to 11, latitude 45.3 to 48.3). A refusal or a failure leaves the default view, without a message. Opened from a link, the map stays where the link put it and the browser is never made to prompt: the position is only read if the permission is already granted.

Once known, the position is a blue dot with an accuracy circle. It follows the device (`watchPosition` without high accuracy, stopped while the page is hidden). The sight button beside the zoom buttons goes back to it at any time, asking first if needed; it does not lock the map there. Its tooltip says why when there is no position: browsers only share it on https or localhost, and the first request is tried a second time with low accuracy for computers without GPS.

The same position is where "Route here" starts from, unless you chose a start on the map. It is never sent to the server except as the `from` of a route you ask for, and never written to the URL: a route's `from=` is only written for a start chosen on the map. The map view in the URL (`map=`) is the view you see, so a link copied right after the app centred on you does point there.

The icons in `web/public/` are rendered from `web/public/icon.svg`; after editing it, run `pnpm -C web icons` and commit the PNGs.

## Development

Frontend checks run from `web/`: `pnpm -C web test` (unit), `pnpm -C web check` (types), `pnpm -C web e2e` (Playwright, offline, against a fixture feed). A plain `e2e` run writes nothing outside Playwright's own output directory. Two environment variables switch on extra runs:

- `E2E_SHOTS=1` also saves screenshots for review under `cache/screenshots/` (`E2E_SHOT_PREFIX` names the set in `smoke.spec.ts`).
- `E2E_PERF=1` runs the 300-vehicle performance measurement.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `LEMANLIVE_CACHE` | `./cache` | Downloaded feeds and snapshot cache |
| `LEMANLIVE_FEEDS` | `./feeds.yaml` | Feed list |
| `LEMANLIVE_ADDR` | `:8080` | Listen address |
| `LEMANLIVE_GRAPH` | `./cache/graph.bin` | Track graph from `make graph`; missing means straight lines between stops |
| `LEMANLIVE_GRAPH_URL` | the `graph-v<format>` release of this repository | Where `update-graph` downloads the graph |
| `OTD_API_KEY` | none | Real-time API key |
| `OTD_FORMATION_KEY` | none | Train Formation Service key; without it trains keep their category default size and `/api/trips/{id}/formation` answers 404 |
| `LEMANLIVE_FAKE_NOW` | none | RFC 3339 instant; the real-time store, hub and API clock start there (tests only) |

Docker: `docker build -t lemanlive .`, then `docker run -p 8080:8080 -v lemanlive-cache:/cache lemanlive`. Pass `OTD_API_KEY` with `-e`.

A `./.env` file with `KEY=VALUE` lines is loaded if present; variables already set in the environment win. Never commit `.env`.

`OTD_API_KEY` is issued at https://api-manager.opentransportdata.swiss/.

## API

- `GET /api/trips?bbox=minLon,minLat,maxLon,maxLat&zoom=12`: trips active in the next 10 minutes
- `GET /api/trips/{id}`: stops and estimated position of one trip
- `GET /api/trips/{id}/formation`: the cars of a Swiss train on its current leg (404 without `OTD_FORMATION_KEY` or data, 503 with `Retry-After: 60` when the service cannot be asked). The cars come in the service's physical order, so the strip may be reversed relative to the direction of travel. `validUntil` says when the set of cars changes at a later stop.
- `GET /api/stops?bbox=minLon,minLat,maxLon,maxLat&zoom=12`: the stations in the box, busiest first: `{stops: [{id, name, lon, lat, modes}], truncated}`. What is listed depends on the zoom: nothing below 8, rail stations from 8, tram, metro, boat, funicular and cable car stops from 11, bus stops from 13; at most 1,500 (`truncated` says more were left out). The box is taken as given, not widened.
- `GET /api/stops/{id}`: one station (also by the id of a stop merged into it, see Stops) and its next departures: `{id, name, lon, lat, modes, now, departures: [{trip, line, category, mode, color, headsign, operator, platform, time, delay, realtime, cancelled}]}`. At most 20, leaving within 4 hours, ordered by expected departure (`time` is scheduled, `delay` the seconds to add when `realtime` is true). A late trip stays until it leaves (looked for up to an hour back); a cancelled one stays, marked. 404 for an unknown id.
- `GET /api/stops/search?q=geneve&limit=10`: stations by name, best first: `{stops: [...]}`. Case, accents and punctuation do not matter; every word of `q` must be in the name. A name that starts with `q` comes first, then names where its words start words, then the rest; within each, rail stations, then the busiest. `limit` is 1 to 20.
- `GET /api/journeys?from=46.2102,6.1424&to=<stop id>&at=<RFC 3339, default now>`: the journey that reaches the stop earliest from a coordinate (walk to a stop, ride, change), then two later departures. Planned on the timetable; each ride carries its current delay, and cancelled trips are avoided. `journeys` is empty when nothing arrives within 24 hours; 404 for an unknown stop, 422 when no stop lies within 4 km of the origin. The planner's index adds about 17 MiB of memory and 0.4 s to a snapshot load; a query takes about 30 ms per journey returned.
- `GET /api/status`: feeds and real-time state
- `GET /healthz`

## Movement

No feed gives vehicle positions: a vehicle is drawn where its stop times, with the delays of each stop applied, say it should be. Those times are whole minutes and most stops have no dwell (arrival equals departure), so the drawn movement is made drivable first (`Motion` in `internal/position`, `motion` in `web/src/lib/position.ts`: the two are the same and share the test vectors in `testdata/`; change both together):

- Each leg gets at least the time its mode needs to drive it. Two stops in the same minute take time from the legs around them, moving the stops in between as little as possible; the first departure and the last arrival stay. A trip that cannot be driven in its time at all is left as published.
- A stop with less dwell than its mode's (rail 20 s, tram and metro 15 s, bus 12 s) gets the difference by arriving earlier, from the time the leg into it can spare and at most 15 % of it.
- Between stops a vehicle speeds up, cruises and brakes at its mode's rate (bus, tram and metro 1 m/s², rail 0.5 m/s²).

On 442 Geneva bus trips of the timetable alone, 4.8 % of legs had no time at all (the bus jumped a stop); none has after this, 12 % of departures are drawn at another time than published (at most 63 s) and 85 % of stops have a dwell. Panels and departure boards always show the published times.

## Stops

GTFS has one stop per platform; the API and the map show stations. Platforms are grouped by their Didok number (the Swiss feed has one, and it stays the same from one timetable version to the next, so links to a stop keep working), else by `parent_station`, else a stop stands alone. A station sits at the middle of its platforms and has the modes of the trips that call there. Ids are not prefixed with the feed: two feeds without Didok numbers that used the same stop id would share a station.

Nothing in the data links a rail station to the tram and bus stop in front of it: "Genève" and "Genève, gare Cornavin" have different numbers. They are merged by name and distance (`internal/index/forecourt.go`). A station with no train joins the nearest rail station within 300 m when its name is the rail station's followed by a word for station (gare, Bahnhof, Hauptbahnhof, HB, Hbf, Bhf, Bahnhofplatz, stazione, staziun, station, or a station square such as "place de la Gare" and "Piazza Stazione"; case and accents do not matter), whatever comes after ("Lugano, Stazione Nord"), or when the two names are the same once those words are taken out ("Zürich, Bahnhofplatz/HB" and "Zürich HB", "Basel, Bahnhof SBB" and "Basel SBB"). The merged station keeps the rail station's id, name and place, has the modes and departures of both, and is found in search under either name; the merged stop's own id still resolves to it (`/api/stops/{id}`, `stop=<id>`, and `to=` of a journey, which then ends at any of the station's stops). On the Swiss feed 978 stops join 898 rail stations. What the rule leaves apart on purpose: streets and junctions named after the station ("rue de la Gare", "Abzw. Bahnhof"), and stops named after something else next to it ("Zürich, Sihlquai/HB", "Zug, Metalli/Bahnhof"). What it misses: stops whose town is written differently from the rail station ("Ittigen, Bahnhof" by "Ittigen bei Bern", "Basel, Badischer Bahnhof" by "Basel Bad Bf") and a handful just beyond 300 m ("Fribourg/Freiburg, gare/Tivoli" at 312 m).

The departures are indexed once per snapshot, by station and time of day. Trips of the same GTFS trip on different days share one stop list, so the index holds one 8-byte entry per stop of a distinct list, not per trip. For the Swiss feed (62,000 platforms, 31,600 stations, 657,000 trips, 4.8 million entries) it is built in 0.8 s and holds 45 MiB (budget in `TestStopsReal`: 64 MiB). A board is read from it in well under a millisecond; a name search walks every station, about 3 ms.

On the map the stops are quiet markers under the vehicles, with names where there is room: rail stations from zoom 8 (names from 10), tram-sized stops from 11 (names from 13.5), bus stops from 13 (names from 15.5). The thresholds for markers are the server's (`StopModesForZoom` in `internal/index/stops.go` and `STOP_ZOOM` in `web/src/lib/stops.ts`: change both together). The selected stop is kept in the URL as `stop=<id>`, in place of `trip=`.

The Search button (top left; under the status line on a phone) or the `/` key opens a field that lists stations by name as you type, with their modes. Up and Down move through the results, Enter opens the stop and moves the map to it (pressed before the answer has come, it takes the first result), Shift+Enter or a result's Route button plans a journey there, Escape closes the search.

## Map

The base map is OpenFreeMap (OpenStreetMap data). The Aerial button switches to imagery, remembered between visits: swisstopo SWISSIMAGE (© swisstopo) everywhere, sharp in Switzerland and coarse elsewhere, with IGN orthophotos (© IGN, Géoplateforme) over France. Both are keyless and the browser fetches them directly; the credits show in the attribution while Aerial is on.

The Relief button makes the map a surface: the ground takes its height from [Mapterhorn](https://mapterhorn.com)'s elevation tiles (keyless, built from the swisstopo and IGN surveys around the lake, © Mapterhorn in the attribution), and on the dark map the slopes are shaded. It is on by default and the choice is remembered; a flat map fetches no elevation. Stops, buses and boats are drawn at the height of the ground under them. Trains, metros, trams and funiculars run on the track: near the view its height is the ground under the track graph smoothed along the tracks, through junctions too (one height per stretch of track, whatever trip runs on it), and elsewhere the track's height smoothed along each trip's path (over 600 m either side for a main line, 250 m for a metro, 100 m for a tram), so it is laid nearly flat, cut under crests and raised over hollows, and the cars barely tilt; at the closest zoom every track around the view is drawn, whether a train is on it or not (from the track graph, served by `/api/tracks`), as it is built: two steel rails a gauge apart (standard gauge, metre gauge for trams and funiculars), polished on the head and rusty on the foot, on concrete sleepers (timber for trams and funiculars) every 60 cm, on a bed of crushed-stone ballast with darker shoulders. It dims with the daylight like the cars. A car or a stretch of track more than a few metres under the ground is drawn faint. In tunnels and on bridges (OpenStreetMap's `tunnel=*` and `bridge=*` on the ways the path follows) the track runs straight from one end to the other before it is smoothed, and a car in a tunnel is drawn faint, seen through the hill; a graph of format 1, which has no tunnels or bridges, draws every vehicle on the surface. A mountain in front of a vehicle does not hide it: the vehicles are drawn over the map, not in it.

## Track and road geometry

Vehicles follow tracks and roads when a graph built from OpenStreetMap is available. Trains, trams and the like run on the railway ways of their kind. A bus is routed over the roads that OpenStreetMap bus route relations run on; where that fails (a stop no relation passes, or relations that do not join up) the leg is routed again over every road a bus can drive on (motorway down to residential, and service roads tagged for buses). Without it they move in straight lines between stops; the server starts and works either way.

A prebuilt graph is published every Monday on the release `graph-v<format>` (`graph-v2` today; format 2 adds tunnels and bridges, and a format 1 file still loads without them), built by `.github/workflows/graph.yml` from the two extracts below. To fetch it:

```
make update-graph                       # or: lemanlive update-graph
docker run --rm -v lemanlive-cache:/cache ghcr.io/yyewolf/lemanlive update-graph
```

`update-graph` downloads the graph of the format this build reads to `LEMANLIVE_GRAPH`, checks it against the published SHA-256 and its header, and swaps it in with one rename; when the file is already the published one it downloads nothing. Restart the server afterwards. Run it from cron (or a Kubernetes CronJob before a rollout) to stay current. `LEMANLIVE_GRAPH_URL` points it at a mirror (the checksum is read from the same URL plus `.sha256`). Its provenance can be checked with `gh attestation verify cache/graph.bin --repo yyewolf/lemanlive`.

To build it yourself, download the extracts (Switzerland is about 553 MB, Rhône-Alpes about 535 MB, which covers the Geneva and Annemasse area):

```
curl -LO https://download.geofabrik.de/europe/switzerland-latest.osm.pbf
curl -LO https://download.geofabrik.de/europe/france/rhone-alpes-latest.osm.pbf
make graph PBF="switzerland-latest.osm.pbf rhone-alpes-latest.osm.pbf"
```

The graph is written to `./cache/graph.bin`, or to `LEMANLIVE_GRAPH` if set. After `make graph`, restart the server for the new graph to be used; it then re-routes automatically.

Measured with the two extracts above on a 12-core machine:

- Graph build: about 35 s, about 1.4 GB of RAM, a 161 MB file (9.5 million nodes, 18.3 million edges; about three quarters of them are the roads outside bus relations).
- Graph load at server start: about 4 s; the loaded graph holds about 400 MiB.
- Timetable rebuild of the Swiss feed (about 650,000 trips over three days): 13 to 23 s without the graph and 17 to 33 s with it. Routing every trip takes 6 to 11 s on two workers.
- Memory: the whole server peaked at 2.1 GiB resident (`VmHWM`) over a start with no snapshot cache, a full routed rebuild and the cache write, with routing on two workers. In the real-feed test the peak heap of a routed rebuild was about 700 MiB above the same rebuild without routing (budget: 800 MiB), most of it the graph itself; the resident growth is larger, about 1.3 GiB, because the Go runtime keeps freed pages. The 2.1 GiB figure was measured before the graph held the roads outside bus relations (it was 42 MB then); expect about 0.6 GiB more. Before routing was limited to two workers the server peaked at 3.2 GB.
- Quality: about 98.4 % of rail legs between Swiss stops follow track (71 % of all rail legs, because legs abroad outside the Rhône-Alpes extract stay straight lines), and about 97.8 % of bus legs between Swiss stops follow a road (78.5 % of all bus legs; 92.8 % and 74 % over bus-relation roads alone). Rail routes never turn by more than 120 degrees at a junction and never reverse between two stops; a leg that would need either stays a straight line.
- Payload: a `/api/trips` response for the Geneva view (`bbox=6.0,46.15,6.3,46.3&zoom=12`, 08:00, about 1,400 trips, 353 distinct paths) is about 287 KB gzipped (1.1 MB raw), down from about 740 KB (1.85 MB raw); the 400 KB target is met. A zoom-13 window over central Geneva went from 533 KB to 198 KB gzipped. Each distinct encoded path is sent once in `paths` and a trip names it with `pathRef` (a list response has no inline `path`; SSE `trip` events and `GET /api/trips/{id}` keep it inline). Stop distances are whole metres (at most 0.5 m off). Decoding the response on the client takes about 25 ms instead of 59 ms, because each distinct path is decoded once and its geometry is shared.
- `GET /api/status` lists, per feed, `geometry`: leg counts by routing outcome (`routed`, `traced` for a leg routed on its line's published trace, `no_match`, `no_path`, `too_long`, `straight_mode`) and the number of distinct `paths`.

Use the full France extract (5.1 GB) only once French feeds are added.

### Published line traces

The router picks a plausible street, not always the one the line takes: a bus is kept to the roads of bus route relations first, so between two far stops it may follow another line's roads. Where an operator publishes where its lines drive, a feed can name that source under `traces` in `feeds.yaml`:

```yaml
    traces:
      - url: "https://vector.sitg.ge.ch/arcgis/rest/services/TPG_LIGNES/FeatureServer/0/query?where=1%3D1&outFields=LIGNE&outSR=4326&geometryPrecision=6&f=geojson"
        operator: Transports Publics Genevois   # agency_name of the trips
        line_property: LIGNE                    # feature property holding the route_short_name
        attribution: "Line traces: SITG"
```

The source is a GeoJSON FeatureCollection of LineString or MultiLineString features in WGS 84 (a URL or a local file); the features of a line may come in any number, order and direction. The one configured is the tpg network from the canton of Geneva's open data (SITG), which needs no key. Line names are compared without case or leading zeros ("02" is line 2).

The trace is not drawn: it selects the roads or tracks of the graph within 10 m of it, and a leg of that line is first routed over those alone, any road for a bus. So the path keeps the graph's geometry, one-way streets and carriageways. A leg the trace cannot route (a gap in it, a stop it does not pass, a diversion in the timetable) is routed like any other. Without a graph the traces are not used.

Measured on the Geneva view (72 tpg lines, 161 distinct paths, 1,800 km): 5,870 legs of the feed are routed on a trace, and the length where a path ran more than 20 m from its line's trace between two stops that are on it fell from 28.7 km to 6.4 km. Line 84 from Plan-les-Ouates to Viry took other lines' roads over 53 % of its length; it now follows its own. What is left is mostly where the timetable's stops are not on the trace at all (lines 10, 17 and 51 on the day measured).

The file is kept in the cache directory (`<feed>.traces-<n>.geojson`) and fetched again when a rebuild finds it older than 7 days. If the source cannot be fetched the copy is used; without one the lines are routed as before, with a warning in the log. The attribution is added to the feed's while the traces are in use. Adding, removing or changing a source rebuilds the paths at the next start.

The server reads the graph once at start and applies it while it rebuilds the timetable snapshot. After building or replacing the graph, restart the server. It notices that the cached snapshot was routed with a different graph (or none), serves that snapshot at once and re-routes in the background; the new routes appear when that rebuild finishes. Later rebuilds (daily at 03:30 Zurich, or when a feed changes) use the graph too. A graph with another format version is ignored with a warning: rebuild it with `make graph`.

In Docker the graph is expected at `/cache/graph.bin` on the `/cache` volume. The image does not build it; put the file in the volume (`update-graph` above puts the prebuilt one there).

## Releases and CI

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: Go vet, race tests and lint (golangci-lint, new issues only), the web type check, unit tests and build, the Playwright suite, and a two-platform Docker build. CodeQL, OpenSSF Scorecard and a dependency review run beside it; Dependabot updates Go modules, web packages, actions and the Docker base images weekly. Actions and base images are pinned by digest.

Push a tag to release: `git tag v0.1.0 && git push origin v0.1.0`. The release runs CI again, then:

- GoReleaser builds `lemanlive` (web map embedded) and `railgraph` for Linux, macOS and Windows on amd64 and arm64, with checksums, an SPDX SBOM per archive, and a changelog grouped by conventional-commit type.
- The image `ghcr.io/yyewolf/lemanlive:<version>` is built for linux/amd64 and linux/arm64 with BuildKit SBOM and provenance, then signed with cosign (keyless).
- Both get SLSA build provenance from GitHub, made inside reusable workflows (SLSA Build L3). Verify:

```
gh attestation verify lemanlive_0.1.0_linux_amd64.tar.gz --repo yyewolf/lemanlive \
  --signer-workflow yyewolf/lemanlive/.github/workflows/release-binaries.yml
gh attestation verify oci://ghcr.io/yyewolf/lemanlive:0.1.0 --repo yyewolf/lemanlive \
  --signer-workflow yyewolf/lemanlive/.github/workflows/release-image.yml
cosign verify ghcr.io/yyewolf/lemanlive:0.1.0 \
  --certificate-identity-regexp '^https://github.com/yyewolf/lemanlive/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## Data


Data: opentransportdata.swiss

Map data © OpenStreetMap contributors, ODbL: https://www.openstreetmap.org/copyright
