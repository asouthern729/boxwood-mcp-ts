#!/bin/bash
# Host-side cron wrapper for the containerised scheduled jobs: replaces the scripts/*.sh wrappers,
# which ran from the app checkout. Each step runs in a one-off `ams360-demo-jobs` container (docker-compose.yml)
# that shares the web server's /var/lib/ams360-demo volumes; logging stays on the host under
# /var/log/ams360-demo/<job>/ (mounted into the jobs container at the same path for sendAlert.ts). Every run is
# recorded for its tool page (recordJobRun.ts) and a non-zero exit emails the log tail (sendAlert.ts).
#
#   run-job.sh morning-download | premium-change | renewal-summary | cl-renewal-summaries |
#              renewal-premium-summary-refresh | monthly
set -uo pipefail
cd "$(dirname "$0")"

LOG_ROOT=/var/log/ams360-demo

tsx() {
  docker compose -p ams360-demo run --rm -T ams360-demo-jobs node --import tsx "$@"
}

# run <job> <log path under LOG_ROOT> <command...>
run() {
  local job="$1" log="$LOG_ROOT/$2"
  shift 2
  mkdir -p "$(dirname "$log")"
  local started
  started=$(date -Iseconds)
  { echo "===== $started ====="; "$@"; } >> "$log" 2>&1
  local code=$?
  tsx scripts/recordJobRun.ts "$job" "$started" "$code" >> "$log" 2>&1 || true
  if [ "$code" -ne 0 ]; then
    tsx scripts/sendAlert.ts "$job" "$code" "$log" >> "$log" 2>&1 || true
  fi
  return "$code"
}

morning_download() {
  tsx scripts/morningDownload.ts && tsx scripts/sendReportEmail.ts
}

case "${1:-}" in
  morning-download)
    run morning-download morning-download/morning-download.log morning_download ;;
  premium-change|renewal-summary)
    run "pl-$1" "pl-$1/pl-$1.log" tsx scripts/dailyPlRenewalPremiumChange.ts --job="$1" ;;
  cl-renewal-summaries)
    run cl-renewal-summaries cl-renewal-summaries/cl-renewal-summaries.log tsx scripts/dailyClRenewalSummaries.ts ;;
  renewal-premium-summary-refresh)
    run renewal-premium-summary-refresh renewal-premium-summaries/daily-refresh.log tsx scripts/dailyRenewalPremiumSummaryRefresh.ts ;;
  monthly)
    run monthly-renewal-premium-summaries renewal-premium-summaries/monthly.log tsx scripts/monthlyRenewalPremiumSummaries.ts
    code=$?
    run monthly-risk-profiles risk-profiles/monthly-risk-profiles.log tsx scripts/monthlyRiskProfiles.ts
    risk_code=$?
    [ "$code" -ne 0 ] && exit "$code"
    exit "$risk_code" ;;
  *)
    echo "usage: $0 morning-download|premium-change|renewal-summary|cl-renewal-summaries|renewal-premium-summary-refresh|monthly" >&2
    exit 2 ;;
esac
