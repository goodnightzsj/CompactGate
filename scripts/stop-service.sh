#!/usr/bin/env bash
set -euo pipefail

SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
PROJECT_DIR="${PROJECT_DIR:-$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)}"
RUNTIME_DIR="${RUNTIME_DIR:-$PROJECT_DIR/.codex-tasks/20260602-unified-logs-codex-compression/raw/runtime}"
LAUNCH_LABEL="${COMPACTGATE_LAUNCH_LABEL:-compactgate}"
STOP_LOG="$RUNTIME_DIR/compactgate.stop.log"
# Stop is deliberately transient: a safety-net start is armed before this script
# exits, so a stop that was meant to be a restart (or a maintenance step whose
# follow-up failed) cannot leave the proxy down. Set to 0 for a durable stop.
STOP_AUTO_RESTART_SECONDS="${COMPACTGATE_STOP_AUTO_RESTART_SECONDS:-5}"

source "$(dirname "$SCRIPT_PATH")/service-common.sh"

mkdir -p "$RUNTIME_DIR"
exec > >(tee -a "$STOP_LOG") 2>&1

job="gui/$(id -u)/$LAUNCH_LABEL"
echo "[$(timestamp)] Stopping $job"
echo "[$(timestamp)] Project: $PROJECT_DIR"

# Armed before the stop, not after, so that a failure anywhere below cannot
# leave the proxy down: the watcher only starts the service when nothing is
# listening, so a stop that failed simply makes it a no-op.
if [[ "$STOP_AUTO_RESTART_SECONDS" =~ ^[0-9]+$ ]] && [[ "$STOP_AUTO_RESTART_SECONDS" -gt 0 ]]; then
  echo "[$(timestamp)] Arming safety-net start in ${STOP_AUTO_RESTART_SECONDS}s (COMPACTGATE_STOP_AUTO_RESTART_SECONDS=0 to stop for good)"
  bash "$(dirname "$SCRIPT_PATH")/defer-start.sh" "$STOP_AUTO_RESTART_SECONDS"
else
  echo "[$(timestamp)] Auto-restart disabled; this stop is durable"
fi

# Stop, not uninstall. `bootout` would remove the job definition, and RunAtLoad
# means it has to be bootstrapped again before the service works — a stop command
# that silently disables crash recovery until the next login. `kill SIGTERM`
# leaves the agent registered; the KeepAlive{SuccessfulExit:false} rule sees the
# handler's exit 0 in src/server/main.ts as a clean stop and does not relaunch.
#
# To uninstall instead: launchctl bootout gui/$(id -u) "$LAUNCH_PLIST"
job_pid() {
  local details status
  if details="$(launchctl print "$job" 2>&1)"; then
    awk '/^[[:space:]]*pid = [1-9][0-9]*$/ && !seen++ { print $3 }' <<<"$details"
  else
    status=$?
    [[ "$status" == 113 ]] && return 0  # launchctl: could not find specified service
    echo "Could not inspect $job: $details" >&2
    return "$status"
  fi
}

pid="$(job_pid)"
if [[ -z "$pid" ]]; then
  echo "[$(timestamp)] $job has no running process; nothing to stop"
  exit 0
fi
echo "[$(timestamp)] Sending SIGTERM to $job (PID $pid)"
launchctl kill SIGTERM "$job"
deadline=$((SECONDS + 10))
while kill -0 "$pid" 2>/dev/null; do
  if [[ "$SECONDS" -ge "$deadline" ]]; then
    echo "[$(timestamp)] Stop failed; PID $pid is still running" >&2
    exit 1
  fi
  sleep 0.2
done
replacement="$(job_pid)"
if [[ -n "$replacement" ]]; then
  echo "[$(timestamp)] PID $pid exited but $job is running again (PID $replacement)" >&2
  exit 1
fi
echo "[$(timestamp)] CompactGate stopped; PID $pid exited"
echo "[$(timestamp)] Stop log: $STOP_LOG"
