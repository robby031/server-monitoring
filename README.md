# Server Monitoring

A small Go service that pings a list of hosts on a timer, stores every check in SQLite, and serves a web dashboard with latency charts, uptime percentages, heartbeat rows, and a world map.

## Requirements

- Go 1.27 or newer
- ICMP access. Unprivileged ICMP works on most systems; raw ICMP needs root or `CAP_NET_RAW`.

## Run

```sh
go run . -config config.yaml
```

Then open http://localhost:8080. Build a binary with `go build -o server-monitoring .`.

## Architecture

The program is one process with four packages wired together in `main.go`.

```
main.go
  ├── internal/config   load YAML, apply defaults, validate
  ├── internal/store    SQLite schema and queries
  ├── internal/monitor  ping loop and retention purge
  └── internal/web      HTTP API, embedded UI, static assets
```

**main.go** loads the config, opens the database, starts the monitor in a goroutine, and serves HTTP. `SIGINT` or `SIGTERM` cancels the monitor, shuts the server down with a 5 second timeout, and waits for goroutines to finish.

**internal/config** reads the YAML file with unknown fields rejected, fills defaults, and validates the result. Bad durations, duplicate server names, out-of-range coordinates, or `timeout >= interval` stop startup with a clear error.

**internal/store** uses pure-Go SQLite (`modernc.org/sqlite`) in WAL mode with a single connection. Every check writes two rows in one transaction: an append to `checks` and an upsert into `server_status`, so the latest state is a fast lookup. The `checks` table keeps history for charts and uptime stats.

**internal/monitor** starts one goroutine per server. Each tick sends one ICMP echo request through `pro-bing` and writes the result: success with latency in milliseconds, or failure with a truncated error. State transitions are logged once (up, then down) instead of on every tick. A separate goroutine deletes history older than `retention` once per hour.

**internal/web** serves:

- `GET /` the dashboard, embedded in the binary
- `GET /api/dashboard?range=1h|6h|24h|7d` JSON with overview, per-server status, and bucketed series (90 buckets)
- `GET /static/` CSS, JS, and vendored chart/map libraries
- `GET /healthz` plain `ok`

The browser polls the API every 10 seconds and redraws latency and uptime charts, heartbeat strips, and the map. Missing samples render as gaps, not zero, so a briefly unreachable host does not look like 0 ms.

## Configuration

Configuration is a single YAML file, passed with `-config` (default `config.yaml`).

| Field | Default | Notes |
| --- | --- | --- |
| `listen` | `:8080` | HTTP listen address |
| `database` | `monitoring.db` | SQLite path; parent directories are created |
| `interval` | `15s` | Time between checks per server, minimum `1s` |
| `timeout` | `3s` | Per-ping timeout, must be greater than `0` and shorter than `interval` |
| `retention` | `720h` | Delete checks older than this; `0s` keeps history forever |
| `privileged` | `false` | `true` uses raw ICMP and needs root or `CAP_NET_RAW` |
| `hub.name` | `Monitor Hub` | Label for the monitoring location |
| `hub.lat`, `hub.lon` | Jakarta | Map anchor; set both or neither |
| `servers[].name` | host value | Must be unique |
| `servers[].host` | required | IP address or hostname |
| `servers[].lat`, `servers[].lon` | none | Optional map position; set both or neither |

Minimal example:

```yaml
listen: ":8080"
database: "monitoring.db"
interval: 15s
timeout: 3s
retention: 720h
privileged: false

hub:
  name: Monitor Hub (Jakarta)
  lat: -6.2088
  lon: 106.8456

servers:
  - name: Cloudflare DNS
    host: 1.1.1.1
    lat: 37.7749
    lon: -122.4194
  - name: GitHub
    host: github.com
    lat: 37.7825
    lon: -122.3910
```

Servers without coordinates still appear in the tables and charts, but not on the map. Coordinates only affect the map, not the ping itself.

## Data and privacy

The service stores only what it measures: server name, host, timestamp, up/down, latency, and an error string. There is no authentication and no outbound API calls apart from the pings, so bind `listen` to a private interface if the dashboard should not be public.
