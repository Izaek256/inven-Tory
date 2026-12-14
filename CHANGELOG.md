# Changelog

All notable changes to invenTory are documented in this file. This project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.5.0] — 2026-12-14

### Added

- **Tenant foundation.** Per-company tenants, single-use hashed setup codes, an admin CLI to issue them, and a shared `POST /api/v1/tenants/claim` endpoint used by both Genesis and Settings.
- **Platform Admin identity.** Separate `platform_admins` table with its own JWT audience; platform tokens cannot access tenant routes and tenant tokens cannot access platform routes. Platform admin CLI for one-time bootstrap (`app.cli platform-admin-create`).
- **Platform Admin web UI.** React/TypeScript interface accessible via `#platform` hash or from tenant login footer. Provides tenant list/search, tenant creation, tenant detail view, setup-code generation/revocation/display, and audit log of all platform actions.
- **Token version revocation.** Users and platform admins have a `token_version` field that increments on logout, password change, or deactivation, instantly revoking all outstanding refresh tokens without a blacklist.
- **Tenant active check.** Disabled tenants cannot login, refresh tokens, or sync. Tenant active flag checked on every authentication and sync operation.
- **Safe linking from Settings.** Linking signs in with the server account and caches the real JWT in the OS keychain; the password is never stored. First-account creation uses a single-use setup code through the API/CLI.
- **Setup code mode in Settings.** Server Settings now offers both "Existing Account" and "Setup Code" modes. Setup code mode claims a tenant account without requiring username/password credentials.
- **Setup code field in Genesis wizard.** Genesis wizard now accepts a setup code input and passes it to the `/genesis` endpoint for first-account creation.
- **Persisted sync session and server identity.** The refresh token is kept in the OS keychain, and a server identity stamp in SQLite decides whether a different/empty server needs a full re-seed.
- **Cross-tenant isolation tests.** Automated tests verify that push operations reject cross-tenant store/device ownership, and that pull/restore/dashboard endpoints only return data for the caller's tenant.
- **Refresh-token revocation tests.** Automated tests verify that logout and password change invalidate old refresh tokens.

### Changed

- **Version 1.5.0.** New migrations, new endpoints, platform admin separation, and behaviour changes on `/genesis` and `/restore` make this a minor release.
- **Desktop authentication flow.** Local login no longer attempts background server upgrade with local credentials. Linking to a server now requires explicit authentication through Settings or Genesis with setup code or username/password.
- **Restore cancellation safety.** `cancel_restore` now checks for pending outbox events before deletion and requires user confirmation when unsynced events would be lost.

### Fixed

- Settings no longer silently discards the server password/token; sync works when desktop and server credentials differ.
- Device id and linked username now live in SQLite `kv_store`, so backup/restore keeps them.
- Restore no longer reports `restored_not_linked` when a server URL was restored.
- Unlinking shows the pending count and never clears unsynced outbox events.
- Restore cancellation no longer silently deletes unsynced outbox events; user is prompted with count before confirmation.

### Security

- `/genesis` is create-only and requires a valid setup code.
- `/restore/*` requires an authenticated token; credentials are no longer accepted in the body.
- Login, refresh, claim and restore are rate limited and locked out after repeated failures.
- Tenant scoping on tokens and data, with push validation of store and device ownership.
- Platform admin identity is separated from tenant users; platform tokens have their own JWT audience.
- Tenant filtering on all read endpoints: products, stores, transactions, transfers, users, devices, dashboard metrics, dashboard stock trend, and day-books.
- Token version-based instant revocation on logout, password change, and user deactivation.
- Disabled tenants cannot authenticate or sync.
- Setup codes are hashed, expiring (7 days), single-use, and support revocation.
- Desktop linking does not send local credentials to the server during background operations.

### Database

- Alembic migration `0012_platform_admin`: adds `platform_admins` table, `platform_audit_log` table, `token_version` to `users`, `active` to `tenants`, and `revoked_at` to `setup_codes`.

## [1.4.1] — 2026-12-12

### Added

- **Keyboard-first navigation.** `Ctrl+N` expands, focuses or collapses the sidebar from any page; `Ctrl+R` opens Recent receipts on Sale and focuses its search without ever reloading the app. Receipt lists support ArrowUp/ArrowDown highlighting, wrap-around and Enter to load the highlighted receipt in edit mode. The shortcut hint bar now includes both shortcuts.
- **Runtime server link.** Settings → Sync & server links this device to a central API without rebuilding: URL validation, `/health` check, account verification, first sync, linked status, pending count and last sync. Restored local backups show a "not linked to a server yet" notice until a server is linked.
- **Sync progress.** The header sync chip shows `Syncing: N left` with a thin progress bar that fills as the pending outbox drains, then `Synced`.
- **Settings sections.** A left section rail (General, Stores, Sync & server, Backup & restore, Danger zone, About) with arrow-key navigation, one section visible at a time.
- **About.** Version, update controls, generated What's new from `CHANGELOG.md`, and the shared copyright line.
- **Production deployment.** Production multi-stage API image, `docker-compose.prod.yml` with Caddy automatic HTTPS, Postgres healthchecks, scheduled `pg_dump` backups, CORS regex support, optional docs disablement in production, Vercel configuration for the web app, and `docs/DEPLOYMENT.md`.
- **Environment examples and guard.** Commented `.env` examples for root, API, desktop and web, plus `scripts/check_env_examples.js` to catch un-documented `VITE_*` / API settings in CI.
- **Web dashboard — live data.** `GET /api/v1/events/stream` delivers Server-Sent Events (stock, product, store, sync change notifications). The web dashboard connects automatically; KPI tiles, charts, activity feed and the search index update within ~1.5 s of a desktop sync push. Falls back to 15 s polling when the stream is unavailable. Header shows a Live / Reconnecting / Offline chip.
- **Web dashboard — instant global search.** `GET /api/v1/products/search-index` returns a compact catalogue with per-store quantities in one request. The web modal loads it once, persists it to IndexedDB, and searches entirely in memory (zero network calls per keystroke). Matches substrings, partial SKUs (`9015-C` / `9015c` / `9015 c`), and handles typos (edit distance ≤ 1 for 4+ char tokens). Results are ranked, capped at 50 with Show more, and use the same coloured store-badge columns as the desktop. Opens with `/` or Ctrl+K. Search history chips (shared with the desktop via `@invenTory/ui`).
- **Web dashboard — unified low-stock rule.** `DEFAULT_LOW_STOCK_THRESHOLD=5` (configurable). Every place that classifies stock status — API dashboard metrics, `stock-status-by-category`, the in-memory web helper, and the desktop Rust `get_dashboard_analytics` — now uses `product.low_stock_threshold ?? DEFAULT` per (store, product) pair. Products created by the desktop (which default to NULL threshold) are now correctly flagged. Low Stock tile always visible in every scope; Out of Stock tile added; per-store breakdown in the Low Stock tile footer.
- **Web dashboard — improved server search.** `pg_trgm` extension + 8 trigram GIN indexes (migration 0009). `/products/search` now splits tokens and matches each as a substring (trigram-accelerated), with ranking and similarity-based typo fallback. The SQLite LIKE fallback is unchanged.
- **Web dashboard — Products view rebuild.** Complete rebuild using the in-memory product index (`/products/search-index`) for instant client-side search, filtering, sorting, and pagination (zero network requests per keystroke). KPI tiles now reflect the whole catalogue slice (not the current page), store columns use the real store list, every product card renders a per-store `CODE : qty` pill for every store (a store with no balance shows 0 in a red pill) inside a fixed-height horizontally scrolling strip, so the distribution stays readable and the card never grows taller as stores are added, all filters work with cascading counts, and the layout is responsive using container queries. URL hash state (`#products?q=...&status=...&store=...&cat=...&brand=...&sort=...&page=...&view=...`) enables shareable links and back/forward navigation. A drawer shows product details without losing scroll/filters. Add Product button is hidden by default (`VITE_WEB_ALLOW_EDIT=false`). Performance with 10,000 products: global search <16ms, filter <1ms, sort <50ms, KPIs <20ms.
- **Web dashboard — redesigned shell.** One shared search field in the header (typing from any page switches to Products while keeping focus; Esc clears, `/` focuses, Ctrl+K opens Global Product Search), a combined Live/Online/Synced chip, theme toggle and avatar menu with name, role and sign out. Sidebar collapses to an icon rail on desktop; under 768px it is replaced by the bottom navigation (no hamburger or drawer). The dashboard now has one date-range selector, six clickable KPI tiles (one row from ~1100px, balanced rows below, single column on phones) opening live detail modals, low-stock store chips, and a 12-column card grid. Products defaults to a 50-per-page grid whose column count follows the container (5/4/3/2), with 2-up compact cards under 520px.
- **Shared product-level status helper.** `productLevelStatus` in `stockStatus.ts` implements the confirmed rule: store scope uses that store's status; all-stores scope is Out if total ≤ 0, Low if ANY tracked store is low/out, else In stock. Used by the Products view KPIs and filters.
- **Shared URL hash state utilities.** `urlHashState.ts` provides `parseProductsHash`, `updateProductsHash`, and `useProductsHashState` hook for view state persistence.
- **Shared cell flash hook.** `useChangeFlash` hook for flash effect on changed cells (respects `prefers-reduced-motion`).
- **Shared search history utils.** `loadSearchHistory`, `pushSearchHistory`, `clearSearchHistory` added to `@invenTory/ui` (canonical), removing the duplicate implementation that was in `LiveSearchPanel`.

### Changed

- **Stronger themes.** Retuned light and dark tokens: deeper paper, clearer borders, amber selected/highlighted rows with a 4px left bar, and 2px amber focus outlines. Light border/line and dark surface contrasts now meet WCAG AA.
- **Sale layout.** Products panel stays visible and live-filtering beside the receipts panel; narrow windows still use the overlay drawer.
- **Receipt Esc priority.** Esc closes an unchanged saved receipt immediately, closes the receipts panel when the form is empty, and otherwise asks twice before discarding an unsaved receipt.

### Fixed

- Receipt/Products panel no longer disappears when the receipts sidebar opens.
- Shortcuts are ignored while a modal is open or an IME composition is active.
- CORS documentation now matches the real `CORS_ORIGINS_RAW` setting (with `CORS_ORIGINS` accepted as an alias).
- Desktop starts maximized and sale saves are faster.

### Database

- No schema changes. Runtime server URL and restore state use the existing local `kv_store` table.
- Alembic migration `0009_add_trgm_indexes`: `pg_trgm` extension + 8 trigram GIN indexes on the products table for substring search.

### Fixed — web dashboard data freshness

- Low-stock NULL bug: products created by the desktop (threshold = NULL) were never flagged on the server or web. Fixed by using `DEFAULT_LOW_STOCK_THRESHOLD=5` as the fallback everywhere.
- Double caching (up to 60 s stale data): removed the manual 30 s cache in `dashboardService.ts`; `apiClient.ts` now only caches GET requests (not POST); React Query manages freshness with a 10 s `staleTime`.
- `window.location.reload()` on 401: replaced with `set401Handler` → clear token + React Query cache + show login (no reload, no outbox loss).
- Global search missed partial words, partial SKUs and model codes: now uses trigram-accelerated substring search on the server and in-memory prefix+substring+typo matching on the client.
- Low Stock tile hidden in the All-stores scope: now always visible with a per-store breakdown.

### Tooling

- Workspace versions aligned at 1.4.1 (desktop, web, mobile, ui, shared-types, Tauri, API).
- API version string and `/health` now report 1.4.1.
- New settings: `DEFAULT_LOW_STOCK_THRESHOLD`, `SSE_MAX_CONNECTIONS`, `SSE_HEARTBEAT_SECONDS`, `SEARCH_INDEX_MAX_PRODUCTS` (all with safe defaults; documented in every env example).
- Load-test helpers: `services/api/scripts/seed_products.py` (10,000 products across stores) and `services/api/scripts/simulate_activity.py` (ledger + balance churn). On SQLite: 10k products + 30k balances in ~16s; 500 simulated events in ~2.8s.

## [1.4.0] — 2026-12-08

### Added — Recent Receipts Sidebar & Saved-Receipt Editing

- **Recent receipts sidebar** on Sale / Issue Stock, toggled from the page header. It replaces the ALL PRODUCTS column while open and reads saved receipts directly from local SQLite: grouped by receipt number, newest first, with Today / Yesterday / date headers, search by receipt or customer, and load-more paging.
- **Each entry** shows receipt number, customer (or “No name”), first-saved time, item count, total units, and an `edited` tag. The open state persists between sessions.
- **Edit a saved receipt** by selecting it: the receipt number is read-only, the customer name stays editable, existing lines are loaded, and the cursor starts in a new blank row. Added rows get a `NEW` tag. Save only sends the differences through the existing Day Books commands (`sell_stock` / `update_transaction` / `delete_transaction`), then stamps `edited_at` and applies the customer name, so no second receipt is ever created and the original saved time is preserved.
- **Duplicate receipt number** on a new receipt now offers “Open it to add entries”, which loads that receipt in edit mode.
- Closing an edited receipt with unsaved changes asks for confirmation.

### Added — Backup & Transfer, Restore from Local Backup

- **Settings → Backup & transfer**: choose a destination folder with the native picker and run “Back up now”. The backup is a consistent SQLite snapshot created with `VACUUM INTO` (never a hand-copy of live files) inside a timestamped folder with `backup-manifest.json` (app and schema versions, store, timestamp, user count, record counts, last entry, SHA-256 checksum).
- **Restore from local backup** in Genesis: pick a backup folder or `inventory.db` (sidecar `-wal` / `-shm` files are copied too). The source files are only read. The copy is integrity-checked, checksum-verified when a manifest exists, and schema-checked — older schemas are migrated, newer ones are refused with a clear message. Restore stages and verifies the copy, keeps the previous database as `.pre-restore`, then atomically swaps it in. Existing local data requires explicit confirmation.

### Database

- Local SQLite `0010_add_receipt_edited_at`: local-only `inventory_transactions.edited_at` (never synced) plus `ix_inv_tx_store_occurred` and `ix_inv_tx_store_ref_occurred` for the receipts listing. Existing databases get a guarded `ALTER TABLE`.

### Tooling

- Added `tauri-plugin-dialog` for the native folder/file pickers and `sha2` for backup checksums.
- All workspace versions aligned at 1.4.0.

## [1.3.7] — 2026-12-07

### Added — Sale / Issue Receipt Entry

- **One receipt header for the whole sale** — Receipt No. (required, digits only, duplicate-checked per store) and Customer Name (optional) are typed once, then locked while item rows are entered; Shift+Backspace reopens them.
- **Product + Qty rows only** — the per-row Receipt No. column is gone. Enter commits a row in memory and adds the next one; committed rows show a check and can be removed.
- **Deferred save** — nothing reaches SQLite, the outbox or sync until the receipt is saved. Enter on an empty product in the last blank row, or Shift+Enter from anywhere, runs the existing per-row `sellStock` path with the same validation and stock updates. Esc twice discards the in-memory receipt.
- **Shortcut hint bar and footer summary** — the key hints are pinned to the bottom of the entry area so they do not take space from the item rows or overlap any component, and the footer shows committed item and total unit counts. The Sale view no longer scrolls as a page; only the row list scrolls internally when it grows.
- **Optional `customer_name`** — stored next to `reference_number` on every sale row in local SQLite, the Rust outbox payload, the sync push wire format, and Postgres. Shown in the transaction ledger and the session entry log.

### Database

- Local SQLite `0009_add_customer_name` (with a guarded `ALTER TABLE` for existing desktop databases) and server Alembic `0008_add_customer_name`. Both columns are nullable, so existing rows and older clients keep working.

### Tooling

- **No floating UI Lab button** — the desktop app no longer shows an entry button over the running UI. The development-only gallery remains available with Ctrl/Cmd+Shift+L and the `?ui-lab=1` / `?ui-lab=<entry-id>` deep links.
- All workspace versions aligned at 1.3.7: `package.json` (root + desktop/web/mobile/ui/shared-types), `tauri.conf.json`, `Cargo.toml`, `package-lock.json`, the three `.env.example` files, the Sidebar rail badge, GenesisWizard footer and the LoginView version assertion.

## [1.3.6] — 2026-11-03

### Fixed — Splash Centering & UI Lab Entry

- **The boot splash is centred in the window** — `SplashScreen` now renders through a portal to `document.body`. `.it-view-enter` keeps `transform: translateY(0)` via `animation-fill-mode: both`, and a transformed ancestor becomes the containing block for `position: fixed` descendants, so the splash was laid out against the animated content wrapper (zero-height at the top of the content area) instead of the viewport. Desktop auth loading and web token hydration now show the splash in the middle of the window.
- **The UI Lab no longer shows a button in the app** — removed the floating `UI LAB` button that appeared over the running application. The development-only gallery is still available with Ctrl/Cmd+Shift+L or the `?ui-lab=1` / `?ui-lab=<entry-id>` deep links, and remains compile-time gated behind `import.meta.env.DEV` so it is dead-code eliminated from production builds.

### Tooling

- All workspace versions aligned at 1.3.6: `package.json` (root + desktop/web/mobile/ui/shared-types), `tauri.conf.json`, `Cargo.toml`, `package-lock.json`, the three `.env.example` files, the Sidebar rail badge, GenesisWizard footer and the LoginView version assertion. The `scripts/check_versions.js` gate passes (`Versions OK: 1.3.6`).
- Tests updated: `SplashScreen` asserts it portals outside the caller's tree, and the UI Lab test now verifies there is no visible entry button and that the keyboard shortcut opens the gallery.

## [1.3.5] — 2026-11-03

### Added — Development UI Lab & Boot Splash

- **UI Lab component gallery (development only)** — `apps/desktop/src/uiLab/` mounts a searchable gallery of every screen, dialog, wizard and state, rendering the real application components through `LabShell` so each preview matches its true Sidebar + Header + content placement. It is loaded from `main.tsx` behind `import.meta.env.DEV`, which Vite replaces with `false` for production builds, so the lazy import and all lab code are dead-code eliminated from shipped bundles.
- **Startup scenario previews** — any screen can be pinned as the next boot scenario (persisted in `localStorage`). While a scenario is active, `App.tsx` skips genesis/auth bootstrap, store loading, background sync and reconnect sync, so previews never touch a real database, auth record or server.
- **Mock response profiles** — the lab intercepts Tauri commands and answers them from fixtures with `realistic`, `empty`, `slow` (1.2s) and `error` profiles, including a mock boot splash.
- **Shared `SplashScreen` component** — new export in `packages/ui` used by the desktop auth-loading state (replacing the plain "Loading…" text), the web app while the session token hydrates (previously a blank page), and the UI Lab. Shows the brand mark, caption, spinner and status label full-screen.
- **Genesis wizard preview hooks** — `GenesisWizardProps` is exported and accepts optional `initialMode` / `initialStep`, so the lab can open the first-run wizard directly on any setup mode or step without changing production defaults.
- **Coverage guard** — `UiLabCoverage.test.ts` fails when a view/component file exists without a matching `LAB_ENTRIES` registration, keeping the gallery complete as new screens are added.

### Changed — Layering

- **Tooltips and toasts paint above every overlay** — both now use `z-index: 999999` (previously 9999 and 300), so they are no longer clipped behind the store-switch overlay (9999), modals (200) or the development UI Lab (99999).

### Tooling

- All workspace versions aligned at 1.3.5: `package.json` (root + desktop/web/mobile/ui/shared-types), `tauri.conf.json`, `Cargo.toml`, `package-lock.json`, the three `.env.example` files, the Sidebar rail badge, GenesisWizard footer and the LoginView version assertion. The `scripts/check_versions.js` gate passes (`Versions OK: 1.3.5`).

## [1.3.4] — 2026-09-28

### Fixed — Genesis First-Run Layout

- **The first-run setup screen fills the window** — `.genesis-screen` now stretches (`flex: 1 1 auto`, `min-width: 0`, `width/height: 100%`) instead of being laid out against `min-height: 100vh`, which left the card off-centre and clipped on short windows; `.genesis-center` scrolls internally (`overflow-y: auto`, `min-height: 0`) and `.genesis-card` centres with `margin: auto`. The role-selector chips stay on one line (`flex-wrap: nowrap`, `flex: 1 1 auto`, tighter padding) so the wizard fits without horizontal overflow.

### Fixed — Database Migration System

- **One source of truth per database** — `infra/migrations/` is the only migration system for the central PostgreSQL database and `packages/storage/storage/migrations/` the only one for local SQLite. `services/api/migrations/*.sql` (hand-applied `psql` scripts) is removed; the day-book tables it duplicated were already in the chain, and the tsvector column/indexes it created are now created by revision `0007_fts_and_composite_indexes`.
- **PostgreSQL 0007 actually runs** — `sa.TSVECTOR()` does not exist and was replaced with `sqlalchemy.dialects.postgresql.TSVECTOR`; two composite indexes were created on a nonexistent `transactions` table and now target `inventory_transactions`; `ix_transactions_store_product_occurred` duplicated 0002's `ix_inv_tx_store_prod_date` and is gone. The revision also adds the delta-sync/dashboard indexes the models declare but no migration created (`ix_products_updated_at`, `ix_inv_tx_movement_date`, `ix_stock_balances_updated_at`, `ix_stock_balances_store_product_bucket`, `ix_sync_receipts_received_*`, `ix_products_category_active`, `ix_products_store_quantity`). Every statement is `IF [NOT] EXISTS`, the trigger/function use `CREATE OR REPLACE`, and the legacy trigger from the removed raw SQL is dropped so exactly one maintains `products.ts_vector`.
- **PostgreSQL revision ids fit `alembic_version`** — the id exceeded the `VARCHAR(32)` column and made the chain unusable; it is now `0007_fts_and_composite_indexes`.
- **PostgreSQL 0004 constraint names** — the `users` table was rebuilt through a temporary `_users_new`, so its primary key and unique constraints were named `_users_new_*` (and, on PostgreSQL 17+, so were the `NOT NULL` constraints). They are now named explicitly and any leftover temporary name is renamed after the table rename, in both directions.
- **Local SQLite gained the desktop schema** — `kv_store`, `day_books`, `day_book_entries`, `daily_stock_snapshot` (+ its two triggers), `users.assigned_store_id` and 11 query indexes existed only inside the Tauri Rust bootstrap, so a database created by `alembic upgrade head` was missing objects the desktop app writes to at runtime. Revisions `0007_reconcile_desktop_schema` and `0008_add_query_indexes` define them, with guarded creation so an already-bootstrapped database is untouched.
- **Cloud restore no longer drops every user** — `apply_restore_critical` inserted into `users.assigned_store_id`, a column declared by no schema anywhere; the error was discarded, so restores silently created nothing. The column now exists.
- **Desktop startup creates the schema** — `run()` did not call `ensure_schema_tables()`, so a fresh install started against an empty database and the following startup steps failed silently. It also ran a duplicate ad-hoc `CREATE INDEX` batch; those statements, the ad-hoc column-repair list and the second, conflicting `kv_store` definition are removed now that the chain owns them.
- **The two systems can no longer disagree** — the Rust bootstrap records the canonical revision in `alembic_version`, so `alembic upgrade head` is a no-op on a desktop-bootstrapped database and applies the next revision normally. Both sides are guarded by tests: `packages/storage/tests/test_migrations.py` and `bootstrap_creates_every_object_the_desktop_requires` in `lib.rs`.
- **Migrations run from the repository root** — `infra/migrations/env.py` and the SQLite `env.py` put their package roots on `sys.path` themselves and read the URL from `ALEMBIC_DB_URL` / `ALEMBIC_SQLITE_URL`, so `alembic -c infra/migrations/alembic.ini upgrade head` works without `cd infra/migrations` and without an editable install. The `alembic.ini` post-write hooks pointed at POSIX-only `.venv/bin` paths that do not exist on Windows and are removed.
- **Autogenerate no longer proposes dropping `day_books`** — `DayBook`/`DayBookEntry` were missing from `infra/migrations/env.py`, so the tables were invisible to the model metadata.

## [1.3.3] — 2026-09-28

### Fixed — Search Freeze, Store Sync & Dashboard Tabs

- **Search keystrokes never block the UI** — all 18 search/list Tauri commands are now `async` (run off the main thread), the FTS index is ensured once at startup instead of on every search, and the FTS-miss fallback reuses the already-held DB connection via a LIKE-only helper (no mutex re-acquire, no second FTS pass). Seeded 5,000-product regression test reports through an mpsc channel with a 5s deadlock guard and asserts no-match p95 ≤ 250 ms (measured 60 ms, previously 117 ms under the global DB mutex).
- **Stale results & IPC storms in Receive/Sale/PhysicalCount** — out-of-order search responses are dropped (`searchSeqRef`), the backend round-trip is skipped when the local store-scoped list already has the match, pending debounced searches are cancelled on unmount, and the barcode buffer in `useGridKeyboardFlow` is capped (64 chars / 250 ms burst). New vitest keeps the product field editable through bursts of bad characters with bounded backend calls.
- **Store sync durability** — failed store pushes are re-queued after the processing loop with a 30s retry timer (no tight retry loop) and a 30s store-push timeout with null-result checking; `_reconcileStores` heals `Auto Store (...)` placeholders before the push loop; `create_store` is idempotent for matching id+code (returns the existing store instead of failing).
- **Dashboard store tabs follow the system design** — letter avatar replaced by a lucide `Store` icon (amber when selected), sharp amber-card selected state with a 2px amber underline, unregistered-store badge preserved, dead `.store-tab__code` styling removed; stale app icons replaced.
- **Tooling** — Prettier `endOfLine: "auto"` across all five workspaces so the pre-push hook passes on Windows (CRLF) checkouts; all workspace versions aligned at 1.3.3 (gate: `scripts/check_versions.js`).

## [1.3.0] — 2026-09-24

### Added — Desktop Performance & UX

- **Analytics aggregated in SQLite (`get_dashboard_analytics`)** — new Tauri command computes KPIs, stock trend, category distribution, most-sold products, low-stock alerts, and recent activity inside Rust/SQLite with bounded date-range queries. `DashboardView` no longer ships the full product + ledger catalogues over IPC to aggregate in JS; it fetches one payload via the new `tauriDashboardService` (`emptyAnalytics()` fallback outside the desktop runtime).
- **Products category filter** — server-side filtering: `get_products_paginated` / `get_products_count` accept an optional `category`; new `get_product_categories` command feeds the filter dropdown; mutations refresh the category list so newly created categories are immediately selectable. Pagination resets when search or category changes.
- **Dashboard date-range picker** — KPIs, charts, and activity can be scoped to a custom range (defaults to the last 7 days).
- **ProductModal keyboard submit** — Enter from any text field submits explicitly; native Enter behavior preserved inside `<select>`, `<textarea>`, and on checkboxes/radios/buttons. Footer buttons are `type="button"` so they can no longer implicitly submit the form.

### Changed — Accessibility & Keyboard Flows

- **Modal focus management** — focus lands on the first control in the body on open, Tab/Shift+Tab cycle within the dialog, Escape closes, and focus is restored to the trigger element on close.
- **Login keyboard flow** — Enter in Username advances to Password, Enter in Password submits (native form submission), username autofocus on mount, and a re-entrancy guard blocks double submits while loading.

### Fixed

- README install glob for `.rpm` assets matches the real artifact names (`invenTory-*.rpm` alongside `invenTory_*.rpm`).

## [1.2.1] — 2026-09-24

### Fixed — Release Pipeline & Linux Updater

- **Linux releases ship `.deb` and `.rpm` again** — the v1.2.0 pipeline only uploaded `bundle/appimage/` globs, so deb/rpm stopped being published (v1.1.7 had shipped manifests with no installers at all).
- **Strict AppImage CI gate** — new `Verify AppImage executable + launch (Linux)` step fails the build if the AppImage is missing, not executable after `chmod +x`, or cannot start under Xvfb (previously masked by `|| true`).
- **Complete Linux build dependencies** (`build-essential`, `libssl-dev`, `libxdo-dev`, `libayatana-appindicator3-dev`, `libfuse2`, …) plus `NO_STRIP=true` so linuxdeploy cannot corrupt the AppImage ELF during bundling.
- **Version/tag consistency gate** — new `scripts/check_versions.js` runs in CI and blocks releases when `tauri.conf.json` / `Cargo.toml` / `apps/desktop/package.json` disagree or the git tag ≠ `v<version>`.
- **Release fail-fast checks** — AppImage + `.AppImage.sig` + `.deb` + `.rpm` must exist before upload; updater manifests are now generated with `jq` and validated instead of shell heredocs.
- Removed obsolete `plugins.updater.dialog` config (ignored by `tauri-plugin-updater` v2).
- **Docs** — README documents Linux install (`chmod +x`, `libfuse2`/`libfuse2t64`, `--appimage-extract-and-run`) and auto-update limitations (AppImage-only updates; executable bit; published releases only).

### Verified

- The configured updater `pubkey` matches every shipped signature (v1.1.5 → v1.2.0, keyid `c584a74f0064d800`); full Ed25519 verification of the published v1.2.0 AppImage against the configured pubkey succeeds. No key rotation required.

## [1.2.0] — 2026-09-23

### Changed — Visual-Only Redesign (No Logic Changes)

This is a **non-breaking, visual-only** release. No business logic, state management, API calls, data models, routing logic, or validation rules were modified. All components retain their existing props, events, behavior, and accessibility affordances. Feature flags, permission checks, and conditional rendering are preserved exactly as in v1.1.8. Only presentation-layer code (styles, markup structure, class names, design tokens) was touched.

#### Design System (Source of Truth: `inven-Tory___Redesign.html` v1.2.0)

- **Tokens (`packages/ui/src/tokens.css`)** — Imported `Space Grotesk` / `IBM Plex Mono`, set all radii to sharp `0px`, mapped palette to reference:
  - Light: `paper #EFF1EC`, `paper-raised #F7F8F5`, `surface #FFFFFF`, `line #DCE0D9`, `line-strong #C4CAC0`, `text #14181C`, `muted #62685F`, `faint #92978C`, `amber #DB8A2A` / `amber-ink #7A4A0F` / `amber-tint #FBEEDB`, `teal #1F5B54` / `teal-tint #E2EEEB`, `green #2E7D4F` / `green-tint #E4F1E7`, `red #B3402F` / `red-tint #F7E6E2`
  - Dark: `paper #14171B`, `paper-raised #1A1E23`, `surface #1B1F24`, `line #2B3038`, `line-strong #3A404A`, `text #ECEEE9`, `muted #9AA097`, `faint #6B7169`, tints `#3A2A12` / `#16302B` / `#16301F` / `#341915`
  - Added raw reference variables `--ink`, `--ink-soft`, `--ink-line`, `--paper`, `--surface`, `--line`, `--amber`, `--teal`, etc. and mapped all `--it-*` tokens to them. Focus ring now uses `2px solid var(--amber)` + `teal-tint` shadow, matching reference.
  - Dark mode supports both `data-theme` attribute and `prefers-color-scheme` fallback, per reference.

- **UI Package Components** — restyled injected CSS to match reference sharp corners, tints, and left-border tag treatment:
  - `Button.tsx` — primary now `amber #DB8A2A` with `#241300` text; secondary is `surface + line-strong` outline; destructive is `surface + red`; ghost is transparent; sizes `9px 15px` (md) / `6px 10px` (sm); sharp `0px` radius; amber/teal focus outlines.
  - `Card.tsx` — sharp `0px`, no shadow, `20px` padding; `StatCard` value is `24px` mono `600` with reference tint colors.
  - `Table.tsx` — header has `2px solid var(--ink)` bottom border, `11px` header text, `12px` body cells, `hover: var(--paper)`; sharp wrap.
  - `Badge.tsx` — mono `11px` `500`, `3px 8px`, left `2px` bar, tint backgrounds (`green-tint`, `red-tint`, `amber-tint`, `teal-tint`).
  - `TextInput.tsx` / `Select.tsx` — `12px` label `600` muted, `13.5px` input `9px 11px`, `1px solid var(--line-strong)`, sharp, `teal` focus + `teal-tint` shadow.
  - `Modal.tsx` — `0px` radius, `660px` lg, `12px 20px` header / `16px 20px` body/footer.
  - `LinearGridEntry.tsx` — ink-table header `2px`, `amber-tint` active row, mono inputs.
  - `EmptyState.tsx` — dashed `line-strong`, `paper` background, `54px 20px` padding, sharp.

- **Desktop Layout (`apps/desktop/src/index.css` + `App.tsx`)** — Rebuilt shell to reference `.shell` / `.rail` / `.col` / `.topbar` / `.content` while preserving existing class names for test compatibility:
  - `app-container` is now flex row `100vh` with `rail` sidebar + `col` main column; `app-body` is the `col`; `app-header` is `topbar` (`64px`, `paper-raised`, `1px solid line`); `app-content` is `content` (`26px 30px 60px`, `paper` background).
  - Sidebar (`Sidebar.tsx`) is now `252px` ink (`#12161B`) rail with `amber` mark, `v1.2.0` chip, captions (`Overview` / `Stock operations` / `Records`), `amber` active bar (`3px`), `11px 14px` nav items, `ink-soft` hover/active, `More` collapsible and `rail-foot` with green dot; collapsed is `68px` with centered icons and tooltips.
  - Header (`Header.tsx`) is now topbar with `search` input-button (`280px`, mono `12.5px`, surface+line), `status-chip` pills (`11px` mono, `5px 9px`, green/amber dots, dashed sync-time), `store-tag` (`ink` + amber code `10.5px` mono), user menu (theme toggle) preserved.
  - Added reference utilities: `.sheet` (`20px` padded card), `.kpi` / `.kpi-row`, `.info-bar`, `.search`, `.tab-toggle`, `.stepper`, `.empty-state`, `.log-empty`, `.grid-2`, etc., so any view using those class names automatically matches the reference.

#### Screens Redesigned (Desktop)

All screens listed in the task scope were restyled via tokens + layout + component CSS. No view logic was changed:

- **Sign in** — `LoginView.tsx` now renders reference `login-topbar` (`56px`, `paper-raised`) + `login-card` (`380px`, sharp, `30px 32px`) with amber mark and mono version chip; form uses new field styles and `amber` primary button.
- **Dashboard** — KPI tiles now `12px` grid gap with `24px` mono values and `11px` delta; stock-trend, category, and status charts sit in `sheet` panels; `view-header` is `21px 600` title + `13px` subtitle, `22px` bottom margin.
- **Create product** — sheet with `14px` required fields, `field-row` 2-col, `amber` primary `Add product`, import dropzone `dashed line-strong` + `paper` background, template table `11px` header with `required Yes` in green.
- **Receive stock** — `entry-wrap` (`1fr 300px`) with entry table (`mono 13px` inputs, `amber-tint` active row, `row-num` faint) + `All products` side panel (`pill-qty`).
- **Sale / issue** — same `entry-wrap` but `Receipt no. required` hint in faint, `red` sale tags, qty inputs.
- **Physical count** — `Counted qty` column (`130px`) with immediate-adjustment enter handling preserved.
- **Products catalogue** — full-width `search` (100%), table with `My Store` / `Katwe-Store` / `Total` cols and pagination chips, `Products` title + `Add product` amber CTA.
- **Day books** — daily logs table with `2px ink` header, `Opening` / `Closing` numeric, `Pending amber` / `Closed green` tags, `View` outline buttons.
- **Transactions ledger** — `Stock movement` table with `Date/time` / `Type` (green `Receive` / red `Sale`) / `Bucket Available` / `Qty` mono colored / `Reference` / `Sync` (`Accepted green` / `Pending amber`) / `Transaction ID` faint.
- **Settings** — `System settings` sheets: user card with `46px` teal-tint avatar, `Izaek Mandem` / `@admin` / `teal Global admin` + `Sign out` danger; `Interface theme` switch (`teal` track, `44×24`); `Store management` table (`Code mono muted` / `Active green` / edit/deactivate icon-btns); `App updates` `info-bar` with sync icon.
- **Returns** — `Customer & supplier returns` with `tab-toggle` (`Customer return amber active` / `Supplier return`), `Stock condition` select, `stepper` qty (`38px` btns, mono value), `Original transaction reference` hint, `Process return` with rotate icon, `Entry log` empty `70px` centered.
- **Transfers** — `Inter-store transfers` with `Transfer list (0)` amber + `New transfer` outline, `Filter status` select, `empty-state` dashed (`No transfers found`).
- **Damage & quarantine** — `760px` centered sheet with `Source bucket` / `Destination bucket` selects, `stepper` qty, `Reason for movement` textarea, full-width `Transfer between buckets` amber button with transfer icon.

#### Version Bump

- `package.json` (root, `apps/desktop`, `apps/web`, `apps/mobile`, `packages/ui`, `packages/shared-types`) — `1.1.6` → `1.2.0` (desktop `1.1.7` → `1.2.0`)
- `apps/desktop/src-tauri/Cargo.toml` + `tauri.conf.json` — `1.1.7` → `1.2.0`
- `apps/desktop/.env.example` + `apps/web/.env.example` — `VITE_APP_VERSION 1.1.4` → `1.2.0`
- `README.md` badge — `v1.1.0` → `v1.2.0`
- `Sidebar` brand chip and `LoginView` topbar chip now show `v1.2.0`
- Title bar / Tauri window title now reflects `1.2.0` via `tauri.conf.json`

#### Testing

- Unit: `npm test` — **258 / 258** passed (`apps/desktop` 258, `packages/ui` 29, `apps/web` + `apps/mobile` + `shared-types` no-op)
- Typecheck: `npm run typecheck` — **pass** (all workspaces)
- Lint: `npm run lint` — **pass** (0 errors)
- Build: `npm run build --workspace=@invenTory/desktop` — **pass** (`tsc && vite build`, 2321 modules, `26.46 kB` CSS)

#### Screens Touched (Files Changed)

- `packages/ui/src/tokens.css` — full token redesign
- `packages/ui/src/components/Button.tsx`, `Card.tsx`, `Table.tsx`, `Badge.tsx`, `TextInput.tsx`, `Select.tsx`, `Modal.tsx`, `LinearGridEntry.tsx`, `EmptyState.tsx` — style-only updates
- `apps/desktop/src/index.css` — shell/rail/topbar/content + sheet/kpi/chip/form/entry overrides
- `apps/desktop/src/App.tsx` — flex row shell (visual-only, no logic)
- `apps/desktop/src/components/Sidebar.tsx` — rail branding + grouped nav + amber active bar
- `apps/desktop/src/components/Header.tsx` — topbar search + status-chip + store-tag
- `apps/desktop/src/views/LoginView.tsx` — login-topbar + login-card layout
- Version files: `package.json` (×6), `Cargo.toml`, `tauri.conf.json`, `.env.example` (×2), `README.md`

#### Notes

- No `CHANGELOG.md` existed previously; this entry establishes it.
- All 13 scoped screens now match the static HTML reference artifact's CSS custom properties (`--ink`, `--paper`, `--amber`, `--teal`, `--green`, `--red`, `--font-ui Space Grotesk`, `--font-mono IBM Plex Mono`, `--radius 0px`, `prefers-color-scheme` / `data-theme` handling) while keeping every existing test green.

---

## [1.1.7] — 2026-09-21

- Hotfix: upload installer + sig files as release assets so the updater can actually download them (#59).

## [1.1.6] — 2026-09-21

- Fix: add `VITE_API_BASE_URL` to release build env (fixes blank-window in shipped builds).
- Version bump to 1.1.6.

## [1.1.5] — 2026-09-20

- Server logging cleanup, data-wipe integrity and UI icon cleanup.

## [1.1.4] — 2026-09-19

- Release prep + CI blank-window diagnostics.

## [1.1.0] — 2026-09-18

- Initial inventory management release with offline-first multi-store support, event ledger, sync, and role-based access.
