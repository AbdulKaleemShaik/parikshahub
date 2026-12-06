#!/bin/sh
# Starts Postgres, Redis and SeaweedFS in the background, then the platform in
# one process, then seeds demo data through the public APIs.
set -eu
DATA_DIR=${DATA_DIR:-/data}
PORT=${PORT:-7860}
mkdir -p "$DATA_DIR/pg" "$DATA_DIR/redis" "$DATA_DIR/s3" "$DATA_DIR/logs"

if [ ! -f "$DATA_DIR/pg/PG_VERSION" ]; then
  initdb -D "$DATA_DIR/pg" -U ph --auth=trust >/dev/null
  echo "max_connections = 200" >> "$DATA_DIR/pg/postgresql.conf"
fi
pg_ctl -D "$DATA_DIR/pg" -l "$DATA_DIR/logs/postgres.log" -o "-k /run/postgresql -c listen_addresses=localhost" -w start
createdb -h localhost -U ph parikshahub 2>/dev/null || true

redis-server --dir "$DATA_DIR/redis" --appendonly yes --maxmemory-policy noeviction --daemonize yes \
  --logfile "$DATA_DIR/logs/redis.log"

weed server -dir="$DATA_DIR/s3" -s3 -s3.port=8333 -s3.config=/app/deploy/seaweedfs-s3.json \
  -master.volumeSizeLimitMB=256 -volume.max=0 -ip=127.0.0.1 > "$DATA_DIR/logs/s3.log" 2>&1 &
until curl -s -o /dev/null http://127.0.0.1:8333; do sleep 1; done

# Secrets: random per boot unless provided. Tokens and signatures only need
# to agree within this one process.
rand() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
export JWT_SECRET=${JWT_SECRET:-$(rand)}
export GATEWAY_WEBHOOK_SECRET=${GATEWAY_WEBHOOK_SECRET:-$(rand)}
export DEPARTMENT_SIGNING_SECRET=${DEPARTMENT_SIGNING_SECRET:-$(rand)}

# Hugging Face sets SPACE_HOST; anywhere else set PUBLIC_URL.
if [ -n "${SPACE_HOST:-}" ]; then DEFAULT_PUBLIC="https://$SPACE_HOST"; else DEFAULT_PUBLIC="http://localhost:$PORT"; fi
export PUBLIC_URL=${PUBLIC_URL:-$DEFAULT_PUBLIC}
export SERVICE=all ROLE=all PORT STATIC_DIR=web/dist EMBED_SIMULATORS=1
export SIMULATOR_URL=http://localhost:$PORT/sim PLATFORM_URL=http://localhost:$PORT
export ALLOW_TEST_ENDPOINTS=${ALLOW_TEST_ENDPOINTS:-false} ALLOW_FIXTURES=true
export TOTAL_POSTS=${TOTAL_POSTS:-400} LOG_LEVEL=${LOG_LEVEL:-warn}

node --import tsx src/main.ts &
APP=$!
PH_URL=http://localhost:$PORT SIM_URL=http://localhost:$PORT/sim DEMO_APPLICANTS=${DEMO_APPLICANTS:-3000} \
  node --import tsx scripts/seed-demo.ts || echo "seed failed; the platform is still up"
wait $APP
