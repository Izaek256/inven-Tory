#!/bin/sh
set -eu

# Wait for Postgres using DATABASE_URL's host/port. The URL may use the
# asyncpg driver, which the socket probe ignores.
python - <<'PY'
import os, socket, time
from urllib.parse import urlparse

url = os.environ.get("DATABASE_URL", "")
if not url:
    raise SystemExit("DATABASE_URL is required")
parsed = urlparse(url.replace("+asyncpg", ""))
host = parsed.hostname or "postgres"
port = parsed.port or 5432
for attempt in range(1, 61):
    try:
        with socket.create_connection((host, port), timeout=3):
            print(f"Postgres reachable at {host}:{port}")
            break
    except OSError:
        print(f"Waiting for Postgres at {host}:{port} ({attempt}/60)")
        time.sleep(2)
else:
    raise SystemExit("Postgres did not become reachable")
PY

if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  echo "Running Alembic migrations"
  alembic -c /app/infra/migrations/alembic.ini upgrade head
fi

exec uvicorn app.main:app \
  --host 0.0.0.0 \
  --port 8000 \
  --proxy-headers \
  --forwarded-allow-ips="${FORWARDED_ALLOW_IPS:-172.20.0.10}" \
  --workers "${WEB_CONCURRENCY:-2}"
