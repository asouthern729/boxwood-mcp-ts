#!/bin/bash
# Daily demo refresh: puts the whole server back to a known, populated state so it always matches the
# date-relative seed data. Settings come from deploy/.env (same variables as the Portainer stack). Fired by cron at 8:05am America/Chicago (replaces the old reseed-only line).
#
#   1. Reload ams360_demo from seed.sql (all dates are relative to today).
#   2. Clear OUTPUT_ROOT and STATE_ROOT (generated workbooks, manifests, job cursors, run history).
#   3. Rebuild every tool page's output via run-job.sh, so the pages are populated and show today's runs.
#
# morning-download is skipped by default (it emails the report and calls the Anthropic API);
# pass --with-morning-download to include it.
#
# If the reseed fails, nothing is cleared and an alert is emailed. Job failures are alerted by run-job.sh
# itself; this script carries on to the next job and exits non-zero at the end.
#
# Runs from root's crontab out of a root-owned copy of deploy/ (see crontab.txt), because andrew isn't
# in the docker group: root runs docker, and the reseed runs as andrew, who owns ams360_demo.
set -uo pipefail
cd "$(dirname "$0")"

SEED=/home/andrew/apps/postgres-mcp/demo/seed/seed.sql
OUTPUT_ROOT=/var/lib/ams360-demo/output
STATE_ROOT=/var/lib/ams360-demo/state
LOG=/var/log/ams360-demo/reset-demo/reset-demo.log

WITH_MORNING=0
[ "${1:-}" = "--with-morning-download" ] && WITH_MORNING=1

mkdir -p "$(dirname "$LOG")"
exec >> "$LOG" 2>&1

# One refresh at a time.
exec 9> /tmp/ams360-demo-reset.lock
if ! flock -n 9; then
  echo "$(date -Iseconds) another reset is running; exiting"
  exit 0
fi

echo "===== $(date -Iseconds) reset-demo start ====="

alert() {
  docker compose -p ams360-demo run --rm -T ams360-demo-jobs node --import tsx scripts/sendAlert.ts reset-demo "$1" "$LOG" || true
}

# 1. Reseed
echo "[reset-demo] reseeding ams360_demo"
AS_OWNER=()
[ "$(id -u)" -eq 0 ] && AS_OWNER=(runuser -u andrew --)
"${AS_OWNER[@]}" psql -h /var/run/postgresql -d ams360_demo -q -v ON_ERROR_STOP=1 -f "$SEED"
code=$?
if [ "$code" -ne 0 ]; then
  echo "[reset-demo] reseed failed (exit $code); leaving output/state untouched"
  alert "$code"
  exit "$code"
fi

# 2. Clear generated output and job state
for d in "$OUTPUT_ROOT" "$STATE_ROOT"; do
  case "$d" in /var/lib/ams360-demo/*) ;; *) echo "[reset-demo] refusing to clear $d"; exit 1 ;; esac
  echo "[reset-demo] clearing $d"
  find "$d" -mindepth 1 -delete
done

# 3. Rebuild
# renewal-summary must run before premium-change: with no cursor of its own it inherits premium-change's
# (dailyPlRenewalPremiumChange.ts), which would already be past every reseeded download.
jobs=(renewal-summary premium-change cl-renewal-summaries renewal-premium-summary-refresh monthly)
[ "$WITH_MORNING" -eq 1 ] && jobs=(morning-download "${jobs[@]}")

failed=()
for job in "${jobs[@]}"; do
  echo "[reset-demo] running $job"
  ./run-job.sh "$job" || failed+=("$job")
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "===== $(date -Iseconds) reset-demo done with failures: ${failed[*]} ====="
  exit 1
fi
echo "===== $(date -Iseconds) reset-demo done ====="
