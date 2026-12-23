# Project

Regatta information and timekeeping system for the Heidelberger Regatta-Verband.
Rust **1.100.1** (pinned in `rust-toolchain.toml`, edition 2024), Node.js **24**,
OpenUI5 **1.154.1**, TypeScript 6, UI5 CLI 4.

- `aquarius/`: TCP client for live Aquarius events and open heat lists.
- `db/`: SQL Server domain models, raw parameterized queries, connection pools, cache, and timekeeping persistence.
- `infoportal/`: Actix-Web server with REST/WebSocket APIs and static frontend.
- `timekeeper/`: ratatui terminal app; configuration uses CLI arguments, not Infoportal's `.env`.
- `ui5/`: frontend sources in `webapp/`; generated assets in ignored `dist/`.

The Aquarius database schema is externally managed; there are no migrations or ORM.
Use parameterized SQL (`@P1`, `@P2`, ...) and named column constants. Pool defaults:
80 maximum / 30 idle; cache TTL: 60 seconds. `DbError::NotFound` maps to HTTP 404.
Workspace lints forbid unsafe Rust; release builds use fat LTO and one codegen unit.

# Key files

- `db/src/aquarius.rs`, `db/src/aquarius/model/`: cached query interface, domain models, and SQL.
- `db/src/tiberius/pool.rs`, `db/src/tiberius/user_pool.rs`: shared and per-user pools; concurrent sessions share reference-counted user pools.
- `db/src/cache.rs`, `db/src/error.rs`: cache behavior and database error mapping.
- `db/src/timekeeper/timestrip.rs`, `db/src/timekeeper/timestamp.rs`: database paging and timestamp-scoped writes.
- `aquarius/src/client.rs`, `aquarius/src/messages.rs`, `aquarius/src/event.rs`: TCP protocol, payloads, and live events.
- `infoportal/src/config.rs`, `infoportal/src/auth.rs`: environment settings, SQL-user authentication, and scope mapping.
- `infoportal/src/http/server.rs`, `infoportal/src/http/mod.rs`: HTTP/TLS/session middleware, static files, and shared API scope.
- `infoportal/src/http/rest_api/`, `infoportal/src/http/api_doc.rs`: REST handlers and OpenAPI registration.
- `infoportal/src/http/ws/`, `infoportal/src/http/ws.rs`: monitoring/timekeeping actors and shared heartbeat settings.
- `timekeeper/src/app/mod.rs`, `timekeeper/src/app/timestrip_tab.rs`: terminal input/persistence and displayed-page ownership.
- `ui5/webapp/Component.ts`: model registration, i18n/bootstrap, and routing initialization.
- `ui5/webapp/controller/Base.controller.ts`, `ui5/webapp/controller/BaseTable.controller.ts`: shared refresh, navigation, filtering, and dialogs.
- `ui5/webapp/controller/`: `Timekeeping`, `Monitoring`, and `Notifications` controllers own stateful/live features.
- `ui5/webapp/model/`: generated contracts, formatter, and model/event/route constants; `ui5/webapp/view/`: XML views/fragments.
- `ui5/webapp/control/DynamicPageContent.ts`, `ui5/webapp/css/style.css`: scroll-delegate integration and scoped styling.
- `ui5/scripts/generate-types.mjs`, `ui5/test/`: contract generation and frontend regression tests.

# Commands

```bash
# Repository root
cargo build
cargo build --release
cargo fmt --check
cargo clippy -- -D warnings
cargo test --workspace      # Requires a reachable DB and DB_HOST/DB_NAME/DB_USER/DB_PASSWORD
cargo doc --workspace --all-features --no-deps --document-private-items --locked
cargo run -p infoportal     # Build the UI first; reads root .env
cargo run -p timekeeper -- --help

# From ui5/
npm ci
npm run build              # Generate contracts, type-check, build dist/
npm run watch              # onchange: initial build, one queued build at a time
npm run check              # TypeScript + UI5/ESLint + formatting
npm run lint:strict        # Also reject lint warnings
npm run generate:types
npm run check:types        # Verify committed contracts without modifying them
npm run test:async
npm run test:types
```

Plain `cargo build` does not generate frontend contracts or assets. Frontend tests
use isolated stubs, not a live browser/backend. More commands: [ui5/README.md](ui5/README.md).

## Validation by change type

- Rust: formatting, Clippy, rustdoc, and relevant tests; workspace integration tests need SQL Server.
  If database connectivity is unavailable, report which tests were not run rather than claiming full validation.
- Frontend: `npm run check`, `npm run lint:strict`, both test scripts, and the normal `npm run build`.
  Use complete generated-type fixtures; verify visual/responsive changes in a browser separately.
- Communication contracts: update Rust first, regenerate types, then run `npm run check:types` and frontend checks.
- Documentation-only changes: check formatting, links, commands, and consistency with source; no server startup is needed.
- Before finishing, inspect `git diff --check` and the diff; preserve unrelated staged/unstaged user changes.

# Conventions

- Keep changes simple and focused. Add defensive checks only for actual requirements
  or demonstrated failures, not hypothetical lifecycle problems.
- Rust imports: one item per single-line `use`, no grouped braces; prefix external/std
  imports with `::`, and local imports with `crate::`, `super::`, or `self::`.
- Preserve documentation, including argument/return descriptions; fully document new methods/functions.
- Import generated domain/communication types directly with `import type`. Do not edit
  `ui5/webapp/model/generated/`, duplicate its contracts, or widen formatter inputs for incomplete test fixtures.
- Keep XML-bound handlers and formatter APIs public; TypeScript does not check XML references.
- Keep pure `model/Filters.ts` separate from `controller/FilterCategory.ts` UI controls;
  race/heat filter categories remain explicit with view-specific paths and order.
- Reuse `Base.controller.ts` / `BaseTable.controller.ts`, native `Controller.loadFragment`,
  and shared `ModelNames`, `EventBus`, and `Routes` constants. Navigation state stays separate from backend objects.

# Frontend and timekeeping

- `ui5/scripts/generate-types.mjs` synchronizes committed `ts-rs` contracts using locked
  `export_bindings` tests (no live DB needed). Both frontend builds generate types first;
  watch ignores generated contracts, directory events, and macOS metadata to avoid rebuild loops.
- German/English i18n loads before routing. Responsive table settings are independent;
  pull-to-refresh follows touch capability and reuses DynamicPage's existing scroll delegate.
- Fixed display widths use the one-way `columnWidths` model (`COLUMN_WIDTHS` in `Component.ts`);
  editable/multi-bib and other descriptive columns keep context-specific sizes. Width changes affect pop-in breakpoints.
- `ObjectIdentifier` table cells use a scoped `0.125rem` title/description gap;
  detail crews remain visible on phones. Preserve cancellation styling via row `CustomData`.
- Notification writes await completion and prevent duplicate Save requests. Polling/sockets
  follow view visibility and release their own resources on cleanup.
- Browser timekeeping uses cursor-paged 50-row database pages and regatta-scoped
  `sessionStorage` for original pending captures. Never replay automatically or discard them
  before persisted acknowledgement. Retries are explicit; heat/bib edits and deletes wait for confirmation.
- Preserve original timestamp strings and sub-millisecond precision in cursors/comparisons;
  correlate page replies so stale reads cannot undo confirmed captures, edits, or deletions.
- Start choices use seeded heats; Finish choices use started heats. Track Aquarius status independently of WebSocket status.
- Terminal captures use input-thread timestamps; rendering never queries SQL. Refresh after writes; failed captures remain available
  for `s` to save. `q` protects pending captures; `Q` explicitly discards them.

# Server and configuration

- Config/defaults: `infoportal/src/config.rs`; root `.env` is ignored. Never commit credentials or production private keys.
  Required: `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`.

| Variables                                            | Defaults / notes                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------- |
| `DB_PORT`, `DB_ENCRYPTION`                           | 1433, false                                                           |
| `DB_POOL_MAX_SIZE`, `DB_POOL_MIN_IDLE`               | 80, 30                                                                |
| `DB_CONNECTION_TIMEOUT`                              | 10 seconds; must be greater than zero; TCP connection + SQL handshake |
| `CACHE_TTL`, `ACTIVE_REGATTA_ID`                     | 60 seconds (valid 1–3600); regatta auto-selected unless overridden    |
| `HTTP_PORT`, `HTTPS_PORT`, `HTTP_WORKERS`            | 8080, 8443, automatic workers                                         |
| `HTTP_RL_MAX_REQUESTS`, `HTTP_RL_INTERVAL`           | 500 requests per 600 seconds                                          |
| `AQUARIUS_HOST`, `AQUARIUS_PORT`, `AQUARIUS_TIMEOUT` | aquarius, 2048, 500 ms                                                |
| `METRICS_HTTP_PORT`, `RUST_LOG`                      | Separate metrics listener 9090 (trusted network only); tracing filter |

- Frontend `/infoportal/`, experimental v2 `/infoportal2/`; `/` redirects to the frontend.
  API scope `/api`; reference `/swagger-ui/`, `/api-docs/openapi.json`, and [docs/rest_api.http](docs/rest_api.http).
- Login posts JSON credentials to `/api/login`, authenticates a SQL Server user, and creates
  a per-user pool/session. Use HTTPS: cookies are Secure, HttpOnly, SameSite=Strict. No HTTP Basic auth.
- Scoring (`calculateScoring`), statistics, and monitoring/timekeeping WebSockets require a session;
  notification management requires admin scope (`sa`/`admin`). Visible notifications and read acknowledgements are public.
- Notification updates: omitted fields are unchanged; `null` clears text/priority, but not title/visibility.
- TLS needs readable PEM certificate/PKCS#8 key (`HTTPS_CERT_PATH`, `HTTPS_KEY_PATH`,
  default `./ssl/cert.pem`, `./ssl/key.pem`). Docker runtime UID 1001 must be able to read mounted files.

# CI and references

- `.github/workflows/ci.yaml`: independent frontend checks and Rust fmt/Clippy/rustdoc/tests;
  Rust integration tests use Tailscale and DB secrets.
- CI/coverage test pools use 5 maximum / 1 idle connection. TCP connection and SQL handshake
  share the configured deadline per attempt (default 10 seconds); pool retries can extend total startup time.
- Docker workflow publishes `ofterdinger/regatta-infoportal:latest` (`linux/amd64`);
  coverage workflow uploads `cargo llvm-cov` results to Codecov. Docker builds the UI and uses Ubuntu 26.04 at runtime.
- Detailed frontend guidance: [ui5/README.md](ui5/README.md). Deployment: [README.md](README.md).
- For code reviews, load `.claude/skills/review/SKILL.md`; `review.md` reports are ignored local artifacts.
- For UI5 tasks/questions, use MCP `@ui5/mcp-server`.
