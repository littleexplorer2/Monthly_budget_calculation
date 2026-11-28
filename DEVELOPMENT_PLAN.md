# Project Review and Remediation Plan (2026-11-28)

- Review production code through the actual startup, calculation, save, restore, upload, and shutdown entry points. Use the existing three-layer architecture and v2 file format while preserving the legacy Python entry points and v1 migration reads.
- `application/state` owns initial month creation and document validation. `application/backups` uses the same restore contract for publishing and cleanup. `core/storage` owns cleanup after failed writes. Use temporary directories to verify restarting after initial month creation, malformed JSON objects, same-length corruption, and write failures.
- `web/persistence` merges save responses and remote revisions. Monthly calculations, annual edits, and asset edits share the write queue. Verify consecutive edits, merges across fields, and conflicts using delayed responses and two clients with the same starting revision. Remove write entry points used solely by the old flow and state with no consumers.
- `application/repository` selects valid months, the global file, default budget standards, and tracked deletions of legacy files while holding the state lock. Verify the commit scope with a temporary Git repository. `application/lifecycle` checks leases and in-progress uploads again during final shutdown.
- Check currency, rate-period, and finite-number boundaries in `core/budget` and `application/rates`. Remove duplicate validation or rate summary assembly. Preserve the distinct monthly calendar-day and annual trading-day close algorithms.
- Verify minimal reproductions first, then run the full isolated regression suite, browser fixtures, and architecture checks. Source changes can be reverted without replacing the file format or rewriting real data.

# Complete Backup Retention, Month Range, and Regional Display Plan (2026-11-06)

## Audit Findings and Responsibility

- `application/backups/` is the sole owner of backup publication, integrity verification, serialization, and retention policy. Stable operation retains the latest fully recoverable v2 snapshot. Protected snapshots may coexist until a migration, restore, or clear transaction commits, then retention converges to one. Unknown directories, symlinks, and corrupt or unrecognized snapshots are kept. If cleanup fails, retain the latest snapshot and report pending cleanup explicitly.
- `application/state/` declares protected snapshots during migration or restore and decides when the transaction commits. After a successful restore, publish a new snapshot of the restored data before releasing the source and pre-restore snapshots. The complete pre-clear snapshot remains the sole restore point after clearing. An empty state must not replace it with a defaults-only snapshot.
- `web/subscriptions/` remains the sole source of fixed budget totals by Mainland China and Overseas region. `web/standards-view/` reads only the total for the active region without changing formulas or user data. The default subscription editor uses a stable CNY, HKD, USD sort on a display copy and does not reorder data on disk on page load.
- `web/analysis/` uses saved month entities as the range selection source and valid, current calculations as the chart source. Use an accessible list with a fixed height and vertical scrolling. Keep stale and uncalculated months selectable and label them explicitly. Their appearance must be independent of startup refresh.

## Migration, Deletion, and Rollback

- Implement and run automated tests in `.scratch/` copies. After the code and regressions pass and the real service has stopped, read and validate the current authoritative JSON and publish a final v2 snapshot with a documented reason. Delete other recognized and unprotected snapshots in the backup root only after the new snapshot passes a second check of its manifest, hashes, and restore contract. A deletion target must resolve to a direct child directory of the backup root. Do not follow links or touch `data/legacy/`, unpublished directories, or unknown files.
- Keep all old backups if publication fails. If cleanup partly fails, keep the latest snapshot and any old snapshot that could not be removed, and return `cleanupPending` in the backup list. Report the actual retention state. Roll back code through version control and data through the last verified complete snapshot. Keep one runtime data pipeline.
- Remove the two specified explanations from the defaults dialog and preserve shared styles and explanations elsewhere. The analysis month fix must preserve historical calculations and stale flags. The fixed budget display fix must preserve subscription amounts, monthly entities, and backend calculation results.

## Verification and Acceptance

- Python regressions cover publication ordering with concurrency, cleanup only after a complete snapshot, avoidance of incomplete backups after clearing, single-snapshot retention after restore commits, protection of unknown or corrupt directories, and cleanup failure reporting. Frontend regressions cover region changes, stable default subscription sorting and regrouping when currency changes, separate month entities and valid results, and selection and keyboard controls in the scrollable list.
- Run `.venv/Scripts/python.exe tests/run_checks.py --browser` and `git diff --check`. The existing Terra Max subagent performs the final local browser check with isolated data, covering the two text removals, sorting, regional totals, month list scrolling, and backup status in Data Management. Automated fixtures exclude real `data/**/*.json`.

# Two Audit Reports and Monthly Entity Migration Plan (2026-11-05)

## Reviewed Scope and Implementation Decisions

- Check each report's defect evidence and design suggestions against the current code. First fix state resurrection, concurrency, lifecycle, exchange rate boundaries, atomic writes, and backup integrity, then proceed with the full monthly-entity replacement the user confirmed. The selected design removes the temporary v1 compatibility bridge, runtime dual writes, and read-only aggregate view.
- `data/**/*.json` contains real user data. Implementation and routine verification leave it intact. On 2026-11-05 the user explicitly authorized an in-place migration. Run the production migrator with the service stopped and pre-migration hashes recorded. Create an immutable v1 backup before writing. On success, retain the byte-for-byte archive and a separate v2 checkpoint that the new UI can restore. Existing user edits remain unstaged.
- The full replacement updates the server-side owner, HTTP contracts, frontend state and persistence, calculation entry points, lifecycle, upload, backup restore, tests, and user documentation. Remove the v1 aggregate GET and PUT endpoints, old merge, CAS, and sequence write pipeline, and its regressions. Test coverage follows the single implementation.

## Ownership and Phase One Contracts

- `core/storage/` is the sole owner of reliable atomic writes, using a unique temporary file, full write, file and directory synchronization, and atomic replacement. If replacement fails, preserve the old file and report the error. Direct overwriting of authoritative files is prohibited.
- Before publishing an append-only snapshot, `application/backups/` checks that every authoritative JSON file parses and contains a top-level object. Any corrupt file blocks publication. `application/lifecycle/` uses leases that tolerate background throttling. An oversized close request only unregisters the tab, and authoritative state still uses the existing PUT queue.
- `core/budget/` calculates only when the rate series covers the required dates and rejects extrapolation beyond that range. Zero-amount fixed items neither request nor consume a rate. The production API omits the internal `rates_dict`. `application/rates/` also checks complete calendar-day coverage in older disk caches.
- `application/state/` uses the `YYYY-MM` contract for every month key. The month selector is a last-write-wins UI preference independent of content CAS. Result-derived options belong to the response and must stay out of unrelated PUT writes.
- `web/monthly/`, `web/subscriptions/`, `web/standards/`, and `web/persistence/` ensure that reads and startup do not create months, a deleted or cleared current month stays absent in the same session, defaults do not absorb temporary monthly locations, input changes during calculation mark the result stale, and a queue error leaves later saves usable.

## Phase Two Full Monthly Entity Replacement (Selected Approach)

- `application/state/` is the sole owner. The canonical monthly file is `data/months/YYYY-MM.json`. Annual, asset, and selection state uses `data/global.json`. Each monthly file is self-contained and includes the itinerary, options, daily and travel standards, subscriptions, result, provenance, and a monotonically increasing revision. The page and calculation use case consume the same monthly entity. Under the authoritative project contract, the server derives the fixed budget deterministically from that month's subscription snapshot. This allows the month to be recalculated independently of defaults and keeps derived amounts out of the standards snapshot.
- The write contract uses `PUT + base_revision` for a whole monthly entity. The frontend tracks dirty fields for three-way merge, and the server validates and atomically replaces a complete month. Reads do not create months. Call `ensure` only after user confirmation and bind it to `defaults_revision`. Reject creation of future months. Deletion uses file-level CAS and results are tied to their input revision.
- The v1 migrator strictly validates top-level fields, all month keys, itinerary ownership, and defaults, and produces a per-month source and output report. After making a pre-migration backup, it stages and rereads all v2 files and publishes `global.json` last. It then creates a v2 checkpoint before moving the original legacy bytes into `data/legacy/`. If v1 coexists with published v2, deterministic reconstruction must prove that the two match document by document before archiving. Otherwise leave both in place and refuse to archive. Write pending evidence before archiving so that an interruption between archiving and reporting can be recovered. Repeat startup is idempotent.
- A backup restore checks both manifest and SHA-256 and the current raw-byte token. Before restoring, back up valid current state or quarantine corrupt current JSON bytes in `data/legacy/recovery-*`. Stage the restored state before publishing and roll back to the old files on failure. This phase's plan preserves historical backups from overwrites, renames, and deletions.
- Rollback uses version control, the pre-migration v1 snapshot, the post-migration v2 checkpoint, and the pre-restore snapshot. There is no v1 runtime bridge. Listing backups reads manifest metadata alone, and reading and validating a selected v2 payload requires confirmation. To roll back with a v1 snapshot, manually use the corresponding older application version in an isolated directory. In-app upload includes only authoritative v2 files, defaults, and deletion of the v1 file. Exchange rate caches, backups, and local legacy evidence stay local.

## Verification and Acceptance

- Use minimal reproductions for the audit defects, then run `.venv/Scripts/python.exe tests/run_checks.py`, the independent browser check, and `git diff --check`. Test data, backups, and the Git remote all use isolated copies.
- v2 acceptance covers missing or corrupt v1, repeated and interrupted migration, same-month and cross-month revisions, no resurrection after deletion or clearing, stable defaults, calculation input races, future-month rejection, corrupt month isolation, complete backup restore and rollback, Host and Origin checks, and the read-only boundary for real files. The migration report summarizes source and output per month.

# Exchange Rate Simplification, Subscription Lifecycle and Regions, and Upload Confirmation (2026-11-04)

## Responsibility and Contracts

- `core/rates/` supplies rates for currencies the budget uses. The core layer produces the identity rate for CNY directly and drops the substitute CNY display series.
- `application/budget/` requests only the currencies required by the budget and preserves `rate_source` metadata. `application/rates/` continues to own the monthly cache, annual and asset Close data, and data source probes. Remove the standalone monthly chart payload and HTTP route.
- `web/subscriptions/` is the sole frontend owner of `appliesTo: {Mainland, Overseas}`, subscription visibility, and fixed monthly budget totals for both regions. It also owns `retiredIds` tombstones and their propagation into later months. `application/state/` and `application/defaults/` handle compatibility reads and strict boundary validation.
- `application/repository/` is the sole owner of remote user data upload. The page confirmation, request contract, and repository use case each require explicit confirmation for that operation. Ordinary saves, startup, shutdown, commits, and pushes must never implicitly upload user JSON.

## Deletions, Migration, and Consumers

- Remove the standalone monthly rate route, chart series in the calculation response, and associated frontend state, navigation section, module, styles, and assembly. Annual and asset consumers stay on their existing paths. Monthly budgets fetch and cache rates through the calculation use case.
- For old subscriptions, a completely missing `appliesTo` is read as both regions. Canonical writes include both Boolean keys and require at least one true value. Leave real `data/**/*.json` intact during implementation. Later ordinary user saves write the new structure.
- A subscription restricted to one region appears and counts only there. New months continue to inherit item definitions, default inclusion, and applicability from the most recent snapshot and default catalog. Keep a single aggregation implementation.
- Permanent retirement applies after the retirement month. Preserve the retirement month and earlier snapshots. Remove the item from existing later months and accumulate its ID tombstone. Carry the tombstone into new months to prevent the same ID in the catalog from being reintroduced. New months obtain catalog item amounts from the default catalog. Monthly amount edits stay local to that month.
- Render only default-enabled items that are not retired in the defaults dialog. Remove redundant subtitles and formula explanations, and move the add residence location button into the daily and travel standards heading row.

## Verification and Rollback

- Use fixed rate fixtures to show that CNY makes no Yahoo request, that only needed foreign currencies are fetched, and that the response retains source metadata without chart data. Route and frontend manifest checks assert removal of the monthly rate module.
- State, default catalog, and frontend regressions cover legacy field compatibility, separate totals for both regions, visibility on region switch, both regions selected by default, and the requirement to retain at least one. Lifecycle regressions cover unchanged historical snapshots, removal from existing and new later months, prevention of resurrection, catalog amounts in new months, and dialog filtering. Upload regressions cover the client confirmation field and both server checks.
- Run the isolated Python, Node, and browser checks and `git diff --check`. Roll back through version control. Leave user JSON as saved. Compatibility reads for missing fields allow older data to be restored and reviewed.

# Moving Fixed Budgets to Subscriptions

## Goals and Responsibility

- `web/subscriptions/` is the sole owner of monthly subscription snapshots, monthly equivalents of annual payments, and fixed CNY, HKD, and USD totals.
- `web/standards/` persists the remaining editable daily and travel standards. It receives an explicit fixed budget snapshot from the subscription module for calculations. Remove saving and restoring of manual fixed and extra budgets.
- `application/state/` reads compatible legacy state and removes legacy `fixed`, `extra`, and related custom currency fields from all monthly overrides on the next normal state write.
- `application/backups/` owns the complete pre-migration snapshot. Backups are append-only and must not be used in calculations.

## Producers, Consumers, and Contracts

- Monthly subscription items supply `included`, `includeByDefault`, `appliesTo`, `currency`, `cycle`, and `amount`.
- Monthly items count at their entered amount. Annual items count at `amount / 12` per month. Exclude unchecked items.
- The read-only fixed budget display in Budget Standards, the monthly calculation request, and result details consume the totals. The subscription aggregation writes separate fixed budget snapshots for `Mainland` and `Overseas` using `appliesTo`.
- Use the CNY identity rate of 1. The application layer fetches only the other currencies the budget needs.

## Migration and Deletions

- Keep real `data/**/*.json` intact during implementation. The application layer reads legacy state, ignoring normalized `overridesByMonth.*.fixed` and `extra` for all months, and retains custom location and currency display metadata.
- If the first meaningful ordinary write finds these legacy fields, create a complete immutable backup marked `pre-subscription-fixed-migration` first. Refuse the state write if backup fails.
- After a successful write, authoritative state omits legacy fixed and extra fields and preserves monthly subscriptions, itineraries, daily and travel standards, and historical results.
- Keep historical monthly results. Mark results without the new budget model marker as stale and prompt recalculation.
- Remove the manual fixed budget editor, separate extra budget UI source, and restoration path for the legacy fields. Keep one implementation.

## Verification and Acceptance

- Frontend regression cases include dividing annual costs by 12, side-by-side currency columns, saving edited inputs before blur, independent monthly edits, and read-only fixed budget totals from subscriptions.
- Python regression cases cover compatibility reads of legacy overrides, the pre-migration backup, no disk write when backup fails, and removal of old fields after migration.
- Budget regressions cover use of the CNY identity rate and absence of substitute CNY or standalone display rates in budget requests.
- Browser acceptance covers dropdown contrast, three desktop subscription columns, absence of a fixed budget editor, the compact calendar, and page overflow.
- Run `.venv/Scripts/python.exe tests/run_checks.py --browser` and `git diff --check`, then update the isolated preview. Automated regressions use isolated data.

## Rollback

- Use version control for code rollback and keep one fixed budget pipeline.
- For data rollback, manually restore the immutable pre-migration snapshot to an independent location and review it first. Production code must never read backups for calculations or automatically overwrite current state.

# Trailing One-Year Asset Rates and Layout Plan

## Goals and Responsibility

- `application/rates/` is the sole producer of asset reference rates. It uses the arithmetic mean of Yahoo Finance trading-day `Close` values within the last 365 calendar days as of the current date. Exclude weekends and holidays and leave monthly estimation rules out.
- `web/assets/` consumes the asset reference rate endpoint and handles conversion, ratios, and rendering. Market data provider calls belong in the backend. Legacy manually entered rates stay out of calculations.
- `web/index.html` and `web/css/style.css` own the navigation, text, calendar proportions, and asset metric card layout changes. Keep one asset calculation implementation.

## Producers, Consumers, and Contracts

- Add a read-only `GET /api/asset-rates`. By default it returns HKD and USD averages of actual trading-day `Close` over the past 365 days, observation counts, first and last observation dates, request range, and per-currency errors.
- Fetch these rates asynchronously on entering Assets. The CNY rate is always 1. If any foreign rate is missing, explicitly mark the affected asset total and ratios as incomplete. Monthly, year-to-date, and manual legacy rates must stay out of the fallback path.
- The asset baseline remains user state. Read old `assetPortfoliosById.*.rates` for compatibility and preserve them as saved. Remove their editor and exclude them from conversion.
- Keep the cash ratio as `demand deposits ÷ current assets` and the investment asset ratio as `(time deposits + investments) ÷ current assets`. Add a deposit ratio of `(demand deposits + time deposits) ÷ current assets`.

## Page Layout

- Keep the Liquid Glass global navigation sticky at the top of the viewport. The budget filter bar continues to scroll with the content.
- Remove the two specified introductory paragraphs in Subscriptions and Itinerary. Restore the calendar cells' original `aspect-ratio: 1.2` and matching spacing.
- Combine the four asset metric cards into two half-width cards. One shows the asset total and its ratio to the baseline. The other shows the cash, investment asset, and deposit ratios. Keep blank slots inside the cards for future metrics.
- Show read-only HKD and USD average rates in the reference data card, with the 365-day window, actual trading-day Close source, and observation status.

## Verification and Rollback

- Python fixtures cover the 365-day limits, actual `Close` only, no non-trading-day fill, partial currency failures, and the HTTP route.
- Frontend regressions cover automatic rates, exclusion of legacy manual rates, deposit ratio, combined metric cards, failure states, and shared persistence.
- Browser acceptance covers sticky top navigation, the original calendar cell ratio, both combined metric cards, read-only HKD and USD rates, and no horizontal overflow on desktop or mobile.
- Run `.venv/Scripts/python.exe tests/run_checks.py --browser` and `git diff --check`. Continue previewing with isolated `.scratch` data. Roll back code independently. Legacy manual rate fields are preserved without migration or deletion.
# Multi-Currency Asset Baseline Plan (2026-11-02)

- `web/assets/` is the sole owner of three-currency baseline editing, conversion, and ratio display. `application/state/` validates state boundaries and normalizes legacy formats without duplicating asset calculations.
- The canonical `assetPortfoliosById.current.calculationBase` is a `{CNY, HKD, USD}` object with nonnegative amounts, at least one of which must be positive. A legacy positive number reads as CNY and is normalized one way to the new structure in the server response or after the next edit.
- The three asset inputs produce the baseline object. The asset rates endpoint remains the sole source of HKD and USD conversion rates. The relative asset figure consumes the baseline total converted to CNY. Preserve the old `rates` field for compatibility and exclude it from conversion.
- Remove the single `#asset-calculation-base` input and the scalar assumption. Keep one baseline calculation. Compress the exchange rate cards to read-only values and keep the shared source note below them.
- Verify compatibility with older scalar state, server validation of all three currencies, conversion for each currency, missing-rate status, save scope, desktop and 390 px layouts, and rate card widths. Finish with `tests/run_checks.py --browser` and `git diff --check`.
- Leave real `data/**/*.json` intact. Use Git commits and existing append-only backups for rollback. Canonical writes use one format.
