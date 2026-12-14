# Deployment runbook

Production targets:

- **API** in Docker, **PostgreSQL** as a native host service, **Caddy** in Docker on a single Rocky Linux VPS, wired by `infra/docker/docker-compose.prod.yml`.
- **Web dashboard** on Vercel.
- **Desktop** builds may carry a default API URL; each install can relink at runtime.

Nothing here creates real secrets or domains. Replace every `example.com` value.
The current production API is `https://api.194-36-88-77.sslip.io`; its health
endpoint is `https://api.194-36-88-77.sslip.io/health` and its API root is
`https://api.194-36-88-77.sslip.io/api/v1`.

## 1. Production architecture

```
Internet
  │  :80/:443
  ▼
Caddy (container, inven-tory-edge 172.20.0.0/24)
  │  reverse_proxy api:8000
  ▼
FastAPI (container, 172.20.0.11 + 172.21.0.10)
  │  postgresql+asyncpg://…@172.21.0.1:5432/inventory
  ▼
PostgreSQL 16 (native systemd service on the VPS host)
```

- `inven-tory-edge` (`172.20.0.0/24`): Caddy ↔ API.
- `inven-tory-db` (`172.21.0.0/24`): API ↔ host PostgreSQL. The host side of
  this bridge is `172.21.0.1`.
- PostgreSQL listens on `127.0.0.1` and `172.21.0.1` only. Port `5432` is
  **never** published by Docker or opened in the firewall.
- The API runs `alembic upgrade head` at startup when `RUN_MIGRATIONS=true`.

**Host PostgreSQL vs container PostgreSQL.** Older revisions ran PostgreSQL
inside Compose. That container, its `postgres_data` volume and the `pg-backup`
sidecar are gone. Backups are now taken on the host with `pg_dump` (section 7).

## 2. VPS provisioning (Rocky Linux 10)

```bash
# As a sudo-capable user
sudo dnf -y update
sudo dnf -y install git curl
sudo adduser deploy && sudo usermod -aG wheel deploy
# Log in as deploy for the remaining steps

sudo firewall-cmd --permanent --add-service=ssh
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --reload
```

Install Docker Engine + Compose plugin, then log out and back in so the
`docker` group applies:

```bash
sudo dnf -y install dnf-plugins-core
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
sudo dnf -y install docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
docker --version && docker compose version
```

DNS: point the `A` record for the API hostname at the VPS public IP. Caddy needs
ports 80/443 reachable to issue and renew certificates.

## 3. Host PostgreSQL 16

```bash
sudo dnf -y install postgresql-server postgresql
sudo postgresql-setup --initdb
sudo systemctl enable postgresql
```

Edit `/var/lib/pgsql/data/postgresql.conf`:

```conf
listen_addresses = '127.0.0.1,172.21.0.1'
password_encryption = scram-sha-256
```

Edit `/var/lib/pgsql/data/pg_hba.conf` so the API subnet authenticates with
SCRAM and local administration keeps working:

```conf
# TYPE  DATABASE  USER      ADDRESS          METHOD
local   all       postgres                   peer
host    all       all       127.0.0.1/32     scram-sha-256
host    all       all       172.21.0.0/24    scram-sha-256
```

Create the database and role (use a strong random password):

```bash
sudo systemctl start postgresql
sudo -u postgres psql <<'SQL'
CREATE ROLE invtory LOGIN PASSWORD 'replace-with-a-strong-password';
CREATE DATABASE inventory OWNER invtory;
SQL
```

`postgresql.conf` must not be changed to `0.0.0.0` and the firewall must not
open `5432`. Verify from the host with
`psql "host=172.21.0.1 dbname=inventory user=invtory"`.

### Docker bridge startup order

PostgreSQL binds to `172.21.0.1`, but that address only exists after Docker has
created the `inven-tory-db` bridge. If PostgreSQL starts first it fails with
`could not bind IPv4 address "172.21.0.1"`. `After=docker.service` alone is not
enough because the Compose network may be created later.

The repo ships a deterministic fix in `infra/systemd/`:

```bash
sudo install -m 0755 infra/systemd/wait-for-docker-bridge.sh /usr/local/sbin/
sudo install -m 0644 infra/systemd/inven-tory-networks.service /etc/systemd/system/
sudo install -d /etc/systemd/system/postgresql.service.d
sudo install -m 0644 infra/systemd/postgresql-bridge.conf \
  /etc/systemd/system/postgresql.service.d/inven-tory-bridge.conf
sudo systemctl daemon-reload
sudo systemctl enable inven-tory-networks.service
sudo systemctl restart postgresql
```

`inven-tory-networks.service` idempotently creates both bridges after Docker is
ready and before PostgreSQL starts. The PostgreSQL drop-in additionally waits
(30 s bound) for the bridge address. A broken Docker daemon therefore delays
boot by at most ~30 s instead of hanging indefinitely.

## 4. First deploy

```bash
git clone <repository-url> inven-tory
cd inven-tory
git checkout main   # or the release tag/commit you intend to run

cp infra/docker/.env.production.example infra/docker/.env.production
# Edit every value. Generate the JWT secret:
openssl rand -hex 32

# Take a database backup before the first migration of a new release:
pg_dump -Fc -h 172.21.0.1 -U invtory -d inventory > inventory-pre-1.5.0.dump

docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml up -d --build
docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml ps
curl -fsS https://api.194-36-88-77.sslip.io/health
```

Expected health response: `{"status":"ok","version":"1.5.0"}`.

`--env-file` is required because `docker-compose.prod.yml` interpolates
`DATABASE_URL` and `POSTGRES_*` for the API environment. The API container waits
for PostgreSQL, runs migrations, then starts Uvicorn with `--proxy-headers` and
trusts `X-Forwarded-For` only from the Caddy container address
(`FORWARDED_ALLOW_IPS`, default `172.20.0.10`).

## 5. First tenant account

From 1.5.0 a server account is created either through `POST /api/v1/tenants/claim`
with a single-use setup code (Genesis/Settings) or by the platform admin. Run the
CLI inside the API image to issue a setup code for a tenant:

```bash
docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml run --rm \
  -e PYTHONPATH=/app/services/api \
  api python -m app.cli tenant-create --name "Example Company"
docker compose ... run --rm ... api python -m app.cli setup-code-issue --tenant <tenant-id>
```

The CLI prints the code once. It is stored hashed, valid for 7 days and can be
used once. Never paste it into logs or tickets.

`/api/v1/genesis` is create-only in 1.5.0 and also requires a setup code; it can
no longer overwrite an existing user or store.

## 6. Verify the deployment

```bash
curl -fsS https://api.194-36-88-77.sslip.io/health
docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml logs -f api
```

In production `/docs`, `/redoc` and `/openapi.json` return 404 unless
`ENABLE_DOCS=true`.

Check that Caddy reaches the API and PostgreSQL is reachable through the bridge:

```bash
docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml exec caddy \
  wget -qO- http://api:8000/health
docker compose --env-file infra/docker/.env.production \
  -f infra/docker/docker-compose.prod.yml exec api \
  python -c "import socket; socket.create_connection(('172.21.0.1',5432),3); print('db ok')"
```

## 7. Web dashboard on Vercel

1. Import the repository in Vercel.
2. Project settings:
   - **Root Directory**: `apps/web`
   - **Framework Preset**: Vite
   - **Node.js Version**: 22.x
   - Install command / build command / output are read from `apps/web/vercel.json`:
     `cd ../.. && npm ci`, `cd ../.. && npm run build --workspace @invenTory/web`, `dist`.
3. Environment variables (Production and Preview as needed):
   - `VITE_API_BASE_URL=https://api.194-36-88-77.sslip.io/api/v1`
   - `VITE_APP_VERSION=1.5.0`
   - `VITE_API_CACHE_TTL_MS=30000`
4. Deploy. Add the resulting domain to `CORS_ORIGINS_RAW` on the API and redeploy the API. For preview deployments set `CORS_ORIGIN_REGEX` (for example `https://.*\.vercel\.app`) or add each preview origin.
5. Log in with the company's server account. The web dashboard no longer needs a
   Device ID field; the server registers the browser session's device on login.

`VITE_*` values are compiled into the static bundle. Never put secrets in them.

## 8. Desktop build and linking

Build with `VITE_API_BASE_URL=https://api.194-36-88-77.sslip.io/api/v1` in
`apps/desktop/.env.production`, or ship without a value. At runtime, users link a
server in **Settings → Sync & server**:

- First link: server URL, setup code, server username/password, then the local
  desktop login for confirmation.
- Re-link: server username/password only.
- The refresh token is kept in the OS keychain; passwords are never stored.

Only the server URL, server identity stamp and device id are stored locally.

## 9. Operations

```bash
COMPOSE="docker compose --env-file infra/docker/.env.production -f infra/docker/docker-compose.prod.yml"

# Logs
$COMPOSE logs -f --tail=200

# Update (after pulling the new release)
$COMPOSE up -d --build

# Restart one service
$COMPOSE restart api

# Stop everything (Caddy volumes are kept)
$COMPOSE down
```

### Migrations

Migrations run automatically on API start when `RUN_MIGRATIONS=true`. To run
them manually against host PostgreSQL:

```bash
$COMPOSE run --rm api alembic -c /app/infra/migrations/alembic.ini upgrade head
```

Always take a `pg_dump` first. Down migrations exist for the tenant migrations;
see the release notes for the exact downgrade revision.

### Backups (host PostgreSQL)

There is no `pg-backup` container any more. Back up on the host and copy the
dump off the VPS:

```bash
mkdir -p /var/backups/inventory
stamp=$(date +%Y%m%d-%H%M%S)
pg_dump -Fc -h 172.21.0.1 -U invtory -d inventory \
  -f "/var/backups/inventory/inventory-${stamp}.dump"
find /var/backups/inventory -name 'inventory-*.dump' -mtime +14 -delete
```

Schedule it with a root cron entry or a systemd timer. Keep copies off the VPS.

Restore (stop the API first so it cannot write during restore):

```bash
sudo systemctl stop docker-compose@inven-tory  # or: $COMPOSE stop api
pg_restore -h 172.21.0.1 -U invtory -d inventory --clean --if-exists \
  /var/backups/inventory/inventory-YYYYMMDD-HHMMSS.dump
$COMPOSE up -d api
```

Test a restore on a separate database before relying on it.

### Rollback

```bash
git checkout <previous-release-commit-or-tag>
$COMPOSE up -d --build
```

Migration `0010` (tenants) has a down migration. Take a `pg_dump` before every
upgrade so the database can be restored if a migration must be reversed.

## 10. Environment variable reference

| Variable | Where | Required | Secret | Purpose |
| --- | --- | --- | --- | --- |
| `API_DOMAIN` | `infra/docker/.env.production` | yes | no | Public API hostname (Caddy uses the hard-coded production name in `Caddyfile`) |
| `ACME_EMAIL` | `infra/docker/.env.production` | yes | no | Let's Encrypt account email |
| `POSTGRES_USER` | `infra/docker/.env.production` | yes | no | Database user |
| `POSTGRES_PASSWORD` | `infra/docker/.env.production` | yes | yes | Database password |
| `POSTGRES_DB` | `infra/docker/.env.production` | yes | no | Database name |
| `DATABASE_URL` | `infra/docker/.env.production` | yes | yes | Async SQLAlchemy URL; host `172.21.0.1` |
| `FORWARDED_ALLOW_IPS` | compose / API env | no | no | Proxy address allowed to set `X-Forwarded-For` (default `172.20.0.10`) |
| `SECRET_KEY` | API env | yes in production | yes | JWT signing key; startup refuses the default in production |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | API env | no | no | Access token lifetime |
| `REFRESH_TOKEN_EXPIRE_DAYS` | API env | no | no | Refresh token lifetime |
| `SETUP_CODE_PEPPER` | API env | no | yes | Extra secret mixed into setup-code hashes |
| `SETUP_CODE_TTL_DAYS` | API env | no | no | Setup-code lifetime (default 7 days) |
| `RATE_LIMIT_ENABLED` | API env | no | no | Enable login/claim/restore throttling (default `true`) |
| `LOGIN_RATE_LIMIT_PER_MINUTE` | API env | no | no | Login attempts per IP per minute |
| `LOGIN_LOCKOUT_THRESHOLD` | API env | no | no | Failed attempts before lockout |
| `LOGIN_LOCKOUT_WINDOW_MINUTES` | API env | no | no | Failure counting window |
| `LOGIN_LOCKOUT_MINUTES` | API env | no | no | Lockout duration |
| `CLAIM_RATE_LIMIT_PER_HOUR` | API env | no | no | Setup-claim attempts per IP per hour |
| `RESTORE_RATE_LIMIT_PER_MINUTE` | API env | no | no | Restore requests per user/IP per minute |
| `ENVIRONMENT` | API env | yes | no | `development`, `staging` or `production` |
| `LOG_LEVEL` | API env | no | no | Python log level |
| `CORS_ORIGINS_RAW` | API env | yes | no | Comma-separated allowed browser origins |
| `CORS_ORIGINS` | API env | no | no | Alias accepted for older docs |
| `CORS_ORIGIN_REGEX` | API env | no | no | Regex for preview/dynamic origins |
| `SYNC_BATCH_SIZE` | API env | no | no | Sync push batch size |
| `SYNC_RETRY_MAX` | API env | no | no | Sync retry attempts |
| `SYNC_RETRY_BACKOFF_BASE_SECONDS` | API env | no | no | Sync backoff base |
| `SYNC_COALESCING_WINDOW_S` | API env | no | no | Sync coalescing window |
| `SYNC_REQUEST_TIMEOUT_S` | API env | no | no | Sync request timeout |
| `MAX_BATCH_SIZE` | API env | no | no | Maximum accepted batch |
| `COMPRESSION_ENABLED` | API env | no | no | gzip responses |
| `CACHE_TTL_S` | API env | no | no | Server-side cache TTL |
| `SQL_ECHO` | API env | no | no | Log SQL statements (debug only) |
| `SLOW_QUERY_THRESHOLD_MS` | API env | no | no | Slow query/request logging threshold |
| `ENABLE_DOCS` | API env | no | no | Force `/docs` on in production |
| `WEB_CONCURRENCY` | API env | no | no | Uvicorn worker count |
| `RUN_MIGRATIONS` | API env | no | no | Run Alembic on container start |
| `VITE_API_BASE_URL` | desktop/web build | yes for web | no | API root compiled into the client |
| `VITE_APP_VERSION` | desktop/web/mobile build | yes | no | Displayed app version |
| `VITE_WEB_ALLOW_EDIT` | web build | no | no | Exposes the Add Product button in the read-only dashboard (default `false`) |
| `VITE_API_CACHE_TTL_MS` | web build | no | no | Client GET response cache TTL (default 10 000 ms) |
| `VITE_DEV_DEVICE_ID` | desktop dev only | no | no | Local dev device fallback |
| `SSE_MAX_CONNECTIONS` | API env | no | no | Maximum SSE client connections per worker (default 200) |
| `SSE_HEARTBEAT_SECONDS` | API env | no | no | SSE heartbeat interval (default 15) |
| `DEFAULT_LOW_STOCK_THRESHOLD` | API env | no | no | Fallback low-stock threshold when product has none set (default 5) |
| `SEARCH_INDEX_MAX_PRODUCTS` | API env | no | no | Above this catalogue size the web uses server search (default 50 000) |

## 11. Live data (SSE) in production

The web dashboard connects to `GET /api/v1/events/stream` using its Bearer token. To ensure events reach the browser immediately without buffering:

- **Caddy**: `Caddyfile` sets `flush_interval -1` on the `/api/v1/events/stream` path.
- **Nginx** (alternative proxy): add `proxy_buffering off;` for the SSE location.
- **Multiple workers**: the server uses Postgres `LISTEN/NOTIFY` on the `inventory_events` channel for multi-worker fan-out.
- **Load balancers**: configure sticky sessions for SSE if your load balancer does not support HTTP/2 server push.

## 12. Troubleshooting

- **Caddy cannot get a certificate** — DNS not pointing at the VPS, or ports 80/443 blocked by the provider firewall.
- **API container restarts at startup** — `SECRET_KEY` still the default in `ENVIRONMENT=production`, or `DATABASE_URL`/PostgreSQL credentials are wrong. Check `$COMPOSE logs api`.
- **PostgreSQL: `could not bind IPv4 address "172.21.0.1"`** — the Docker bridge did not exist when PostgreSQL started. Install the units from section 3, then `sudo systemctl restart postgresql`. Confirm with `ip -4 addr show` that `172.21.0.1` is present.
- **API cannot connect to PostgreSQL** — verify `pg_hba.conf` has `172.21.0.0/24 scram-sha-256`, PostgreSQL listens on `172.21.0.1`, and the role password matches `DATABASE_URL`. Test from inside the API container (section 6).
- **Browser CORS errors** — add the exact origin (scheme + host + port) to `CORS_ORIGINS_RAW`; preview URLs need `CORS_ORIGIN_REGEX`.
- **All clients are rate-limited together** — the API is not receiving `X-Forwarded-For`, or `FORWARDED_ALLOW_IPS` does not match the Caddy address. Check the Caddyfile `header_up` lines and the API startup command.
- **Web dashboard says no server** — `VITE_API_BASE_URL` was missing at build time; rebuild the Vercel deployment.
- **Login fails "No store configured"** — no stores exist yet; claim a tenant with a setup code or create a store before the first web login.
- **SSE chip shows "Reconnecting"** — verify CORS allows the web origin, Caddy has `flush_interval -1` on the SSE path, and the Bearer token has not expired.
- **Sync stays pending** — the desktop device is registered; web devices auto-register on first login.
- **502 from Caddy** — the API healthcheck is failing; inspect `$COMPOSE logs api` and `/health` inside the network.
