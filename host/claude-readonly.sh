#!/usr/bin/env bash
# Forced command for Claude's read-only prod key (Andrew, 2026-12-11). prod's ~/.ssh/authorized_keys
# pins that key to this script:
#
#   restrict,from="67.205.179.65",command="/home/andrew/bin/claude-readonly" ssh-ed25519 AAAA… claude-readonly@tyneside-build
#
# The key has no passphrase and lives on tyneside-build, so it must never reach a shell: andrew is in
# prod's docker group, which is root-equivalent. Whatever the client asks for arrives in
# SSH_ORIGINAL_COMMAND and runs only if it is ONE command from the allowlist below, with every file
# it names inside READ_ROOTS. It is split shell-style (quotes work) but never evaluated: no pipes,
# redirects, globs, $(…) or ;. Pipe and filter on the calling side instead.
# Every request is logged to ~/.local/state/claude-readonly.log.

set -uo pipefail
set -f   # no globbing anywhere in this script

LOG="${CLAUDE_RO_LOG:-$HOME/.local/state/claude-readonly.log}"
TIMEOUT_S=120

# Files and directories that may be read. No secrets live under these (the watchdog's Resend key is
# in ~/.config, the sync's in ~/scripts/ams360-etl/.env; both stay out).
READ_ROOTS=(
  /var/log
  /opt/containers/boxwood-mcp/data
  "$HOME/.local/state"
  /etc/needrestart
  /etc/apt/apt.conf.d
)
# Overridable for tests only.
[[ -n "${CLAUDE_RO_READ_ROOTS:-}" ]] && IFS=: read -ra READ_ROOTS <<<"$CLAUDE_RO_READ_ROOTS"

log() { mkdir -p "$(dirname "$LOG")"; printf '%s %s %s\n' "$(date -u +%FT%TZ)" "${SSH_CLIENT%% *}" "$*" >>"$LOG"; }
deny() { log "DENIED ($1): $REQUEST"; echo "claude-readonly: denied: $1" >&2; exit 126; }

REQUEST="${SSH_ORIGINAL_COMMAND:-}"
if [[ -z "$REQUEST" ]]; then
  cat >&2 <<'EOF'
claude-readonly: run one read-only command, e.g.
  docker ps -a | docker inspect NAME | docker logs --tail 100 NAME
  cat|head|tail|grep|zgrep|zcat|wc|ls|stat|jq FILE...   (under /var/log, /opt/containers/boxwood-mcp/data,
                                                          ~/.local/state, /etc/needrestart, /etc/apt/apt.conf.d)
  df -h | uptime | free -h | date | crontab -l | systemctl status UNIT | systemctl list-timers | sar ...
  (docker inspect: JSON only, environment values redacted)
EOF
  exit 2
fi

# Shell-style split without evaluation (python's shlex), NUL-separated so any byte survives.
mapfile -d '' ARGV < <(python3 -c 'import shlex, sys
for a in shlex.split(sys.argv[1]): sys.stdout.write(a + "\0")' "$REQUEST" 2>/dev/null) || deny "unparseable command"
(( ${#ARGV[@]} > 0 )) || deny "empty command"

cmd="${ARGV[0]}"
sub="${ARGV[1]:-}"

case "$cmd" in
  docker)
    # Subcommand must come first (no -H/--context/--config before it) and be read-only.
    case "$sub" in
      ps|inspect|logs|top|images|info|version|stats) ;;
      *) deny "docker $sub is not allowed" ;;
    esac
    if [[ "$sub" == stats ]] && ! printf '%s\n' "${ARGV[@]}" | grep -qx -- '--no-stream'; then deny "docker stats needs --no-stream"; fi
    # inspect prints each container's environment (PGPASSWORD, API keys…). Its values are redacted
    # below, so a --format template that could print them anyway is refused.
    if [[ "$sub" == inspect ]] && printf '%s\n' "${ARGV[@]:2}" | grep -qE -- '^(-f|--format)'; then deny "docker inspect --format is not allowed (use jq on the JSON)"; fi
    ;;
  systemctl)
    case "$sub" in status|list-units|list-timers|is-active|is-failed) ;; *) deny "systemctl $sub is not allowed" ;; esac
    ;;
  crontab)
    [[ "${#ARGV[@]}" -eq 2 && "$sub" == -l ]] || deny "only crontab -l is allowed"
    ;;
  sar)
    # sar -o writes a file.
    printf '%s\n' "${ARGV[@]:1}" | grep -qE -- '^-o' && deny "sar -o is not allowed"
    ;;
  cat|head|tail|grep|zgrep|zcat|wc|ls|stat|jq|df|uptime|free|date|last|uname|hostname|id|whoami) ;;
  *) deny "$cmd is not an allowed command" ;;
esac

under_roots() { # resolved path
  local root real_root
  for root in "${READ_ROOTS[@]}"; do
    real_root="$(realpath -m -- "$root")"
    [[ "$1" == "$real_root" || "$1" == "$real_root"/* ]] && return 0
  done
  return 1
}

# Everything runs in an empty directory, so a command given no path (grep -r PATTERN, ls -R) reads
# nothing. Any argument that names something on disk (the whole argument, the value of
# --opt=VALUE, or the path glued to a short option like -f/path) must resolve inside READ_ROOTS.
EMPTY_DIR="${CLAUDE_RO_EMPTY_DIR:-$HOME/.cache/claude-readonly-empty}"
mkdir -p "$EMPTY_DIR" && cd "$EMPTY_DIR" || deny "cannot use the empty working directory"
[[ -z "$(ls -A)" ]] || deny "the empty working directory $EMPTY_DIR is not empty"
for arg in "${ARGV[@]:1}"; do
  candidates=("$arg")
  if [[ "$arg" == -* ]]; then
    candidates=()
    [[ "$arg" == *=* ]] && candidates+=("${arg#*=}")
    [[ "$arg" == */* ]] && candidates+=("/${arg#*/}")
  fi
  for c in "${candidates[@]}"; do
    [[ -z "$c" || ! -e "$c" ]] && continue
    real="$(realpath -- "$c")"
    [[ "$real" == "$(realpath -- "$EMPTY_DIR")" ]] && continue   # "." (e.g. a grep pattern) is the empty dir
    under_roots "$real" || deny "$c is outside the readable directories"
  done
done

log "RUN: $REQUEST"
if [[ "$cmd" == docker && "$sub" == inspect ]]; then
  timeout "$TIMEOUT_S" "${ARGV[@]}" </dev/null | jq 'map(if (.Config.Env | type) == "array" then .Config.Env |= map(sub("=.*"; "=<redacted>")) else . end)'
  exit "${PIPESTATUS[0]}"
fi
exec timeout "$TIMEOUT_S" "${ARGV[@]}" </dev/null
