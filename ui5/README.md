# UI5 development checks and formatting

Install the locked dependencies from this directory:

```bash
npm ci
```

Use a Node.js version supported by the package engines (the repository currently
uses Node.js 24). The installed typescript-eslint supports the project's
TypeScript 6 version.

## Rust communication contracts

REST payloads and both WebSocket protocols are generated with `ts-rs` into
`webapp/model/generated/`. These files are committed; do not edit them manually.
Add `::ts_rs::TS` to Rust payload types and `#[ts(export, export_to = "rest/")]`
(or `ws/`, `timekeeping/`, `aquarius/`, `monitoring/`) to export roots. Referenced
types also need `TS` and an `export_to` directory, but need not have `export`.

```bash
npm run generate:types # regenerate and format contracts; requires the pinned Rust toolchain
npm run check:types    # generate into a temporary directory and compare without modifying sources
```

Both build commands regenerate contracts before type checking. Docker uses the
same build command. CI verifies missing, modified, and obsolete contracts before
checking the frontend. Generation runs only `export_bindings` tests in `db`,
`aquarius`, and `infoportal`; it does not start the server or require database
credentials. Ordinary Cargo export tests write raw bindings under `target/typescript`,
not into frontend sources. Plain `cargo build` does not export types. Standalone frontend
checks use the committed contracts and do not require Rust.

Import communication types directly from `model/generated/` with `import type`,
using their generated names (`Race`, `Heat`, `Athlete`, etc.), not separate row
aliases. `model/Types.ts` contains only UI models, navigation state, and numeric
display constants. Formatters derive narrow input types locally with `Pick` /
`Partial` when they support incomplete label data; these are not backend payload
types. Dialog priorities can be strings locally, but notification requests are
checked against the generated types after converting priorities to numbers.

Model the actual JSON representation: `Option<T>` is nullable unless Serde omits
it, in which case use `#[ts(optional)]`. Request options that permit omission and
null use `#[ts(optional = nullable)]`. Empty omitted vectors need an optional
type override. Decimal coordinates and chrono dates/timestamps are strings;
monitoring durations are `{ secs, nanos }`. Large integers map to `number` to
match `JSON.parse`, with JavaScript's usual safe-integer limit. Generated types
are compile-time contracts, not runtime JSON validators or endpoint clients.

Timekeeping unit commands use JSON strings (`"GetHeatsStarted"` and
`"GetHeatsReadyToStart"`), matching Rust's canonical enum representation. Existing
object/null commands remain accepted by the backend; other wire formats are unchanged.

## Watch builds

`npm run watch` uses the standard `onchange` CLI, with no custom watch runner:

```bash
onchange --initial --jobs 1 --exclude "webapp/model/generated/**" "webapp/**/*" -- npm run build
```

It builds once at startup and excludes generated contracts, including newly
created files, so generation cannot retrigger its own build. `--jobs 1` queues
source-change builds sequentially. It does not kill an active build or coalesce
queued source changes; each queued command finishes before the next starts.
Build failures do not prevent queued or later source changes from rebuilding.

This serialization applies within one watcher; do not run a separate build
against the same `dist/` while watch mode is active. `npm run test:types` includes
isolated watcher/queue regressions and never builds application assets.

## Which tool does what?

| Tool                       | Purpose                                                                |
| -------------------------- | ---------------------------------------------------------------------- |
| UI5 Linter                 | UI5-specific correctness and deprecated API checks, including XML      |
| ESLint + typescript-eslint | TypeScript/JavaScript correctness and type-aware promise checks        |
| Prettier + XML plugin      | Formatting TypeScript, XML, JSON, CSS, HTML, and project configuration |
| TypeScript compiler        | Type checking; not replaced by either linter                           |

ESLint uses the recommended JavaScript/TypeScript rules and rejects explicit `any`.
The type-aware `no-unsafe-assignment`, `no-unsafe-member-access`, `no-unsafe-call`,
`no-unsafe-return`, and `no-unsafe-argument` rules are errors too. Known model and
WebSocket payload contracts are asserted at untyped framework/JSON boundaries;
these assertions are not runtime schema validation. Dynamic custom-data values
and crew-search inputs use `unknown` and runtime narrowing before use.
Unused-declaration, `const`, and unsafe-promise checks remain warnings;
prefix intentionally unused names with `_`. `eslint-config-prettier` disables
overlapping style rules, so ESLint is not a second formatter.

Prettier uses two spaces, double quotes for TypeScript, semicolons, no trailing
commas, and a 120-column target. XML uses the same 120-column target and does not
force one attribute per line. Tags exceeding that width can still wrap their
attributes onto separate lines. XML formatting preserves meaningful whitespace,
attribute order, and existing attribute quote styles. The vendored Leaflet stylesheet, generated output,
dependencies, lockfiles, and local review reports are excluded. Images, SVGs,
i18n properties, and other non-code assets are not selected by the format scripts.

## Compiler checks

`tsconfig.json` keeps `strict` enabled and additionally checks:

- Missing return paths and accidental switch fallthrough (`noImplicitReturns`, `noFallthroughCasesInSwitch`).
- Unused local declarations and parameters (`noUnusedLocals`, `noUnusedParameters`); prefix intentionally unused parameters with `_`.
- Possibly missing array/indexed values (`noUncheckedIndexedAccess`).
- Property access supplied only by an index signature (`noPropertyAccessFromIndexSignature`); use bracket access for those properties.
- Unresolved side-effect imports (`noUncheckedSideEffectImports`).
- Explicit overrides of inherited methods (`noImplicitOverride`).
- Field initialization (`strictPropertyInitialization`, part of `strict`). Only table references assigned by UI5's `onInit` hook use documented definite-assignment assertions.
- Omitted optional properties versus properties explicitly set to `undefined` (`exactOptionalPropertyTypes`). Clearable controller state uses explicit `| undefined` types; absent optional data and fragment settings are omitted.

These compiler checks are separate from ESLint. Both build commands
run type checking first and stop before building if it fails.

## Everyday commands

| Command                  | Behavior                                                          |
| ------------------------ | ----------------------------------------------------------------- |
| `npm run ts-typecheck`   | Check types without emitting application assets                   |
| `npm run generate:types` | Regenerate and format Rust communication contracts                |
| `npm run check:types`    | Verify committed contracts without modifying source files         |
| `npm run build`          | Generate contracts, type check, then build assets into `dist/`    |
| `npm run build:opt`      | Generate contracts, type check, then build optimized assets       |
| `npm run lint`           | Run both UI5 Linter and ESLint                                    |
| `npm run lint:ui5`       | Run only UI5 Linter                                               |
| `npm run lint:ts`        | Run only ESLint; warnings do not fail the command                 |
| `npm run lint:strict`    | Run both linters and fail on ESLint warnings too                  |
| `npm run format:check`   | Check formatting without changing files                           |
| `npm run check`          | Run type checking, both linters, then formatting checks           |
| `npm run lint:fix`       | Apply available ESLint fixes to source code; review the diff      |
| `npm run test:async`     | Run isolated async-callback regression tests                      |
| `npm run test:types`     | Test contract verification and synchronization in scratch folders |
| `npm run watch`          | Use onchange to exclude generated types and serialize builds      |
| `npm run format`         | Format all selected source/configuration files; review the diff   |

The setup does not bulk-format existing application sources. Initial formatting
checks may flag existing files. Run `npm run format` when ready to adopt the
formatting baseline, ideally in a separate formatting-only commit. Strict
linting fails on any warning and can prevent warnings from being reintroduced. Do not silence
promise warnings blindly with `void`: handle errors or await work where appropriate.

Async UI5 route/event callbacks use `BaseController.runAsync` to handle rejected
promises while keeping callbacks synchronous. Route arguments are read before
the callback returns; refresh cleanup remains in `finally`. The `test:async`
suite transpiles current controllers in memory and uses isolated UI5 stubs to
check rejection handling, destroyed views, route argument capture, filter order,
and busy/button cleanup. It also checks that subclass-only helpers are protected
and XML-bound handlers/formatters remain public. It does not build assets or make HTTP requests.

Controller helper methods used only by the class/subclasses use `private` or
`protected`. Methods referenced by XML bindings, including inherited navigation
handlers and formatter functions, remain public. UI5 lifecycle overrides also
remain public because the installed TypeScript declarations require it.

Monitoring's native pull-to-refresh establishes or replaces its WebSocket connection
instead of loading an HTTP model. The indicator stays active until the socket opens
or fails, and resets if the view is hidden or the attempt is replaced. Metrics then
continue arriving through the backend's existing push stream. The reconnect button
remains available; native UI5's hybrid-device click fallback is unchanged.

Route names are centralized in `webapp/model/Routes.ts`. Use `Routes.Races`,
`Routes.RaceDetails`, etc. for `navTo`, `getRoute`, and back-navigation targets.
`RouteName` constrains the `navBack` argument and `NavigationData.back` to known
names. JSON route definitions and URL patterns remain in `manifest.json`; a
regression test verifies that its route names exactly match the constants and
that controller routing calls do not reintroduce string literals. Model names,
translation keys, and backend API URLs are separate identifiers, not routes.

To check or format just one file, use the local executable directly:

```bash
npx --no-install eslint webapp/controller/ClubsTable.controller.ts
npx --no-install prettier --check webapp/view/ClubsTable.view.xml
npx --no-install prettier --write webapp/controller/ClubsTable.controller.ts
```

Do not append a filename to `npm run format` expecting a single-file operation:
that script already includes the entire source/configuration selection.

To match CI locally, run `npm run check:types`, `npm run format:check`, `npm run lint:strict`,
`npm run ts-typecheck`, `npm run test:async`, and `npm run test:types`. These checks do not build or
regenerate `dist/`.

The repository's `.github/workflows/ci.yaml` runs a separate **Check UI5 frontend**
job on pushes and pull requests targeting `main`, and on manual workflow runs.
It uses Node.js 24, Rust, and cached dependencies, then verifies generated contracts and runs formatting checks,
strict linting, TypeScript checking, and `test:async`. It does not require database
credentials or Tailscale and runs independently of the existing Rust job. All
checks are read-only; CI never applies formatting fixes or rebuilds `dist/`.

Dependency security is a separate check: use `npm audit` (or `npm audit --omit=dev`
for production dependencies only). Do not apply `npm audit fix --force` blindly;
its suggested major-version changes can break UI5 tooling.

## VS Code

Install the recommended **ESLint** and **Prettier - Code formatter** extensions.
Recommendations are listed in the root `.vscode/extensions.json`. The XML plugin
is a local npm dependency and loads from `.prettierrc.json`.

Optional user/workspace settings for formatting on save:

```json
{
  "prettier.requireConfig": true,
  "[typescript][javascript][json][jsonc][css][html][xml]": {
    "editor.defaultFormatter": "esbenp.prettier-vscode",
    "editor.formatOnSave": true
  }
}
```

If XML is not offered as a Prettier formatting target in your extension version,
also set `"prettier.documentSelectors": ["**/ui5/**/*.xml"]`. Use the **Format
Document With...** command to select Prettier instead of another XML formatter.

The CLI is the authoritative check and works independently of editor settings.

## Timekeeping recovery

The timestrip loads 50 persisted timestamps per database page. UI5 growing renders
rows in batches of 30 and requests the next older database page before exhausting
the loaded rows. Scroll to load more; when the content fits onscreen, use UI5's
native **More** trigger. **Latest** or **Refresh** returns to the latest database
page and scrolls to the top. **Latest** is disabled at the top and enabled below it
while no page is loading, including scrolling within already rendered rows.
Pressing it scrolls up immediately.
The live window stays bounded to 50 persisted rows.
Growing pauses prepending of unrelated confirmed rows until Latest/Refresh;
loaded older pages are retained until then.
Unconfirmed captures remain visible separately and are never dropped by paging.
Original timestamp strings are used as cursors, preserving sub-millisecond precision.
While browsing older rows, unrelated new confirmations are deferred. Pressing
**Start** or **Finish** returns to the live window and scrolls to the new capture;
its save acknowledgement keeps the row visible without requiring Refresh.
Start timestamps allow only heat assignment. For a confirmed Finish timestamp,
save the heat first, then enter a bib in the numeric input (0–32767).
Start heat choices use the seeded/ready-to-start list. Finish heat choices use
only heats currently in the Started state (2), loaded via `GetHeatsStarted` /
`HeatsStarted` on the same WebSocket. The two lists are kept separate.
No boat list is loaded and the bib does not need to match a database entry.
Changing a timestamp's heat preserves its bib. Start timestamps have no boat editor.
Existing start bibs remain read-only. Edits and deletes work on older pages without
a cached actor snapshot.

Heat assignment sends `UpdateTimestamp: { time, heat_nr }`. Bib editing sends
`UpdateTimestamp: { time, heat_nr, bib }`, where heat_nr must still equal the saved
heat. This operation changes only the bib: the server checks the timestamp's
regatta, Finish type, saved heat, and non-negative SMALLINT range. Bibs are not
looked up in CompEntries or Entry. Changes are sent on Enter or when leaving the
field; failures keep the last acknowledged values. Empty or invalid input does
not write anything. Heat assignment still verifies that the heat exists in this
regatta, requiring read access to Comp.
Both capture buttons send `AddTimestamp: { time, split }`, with the original UTC
time and `split` set to `"Start"` or `"Finish"`. Numeric/localized split values
are not accepted. Other clients may omit time or send `null` to sample the server
clock; browser captures always provide their recorded time.
If loading fails, use Refresh after restoring the connection; scrolling does not
repeatedly retry a failing request.

The WebSocket request is `GetTimestripPage: { before, request_id }`; `before` is
`null` for the latest page or the exact `next_before` string from the previous
page. `TimeStripPage` replies include `request_id`, `time_stamps`, and `next_before`.
A `null` cursor marks the final page; a non-null cursor allows loading older rows.
Page errors use `TimeStripPageError` with the same request ID.
Each active page read has a 10-second deadline, including pool acquisition.
A timeout returns a page error and releases the read slot; use Refresh to retry.
The server runs one page read at a time and retains only the newest pending request,
without blocking WebSocket heartbeat processing.
Obsolete replies are ignored, and known capture/edit/delete acknowledgements are
merged into an in-flight page so a slow read cannot undo confirmed changes.
Only the paged protocol and unified capture command are supported. Deploy the updated
backend before or with the frontend; older clients using `GetTimestrip`, `AddStart`, or
`AddFinish` must reload with the updated frontend.

If a capture remains **Not confirmed**, reconnect using the header connection-status
button, then use **Retry save** on that row. This resends the original timestamp and
Start/Finish type via `RetryTimestamp: { time, split }`, not the current time.
Retry remains a separate command requiring the original time. The server inserts a missing capture or
confirms an already-saved matching row without changing its heat/bib assignments.
Rows use the same highlight colors as races and heats: green means persisted,
orange means not confirmed. Row tooltips provide the persistence/recovery details;
there is no separate status column.
The row stays unconfirmed until the server acknowledges persistence; retries are
never automatic. Pending original times and Start/Finish types are buffered in
browser session storage, separately for each regatta. They survive a reload and
re-login in the same tab and are restored when the Timekeeping view opens. A server
acknowledgement or persisted page row removes confirmed entries from the buffer.
Closing the tab or clearing browser storage removes the buffer. If buffering fails,
the app warns you to keep the page open and copy the times before reloading. Captures
already lost before this buffering feature was installed cannot be recovered from it.
