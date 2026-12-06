#!/usr/bin/env sh
# Break parts of the running docker compose stack on purpose and watch the rest cope.
#
#   scripts/chaos.sh kill <service>        SIGKILL one container; it stays down until "start"
#   scripts/chaos.sh start <service>       start it again; its unfinished jobs are picked up
#   scripts/chaos.sh stop-scoring          stop every evaluation process (scenario 12: lookups keep working)
#   scripts/chaos.sh start-scoring         bring them back
#   scripts/chaos.sh kill-mid-job <queue>  the next worker to take a job on <queue> dies halfway through it
#                                          (e.g. exam-admit-cards, eval-scoring); it restarts and the job resumes
#   scripts/chaos.sh department-down D03   department D03's endpoint returns 503 until department-up
#   scripts/chaos.sh department-up D03
#   scripts/chaos.sh sms-drop 0.02         SMS vendor silently drops this share of messages
#   scripts/chaos.sh gateway <mode>        callbacks: normal | duplicate | none | duplicate_one_late
#   scripts/chaos.sh invariants            print every invariant check
#
# PH_URL (default http://localhost:8080) points at the gateway.
set -eu
PH_URL=${PH_URL:-http://localhost:8080}
SIM="$PH_URL/sim"

admin_token() {
  curl -fsS -H 'content-type: application/json' \
    -d '{"username":"admin","password":"admin@123"}' "$PH_URL/api/applicant/auth/login" |
    sed -E 's/.*"token":"([^"]+)".*/\1/'
}
sim_config() { curl -fsS -H 'content-type: application/json' -d "$1" "$SIM/config"; echo; }

cmd=${1:-help}
case "$cmd" in
  kill)
    docker compose kill -s SIGKILL "$2"
    echo "killed $2; it stays down (a manual kill is not restarted). Bring it back: scripts/chaos.sh start $2" ;;
  start)
    docker compose start "$2" ;;
  stop-scoring)
    docker compose stop evaluation-api eval-omr eval-scoring eval-results ;;
  start-scoring)
    docker compose start evaluation-api eval-omr eval-scoring eval-results ;;
  kill-mid-job)
    curl -fsS -H "authorization: Bearer $(admin_token)" -H 'content-type: application/json' \
      -d "{\"queue\":\"$2\",\"crashes\":1,\"afterMs\":${3:-1500}}" "$PH_URL/api/query/admin/chaos"; echo ;;
  department-down)
    sim_config "{\"departments\":{\"down\":[\"$2\"]}}" ;;
  department-up)
    sim_config '{"departments":{"down":[]}}' ;;
  sms-drop)
    sim_config "{\"sms\":{\"dropRate\":$2}}" ;;
  gateway)
    sim_config "{\"gateway\":{\"callbackMode\":\"$2\"}}" ;;
  invariants)
    for s in applicant payment exam evaluation query notification; do
      printf '%-13s ' "$s"; curl -sS "$PH_URL/api/$s/ops/invariants"; echo
    done ;;
  *)
    sed -n '2,16p' "$0" ;;
esac
