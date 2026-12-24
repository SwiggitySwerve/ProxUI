#!/usr/bin/env bash
# Capture one zero-turn `/usage` snapshot from the official signed-in `agy` CLI and drop it
# atomically for prox-history. Never touches Google OAuth tokens or private endpoints directly.
# Serialized with `prox-agy-recover.sh` under `.agy.lock` so circuit-breaker transitions never race.
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=deploy/prox-agy-lib.sh
source "${AGY_LIB_PATH:-$SCRIPT_DIR/prox-agy-lib.sh}"

AGY_BIN="${AGY_BIN:-$HOME/.local/bin/agy}"
# Last reviewed version. `agy` updates itself, so a different version is recorded as an event
# rather than tripping the breaker; the output checks below are what gate each snapshot.
AGY_EXPECTED_VERSION="${AGY_EXPECTED_VERSION:-1.5.20}"
AGY_DATA_DIR="${AGY_DATA_DIR:-$HOME/.local/share/prox-history}"
AGY_SNAPSHOT_PATH="${AGY_SNAPSHOT_PATH:-$AGY_DATA_DIR/agy-usage.json}"
AGY_STOP_FLAG="${AGY_STOP_FLAG:-$AGY_DATA_DIR/agy-usage.stopped}"
AGY_EVENTS_PATH="${AGY_EVENTS_PATH:-$AGY_DATA_DIR/agy-events.jsonl}"
AGY_EVENT_HOOK="${AGY_EVENT_HOOK:-}"
AGY_WORKDIR="${AGY_WORKDIR:-$AGY_DATA_DIR/agy-cwd}"
# Fixed and outside the prox-history data mount, so the server never sees raw CLI text.
AGY_FAILURE_PATH="$HOME/.local/state/prox-agy/last-failure.txt"
AGY_INSTANCE_ID="${AGY_INSTANCE_ID:-gemini-primary}"
AGY_SOURCE_LABEL="${AGY_SOURCE_LABEL:-Gemini}"
# /usage reports balances without a tier. Omit an unset plan to preserve the last known tier.
AGY_PLAN="${AGY_PLAN:-}"
AGY_RECOVERY_PROBE="${AGY_RECOVERY_PROBE:-0}"
AGY_VERSION_TIMEOUT_SEC="${AGY_VERSION_TIMEOUT_SEC:-15}"
AGY_USAGE_TIMEOUT_SEC="${AGY_USAGE_TIMEOUT_SEC:-90}"
AGY_KILL_AFTER_SEC="${AGY_KILL_AFTER_SEC:-5}"

mkdir -p -m 700 "$AGY_DATA_DIR" "$AGY_WORKDIR"

lock_held=0
if [[ "$AGY_RECOVERY_PROBE" != "1" ]]; then
  exec 8>"$AGY_DATA_DIR/.agy.lock"
  if ! flock -n 8; then
    exit 0
  fi
  lock_held=1
fi

release_lock() {
  if ((lock_held == 1)); then
    exec 8>&-
    lock_held=0
  fi
}

if [[ "$AGY_RECOVERY_PROBE" != "1" && -e "$AGY_STOP_FLAG" ]]; then
  echo "prox-agy-usage paused by circuit breaker ($AGY_STOP_FLAG); next recovery probe runs once an hour has passed." >&2
  exit 0
fi

# Keep what the tripping run printed, for diagnosis: one 0600 file, overwritten on every trip. Each
# part has NUL bytes dropped and every email address masked over the whole text, then is capped at
# 64 KiB, so a cut can only shorten a mask, never expose part of an address. Bounded quantifiers
# keep masking linear. A report that cannot be written in full is discarded so the previous one
# stays intact.
save_last_failure() {
  local reason="$1"
  local dir tmp part path
  dir=$(dirname "$AGY_FAILURE_PATH")
  mkdir -p -m 700 "$dir" && tmp=$(mktemp "$dir/.last-failure.XXXXXX") || return 0
  if ! printf 'at: %s\nreason: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$reason" > "$tmp"; then
    rm -f -- "$tmp"
    return 0
  fi
  for part in "version:${version_file:-}" "stdout:${raw_file:-}" "stderr:${err_file:-}"; do
    path="${part#*:}"
    if ! printf '\n--- %s ---\n' "${part%%:*}" >> "$tmp" ||
      { [[ -n "$path" && -f "$path" ]] && ! node -e '
const text = require("node:fs").readFileSync(process.argv[1], "utf8")
  .replace(/\0/g, "")
  // Local part: every RFC 5322 atext character plus dots (\x27 is an apostrophe).
  .replace(/[A-Z0-9!#$%&\x27*+\/=?^_`{|}~.-]{1,64}@[A-Z0-9.-]{1,255}\.[A-Z]{2,63}/gi, "[email]");
process.stdout.write(Buffer.from(text).subarray(0, 65536));
' "$path" >> "$tmp"; }; then
      rm -f -- "$tmp"
      return 0
    fi
  done
  mv -T -f -- "$tmp" "$AGY_FAILURE_PATH" || rm -f -- "$tmp"
}

trip_stop_flag() {
  local category="$1"
  local reason="$2"
  local version="${3:-}"
  local final_category="$category"
  local attempts=0
  local event_line=""
  if [[ "$AGY_RECOVERY_PROBE" == "1" ]]; then
    final_category="hard_stop"
    attempts=1
  fi
  # Always persist the stop flag first, then record the event, then release `.agy.lock` BEFORE
  # invoking any external event hook so a slow hook never blocks `prox-agy-recover.path`.
  agy_write_stop_flag "$AGY_STOP_FLAG" "$final_category" "$reason" "$version" "$attempts"
  if [[ "$AGY_RECOVERY_PROBE" != "1" ]]; then
    event_line=$(agy_record_event "$AGY_EVENTS_PATH" "circuit_breaker_tripped" "$final_category" "$reason" "$version" || true)
  fi
  save_last_failure "$final_category: $reason" || true
  release_lock
  if [[ -n "$event_line" ]]; then
    agy_dispatch_hook "$event_line"
  fi
  echo "prox-agy-usage circuit breaker tripped ($final_category: $reason); flag written to $AGY_STOP_FLAG." >&2
  exit 1
}

if [[ ! -x "$AGY_BIN" ]]; then
  trip_stop_flag "hard_stop" "missing-agy-binary"
fi
if ! command -v node >/dev/null 2>&1; then
  trip_stop_flag "hard_stop" "missing-node-runtime"
fi

# Run CLI commands inside a dedicated process group (with fd 8 closed) so timeouts kill every
# descendant cleanly without leaking the lock.
version_file=$(mktemp "$AGY_DATA_DIR/.agy-ver.XXXXXX")
raw_file=$(mktemp "$AGY_DATA_DIR/.agy-raw.XXXXXX")
err_file=$(mktemp "$AGY_DATA_DIR/.agy-err.XXXXXX")
out_file=$(mktemp "$AGY_DATA_DIR/.agy-usage.XXXXXX")
cleanup() {
  rm -f -- "$version_file" "$raw_file" "$err_file" "$out_file"
}
trap cleanup EXIT

version_exit=0
AGY_TIMEOUT_SAME_GROUP="$AGY_RECOVERY_PROBE" agy_run_with_timeout "$AGY_VERSION_TIMEOUT_SEC" "$AGY_KILL_AFTER_SEC" "$AGY_BIN" --version > "$version_file" 2> "$err_file" || version_exit=$?
if ((version_exit == 124 || version_exit == 137)); then
  trip_stop_flag "transient" "agy-version-timeout"
fi
actual_version=$(head -n 1 "$version_file")
# Only a clean exit with a dotted version number (surrounding whitespace allowed) counts; anything
# else never reaches /usage or the logs. Bash drops NUL bytes in $(...), so reject them first.
if ((version_exit != 0)) || ! tr -d '\000' < "$version_file" | cmp -s - "$version_file" ||
  [[ ! "$actual_version" =~ ^[[:space:]]*([0-9]+(\.[0-9]+)+)[[:space:]]*$ ]]; then
  trip_stop_flag "hard_stop" "unreadable-agy-version"
fi
actual_version="${BASH_REMATCH[1]}"
if [[ "$actual_version" != "$AGY_EXPECTED_VERSION" ]]; then
  # Deduplicated per version against the retained event log (last 200 events). No hook: this is
  # not a breaker transition.
  agy_record_event "$AGY_EVENTS_PATH" "agy_version_changed" "recovery" "agy-version:${actual_version}:previous:${AGY_EXPECTED_VERSION}" "$actual_version" "$actual_version" >/dev/null
fi

cd "$AGY_WORKDIR"
cmd_exit=0
AGY_TIMEOUT_SAME_GROUP="$AGY_RECOVERY_PROBE" agy_run_with_timeout "$AGY_USAGE_TIMEOUT_SEC" "$AGY_KILL_AFTER_SEC" "$AGY_BIN" --output-format json --print-timeout 60s -p "/usage" > "$raw_file" 2> "$err_file" || cmd_exit=$?
if ((cmd_exit != 0)); then
  # Fail closed by default: only explicit timeout exits and recognized network/transport
  # diagnostics qualify as `transient`; auth, policy, rate-limit, CLI flag, and unknown errors
  # always force `hard_stop`.
  if grep -Eiq '401|403|429|unauthenticated|tos_violation|suspended|unauthorized|forbidden|permission_denied|not logged in|login required|sign.?in|rate.?limit' "$raw_file" "$err_file" 2>/dev/null; then
    trip_stop_flag "hard_stop" "auth-or-policy-error" "$actual_version"
  fi
  if ((cmd_exit == 124 || cmd_exit == 137)); then
    trip_stop_flag "transient" "agy-command-timeout" "$actual_version"
  fi
  if grep -Eiq 'timed out|deadline exceeded|request timeout|connection timeout|econnreset|econnrefused|etimedout|ehostunreach|enetunreach|eai_again|temporary failure in name resolution|connection reset|network is unreachable|bad gateway|service unavailable|(http([[:space:]]+status)?|status([[:space:]]+code)?)[:[:space:]]+50[234]\b' "$raw_file" "$err_file" 2>/dev/null; then
    trip_stop_flag "transient" "agy-transient-transport-error" "$actual_version"
  fi
  trip_stop_flag "hard_stop" "agy-command-failed" "$actual_version"
fi

validation_code=0
node - "$raw_file" "$out_file" "$AGY_INSTANCE_ID" "$AGY_SOURCE_LABEL" "$actual_version" "$AGY_PLAN" "${NOW_MS:-}" <<'NODE' || validation_code=$?
const fs = require('node:fs');

const [rawPath, outPath, instanceId, sourceLabel, agyVersion, plan, nowOverride] = process.argv.slice(2);
const raw = fs.readFileSync(rawPath, 'utf8');
if (!raw.trim() || Buffer.byteLength(raw, 'utf8') > 256 * 1024) {
  process.exit(2);
}
if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(raw)) {
  process.exit(3);
}
let usage;
try {
  usage = JSON.parse(raw);
} catch {
  process.exit(4);
}
if (
  !usage ||
  typeof usage !== 'object' ||
  usage.num_turns !== 0 ||
  !usage.usage ||
  usage.usage.total_tokens !== 0
) {
  process.exit(9);
}
if (
  usage.status !== 'SUCCESS' ||
  !usage.command ||
  usage.command.name !== 'usage' ||
  !usage.command.data ||
  !Array.isArray(usage.command.data.groups)
) {
  process.exit(5);
}

let has5h = false;
let hasWeekly = false;
for (const group of usage.command.data.groups) {
  if (!group || typeof group.name !== 'string' || !Array.isArray(group.buckets)) {
    process.exit(6);
  }
  const isGemini = group.name.trim().toLowerCase() === 'gemini models';
  for (const bucket of group.buckets) {
    if (!bucket || typeof bucket !== 'object') {
      process.exit(7);
    }
    // `agy` omits remaining_fraction when it is exactly 0 (Go `omitempty`): absent means exhausted.
    const remaining = 'remaining_fraction' in bucket ? bucket.remaining_fraction : 0;
    if (
      typeof bucket.id !== 'string' ||
      typeof bucket.name !== 'string' ||
      typeof bucket.window !== 'string' ||
      typeof remaining !== 'number' ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      remaining > 1 ||
      // agy 1.5.27 omits reset_time on an unused bucket (no active reset clock); present must parse.
      (bucket.reset_time !== undefined &&
        (typeof bucket.reset_time !== 'string' || !Number.isFinite(Date.parse(bucket.reset_time))))
    ) {
      process.exit(7);
    }
    if (isGemini && bucket.id.trim() === 'gemini-5h') has5h = true;
    if (isGemini && bucket.id.trim() === 'gemini-weekly') hasWeekly = true;
  }
}
if (!has5h || !hasWeekly) {
  process.exit(8);
}

const observedAtMs = nowOverride && /^\d+$/.test(nowOverride) ? Number(nowOverride) : Date.now();
const envelope = {
  schemaVersion: 1,
  instanceId,
  sourceLabel,
  observedAtMs,
  agyVersion,
  ...(plan ? { plan } : {}),
  usage,
};
fs.writeFileSync(outPath, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
NODE

if ((validation_code != 0)); then
  case "$validation_code" in
    3) trip_stop_flag "hard_stop" "unexpected-email-in-output" "$actual_version" ;;
    9) trip_stop_flag "hard_stop" "non-zero-turns" "$actual_version" ;;
    *) trip_stop_flag "hard_stop" "validation-failed" "$actual_version" ;;
  esac
fi

if ! chmod 600 "$out_file" || ! mv -T -f -- "$out_file" "$AGY_SNAPSHOT_PATH"; then
  trip_stop_flag "hard_stop" "snapshot-write-failed" "$actual_version"
fi
if [[ "$AGY_RECOVERY_PROBE" == "1" ]]; then
  rm -f -- "$AGY_STOP_FLAG"
fi
