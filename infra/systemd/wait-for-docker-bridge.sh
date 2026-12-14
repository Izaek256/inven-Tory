#!/bin/sh
# Wait (bounded) for a Docker bridge gateway address to exist before
# PostgreSQL tries to bind to it. Postgres fails to start if listen_addresses
# includes an IP that is not assigned yet; Docker creates its bridge only after
# the daemon starts, and Compose networks may be created even later.
#
# Usage: wait-for-docker-bridge.sh <address> <timeout-seconds>
set -eu

ADDR="${1:-172.21.0.1}"
TIMEOUT="${2:-30}"
elapsed=0

while [ "$elapsed" -lt "$TIMEOUT" ]; do
    if ip -4 addr show | grep -qw "$ADDR"; then
        echo "Docker bridge address $ADDR is ready"
        exit 0
    fi
    sleep 1
    elapsed=$((elapsed + 1))
done

echo "Timed out waiting for Docker bridge address $ADDR after ${TIMEOUT}s" >&2
exit 1
