#!/usr/bin/env bash
# Prod container watchdog: emails Andrew when a Boxwood container is down, unhealthy, restarting or
# gone, tries one restart if it stays broken, and emails again when it recovers.
#
# Why (2026-12-10): needrestart restarted containerd and Postgres in the same second. boxwood-mcp
# crashed on the killed DB connection while containerd was down, so Docker never saw the exit and
# never restarted it. Docker kept reporting the container "Up" (unhealthy: "task not found") for
# ~10 hours and nobody was told. Docker's own restart policy can't catch that, so this runs on the
# host, outside Docker, every minute from andrew's crontab on the prod droplet:
#
#   * * * * * /home/andrew/boxwood-watchdog/container-watchdog.sh
#
# Install: see host/README.md. Settings come from ~/.config/boxwood-watchdog/watchdog.env (chmod 600;
# see container-watchdog.env.example). Needs docker (andrew is in the docker group), curl and jq.
# State and its own log live in ~/.local/state/boxwood-watchdog/. `container-watchdog.sh --test`
# sends one test email and exits.

set -uo pipefail

CONF="${WATCHDOG_CONF:-$HOME/.config/boxwood-watchdog/watchdog.env}"
# shellcheck source=/dev/null
[[ -r "$CONF" ]] && . "$CONF"

: "${WATCH_CONTAINERS:=boxwood-mcp boxwood-tools boxwood-jobs ams360-etl portainer_agent}"
# Containers the watchdog may restart by itself. portainer_agent is left out on
# purpose, and so is ams360-etl: a restart could cut off a running sync.
: "${AUTOHEAL_CONTAINERS:=boxwood-mcp boxwood-tools boxwood-jobs}"
# HTTP health endpoints probed from the host, "container=url" pairs. These catch a process that is
# dead or wedged even when Docker still says "running".
: "${HEALTH_URLS:=boxwood-mcp=http://127.0.0.1:3000/healthz boxwood-tools=http://127.0.0.1:6000/healthz}"
: "${ALERT_AFTER:=2}"      # consecutive failed checks (one a minute) before the first email
: "${AUTOHEAL_AFTER:=5}"   # consecutive failed checks before one automatic `docker restart`
: "${REMIND_EVERY:=60}"    # failed checks between reminder emails while it stays broken
: "${DISK_ALERT_PCT:=90}"  # root filesystem use that counts as a problem
: "${ALERT_TO:=}"           # required, like RESEND_API_KEY; separate several with ";" or ","
: "${MAIL_FROM:=Boxwood Watchdog <watchdog@mail.tyneside.io>}"
: "${RESEND_API_KEY:=}"

STATE="${WATCHDOG_STATE:-$HOME/.local/state/boxwood-watchdog}"
LOG="$STATE/watchdog.log"
HOST="$(hostname)"
mkdir -p "$STATE"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >>"$LOG"; }

send_mail() { # subject body
  if [[ -z "$RESEND_API_KEY" ]]; then log "can't email (RESEND_API_KEY not set): $1"; return 1; fi
  if [[ -z "$ALERT_TO" ]]; then log "can't email (ALERT_TO not set): $1"; return 1; fi
  local payload status
  payload="$(jq -n --arg from "$MAIL_FROM" --arg to "$ALERT_TO" --arg subject "$1" --arg text "$2" \
    '{from: $from, to: ($to | split("[;,] *"; null)), subject: $subject, text: $text}')"
  status="$(curl -sS -o "$STATE/last-send.json" -w '%{http_code}' -m 30 https://api.resend.com/emails \
    -H "Authorization: Bearer $RESEND_API_KEY" -H 'Content-Type: application/json' --data-binary "$payload" 2>>"$LOG")"
  if [[ "$status" == 2* ]]; then log "emailed: $1"; return 0; fi
  log "email failed (HTTP $status): $1 — $(head -c 300 "$STATE/last-send.json" 2>/dev/null)"
  return 1
}

if [[ "${1:-}" == "--test" ]]; then
  send_mail "[$HOST] watchdog test" "The Boxwood container watchdog on $HOST can send email. $(date -u)" && echo sent || { echo "failed; see $LOG"; exit 1; }
  exit 0
fi

# One run at a time; a slow docker call must not stack up minute after minute.
exec 9>"$STATE/lock"
flock -n 9 || exit 0

in_list() { [[ " $2 " == *" $1 "* ]]; }

health_url() { local pair; for pair in $HEALTH_URLS; do [[ "${pair%%=*}" == "$1" ]] && { echo "${pair#*=}"; return; }; done; }

# Prints what's wrong with a container, or nothing if it's fine.
container_problem() {
  local name="$1" info status health exit_code url code
  if ! info="$(docker inspect --format '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}' "$name" 2>/dev/null)"; then
    echo "missing: there is no container named $name"; return
  fi
  IFS='|' read -r status health exit_code <<<"$info"
  if [[ "$status" != running ]]; then echo "not running: state=$status, last exit code $exit_code"; return; fi
  # The 2026-12-10 failure: Docker says running, but containerd has no task (the process is gone).
  if ! docker top "$name" >/dev/null 2>&1; then
    echo "Docker says running but the container's process is gone (containerd lost the task)"; return
  fi
  if [[ "$health" == unhealthy ]]; then
    echo "unhealthy: $(docker inspect --format '{{json .State.Health}}' "$name" 2>/dev/null | jq -r '.Log[-1].Output // ""' | tr '\n' ' ' | head -c 300)"
    return
  fi
  url="$(health_url "$name")"
  if [[ -n "$url" ]]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$url")"
    [[ "$code" == 200 ]] || { echo "health check $url answered ${code/000/nothing (no connection or timed out)}"; return; }
  fi
}

details() { # name
  local name="$1"
  echo "--- docker ps -a"
  docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}' 2>&1
  echo
  echo "--- $name state"
  docker inspect --format 'status={{.State.Status}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} restarts={{.RestartCount}} oomkilled={{.State.OOMKilled}}' "$name" 2>&1
  echo
  echo "--- last 40 log lines of $name"
  docker logs --tail 40 "$name" 2>&1 | cut -c1-400
}

# Tracks one named check across runs: alert after ALERT_AFTER failures, remind every REMIND_EVERY,
# optional heal after AUTOHEAL_AFTER, recovery email when it clears. $1=key $2=problem ("" = ok)
# $3=heal command ("" = none) $4=details command
track() {
  local key="$1" problem="$2" heal="$3" detail_cmd="$4" f="$STATE/$1"
  local streak=0 alerted=0 healed=0 since=""
  [[ -r "$f" ]] && read -r streak alerted healed since <"$f"

  if [[ -z "$problem" ]]; then
    if (( alerted > 0 )); then
      send_mail "[$HOST] RECOVERED: $key" "$key is healthy again (first failing check: $since, recovered $(date -u +%FT%TZ)).$( (( healed )) && echo " The watchdog restarted it.")"
    fi
    rm -f "$f"; return
  fi

  (( streak++ ))
  [[ -z "$since" ]] && since="$(date -u +%FT%TZ)"
  log "$key failing ($streak): $problem"

  local heal_note=""
  if [[ -n "$heal" ]] && (( !healed && streak >= AUTOHEAL_AFTER )); then
    healed=1
    if out="$($heal 2>&1)"; then
      heal_note="The watchdog ran \`$heal\` after $streak failed checks. It succeeded; you'll get a RECOVERED email if that fixed it."
    else
      heal_note="The watchdog ran \`$heal\` after $streak failed checks and it FAILED: $out
It probably needs recreating: Portainer > Stacks > the boxwood stack > Update the stack (or redeploy)."
    fi
    log "heal $key: $heal_note"
  fi

  local subject=""
  if (( alerted == 0 && streak >= ALERT_AFTER )); then subject="[$HOST] DOWN: $key"
  elif (( alerted > 0 && streak - alerted >= REMIND_EVERY )); then subject="[$HOST] STILL DOWN: $key"
  elif [[ -n "$heal_note" ]]; then subject="[$HOST] $key: automatic restart attempted"
  fi
  if [[ -n "$subject" ]]; then
    local body
    body="$key: $problem
Failing since $since ($streak checks, one a minute).
${heal_note:+
$heal_note
}
$($detail_cmd)"
    send_mail "$subject" "$body" && alerted=$streak
  fi
  echo "$streak $alerted $healed $since" >"$f"
}

# Docker itself. If it doesn't answer, nothing else can be checked this round.
if ! docker info >/dev/null 2>&1; then
  track docker "the Docker daemon is not responding" "" "systemctl status docker containerd --no-pager"
  exit 0
fi
track docker "" "" ""

for name in $WATCH_CONTAINERS; do
  heal=""; in_list "$name" "$AUTOHEAL_CONTAINERS" && heal="docker restart $name"
  track "$name" "$(container_problem "$name")" "$heal" "details $name"

  # A restart that fixed itself between checks (crash + Docker restart policy) is still worth knowing
  # about once, since it's how the 2026-12-09 crash went unnoticed.
  count="$(docker inspect --format '{{.RestartCount}}|{{.Id}}' "$name" 2>/dev/null)" || continue
  prev=""; [[ -r "$STATE/$name.restarts" ]] && prev="$(<"$STATE/$name.restarts")"
  # Skipped while an incident is open for it (that email covers it), and at most one an hour, so a
  # crash loop can't flood the inbox.
  if [[ -n "$prev" && "${prev#*|}" == "${count#*|}" && "${count%%|*}" -gt "${prev%%|*}" && ! -e "$STATE/$name" ]] \
     && [[ -z "$(find "$STATE" -maxdepth 1 -name "$name.restart-mailed" -mmin -60 2>/dev/null)" ]]; then
    touch "$STATE/$name.restart-mailed"
    send_mail "[$HOST] $name restarted" "Docker restarted $name (restart count ${prev%%|*} -> ${count%%|*}). It is running again; this is a heads-up that its process exited.

$(details "$name")"
  fi
  echo "$count" >"$STATE/$name.restarts"
done

disk_pct="$(df --output=pcent / | tail -1 | tr -dc 0-9)"
disk_problem=""; (( disk_pct >= DISK_ALERT_PCT )) && disk_problem="root filesystem is ${disk_pct}% full"
track disk "$disk_problem" "" "df -h /"

# Keep the watchdog's own log small.
if [[ -f "$LOG" ]] && (( $(stat -c %s "$LOG") > 1048576 )); then tail -n 2000 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
