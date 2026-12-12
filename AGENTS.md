# Developer Commands

```bash
# Rust backend
cargo build
cargo build --release
cargo test --workspace     # Requires DB_HOST, DB_NAME, DB_USER, DB_PASSWORD env vars
cargo clippy -- -D warnings
cargo fmt --check

# UI5 frontend (SAP OpenUI5 TypeScript)
cd ui5 && npm install
cd ui5 && npm run build          # Builds TypeScript + assets to ui5/dist/
cd ui5 && npm run build:opt      # Self-contained optimized build
cd ui5 && npm run ts-typecheck   # tsc --noEmit
cd ui5 && npm run lint           # UI5 Linter + ESLint
cd ui5 && npm run lint:strict    # Also fail on ESLint warnings
cd ui5 && npm run format:check   # Check formatting without modifying files
cd ui5 && npm run format         # Format source/configuration (not dist/)
cd ui5 && npm run check          # Type checking + lint + formatting check
cd ui5 && npm run watch          # Watch mode for development
```

# Coding Style

- In Rust, use one imported item per single-line `use` statement; do not group
  imports with braces.
- Prefix external-crate and standard-library imports with `::`, for example
  `use ::actix_web::HttpResponse;` and `use ::std::sync::Arc;`. Use `crate::`,
  `super::`, or `self::` for project-local imports.
- Prefer simple, direct code and keep fixes focused.
- Avoid defensive checks for hypothetical situations, such as repeated
  `isDestroyed()` guards without a concrete lifecycle requirement.
- Add safeguards when an actual requirement or demonstrated failure
  justifies them.

# Architecture

**Regatta information system** for the Heidelberger Regatta-Verband. Reads from a Microsoft SQL Server database managed by the Aquarius regatta management software and serves live race data, schedules, scoring, athlete/club info, and timekeeping via a web UI.

## Workspace Structure

```
regatta-infopoint/
  Cargo.toml        # workspace root (resolver = "3", edition = "2024", rust-version = "1.100")
  rust-toolchain.toml  # pins toolchain to 1.100 (minimal profile + clippy, rustfmt, rust-src, rust-analyzer)
  aquarius/         # Aquarius TCP client library (real-time event streaming from Aquarius)
  db/               # MS-SQL database layer: models, queries, connection pool, cache (library)
  infoportal/       # Main web server / REST API (binary — the deployed service)
  timekeeper/       # Terminal UI tool for live race timekeeping (binary)
  ui5/              # SAP OpenUI5 TypeScript frontend (webapp/ → dist/)
  doc/              # REST API HTTP file (rest_api.http)
  .github/          # CI workflows + Dependabot
  Dockerfile        # Multi-stage build (rust:1.100 builder, ubuntu:26.04 runtime)
  .env              # Local dev environment variables
```

## Crates

### `db` (library)
Core database access layer. All domain models, raw SQL queries (tiberius, no ORM), bb8 connection pool (max 80 / min 30 idle), and stretto in-memory cache (TinyLFU, TTL-based, default 60s). Has `db/review.md`.

Key modules:
- `db/src/aquarius.rs` — `Aquarius` struct: high-level query interface with cache-aside (`compute_if_missing`)
- `db/src/aquarius/model/` — 19 domain model structs (`Regatta`, `Race`, `Heat`, `HeatEntry`, `HeatResult`, `Entry`, `Athlete`, `Crew`, `Club`, `AgeClass`, `BoatClass`, `Block`, `Schedule`, `Score`, `Statistics`, `Notification`, `Referee`, `Filters`, `Problems`), each with `From<&Row>` impl using named column constants
- `db/src/error.rs` — `DbError` enum (`Tiberius`, `Pool`, `CacheMessage`, `CacheDriver`, `Custom`, `NotFound`); `NotFound` maps to HTTP 404 in `infoportal`
- `db/src/tiberius/` — `connection.rs`, `pool.rs` (global pool), `user_pool.rs` (per-user pool for admin writes), `row_column.rs` (typed row deserialization traits)
- `db/src/cache.rs` — `Cache<K,V>` / `Caches` abstraction
- `db/src/timekeeper/` — `Timestamp` (persist start/finish times), `TimeStrip` (database-only regatta access)
- `db/src/timekeeper/timestrip.rs` — `TimeStrip` provides immutable database paging (50 rows) and timestamp-scoped writes without retaining timestamps; the terminal owns and refreshes its displayed page after successful writes
- `db/src/aquarius/flags_scraper.rs` — Scrapes athlete flag images

### `aquarius` (library)
TCP client for the Aquarius native protocol. Provides real-time event streaming (`event.rs`, `messages.rs`, `client.rs`). Consumed by `infoportal` to drive WebSocket push on heat state changes. Has `aquarius/review.md`.

### `infoportal` (binary — main web server)
Actix-Web server. REST API + WebSocket endpoints, static file serving (the UI5 SPA), Swagger UI at `/swagger-ui/`, Prometheus metrics at `/metrics`. Has `infoportal/review.md`.

Key modules:
- `infoportal/src/config.rs` — `Config` singleton via `LazyLock`, all env var config with defaults
- `infoportal/src/auth.rs` — HTTP Basic Auth extraction, per-user pool for write operations
- `infoportal/src/http/server.rs` — HTTP+HTTPS listeners, rustls TLS, rate limiting, actix-session + actix-identity, Prometheus
- `infoportal/src/http/rest_api/` — REST handler modules: `athlete`, `authentication`, `club`, `misc` (scoring/statistics/schedule), `notification`, `race`
- `infoportal/src/http/ws/` — WebSocket handler modules: `monitoring` (metrics), `timekeeping`; shared heartbeat settings and registration live in `infoportal/src/http/ws.rs`
- `infoportal/src/http/mod.rs` — Shared `/api` scope for REST and WebSocket endpoints
- `infoportal/src/http/api_doc.rs` — utoipa OpenAPI aggregation
- `infoportal/build.rs` — embeds git hash + build timestamp via `built` crate

Authentication: `Option<Identity>` on read endpoints; `auth::authenticate` → per-user pool for writes. No middleware — per-handler checks.

### `timekeeper` (binary)
Standalone ratatui TUI for entering race start/finish timestamps at the finish line. Uses the same `db` library. CLI args via clap. Tabs: heats, timestrip, logs. Has `build.rs` (embeds git hash + build timestamp via `built` crate). Has `timekeeper/review.md`.

The app owns a database-only `TimeStrip`; `TimeStripTab` owns the latest 50-row display page plus unconfirmed session captures and preserves selection by timestamp. Input-thread timestamps prevent queued database work from shifting Start/Finish times. Capture/edit/delete operations refresh the page after persistence, and `r` performs a manual refresh; rendering never queries SQL. Failed captures stay visible with a footer warning and can be saved explicitly with `s`; `q` protects pending captures and `Q` discards them and quits.

## Frontend (`ui5/`)
SAP OpenUI5 TypeScript SPA. 18 XML views (App, Launchpad, RacesTable, RaceDetails, HeatsTable, HeatDetails, AthletesTable, AthleteDetails, ClubsTable, ClubDetails, ScoringTable, ScheduleTable, Statistics, Timekeeping, Map, Monitoring, Notifications, Problems) + 10 XML fragments (HeatsTable, HeatsFilterDialog, HeatsSortDialog, RacesFilterDialog, RacesSortDialog, AthletesSortDialog, ClubsTableSortDialog, LoginPopover, TimekeepingAquarius, TimekeepingTimestrip). One TypeScript controller per view. Leaflet 1.9.x for the map view. i18n: German + English.

Build: `@ui5/cli` v4 (ui5.yaml, specVersion 4.0) with `ui5-tooling-modules-task` (npm bundle) and `ui5-tooling-transpile-task` (TS → JS). Built assets committed to `ui5/dist/` and served from Docker.

## Database
MS-SQL Server (Aquarius schema — externally managed, no migrations in this repo). Raw parameterized SQL via tiberius (`@P1`, `@P2`, ...). Column names as `const` strings to reduce typos. Authentication uses SQL Server users; admin ops get a dedicated per-user connection pool.

# REST API

Base URL: `http://localhost:8080` (local), `https://info.regatta-hd.de` (production). Full API reference: `doc/rest_api.http`.

**Public endpoints:**
- `GET /api/active_regatta`
- `GET /api/regattas/{id}/races` · `/heats` · `/clubs` · `/athletes` · `/filters` · `/notifications` · `/scoring` · `/statistics` · `/schedule`
- `GET /api/heats/{id}` · `/races/{id}` · `/athletes/{id}` · `/athletes/{id}/entries`
- `GET /api/regattas/{id}/clubs/{club_id}` · `/clubs/{club_id}/entries`
- `GET /api/regattas/{id}/races/club-conflicts`
- WS `GET /api/monitoring` · `/api/timekeeping`

**Authenticated (HTTP Basic / session):**
- `POST /api/login` · `POST /api/logout` · `GET /api/identity`
- `POST /api/regattas/{id}/notifications` · `PUT /api/notifications/{id}` · `DELETE /api/notifications/{id}` · `POST /api/notifications/{id}/read`

# Configuration (Environment Variables)

| Variable | Default | Required | Description |
|---|---|---|---|
| `DB_HOST` | — | YES | MS-SQL server hostname |
| `DB_PORT` | `1433` | — | MS-SQL port |
| `DB_NAME` | — | YES | Database name |
| `DB_USER` | — | YES | DB username |
| `DB_PASSWORD` | — | YES | DB password |
| `DB_ENCRYPTION` | `false` | — | Enable TLS for DB connection |
| `DB_POOL_MAX_SIZE` | `80` | — | Max pool connections |
| `DB_POOL_MIN_IDLE` | `30` | — | Min idle connections |
| `HTTP_PORT` | `8080` | — | HTTP port |
| `HTTP_WORKERS` | (auto) | — | Number of HTTP workers |
| `HTTPS_PORT` | `8443` | — | HTTPS port |
| `HTTPS_CERT_PATH` | `./ssl/cert.pem` | — | TLS certificate |
| `HTTPS_KEY_PATH` | `./ssl/key.pem` | — | TLS private key |
| `HTTP_RL_MAX_REQUESTS` | `500` | — | Rate limit requests |
| `HTTP_RL_INTERVAL` | `600` | — | Rate limit window (seconds) |
| `ACTIVE_REGATTA_ID` | (auto from DB) | — | Override active regatta |
| `CACHE_TTL` | `60` | — | Cache TTL in seconds (max 3600) |
| `AQUARIUS_HOST` | `aquarius` | — | Aquarius TCP host |
| `AQUARIUS_PORT` | `2048` | — | Aquarius TCP port |
| `AQUARIUS_TIMEOUT` | `500` | — | Aquarius connection timeout (ms) |
| `METRICS_HTTP_PORT` | `9090` | — | Prometheus metrics port |
| `RUST_LOG` | — | — | Tracing filter |

Local `.env` example:
```
DB_HOST=data
DB_NAME=Regatta_2026
DB_USER=<user>
DB_PASSWORD=<password>
RUST_LOG=infoportal=info
```

# CI / Build

Three GitHub Actions workflows:

- **`ci.yaml`** — push/PR to main: `cargo fmt --check` → `cargo clippy -- -D warnings` → `cargo test --workspace` (with Tailscale VPN + DB secrets for integration tests)
- **`build_and_push_docker.yml`** — push to main: builds and pushes `ofterdinger/regatta-infoportal:latest` (linux/amd64) to Docker Hub
- **`coverage.yml`** — push to main: `cargo llvm-cov --workspace --all-features --codecov`, uploads to Codecov

Docker image: multi-stage (`rust:1.100` builder with Node.js 24, `ubuntu:26.04` runtime, non-root UID 1001, ports 8080/8443).

# Rust Toolchain

- Pinned: **1.100** (stable), edition **2024** (`rust-toolchain.toml`, profile `minimal` + clippy, rustfmt, rust-src, rust-analyzer)
- `unsafe_code = "forbid"` and `unsafe_op_in_unsafe_fn = "forbid"` enforced workspace-wide
- All clippy lints set to `warn`
- Release profile: `lto = "fat"`, `codegen-units = 1`

# Key Files

- `Cargo.toml` — workspace root (resolver 3, shared dependencies, workspace lints)
- `ui5/package.json` — UI5 frontend deps and scripts
- `ui5/ui5.yaml` — UI5 Tooling config (specVersion 4.0)
- `.env` — local dev config
- `doc/rest_api.http` — full REST API reference with example requests
- `ssl/cert.pem`, `ssl/key.pem` — local TLS certificates

# Skills

- For repository code reviews, load `review` from `.claude/skills/review/SKILL.md`. It contains the review workflow, project-specific checks, and reporting guidelines.

# MCP Servers

- For UI5 related tasks or questions use MCP `@ui5/mcp-server`
