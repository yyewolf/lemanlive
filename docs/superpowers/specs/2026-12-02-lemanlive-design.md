# LemanLive — design

Date: 2026-12-02
Status: approved by the owner on 2026-12-02 (satellite view added at approval)

## Intent

A live map of public transport across Switzerland and France, in the spirit of
maps.vasile.ch/transit-sbb but better looking, with vehicles drawn in 3D. The
owner lives on the French side of Geneva, so cross-border coverage (Léman
Express, TPG, TAC, SNCF) is the reason it exists; the Geneva basin must look
and work best, and the rest of both countries comes along.

## Goals

- Show every running vehicle of the loaded feeds moving smoothly on a map.
- Positions follow the timetable corrected by real-time delays and
  cancellations where a feed provides them.
- Trains, trams, buses and boats appear as 3D models when zoomed in.
- A frontend good-looking enough to leave open on a second screen.
- Installable as a PWA on phone and desktop.
- One Go binary serves API and frontend.

## Non-goals

- Journey planning, ticketing, accounts, favourites sync.
- True GPS positions (no operator in scope publishes them openly).
- Every French city network at launch (see Coverage).
- Offline vehicle data. Offline shows the app shell and a reconnecting state.

## Anti-goals

- Vehicles that jump, jitter or drive through fields when a better path exists.
- A map that stutters with a whole country in view.
- Presenting interpolated positions as GPS truth: the UI says "estimated
  position" wherever a position is described.

## Decided by the owner

- Backend in Go with Huma v2.
- Coverage: all of Switzerland and all of France (staged, see Coverage).
- 3D vehicles and a very polished frontend.
- PWA.

Everything else below is the designer's call and can be overruled.

## Approaches considered

1. **Server streams positions.** Server computes each vehicle's position every
   second and pushes those in the viewport. Simple client; choppy unless the
   client smooths anyway; bandwidth scales with viewers x vehicles.
2. **Server streams trajectories, browser animates (chosen).** The server sends
   each visible trip's path and stop timings once; the browser interpolates at
   display frame rate; a server-sent event stream pushes only changes. Smooth,
   cheap, scales to thousands of vehicles. The owner did not object when this
   was recommended.
3. **Pre-baked trajectory tiles.** Cheapest to serve, but live delays fit
   poorly. Dropped.

SSE over WebSocket: data flows one way, Huma has an `sse` package, and
`EventSource` reconnects by itself.

## Coverage

Feeds are listed in a config file (`feeds.yaml`): id, static GTFS URL, optional
GTFS-RT trip-updates URL, optional auth header taken from an env var, licence
and attribution text. Adding a network is a config change.

Launch feeds:

| Feed | Static | Real-time |
|------|--------|-----------|
| Switzerland, national (SBB, TPG, Léman Express, CGN, PostBus, all operators) | opentransportdata.swiss GTFS | GTFS-RT trip updates, needs free API key (`OTD_API_KEY`) |
| SNCF TGV / Intercités / TER, national | transport.data.gouv.fr | `proxy.transport.data.gouv.fr/resource/sncf-gtfs-rt-trip-updates`, refreshed every 2 min for trains in the next 60 min |
| TAC Annemasse | transport.data.gouv.fr | trip updates available |
| Other French networks near Geneva the builder finds on transport.data.gouv.fr (Thonon, Pays de Gex, Annecy, Haute-Savoie interurban) | same | when available |

"All of France" for city networks is reached by adding feeds over time, not at
launch. Without `OTD_API_KEY` the Swiss feed runs timetable-only and the UI
shows that real-time is off for it.

Known data problems to design for:

- The SNCF real-time feed references trip and stop ids missing from the static
  feed. Unmatched updates are counted and dropped, never fatal.
- Trips that appear in two feeds (Léman Express, TGV Lyria, TER Lyon–Genève,
  cross-border TPG lines) would be drawn twice. Rule, for every mode: two
  trips from different feeds are the same vehicle when they serve two or more
  common stops (matched by position within 300 m) at the same scheduled
  times. The trip covering more of the journey (longer span between first and
  last stop) is kept whole and the other is dropped, so a train never appears
  or vanishes at the border. Delays come from the kept trip's feed; when that
  feed has none for the trip, delays from the dropped twin are applied at the
  shared stops.
- Whether the Swiss and SNCF feeds ship `shapes.txt` is unverified and
  probably not. The geometry rules below assume they do not.

## Architecture

```
feeds.yaml ─► importer ─► timetable snapshot (memory + disk cache)
                              │
GTFS-RT pollers ─► delay store ┤
                              ▼
                  spatial/time index ─► Huma API ─► browser
                                         ├ GET  /api/trips      (trajectories in view)
                                         ├ GET  /api/stream     (SSE: changes)
                                         ├ GET  /api/trips/{id} (detail panel)
                                         ├ GET  /api/status     (feeds, freshness)
                                         └ GET  /               (embedded frontend)
```

### Importer

- Runs at start and nightly at 03:30 Europe/Zurich; also when a feed's file
  changes (ETag / Last-Modified check hourly).
- Streams the zip, never loads `stop_times.txt` whole. Keeps only trips whose
  service runs yesterday, today or tomorrow (GTFS times run past 24:00).
- Output per trip: feed, ids, route short name, mode, colour, headsign,
  operator, stop list (stop id, arrival and departure seconds from service-day
  midnight), and a path.
- The compiled snapshot is written to a cache directory so a restart is
  seconds, not minutes. A new snapshot replaces the old one atomically; the
  API never serves a half-built one.
- No database. Expected size is a few hundred thousand trips per day, which
  fits in well under 1 GB.

### Geometry

In order of preference per trip:

1. `shapes.txt` from the feed, with stops projected onto it.
2. For rail, tram, metro and funicular without shapes: a path over a track
   graph built from OpenStreetMap (`railway=rail|light_rail|tram|subway|
   funicular|narrow_gauge`), prepared by a separate offline command
   (`cmd/railgraph`) from the Switzerland and France extracts and shipped as a
   data file. Stops are matched to the nearest graph node of the right kind;
   shortest path between consecutive stops, cached per stop pair. If the path
   is more than 3x the straight distance, fall back to step 3 for that pair.
3. Otherwise a straight line between stops. This is the permanent rule for
   boats and cable cars, and the launch rule for buses without shapes (bus
   stops are close together, so the error is small). Snapping buses to roads
   is a possible later project, not part of this design.

The track graph is built before the 3D work (see Build order), because
bending trains and follow mode mean little on straight lines.
Paths are simplified (Douglas-Peucker, about 5 m tolerance) and sent as
encoded polylines with the distance of each stop along the path.

### Position model

Shared definition, implemented in Go (for tests and the detail endpoint) and in
TypeScript (for animation), with the same test vectors:

- Between departure from stop A and arrival at stop B, distance along the path
  follows an ease-in / ease-out curve, so vehicles accelerate and brake rather
  than move at constant speed. Dwelling at a stop holds position.
- Delays shift times. A per-stop delay from real-time data applies from that
  stop on until the next reported stop.
- A trip is on the map from its first departure to its last arrival, delays
  included.

### Real-time

- One poller per feed with a real-time URL. Swiss feed every 30 s (stay inside
  the key's rate limit; the builder checks the current limit), SNCF every 60 s.
- Updates are matched to trips by trip id and start date, turned into per-stop
  delays and cancellation flags, and diffed against the previous state. Only
  the differences go to SSE subscribers.
- A feed that fails or goes stale for 5 minutes is marked stale in
  `/api/status` and in the UI; trips keep running on their last known delays.

### API

- `GET /api/trips?bbox=&zoom=`: trips active between now and now + 10 min whose
  path crosses the box (padded 20 %). Level of detail by zoom: below 9, rail
  only; 9 to 11, plus tram, boat, funicular, cable car; 11 and above,
  everything. Response is gzip JSON: trip id, line, mode, colour, operator,
  headsign, encoded path, stop distances, times, current delays, server time.
- `GET /api/stream?bbox=&zoom=`: SSE with events `delay`, `cancel`,
  `trip` (a trip entering the time window or box), `status`, and `clock`
  every 15 s for clock sync. The client reopens the stream, debounced, when
  the view changes enough to leave the padded box.
- `GET /api/trips/{id}`: full stop list with names, scheduled and expected
  times, for the detail panel.
- `GET /api/status`: per feed, snapshot age, real-time age, counts, attribution.
- Huma generates the OpenAPI document; the frontend's types are generated
  from it.

## Frontend

Vite, TypeScript, Svelte 5 for the UI, MapLibre GL for the map, deck.gl for
vehicles. Built assets are embedded in the Go binary.

### Look

- Dark, low-contrast custom basemap so vehicles carry the colour. Light theme
  follows the system setting.
- Hill shading on flat ground, so the Alps and the Léman basin read as relief
  while vehicles sit exactly on the map. True 3D terrain is left out: vehicle
  layers do not follow terrain height without per-path elevation and tunnel
  handling, and 3D vehicles matter more. It can be revisited later.
- 3D buildings extruded from the basemap at high zoom.
- Tiles from a free, keyless vector source (OpenFreeMap) and an open elevation
  source for the shading; the builder confirms both and their attribution.
- Satellite view (asked for by the owner): a basemap toggle between the dark
  map and aerial imagery, remembered between visits. Imagery from swisstopo
  SWISSIMAGE over Switzerland and IGN Géoplateforme orthophotos over France,
  both open and keyless; the builder confirms endpoints, terms and attribution
  and picks a fallback layer for the area outside both. Labels and rail lines
  are drawn over the imagery; vehicle dots get a dark outline so they stay
  readable. Imagery tiles are cached by the service worker under the same
  bound as map tiles. Built with the 3D step.
- Opening view: the Léman basin, pitched, centred between Geneva and Annemasse.

### Vehicles

| Zoom | Drawing |
|------|---------|
| below 12 | glowing dots coloured by line, sized by mode, short fading trail |
| 12 to 14 | oriented 2D shapes with line number |
| 14 and above | 3D models |

- Models are low-poly and generated in code (no third-party assets to
  license): a train is a chain of cars that each follow the track, so it bends
  through curves; trams likewise; buses and boats are single bodies. Length
  follows mode (and train category where the feed tells: regional shorter than
  long-distance).
- Body colour from the line's colour, with operator defaults (SBB red,
  TPG orange, SNCF/TER and Léman Express liveries approximated by colour only,
  no logos).
- Headlights at night; scene lighting follows the real sun position.

### Interaction

- Click or tap a vehicle: panel with line, destination, operator, delay, next
  stops with scheduled and expected times, and "estimated position" wording.
- Follow mode: the camera rides along with the selected vehicle.
- Filter chips by mode. Search by line or station name is left for later.
- Small status pill: live / timetable-only / reconnecting, opening a sheet
  with per-feed freshness and attributions.
- URL holds the view and selected trip, so a link reopens the same scene.

### PWA

- Web manifest, icons, standalone display, theme colour.
- Service worker precaches the app shell and caches the basemap style, fonts,
  sprites and recently seen tiles (bounded). API and SSE are never cached.
- Offline or disconnected: map stays, vehicles fade out after 60 s without
  server contact, the pill shows reconnecting.

## Operations

- Config by env vars and `feeds.yaml`. `OTD_API_KEY` optional. Cache directory
  configurable.
- Structured logs (`slog`), `/healthz`, graceful shutdown, Dockerfile.
- Attribution for every feed and for map data shown in the UI, as the licences
  require (opentransportdata.swiss, ODbL for SNCF and OSM, Etalab for TAC).
- No deployment target is chosen; it runs locally with `go run` and from the
  container.
- Audience (assumed, to be confirmed by the owner): a personal instance,
  shared with friends at most, tens of simultaneous viewers. No rate limiting,
  load testing or self-hosted tiles. A public site would add those and a check
  of the data and tile providers' terms.

## Testing

- Go: table tests for the position model, calendar and past-midnight handling,
  real-time matching and diffing, duplicate-trip rule; importer tests against
  a small fixture feed checked into the repo; API tests through Huma's test
  helper.
- TypeScript: the position model against the same vectors as Go.
- One browser smoke test: the page loads, the map renders, vehicles appear
  from a fixture-backed server.

## Build order

Each step ends with something that runs.

1. Importer, snapshot, position model, `/api/trips`, on the Swiss feed.
2. Map with dots moving, Léman basin first; SSE and Swiss real-time.
3. OSM track graph for rail and trams without shapes.
4. SNCF and TAC feeds, duplicate rule, status endpoint and pill.
5. 3D models, detail panel, follow mode, lighting.
6. PWA. This is "launch".
7. More French feeds.

## Left to the builder

Package layout, exact JSON field names, index structure, gzip vs other
encodings, deck.gl layer choices, model proportions, exact zoom thresholds
after seeing it run, and CI.
