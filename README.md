# LemanLive

LemanLive is a Go server and web map that animates public-transport vehicles from timetables. Vehicle positions are estimated from scheduled stop times, adjusted by real-time delays where available. The UI always says "estimated position".

## Run

```
make dev      # go run ./cmd/lemanlive, serves on :8080
make test     # Go tests (and frontend tests once web/package.json exists)
make build    # frontend build, then bin/lemanlive
```

The first start downloads the Swiss GTFS feed (about 280 MB) and builds a snapshot in `cache/`; later starts load the cache. The host needs about 2 GB of RAM during the nightly rebuild. `/healthz` returns 200 once that start-up load is done.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `LEMANLIVE_CACHE` | `./cache` | Downloaded feeds and snapshot cache |
| `LEMANLIVE_FEEDS` | `./feeds.yaml` | Feed list |
| `LEMANLIVE_ADDR` | `:8080` | Listen address |
| `LEMANLIVE_GRAPH` | `./cache/graph.bin` | Track graph from `make graph`; missing means straight lines between stops |
| `OTD_API_KEY` | none | Real-time API key |
| `LEMANLIVE_FAKE_NOW` | none | RFC 3339 instant; the real-time store, hub and API clock start there (tests only) |

Docker: `docker build -t lemanlive .`, then `docker run -p 8080:8080 -v lemanlive-cache:/cache lemanlive`. Pass `OTD_API_KEY` with `-e`.

A `./.env` file with `KEY=VALUE` lines is loaded if present; variables already set in the environment win. Never commit `.env`.

`OTD_API_KEY` is issued at https://api-manager.opentransportdata.swiss/.

## API

- `GET /api/trips?bbox=minLon,minLat,maxLon,maxLat&zoom=12`: trips active in the next 10 minutes
- `GET /api/trips/{id}`: stops and estimated position of one trip
- `GET /api/status`: feeds and real-time state
- `GET /healthz`

## Data

Data: opentransportdata.swiss
