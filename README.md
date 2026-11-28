# Monthly Budget

Monthly Budget is a multi-currency budgeting web app that runs locally in your browser. It opens the browser at startup and listens at <http://127.0.0.1:8123> by default. The current edition is web-only.

## Calculation Rules

### Monthly Budget

| Budget type | Rule |
| --- | --- |
| **Variable budget (residence)** | Convert the daily budget to CNY at each day's exchange rate for the days spent at that location, then sum the amounts. |
| **Fixed budget (subscriptions)** | Group subscriptions selected for the month by CNY, HKD, and USD. Use the entered amount for monthly plans and `amount ÷ 12` for annual plans. Convert each currency's monthly total at the monthly average exchange rate, once per month. |
| **Travel budget** | Convert `daily budget × travel days` at each day's exchange rate and add `one-time budget × monthly average rate`. Charge each travel location's one-time budget once per month. |

The monthly exchange rate algorithm takes `(Open + Close) / 2` when Yahoo Finance supplies both `Open` and `Close` for a trading day, then aligns rates to every calendar day in the selected month. It uses the nearest available value for missing days such as weekends and holidays. For future days in the current month, it uses the average daily rate from the start of the month through the cutoff date. The CNY rate is always 1.

On **the first calendar day of the current month**, if Yahoo has yet to publish current-month data, the app uses the **previous calendar month's average exchange rate for each currency** and includes the fallback source in the result warnings. Rate failures on other dates or for historical months are reported explicitly.

Budget standards, annual amounts, and exchange rate statistics show **CNY, HKD, and USD** first, followed by other currencies in alphabetical order by three-letter code.

The running app and `GET /api/meta` show the effective budget standards. `core/standards/builtin.py` supplies factory defaults, and a valid `data/defaults.json` file supplies overrides saved from **Default Standards**. The app reports a corrupt file and preserves its contents. The effective sources above contain the actual amounts.

### Annual Budget

- The annual budget in **Annual Overview** is independent of the monthly budget. The current year uses data through the **previous calendar day** to exclude intraday prices. A historical year ends on December 31.
- Annual inputs use **CNY, HKD, and USD** exclusively. Other currencies in older state are excluded from the UI and new calculations.
- For each foreign currency, use only the Yahoo Finance `Close` values on **actual trading days** from January 1 through the cutoff date, inclusive. Weekends, holidays, future dates, and other non-trading days are excluded. The monthly `(Open + Close) / 2` and calendar-day fill rules do not apply.
- The annual average exchange rate is the arithmetic mean of those valid `Close` observations. The page shows the number of observations and latest actual close date.
- Multiply each currency's annual amount by its annual average rate, then sum the converted CNY amounts. Inputs must be finite and nonnegative.
- A failed rate fetch for a currency with a zero amount leaves other currencies unaffected. When a currency has a positive amount and no rate, the app refuses to produce a partial annual total.

## Features

1. **Spendee-inspired light theme and two-level navigation.** The page uses a light blue-gray background, blue-gray text, white cards with subtle shadows, and dark green primary controls. The white global bar stays at the top of the viewport and adapts to the screen width. It contains the brand, **Budget** and **Dashboard**, month navigation, and **Data Management**. The contextual bar below places **Residence region** and **Include travel** on the left, the **Subscriptions**, **Budget Standards**, **Itinerary**, and **Results** tabs in the center, and **Default Standards** and **Update Budget** on the right. The fixed budget table displays read-only monthly subscription totals. Updating the budget needs no separate confirmation of the month's budget standards.
2. **Subscriptions are the sole source of fixed budgets.** Subscriptions have their own section before Budget Standards, with side-by-side columns for CNY, HKD, and USD and an add button for each currency. Separate rounded cards let you delete an item or edit its name, monthly or annual billing interval, and amount for the current month. The column determines its currency. **Include by default** and **Include this month** are independent. Turning off the former permanently retires the item for all existing and newly created later months while preserving the current month and earlier months. The latter controls whether the item counts toward the current month's fixed budget.

   The subscription catalog in **Default Standards** defines long-term defaults and supplies initial values when there is no preceding monthly snapshot. Each card's **Budget Regions** menu lets you select Mainland China and Overseas separately. Existing cards default to both regions, and at least one must remain selected. An item restricted to one region appears and counts toward the fixed budget in that region alone.

   The first time you open the dialog after upgrading, existing subscriptions from older months and their original inclusion settings are loaded into an unsaved draft. Saving makes them the official default catalog.

   Each month saves its own subscription snapshot. New months use the catalog amounts for default items, while edits to one month's amount stay with that month. Permanent retirement updates existing months after the retirement month and records a marker that prevents the default catalog from reintroducing the same item ID. The retirement month and earlier months keep their snapshots.

   Monthly items count at their entered amount and annual items at one twelfth of their entered amount. The CNY, HKD, and USD fixed budget totals are read-only. Legacy states without subscriptions can still be read. Add historical subscriptions manually month by month where needed, since old manual fixed and extra budgets remain separate from subscription records.
3. **Travel toggle and location selection.** **Include travel** is off by default. When enabled, the travel location menu and the current month's **Travel Budget** section appear. That section shows only the selected travel locations. Select individual locations, select all, or clear the selection for a calculation. For example, selecting only Bangkok excludes travel costs for Shanghai and Taipei. Calculation results identify skipped travel itinerary entries. **Default Standards** remains available regardless of the toggle.
4. **Add daily and travel budget standards.** If a month needs a residence or travel location absent from the defaults, select **Add Location** or **Add Travel Location** in the corresponding card and supply a name, currency code, and daily or one-time amount. The new location appears in the location chips, travel menu, calendar, and calculations. Standards added in the monthly tables are saved for that month. Add locations or currencies in **Default Standards**, then select **Save Defaults**, to use them as defaults. The usual Yahoo Finance symbol format is `<currency>CNY=X`.
5. **Monthly standards and server default settings.**
   - **Monthly budget standards.** The heading shows the selected month. Changes apply to that month and are saved to the complete entity in `data/months/YYYY-MM.json`. **Restore Defaults** replaces the month's values with the current defaults. **Restore Factory Defaults** deletes `data/defaults.json` and restores the factory values from `core/standards/builtin.py` while preserving the month's values.
   - **Server default settings.** Open **Default Standards** on the right side of the contextual bar. The dialog has one section for daily and travel budget standards and one for subscriptions. The first section has an **Add Residence** button beside its heading. The subscription section shows default-enabled items in stable CNY, HKD, USD order and sets standard amounts for months you confirm adding later. **Save Defaults** writes to `data/defaults.json` for future months. **Discard Changes** clears the draft. Closing via ✕ or the overlay asks for confirmation if edits are pending.
   - **Show All Travel Budgets** is off by default.
     - When off, it shows all daily budgets and the travel locations in the current month's itinerary.
     - When on, it shows all daily budgets and all travel locations.
     - This is a display filter. It does not write files, change monthly values, or affect calculations.
     - The dialog always shows its travel standards section, so you can edit default travel standards even when the monthly **Include travel** toggle is off.
   - **Saving default settings leaves existing months intact.** Each saved month is a complete snapshot. New defaults apply to months confirmed later. To apply them to the current month, select **Restore Defaults** in the monthly standards view.
6. **Differences from defaults.** Both views flag rows that differ from server defaults with a **Differs from default · Default N** mark. The dialog shows **Differs from saved default** and offers **Restore** to restore that value. The mark in the monthly table is informational.
7. **Itinerary by location.** Select a residence or travel location and click two dates in the monthly calendar to set a date range. You can enter multiple ranges, input dates manually, and overlap ranges at the same location without double-counting. Itineraries are saved by month. When you switch to a month without saved data, the app asks whether to add its budget. Canceling keeps the original month selected and leaves the target month uncreated. Confirming creates the new month.
8. **Dashboard.** This section contains **Annual Overview** and **Assets**. There is no monthly exchange rate chart or standalone monthly rates endpoint. Startup refresh and **Update Budget** fetch and cache the currencies required for the calculation. CNY uses the identity rate of 1. During the current month, all future days use the average daily rate from the start of the month through the current day. These estimates stay out of the disk cache so they cannot later be mistaken for observations.
9. **Annual Overview.** The first dashboard section calculates annual budgets by year on the left and compares valid monthly totals in a line chart on the right. The scrollable, fixed-height time range menu lists all saved months and marks results as pending or stale where applicable. Hover over a chart point to see its month, total, region, and travel setting. These details are available in the chart tooltip.

   Selecting a year loads average rates based on actual trading-day `Close` values from the start of that year through the cutoff date. Annual inputs show CNY, HKD, and USD. The app fetches annual rates and updates the annual budget at startup and when the year changes. **Update Annual Budget** lets you refresh manually. The cutoff is the previous calendar day for the current year and December 31 for past years. Annual inputs and results are saved independently by year and leave the monthly itinerary, standards, and results intact.

   Changing annual amounts or the coverage period invalidates the old total immediately and saves the pending calculation status. Reopening keeps that status. When a forced refresh yields rates for only some currencies or fails outright, the page warns and retains the last complete, valid result. Editing monthly inputs keeps the old result available for reference, marks it as stale, and removes it from month comparison until recalculation.
10. **Assets.** Demand deposits, time deposits, and investments use a three-column layout with uniform numbering and separate rounded cards, like subscriptions. The columns reflow on narrow screens. The containing column determines the asset category. Each card uses two rows for the item name and the amount and currency. The amount field is shorter and appears to the left of the currency. Location and purpose in older state are retained for compatibility and have no editable controls.

    Two compact cards at the top show **Current Total** and its ratio to the baseline, and **Cash Ratio**, **Investment Ratio**, and **Deposit Ratio**, respectively. Room for future metrics is to the right of both cards. The deposit ratio is `(demand deposits + time deposits) ÷ current assets`. A stacked bar shows CNY, HKD, and USD in that order and updates as assets are edited.

    Enter the asset baseline in CNY, HKD, and USD. The panel shows the combined baseline converted to CNY and compares it with the asset total using the same reference rates. Read-only HKD and USD rate cards remain compact on the right. CNY is fixed at 1. HKD and USD use the arithmetic mean of Yahoo Finance trading-day `Close` values in the last 365 completed calendar days through the previous day. The app displays the observation count and cutoff date and supports manual refresh. If a foreign rate is missing, the app shows the known amount and marks the missing rate. Historical manual rates are excluded from new conversions.
11. **Results.** Below the total, two detail tables show the full-width **Daily Budget Details** (local daily amount, days, local total, and CNY amount) and **Fixed Budget Details** (monthly subscription equivalents and one-time travel charges). Each card shows its subtotal beside the heading. The **Variable** and **Fixed** figures at the top sum to the monthly total. Extra budget information from old results is shown only as stale historical information.

    Amount columns contain numbers, with currencies in a separate column. Residence regions display as **Mainland China** and **Overseas**. At widths of 980 px or less, the layout becomes single-column. Overflowing tables scroll horizontally inside their cards.
12. **Autosave and recovery.** Monthly itineraries, options, standards, subscriptions, and results are written to separate `data/months/YYYY-MM.json` files. Annual data, assets, and the last selected month are saved in `data/global.json`. Default budgets and subscriptions are saved in `data/defaults.json`. Monthly rates are cached in `data/rates/`. Raw annual and asset rate observations stay out of disk storage, and browser localStorage serves as a local cache. Sync the repository's `data/` directory to move your records to another computer or browser.

    Closing a page performs a final save. By default, the server waits two seconds for a refresh before stopping and releasing the port. If a browser such as Safari omits the close event, the server stops after roughly five minutes of lost contact with the tab, allowing for background throttling.

    Each tab keeps its own draft for changes not yet written to the server. On reopening, you can review each draft's date, month, and year. Canceling preserves the draft. Recovering a new-format draft updates the edited years or asset portfolios. For old-format drafts, the app shows the scope of the whole-group replacement.

    The app reopens at the last selected month and loads saved data. It then refreshes the annual budget and, if the selected month already has an itinerary, the monthly budget. Both can still be refreshed manually, and automatic refresh leaves the current tab selected. Switching months also switches the saved itinerary, budget standards, subscriptions, result, residence region, and travel checkbox. A new month requires confirmation before creation.
13. **Latest complete backup and explicit restore.** When the last page closes, the server stops normally via Ctrl+C, all data is cleared, or v1 migration runs, the app first publishes a new snapshot under `backups/`, for example `2026-11-01_14-15-16.123_UTC+0800_run-01234567/`.

    Each v2 snapshot copies `data/global.json`, the existing `data/months/*.json` files, and `data/defaults.json` when present. Before publishing, the app checks each file's JSON, recoverable data structure, and SHA-256. It records file sizes, identities, and timestamps in the manifest and writes `manifest.sha256` for cleanup checks. Reproducible `data/rates/` is excluded. Once the new snapshot passes full verification, stable operation removes other recognized snapshots and keeps the latest one. Migration or restore may protect multiple snapshots temporarily. The app retains directories if an older snapshot lacks publication verification, file identities or timestamps change, or the directory contains extra files or links. It reports that these directories need attention. Older v2 snapshots remain available for restore and their SHA-256 is checked again against the contents. Git ignores `backups/`.

    **Data Management** lists snapshots from `manifest.json` and file metadata. It reads only the chosen payload after you explicitly confirm a v2 restore. It checks the JSON, sizes, and SHA-256, verifies the current raw-byte token, and backs up valid current data first. If current JSON is corrupt, its raw bytes go to `data/legacy/recovery-*`.

    A v1 migration protects the pre-migration v1 snapshot and a recoverable post-migration v2 checkpoint until commit, then retains the v2 checkpoint. A successful restore publishes a new complete snapshot of the restored data before retiring the source and pre-restore snapshots. Clearing data does not create an incomplete defaults-only backup on shutdown. Old restored results are marked for recalculation. If backup fails during automatic shutdown, the server keeps running. Finder and similar system files in the month directory do not interfere with regular backups. Before clearing, the page asks you to move any extra files out for safekeeping.
14. **Automatic server shutdown after closing pages.** When the last browser page closes, the app writes that tab's unsaved v2 month and global entities to their authoritative files. The process exits and releases the port after successful saving and backup. If any tab reports a write failure or oversized payload, a normal close from another tab keeps the server running until the draft has been recovered and synced.

    The page renews its server lease every five seconds. If Safari fails to deliver `pagehide` or `sendBeacon`, the disconnected lease is removed after roughly five minutes and triggers shutdown. If the final state exceeds the browser's keepalive limit, the page only sends a small unregister request and retains its local mirror. The server stays running to protect the unsent data. Entering the back-forward cache leaves the tab registered. Normal refresh and multiple tabs register according to their own lifecycles. A heartbeat only renews an already registered tab. A heartbeat arriving after unregistering cannot recreate the lease. A live page can explicitly register again if its first registration was lost.

    Changes from different tabs merge by month or year. If multiple tabs edit the same key, a stale-base write is rejected. The page refreshes its comparison baseline and retains the local edits for retry. If an ordinary save has reached disk but the response is still in flight, a close-time replay with **the same content and an old revision** succeeds idempotently. The app also retries once after a short delay following an initial save failure or conflict. A stale write with different content remains in conflict and keeps the server running. Use `--no-autoshutdown` to disable automatic shutdown.
15. **Yahoo data source check.** Opening the app checks whether exchange rate downloads from Yahoo Finance are available. The probe passes the required `as_of` date to the core layer and sets a separate page wait limit. The outer caller may be unable to cancel cookie or crumb requests or fallback threads already started in yfinance, so a timeout only means the probe did not finish. Errors retain the failure types for the primary download and `Ticker.history` to help distinguish TLS errors, rate limits, and empty data.

    When Python UTF-8 mode on Windows encounters an installation path with Chinese characters, the app makes the same CA content available to libcurl under an ASCII path in the system temporary directory. TLS verification stays enabled. The page reports Yahoo request failures without diagnosing a local network or VPN issue, and the banner lets you recheck. It also shows the banner when a calculation or rate fetch fails.
16. **Exchange rate cache.** Rates downloaded during a monthly calculation are saved on the server in `data/rates/YYYY-MM.json`. Revisiting the month checks the in-memory cache first, then disk, then Yahoo Finance. A budget calculation fetches rates as needed. The frontend offers no separate monthly rate retrieval or display. New disk cache files are checked for valid values on every calendar day from the start of the month through the expected cutoff date. Missing interior dates and invalid values cause a cache miss and fresh download. Annual and trailing 365-day asset `Close` data have their own in-process caches and stay out of the monthly disk cache.
17. **Data Management and remote backup.** The **Data Management** dialog in the global bar lists asset portfolios, annual inputs and results, saved subscriptions, itineraries, budget standard changes and results for each month, rate caches, and immutable backups. It supports **deleting by month**, **restoring the full database**, **clearing all saved data**, and **saving and uploading budget data**.

    Uploads require the user to click Upload and confirm that specific operation. The request carries an explicit confirmation flag. The app first flushes pending saves. Upload scope is `data/global.json`, `data/months/YYYY-MM.json`, `data/defaults.json`, and the deletion of the v1 `data/app-state.json`. In-app upload commits exclude `data/rates/` and `data/legacy/`.

    Upload requires a configured Git remote, authentication, and a corresponding remote branch. The app checks every unpushed commit and pushes the same verified commit ID. If code or other unrelated files are pending push, or the local branch is behind, the page asks you to sync the repository manually first.
18. **Distinct location colors.** Each residence and travel location has a distinct color on its location chip, dates in the calendar, and itinerary group.

## Quick Start

The `EN` branch provides English app copy and documentation. Clone it with the following command.

```bash
git clone --branch EN https://github.com/littleexplorer2/Monthly_budget_calculation.git
cd Monthly_budget_calculation
```

This branch inherits the budget snapshots already tracked in the public repository. Persisted labels and records remain as saved, and the data contract is unchanged. If you're switching an existing checkout to `EN`, preserve any local data edits before switching branches.

Use a separate `.venv` in the project root. Open `Monthly Budget.code-workspace` in VS Code or Codex. The workspace is configured to use that environment. Create the virtual environment and install dependencies the first time you run the app.

```powershell
# Windows PowerShell (Python 3.10+)
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python main_requirement.py
python main_web.py
```

```bash
# macOS / Linux (Python 3.10+)
python3 -m venv .venv
source .venv/bin/activate
python main_requirement.py
python main_web.py
```

At startup the app opens your browser at <http://127.0.0.1:8123> by default.

`main_requirement.py` uses the active virtual environment's Python interpreter to install the dependencies in `requirements.txt`, including compatibility ceilings. Already installed versions that satisfy the constraints can remain in place. Rerun the script when the dependency list changes.

The startup entry point checks the port before reporting success or opening the browser. If another process occupies the port, startup reports an error and skips opening the browser and creating an exit backup. When launched directly through `main_web:app`, the ASGI lifecycle also checks for migration before accepting requests and creates a backup on normal shutdown.

```bash
# Optional arguments
python main_web.py --port 9000            # Set a custom port
python main_web.py --no-open              # Skip opening the browser at startup
python main_web.py --no-autoshutdown      # Keep the server running after the browser closes. Stop it with Ctrl+C.
python main_web.py --autoshutdown-grace 5   # Wait this many seconds after closing. Defaults to 2 to allow refresh and registration.
```

On another computer, run `git pull` before starting the app to fetch the latest saved budget data. The authoritative source for itineraries, residence regions, the travel checkbox, monthly standards changes, and monthly results is `data/months/*.json`. Annual amounts, annual results, and assets come from `data/global.json`. On opening the page, authoritative settings take precedence over an empty browser cache, including an existing Overseas setting. After editing, you can select **Save and Upload Budget Data** in **Data Management**. For manual Git sync, stage the intended budget files by name and check the scope with `git diff --cached --name-only` before committing.

Other computers can then read the synced budget and itinerary data with `git pull`. Monthly exchange rate caches rebuild as needed during calculations.

## Tests

Run the isolated checks with Python from the project's virtual environment. Node.js 18 or later is required.

```bash
python tests/run_checks.py
# If a real browser is installed, check desktop and narrow layouts too.
python tests/run_checks.py --browser
```

On Windows you can also run `.venv/Scripts/python.exe tests/run_checks.py`. The runner creates a temporary source copy under `.scratch/` **without the real `data/` directory**. State writes, resetting defaults, deletions, and simulated Git uploads use this copy or its temporary directories. The runner cleans it up afterwards.

The runner compiles Python, runs every `test_*.py` file, checks all first-party frontend JavaScript syntax, and runs each `tests/*.test.js` file individually, including the architecture checks and monthly, annual, defaults, and persistence regressions. `--browser` uses a separate temporary browser profile and fixed API fixtures. It never fetches live Yahoo data. If a browser is unavailable, the runner explicitly marks the browser check as skipped.

See `AGENTS.md` for targeted commands and the read-only data boundary. DOM tests use `tests/helpers/dom-stub.js` and `frontend-loader.js` to load production modules in HTML order without jsdom or a build tool. The browser probe cleans up only the processes it starts.

## Directory Structure

```text
Monthly_budget_calculation/
├── AGENTS.md             # Module ownership, dependency boundaries, and testing rules
├── VALIDATION.md         # Verification evidence and environment limits
├── main_requirement.py   # Dependency installation entry point
├── main_web.py           # Existing startup command and ASGI app export
├── functions.py          # Compatibility forwarding for the legacy Python public API
├── core/                 # Core layer with public interfaces in each __init__.py
│   ├── standards/        # Factory configuration and pure standards parsing
│   ├── budget/           # Monthly and annual budget formulas
│   ├── rates/            # Market data normalization, downloading, and process cache
│   └── storage/          # JSON reads and atomic writes
├── application/          # Application layer with public interfaces in each __init__.py
│   ├── config/           # Project paths
│   ├── contracts/        # Request models, errors, and date boundaries
│   ├── defaults/         # User default standards persistence
│   ├── metadata/         # Metadata and default settings use cases
│   ├── rates/            # Exchange rate use cases and disk cache
│   ├── budget/           # Monthly, annual, and legacy call orchestration
│   ├── state/            # Sole server-side state persistence pipeline
│   ├── backups/          # Complete snapshots, restore verification, and retention
│   ├── repository/       # Data upload use case
│   ├── lifecycle/        # Tab leases and shutdown coordination
│   ├── api/              # HTTP routes and static serving
│   └── startup/          # Arguments and local server startup
├── web/                  # Frontend with an isolated factory in each module's index.js
│   ├── index.html        # Loads modules in order
│   ├── js/app.js         # Sole assembly and startup entry point
│   ├── state/            # Sole source of UI state
│   ├── persistence/      # Sole save queue and cache mirror
│   ├── http/             # HTTP client
│   ├── shared/           # Common formatting and DOM helpers
│   ├── feedback/         # Operation messages
│   ├── locations/        # Location and currency display lookup
│   ├── standards/        # Budget standards snapshots
│   ├── standards-editor/ # Standards editing and default settings operations
│   ├── standards-view/   # Standards view
│   ├── subscriptions/    # Monthly snapshots and fixed budget subscription totals
│   ├── itinerary/        # Itinerary data
│   ├── calendar/         # Monthly calendar view
│   ├── travel/           # Travel selection
│   ├── monthly/          # Monthly calculations
│   ├── results/          # Result details
│   ├── annual/           # Annual budget
│   ├── analysis/         # Month comparison
│   ├── assets/           # Assets, one-year reference exchange rates, and totals
│   ├── navigation/       # Global navigation and tabs in Budget and Dashboard
│   ├── data/             # Data Management UI
│   ├── network/          # Network messages
│   ├── lifecycle/        # Tab heartbeat
│   ├── shell/            # Page events and initialization
│   ├── css/              # Shared styles
│   └── vendor/           # Third-party resources
├── data/                 # Real user data, kept separate from test fixtures
│   ├── global.json       # Annual, asset, and last month selection state and v2 marker
│   ├── months/           # Complete YYYY-MM.json monthly entities
│   ├── defaults.json     # User budget defaults and default subscription catalog
│   ├── rates/            # Monthly rates disk cache
│   └── legacy/           # Local v1 migration evidence and pre-restore archives of corrupt state
├── backups/              # Local runtime backups, with only the latest complete snapshot retained in stable operation
├── tests/                # Architecture, call chains, calculation, state, and UI regressions
│   ├── architecture/     # Executable module manifests and dependency checks
│   ├── helpers/          # Production frontend loader, DOM stubs, and browser probe
│   └── run_checks.py     # Isolated verification entry point
└── requirements.txt
```

Calls flow from the browser frontend over HTTP to application use cases and then to core public interfaces. The application layer coordinates I/O, and core budget functions consume explicit budget standards and exchange rates. `AGENTS.md` defines module responsibilities and dependency rules. Automated checks reject reverse imports, access to another module's implementation files, and static Python dependency cycles.

Frontend factories call each other through declared interfaces and start events and heartbeats after all modules are assembled. Existing startup arguments and page entry points remain compatible. The app migrates legacy user JSON from v1 to v2 once at startup and then uses v2 as its runtime input. Use `POST /api/months/{month}/calculate` to calculate and save a month. The former standalone monthly exchange rate endpoint has been removed.

## API Reference

| Endpoint | Description |
| --- | --- |
| `GET /api/meta` | Returns effective budget defaults, the default subscription catalog, location, region, and currency metadata, and `defaults_revision`. |
| `GET /api/months` | Returns all valid monthly entities and per-file corruption errors. Other months remain accessible when one month is corrupt. |
| `GET /api/months/{month}` | Reads one month and returns 404 when it does not exist. Reads never create a month. |
| `POST /api/months/{month}/ensure` | Sole creation endpoint, used after user confirmation. Takes the current `defaults_revision` and creates a complete month from that defaults snapshot. Rejects future months. |
| `PUT /api/months/{month}` | Takes `base_revision` and the complete `itinerary/options/standards/subscriptions/result` entity. The calculate endpoint publishes new results. A stale revision with different content returns `409 STATE_CONFLICT`. |
| `DELETE /api/months/{month}` | Takes `base_revision` and atomically deletes the monthly file. Normal reads, month switches, and saves cannot recreate it. |
| `POST /api/months/{month}/calculate` | Uses the saved monthly entity and `base_revision` as the sole inputs. Calculates and saves the result via compare-and-swap (CAS). CNY is fixed at 1, and the response reports any first-day rate fallback. |
| `GET /api/global` / `PUT /api/global` | Reads or submits the full `annualBudgetsByYear/annualResultsByYear/assetPortfoliosById` by revision. The server checks amounts against result details and marks mismatched years for recalculation. |
| `PUT /api/global/selection` | Saves the last selected month separately. This last-write-wins UI preference leaves the business revision unchanged. |
| `POST /api/state/clear` | Clears budget data after explicit confirmation and submission of global and monthly revisions. Returns the new `globalRevision` for later saves. You can confirm clearing an already empty store. |
| `GET /api/backups` | Reads manifest metadata. Returns the latest v2 restore point, irregular directories, single-snapshot retention status, and a CAS token covering the current raw bytes. Leaves historical payloads unread. |
| `POST /api/backups/restore` | After explicit confirmation, validates the snapshot manifest and SHA-256 and the current token, protects the source snapshot and valid current data, and publishes the restored v2 state atomically. A new snapshot of the restored data becomes the retained snapshot. |
| `POST /api/defaults` | Takes the complete budget standards, default subscription catalog, and `base_revision` and writes `data/defaults.json`. A stale revision returns `409 DEFAULTS_CONFLICT`. |
| `POST /api/defaults/reset` | Takes `base_revision`, removes saved defaults, and restores factory values. A stale revision returns `409 DEFAULTS_CONFLICT`. |
| `GET /api/annual-rates?year=&currencies=` | Returns average actual trading-day `Close` values from January 1 through the cutoff, observation counts, coverage dates, and per-currency errors. `refresh=true` bypasses the annual in-memory cache. |
| `GET /api/asset-rates?currencies=HKD,USD` | Returns average actual trading-day `Close` values, observation counts, and coverage dates for the last 365 completed calendar days through the previous day. `refresh=true` bypasses the in-memory cache. |
| `POST /api/annual-budget` | Takes `{year, amounts}` for CNY, HKD, and USD and returns amounts converted to CNY at the actual annual average `Close` plus the total. Fetches rates only for positive foreign currency amounts. |
| `GET /api/network-check` | Checks Yahoo Finance connectivity automatically when the page opens. |
| `POST /api/tabs/register` / `heartbeat` / `unregister` | Registers and unregisters browser tabs and renews registered IDs. Heartbeat returns `registered`. A page can register again if the first request was lost. A late heartbeat cannot recreate an unregistered ID. |
| `GET /api/data/rates` | Lists months with exchange rates saved on disk. |
| `POST /api/data/rates/delete` | Validates all requested months before deleting their cached exchange rates. |
| `POST /api/data/upload` | Requires `{user_confirmed: true}` for the current request. Commits `global.json`, `months/`, `defaults.json`, and removal of the v1 file, then pushes the current branch. Caches and local archives are excluded. |
| `GET /api/health` | Health check. |

Every `data/months/YYYY-MM.json` contains `month`, `createdAt`, `createdFrom.defaultsRevision`, a monotonically increasing `revision`, the itinerary, options, a daily and travel standards snapshot, a subscription snapshot, and a compact result. The server derives fixed monthly CNY, HKD, and USD equivalents by region from saved subscriptions at calculation time. This lets the app replay monthly inputs after removal of `defaults.json` without a second copy of the fixed amounts. Itinerary, option, standard, and subscription changes mark the previous result pending recalculation. Results record their input revision.

`data/global.json` stores `annualBudgetsByYear`, `annualResultsByYear`, `assetPortfoliosById`, and the last selected month. New annual calculations read CNY, HKD, and USD. Raw annual and asset rate observations and monthly `rates` and `rates_dict` stay out of authoritative state. Subscription `retiredIds` accumulate in later months as permanent retirement tombstones. `appliesTo: {Mainland, Overseas}` requires at least one applicable region. The one-time migration normalizes legacy numeric asset `calculationBase` to a CNY-only baseline. Legacy manual reference rates are retained for historical reference and excluded from new conversions.

Monthly and annual result payloads retain the original Chinese summary keys, and monthly detail records retain the existing type identifiers. The English UI translates their built-in display labels. User-authored labels display as saved.

## Design and Engineering

- **One calculation layer.** `core/budget/` owns monthly `calculate_travel_budget` and annual `calculate_annual_budget`. `application/budget/` coordinates use cases, standards snapshots, itinerary expansion, and rate fetching. Core formulas consume the supplied inputs and perform no file or network I/O. `core/standards/` parses standards, and `application/defaults/` manages `data/defaults.json` while preserving factory configuration. Legacy Python clients can continue to use the original functions via `functions.py`. New code uses the public interface of the owning module.
- **Independent annual pipeline.** The annual downloader uses actual trading-day `Close` with its own in-memory cache. Monthly `(Open + Close) / 2`, calendar-day fill rules, and `data/rates/` do not apply. Annual inputs and compact results go in `global.json` under `annualBudgetsByYear` and `annualResultsByYear` respectively. The raw rate series stays outside application state.
- **Separate asset rate period.** Assets reuse downloading and validation for actual trading-day `Close` with a period of 365 completed calendar days through the previous day. The frontend consumes these reference rates through the application endpoint. Older manual rate fields are preserved and remain outside conversion.
- **One source for subscription-based fixed budgets.** Each monthly entity saves its full subscription snapshot. The server filters selected items by Mainland China and Overseas applicability, derives monthly `fixed` totals for CNY, HKD, and USD by region during the same request, and passes them explicitly to the core formula. Monthly standards store daily and travel standards alone. The derived `fixed` and legacy `extra` stay out of the standards snapshot. The server uses the default catalog's amounts when it creates a month. Before a month exists, the browser draft saves only subscription edits from the current page and merges them by item ID after creation. Items retired permanently are kept out of later months by `retiredIds`, while the retirement month and earlier snapshots keep the items. The Results page shows the daily and fixed budget detail cards. Core retains compatibility with `extra_details` in old results, and the frontend shows it only as stale historical information.
- **Separate defaults and monthly values.** The monthly table writes the selected month's `data/months/YYYY-MM.json`. The global dialog writes budget standards and default subscriptions to `data/defaults.json`. Opening the dialog leaves temporary monthly locations and currencies in the month where they were created. Saving defaults neither reads nor writes any existing months. Select **Restore Defaults** for the current month to apply new defaults there. The two views have independent event boundaries.
- **Cross-device data.** Months live in `data/months/`, assets and annual state in `data/global.json`, defaults in `data/defaults.json`, and cached rates in `data/rates/`. Windows and macOS disk writes, including iCloud and OneDrive paths, use a unique temporary file, full write, fsync, and replace. A failed atomic replacement preserves the old file and reports an error. Browser localStorage serves as a cache. If you edit during a server outage, the app keeps changes in a browser draft and asks whether to recover and resync it after a successful read. Whole-month saves use revision CAS with a server-issued comparison token. A same-month conflict returns `409 STATE_CONFLICT`. The page performs a field-level three-way merge and automatically retries non-overlapping edits. Different months save independently. Global annual and asset state merges by year and portfolio ID. Conflicting fields retain the local edit for review. The month selector saves separately. Default settings use `defaults_revision` for optimistic concurrency over the whole snapshot, protecting saves and restores in other tabs.
- **One-time v1 → v2 migration.** If startup finds only `data/app-state.json`, it rejects unknown versions, invalid version types, and unknown top-level fields, and validates all months and itinerary ownership. It creates an immutable backup, stages and rereads every month and global document, and publishes `global.json` last as the completion marker. It then creates a recoverable v2 checkpoint. The original v1 bytes, including BOM and line endings, are moved intact into `data/legacy/` along with a per-month migration report. If v1 and published v2 coexist, archiving proceeds only if deterministic reconstruction matches every document exactly. Otherwise startup stops and preserves both versions. Evidence pending before archiving supports completing the report after an interruption. If monthly JSON files exist and both `global.json` and the v1 source are absent, startup stops and preserves the files. Copy all of `data/` before restoring the directory from a complete backup.
- **Latest complete backup and transaction protection.** `application/backups/` serially collects v2 global, month, and defaults files, verifies them in a temporary directory, writes the manifest, and publishes by renaming the directory. It deletes other recognized snapshots after full verification. The state layer protects required snapshots until a migration, restore, or clear transaction commits. Retention then converges to the latest snapshot. Unknown, corrupt, symlink, and outside-root targets are preserved. Ordinary budget, rate, and state reads skip `backups/`. Explicitly confirmed restores read and fully validate the selected payload.
- **Automatic monthly rates and three-tier caching.** When the app refreshes at startup or you select **Update Budget**, the application layer fetches the required currencies. It checks the in-memory cache first (one-hour TTL, thread-safe, and one concurrent download per currency), then the atomic disk cache at `data/rates/YYYY-MM.json`, then downloads and updates the caches. If no rates are available on the first day of the current month, the application layer calculates currency means from the previous calendar month's valid series and supplies them explicitly to the core formula. The app requests only currencies needed by the calculation. CNY uses the identity rate of 1. Monthly calculation responses omit display rates, and the frontend sends no separate monthly rate requests.
- **Compatibility.** The app accepts market data from yfinance versions with MultiIndex columns and timezone-aware indexes as well as older versions with flat columns.
- **Input validation.** The app validates the full request, including canonical month keys, no future months, date format, ranges contained within a month, known locations, and nonnegative amounts. Deletion endpoints validate every requested item before making changes. English errors use `{error: {code, message}}` and HTTP 400, 404, 409, 422, 502, or 500.
- **Local security.** Startup accepts loopback addresses only. The HTTP Host must be `127.0.0.1`, `localhost`, or `[::1]`. Browser writes also require an Origin matching the current loopback host and port. The app is for personal, local use and has no remote account permission model.

## Limitations and Data Handling

1. **Exchange rates require internet access.** Yahoo Finance outages or a missing connection can prevent rates and calculations. Monthly rates estimate weekends, holidays, and future dates in the current month. Annual rates use actual trading-day `Close` and leave non-trading days out. Both are budgeting estimates. On the first day of the current month, the app can use the fallback described above. Other fetch failures preserve the existing disk cache.
2. **Data storage.** Monthly entities live in `data/months/`, annual and asset state in `data/global.json`, budget and subscription defaults in `data/defaults.json`, and cached exchange rates in `data/rates/`. New local changes stay on the machine by default. Ordinary app saves, startup, and shutdown do not upload data. Keep user data changes out of routine code commits and pushes. In-app upload takes place only after explicit confirmation of **Save and Upload Budget Data**. Confirmed uploads include state and defaults, and reproducible exchange rate caches stay local. `.gitignore` excludes new monthly caches. On opening, the app reads server files first. If that fails, it uses the local cache and holds edits in a browser draft until you reconnect and confirm recovery. Local edits from an outage retain an unsynced marker and remain available for review after the server comes back.

   `backups/` is the local recovery point, is ignored by Git, and stays out of uploads. Stable operation retains one complete snapshot. The app reads backup payloads only for a restore confirmed in **Data Management**. On another computer, including macOS, `git pull` loads the uploaded authoritative data. Deletions in **Data Management** also affect the disk files.
3. **Each date belongs to one itinerary location.** Overlapping date ranges at the same location are counted once, and the calculation `warnings` identifies repeated dates. If the same day is assigned to different locations, the app rejects the calculation and reports the conflicting date.
4. **Each itinerary range stays within one month.** Start and end dates must both fall within the selected month.
5. **Fixed budget conversion.** Monthly subscriptions use the entered amount and annual subscriptions use one twelfth. Fixed expenses and one-time travel charges use the monthly average exchange rate.
