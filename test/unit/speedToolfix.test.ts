// The measuring-tool fixes 1a to 1m (test/speed/README.md), as far as they are pure functions of the
// speed tools: one describe per fix. The fixes that need an engine are checked in the dry run (test/speed/queue.mjs).

import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { engineAssets, epochDay, epochDayProblem, epochForRun, FIXED_DATES, localDay } from '../speed/assets';
import { parseReplayArgs } from '../speed/replay';
import { flagRowLines, flagRowVerdict, measureRun, measuresReading, readVariant, texMs } from '../speed/readings';
import { parseBenchArgs } from '../speed/benchArgs';
import { buildProblems, calibration, D_FLOOR_PCT, epochProblems, OUTLIER_MULTIPLE, outlierPairs, type CalibrationRow } from '../speed/compare';
import { buildRecord, cpuTimerStepMs, sleep, timedCancelAfter, type Clocks } from '../speed/common';
import { afterTexOf, checkEndOf, startParts } from '../speed/sampleFields';
import { waitForStandby, witnessOf, witnessProblems, type WaitHost } from '../speed/standby';
import { countsOf, measuredStart, replay, replayAll, sequenceOf, type SessionCompile } from '../speed/sequence';
import { mergeCompiles } from '../speed/session';
import { isMains, parsePowerReading, startPowerWatcher, startProblem, stopProblem, watcherScript } from '../speed/power';
import { root } from '../support/helpers';
import type { BuildRecord, Pair, Run, RunMachine, Sample } from '../speed/samples';

describe('fix 1a: per-sample clock times', () => {
  const fake = (): Clocks & { advance(ms: number): void } => {
    let t = 1_700_000_000_000;
    return { wall: () => t, mono: () => t - 1_700_000_000_000, advance: (ms) => void (t += ms) };
  };

  it('an untimed pass that runs past the limit is cancelled, and its times are recorded', async () => {
    const clocks = fake();
    let cancelled = 0;
    const r = await timedCancelAfter(
      () => {
        clocks.advance(400);
        return sleep(200);
      },
      20,
      () => void cancelled++,
      clocks,
    );
    assert.equal(cancelled, 1);
    assert.equal(r.cancelled, true);
    assert.equal(r.startedAt, 1_700_000_000_000);
    assert.equal(r.endedAt, 1_700_000_000_400);
    assert.equal(r.ms, 400);
  });

  it('an untimed pass that ends on its own is not cancelled, and is not waited out', async () => {
    const clocks = fake();
    const t0 = Date.now();
    const r = await timedCancelAfter(() => sleep(10), 2000, () => assert.fail('cancelled a pass that had ended'), clocks);
    assert.equal(r.cancelled, false);
    assert.ok(Date.now() - t0 < 1500);
    assert.ok(r.endedAt >= r.startedAt);
  });
});

describe('fix 1b: the build of a run', () => {
  const machine = (build?: BuildRecord): RunMachine => ({ build }) as unknown as RunMachine;
  const build = (over: Partial<BuildRecord> = {}): BuildRecord => ({ commit: 'a'.repeat(40), dirty: false, engineHostSha: 'h1', engineWorkerSha: 'w1', ...over });

  it('records the commit, the tree state and the hashes of the two bundles', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'build-record-'));
    try {
      mkdirSync(path.join(dir, 'dist'));
      writeFileSync(path.join(dir, 'dist', 'engine-host.js'), 'host');
      const seen: string[][] = [];
      const git = (args: string[]) => {
        seen.push(args);
        return args[0] === 'rev-parse' ? 'abc123' : ' M src/x.ts';
      };
      const r = buildRecord(dir, git);
      assert.equal(r.commit, 'abc123');
      assert.equal(r.dirty, true);
      assert.match(r.engineHostSha ?? '', /^[0-9a-f]{16}$/);
      assert.equal(r.engineWorkerSha, null, 'a missing bundle is null, not a hash');
      assert.deepEqual(seen, [['rev-parse', 'HEAD'], ['status', '--porcelain']]);
      assert.equal(buildRecord(dir, () => '').dirty, false, 'empty status: a clean tree');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never claims a clean commit it could not see', () => {
    const r = buildRecord(os.tmpdir(), () => {
      throw new Error('no git');
    });
    assert.equal(r.commit, null);
    assert.equal(r.dirty, true);
  });

  it('refuses a calibration whose commit, tree or bundle differs from that of the run', () => {
    assert.deepEqual(buildProblems(machine(build()), machine(build()), 'the calibration c'), []);
    assert.match(buildProblems(machine(build()), machine(build({ commit: 'b'.repeat(40) })), 'the calibration c')[0], /measured build aaaaaaa, the run bbbbbbb/);
    assert.match(buildProblems(machine(build()), machine(build({ dirty: true })), 'the calibration c')[0], /\(changes\)/);
    assert.match(buildProblems(machine(build()), machine(build({ engineHostSha: 'h2' })), 'the calibration c').join(), /engine-host bundle/);
    assert.match(buildProblems(machine(build()), machine(build({ engineWorkerSha: 'w2' })), 'the calibration c').join(), /worker bundle/);
  });

  it('accepts two older files that record no build, and refuses one that does and one that does not', () => {
    assert.deepEqual(buildProblems(machine(), machine(), 'the calibration c'), []);
    assert.match(buildProblems(machine(), machine(build()), 'the calibration c')[0], /the calibration c does not record its build/);
    assert.match(buildProblems(machine(build()), machine(), 'the calibration c')[0], /the run does not record its build/);
  });

  it('reads the step of the CPU timer as the median jump of a clock that moves in ticks', () => {
    let t = 0;
    let reads = 0;
    const read = () => {
      reads++;
      return Math.floor(reads / 5) * 15600;
    };
    const step = cpuTimerStepMs(read, 1000, () => (t += 0.01));
    assert.equal(step, 15.6);
    assert.ok(Number.isNaN(cpuTimerStepMs(() => 0, 5, () => (t += 1))), 'a clock that never moves has no step');
  });
});

describe('fix 1c: the frozen clock of a run', () => {
  /** epochDay(epochForRun(d)) and localDay(d) for a local time `parts` in the time zone `tz` (set for the call, then restored). */
  const inZone = (tz: string, parts: [number, number, number, number, number]): { epoch: string; epochDay: string; localDay: string; naiveDay: string } => {
    const original = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const savedTz = process.env.TZ;
    process.env.TZ = tz;
    try {
      const d = new Date(...parts);
      const epoch = epochForRun(d);
      return { epoch, epochDay: epochDay(epoch), localDay: localDay(d), naiveDay: d.toISOString().slice(0, 10) };
    } finally {
      process.env.TZ = savedTz ?? original;
    }
  };

  it('names the run\'s local date at 12:00 UTC, also for an evening start west of UTC', () => {
    const evening = inZone('Etc/GMT+6', [2026, 10, 4, 20, 30]);
    assert.equal(evening.localDay, '2026-11-04');
    assert.equal(evening.epochDay, '2026-11-04');
    assert.equal(evening.naiveDay, '2026-11-05', 'a clock set to the start time itself would name tomorrow, and every format check would be refused');
    assert.equal(evening.epoch, String(Date.UTC(2026, 10, 4, 12) / 1000));
  });

  it('names the local date in the zones east of Greenwich as well, early in the morning', () => {
    const morning = inZone('Etc/GMT-10', [2026, 10, 4, 1, 15]);
    assert.equal(morning.localDay, '2026-11-04');
    assert.equal(morning.epochDay, '2026-11-04');
    assert.equal(morning.naiveDay, '2026-11-03');
  });

  it('is the same for any time of one day, so a run and a calibration of one day agree', () => {
    assert.equal(epochForRun(new Date(2026, 10, 4, 0, 0, 1)), epochForRun(new Date(2026, 10, 4, 23, 59, 59)));
    assert.notEqual(epochForRun(new Date(2026, 10, 4, 12)), epochForRun(new Date(2026, 10, 5, 12)));
  });

  it('is passed to the engine host\'s environment, with the clock forced, and not shared between calls', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'epoch-assets-'));
    try {
      mkdirSync(path.join(dir, 'dist', 'engine'), { recursive: true });
      mkdirSync(path.join(dir, 'dist', 'data'), { recursive: true });
      for (const f of ['engine.js', 'engine.wasm', 'texmf-override.cnf']) {
        writeFileSync(path.join(dir, 'dist', 'engine', f), 'x');
      }
      writeFileSync(path.join(dir, 'dist', 'data', 'core.data'), 'x');
      writeFileSync(path.join(dir, 'dist', 'data', 'core.index.json'), '{}');
      writeFileSync(path.join(dir, 'dist', 'data', 'manifest.json'), JSON.stringify({ image: { file: 'core.data', index: 'core.index.json' } }));
      const a = engineAssets(null, null, dir, '1793793600');
      assert.deepEqual(a.env, { SOURCE_DATE_EPOCH: '1793793600', FORCE_SOURCE_DATE: '1' });
      assert.deepEqual(engineAssets(null, null, dir).env, { ...FIXED_DATES }, 'without an epoch the fixed dates stay');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is read from --epoch: fixed, auto or ten digits; anything else stops the tool', () => {
    assert.equal(parseBenchArgs([]).epoch, 'fixed');
    assert.equal(parseBenchArgs(['--epoch', 'auto']).epoch, 'auto');
    assert.equal(parseBenchArgs(['--epoch', '1793793600']).epoch, '1793793600');
    assert.throws(() => parseBenchArgs(['--epoch', 'now']), /--epoch takes fixed, auto or an epoch/);
    assert.throws(() => parseBenchArgs(['--epoch', '12']), /--epoch takes/);
    assert.throws(() => parseBenchArgs(['--epoch']), /--epoch needs a value/);
  });

  it('is checked between a calibration and its run: one epoch, even on two dates', () => {
    const m = (epoch?: string): RunMachine => ({ engineEnv: epoch ? { SOURCE_DATE_EPOCH: epoch, FORCE_SOURCE_DATE: '1' } : undefined }) as unknown as RunMachine;
    assert.deepEqual(epochProblems(m('1793793600'), m('1793793600'), 'the calibration c'), []);
    assert.deepEqual(epochProblems(m(), m(), 'the calibration c'), []);
    assert.match(epochProblems(m('1793793600'), m('1793880000'), 'the calibration c')[0], /froze TeX's clock at 1793793600, the run at 1793880000/);
    assert.match(epochProblems(m(), m('1793793600'), 'the calibration c')[0], /no epoch/);
  });
});

describe('fix 1d: a floor on d', () => {
  /** A one-host A/A run of one row with `n` pairs; `bOf(i)` is B's time in pair i (A takes 100 ms and 90 ms of CPU). */
  const tiedRun = (n: number, bOf: (i: number) => number): Run => {
    const samples: Sample[] = [];
    for (let i = 0; i < n; i++) {
      for (const variant of ['A', 'B'] as const) {
        const ms = variant === 'A' ? 100 : bOf(i);
        samples.push({ doc: 'article', mode: 'quick', rep: i, variant, attempt: 0, serviceMs: ms, jobCpuMs: ms * 0.9, cpuBusyPct: 5, freeMemMB: 8000 } as Sample);
      }
    }
    return { label: 'cal', machine: { ab: '{}', abHost: null } as unknown as RunMachine, samples, hostStarts: [] };
  };

  it('a row whose pairs are all exactly tied has a wall d of 0.5 %, and so a band above 0', () => {
    const row = calibration(tiedRun(16, () => 100)).get('article:quick');
    assert.ok(row);
    assert.equal(D_FLOOR_PCT, 0.5);
    assert.equal(row.wall, 0.5);
    // The floor is on the wall d only (the plan's 1d): the CPU d and the block spreads are as measured.
    assert.equal(row.cpu, 0);
    assert.equal(row.blockWall, 0);
    assert.equal(row.blockCpu, 0);
    assert.ok((3 * row.wall) / Math.sqrt(16) > 0, 'the band is not 0');
  });

  it('leaves a d above the floor as measured', () => {
    // B differs from A by 2 % in every pair: d is 2.0.
    const row = calibration(tiedRun(16, (i) => (i % 2 ? 102 : 98))).get('article:quick');
    assert.ok(row);
    assert.equal(row.wall, 2);
    assert.equal(row.cpu, 2);
  });

  it('keeps a missing CPU time missing, not floored into a number', () => {
    const run = tiedRun(16, () => 100);
    for (const s of run.samples) {
      s.jobCpuMs = null;
    }
    const row = calibration(run).get('article:quick');
    assert.ok(row);
    assert.ok(Number.isNaN(row.cpu));
    assert.ok(Number.isNaN(row.blockCpu));
  });
});

describe('fix 1g: no measuring on battery', () => {
  it('reads a battery status: a number, none, or a failed read that counts as not mains', () => {
    assert.equal(parsePowerReading('2\r\n'), 2);
    assert.equal(parsePowerReading('1'), 1);
    assert.equal(parsePowerReading('none\n'), null);
    assert.equal(parsePowerReading(''), -1);
    assert.equal(parsePowerReading('Get-CimInstance : error'), -1);
  });

  it('counts status 2 and a machine without a battery as mains, and nothing else', () => {
    assert.equal(isMains(2), true);
    assert.equal(isMains(null), true);
    assert.equal(isMains(1), false);
    assert.equal(isMains(-1), false);
  });

  it('refuses a start on battery and stops at the first reading that is not mains', () => {
    assert.equal(startProblem(2), null);
    assert.match(startProblem(1) ?? '', /on battery/);
    assert.match(startProblem(-1) ?? '', /on battery/);
    assert.equal(stopProblem(2), null);
    assert.equal(stopProblem(null), null);
    assert.match(stopProblem(1) ?? '', /went off mains power/);
  });

  it('has no watcher off Windows', () => {
    assert.equal(startPowerWatcher(() => assert.fail('called'), 'linux'), null);
  });

  it('gives the watcher a loop that ends with its parent', () => {
    const script = watcherScript(4242);
    assert.match(script, /while \(Get-Process -Id 4242 -ErrorAction SilentlyContinue\)/);
    assert.match(script, /Start-Sleep -Seconds 30/);
    assert.match(script, /Get-CimInstance Win32_Battery/);
    assert.doesNotMatch(watcherScript(4242.9), /4242\.9/, 'the process id is a whole number');
  });

  it('measure.sh refuses to start on battery before it waits for a quiet machine', () => {
    const script = readFileSync(path.join(root, 'test', 'speed', 'measure.sh'), 'utf8');
    assert.match(script, /refuse_battery\(\) \{[^}]*"battery"[^}]*exit 3/s);
    assert.ok(script.indexOf('\nrefuse_battery\n') < script.indexOf('while [ "$waited"'), 'the first check comes before the wait');
  });
});

describe('fixes 1i and 1l: the sample fields from the probe record', () => {
  it('keeps the start\'s parts that were reported, and leaves out the rest', () => {
    assert.deepEqual(startParts(52, { mountFilesMs: 41.2, headerCopyMs: 14.6 }), { workerBootMs: 52, prepMountFilesMs: 41.2, prepHeaderCopyMs: 14.6 });
    assert.deepEqual(startParts(0, undefined), { workerBootMs: 0 });
    assert.deepEqual(startParts(undefined, {}), {});
    assert.deepEqual(startParts(NaN, { mountFilesMs: NaN }), {}, 'a NaN is not a measurement');
  });

  it('reads the cancelled check worker fields, and leaves out what the host did not report', () => {
    assert.deepEqual(checkEndOf({ checkCancelled: 1, checkCancelledMs: 412, checkStoppedAtResult: 1, checkStopAckMs: 3.4, checkStepEnded: 0, prevCheckExitMs: 9.5 }), {
      checkCancelled: true,
      checkCancelledMs: 412,
      checkStoppedAtResult: true,
      checkStopAckMs: 3.4,
      checkStepEnded: false,
      prevCheckExitMs: 9.5,
    });
    assert.deepEqual(checkEndOf({ checkCancelled: 1, checkStoppedAtResult: 1, checkStopFellBack: 1 }), { checkCancelled: true, checkStoppedAtResult: true, checkStopFellBack: true });
    assert.deepEqual(checkEndOf({ checkCancelled: 1, checkStoppedAtResult: 0, checkStepEnded: 1 }), { checkCancelled: true, checkStoppedAtResult: false, checkStepEnded: true });
    assert.deepEqual(checkEndOf({ standbyEarly: 0 }), {});
    assert.deepEqual(checkEndOf(undefined), {});
  });

  it('reads the parts after the last TeX pass only when all five and the CPU are there', () => {
    const probe = { xdvRestoreBeforeMs: 18.4, xdvStartupMs: 12.5, xdvRunMs: 47.5, xdvRunCpuMs: 31.3, xdvRestoreAfterMs: 0, xdvReadPdfMs: 2 };
    assert.deepEqual(afterTexOf(probe), { afterTex: { restoreBeforeMs: 18.4, startupMs: 12.5, runMs: 47.5, runCpuMs: 31.3, restoreAfterMs: 0, readPdfMs: 2 } });
    assert.deepEqual(afterTexOf({ ...probe, xdvRunCpuMs: undefined as unknown as number }), {});
    assert.deepEqual(afterTexOf(undefined), {});
    assert.deepEqual(afterTexOf({}), {}, 'a pdfLaTeX job reports none');
  });
});

describe('fix 1h: a ready standby before each timed compile', () => {
  /** A host whose standby is preparing for `readyAfter` ms of the fake clock. */
  const host = (name: string, clock: { t: number }, readyAfter: number): WaitHost => ({
    name,
    memory: async () => ({ standby: clock.t >= readyAfter ? 'ready' : 'preparing' }),
  });
  const run = async (hosts: (clock: { t: number }) => WaitHost[], limit = 5000) => {
    const clock = { t: 0 };
    const sleeps: number[] = [];
    const waited = waitForStandby(hosts(clock), limit, 10, async (ms) => void (clock.t += ms, sleeps.push(ms)), () => clock.t);
    return { waited, clock, sleeps };
  };

  it('returns at once when every standby is ready, and waits for the slower of two hosts', async () => {
    assert.equal(await (await run((c) => [host('A', c, 0), host('B', c, 0)])).waited, 0);
    const slow = await run((c) => [host('A', c, 40), host('B', c, 130)]);
    assert.equal(await slow.waited, 130);
    assert.ok(slow.sleeps.every((ms) => ms === 10));
  });

  it('fails loudly after the limit, naming the host and its state', async () => {
    const r = await run((c) => [host('A', c, 0), host('B', c, 1e9)], 300);
    await assert.rejects(r.waited, /no ready standby after 300 ms \(B preparing\): the pair is not timed/);
  });

  it('does not wait for a host that is not running, and refuses a host that cannot say', async () => {
    const stopped: WaitHost = { name: 'B', memory: async () => null };
    assert.equal(await waitForStandby([stopped], 100, 10, async () => undefined), 0);
    const blind: WaitHost = { name: 'A', memory: async () => ({}) };
    await assert.rejects(waitForStandby([blind], 100, 10, async () => undefined), /host A reports no standby state/);
  });

  it('is on by default for 5 s, and --no-standby-wait or --standby-wait changes it', () => {
    assert.equal(parseBenchArgs([]).standbyWaitMs, 5000);
    assert.equal(parseBenchArgs(['--no-standby-wait']).standbyWaitMs, 0);
    assert.equal(parseBenchArgs(['--standby-wait', '2000']).standbyWaitMs, 2000);
  });
});

describe('fix 1m: the witness of the order each compile used', () => {
  const sample = (over: Partial<Sample>): Sample => ({ doc: 'article', mode: 'quick', rep: 0, variant: 'A', ...over }) as Sample;
  const runOf = (samples: Sample[]): Run => ({ label: 'x', machine: {} as RunMachine, samples, hostStarts: [] });

  it('reads the probe\'s numbers into the sample\'s fields', () => {
    assert.deepEqual(witnessOf({ standbyEarly: 1, standbyOrder: 1, standbyAtArrival: 2 }), { standbyEarly: true, standbyOrder: 'start', standbyAtArrival: 'ready' });
    assert.deepEqual(witnessOf({ standbyEarly: 0, standbyOrder: 0, standbyAtArrival: 0 }), { standbyEarly: false, standbyOrder: 'settle', standbyAtArrival: 'none' });
    assert.deepEqual(witnessOf(undefined), {});
    assert.deepEqual(witnessOf({ standbyEarly: 7 }), {}, 'a value off the list is no witness');
  });

  it('a missing field is a tool fault', () => {
    const r = witnessProblems(runOf([sample({ standbyEarly: false }), sample({ rep: 1 })]));
    assert.equal(r.faults.length, 1);
    assert.deepEqual(r.failures, []);
    assert.match(r.faults[0], /1 of 2 samples carry no standbyEarly field \(first: article:quick 1A\)/);
  });

  it('an early start on side A is a bench fault and the half is void, whatever the row allows', () => {
    const a = sample({ standbyEarly: true });
    const r = witnessProblems(runOf([a]), { earlyOnB: ['article:quick'] });
    assert.match(r.faults[0], /1 compiles on side A started the next standby early where none may \(article:quick 1\)/);
    assert.deepEqual(r.failures, []);
    assert.deepEqual(witnessProblems(runOf([a]), { exempt: ['article:quick'] }), { faults: [], failures: [] });
  });

  it('an early start on side B in a row that does not allow it fails that half, counted per row; it does not void the run', () => {
    const b = (rep: number, doc = 'article') => sample({ standbyEarly: true, variant: 'B', rep, doc });
    const ok = (rep: number, doc: string) => sample({ standbyEarly: false, variant: 'B', rep, doc });
    const r = witnessProblems(runOf([b(0), b(1), b(0, 'bib'), ok(0, 'long')]), { earlyOnB: ['bib:quick'] });
    assert.deepEqual(r.faults, []);
    assert.equal(r.failures.length, 1);
    assert.match(r.failures[0], /^article:quick: 2 compiles on side B started the next standby early where none may \(this half fails\)$/);
  });

  it('an early start on side B is allowed in the flag rows the run names, and only there', () => {
    const r = witnessProblems(runOf([sample({ standbyEarly: true, variant: 'B', doc: 'flag' }), sample({ standbyEarly: true, variant: 'B', doc: 'guard' })]), { earlyOnB: ['flag:quick'] });
    assert.deepEqual(r.faults, []);
    assert.equal(r.failures.length, 1);
    assert.match(r.failures[0], /^guard:quick: 1 compile on side B/);
  });

  it('a clean run of the old order has no fault and no failure', () => {
    assert.deepEqual(witnessProblems(runOf([sample({ standbyEarly: false }), sample({ standbyEarly: false, variant: 'B' })])), { faults: [], failures: [] });
  });
});

describe('fix 1j: the sequence of a live session and the replay of the rule', () => {
  let id = 0;
  /** A compile that arrives at `at`, runs `ran` ms and ends; the worker start reported is 130 ms. */
  const c = (at: number, ran: number, over: Partial<SessionCompile> = {}): SessionCompile => ({
    jobId: ++id,
    main: 'main.tex',
    project: 'P1',
    arrivedAt: at,
    endedAt: at + ran,
    cancelled: false,
    warm: true,
    waitForPrepareMs: 0,
    standbyAtArrival: 'ready',
    standbyEarly: false,
    order: 'settle',
    doc: 'P1',
    kind: 'quick',
    trigger: 'edit',
    startMs: 130,
    ...over,
  });

  it('derives the gap, the wait, the follow and the predecessor\'s follow for each compile', () => {
    // 0-300 ends; 1000 arrives (after a pause: 700 later), ends 1300; 1350 arrives (50 later: right after), ends 1600;
    // 1600 arrives (0 later: right after), ends 1900; then nothing for 5 s; 7000 arrives (after a pause).
    const r = sequenceOf([c(0, 300), c(1000, 300), c(1350, 250), c(1600, 300), c(7000, 300)]);
    assert.deepEqual(r.map((x) => x.sinceEndMs), [null, 700, 50, 0, 5100]);
    assert.deepEqual(r.map((x) => x.arrivalKind), ['afterPause', 'afterPause', 'rightAfter', 'rightAfter', 'afterPause']);
    assert.deepEqual(r.map((x) => x.wouldWait), [false, false, true, true, false]);
    assert.deepEqual(r.map((x) => x.followed), [false, true, true, false, false]);
    // The last earlier compile of the same arrival kind: none, the first (not followed), none, the third (followed), the second (followed).
    assert.deepEqual(r.map((x) => x.predecessorOfKindFollowed), [null, false, null, true, true]);
  });

  it('counts a compile that arrives while the previous runs as a follow with a negative gap', () => {
    const r = sequenceOf([c(0, 400, { cancelled: true }), c(100, 300)]);
    // The first ended when the second arrived (the cancel), and the host's end is not before the arrival.
    const first = { ...r[0] };
    assert.equal(first.followed, true);
    assert.equal(r[1].sinceEndMs, 100 - 400);
    assert.equal(r[1].wouldWait, true);
  });

  it('measures the start from the last few reported starts, and falls back to 130 ms', () => {
    assert.equal(measuredStart([], 0), 130);
    assert.equal(measuredStart([{ startMs: null }, { startMs: 100 }, { startMs: 200 }], 3), 150);
    assert.equal(measuredStart([{ startMs: 90 }, { startMs: 9 }, { startMs: 9 }, { startMs: 9 }, { startMs: 9 }, { startMs: 9 }], 6), 9, 'only the last five');
  });

  it('counts the follows of a session and the ones that come in a row', () => {
    const r = sequenceOf([c(0, 300), c(350, 300), c(700, 300), c(8000, 300), c(8100, 300, { warm: false, waitForPrepareMs: 90 })]);
    const k = countsOf(r);
    assert.equal(k.compiles, 5);
    assert.equal(k.within150ms, 3, 'gaps of 50, 50, 7000 and -200 ms');
    assert.equal(k.withinStart, 3);
    assert.equal(k.waitedForWorker, 1);
    assert.deepEqual(k.waitsMs, [90]);
    assert.equal(k.cancelled, 0);
    assert.equal(k.followed, 3);
    assert.equal(k.followedAfterFollowed, 1, 'the fourth was followed, and the last compile after a pause (the first) was followed too');
  });

  /** n pairs of a quick pass and the full pass it asks for at once, ten seconds apart. */
  const pairs = (n: number): SessionCompile[] => Array.from({ length: n }, (_, i) => [c(i * 10000, 200), c(i * 10000 + 200, 400, { kind: 'full' })]).flat();

  it('replays the rule on a pattern that repeats: the quick pass is flagged after the first pair, and hits', () => {
    const r = replay(pairs(12), 'built', 86.5, 10);
    assert.equal(r.compiles, 24);
    assert.equal(r.flags, 11);
    assert.equal(r.hits, 11);
    assert.equal(r.wasted, 0);
    assert.equal(r.misses, 1, 'the first quick pass was followed and nothing had learned it');
    assert.equal(r.netPer100Ms, Math.round(((11 * 76.5) / 24) * 100 * 10) / 10);
  });

  it('wastes one flag when the pattern stops, and then stops flagging', () => {
    const r = replay([...pairs(3), c(40000, 200), c(50000, 200)], 'built', 86.5, 10);
    assert.equal(r.flags, 3);
    assert.equal(r.hits, 2);
    assert.equal(r.wasted, 1);
  });

  it('flags nothing on compiles that never follow each other', () => {
    const r = replay(Array.from({ length: 20 }, (_, i) => c(i * 5000, 300)), 'built', 86.5, 10);
    assert.deepEqual([r.flags, r.hits, r.wasted, r.misses, r.netPer100Ms], [0, 0, 0, 0, 0]);
  });

  it('keys the answer by document and pass kind in one version, and widens the threshold by half a start in another', () => {
    // Quick passes of document A are followed by a full pass; quick passes of document B are not, and they alternate.
    const mixed: SessionCompile[] = [];
    for (let i = 0; i < 8; i++) {
      mixed.push(c(i * 20000, 200, { doc: 'A' }), c(i * 20000 + 200, 400, { doc: 'A', kind: 'full' }), c(i * 20000 + 10000, 200, { doc: 'B' }));
    }
    const built = replay(mixed, 'built', 86.5, 10);
    const keyed = replay(mixed, 'keyed', 86.5, 10);
    assert.ok(keyed.wasted < built.wasted, `keyed ${keyed.wasted} wasted flags, built ${built.wasted}`);
    // An arrival 160 ms after an end is after a pause for a start of 130 ms, and right after it with the margin (195 ms).
    const near = [c(0, 200), c(360, 200), c(10000, 200), c(10360, 200), c(20000, 200), c(20360, 200)];
    assert.equal(replay(near, 'built', 86.5, 10).flags, 0);
    assert.ok(replay(near, 'margin', 86.5, 10).flags > 0);
  });

  it('decides on the rule as built: go above zero, stop below, and not on fewer than ten flags', () => {
    assert.equal(replayAll([pairs(12)], 86.5, 10).decision, 'go');
    assert.equal(replayAll([pairs(4)], 86.5, 10).decision, 'cannot decide');
    assert.equal(replayAll([pairs(12)], 86.5, 10).totalFlags, 11);
    // Flags that nothing follows: a pair, then pairs whose full pass comes late.
    const late = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? [c(i * 10000, 200), c(i * 10000 + 200, 400, { kind: 'full' })] : [c(i * 10000, 200), c(i * 10000 + 5000, 400, { kind: 'full' })])).flat();
    assert.equal(replayAll([late], 86.5, 80).decision, 'stop');
  });

  it('merges the list of the host with that of the session by job id', () => {
    const host = [c(0, 100, { jobId: 7 }), c(500, 100, { jobId: 8 })].map(({ doc, kind, trigger, startMs, ...h }) => (void [doc, kind, trigger, startMs], h));
    const merged = mergeCompiles('P1', host, [{ jobId: 8, kind: 'full', trigger: 'save', startMs: 120 }]);
    assert.deepEqual(merged.map((m) => [m.jobId, m.doc, m.kind, m.trigger, m.startMs]), [[7, 'P1', 'unknown', 'unknown', null], [8, 'P1', 'full', 'save', 120]]);
  });
});

describe('fix 1k: pairs far outside the calibration', () => {
  const pair = (rep: number, a: number, b: number): Pair => ({ doc: 'article', mode: 'quick', rep, a: { serviceMs: a } as Sample, b: { serviceMs: b } as Sample }) as Pair;
  const cal = new Map([['article:quick', { wall: 2 } as CalibrationRow]]);

  it('lists a pair past five times d, with its size, and leaves the others', () => {
    const far = outlierPairs([pair(0, 100, 101), pair(1, 100, 111), pair(2, 100, 89), pair(3, 100, 110)], cal, OUTLIER_MULTIPLE);
    assert.deepEqual(far, [
      { row: 'article:quick', rep: 1, pct: 11, multiple: 5.5 },
      { row: 'article:quick', rep: 2, pct: 11, multiple: 5.5 },
    ]);
  });

  it('lists nothing for a row without a calibration entry, or with d of 0', () => {
    assert.deepEqual(outlierPairs([pair(0, 100, 500)], new Map(), 5), []);
    assert.deepEqual(outlierPairs([pair(0, 100, 500)], new Map([['article:quick', { wall: 0 } as CalibrationRow]]), 5), []);
  });
});

describe('the fixes after review: the epoch day, the replay\'s cost and the readers', () => {
  it('refuses an epoch whose UTC day is not the run\'s local date, and accepts the run\'s own', () => {
    const now = new Date(2026, 10, 4, 21, 0, 0);
    assert.equal(epochDayProblem(epochForRun(now), now), null, 'an evening start still names today');
    assert.match(epochDayProblem(epochForRun(new Date(2026, 10, 3, 9, 0, 0)), now) ?? '', /for 2026-11-03 and the run's local date is 2026-11-04/);
    assert.match(epochDayProblem(String(Date.UTC(2026, 10, 5, 12) / 1000), now) ?? '', /for 2026-11-05/);
  });

  it('requires the replay\'s --c and --c-from, and says where c came from', () => {
    assert.match((parseReplayArgs(['s.json']) as { error: string }).error, /--c is required/);
    assert.match((parseReplayArgs(['--c', '15', 's.json']) as { error: string }).error, /--c-from is required/);
    assert.match((parseReplayArgs(['--c', 'x', '--c-from', 'm1b', 's.json']) as { error: string }).error, /--c is required/);
    assert.match((parseReplayArgs(['--c', '15', '--c-from', 'm1b R']) as { error: string }).error, /give the session result files/);
    assert.deepEqual(parseReplayArgs(['--c', '15', '--c-from', 'm1b R', 's1.json', 's2.json']), { w: 86.5, c: 15, cFrom: 'm1b R', files: ['s1.json', 's2.json'] });
    assert.equal((parseReplayArgs(['--w', '90', '--c', '2', '--c-from', 'm1 shows no cost', 's.json']) as { w: number }).w, 90);
  });

  const tex = (ms: number) => ({ pdflatex: { ms, runs: 1 }, bibtex: { ms: 99, runs: 1 } });
  const pairRun = (rows: { a: number; b: number }[], over: Partial<Sample> = {}): Run => {
    const samples: Sample[] = [];
    rows.forEach((r, rep) => {
      samples.push({ doc: 'article', mode: 'quick', rep, variant: 'A', attempt: 0, serviceMs: 180, tools: tex(r.a), jobCpuMs: 100, cpuBusyPct: 5, freeMemMB: 8000, hiddenWaitMs: 0, ...over } as Sample);
      samples.push({ doc: 'article', mode: 'quick', rep, variant: 'B', attempt: 0, serviceMs: 180, tools: tex(r.b), jobCpuMs: 100, cpuBusyPct: 5, freeMemMB: 8000, hiddenWaitMs: 0, ...over } as Sample);
    });
    return { label: 'm', machine: { ab: null, abHost: 'x', restartEvery: 4 } as unknown as RunMachine, samples, hostStarts: [], hostRestarts: [] };
  };

  it('reads the TeX step only (not bibtex) and says whether a measure run costs', () => {
    assert.equal(texMs(pairRun([{ a: 100, b: 100 }]).samples[0]), 100);
    const costly = measureRun('m1a', pairRun(Array.from({ length: 16 }, (_, i) => ({ a: 100, b: i < 13 ? 120 : 99 }))), 4);
    assert.equal(costly.medianMs, 20);
    assert.equal(costly.costs, true);
    const small = measureRun('m1a', pairRun(Array.from({ length: 16 }, (_, i) => ({ a: 100, b: i % 2 ? 103 : 98 }))), 4);
    assert.equal(small.costs, false);
  });

  it('bins a variant against R: most of, part, little, and not read when R is under 3 noise or the m1 runs differ', () => {
    const v = (medianMs: number, costs = true) => ({ name: 'm4', medianMs, slower: 14, untied: 16, wallMs: 0, hiddenWaitMs: 0, peakMemMiB: null, costs });
    assert.equal(readVariant(v(18), 20, 2, 4), 'about as much as m1');
    assert.equal(readVariant(v(14), 20, 2, 4), 'most of m1');
    assert.equal(readVariant(v(10), 20, 2, 4), 'part of m1');
    assert.equal(readVariant(v(6), 20, 2, 4), 'little');
    assert.equal(readVariant(v(18, false), 20, 2, 4), 'little');
    assert.equal(readVariant(v(14), 10, 2, 4), 'not read', 'R under 12 ms');
    assert.equal(readVariant(v(14), 20, 9, 4), 'not read', 'the m1 runs differ by more than 8 ms');
  });

  it('prints the measures\' reading with noise, R and the verdict on m1', () => {
    const run = (b: number) => pairRun(Array.from({ length: 16 }, () => ({ a: 100, b })));
    const text = measuresReading({ m0: run(100), m1a: run(120), m1b: run(124), m4: run(115) }).join('\n');
    assert.match(text, /noise 4 ms/);
    assert.match(text, /\| m1a \| 20 \| 16 of 16 \| yes \|/);
    assert.match(text, /\| m4 \| 15 \| 16 of 16 \| yes \|.*\| 22 \| most of m1 \|/);
    assert.match(text, /m1 shows a cost: yes/);
  });

  it('judges the flag row: the flagged pass slower by at most the cap, the total faster by more than the cap, in at least 17 of 24', () => {
    const mk = (flaggedB: number, totalGain: number, n = 24): Run => {
      const samples: Sample[] = [];
      for (let rep = 0; rep < n; rep++) {
        for (const variant of ['A', 'B'] as const) {
          const flagged = variant === 'A' ? 300 : flaggedB;
          const follow = variant === 'A' ? 400 : 400 - totalGain - (flaggedB - 300);
          samples.push({ doc: 'article', mode: 'follow', rep, variant, attempt: 0, serviceMs: follow, jobCpuMs: 10, untimed: { startedAt: 0, endedAt: flagged, ms: flagged, cancelled: false }, cpuBusyPct: 5, freeMemMB: 8000 } as Sample);
        }
      }
      return { label: 'f', machine: { ab: null, abHost: 'x', restartEvery: 4 } as unknown as RunMachine, samples, hostStarts: [], hostRestarts: [] };
    };
    const cal = mk(300, 0);
    const good = flagRowVerdict(mk(315, 60), cal);
    assert.equal(good.length, 1);
    assert.equal(good[0].pass, true, good[0].why.join('; '));
    assert.equal(good[0].faster, 24);
    assert.match(flagRowLines(good).join('\n'), /flag row: PASS/);
    const slowFlag = flagRowVerdict(mk(360, 100), cal);
    assert.match(slowFlag[0].why.join(), /the flagged pass is slower by 60 ms/);
    const smallGain = flagRowVerdict(mk(300, 20), cal);
    assert.match(smallGain[0].why.join(), /the total is -20 ms/);
    assert.match(flagRowLines(smallGain).join('\n'), /flag row: FAIL/);
    assert.match(flagRowLines(flagRowVerdict(pairRun([{ a: 1, b: 1 }]), cal)).join('\n'), /not a flag-row file/);
  });
});
