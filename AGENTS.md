# Monthly Budget Project Rules

These project-specific rules apply to the Monthly Budget repository and its subdirectories.

## Project Scope and Three-Layer Architecture

- This local-only, multi-currency budgeting web app must support Windows and macOS. Use UTF-8 for source code, JSON, and UI copy. Listen on `127.0.0.1` by default. Do not restore a command-line edition.
- Production code has three layers, `core/` for domain logic, `application/` for use cases, and `web/` for the frontend. Keep each module in its own directory. Decide which module owns a new feature first and call it through its public interface.
- The list below describes current ownership. Add a module when it has a distinct responsibility, and update the public entry point, architecture manifest, assembly, tests, and ownership list in this file.
- Python packages expose their public interfaces in `__init__.py` and keep implementation in internal files. Cross-module imports must use the package entry point and leave internal files such as `service.py` private. Tests may import an implementation directly to replace I/O boundaries.
- Keep `main_web.py` limited to Web startup and the ASGI compatibility entry point. Keep `functions.py` limited to forwarding the legacy public API and coordinating arguments. Formulas, caches, and business state belong in their owning modules. Production modules must not import either compatibility entry point.
- Keep `web/` in vanilla HTML, CSS, and JavaScript without a build step. Do not edit `web/vendor/echarts.min.js` directly.
- `data/` holds real user state, user-defined default budget standards, and cached exchange rates. Use separate test fixtures.

### Core Layer `core/`

- `standards/` owns validation, snapshot parsing, and merging. `builtin.py` is the sole source of factory budget standards.
- `budget/` implements all budget formulas in `monthly.py` and `annual.py`. It receives explicit budget standards and rates. It must not read user files, make network requests, or import the application layer.
- `rates/` normalizes monthly and annual market data, adapts Yahoo downloads, supplies the CNY identity rate, and manages the in-process cache. Preserve the distinct semantics of each rate series.
- `storage/` supplies strict JSON reading and cross-platform atomic writes. User file locations and application state policy belong to the application layer.
- The core layer must not depend on `application/`, `web/`, FastAPI, or request models. Core modules must also use public interfaces when calling each other.

### Application Layer `application/`

- `config/` is the sole source of project root, data, and frontend paths. Path resolution is independent of the starting directory.
- `contracts/` owns request models, application errors, and date boundaries.
- `defaults/` manages reads and writes, revision checks, locks, and runtime snapshots for user budget defaults and the default subscription catalog.
- `backups/` publishes timestamped snapshots of authoritative user JSON serially, checks manifests, digests, and raw-byte tokens, and retains only the latest fully recoverable v2 snapshot after a transaction commits. Calculations must never use backups as inputs.
- `metadata/` owns display names, metadata, and the use cases for saving and restoring default budget standards.
- `rates/` owns the monthly disk cache, concurrent rate fetching, fetching Close for annual and asset reference periods, network detection, and cache management.
- `budget/` resolves budget standards, expands itineraries, fetches exchange rates, and calls the core monthly and annual calculators. Reuse the core formulas.
- `state/` owns state compatibility, merges, concurrent conflicts, ordering, inheritance of default subscriptions when creating a month, and the sole server-side state write pipeline.
- `repository/` performs data uploads and Git operations only after the user explicitly requests and confirms the current operation. Only budget and itinerary state and user-defined default budget standards may be committed. Leave reproducible rate caches out.
- `lifecycle/` owns tab registration, heartbeat leases, and coordination of pending writes before shutdown.
- `api/` owns HTTP routes, error mapping, and static file mounting. Routes delegate to the corresponding application modules.
- `startup/` owns startup arguments, console output, opening the browser, and launching Uvicorn.
- Application modules may call the core layer and necessary peer public interfaces. Static dependency cycles are prohibited. Business modules must not depend on HTTP assembly.

### Frontend `web/`

- `state/` owns all UI state. `persistence/` owns the sole write queue, server baseline, and local mirror. Route all monthly and annual state changes through this pipeline.
- `http/` centralizes HTTP calls, `shared/` supplies common formatting and DOM helpers, `feedback/` displays messages, and `locations/` supplies display names for locations and currencies.
- `standards/` manages budget standards snapshots, `standards-editor/` handles editing and default settings, and `standards-view/` renders the budget standards view.
- `subscriptions/` owns monthly subscription edits, applicable regions, and the monthly fixed budget display for each region. On first creating a month, merge the snapshot inherited from the server with explicit edits on the current page. Keep subscription-based fixed budgets editable from this module alone.
- `itinerary/` manages itineraries, `calendar/` renders the calendar, and `travel/` manages travel selections.
- `monthly/` coordinates monthly calculations and confirmation when adding a month, `results/` shows results, `annual/` owns the independent annual budget, `analysis/` compares months, and `navigation/` manages top-level navigation and tabs in the budget and statistics panels. Do not restore a standalone monthly exchange rate chart or request module.
- `assets/` manages the asset baseline, consumes the one-year reference exchange rates, and handles asset entries and totals. `data/` owns the Data Management UI, `network/` shows network status, `lifecycle/` sends tab heartbeats, and `shell/` coordinates page events, initialization, and automatic startup budget refresh.
- Each module registers an isolated factory in `index.js`, declares its `dependencies`, and exports its own interface. `web/js/app.js` only allocates interfaces, injects dependencies, and starts the app. Do not restore shared global functions or assemble business scripts through dynamic evaluation.
- UI callbacks may reference each other explicitly once all modules have been assembled. The frontend accesses the application layer through HTTP alone. Budget formulas and disk I/O belong in the backend.
- `index.html` loads static assets, `css/` holds shared styles, and `vendor/` holds third-party resources. When adding or renaming a module, update the page scripts, assembly entry point, test loader, and `tests/architecture/frontend-manifest.js`.

## Calculation Contracts

- Monthly calculations convert daily budgets day by day. Fixed expenses, extra expenses, and one-time travel charges use the monthly average exchange rate. Monthly rate processing may use `(Open + Close) / 2` and fill calendar days according to the existing rules.
- The monthly budget use case falls back to the arithmetic mean of each currency's available rates from the previous calendar month only on the first calendar day of the current month, when current-month rates are unavailable. The application layer returns source metadata and passes an explicit series to the core layer. The core layer must not read the clock or apply a fallback itself.
- Annual average rates use the arithmetic mean of valid Yahoo Finance `Close` values for each currency on actual trading days from `01-01` of the selected year through `as_of`, inclusive.
- Annual rates exclude weekends, holidays, and future dates. They must not use monthly `(Open + Close) / 2`, forward fills, backward fills, or month-end estimates. Download, validation, and cache infrastructure may be shared where it preserves the annual semantics.
- Multiply each currency's full-year budget by its annual average rate and sum the CNY amounts. Each amount must be finite and nonnegative.
- Annual UI inputs and new calculations use `CNY`, `HKD`, and `USD` exclusively. Other annual currencies in legacy state are retained for compatibility reads and must be excluded from display and new calculations.
- CNY always has a rate of 1 in monthly and annual budgets. The application layer fetches only the other currencies the budget needs and must not request or derive a substitute rate for CNY. Monthly calculation responses omit rates for display, and the Data Management panel omits the monthly exchange rate chart.
- Each month saves an independent subscription snapshot. A new month starts from the latest preceding month and the default subscription catalog in `data/defaults.json`. Catalog entries that still have `includeByDefault` enabled reset to the catalog amount in the new month. An amount edited in a particular month applies to that month alone. Disabling `includeByDefault` preserves the current and earlier snapshots, removes the ID from existing and newly created later months, and accumulates the retirement tombstone in those snapshots' `retiredIds`. The default catalog must not reintroduce a retired ID. Read missing `retiredIds` as an empty array. Each `appliesTo` must contain boolean `Mainland` and `Overseas` values, with at least one set to true. If a legacy entry omits the entire field, both default to true. Monthly and annual plans count only for selected months and applicable regions. Use the entered amount for monthly plans and one twelfth of the entered amount for annual plans.
- For each region, derive the month's fixed CNY, HKD, and USD budgets by summing the monthly equivalents of selected subscriptions that apply to that region and currency. The monthly use case derives Mainland China and Overseas totals from the saved subscription snapshot and passes each as an explicit fixed budget standard to the existing formula. The core formula does not read subscription state. Only cards applicable to a region appear in that region's view. Legacy manual `fixed` and `extra` in monthly overrides are read only for migration and must not be used as calculation inputs.
- The asset baseline contains nonnegative CNY, HKD, and USD amounts and requires at least one positive amount. A legacy scalar is read as CNY only. Canonical writes use the three-currency object without double-writing the legacy form. CNY has a rate of 1. HKD and USD use the arithmetic mean of actual Yahoo Finance trading-day `Close` values from the last 365 calendar days as of the current date. Do not fill weekends or holidays or use monthly or annual budget rate periods. Convert asset totals and baselines separately to CNY before calculating ratios. If the necessary foreign exchange rate is unavailable, mark the affected total or relative baseline as incomplete. Legacy manual reference rates are retained for compatibility and must be excluded from new conversions.
- The annual budget has a page and state independent of the monthly budget. It may share the Annual Overview page with month comparison. Annual state must not write to or be inferred from monthly `resultsByMonth`, `overridesByMonth`, itineraries, or monthly calculation options. All annual state changes go through the existing persistence pipeline.

## Real Data Boundaries

- Agents must not create, edit, format, delete, or revert `data/**/*.json`. These files are read-only for inspection. Preserve existing changes made by the user or the app.
- Commits and pushes must exclude `data/**/*.json` unless the user explicitly requests uploading user data in the current request. Leave existing user data changes unstaged. Browser uploads require the user to confirm the current action and send an explicit confirmation field to the server. Background jobs, startup, shutdown, and ordinary saves must never upload data.
- Exercise write endpoints, deletion, restoring defaults, upload, and compatibility tests only in temporary project copies. Tests must not depend on real `data/`, real remote repositories, or live Yahoo market data.
- Data model changes must remain compatible with legacy JSON. Use explicit defaults for missing fields, reject corrupt input at the boundary with an actionable English error, and leave the original file intact.
- `backups/` publishes complete snapshots only. In stable operation, automatically keep only the latest fully verified recoverable v2 snapshot. Migration, restore, and clear transactions may temporarily protect multiple snapshots until commit, after which retention converges. Do not automatically delete unknown, corrupt, or symlink targets, or targets outside the backup root. Report cleanup failures explicitly. Only a restore use case the user has explicitly confirmed can read a backup payload. Production calculations must not read backups. Redirect both data and backup paths to temporary directories in tests.

## Verification

- Prefer `python tests/run_checks.py`. It creates an isolated copy under the project's `.scratch/` without real data, compiles Python, runs all Python regression tests, checks frontend syntax, and runs the Node regression tests individually. Add `--browser` for the independent browser check. Use an interpreter with the dependencies from `requirements.txt` installed, for example `.venv/Scripts/python.exe` on Windows.
- Manual verification must respect the same data boundary. In a temporary copy, run `python -m py_compile functions.py main_web.py`, `python -m compileall -q core application`, and `python -m unittest discover -s tests -p "test_*.py"`. Run `node --check` on every first-party frontend JavaScript file and execute each `tests/*.test.js` separately. Do not aggregate the Node regressions with `node --test`.
- `tests/architecture/manifest.py` and `frontend-manifest.js` specify the Python and frontend module manifests. The architecture checks cover entry points, cross-layer and cross-module dependencies, static Python cycles, and frontend declarations and assembly. The isolated runner includes `node tests/architecture/frontend.test.js`, which can also be run separately. Update the manifests and the ownership list in this file when adding modules. Do not bypass the checks.
- Exchange rate tests use fixed fixtures for trading days, weekends, year boundaries, empty data, and the `as_of` boundary. Annual and trailing 365-day asset tests must assert that only `Close` is used and that non-trading days are not filled.
- Run `git diff --check` after changes. When Python, Node, network access, or a real browser is missing, explicitly list the unrun checks and unverified behavior.

## Documentation

- `README.md` is the sole source for installation, usage, user-visible features, limitations, and the API. Update it when behavior, interfaces, state format, or startup arguments change.
- Factory runtime defaults live in `core/standards/builtin.py` and user overrides in `data/defaults.json`. Keep specific amounts in those sources.
- Record plans and open work, verification evidence, and manual or long-running operations in their respective plan, validation report, and operations documentation. Keep progress, bug history, and individual run results out of `AGENTS.md`.
