#!/bin/sh
# Start the whole platform as two local processes (no Docker for the app
# itself; the stores still come from docker-compose.infra.yml).
mkdir -p .run
SERVICE=simulators PORT=4000 npx tsx src/main.ts > .run/sim.log 2>&1 &
SERVICE=all ROLE=all PORT=8080 npx tsx src/main.ts > .run/app.log 2>&1 &
echo "platform :8080 and simulators :4000 starting; logs in .run/"
