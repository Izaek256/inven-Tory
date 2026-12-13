# Deployment runbook

Production targets:

- **API + PostgreSQL + Caddy** on a single Ubuntu VPS via `infra/docker/docker-compose.prod.yml`.
- **Web dashboard** on Vercel.
- **Desktop** builds point at the deployed API by default; each install can relink at runtime.

Nothing here creates real secrets or domains. Replace every `example.com` value.

## 1. VPS provisioning (Ubuntu 22.04/24.04)

```bash
# As a sudo-capable user
sudo apt update && sudo apt upgrade -y
sudo adduser deploy && sudo usermod -aG sudo deploy
# Log in as deploy for the remaining steps

sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

Install Docker Engine + Compose plugin:

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
# log out and back in
docker --version && docker compose version
```

DNS: create an `A` record for `API_DOMAIN` (for example `api.example.com`) pointing at the VPS public IP. Wait for propagation; Caddy needs ports 80/443 reachable to issue certificates.

## 2. First deploy

```bash
git clone <repository-url> inven-tory
cd inven-tory
git checkout main   # or the release tag/commit you intend to run

cp infra/docker/.env.production.example infra/docker/.env.production
# Edit every value. Generate the secret:
openssl rand -hex 32

docker compose -f infra/docker/docker-compose.prod.yml up -d --build
docker compose -f infra/docker/docker-compose.prod.yml ps
curl -fsS https://api.example.com/health
```

Expected health response: `{"status":"ok","version":"1.4.1"}`.

The API container waits for Postgres, runs `alembic upgrade head` when `RUN_MIGRATIONS=true`, then starts Uvicorn with `--proxy-headers`.

## 3. First admin

The API image contains the genesis script. Run it once inside the backend network with a throwaway SQLite path (Postgres is the target):

```bash
docker compose -f infra/docker/docker-compose.prod.yml run --rm \
  -e PYTHONPATH=/app/services/api \
  api python /app/infra/seed/genesis_single_user.py \
  --username admin --email admin@example.com --role GLOBAL_ADMIN \
  --store-id STORE-MAIN --store-code MAIN --store-name "Main Store" \
  --sqlite-url /tmp/seed.db
```

The script prompts for the password. Store it in your password manager.

## 4. Verify the deployment

```bash
curl -fsS https://api.example.com/health
docker compose -f infra/docker/docker-compose.prod.yml logs -f api
```

In production `/docs`, `/redoc` and `/openapi.json` return 404 unless `ENABLE_DOCS=true`.

## 5. Web dashboard on Vercel

1. Import the repository in Vercel.
2. Project settings:
   - **Root Directory**: `apps/web`
   - **Framework Preset**: Vite
   - **Node.js Version**: 22.x
   - Install command / build command / output are read from `apps/web/vercel.json`:
     `cd ../.. && npm ci`, `cd ../.. && npm run build --workspace @invenTory/web`, `dist`.
3. Environment variables (Production and Preview as needed):
   - `VITE_API_BASE_URL=https://api.example.com/api/v1`
   - `VITE_WEB_DEVICE_ID=<registered device id>`
   - `VITE_APP_VERSION=1.4.1`
   - `VITE_API_CACHE_TTL_MS=30000`
4. Deploy. Add the resulting domain to `CORS_ORIGINS_RAW` on the API and redeploy the API. For preview deployments set `CORS_ORIGIN_REGEX` (for example `https://.*\.vercel\.app`) or add each preview origin.
5. Register the dashboard device on the server with the same ID as `VITE_WEB_DEVICE_ID`. The installed web app cannot sync until the server knows that device.

`VITE_*` values are compiled into the static bundle. Never put secrets in them.

## 6. Desktop build and linking

Build with `VITE_API_BASE_URL=https://api.example.com/api/v1` in `apps/desktop/.env.production`, or ship without a value. At runtime, users can link any server in **Settings → Sync & server**; the stored URL wins over the build-time default. Only the URL is stored, never credentials.

## 7. Operations

```bash
# Logs
docker compose -f infra/docker/docker-compose.prod.yml logs -f --tail=200

# Update (after pulling the new release)
docker compose -f infra/docker/docker-compose.prod.yml up -d --build

# Restart one service
docker compose -f infra/docker/docker-compose.prod.yml restart api

# Stop everything (volumes are kept)
docker compose -f infra/docker/docker-compose.prod.yml down
```

### Backups

`pg-backup` runs `pg_dump -Fc` once per day into the `pg_backups` volume and deletes dumps older than `BACKUP_RETENTION_DAYS`. Copy the volume off the VPS regularly:

```bash
docker compose -f infra/docker/docker-compose.prod.yml cp \
  pg-backup:/backups ./backups-offsite
```

Restore:

```bash
docker compose -f infra/docker/docker-compose.prod.yml stop api
docker compose -f infra/docker/docker-compose.prod.yml exec -T postgres \
  pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists < inventory-YYYYMMDD-HHMMSS.dump
docker compose -f infra/docker/docker-compose.prod.yml start api
```

Test a restore on a separate database before relying on it.

### Rollback

```bash
git checkout <previous-release-commit-or-tag>
docker compose -f infra/docker/docker-compose.prod.yml up -d --build
```

Database migrations are forward-only. Take a `pg_dump` before every upgrade so you can restore if a migration must be rolled back.

## 8. Environment variable reference

| Variable | Where | Required | Secret | Purpose |
| --- | --- | --- | --- | --- |
| `API_DOMAIN` | `infra/docker/.env.production` | yes | no | Public API hostname for Caddy/HTTPS |
| `ACME_EMAIL` | `infra/docker/.env.production` | yes | no | Let's Encrypt account email |
| `POSTGRES_USER` | `infra/docker/.env.production` | yes | no | Database user |
| `POSTGRES_PASSWORD` | `infra/docker/.env.production` | yes | yes | Database password |
| `POSTGRES_DB` | `infra/docker/.env.production` | yes | no | Database name |
| `DATABASE_URL` | compose / root `.env` | yes | yes | Async SQLAlchemy URL (contains password) |
| `SECRET_KEY` | API env | yes in production | yes | JWT signing key; startup refuses the default in production |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | API env | no | no | Access token lifetime |
| `REFRESH_TOKEN_EXPIRE_DAYS` | API env | no | no | Refresh token lifetime |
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
| `BACKUP_RETENTION_DAYS` | compose | no | no | Daily dump retention |
| `VITE_API_BASE_URL` | desktop/web build | yes for web | no | API root compiled into the client |
| `VITE_APP_VERSION` | desktop/web/mobile build | yes | no | Displayed app version |
| `VITE_WEB_DEVICE_ID` | web build | no | no | Web dashboard device ID (default `WEB-DASHBOARD`; auto-registered by server) |
| `VITE_WEB_ALLOW_EDIT` | web build | no | no | Exposes the Add Product button in the read-only dashboard (default `false`) |
| `VITE_API_CACHE_TTL_MS` | web build | no | no | Client GET response cache TTL (default 10 000 ms) |
| `VITE_DEV_DEVICE_ID` | desktop dev only | no | no | Local dev device fallback |
| `SSE_MAX_CONNECTIONS` | API env | no | no | Maximum SSE client connections per worker (default 200) |
| `SSE_HEARTBEAT_SECONDS` | API env | no | no | SSE heartbeat interval (default 15) |
| `DEFAULT_LOW_STOCK_THRESHOLD` | API env | no | no | Fallback low-stock threshold when product has none set (default 5) |
| `SEARCH_INDEX_MAX_PRODUCTS` | API env | no | no | Above this catalogue size the web uses server search (default 50 000) |

## 10. Live data (SSE) in production

The web dashboard connects to `GET /api/v1/events/stream` using its Bearer token. To ensure events reach the browser immediately without buffering:

- **Caddy**: `Caddyfile` already sets `flush_interval -1` on the `/api/v1/events/stream` path.
- **Nginx** (alternative proxy): add `proxy_buffering off;` for the SSE location.
- **Multiple workers**: the server uses Postgres `LISTEN/NOTIFY` on the `inventory_events` channel for multi-worker fan-out. This requires `asyncpg` to be installed (included in the production image) and the `DATABASE_URL` to be a Postgres URL (not SQLite).
- **Load balancers**: configure sticky sessions for SSE if your load balancer does not support HTTP/2 server push, so each client stays connected to the worker that holds its SSE queue.

## 9. Common problems

- **Caddy cannot get a certificate** — DNS not pointing at the VPS, or ports 80/443 blocked by the provider firewall.
- **API container restarts at startup** — `SECRET_KEY` still the default in `ENVIRONMENT=production`, or `DATABASE_URL`/Postgres credentials are wrong. Check `docker compose logs api`.
- **Browser CORS errors** — add the exact origin (scheme + host + port) to `CORS_ORIGINS_RAW`; preview URLs need `CORS_ORIGIN_REGEX`.
- **Web dashboard says no server** — `VITE_API_BASE_URL` was missing at build time; rebuild the Vercel deployment.
- **Login fails "No store configured"** — no stores exist yet; run the genesis script or create a store before the first web login.
- **SSE chip shows "Reconnecting"** — verify CORS allows the web origin, Caddy has `flush_interval -1` on the SSE path, and the Bearer token has not expired.
- **Sync stays pending** — the desktop device is registered; web devices auto-register on first login via `VITE_WEB_DEVICE_ID`.
- **502 from Caddy** — the API healthcheck is failing; inspect `docker compose logs api` and `/health` inside the network.
