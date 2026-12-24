import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHandler } from '../server/app';
import { QuotaCollector } from '../server/quota/collector';
import { QuotaStore } from '../server/quota/store';
import { validateSourceManifest } from '../src/domain/providerSources/manifest';

const IN_USE_FIXTURE = JSON.parse(
  readFileSync(resolve(import.meta.dir, 'fixtures/agy-usage/in-use.json'), 'utf8')
) as Record<string, unknown>;

const USAGE_SCRIPT = resolve(import.meta.dir, '../deploy/prox-agy-usage.sh');
const RECOVER_SCRIPT = resolve(import.meta.dir, '../deploy/prox-agy-recover.sh');
const BASE_NOW = Date.parse('2026-11-26T03:00:00Z');
const HOUR_MS = 3600 * 1000;
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function tempDir(prefix = 'prox-agy-cb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupHarness(options: {
  agyBehavior: string;
  timerEnabled?: boolean;
  timerActive?: boolean;
}) {
  const dir = tempDir();
  const dataDir = join(dir, 'data');
  const snapshotPath = join(dataDir, 'agy-usage.json');
  const stopFlag = join(dataDir, 'agy-usage.stopped');
  const eventsPath = join(dataDir, 'agy-events.jsonl');
  const fakeAgy = join(dir, 'fake-agy');
  const fakeSystemctl = join(dir, 'fake-systemctl');
  const fakeHook = join(dir, 'fake-hook');
  const systemctlLog = join(dir, 'systemctl.log');
  const hookLog = join(dir, 'hook.log');
  const agyCallLog = join(dir, 'agy-calls.log');
  // The diagnostic file lives under $HOME; tests point HOME at the temp dir.
  const failurePath = join(dir, '.local', 'state', 'prox-agy', 'last-failure.txt');

  writeFileSync(fakeAgy, options.agyBehavior.replaceAll('__CALL_LOG__', agyCallLog), {
    mode: 0o755,
  });
  chmodSync(fakeAgy, 0o755);

  const enabledOut = options.timerEnabled === false ? 'disabled' : 'enabled';
  const activeOut = options.timerActive === false ? 'inactive' : 'active';
  writeFileSync(
    fakeSystemctl,
    `#!/usr/bin/env bash
echo "$*" >> "${systemctlLog}"
if [[ "$*" == *"is-enabled"* ]]; then
  echo "${enabledOut}"
  [[ "${enabledOut}" == "enabled" ]] && exit 0 || exit 1
fi
if [[ "$*" == *"is-active"* ]]; then
  echo "${activeOut}"
  [[ "${activeOut}" == "active" ]] && exit 0 || exit 3
fi
exit 0
`,
    { mode: 0o755 }
  );
  chmodSync(fakeSystemctl, 0o755);

  writeFileSync(
    fakeHook,
    `#!/usr/bin/env bash
cat >> "${hookLog}"
`,
    { mode: 0o755 }
  );
  chmodSync(fakeHook, 0o755);

  const baseEnv = {
    ...process.env,
    AGY_BIN: fakeAgy,
    AGY_EXPECTED_VERSION: '1.5.17',
    AGY_DATA_DIR: dataDir,
    AGY_SNAPSHOT_PATH: snapshotPath,
    AGY_STOP_FLAG: stopFlag,
    AGY_EVENTS_PATH: eventsPath,
    HOME: dir,
    AGY_EVENT_HOOK: fakeHook,
    AGY_USAGE_SCRIPT: USAGE_SCRIPT,
    SYSTEMCTL_BIN: fakeSystemctl,
  };

  const runUsage = (nowMs: number, extra: Record<string, string> = {}) =>
    spawnSync('bash', [USAGE_SCRIPT], {
      env: { ...baseEnv, NOW_MS: String(nowMs), ...extra },
      encoding: 'utf8',
    });

  const runRecover = (nowMs: number, extra: Record<string, string> = {}) =>
    spawnSync('bash', [RECOVER_SCRIPT], {
      env: { ...baseEnv, NOW_MS: String(nowMs), ...extra },
      encoding: 'utf8',
    });

  const readEvents = () =>
    existsSync(eventsPath)
      ? readFileSync(eventsPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];

  return {
    dir,
    dataDir,
    snapshotPath,
    stopFlag,
    eventsPath,
    fakeAgy,
    systemctlLog,
    hookLog,
    agyCallLog,
    failurePath,
    runUsage,
    runRecover,
    readEvents,
  };
}

describe('prox-agy circuit breaker events, hourly recovery, and timer watchdog', () => {
  test('transient trip emits event, defers for an hour, then probes and restarts timer on recovery', () => {
    const fixtureJson = JSON.stringify(IN_USE_FIXTURE);
    const modeFile = join(tempDir('prox-agy-mode-'), 'mode');
    writeFileSync(modeFile, 'fail');

    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
if [[ "$(cat "${modeFile}")" == "fail" ]]; then
  echo "network timeout" >&2
  exit 124
fi
cat <<'JSON'
${fixtureJson}
JSON
`,
    });

    // 1. Transient failure trips circuit breaker and emits event + invokes hook.
    const tripped = h.runUsage(BASE_NOW);
    expect(tripped.status).toBe(1);
    const flag = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(flag).toMatchObject({
      category: 'transient',
      reason: 'agy-command-timeout',
      attempts: 0,
      trippedAtMs: BASE_NOW,
    });
    expect(h.readEvents().map((e) => e.event)).toEqual(['circuit_breaker_tripped']);
    expect(readFileSync(h.hookLog, 'utf8')).toContain('"circuit_breaker_tripped"');

    // 2. Immediate recovery check (inside the hour) defers without probing agy.
    const early = h.runRecover(BASE_NOW + 60_000);
    expect(early.status).toBe(0);
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(h.readEvents().map((e) => e.event)).toEqual([
      'circuit_breaker_tripped',
      'recovery_check_deferred',
    ]);

    // 3. Another early run deduplicates the deferred event (no spam).
    expect(h.runRecover(BASE_NOW + 120_000).status).toBe(0);
    expect(h.readEvents()).toHaveLength(2);

    // 4. Half an hour in, still deferred.
    expect(h.runRecover(BASE_NOW + HOUR_MS / 2).status).toBe(0);
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // 5. After an hour with agy healthy again, recovery probe succeeds, clears flag, and restarts timer.
    writeFileSync(modeFile, 'ok');
    const recovered = h.runRecover(BASE_NOW + HOUR_MS, { AGY_PLAN: 'g1-pro-tier' });
    expect(recovered.status).toBe(0);
    expect(existsSync(h.stopFlag)).toBe(false);
    expect(existsSync(h.snapshotPath)).toBe(true);
    expect(JSON.parse(readFileSync(h.snapshotPath, 'utf8')).plan).toBe('g1-pro-tier');
    expect(readFileSync(h.systemctlLog, 'utf8')).toContain('--user restart prox-agy-usage.timer');
    expect(h.readEvents().map((e) => e.event)).toEqual([
      'circuit_breaker_tripped',
      'recovery_check_deferred',
      'recovery_check_started',
      'recovery_check_passed',
      'timer_restarted',
    ]);
  });

  test('failed recovery probe keeps the breaker open and retries every hour until agy recovers', () => {
    const fixtureJson = JSON.stringify(IN_USE_FIXTURE);
    const modeFile = join(tempDir('prox-agy-retry-'), 'mode');
    writeFileSync(modeFile, 'fail');
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
if [[ "$(cat "${modeFile}")" == "fail" ]]; then
  echo "connection reset" >&2
  exit 1
fi
cat <<'JSON'
${fixtureJson}
JSON
`,
    });
    const calls = () => readFileSync(h.agyCallLog, 'utf8').trim().split('\n').length;

    expect(h.runUsage(BASE_NOW).status).toBe(1);
    // An hour later the probe runs, fails, and restarts the hour from the probe time.
    expect(h.runRecover(BASE_NOW + HOUR_MS).status).toBe(0);
    expect(calls()).toBe(2);
    const failed = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(failed).toMatchObject({ attempts: 1, trippedAtMs: BASE_NOW + HOUR_MS });

    // Half an hour after the failed probe: no call.
    expect(h.runRecover(BASE_NOW + HOUR_MS + HOUR_MS / 2).status).toBe(0);
    expect(calls()).toBe(2);

    // A full hour after the failed probe, agy is healthy again: probe passes and capture resumes.
    writeFileSync(modeFile, 'ok');
    expect(h.runRecover(BASE_NOW + 2 * HOUR_MS).status).toBe(0);
    expect(calls()).toBe(3);
    expect(existsSync(h.stopFlag)).toBe(false);
    expect(existsSync(h.snapshotPath)).toBe(true);
    expect(h.readEvents().map((e) => e.event)).toEqual([
      'circuit_breaker_tripped',
      'recovery_check_started',
      'recovery_check_failed',
      'recovery_check_deferred',
      'recovery_check_started',
      'recovery_check_passed',
      'timer_restarted',
    ]);
  });

  test('403 / 401 / CLI flag / unknown failures classify as hard_stop and recovery probes once an hour', () => {
    for (const errText of [
      'HTTP 403 TOS_VIOLATION',
      'HTTP 401: UNAUTHENTICATED',
      'Invalid value for --print-timeout',
      'Invalid value 503 for --print-timeout',
      'unexpected internal failure',
    ]) {
      const h = setupHarness({
        agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
echo "${errText}" >&2
exit 1
`,
      });

      expect(h.runUsage(BASE_NOW).status).toBe(1);
      const flag = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
      expect(flag.category).toBe('hard_stop');
      // Inside the hour: no probe.
      expect(h.runRecover(BASE_NOW + HOUR_MS / 2).status).toBe(0);
      expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(1);
      // After the hour: exactly one probe, which fails and keeps the breaker open.
      expect(h.runRecover(BASE_NOW + HOUR_MS).status).toBe(0);
      expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(2);
      expect(existsSync(h.stopFlag)).toBe(true);
      expect(h.readEvents().map((e) => e.event)).toEqual([
        'circuit_breaker_tripped',
        'recovery_check_deferred',
        'recovery_check_started',
        'recovery_check_failed',
      ]);
    }
  });

  test('failed snapshot write during recovery probe preserves reason and waits another hour', () => {
    const fixtureJson = JSON.stringify(IN_USE_FIXTURE);
    const modeFile = join(tempDir('prox-agy-snapfail-'), 'mode');
    writeFileSync(modeFile, 'fail');
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
if [[ "$(cat "${modeFile}")" == "fail" ]]; then
  echo "connection reset" >&2
  exit 1
fi
cat <<'JSON'
${fixtureJson}
JSON
`,
    });

    expect(h.runUsage(BASE_NOW).status).toBe(1);
    // Block atomic mv into snapshotPath by putting a non-empty directory there.
    writeFileSync(modeFile, 'ok');
    mkdirSync(h.snapshotPath, { recursive: true });
    writeFileSync(join(h.snapshotPath, 'blocker'), 'x');

    expect(h.runRecover(BASE_NOW + HOUR_MS).status).toBe(0);
    const flag = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(flag).toMatchObject({
      category: 'hard_stop',
      reason: 'snapshot-write-failed',
      attempts: 1,
    });
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(2);
    expect(h.readEvents().at(-1)).toMatchObject({
      event: 'recovery_check_failed',
      reason: 'snapshot-write-failed',
    });

    // A recovery run inside the next hour must NOT call /usage again.
    expect(h.runRecover(BASE_NOW + HOUR_MS + HOUR_MS / 2).status).toBe(0);
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  test('outer probe timeout kills hung /usage child process tree before recovery returns', () => {
    const modeFile = join(tempDir('prox-agy-hang-'), 'mode');
    const pidFile = join(tempDir('prox-agy-pid-'), 'cli.pid');
    writeFileSync(modeFile, 'fail');
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "$$" > "${pidFile}"
echo "usage" >> "__CALL_LOG__"
if [[ "$(cat "${modeFile}")" == "hang" ]]; then
  trap '' TERM
  sleep 30
fi
echo "connection reset" >&2
exit 1
`,
    });

    expect(h.runUsage(BASE_NOW).status).toBe(1);
    writeFileSync(modeFile, 'hang');
    const started = Date.now();
    const res = h.runRecover(BASE_NOW + HOUR_MS, {
      AGY_USAGE_TIMEOUT_SEC: '30',
      AGY_PROBE_TIMEOUT_SEC: '0.5',
    });
    expect(res.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
    const cliPid = Number(readFileSync(pidFile, 'utf8').trim());
    // Child CLI process must already be terminated when recovery returns.
    let alive = true;
    try {
      process.kill(cliPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    const flag = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(flag).toMatchObject({ category: 'hard_stop', attempts: 1 });
    // A recovery run inside the next hour does not probe again.
    expect(h.runRecover(BASE_NOW + HOUR_MS + HOUR_MS / 2).status).toBe(0);
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  test('persists hard_stop even when event directory is unwritable and never downgrades hard_stop', () => {
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
echo "HTTP 403 TOS_VIOLATION" >&2
exit 1
`,
    });
    // Point AGY_EVENTS_PATH under a regular file so mkdir for its parent directory fails.
    const blockerFile = join(h.dir, 'not-a-dir');
    writeFileSync(blockerFile, 'file');
    const badEventsPath = join(blockerFile, 'nested', 'agy-events.jsonl');

    expect(h.runUsage(BASE_NOW, { AGY_EVENTS_PATH: badEventsPath }).status).toBe(1);
    expect(existsSync(h.stopFlag)).toBe(true);
    const flag = JSON.parse(readFileSync(h.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(flag).toMatchObject({ category: 'hard_stop', reason: 'auth-or-policy-error' });

    // Next tick sees the breaker and does not call /usage again.
    expect(h.runUsage(BASE_NOW + 60_000, { AGY_EVENTS_PATH: badEventsPath }).status).toBe(0);
    expect(readFileSync(h.agyCallLog, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  test('normal usage timeout kills descendant tree without holding lock so recovery runs immediately', () => {
    const descPidFile = join(tempDir('prox-agy-desc-'), 'desc.pid');
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
bash -c 'trap "" TERM; echo "$$" > "${descPidFile}"; sleep 30' &
sleep 30
`,
    });

    const tripped = h.runUsage(BASE_NOW, {
      AGY_USAGE_TIMEOUT_SEC: '0.4',
      AGY_KILL_AFTER_SEC: '0.2',
    });
    expect(tripped.status).toBe(1);
    const descPid = Number(readFileSync(descPidFile, 'utf8').trim());
    let alive = true;
    try {
      process.kill(descPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    // Recovery acquires lock immediately and records deferred cooldown event.
    expect(h.runRecover(BASE_NOW + 1_000).status).toBe(0);
    expect(h.readEvents().map((e) => e.event)).toEqual([
      'circuit_breaker_tripped',
      'recovery_check_deferred',
    ]);
  });

  test('slow event hook runs after releasing lock so immediate recovery check is not blocked', async () => {
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
echo "HTTP 403 TOS_VIOLATION" >&2
exit 1
`,
    });
    const slowHook = join(h.dir, 'slow-hook');
    const hookStarted = join(h.dir, 'hook.started');
    writeFileSync(
      slowHook,
      `#!/usr/bin/env bash
cat >> "${h.hookLog}"
touch "${hookStarted}"
sleep 6
`,
      { mode: 0o755 }
    );
    chmodSync(slowHook, 0o755);

    const usageChild = spawn('bash', [USAGE_SCRIPT], {
      env: {
        ...process.env,
        AGY_BIN: h.fakeAgy,
        AGY_EXPECTED_VERSION: '1.5.17',
        AGY_DATA_DIR: h.dataDir,
        AGY_SNAPSHOT_PATH: h.snapshotPath,
        AGY_STOP_FLAG: h.stopFlag,
        AGY_EVENTS_PATH: h.eventsPath,
        HOME: h.dir,
        AGY_EVENT_HOOK: slowHook,
        NOW_MS: String(BASE_NOW),
      },
      stdio: 'ignore',
    });
    // Wait until the hook has actually started (so usage is in the middle of the 6s hook).
    const deadline = Date.now() + 5000;
    while (!existsSync(hookStarted) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(existsSync(hookStarted)).toBe(true);

    // Run recovery concurrently while the 6s hook is still running; it must NOT wait 6s or skip!
    const t0 = Date.now();
    const rec = h.runRecover(BASE_NOW + 1_000, { AGY_EVENT_HOOK: '' });
    expect(rec.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(h.readEvents().map((e) => e.event)).toEqual([
      'circuit_breaker_tripped',
      'recovery_check_deferred',
    ]);
    usageChild.kill('SIGKILL');
  });

  test('agy self-update to a new version records one event and keeps capturing', () => {
    const fixtureJson = JSON.stringify(IN_USE_FIXTURE);
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.18"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
cat <<'JSON'
${fixtureJson}
JSON
`,
    });

    expect(h.runUsage(BASE_NOW).status).toBe(0);
    expect(existsSync(h.stopFlag)).toBe(false);
    const snapshot = JSON.parse(readFileSync(h.snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(snapshot.agyVersion).toBe('1.5.18');
    // A second run on the same version does not repeat the event.
    expect(h.runUsage(BASE_NOW + 600_000).status).toBe(0);
    expect(h.readEvents()).toEqual([
      expect.objectContaining({
        event: 'agy_version_changed',
        reason: 'agy-version:1.5.18:previous:1.5.17',
        agyVersion: '1.5.18',
      }),
    ]);
    // If the binary disappears while tripped, the failed probe preserves the absent version (not 1.5.17).
    const h2 = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
echo "connection reset" >&2
exit 1
`,
    });
    expect(h2.runUsage(BASE_NOW).status).toBe(1);
    rmSync(h2.fakeAgy);
    expect(h2.runRecover(BASE_NOW + HOUR_MS).status).toBe(0);
    const missingFlag = JSON.parse(readFileSync(h2.stopFlag, 'utf8')) as Record<string, unknown>;
    expect(missingFlag).toMatchObject({
      category: 'hard_stop',
      reason: 'missing-agy-binary',
      attempts: 1,
    });
    expect(missingFlag.agyVersion).toBeUndefined();
    const lastEvt = h2.readEvents().at(-1);
    expect(lastEvt).toMatchObject({
      event: 'recovery_check_failed',
      reason: 'missing-agy-binary',
    });
    expect(lastEvt?.agyVersion).toBeUndefined();
  });

  test('a bucket with no reset_time (agy 1.5.27 unused Claude/GPT group) does not trip the breaker', () => {
    const noReset = structuredClone(IN_USE_FIXTURE) as {
      command: { data: { groups: { buckets: Record<string, unknown>[] }[] } };
    };
    for (const bucket of noReset.command.data.groups[1].buckets) delete bucket.reset_time;
    const fixtureJson = JSON.stringify(noReset);
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.27"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
cat <<'JSON'
${fixtureJson}
JSON
`,
    });

    expect(h.runUsage(BASE_NOW).status).toBe(0);
    expect(existsSync(h.stopFlag)).toBe(false);
    const snapshot = JSON.parse(readFileSync(h.snapshotPath, 'utf8')) as Record<string, unknown>;
    expect(snapshot.agyVersion).toBe('1.5.27');
  });

  test('a failed or garbled --version trips hard_stop without calling /usage or logging the output', () => {
    for (const versionCmd of [
      'echo "contact user@example.com"; exit 2',
      'echo "not a version"; exit 0',
      'echo "1 . 5 . 21"; exit 0',
      "printf '1.5.\\x0021\\n'; exit 0",
    ]) {
      const h = setupHarness({
        agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then ${versionCmd}; fi
echo "usage" >> "__CALL_LOG__"
exit 0
`,
      });
      expect(h.runUsage(BASE_NOW).status).toBe(1);
      expect(existsSync(h.agyCallLog)).toBe(false);
      const flag = readFileSync(h.stopFlag, 'utf8');
      expect(flag).toContain('unreadable-agy-version');
      expect(flag).not.toContain('example.com');
      expect(flag).not.toContain('not a version');
      expect(readFileSync(h.eventsPath, 'utf8')).not.toContain('example.com');
      expect(h.readEvents().map((e) => e.event)).toEqual(['circuit_breaker_tripped']);
    }
  });

  test('recovery_check_passed does not report the stale version from the stop flag', () => {
    const fixtureJson = JSON.stringify(IN_USE_FIXTURE);
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "1.5.17"; exit 0; fi
echo "usage" >> "__CALL_LOG__"
cat <<'JSON'
${fixtureJson}
JSON
`,
    });
    mkdirSync(h.dataDir, { recursive: true });
    writeFileSync(
      h.stopFlag,
      JSON.stringify({
        category: 'transient',
        reason: 'x',
        trippedAtMs: BASE_NOW,
        agyVersion: '1.0.0',
      })
    );
    expect(h.runRecover(BASE_NOW + HOUR_MS).status).toBe(0);
    const passed = h.readEvents().find((e) => e.event === 'recovery_check_passed');
    expect(passed).toBeDefined();
    expect(passed?.agyVersion).toBeUndefined();
  });

  test('a trip keeps the last failed output (emails masked, 0600) and the next trip overwrites it', () => {
    const missing5h = structuredClone(IN_USE_FIXTURE) as {
      command: { data: { groups: { buckets: unknown[] }[] } };
    };
    missing5h.command.data.groups[0].buckets = [missing5h.command.data.groups[0].buckets[0]];
    const modeFile = join(tempDir('prox-agy-lastfail-'), 'mode');
    writeFileSync(modeFile, 'drift');
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
mode="$(cat "${modeFile}")"
if [[ "$1" == "--version" ]]; then
  if [[ "$mode" == "version" ]]; then echo "agy: config unreadable" >&2; exit 2; fi
  echo "1.5.17"; exit 0
fi
echo "usage" >> "__CALL_LOG__"
if [[ "$mode" == "run" ]]; then
  head -c 200000 /dev/zero | tr '\\0' 'a' >&2
  exit 1
fi
if [[ "$mode" == "straddle" ]]; then
  # 2197 x 30-byte lines put this address across byte 65920; masking shrinks the text to fit it.
  for i in $(seq 1 2197); do echo "longlocalpart0001@example.com"; done >&2
  echo "private.person@example.com" >&2
  echo "DIAG-TAIL" >&2
  exit 1
fi
if [[ "$mode" == "flood" ]]; then
  for i in $(seq 1 20000); do printf 'a@b.cc '; done >&2
  exit 1
fi
if [[ "$mode" == "drift" ]]; then
  echo "note: signed in as someone@example.com" >&2
  echo "owner: jane.o'neill+ops@example.com, other: a!b#c/d=e?f^g{h}i|j~k@example.com" >&2
  cat <<'JSON'
${JSON.stringify(missing5h)}
JSON
  exit 0
fi
echo "HTTP 403 TOS_VIOLATION" >&2
exit 1
`,
    });

    expect(h.runUsage(BASE_NOW).status).toBe(1);
    const saved = readFileSync(h.failurePath, 'utf8');
    expect(statSync(h.failurePath).mode & 0o777).toBe(0o600);
    expect(saved).toContain('validation-failed');
    expect(saved).toContain('"gemini-weekly"');
    expect(saved).toContain('signed in as [email]');
    expect(saved).not.toContain('someone@example.com');
    // Every RFC 5322 local-part character is masked, not just the common ones.
    expect(saved).toContain('owner: [email], other: [email]');
    expect(saved).not.toContain('jane');
    // Raw output stays out of the flag and the events the server reads.
    expect(readFileSync(h.stopFlag, 'utf8')).not.toContain('gemini-weekly');
    expect(readFileSync(h.eventsPath, 'utf8')).not.toContain('signed in');

    rmSync(h.stopFlag);
    writeFileSync(modeFile, 'denied');
    expect(h.runUsage(BASE_NOW + 600_000).status).toBe(1);
    const second = readFileSync(h.failurePath, 'utf8');
    expect(second).toContain('auth-or-policy-error');
    expect(second).toContain('TOS_VIOLATION');
    expect(second).not.toContain('validation-failed');

    // A failed --version keeps its stderr for diagnosis.
    rmSync(h.stopFlag);
    writeFileSync(modeFile, 'version');
    expect(h.runUsage(BASE_NOW + 1_200_000).status).toBe(1);
    expect(readFileSync(h.failurePath, 'utf8')).toContain('agy: config unreadable');

    // A long run with no address masks in linear time (no regex backtracking blow-up).
    rmSync(h.stopFlag);
    writeFileSync(modeFile, 'run');
    const started = Date.now();
    expect(h.runUsage(BASE_NOW + 1_500_000).status).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(readFileSync(h.failurePath, 'utf8')).toContain('aaaa');

    // An address that crosses any input cut is still masked whole, and later lines survive.
    rmSync(h.stopFlag);
    writeFileSync(modeFile, 'straddle');
    expect(h.runUsage(BASE_NOW + 1_650_000).status).toBe(1);
    const straddled = readFileSync(h.failurePath, 'utf8');
    expect(straddled).not.toContain('private');
    expect(straddled).not.toContain('@');
    expect(straddled).toContain('DIAG-TAIL');

    // The 64 KiB cap applies after masking, so masking can't grow a part past it.
    rmSync(h.stopFlag);
    writeFileSync(modeFile, 'flood');
    expect(h.runUsage(BASE_NOW + 1_800_000).status).toBe(1);
    const flooded = readFileSync(h.failurePath, 'utf8');
    const stderrPart = flooded.slice(flooded.indexOf('--- stderr ---'));
    expect(stderrPart).toContain('[email]');
    expect(stderrPart).not.toContain('@');
    expect(Buffer.byteLength(stderrPart)).toBeLessThanOrEqual(65_536 + 32);
  });

  test('writes a shell fallback hard-stop flag before calling agy when node is unavailable on PATH', () => {
    const h = setupHarness({
      agyBehavior: `#!/usr/bin/env bash
echo "called" >> "__CALL_LOG__"
exit 0
`,
    });
    // Build a restricted PATH directory containing standard shell utilities but no node binary.
    const binDir = tempDir('prox-agy-nonode-');
    for (const tool of [
      'bash',
      'mkdir',
      'mktemp',
      'rm',
      'chmod',
      'mv',
      'timeout',
      'grep',
      'head',
      'tr',
      'date',
      'dirname',
      'flock',
    ]) {
      const which = spawnSync('which', [tool], { encoding: 'utf8' });
      const target = which.stdout.trim();
      if (target) {
        writeFileSync(join(binDir, tool), `#!/bin/sh\nexec "${target}" "$@"\n`, { mode: 0o755 });
        chmodSync(join(binDir, tool), 0o755);
      }
    }
    const noHome = tempDir('prox-agy-nohome-');
    const first = h.runUsage(BASE_NOW, { PATH: binDir, HOME: noHome });
    expect(first.status).toBe(1);
    expect(existsSync(h.stopFlag)).toBe(true);
    expect(readFileSync(h.stopFlag, 'utf8')).toContain('hard_stop missing-node-runtime');
    // Must trip before invoking agy at all.
    expect(existsSync(h.agyCallLog)).toBe(false);

    // Next tick sees the shell-written stop flag and pauses without calling agy.
    const second = h.runUsage(BASE_NOW + 60_000, { PATH: binDir, HOME: noHome });
    expect(second.status).toBe(0);
    expect(existsSync(h.agyCallLog)).toBe(false);
  });

  test('timer watchdog restarts an enabled-but-inactive timer when no stop flag is set', () => {
    const h = setupHarness({
      agyBehavior: '#!/usr/bin/env bash\nexit 0\n',
      timerEnabled: true,
      timerActive: false,
    });

    expect(h.runRecover(BASE_NOW).status).toBe(0);
    expect(readFileSync(h.systemctlLog, 'utf8')).toContain('--user restart prox-agy-usage.timer');
    expect(h.readEvents().map((e) => [e.event, e.reason])).toEqual([
      ['timer_restarted', 'timer-inactive-watchdog'],
    ]);
  });
});

describe('GET /v1/agy-status endpoint', () => {
  test('requires management auth and returns snapshot, circuitBreaker, and recentEvents', async () => {
    const dir = tempDir('prox-agy-api-');
    const keyFile = join(dir, 'management-key');
    const snapshotPath = join(dir, 'agy-usage.json');
    const stopFlagPath = join(dir, 'agy-usage.stopped');
    const eventsPath = join(dir, 'agy-events.jsonl');
    writeFileSync(keyFile, 'test-management-key');

    writeFileSync(
      snapshotPath,
      JSON.stringify({
        schemaVersion: 1,
        instanceId: 'gemini-primary',
        sourceLabel: 'Gemini',
        observedAtMs: BASE_NOW - 60_000,
        agyVersion: '1.5.17',
        plan: 'g1-ultra-tier',
        usage: IN_USE_FIXTURE,
      })
    );
    writeFileSync(
      stopFlagPath,
      JSON.stringify({
        schemaVersion: 1,
        trippedAt: new Date(BASE_NOW).toISOString(),
        trippedAtMs: BASE_NOW,
        category: 'version_changed',
        reason: 'unexpected-agy-version:1.5.18:expected:1.5.17',
        attempts: 0,
        agyVersion: '1.5.18',
      })
    );
    writeFileSync(
      eventsPath,
      `${JSON.stringify({
        at: new Date(BASE_NOW).toISOString(),
        atMs: BASE_NOW,
        event: 'circuit_breaker_tripped',
        category: 'version_changed',
        reason: 'unexpected-agy-version:1.5.18:expected:1.5.17',
        agyVersion: '1.5.18',
      })}\n`
    );

    const manifest = validateSourceManifest({
      schemaVersion: 1,
      defaultInstanceId: 'claude-primary',
      history: { upstreamOrigin: 'http://127.0.0.1:18319', managementKeyFile: keyFile },
      sources: [
        {
          instanceId: 'claude-primary',
          label: 'Claude',
          publicBasePath: '/claude',
          aliases: [],
          authScope: 'test',
          providers: ['claude'],
          upstreamOrigin: 'http://claude-primary.invalid',
          managementKeyFile: keyFile,
        },
      ],
    });
    const store = new QuotaStore(':memory:');
    cleanups.push(() => store.close());
    const collector = new QuotaCollector(store, {
      sources: manifest.sources,
      revision: 'rev-1',
      fetcher: Object.assign(async () => Response.json({ files: [] }), {
        preconnect: () => {},
      }) as typeof fetch,
      now: () => BASE_NOW,
      agySnapshotPath: snapshotPath,
    });
    cleanups.push(() => collector.stop());
    await collector.ingestAgySnapshot();

    const handler = createHandler({ store, collector, keyFile, now: () => BASE_NOW });
    const unauth = await handler(new Request('http://127.0.0.1:18319/v1/agy-status'));
    expect(unauth.status).toBe(401);

    const authed = await handler(
      new Request('http://127.0.0.1:18319/v1/agy-status', {
        headers: { Authorization: 'Bearer test-management-key' },
      })
    );
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as {
      snapshot: { instanceId: string; active: boolean; ageMs: number } | null;
      circuitBreaker: { open: boolean; category?: string; reason?: string };
      recentEvents: { event: string }[];
    };
    expect(body.snapshot).toMatchObject({
      instanceId: 'gemini-primary',
      active: true,
      ageMs: 60_000,
    });
    expect(body.circuitBreaker).toMatchObject({
      open: true,
      category: 'version_changed',
      reason: 'unexpected-agy-version:1.5.18:expected:1.5.17',
    });
    expect(body.recentEvents.map((e) => e.event)).toEqual(['circuit_breaker_tripped']);
  });
});
