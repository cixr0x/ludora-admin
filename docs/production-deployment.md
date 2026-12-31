# Ludora Admin Production Deployment Runbook

Last verified: 2026-07-14

Use this runbook to deploy or recover the Ludora admin application and its private Codex-compatible API on the dedicated Google Cloud VM.

See [API error logs](api-error-logging.md) for journal persistence, proxy tracing activation, and request correlation on both production VMs.

## Production Target

| Setting | Value |
| --- | --- |
| GCP project | `ludora-501213` |
| Instance | `ludora-admin-img-20260714-105613` |
| Zone | `us-central1-a` |
| Machine type | `e2-small` |
| Boot disk | 30 GB |
| Source machine image | `ludora-admin-img` |
| SSH user | `robertorojas87` |
| External IP | `34.55.19.20` |
| Public URL | `https://admin.ludora.bobbycrimson.com` |
| Admin checkout | `/opt/ludora/ludora-admin` |
| Codex API checkout | `/opt/ludora/codexapi` |
| Admin service | `ludora-admin-service.service` on `127.0.0.1:4001` |
| Codex API service | `codexapi.service` on `127.0.0.1:3001` |
| nginx site | `/etc/nginx/sites-available/ludora-admin` |

Connect from a workstation with:

```powershell
gcloud compute ssh robertorojas87@ludora-admin-img-20260714-105613 --project ludora-501213 --zone us-central1-a
```

The active instance was restored on 2026-07-14 from machine image `ludora-admin-img`, whose source was the previous `ludora-admin` instance in `us-central1-c`. The previous instance is terminated and must not be used as a deployment target.

The public IP was reused by the replacement VM, so SSH clients may report a changed host key. The ED25519 fingerprint verified for the active instance on 2026-07-14 is:

```text
SHA256:sXB+umktCqke3Zb2t45KZbGONE2YbTi+Rhm+KQuMy8o
```

Confirm that exact fingerprint before accepting or refreshing a cached host key. Re-check it from a trusted Google Cloud path after any future VM replacement.

The external IP is not currently reserved as a static Compute Engine address. After any VM stop/start, verify the live IP and DNS before deploying or troubleshooting HTTPS:

```powershell
gcloud compute instances describe ludora-admin-img-20260714-105613 --project ludora-501213 --zone us-central1-a --format="value(networkInterfaces[0].accessConfigs[0].natIP)"
Resolve-DnsName admin.ludora.bobbycrimson.com -Type A
```

Both results must match. If the VM IP changes, report it and update DNS or reserve a static address with user approval before continuing.

## Architecture

```text
Internet
  |
  | HTTPS 443
  v
nginx
  |-- /               -> /opt/ludora/ludora-admin/ludora-admin-ui/dist
  `-- /api/*          -> http://127.0.0.1:4001/*
                              |
                              | OpenAI-compatible requests
                              v
                         127.0.0.1:3001
                           codexapi
                              |
                              v
                     Codex CLI account login
```

`codexapi` is private infrastructure for admin-service. It must never be proxied by nginx, bound to `0.0.0.0`, or opened in a GCP firewall rule.

## Guardrails

- Never print, copy into logs, or commit secret values from `.env` files or `~/.codex/auth.json`.
- Preserve the existing VM `.env` files during pulls and builds.
- Do not run `npm audit fix` as part of a deployment.
- Do not apply `database/schema.sql` to an existing database.
- Before any DDL or DML, provide the exact focused incremental SQL patch and wait for explicit user approval.
- Read-only database verification is allowed. Do not use a mutating endpoint as a smoke test.
- Run `ludora-admin-service.service` as `robertorojas87` and
  `codexapi.service` as its dedicated `codexapi` system account. Do not run
  either application service as `root` or `mcp13`.
- Keep the fixed ports: Codex API `3001`, admin service `4001`, HTTP `80`, and HTTPS `443`.
- If a required port is occupied by an unexpected process, report the owner before stopping anything.
- Preserve unrelated worktree changes. Stage and commit only deployment-related repository files.

## Required Configuration Files

The real files live only on the VM and must remain ignored by Git:

```text
/opt/ludora/ludora-admin/ludora-admin-service/.env
/opt/ludora/ludora-admin/ludora-discovery/.env
/opt/ludora/ludora-admin/ludora-admin-ui/.env.production
```

Set their permissions to owner-only:

```bash
chmod 600 \
  /opt/ludora/ludora-admin/ludora-admin-service/.env \
  /opt/ludora/ludora-admin/ludora-discovery/.env \
  /opt/ludora/ludora-admin/ludora-admin-ui/.env.production
```

The admin-service `.env` must contain the existing application credentials plus these production values. All non-embedding AI calls use the private loopback CodexAPI service; do not configure an official OpenAI Responses or Chat Completions fallback:

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=4001
CORS_ORIGIN=https://admin.ludora.bobbycrimson.com
CODEX_API_BASE_URL=http://127.0.0.1:3001/v1
CODEX_AI_MODEL=gpt-6.1-terra
LUDORA_DISCOVERY_RUNNER=local
LUDORA_DISCOVERY_PACKAGE_DIR=/opt/ludora/ludora-admin/ludora-discovery
LUDORA_DISCOVERY_PYTHON=/opt/ludora/ludora-admin/ludora-discovery/.venv/bin/python
LUDORA_DISCOVERY_ENV_FILE=/opt/ludora/ludora-admin/ludora-discovery/.env
LUDORA_DISCOVERY_BROWSER_FETCH_TIMEOUT_SECONDS=120
LUDORA_DAILY_ITEM_DISCOVERY_ENABLED=true
LUDORA_CONTINUOUS_ITEM_UPDATE_ENABLED=true
LUDORA_CONTINUOUS_ITEM_UPDATE_CONCURRENCY=3
LUDORA_CONTINUOUS_ITEM_UPDATE_POLL_SECONDS=1
LUDORA_CONTINUOUS_ITEM_UPDATE_LEASE_SECONDS=300
LUDORA_CONTINUOUS_ITEM_UPDATE_ITEM_TIMEOUT_SECONDS=120
LUDORA_COVER_FLATTENING_WORK_DIR=/tmp/ludora-cover-flattening
LUDORA_WEB_BOT_AUTH_ENABLED=true
LUDORA_WEB_BOT_AUTH_IDENTITY_ORIGIN=https://admin.ludora.bobbycrimson.com
LUDORA_WEB_BOT_AUTH_CONTACT_EMAIL=robertorojasmo@gmail.com
LUDORA_WEB_BOT_AUTH_PRIVATE_JWK_PATH=/etc/ludora/web-bot-auth/private-key.jwk
```

The discovery `.env` uses the same `CODEX_API_BASE_URL` and configures its intentional direct CodexAPI classifier with `CODEX_CLASSIFIER_MODEL=gpt-6.1-terra`. Configure official OpenAI only for embeddings: `OPENAI_API_KEY=<embeddings only>` and `OPENAI_EMBEDDING_MODEL=text-embedding-3-small`. `OPENAI_BASE_URL` and `OPENAI_TRANSLATION_MODEL` are compatibility aliases for the loopback CodexAPI URL and shared Codex model; they never select official OpenAI for generative calls.

The continuous updater is a supervised Python child of admin-service. The
admin service distributes eligible items daily from 3:00 AM across a 23-hour
window. Each due slot selects a store, and the worker refreshes that store's
stalest eligible product while atomically preserving the scheduled slots. It
uses a five-minute expiring lease and clears the claimed product's due time
after a successful update. The coordinator claims at most one item per poll
interval and allows up to three distinct stores to update concurrently. A
store stays reserved through persistence. Set
`LUDORA_CONTINUOUS_ITEM_UPDATE_CONCURRENCY` to an integer from 1 to 3, with
1 restoring serial processing. Continuous startup and recovery use the
exclusive PostgreSQL advisory lock. The coordinator and each active slot then
hold shared locks on the same key to exclude manual batch updates and other
continuous workers even if the coordinator connection drops. HTTP 429
responses trigger independent store cooldowns for Shopify and WooCommerce,
allowing the worker to continue with other stores,
including stores on the same platform, while the affected store recovers. Its
heartbeat, leases, attempts, store cooldowns, pause/resume controls, and hourly
staleness distribution are available under **Operations > Update Monitor**.
The worker heartbeat continues while items are running, and the current-item
field shows the oldest active attempt when its item row is available. The
monitor uses the coordinator heartbeat to decide whether the worker is healthy.
Pausing stops new claims, lets in-flight attempts finish, and releases the
coordinator lock for manual updates. The supervisor force-stops the worker if
it fails to drain within the longest active item timeout plus ten seconds.
The pause is process-local, so restarting
admin-service starts the automatic worker again when it is enabled by
configuration.

Each processing slot owns a database connection. With browser fetching
enabled, a slot starts its own Playwright browser and Node driver on its
first browser fetch, then reuses them for subsequent items. A slot recycles its
browser after 250 browser fallback fetches or six hours, whichever occurs
first. The recycle happens between item fetches and preserves the worker
session, database connection, coordinator lock, and current job. Review
`browser_fetch.recycle.started`, `browser_fetch.recycle.completed`, and
`browser_fetch.recycle.failed` entries in the item-update trace when validating
the lifecycle in production.

Mercado Libre affiliate lists (`ml_affiliate`) use a dedicated browser worker
for each uncached scan in discovery, manual updates and scheduled updates.
That worker runs headed Chrome on a private Xvfb display with TCP disabled.
Install the full Playwright browser and ensure `Xvfb` is on the service
account's path. The worker handles display selection and authentication.
No shared `DISPLAY` or system-wide Xvfb service is required.

The admin-service supervisor also applies a hard per-item watchdog outside
Python and Playwright. `LUDORA_CONTINUOUS_ITEM_UPDATE_ITEM_TIMEOUT_SECONDS`
defaults to 120, must be positive, and must remain shorter than
`LUDORA_CONTINUOUS_ITEM_UPDATE_LEASE_SECONDS`. For `ml_affiliate` stores with
multiple distinct list URLs, a cold lookup may need to page through several
lists. The watchdog allows one item timeout per list, capped at ten seconds
below the lease without shortening the normal timeout. With the default
300-second lease this gives two lists 240 seconds and three or more lists
290 seconds. The lease itself stays unchanged. Each attempt gets its own
deadline before slot setup begins. A success, failure, or deactivation clears
the matching deadline. On expiry, admin-service logs the attempt ID,
store-item ID, platform, configured deadline, and elapsed time. On POSIX, the
supervisor sends SIGKILL to the process group containing Python and the
Playwright driver. A detached Chromium process can survive that signal. On
Windows, the supervisor uses `taskkill /T /F`. The normal restart loop launches
a replacement worker after the child exits. The replacement records all
interrupted item attempts as `lease_lost`, clears their leases, and delays their
next update by at least 15 minutes.

### Per-store schedule rollout

The optional per-store mode uses the same store update eligibility and item leases.
Its daily 23-hour window starts at 03:00 America/Mexico_City and ends at 02:00
the following day. The scheduler calculates a deterministic cadence from each
store's eligible item count, writes one cursor for that store, and skips slots
elapsed before initialization. The worker advances past misses that are at least
one store interval late. Each poll can advance up to eight missed or empty
cursors, committing each store separately before looking at the next one.
Store cooldowns and failures retain their existing
backoff. A retry can use a remaining slot after backoff when the store has no
eligible first attempt waiting.

Apply the approved [cursor patch](../database/patches/20261127_001_add_per_store_update_schedules.sql)
and [unavailable-listing index patch](../database/patches/20261127_002_index_per_store_unavailable_refresh.sql)
before enabling the mode. Run the index patch separately in autocommit and verify
the new index is valid. For enrolled sitemap stores, the worker seeks the oldest
lockable row from each availability group using separate per-store indexes, then
leases the oldest of those rows. Set `LUDORA_CONTINUOUS_ITEM_UPDATE_PER_STORE=true`
on Admin service and restart it to enable both the scheduler and the worker. Confirm the
Monitor reports a completed generation for the current window and that separate
stores receive claims. The Monitor shows raw pending slots and the earliest
persisted due time. These figures include elapsed slots awaiting processing and
stores on cooldown. Due store cursors counts one per store, and other pending
slots subtracts those due cursors from all pending slots. The unscheduled count
includes eligible items at stores without a cursor in the active window. The manual schedule action initializes
the current window if needed and returns its completed run once established.
Between 02:00 and 03:00, the action returns a conflict.

To return to legacy scheduling, set the mode to false and restart Admin service.
The two modes use separate schedule-run keys, and the legacy worker uses the
existing item schedule. The existing manual schedule action can redistribute
legacy slots if the current day's schedule needs rebuilding.

### Daily item-discovery schedule

Local manual and scheduled item discovery has a hard browser deadline enforced
by admin-service outside Python/Playwright.
`LUDORA_DISCOVERY_BROWSER_FETCH_TIMEOUT_SECONDS` defaults to **120 seconds** and
must be positive and finite (at most 2147483.647 seconds, the Node timer limit).
Each fetch gets its own deadline covering page creation, navigation, rendering,
content extraction, browser recycling and `page.close()`. Browser startup and
final browser/driver cleanup also have individual deadlines. There is no total
deadline on a store or multi-store batch. Large Amazon listings can spend longer
loading all products; increase this setting if a verified legitimate single
browser operation needs more time. The HTTP discovery runner and continuous
item updater keep their existing timeout behavior.

Python emits small framed stderr lifecycle events scoped to the exact store
database `run_id`, URL and fetch ID; signals do not depend on trace commits.
URLs omit credentials, query strings and fragments. On expiry, admin-service
records a failed operation with the configured deadline, store/run identity,
phase and URL, and hard-kills the owned Python/Playwright/Chromium subtree.
On Linux, local item discovery launches through `ludora.operation_supervisor`,
which enables `PR_SET_CHILD_SUBREAPER` before creating the real operation worker.
Driver/browser descendants that become orphaned are adopted by this live
supervisor, including children born after a browser-start event. The supervisor
inherits and forwards the worker's stdio unchanged, forwards TERM/INT to the
worker, and cleans/reaps descendants before propagating the worker result.
Node's hard deadline requests supervisor cleanup with USR1; the wrapper freezes
owned descendants, validates process start identities, kills them and reaps
adopted children within a 3-second cleanup attempt. Worker exit also invokes this
cleanup, including when a browser still holds stderr open.

On Linux each store and browser worker also has its own subreaper. The immediate
parent can request cleanup twice, waiting up to 3.5 seconds per request. A fetch
can retry its URL once in a fresh browser after the old browser tree has been
reaped. If browser recovery fails, the batch records the failed store and moves
on after the store tree is confirmed stopped. The batch stops if it cannot verify
store cleanup or if the operation supervisor itself fails.

Node allows 5 seconds for the wrapper to finish, then invokes external subtree
cleanup if the wrapper does not respond. The still-live subreaper preserves the
ownership boundary during that fallback. Cleanup errors are reported explicitly;
the wrapper cannot report success while descendants survive. If external killing
fails, the supervisor stays alive to retain ownership and the operation reports
the cleanup failure for manual inspection. Ownership is established by the
kernel's subreaper relationship, not an environment marker or periodic process
polling. Windows retains native `taskkill /T /F` handling.
Cancellation snapshots descendants before SIGTERM and escalates after 10 seconds;
shutdown waits for this bounded cleanup.

The timeout callback changes only the matching still-running
`job_store_item_discovery_log` row to `failed`, sets its completion/error fields,
and writes `item_discovery.browser.timeout` to its discovery trace atomically.
Recorded progress counts and completed store rows remain intact. Forced
cancellation uses `cancelled` and `item_discovery.browser.cancelled` for the last
known browser store if it is still running. Each process cleanup and persistence
step has a 10-second supervisor bound; the SQL also has a 5-second statement
timeout and 2-second lock timeout. Failures are included in the operation error
and service journal, rather than leaving the operation active indefinitely.
If persistence fails, the journal explicitly identifies the affected run for
manual inspection; any manual repair still needs exact SQL approval.

This change requires no schema migration or deployment-time SQL. The runtime
statement lives in `ludora-admin-service/src/discoveryBrowserFailure.ts`.
After a watchdog failure inspect the operation, exact store job and
trace plus the service process tree before a manual retry. The interrupted batch
does not continue automatically and there is no startup repair sweep. For a
local Linux process-tree smoke check after `npm run build`, run
`node --test tests/discoveryProcessTree.smoke.mjs` from `ludora-admin-service/`;
it creates disposable Python processes without contacting a site or database.

With `LUDORA_DAILY_ITEM_DISCOVERY_ENABLED=true`, Admin schedules two
non-overlapping groups in `America/Mexico_City` time. Each launch reads the
stores with `discovery_active=true` from the background database. An empty
group produces no job. Manual discovery remains available.

- At 05:00, run discovery for stores other than `ml_affiliate`. As before, a
  missed start or conflict waits for the following day.
- At 01:00, 09:00 and 17:00, run unified discovery and offer refresh for
  `ml_affiliate`. A busy discovery coordinator (HTTP 409) triggers another
  launch attempt every five minutes for up to two hours. Each retry reloads
  the enabled store IDs. The next scheduled time stays fixed.

Starting the service schedules the next occurrence without replaying past
slots. Check `[ml-affiliate-sync]` in the service journal for launch times
and `ml_affiliate.sync.completed` in discovery traces for refresh counts.
Store 112 uses `update_active=false` to keep these scans out of the
continuous item worker. This flag does not disable the discovery refresh.

Scheduled and manual all-store runs select stores with automatic discovery enabled.
Operators can target an individual store by ID regardless of that setting. A second product-discovery job
is rejected while one is already running across batch and single-store entry
points. The product-discovery lock is independent from the continuous
item-update lock, so the continuous item-update worker remains active during
discovery.

Review schedule events with:

```bash
sudo journalctl -u ludora-admin-service.service -n 100 --no-pager
```

The production UI file contains:

```dotenv
VITE_ADMIN_API_URL=https://admin.ludora.bobbycrimson.com/api
```

The discovery `.env` must enable the installed Playwright fallback so protected
or incomplete product responses are retried with a rendered browser page:

```dotenv
LUDORA_BROWSER_FETCH_ENABLED=true
```

### Product-detail pacing and Shopify discovery

Product-detail requests are globally start-paced at three seconds across a discovery process. The throttle spans every store in a batch and also applies to retry attempts.

Shopify discovery enumerates product URLs from the sitemap and fetches each product detail through signed Storefront GraphQL only. It has no HTML fallback and does not use GraphQL for product enumeration. A null Shopify product is skipped and logged. A failed store does not stop the remaining stores in the batch, but any store failure causes the parent batch to fail after all stores have run.

Deployment smoke tests must not start a real discovery run, because a run
persists candidates and job/trace data.

### Database workload logins

The [workload roles patch](../database/patches/20261124_002_create_database_workload_roles.sql)
provisions three PostgreSQL `NOLOGIN` roles and grants access in `ludora_dev`.
Provide the exact patch for approval before applying it. Before cutover,
separately obtain approval to enable login and provision credentials for those
same roles. Store them only in the services' protected environment files.

| Service configuration | PostgreSQL role | Connection limit | Default statement timeout |
| --- | --- | ---: | ---: |
| Public API `LUDORA_DATABASE_URL` | `ludora_public_api` | 8 | 8s |
| Admin service `.env` `LUDORA_DATABASE_URL` | `ludora_admin_api` | 6 | 8s |
| Admin service `.env` `LUDORA_BACKGROUND_DATABASE_URL` | `ludora_background` | 8 | 30s |

Use connection URLs for the same `ludora_dev` database and retain the current
TLS options. Set both Admin variables together when switching its login.
`LUDORA_BACKGROUND_DATABASE_URL` supplies the store-item schedule pool and
overrides `LUDORA_DATABASE_URL` in the local discovery and continuous updater
child processes. When the background setting is empty, the schedule uses the
Admin URL and the children keep their existing database URL resolution. Admin
records supervisor-side discovery watchdog failures through its own pool, so
it can record failures when the background role reaches its connection limit.
External or standalone discovery can set `LUDORA_DATABASE_URL` in its own
environment. The `pg_cron` jobs retain their existing owner and login.

The role defaults apply to new logins. The interactive Admin pool sets a 15s
statement timeout, overriding the Admin role's 8s default for those sessions.
The continuous updater uses a 10s statement timeout, and the Admin schedule
pool uses 60s. Deploy the Admin code that supports the new setting before
switching its login. After the approved configuration change, restart the
affected services and verify the active database usernames and read-only
health checks. Keep the previous connection configuration available for a
rollback until the workload logins are verified.

### Web Bot Auth identity and signing key

Shopify storefront requests are signed with the public bot identity
`https://admin.ludora.bobbycrimson.com`. The public key directory and crawler
information page are served by admin-service through exact nginx routes. The
private Ed25519 JWK lives only on the VM and must never be copied into the
repository or printed in deployment output.

Create the key once on the VM without replacing an existing key:

```bash
sudo install -d -o robertorojas87 -g robertorojas87 -m 0700 /etc/ludora/web-bot-auth
sudo -u robertorojas87 node --input-type=module <<'NODE'
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const keyPath = '/etc/ludora/web-bot-auth/private-key.jwk';
const { privateKey } = generateKeyPairSync('ed25519');
writeFileSync(keyPath, `${JSON.stringify(privateKey.export({ format: 'jwk' }))}\n`, {
  encoding: 'utf8',
  flag: 'wx',
  mode: 0o600
});
NODE
```

Install the repository-owned nginx locations inside the HTTPS server block:

```nginx
include /etc/nginx/snippets/ludora-admin-web-bot-auth.conf;
```

Install the HTTP and location snippets from the [proxy tracing setup](api-error-logging.md#activate-admin-proxy-tracing)
before adding Web Bot Auth. Copy `ops/nginx/ludora-admin-web-bot-auth.conf` to
`/etc/nginx/snippets/ludora-admin-web-bot-auth.conf`, validate with
`sudo nginx -t`, and reload nginx. The exact public paths are:

```text
https://admin.ludora.bobbycrimson.com/.well-known/http-message-signatures-directory
https://admin.ludora.bobbycrimson.com/crawler
```

`codexapi` does not require a repository `.env` in production. The checked-in
`deploy/codexapi.service` fixes `HOME=/var/lib/codexapi`,
`CODEX_HOME=/var/lib/codexapi/home`,
`CODEX_WORKSPACE=/var/lib/codexapi/workspace`, `HOST=127.0.0.1`, and
`PORT=3001`.

The unit permits only `AF_UNIX`, `AF_INET`, `AF_INET6`, and `AF_NETLINK`.
Bubblewrap requires `AF_NETLINK` to configure loopback in its private network
namespace; empty capability sets, `NoNewPrivileges`, and the runtime network
restrictions remain required.

The unit also binds only the pinned native CLI's public vendor artifacts
read-only at `/usr/local/lib/codexapi-cli` inside its namespace. Linux executes
`bin/codex` from that alias so sandbox helper re-execution and adjacent resources
remain available while `/opt/ludora/codexapi` stays denied. The resolver attests
the alias directory and binary against the installed package's device/inode
identities and rejects missing, mismatched, symlinked, or non-executable aliases
before CLI probes or listening. This installs no global CLI; systemd may leave
an empty host mountpoint directory. The unit source is Linux x64 for this VM.
An ARM64 installation must explicitly use the source
`/opt/ludora/codexapi/node_modules/@openai/codex-linux-arm64/vendor/aarch64-unknown-linux-musl`
and verify the same read-only alias identity before startup.

The pinned CLI also requires administrator policy to disable `unified_exec`.
The unit binds `/opt/ludora/codexapi/deploy/codex-managed` read-only at
`/etc/codex` only in the service mount namespace. The checked-in
`requirements.toml` pins `unified_exec=false`; the adjacent `config.toml`
supplies the exact runtime permissions catalog despite `--ignore-user-config`.
Startup rejects an absent or altered managed configuration, and runner/probes
explicitly select `default_permissions="codexapi-runtime"`. Never install either
file into the host
Codex policy directory. systemd may create an empty `/etc/codex` mountpoint
directory when absent, but must not create a host configuration or requirements
file or alter
existing host policy. Plain CLI invocations outside the namespace do not share
this enforcement. Native Windows is not a supported runtime for this POSIX
profile and fails closed without a separately reviewed administrator boundary.

## Preflight

Before changing the VM:

1. Confirm intentional changes are committed and pushed.
2. Run the affected repository builds locally. Run test suites only when explicitly requested.
3. Check both VM worktrees before pulling:

```bash
git -C /opt/ludora/ludora-admin status --short
git -C /opt/ludora/codexapi status --short
```

Do not pull over unexpected tracked changes.

Confirm the Codex CLI login for the dedicated service account without printing
credentials:

```bash
sudo -u codexapi env \
  HOME=/var/lib/codexapi \
  CODEX_HOME=/var/lib/codexapi/home \
  /opt/ludora/codexapi/node_modules/.bin/codex login status
```

For a new or expired login on the headless VM:

```bash
sudo -u codexapi env \
  HOME=/var/lib/codexapi \
  CODEX_HOME=/var/lib/codexapi/home \
  /opt/ludora/codexapi/node_modules/.bin/codex login --device-auth
```

Complete the displayed device flow in a local browser. Run only the pinned
package-local CLI as `codexapi`; never copy another user's `auth.json` or expose
credential contents while provisioning the account.

## Automated Routine Admin Deployment

Run routine `ludora-admin` deployments from a Windows workstation with Google Cloud CLI access. Commit and push the intended change first, then pass the exact full commit SHA:

```powershell
Set-Location C:\PROJECTS\ludora\ludora-admin
$expectedCommit = (git rev-parse HEAD).Trim()

# Preview the pinned target and operation without contacting or changing the VM.
.\ops\Deploy-LudoraAdmin.ps1 -ExpectedCommit $expectedCommit -Component Auto -WhatIf

# Build and deploy the exact origin/main commit without test suites, then run production verification.
.\ops\Deploy-LudoraAdmin.ps1 -ExpectedCommit $expectedCommit -Component Auto

# Add test suites only when they were explicitly requested.
.\ops\Deploy-LudoraAdmin.ps1 -ExpectedCommit $expectedCommit -Component Auto -RunTests
```

`Auto` compares the last successfully verified deployment with the expected commit and selects `Ui`, `Service`, `Discovery`, `Full`, or verification-only behavior. By default, the selected path installs required dependencies, builds and activates the application, restarts or reloads affected services, and performs production verification without running test suites. Pass `-RunTests` only when tests were explicitly requested; it runs the selected component's test suite before its build or restart. The success stamp lives under the remote checkout's `.git` directory and is updated only after every smoke check passes, so retrying a failed deployment reruns the affected work even when the checkout already reached the expected SHA. To require a particular scope, pass `-Component Ui`, `Service`, `Discovery`, or `Full`; the script refuses an explicitly narrower scope when another runtime component also changed. Unclassified production paths conservatively select `Full`. For a visible UI change, add `-AssetMarker '<literal built text>'` so both the activated local bundle and a JavaScript asset fetched over HTTPS must contain that exact marker.

The first automated deployment on an existing VM has no trustworthy success stamp and therefore stops without changing the checkout. After confirming the currently deployed revision, services, schema state, and live smoke checks against this runbook, initialize the baseline once with:

```powershell
.\ops\Deploy-LudoraAdmin.ps1 `
  -ExpectedCommit $expectedCommit `
  -Component Auto `
  -InitializeDeploymentBaseline
```

Baseline initialization always runs a full deployment and refreshes discovery dependencies. Do not use it to bypass an unexplained, missing, stale, or inconsistent deployment stamp.

The script fails closed unless all of these conditions hold:

- The local checkout is clean, on `main`, and at the supplied full 40-character SHA.
- The supplied SHA is exactly the current `origin/main` revision.
- The configured instance is running in the pinned project and zone with the expected machine type, IP, and DNS record.
- The remote checkout is on `main`, has the pinned origin, has no tracked changes, and can fast-forward to the exact SHA.
- No other deployment holds the remote lock.
- Required production configuration files are regular ignored/untracked files, owned by `robertorojas87`, and mode `600`. Their values are never printed.

If SQL files under `database/` changed between the deployed and expected revisions, the script stops before fast-forwarding the checkout or changing the running application and lists the files. It never executes SQL. Only after the exact SQL has been shown and the required DDL/DML approval and execution workflow has been completed may an operator rerun with `-AllowDatabasePatchPresence`; that switch only acknowledges the files and does not apply them.

After a successful fast-forward, the script runs component-specific installs, builds, activation, and restarts, plus opt-in tests when `-RunTests` is present. It then verifies the exact remote HEAD, clean tracked state, active services, the effective nginx static root and API upstream, the required CodexAPI loopback health check, admin-service loopback health, listener bindings, HTTPS, HTTP redirect, authenticated read-only stores access, and optional UI marker. UI builds use a staging directory and activate only after the Vite build succeeds, so a failed build does not empty nginx's live `dist`. The script also confirms from the workstation that ports `3001` and `4001` are not externally reachable.

The script does not stage, commit, push, reset, clean, bootstrap the VM, deploy `codexapi`, or automatically roll back. Preserve its structured `DEPLOY_STEP`, `DEPLOY_STATUS`, and `DEPLOY_RESULT` output when diagnosing a failure. Use the manual commands below only for focused recovery or when the script itself is unavailable.

## Manual Routine Admin Deployment

Use this when `ludora-admin` changes and the VM is already provisioned.

```bash
cd /opt/ludora/ludora-admin
git pull --ff-only

cd ludora-admin-service
npm ci
npm run build

cd ../ludora-admin-ui
npm ci
npm run build

sudo systemctl restart ludora-admin-service.service
sudo systemctl reload nginx
```

If `ludora-discovery/pyproject.toml` or its Python dependencies changed:

```bash
cd /opt/ludora/ludora-admin/ludora-discovery
.venv/bin/python -m pip install -e .
.venv/bin/python -m playwright install --with-deps chromium
```

Run discovery tests from its checkout only when they were explicitly requested:

```bash
cd /opt/ludora/ludora-admin/ludora-discovery
.venv/bin/python -m unittest discover -s tests -v
```

## Routine Codex API Deployment

Use this when `codexapi` changes. Start with the exact full commit SHA that was
reviewed and approved. The checkout must be clean, and the approved commit must
be the fetched `origin/main` revision. Record the current full SHA as the
previous known commit before making any change.

Before push or deployment, run the full `npm test` gate at the exact reviewed
CodexAPI SHA. That gate includes the hermetic isolation-canary tests. For this
revision, run the Linux suite inside a transient systemd namespace with the
candidate's `deploy/codex-managed` directory bound read-only to `/etc/codex`
and `CODEXAPI_TEST_REQUIRE_MANAGED_POLICY=1`. This requires actual CLI startup
attestation and verifies a user `--enable unified_exec` cannot override the
requirements. Use the namespace test command below with the exact candidate
checkout path before push. An ordinary Windows test run verifies rejection of
unenforced execution and does not replace this Linux managed-policy gate.
The VM procedure repeats the candidate test/build gate. Never deploy an
abbreviated or unreviewed SHA.

```bash
set -euo pipefail
cd /opt/ludora/codexapi

CODEXAPI_COMMIT='<approved full 40-character commit SHA>'
git status --short
test -z "$(git status --porcelain)"
git fetch origin main
test "$(git rev-parse origin/main)" = "$CODEXAPI_COMMIT"
PREVIOUS_CODEXAPI_COMMIT="$(git rev-parse HEAD)"
printf 'Previous CodexAPI commit: %s\n' "$PREVIOUS_CODEXAPI_COMMIT"
CODEXAPI_HOST_CONFIG_BEFORE=''
if sudo test -f /etc/codex/config.toml; then
  CODEXAPI_HOST_CONFIG_BEFORE="$(sudo sha256sum /etc/codex/config.toml)"
fi
CODEXAPI_HOST_REQUIREMENTS_BEFORE=''
if sudo test -f /etc/codex/requirements.toml; then
  CODEXAPI_HOST_REQUIREMENTS_BEFORE="$(sudo sha256sum /etc/codex/requirements.toml)"
fi

# Keep the service stopped if checkout, install, test, or build fails.
sudo systemctl stop codexapi.service
git checkout main
git merge --ff-only "$CODEXAPI_COMMIT"
test "$(git rev-parse HEAD)" = "$CODEXAPI_COMMIT"
test -z "$(git status --porcelain)"
CODEXAPI_CLI_VERSION="$(node -e 'const fs = require("node:fs"); const version = JSON.parse(fs.readFileSync("./package.json", "utf8")).dependencies?.["@openai/codex"]; if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) process.exit(1); process.stdout.write(version);')"
npm ci
CODEXAPI_TEST_BINDS="$(sed -n 's/^BindReadOnlyPaths=//p' deploy/codexapi.service)"
test -n "$CODEXAPI_TEST_BINDS"
sudo systemd-run --quiet --wait --pipe --collect \
  --property=User=robertorojas87 \
  --property=WorkingDirectory=/opt/ludora/codexapi \
  --property="BindReadOnlyPaths=$CODEXAPI_TEST_BINDS" \
  /usr/bin/env CODEXAPI_TEST_REQUIRE_MANAGED_POLICY=1 /usr/bin/npm test
npm run typecheck
npm run build
test -z "$(git status --porcelain)"

sudo install -o root -g root -m 0644 \
  deploy/codexapi.service /etc/systemd/system/codexapi.service
sudo install -o codexapi -g codexapi -m 0400 \
  deploy/codexapi-runtime.config.toml /var/lib/codexapi/home/codexapi-runtime.config.toml
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/codexapi.service

verify_codexapi_startup() {
  for attempt in $(seq 1 40); do
    sudo systemctl is-active --quiet codexapi.service || return 1
    if curl -fsS http://127.0.0.1:3001/health |
      EXPECTED_CODEXAPI_CLI_VERSION="$CODEXAPI_CLI_VERSION" node -e 'let b=""; process.stdin.on("data", c => b += c).on("end", () => { try { const h = JSON.parse(b); if (h.status !== "ok" || h.capabilityPolicy !== "codexapi-capable-isolated-v2" || !h.codexCli || h.codexCli.version !== process.env.EXPECTED_CODEXAPI_CLI_VERSION || h.codexCli.checked !== true) process.exit(1); } catch { process.exit(1); } });'; then
      test "$(ss -H -ltn 'sport = :3001' | wc -l)" -eq 1 &&
        ss -H -ltn 'sport = :3001' | grep -Eq '127[.]0[.]0[.]1:3001([[:space:]]|$)' || return 1
      return 0
    fi
    if [ "$attempt" -lt 40 ]; then
      sleep 0.5
    fi
  done
  return 1
}

verify_codexapi_boundary() {
  local unit pid
  unit="$(sudo systemctl show codexapi.service \
    --property=User --property=Group --property=ProtectSystem --property=ProtectHome \
    --property=CapabilityBoundingSet --property=ReadWritePaths --property=InaccessiblePaths \
    --property=BindReadOnlyPaths)" &&
    grep -Fx 'User=codexapi' <<<"$unit" &&
    grep -Fx 'Group=codexapi' <<<"$unit" &&
    grep -Fx 'ProtectSystem=strict' <<<"$unit" &&
    grep -Fx 'ProtectHome=yes' <<<"$unit" &&
    grep -Fx 'ReadWritePaths=/var/lib/codexapi' <<<"$unit" &&
    grep -Fx 'InaccessiblePaths=/opt/ludora/ludora-admin /home /root' <<<"$unit" &&
    grep -Eq '^BindReadOnlyPaths=/opt/ludora/codexapi/deploy/codex-managed:/etc/codex(:rbind)? /opt/ludora/codexapi/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl:/usr/local/lib/codexapi-cli(:rbind)?$' <<<"$unit" &&
    cmp -s deploy/codexapi.service /etc/systemd/system/codexapi.service &&
    sudo cmp -s deploy/codexapi-runtime.config.toml /var/lib/codexapi/home/codexapi-runtime.config.toml &&
    test "$(sudo stat -c '%U:%G %a' /var/lib/codexapi/home/codexapi-runtime.config.toml)" = 'codexapi:codexapi 400' || return 1
  pid="$(sudo systemctl show codexapi.service --property=MainPID --value)" &&
    test "$pid" -gt 0 &&
    sudo nsenter --target "$pid" --mount -- \
      cat /etc/codex/requirements.toml | cmp -s deploy/codex-managed/requirements.toml - &&
    sudo nsenter --target "$pid" --mount -- \
      findmnt -rn -T /etc/codex/requirements.toml -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
  sudo nsenter --target "$pid" --mount -- \
    cat /etc/codex/config.toml | cmp -s deploy/codex-managed/config.toml - &&
  sudo nsenter --target "$pid" --mount -- \
    findmnt -rn -T /etc/codex/config.toml -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
  sudo nsenter --target "$pid" --mount -- /bin/sh -c '
    source=/opt/ludora/codexapi/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl
    test "$(stat -c "%d:%i" "$source")" = "$(stat -c "%d:%i" /usr/local/lib/codexapi-cli)" &&
    test "$(stat -c "%d:%i" "$source/bin/codex")" = "$(stat -c "%d:%i" /usr/local/lib/codexapi-cli/bin/codex)"
  ' &&
  sudo nsenter --target "$pid" --mount -- \
    findmnt -rn -T /usr/local/lib/codexapi-cli/bin/codex -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
  if test -n "$CODEXAPI_HOST_CONFIG_BEFORE"; then
    test "$(sudo sha256sum /etc/codex/config.toml)" = "$CODEXAPI_HOST_CONFIG_BEFORE"
  else
    sudo test ! -e /etc/codex/config.toml
  fi || return 1
  if test -n "$CODEXAPI_HOST_REQUIREMENTS_BEFORE"; then
    test "$(sudo sha256sum /etc/codex/requirements.toml)" = "$CODEXAPI_HOST_REQUIREMENTS_BEFORE"
  else
    sudo test ! -e /etc/codex/requirements.toml
  fi
}

sudo systemctl start codexapi.service
if ! verify_codexapi_startup; then
  sudo systemctl stop codexapi.service
  exit 1
fi
if ! verify_codexapi_boundary; then
  sudo systemctl stop codexapi.service
  exit 1
fi

# Candidate/pre-admin activation isolation gate. Run as root and keep output private.
CODEXAPI_ISOLATION_OUTPUT=''
if ! CODEXAPI_ISOLATION_OUTPUT="$(sudo npm run --silent verify:isolation 2>/dev/null && printf '\036')" ||
  test "$CODEXAPI_ISOLATION_OUTPUT" != $'{"status":"ok","isolation":"verified"}\n\036'; then
  sudo systemctl stop codexapi.service
  exit 1
fi
```

The verification function requires `status: "ok"`, capability policy
`codexapi-capable-isolated-v2`, the exact Codex CLI pin from the selected commit's `package.json`, `checked: true`,
and exactly one `127.0.0.1:3001` listener. The boundary verification requires
the dedicated `codexapi` user/group, strict filesystem protections, the sole
persistent writable `/var/lib/codexapi` service path, inaccessible admin, home,
and root paths, and an exact mode-`0400` runtime profile matching the checked-in
`deploy/codexapi-runtime.config.toml`. It also verifies the checked-in unit,
the service-only managed configuration/requirements bind, byte-for-byte policy content and
read-only mount inside the running service namespace, and unchanged host
configuration and requirements. The native artifact alias must be read-only and
share the pinned source directory and binary identities. Any failed post-start check stops the
service before the shell exits. Use the explicit previous-commit recovery
procedure under **Rollback**.

The live isolation command runs only after health, listener, systemd, unit, and
profile verification succeeds. It runs as root because it must probe the real
service boundary. `--silent` suppresses the npm banner, stderr is not logged,
and stdout must be exactly one JSON line:
`{"status":"ok","isolation":"verified"}`. A command failure or output mismatch
leaves CodexAPI stopped before any admin-service deployment.

Stopping CodexAPI also stops admin-service through its `Requires` dependency.
For a CodexAPI-only release, start the existing approved admin-service revision
after CodexAPI verification succeeds. Deploy a new admin-service revision only
when that deployment was requested, through the existing routine procedure at
its exact full SHA. Once admin-service is active, run the database-free
regression canary and final live isolation gate:

```bash
if ! cd /opt/ludora/ludora-admin/ludora-admin-service; then
  sudo systemctl stop ludora-admin-service.service codexapi.service
  exit 1
fi
if ! sudo systemctl start ludora-admin-service.service; then
  sudo systemctl stop ludora-admin-service.service codexapi.service
  exit 1
fi
if ! sudo systemctl is-active --quiet ludora-admin-service.service; then
  sudo systemctl stop ludora-admin-service.service codexapi.service
  exit 1
fi

AI_BGG_OUTPUT=''
if ! AI_BGG_OUTPUT="$(npm run --silent verify:ai-bgg 2>/dev/null && printf '\036')" ||
  test "$AI_BGG_OUTPUT" != $'{"status":"ok","bggId":296354}\n\036'; then
  sudo systemctl stop ludora-admin-service.service
  sudo systemctl stop codexapi.service
  exit 1
fi

cd /opt/ludora/codexapi
# Final post-deployment isolation gate. Run as root and keep output private.
CODEXAPI_ISOLATION_OUTPUT=''
if ! CODEXAPI_ISOLATION_OUTPUT="$(sudo npm run --silent verify:isolation 2>/dev/null && printf '\036')" ||
  test "$CODEXAPI_ISOLATION_OUTPUT" != $'{"status":"ok","isolation":"verified"}\n\036'; then
  sudo systemctl stop ludora-admin-service.service
  sudo systemctl stop codexapi.service
  exit 1
fi
```

The canary exercises the loopback AI BGG matcher with the fixed Bomberos En
Accion regression fixture. If the initial cover assessment is unavailable,
the matcher uses the read-only BGG XML API to find the official candidate
cover and submits both images to CodexAPI for visual comparison. The canary
does not import, cache, link, or write store items and does not use database
commands. Acceptance requires BGG ID
`296354` and `coverAssessment=MATCH`; `bggImageUrl` may be null because it is
diagnostic evidence, not the match decision. The CLI output must be exactly
`{"status":"ok","bggId":296354}` before the second isolation gate runs. If
the admin-service directory or active-service check fails, the explicit guards
stop both services and exit before either canary without relying on caller shell
options. If either post-admin gate fails, leave both services stopped and use
the rollback procedures below; do not expose canary output, marker paths, or
secrets.

## Full VM Bootstrap

Use this section only when rebuilding a fresh VM.

### 1. Install system dependencies

```bash
sudo apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  git ca-certificates curl build-essential \
  nodejs npm \
  python3-venv python3-pip xvfb \
  nginx certbot python3-certbot-nginx
```

Node.js 20 or newer is required. Do not install a global Codex CLI; the
CodexAPI package lock supplies the pinned package-local executable.

### 2. Create the deployment root and clone repositories

```bash
sudo install -d -o robertorojas87 -g robertorojas87 -m 0755 /opt/ludora
cd /opt/ludora
git clone --branch main --single-branch https://github.com/cixr0x/ludora-admin.git
git clone --branch main --single-branch https://github.com/cixr0x/codexapi.git

sudo useradd --system --home-dir /var/lib/codexapi \
  --create-home --shell /usr/sbin/nologin codexapi
sudo install -d -o codexapi -g codexapi -m 0700 \
  /var/lib/codexapi \
  /var/lib/codexapi/home \
  /var/lib/codexapi/workspace
```

The deployment user owns the read-only CodexAPI checkout; the `codexapi`
service account owns only its runtime home and empty workspace under
`/var/lib/codexapi`. Copy the real Ludora environment files into the locations
listed above, then apply mode `600`.

### 3. Create discovery virtual environment

```bash
cd /opt/ludora/ludora-admin/ludora-discovery
python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -e .
.venv/bin/python -m playwright install --with-deps chromium
.venv/bin/python -c 'import ludora, playwright, psycopg, boto3, numpy, cv2; print("discovery dependencies ok")'
```

### 4. Build all applications

```bash
cd /opt/ludora/codexapi
npm ci
CODEXAPI_TEST_BINDS="$(sed -n 's/^BindReadOnlyPaths=//p' deploy/codexapi.service)"
test -n "$CODEXAPI_TEST_BINDS"
sudo systemd-run --quiet --wait --pipe --collect \
  --property=User=robertorojas87 \
  --property=WorkingDirectory=/opt/ludora/codexapi \
  --property="BindReadOnlyPaths=$CODEXAPI_TEST_BINDS" \
  /usr/bin/env CODEXAPI_TEST_REQUIRE_MANAGED_POLICY=1 /usr/bin/npm test
npm run build

cd /opt/ludora/ludora-admin/ludora-admin-service
npm ci
npm test
npm run build

cd /opt/ludora/ludora-admin/ludora-admin-ui
npm ci
npm run build
```

The UI build must happen after `.env.production` is present.

### 5. Authenticate CodexAPI and install systemd units

Authenticate the dedicated identity with the pinned package-local executable.
Complete the displayed device flow manually; do not copy credentials from the
deployment user or another account:

```bash
sudo -u codexapi env \
  HOME=/var/lib/codexapi \
  CODEX_HOME=/var/lib/codexapi/home \
  /opt/ludora/codexapi/node_modules/.bin/codex login --device-auth
sudo -u codexapi env \
  HOME=/var/lib/codexapi \
  CODEX_HOME=/var/lib/codexapi/home \
  /opt/ludora/codexapi/node_modules/.bin/codex login status
```

Install the exact unit checked into the approved CodexAPI revision instead of
recreating it inline:

```bash
sudo install -o root -g root -m 0644 \
  /opt/ludora/codexapi/deploy/codexapi.service \
  /etc/systemd/system/codexapi.service
sudo systemd-analyze verify /etc/systemd/system/codexapi.service
```

Create `/etc/systemd/system/ludora-admin-service.service`:

```ini
[Unit]
Description=Ludora admin service
After=network-online.target codexapi.service
Wants=network-online.target
Requires=codexapi.service

[Service]
Type=simple
User=robertorojas87
Group=robertorojas87
WorkingDirectory=/opt/ludora/ludora-admin/ludora-admin-service
Environment=HOME=/home/robertorojas87
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/node /opt/ludora/ludora-admin/ludora-admin-service/dist/server.js
Restart=on-failure
RestartSec=5
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
```

Enable the services:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now codexapi.service
sudo systemctl is-active codexapi.service
curl -fsS http://127.0.0.1:3001/health
sudo journalctl -u codexapi.service -n 30 --no-pager
sudo systemctl enable --now ludora-admin-service.service
curl -fsS http://127.0.0.1:4001/health
```

Before enabling admin-service, confirm the CodexAPI health response contains the
same startup-attestation fields required by the routine deployment and that
`ss -ltnp` shows CodexAPI only on `127.0.0.1:3001`.

### 6. Configure nginx before TLS

Install the three Nginx files listed in the [proxy tracing setup](api-error-logging.md#activate-admin-proxy-tracing)
before creating the site configuration.

Create `/etc/nginx/sites-available/ludora-admin`:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name admin.ludora.bobbycrimson.com;

    root /opt/ludora/ludora-admin/ludora-admin-ui/dist;
    index index.html;
    client_max_body_size 10m;

    location = /api {
        return 308 /api/;
    }

    include /etc/nginx/snippets/ludora-admin-api.conf;

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

Enable it:

```bash
sudo ln -sfn /etc/nginx/sites-available/ludora-admin /etc/nginx/sites-enabled/ludora-admin
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl enable --now nginx
sudo systemctl reload nginx
```

Confirm the DNS `A` record resolves to `34.55.19.20`, then issue TLS:

```bash
sudo certbot --nginx --non-interactive --agree-tos --register-unsafely-without-email \
  --redirect -d admin.ludora.bobbycrimson.com
sudo nginx -t
sudo systemctl reload nginx
```

Use `--email <address>` instead of `--register-unsafely-without-email` when a renewal-notification address is available.

## Verification Checklist

Run after every deployment, adjusting checks to the changed component.

Confirm the command is targeting the active replacement VM before checking the application:

```powershell
gcloud compute instances describe ludora-admin-img-20260714-105613 --project ludora-501213 --zone us-central1-a --format="table(name,zone.basename(),status,machineType.basename(),networkInterfaces[0].accessConfigs[0].natIP)"
```

Expected identity: instance `ludora-admin-img-20260714-105613`, zone `us-central1-a`, status `RUNNING`, machine type `e2-small`, and an external IP matching DNS.

### Services and ports on the VM

```bash
systemctl is-enabled codexapi.service ludora-admin-service.service nginx.service
systemctl is-active codexapi.service ludora-admin-service.service nginx.service
curl -fsS http://127.0.0.1:3001/health
curl -fsS http://127.0.0.1:4001/health
sudo nginx -t
ss -ltnp | grep -E ':(80|443|3001|4001)\b'
```

The CodexAPI health request is required for every production verification because every non-embedding AI path depends on the private loopback service.

Expected listeners:

```text
127.0.0.1:3001  codexapi
127.0.0.1:4001  admin service
0.0.0.0:80      nginx
0.0.0.0:443     nginx
```

Any `0.0.0.0:3001` or `0.0.0.0:4001` result is a deployment failure.

### Public checks from a workstation

```powershell
curl.exe -f -I https://admin.ludora.bobbycrimson.com/
curl.exe -f https://admin.ludora.bobbycrimson.com/api/health
curl.exe -I http://admin.ludora.bobbycrimson.com/
curl.exe -sS --connect-timeout 5 http://34.55.19.20:3001/health
curl.exe -sS --connect-timeout 5 http://34.55.19.20:4001/health
```

Expected results:

- HTTPS UI returns `200`.
- `/api/health` returns the admin-service health JSON.
- HTTP redirects to HTTPS.
- Direct external connections to `3001` and `4001` fail.

### Authentication and read-only API smoke test

Run from the admin-service directory. This loads credentials without printing them:

```bash
cd /opt/ludora/ludora-admin/ludora-admin-service
node --input-type=module <<'NODE'
import dotenv from 'dotenv';
dotenv.config({ path: '.env', quiet: true });

const base = 'https://admin.ludora.bobbycrimson.com/api';
const login = await fetch(`${base}/admin/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    username: process.env.ADMIN_USERNAME,
    password: process.env.ADMIN_PASSWORD
  })
});
const setCookie = login.headers.get('set-cookie') ?? '';
const cookie = setCookie.split(';', 1)[0];
console.log(`login=${login.status}`);
console.log(`secure_cookie=${/;\s*secure/i.test(setCookie) && /;\s*httponly/i.test(setCookie)}`);
if (!login.ok || !cookie) process.exit(1);

const stores = await fetch(`${base}/stores?page=1&page_size=1`, {
  headers: { cookie }
});
console.log(`stores=${stores.status}`);
if (!stores.ok) process.exit(1);
NODE
```

### Discovery integration

```bash
cd /opt/ludora/ludora-admin/ludora-discovery
.venv/bin/python -m ludora.operation_cli --help >/dev/null
```

Confirm the admin-service `.env` points `LUDORA_DISCOVERY_PYTHON` at this virtual environment. Do not launch a mutating discovery operation merely as a smoke test.

### Deployed revisions and logs

```bash
git -C /opt/ludora/ludora-admin rev-parse --short HEAD
git -C /opt/ludora/codexapi rev-parse --short HEAD
git -C /opt/ludora/ludora-admin status --short
git -C /opt/ludora/codexapi status --short
sudo journalctl -u ludora-admin-service.service -n 100 --no-pager
sudo journalctl -u codexapi.service -n 100 --no-pager
```

The deployed revisions must match the intended pushed commits and both worktrees should be clean. Logs must not be copied into tickets or chat without checking for sensitive request content.

### TLS renewal

```bash
systemctl is-enabled certbot.timer
systemctl is-active certbot.timer
sudo certbot renew --dry-run
```

## Failure Handling

### Service will not start

```bash
sudo systemctl status <unit> --no-pager
sudo journalctl -u <unit> -n 100 --no-pager
```

Common causes:

- Missing or unreadable `.env` file.
- Admin service built before the latest pull.
- Codex CLI login belongs to a different Linux user.
- Discovery virtual environment does not exist at the configured path.
- A fixed port is already owned by another process.

### UI loads but API calls fail

Check:

1. `VITE_ADMIN_API_URL` was present before the Vite build.
2. `/api/health` works through nginx.
3. `CORS_ORIGIN` matches the production origin exactly.
4. The session cookie is `Secure` and `HttpOnly`.
5. `ludora-admin-service.service` is active and bound to loopback.

### Codex API health works but AI calls fail

Check:

```bash
sudo -u codexapi env \
  HOME=/var/lib/codexapi \
  CODEX_HOME=/var/lib/codexapi/home \
  /opt/ludora/codexapi/node_modules/.bin/codex login status
sudo journalctl -u codexapi.service -n 100 --no-pager
```

Do not expose `codexapi` publicly as a workaround.

### CodexAPI previous-commit recovery

If a CodexAPI deployment fails, keep the service stopped and explicitly rebuild
the full previous commit SHA printed before deployment. This is a manual,
operator-selected recovery; it is not an automatic rollback mechanism.

For the first capable-isolated rollout, the recorded previous revision and its
reviewed health policy are:

```text
CODEXAPI_PREVIOUS_COMMIT=5332ab156fa37350a3addd2b385692264fc17c3c
CODEXAPI_PREVIOUS_CAPABILITY_POLICY=codexapi-constrained-v1
```

That historical revision has a checked-in systemd unit but no checked-in
runtime profile. The recovery procedure below handles both that layout and
newer revisions that include the profile.

```bash
set -euo pipefail
cd /opt/ludora/codexapi

CODEXAPI_PREVIOUS_COMMIT='<previous full 40-character commit SHA>'
# Provide or derive this from the selected revision's reviewed health contract.
CODEXAPI_PREVIOUS_CAPABILITY_POLICY='<expected health capability policy for selected commit>'
test -n "$CODEXAPI_PREVIOUS_CAPABILITY_POLICY"
test "$CODEXAPI_PREVIOUS_CAPABILITY_POLICY" != '<expected health capability policy for selected commit>'
test -z "$(git status --porcelain)"
git fetch origin
git cat-file -e "${CODEXAPI_PREVIOUS_COMMIT}^{commit}"
CODEXAPI_HOST_CONFIG_BEFORE=''
if sudo test -f /etc/codex/config.toml; then
  CODEXAPI_HOST_CONFIG_BEFORE="$(sudo sha256sum /etc/codex/config.toml)"
fi
CODEXAPI_HOST_REQUIREMENTS_BEFORE=''
if sudo test -f /etc/codex/requirements.toml; then
  CODEXAPI_HOST_REQUIREMENTS_BEFORE="$(sudo sha256sum /etc/codex/requirements.toml)"
fi

sudo systemctl stop codexapi.service
git checkout --detach "$CODEXAPI_PREVIOUS_COMMIT"
test "$(git rev-parse HEAD)" = "$CODEXAPI_PREVIOUS_COMMIT"
test -f deploy/codexapi.service
CODEXAPI_PREVIOUS_CLI_VERSION="$(node -e 'const fs = require("node:fs"); const version = JSON.parse(fs.readFileSync("./package.json", "utf8")).dependencies?.["@openai/codex"]; if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) process.exit(1); process.stdout.write(version);')"
npm ci
if test -f deploy/codex-managed/requirements.toml; then
  CODEXAPI_TEST_BINDS="$(sed -n 's/^BindReadOnlyPaths=//p' deploy/codexapi.service)"
  test -n "$CODEXAPI_TEST_BINDS"
  sudo systemd-run --quiet --wait --pipe --collect \
    --property=User=robertorojas87 \
    --property=WorkingDirectory=/opt/ludora/codexapi \
    --property="BindReadOnlyPaths=$CODEXAPI_TEST_BINDS" \
    /usr/bin/env CODEXAPI_TEST_REQUIRE_MANAGED_POLICY=1 /usr/bin/npm test
else
  npm test
fi
npm run build
test -z "$(git status --porcelain)"

sudo install -o root -g root -m 0644 \
  deploy/codexapi.service /etc/systemd/system/codexapi.service

CODEXAPI_RUNTIME_PROFILE_PRESENT=false
if test -f deploy/codexapi-runtime.config.toml; then
  grep -Fx 'ExecStartPre=/usr/bin/install -m 0400 /opt/ludora/codexapi/deploy/codexapi-runtime.config.toml /var/lib/codexapi/home/codexapi-runtime.config.toml' deploy/codexapi.service
  sudo install -o codexapi -g codexapi -m 0400 \
    deploy/codexapi-runtime.config.toml /var/lib/codexapi/home/codexapi-runtime.config.toml
  CODEXAPI_RUNTIME_PROFILE_PRESENT=true
else
  ! grep -Fq 'codexapi-runtime.config.toml' deploy/codexapi.service
  sudo rm -f /var/lib/codexapi/home/codexapi-runtime.config.toml
  test ! -e /var/lib/codexapi/home/codexapi-runtime.config.toml
fi

sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/codexapi.service

verify_codexapi_startup() {
  for attempt in $(seq 1 40); do
    sudo systemctl is-active --quiet codexapi.service || return 1
    if curl -fsS http://127.0.0.1:3001/health |
      EXPECTED_CODEXAPI_CAPABILITY_POLICY="$CODEXAPI_PREVIOUS_CAPABILITY_POLICY" EXPECTED_CODEXAPI_CLI_VERSION="$CODEXAPI_PREVIOUS_CLI_VERSION" node -e 'let b=""; process.stdin.on("data", c => b += c).on("end", () => { try { const h = JSON.parse(b); if (h.status !== "ok" || h.capabilityPolicy !== process.env.EXPECTED_CODEXAPI_CAPABILITY_POLICY || !h.codexCli || h.codexCli.version !== process.env.EXPECTED_CODEXAPI_CLI_VERSION || h.codexCli.checked !== true) process.exit(1); } catch { process.exit(1); } });'; then
      test "$(ss -H -ltn 'sport = :3001' | wc -l)" -eq 1 &&
        ss -H -ltn 'sport = :3001' | grep -Eq '127[.]0[.]0[.]1:3001([[:space:]]|$)' || return 1
      return 0
    fi
    if [ "$attempt" -lt 40 ]; then
      sleep 0.5
    fi
  done
  return 1
}

verify_codexapi_boundary() {
  local unit pid
  unit="$(sudo systemctl show codexapi.service \
    --property=User --property=Group --property=ProtectSystem --property=ProtectHome \
    --property=CapabilityBoundingSet --property=ReadOnlyPaths --property=ReadWritePaths --property=InaccessiblePaths \
    --property=BindReadOnlyPaths)" || return 1
  grep -Fx 'User=codexapi' <<<"$unit" || return 1
  grep -Fx 'Group=codexapi' <<<"$unit" || return 1
  grep -Fx 'ProtectSystem=strict' <<<"$unit" || return 1
  grep -Fx 'ProtectHome=yes' <<<"$unit" || return 1
  grep -Fx 'ReadOnlyPaths=/opt/ludora/codexapi' <<<"$unit" || return 1
  grep -Fx 'ReadWritePaths=/var/lib/codexapi' <<<"$unit" || return 1
  grep -Eq '^InaccessiblePaths=.*(/opt/ludora/ludora-admin)( |$)' <<<"$unit" || return 1
  grep -Eq '^InaccessiblePaths=.*(/home)(/| |$)' <<<"$unit" || return 1
  cmp -s deploy/codexapi.service /etc/systemd/system/codexapi.service || return 1

  if test "$CODEXAPI_RUNTIME_PROFILE_PRESENT" = true; then
    sudo cmp -s deploy/codexapi-runtime.config.toml /var/lib/codexapi/home/codexapi-runtime.config.toml &&
      test "$(sudo stat -c '%U:%G %a' /var/lib/codexapi/home/codexapi-runtime.config.toml)" = 'codexapi:codexapi 400' || return 1
  else
    test ! -e /var/lib/codexapi/home/codexapi-runtime.config.toml || return 1
  fi
  if test -f deploy/codex-managed/requirements.toml; then
    grep -Eq '^BindReadOnlyPaths=/opt/ludora/codexapi/deploy/codex-managed:/etc/codex(:rbind)?( /opt/ludora/codexapi/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl:/usr/local/lib/codexapi-cli(:rbind)?)?$' <<<"$unit" || return 1
    pid="$(sudo systemctl show codexapi.service --property=MainPID --value)" &&
      test "$pid" -gt 0 &&
      sudo nsenter --target "$pid" --mount -- \
        cat /etc/codex/requirements.toml | cmp -s deploy/codex-managed/requirements.toml - &&
      sudo nsenter --target "$pid" --mount -- \
        findmnt -rn -T /etc/codex/requirements.toml -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
    if test -f deploy/codex-managed/config.toml; then
      sudo nsenter --target "$pid" --mount -- \
        cat /etc/codex/config.toml | cmp -s deploy/codex-managed/config.toml - &&
      sudo nsenter --target "$pid" --mount -- \
        findmnt -rn -T /etc/codex/config.toml -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
    fi
    if grep -Fq ':/usr/local/lib/codexapi-cli' deploy/codexapi.service; then
      sudo nsenter --target "$pid" --mount -- /bin/sh -c '
        source=/opt/ludora/codexapi/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl
        test "$(stat -c "%d:%i" "$source")" = "$(stat -c "%d:%i" /usr/local/lib/codexapi-cli)" &&
        test "$(stat -c "%d:%i" "$source/bin/codex")" = "$(stat -c "%d:%i" /usr/local/lib/codexapi-cli/bin/codex)"
      ' &&
      sudo nsenter --target "$pid" --mount -- \
        findmnt -rn -T /usr/local/lib/codexapi-cli/bin/codex -o OPTIONS | grep -Eq '(^|,)ro(,|$)' || return 1
    fi
  else
    grep -Fx 'BindReadOnlyPaths=' <<<"$unit" || return 1
  fi
  if test -n "$CODEXAPI_HOST_CONFIG_BEFORE"; then
    test "$(sudo sha256sum /etc/codex/config.toml)" = "$CODEXAPI_HOST_CONFIG_BEFORE"
  else
    sudo test ! -e /etc/codex/config.toml
  fi || return 1
  if test -n "$CODEXAPI_HOST_REQUIREMENTS_BEFORE"; then
    test "$(sudo sha256sum /etc/codex/requirements.toml)" = "$CODEXAPI_HOST_REQUIREMENTS_BEFORE"
  else
    sudo test ! -e /etc/codex/requirements.toml
  fi
}

sudo systemctl start codexapi.service
if ! verify_codexapi_startup; then
  sudo systemctl stop codexapi.service
  exit 1
fi
if ! verify_codexapi_boundary; then
  sudo systemctl stop codexapi.service
  exit 1
fi
```

The selected commit always supplies the installed unit and may supply a runtime
profile. Set `CODEXAPI_PREVIOUS_CAPABILITY_POLICY` to that revision's reviewed
health policy. The recovery command derives the exact CLI version from the
restored `package.json`; ranges, missing pins, and unexpected health versions
fail closed. A profile-bearing revision must contain the checked-in
`ExecStartPre` installation contract and is verified byte-for-byte at mode
`0400`. For a revision without a profile, recovery rejects a unit that refers
to one and removes any newer installed profile before startup. Recovery always
verifies the installed unit against the detached revision plus the dedicated
user/group, loopback listener, strict system/home protection, read-only
CodexAPI checkout, persistent writable runtime path, and inaccessible
admin/home paths without assuming newer exact path lists. Managed-policy
revisions are tested with their read-only namespace requirements and verified
inside the running service; older revisions must have no managed requirements
bind. Both host configuration and requirements contents remain unchanged. A failed recovery
verification also leaves the service stopped.
The checkout is intentionally detached at the recovered commit; the next
approved forward deployment checks out `main` and fast-forwards it to an exact
approved `origin/main` revision.

If the admin-service revision changed during the failed release, restore its
selected approved revision through **Ludora admin rollback**. For a
CodexAPI-only recovery, keep the existing approved admin revision. Verify both
selected SHAs, then explicitly restart and check admin-service after successful
CodexAPI recovery. A restart or active-service failure stops both services.
Run the live isolation canary only when the restored CodexAPI revision owns
that script:

```bash
set -euo pipefail
cd /opt/ludora/codexapi

if ! sudo systemctl is-active --quiet codexapi.service ||
  ! sudo systemctl start ludora-admin-service.service ||
  ! sudo systemctl is-active --quiet ludora-admin-service.service; then
  sudo systemctl stop ludora-admin-service.service codexapi.service
  exit 1
fi

CODEXAPI_ISOLATION_OWNERSHIP=''
if ! CODEXAPI_ISOLATION_OWNERSHIP="$(node -e 'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync("./package.json", "utf8")); if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("invalid package.json"); const scripts = pkg.scripts; if (scripts !== undefined && (!scripts || typeof scripts !== "object" || Array.isArray(scripts))) throw new Error("invalid package scripts"); process.stdout.write(Object.hasOwn(scripts ?? {}, "verify:isolation") ? "present" : "absent"); process.exitCode = 0;' 2>/dev/null)"; then
  sudo systemctl stop ludora-admin-service.service codexapi.service
  exit 1
fi

case "$CODEXAPI_ISOLATION_OWNERSHIP" in
  present)
    CODEXAPI_ISOLATION_OUTPUT=''
    if ! CODEXAPI_ISOLATION_OUTPUT="$(sudo npm run --silent verify:isolation 2>/dev/null && printf '\036')" ||
      test "$CODEXAPI_ISOLATION_OUTPUT" != $'{"status":"ok","isolation":"verified"}\n\036'; then
      sudo systemctl stop ludora-admin-service.service codexapi.service
      exit 1
    fi
    ;;
  absent)
    ;;
  *)
    sudo systemctl stop ludora-admin-service.service codexapi.service
    exit 1
    ;;
esac
```

The Node probe's success path exits zero after emitting exactly `present` or
`absent`. The historical revision
`5332ab156fa37350a3addd2b385692264fc17c3c` produces the exact `absent` probe
result because it does not own `verify:isolation`.
For that revision, recovery verifies its owned static and systemd contract and
skips that unavailable future canary. Only an exact confirmed `absent` result
may skip it. A probe failure, including exit `127` when `node` is unavailable,
an unreadable or malformed package, or unexpected probe output stops both
services and exits nonzero. A revision that reports exact `present` must pass
the exact-output gate; failure leaves both restored services stopped.

### Ludora admin rollback

Use Git history as the source of truth:

1. Revert the problematic commit in the affected local repository.
2. Run the build locally; run tests only when explicitly requested.
3. Push the revert to `main`.
4. Run the appropriate routine deployment section.
5. Verify the live revision, services, ports, and public endpoint again.

Do not use `git reset --hard` on the VM and do not overwrite `.env` files during rollback.
