# Sync, linking, backup/restore and API security audit — 1.5.0

Companion to issue #88 and the 1.5.0 release notes. This file records what
1.5.0 changes, which scenario is covered by which test, and what is still open.
Status values:

- **tested** — automated test in the repo, named after the scenario.
- **manual** — implemented, needs the manual QA checklist to confirm.
- **open** — known gap, deliberately not fixed in 1.5.0.
- **n/a** — scenario does not exist in this codebase.

Scenario IDs come from the 1.5.0 work order. Where an ID's exact wording was
not available while implementing, the row states the interpretation used.

## Scope of the 1.5.0 change

| Area | Before | 1.5.0 |
| --- | --- | --- |
| Tenant boundary | none; every user saw every row | `tenants` table, `tenant_id` on all tenant-owned rows, JWT carries `tenant_id` |
| Account creation | `POST /genesis` overwrote user/store/password | create-only, requires a single-use setup code |
| Setup codes | none | hashed, 7-day, single-use, issued by `app.cli` |
| `/restore/preview` and `/restore/start` | credentials in the request body, no auth | Bearer token only, rate limited |
| Login / refresh / claim | unlimited | per-IP and per-username sliding window plus lockout |
| Desktop linking | signed in with a raw fetch and discarded the tokens | caches the real JWT in the OS keychain (`loginToServer`) |
| Push attribution | client `user_id` replaced the authenticated user id | authenticated account owns the row; client id stored as `operator_ref` |
| Push destination | any `store_id`/`device_id` accepted | rejected with 403 unless the row belongs to the caller's tenant |
| Pull / restore / status | global rows | filtered by the token's tenant |
| Backup | `pg-backup` container | host `pg_dump` (see `docs/DEPLOYMENT.md`) |

## L — linking (desktop ↔ server)

| ID | Scenario (interpretation) | Status | Evidence |
| --- | --- | --- | --- |
| L1 | Link a fresh device with URL + server credentials | manual | Settings → Sync & server; `loginToServer` caches the session |
| L2 | Unlinked device cannot pull/push | tested | `test_E2_restore_endpoints_require_auth`, `test_auth.py` |
| L3 | Correct setup code creates the first account and burns the code | tested | `test_L3_valid_setup_code_creates_tenant_account_and_burns_code` |
| L4 | Expired, used, wrong or missing code is rejected; repeated attempts lock out | tested | `test_L4_expired_and_used_codes_are_rejected`, `test_L4_claim_lockout_after_repeated_bad_codes` |
| L5 | Code replay after success creates nothing | tested | same as L3 |
| L6 | Linking stores no password, only URL/username/refresh token | manual | keychain only; `linked_username` is the only plain value |
| L7 | Same URL, same account re-link keeps pending outbox | manual | `ServerSection` re-authenticates without touching outbox |
| L8 | Same URL, different account warns before switching | manual | conflict dialog in `ServerSection` |
| L9 | Different URL with pending events warns before switching | manual | conflict dialog in `ServerSection` |
| L10 | Device already registered to another account shows an explicit error | manual | `loginToServer` error path |
| L11 | Offline app keeps queuing, never drops, and syncs after reconnect | tested | `tauriSyncService.test.ts`, `SyncService.test.tsx` |
| L12 | Token expiry offline does not block local work | tested | `AuthService.test.tsx` |
| L13 | Restored-from-backup instance is shown as not linked | tested | `appSettings.test.ts` |
| L14 | Unlink clears the stored URL and username | manual | "Change…" flow |
| E4 | Refresh rotates a usable access token | tested | `test_auth.py` |

## G — genesis / first account

| ID | Scenario | Status | Evidence |
| --- | --- | --- | --- |
| G1 | Genesis requires a setup code (422 without one) | tested | `test_E1_genesis_requires_code_and_never_overwrites` |
| G2 | Genesis creates tenant, store, admin and web device | tested | same test |
| G3 | Second genesis cannot change the password or role | tested | same test |
| G4 | CLI issues a code once and stores only its hash | tested | `test_G4_setup_codes_are_random_and_stored_hashed` + `app.cli setup-code-issue` |

## R — backup and restore

| ID | Scenario | Status | Evidence |
| --- | --- | --- | --- |
| R1 | Local backup file is created and readable | tested | `BackupScheduler.test.ts` |
| R2 | Restore validates the file before touching data | tested | `RestoreImplementation.test.ts` |
| R3 | Restore keeps unsynced outbox events unless the user confirms a count | **open** | `rollback_restore` still clears `outbox_events` unconditionally |
| R4 | Restore is idempotent when re-run | manual | restore writes upserts |
| R5 | Restored data keeps tenant attribution | manual | server restore filters by tenant |
| R6 | `/restore/preview` counts only the tenant's rows | tested | `test_T3_pull_and_restore_only_see_own_tenant` |
| R7 | `/restore/start` returns a token without body credentials | tested | `test_E2_restore_works_with_token_and_no_body` |
| R8 | Restore endpoints are rate limited | tested | `test_E2_restore_endpoints_require_auth` + limiter in `admin.py` |
| R9 | Cancel does not delete server data | manual | `cancel_restore` is a no-op |
| R10 | Host `pg_dump` / `pg_restore` procedure | manual | `docs/DEPLOYMENT.md` §9 |
| R11 | Rollback of migration 0010/0011 | tested | `test_migration_0010.py`, `test_migration_0011.py` |

## S — sync

| ID | Scenario | Status | Evidence |
| --- | --- | --- | --- |
| S1 | Push is idempotent by `transaction_id` | tested | `test_sync.py` |
| S2 | Partial batch accepts the good items and rejects the bad ones | tested | `test_sync.py` (SYNC-012) |
| S3 | Pull delta uses `since` + `server_time` cursor | tested | `test_sync.py` |
| S4 | Pull is paginated without gaps or duplicates | tested | `test_sync.py` |
| S5 | Push rejects another tenant's store | tested | `test_T1_push_rejects_another_tenants_store` |
| S6 | Push rejects another tenant's device | tested | `test_T2_push_rejects_another_tenants_device` |
| S7 | Authenticated account owns every ingested row | tested | `test_T3_balance_rows_are_written_to_the_pushing_tenant` |
| S8 | Desktop local operator id is preserved, not used for authorisation | tested | same test (`operator_ref == "1"`) |
| S9 | Pull/restore/status never leak another tenant's rows | tested | `test_T3_pull_and_restore_only_see_own_tenant` |
| S10 | Products pushed by a client cannot overwrite another tenant's product | tested | push product guard (403) |

## T — tenancy

| ID | Scenario | Status | Evidence |
| --- | --- | --- | --- |
| T1 | Store from another tenant | tested | see S5 |
| T2 | Device from another tenant | tested | see S6 |
| T3 | Reads are tenant-filtered | tested | see S9 |
| T4 | A token minted for tenant A cannot act as tenant B's user | tested | `get_current_user` tenant-mismatch branch |

## E — endpoints and security

| ID | Scenario | Status | Evidence |
| --- | --- | --- | --- |
| E1 | `/genesis` cannot overwrite an existing account | tested | `test_E1_genesis_requires_code_and_never_overwrites` |
| E2 | `/restore/*` requires a Bearer token | tested | `test_E2_restore_endpoints_require_auth` |
| E3 | Login is rate limited and locks out | tested | `test_auth.py` rate-limit cases |
| E4 | Refresh is rate limited | tested | `test_auth.py` |
| E5 | Unauthenticated routes are only health/login/refresh/claim | manual | route inventory in `main.py` |
| E6 | Production refuses the default `SECRET_KEY` | tested | `test_config.py` |
| E7 | Setup codes are never stored in plaintext | tested | `code_hash` only; see `app/core/setup_codes.py` |
| E8 | Client IP is the real client, not Caddy | manual | Caddy `X-Forwarded-For` + `FORWARDED_ALLOW_IPS`; see `docs/DEPLOYMENT.md` §12 |

## Open items (must be closed before 1.5.0 is declared done)

1. **R3** — `rollback_restore` in `apps/desktop/src-tauri/src/lib.rs` still
   deletes `outbox_events` without reporting how many unsynced events are lost.
   Fix: count pending rows first and require an explicit confirmation that
   states the count.
2. **REST read isolation** — `GET /products`, `/stores`, `/devices`,
   `/dashboard/*`, `/day-books` and search still return rows for every tenant.
   Writes are stamped with `tenant_id`, but list queries need the same filter
   before a server hosts more than one company.
3. **Refresh-token revocation** — there is no `jti`/blacklist yet; a stolen
   refresh token stays valid until it expires.
4. **Desktop setup-code field** — the claim endpoint exists and is tested, but
   `ServerSection` does not yet offer a "first account" path that sends a setup
   code; the CLI or the web is still required for the very first account.
5. **L14 / E5** — manual QA only; no automated coverage for the unlink flow or
   the route inventory.
6. **`/docs` exposure in production** — 404 unless `ENABLE_DOCS=true`, but this
   was not re-verified against the running VPS.

## Manual QA checklist

1. Fresh install → Settings → Sync & server → link with URL, username, password.
   Expect "Connected and synced." and a token in the OS keychain.
2. Kill the API, create a sale, reconnect. Expect the event to stay pending and
   then sync; no event is lost.
3. `python -m app.cli tenant-create` then `setup-code-issue`; claim the tenant
   from a second device. Expect 201 once, 409 on replay.
4. `POST /api/v1/genesis` twice with the same code. Expect the second call to
   fail and the first password to still work.
5. `POST /api/v1/restore/preview` with no header → 401; with a token → 200.
6. Six bad logins → 429 with `Retry-After`.
7. Push an event whose `store_id` belongs to another tenant → 403.
8. Run the host backup and restore from `docs/DEPLOYMENT.md` §9 on a scratch
   database.
