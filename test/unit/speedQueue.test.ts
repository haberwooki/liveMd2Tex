// The queue of a timing window (test/speed/queue.ts), driven with a fake clock and scripted steps: the time limits,
// the judging and its one rerun, the witness, the spent calibration, the midnight rule, the strays, the end steps and
// the heartbeat. The real surroundings (processes, taskkill, the lock) are checked in the dry run.

import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearStaleTimingLock, crossesMidnight, DEFAULT_STRAYS, findStrays, limitMs, lockHolder, MAX_REMEASURES, ownProcesses, runQueue, SPENT_CALIBRATION_MS, type HoldResult, type QueueEnv, type QueuePlan, type QueueStep, type RunResult } from '../speed/queue';

const step = (name: string, kind: QueueStep['kind'], over: Partial<QueueStep> = {}): QueueStep => ({ name, kind, cmd: ['node', '-e', '0'], estimateMin: 10, ...over });
const ok = (file: string | null = 'result.json'): RunResult => ({ exitCode: 0, timedOut: false, resultFile: file });
const timedOut: RunResult = { exitCode: null, timedOut: true, resultFile: null };

interface Script {
  /** Each run of a step in turn; the last repeats. */
  runs?: Record<string, RunResult[]>;
  holds?: Record<string, HoldResult[]>;
  /** Each witness reading of a step in turn: faults (void) and failures (a failed half). */
  witness?: Record<string, { faults?: string[]; failures?: string[] }[]>;
  judge?: Record<string, (0 | 1 | 2 | 3 | 4 | 5)[]>;
  /** The plan's clock check and image check read these. */
  staged?: Record<string, string | null>;
  /** Minutes each run takes on the fake clock. */
  minutes?: number;
  start?: Date;
}

function fake(script: Script) {
  let t = (script.start ?? new Date(2026, 10, 4, 9, 0, 0)).getTime();
  const log: string[] = [];
  const runs: string[] = [];
  const counts = new Map<string, number>();
  const reported: string[] = [];
  const next = <T>(table: Record<string, T[]> | undefined, key: string, fallback: T): T => {
    const list = table?.[key];
    if (!list || list.length === 0) {
      return fallback;
    }
    const n = counts.get(`${key}|${JSON.stringify(fallback)}`) ?? 0;
    counts.set(`${key}|${JSON.stringify(fallback)}`, n + 1);
    return list[Math.min(n, list.length - 1)];
  };
  const env: QueueEnv = {
    now: () => new Date(t),
    log: (line) => void log.push(line),
    hold: async (s) => {
      const h = next(script.holds, s.name, { ok: true, waitedMs: 0, problems: [] });
      t += h.waitedMs;
      return h;
    },
    run: async (s, timeoutMs) => {
      runs.push(s.name);
      const r = next(script.runs, s.name, ok(`${s.name}.json`));
      t += r.timedOut ? timeoutMs : (script.minutes ?? 1) * 60000;
      return r;
    },
    witness: (file, s) => {
      const w = next(script.witness, s.name, {} as { faults?: string[]; failures?: string[] });
      return { faults: w.faults ?? [], failures: w.failures ?? [] };
    },
    stagedData: (s) => (script.staged && s.name in script.staged ? script.staged[s.name] : 'abc123'),
    report: (file) => void reported.push(file),
    judge: async (s) => ({ code: next(script.judge, s.name, 0 as 0 | 1 | 2 | 3 | 4 | 5), text: 'compare output\nmore' }),
  };
  return { env, log, runs, reported, now: () => new Date(t) };
}

const plan = (steps: QueueStep[]): QueuePlan => ({ logFile: 'queue.log', steps });
const names = (s: { outcomes: { name: string; outcome: string }[] }) => s.outcomes.map((o) => `${o.name}: ${o.outcome}`);

describe('the timing window\'s queue', () => {
  it('runs the steps in order and writes one start line and one end line for each: the heartbeat', async () => {
    const f = fake({});
    const s = await runQueue(plan([step('m0', 'measure'), step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('build', 'end')]), f.env);
    assert.equal(s.stopped, null);
    assert.deepEqual(f.runs, ['m0', 'cal', 'test', 'build']);
    assert.deepEqual(names(s), ['m0: ok', 'cal: ok', 'test: PASS', 'build: ok']);
    const starts = f.log.filter((l) => / start \(/.test(l));
    const ends = f.log.filter((l) => / end /.test(l));
    assert.equal(starts.length, 4);
    assert.equal(ends.length, 4);
    assert.match(f.log[0], /^2026-11-04 09:00:00 \[1\/4\] m0: start \(measure, limit 20 min\)$/);
    assert.match(f.log[1], /^2026-11-04 09:01:00 \[1\/4\] m0: end ok \(1 min\)$/);
    assert.match(f.log[f.log.length - 1], /queue finished; 4 outcomes$/);
  });

  it('gives each step a limit of twice its estimate', () => {
    assert.equal(limitMs({ estimateMin: 4 }), 8 * 60000);
  });

  it('a measure or an optional run that times out is recorded and the queue goes on', async () => {
    const f = fake({ runs: { m2: [timedOut], m3: [{ exitCode: 1, timedOut: false, resultFile: null }] } });
    const s = await runQueue(plan([step('m2', 'measure'), step('m3', 'optional'), step('m4', 'measure')]), f.env);
    assert.equal(s.stopped, null);
    assert.deepEqual(names(s), ['m2: timed out (recorded; the queue goes on)', 'm3: failed, exit 1 (recorded; the queue goes on)', 'm4: ok']);
  });

  it('a judged run that times out goes to one rerun with a fresh calibration; a second timeout stops the queue', async () => {
    const f = fake({ runs: { test: [timedOut, ok('test2.json')] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('later', 'measure')]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test', 'cal', 'test', 'later']);
    assert.deepEqual(names(s), ['cal: ok', 'cal: rerun: ok', 'test: PASS on its rerun', 'later: ok']);
    const twice = fake({ runs: { test: [timedOut, timedOut] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('later', 'measure')]), twice.env);
    assert.match(s2.stopped ?? '', /test timed out twice/);
    assert.deepEqual(s2.notRun, ['later']);
    assert.ok(twice.log.some((l) => /timed out: it goes to its one rerun/.test(l)));
  });

  it('a failed half gets its one rerun with a fresh calibration, by itself; a second failure is recorded and the queue goes on', async () => {
    const f = fake({ judge: { test: [1, 0] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test', 'cal', 'test']);
    assert.equal(names(s).pop(), 'test: PASS on its rerun');
    const bad = fake({ judge: { test: [1, 1] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), bad.env);
    assert.equal(s2.stopped, null);
    assert.deepEqual(names(s2).slice(-2), ['test: FAIL on its rerun', 'next: ok']);
    assert.deepEqual(bad.runs, ['cal', 'test', 'cal', 'test', 'next']);
  });

  it('stops a judged run as a tool fault when compare.js refuses it, or when the witness is not clean, without judging', async () => {
    const refused = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), fake({ judge: { test: [2] } }).env);
    assert.match(refused.stopped ?? '', /compare\.js refused/);
    assert.deepEqual(refused.notRun, ['next']);
    const f = fake({ witness: { test: [{ faults: ['3 compiles on side A started the next standby early where none may (article:quick 3)'] }] }, judge: { test: [1] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.match(s.stopped ?? '', /a tool fault in the witness/);
    assert.match(names(s).pop() ?? '', /tool fault in the witness \(the run is void, not judged\)/);
    assert.deepEqual(f.runs, ['cal', 'test'], 'no rerun and nothing after it');
  });

  it('runs a calibration again when the hold waited more than two minutes behind it', async () => {
    const f = fake({ holds: { test: [{ ok: true, waitedMs: SPENT_CALIBRATION_MS + 1, problems: [] }] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    assert.deepEqual(f.runs, ['cal', 'cal', 'test']);
    assert.deepEqual(names(s), ['cal: ok', 'cal: fresh: ok', 'test: PASS']);
    assert.ok(f.log.some((l) => /the calibration cal is spent/.test(l)));
    const short = fake({ holds: { test: [{ ok: true, waitedMs: SPENT_CALIBRATION_MS, problems: [] }] } });
    await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), short.env);
    assert.deepEqual(short.runs, ['cal', 'test'], 'two minutes exactly is not spent');
  });

  it('does not start a step whose limit ends after midnight, and stops there', async () => {
    const late = new Date(2026, 10, 4, 23, 55, 0);
    assert.equal(crossesMidnight(late, { estimateMin: 4 }), true, 'a limit of 8 min from 23:55 ends after 00:00');
    assert.equal(crossesMidnight(new Date(2026, 10, 4, 23, 40, 0), { estimateMin: 4 }), false);
    const f = fake({ start: late });
    const s = await runQueue(plan([step('m0', 'measure', { estimateMin: 4 }), step('m1', 'measure')]), f.env);
    assert.deepEqual(f.runs, []);
    assert.match(s.stopped ?? '', /time limit ends after midnight/);
    assert.deepEqual(s.notRun, ['m1']);
    assert.match(names(s)[0], /^m0: not started: its time limit ends after midnight/);
  });

  it('stops before a step when the hold fails (a stray, battery, memory), and says why', async () => {
    const f = fake({ holds: { m1: [{ ok: false, waitedMs: 0, problems: ['stray processes: tail -f: 4242 tail -f log'] }] } });
    const s = await runQueue(plan([step('m0', 'measure'), step('m1', 'measure'), step('m2', 'measure')]), f.env);
    assert.deepEqual(f.runs, ['m0']);
    assert.match(s.stopped ?? '', /m1: the hold failed: stray processes: tail -f/);
    assert.deepEqual(s.notRun, ['m2']);
    assert.match(names(s)[1], /^m1: not started: the hold failed/);
  });

  it('runs the end steps last, and also when the queue stopped, so that the measuring builds do not stay', async () => {
    const f = fake({});
    const s = await runQueue(plan([step('build', 'end'), step('m0', 'measure'), step('scan', 'end')]), f.env);
    assert.deepEqual(f.runs, ['m0', 'build', 'scan']);
    assert.equal(s.stopped, null);
    // A stop by the hold keeps its reason; the end step runs when its own hold passes.
    const stopped = fake({ holds: { m0: [{ ok: false, waitedMs: 0, problems: ['stray processes'] }] } });
    const s2 = await runQueue(plan([step('m0', 'measure'), step('m1', 'measure'), step('build', 'end')]), stopped.env);
    assert.deepEqual(stopped.runs, ['build']);
    assert.match(s2.stopped ?? '', /^m0: the hold failed/);
    assert.deepEqual(s2.notRun, ['m1']);
    // A stop at midnight: the end step is not held up by the midnight rule.
    const late = fake({ start: new Date(2026, 10, 4, 23, 55, 0) });
    const s3 = await runQueue(plan([step('m0', 'measure', { estimateMin: 4 }), step('build', 'end', { estimateMin: 4 })]), late.env);
    assert.deepEqual(late.runs, ['build']);
    assert.match(s3.stopped ?? '', /midnight/);
  });

  it('compare.js exit 3 (run again) measures again with a fresh calibration, at most twice, and keeps the one rerun', async () => {
    assert.equal(MAX_REMEASURES, 2);
    const f = fake({ judge: { test: [3, 3, 1, 0] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    // 3, 3 are two new measurements; the 1 then still has its rerun, which passes.
    assert.deepEqual(f.runs, ['cal', 'test', 'cal', 'test', 'cal', 'test', 'cal', 'test']);
    assert.equal(s.stopped, null);
    assert.equal(names(s).pop(), 'test: PASS on its rerun');
    assert.equal(f.log.filter((l) => /compare\.js says run again/.test(l)).length, 2);
    const again = fake({ judge: { test: [3, 0] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), again.env);
    assert.deepEqual(again.runs, ['cal', 'test', 'cal', 'test']);
    assert.equal(names(s2).pop(), 'test: PASS');
  });

  it('compare.js exit 3 a third time stops the queue; it is not recorded as a failed change', async () => {
    const f = fake({ judge: { test: [3, 3, 3] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.match(s.stopped ?? '', /compare\.js said run again 3 times/);
    assert.doesNotMatch(names(s).join('|'), /FAIL/);
    assert.deepEqual(s.notRun, ['next']);
  });

  it('compare.js exit 4 (a tool fault or a refused calibration) stops the queue and uses no rerun', async () => {
    const f = fake({ judge: { test: [4] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test']);
    assert.match(s.stopped ?? '', /test: compare\.js reported a tool fault/);
    assert.match(names(s).pop() ?? '', /^test: tool fault: compare\.js found a tool fault or refused the calibration/);
    assert.deepEqual(s.notRun, ['next']);
  });

  it('a bench that ended at a block because it was asked to (exit 6) is a stop, not a failure: no rerun, the queue stops there', async () => {
    const stopped: RunResult = { exitCode: 6, timedOut: false, resultFile: null };
    const f = fake({ runs: { test: [stopped] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test']);
    assert.match(s.stopped ?? '', /test was stopped \(exit 6\)/);
    assert.match(names(s).pop() ?? '', /^test: stopped by its stop file \(exit 6\)/);
    assert.deepEqual(s.notRun, ['next']);
    const m = fake({ runs: { m: [stopped] } });
    const t = await runQueue(plan([step('m', 'measure'), step('next', 'measure')]), m.env);
    assert.match(t.stopped ?? '', /m was stopped \(exit 6\)/);
    assert.deepEqual(m.runs, ['m']);
    const c = fake({ runs: { cal: [stopped] } });
    const u = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), c.env);
    assert.match(u.stopped ?? '', /cal \(a calibration\) was stopped \(exit 6\)/);
  });

  it('compare.js exit 5 (a ledger judgment that is open) is no verdict and never a PASS: the queue stops there', async () => {
    const f = fake({ judge: { test: [5] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.match(s.stopped ?? '', /test: compare\.js says the judgment is open/);
    assert.doesNotMatch(names(s).join('|'), /PASS|FAIL/);
    assert.match(names(s).pop() ?? '', /open: not every planned block is in/);
    assert.deepEqual(s.notRun, ['next']);
  });

  it('a bench that stopped itself for power (exit 3) is measured again like compare.js\'s 3', async () => {
    const f = fake({ runs: { test: [{ exitCode: 3, timedOut: false, resultFile: null }, ok('test2.json')] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test', 'cal', 'test']);
    assert.equal(names(s).pop(), 'test: PASS');
  });

  it('a B early start in a row that does not allow it fails the half and goes to the one rerun; an A early start voids the run', async () => {
    const failure = { failures: ['article:quick: 2 compiles on side B started the next standby early where none may (this half fails)'] };
    const f = fake({ witness: { test: [failure, failure] }, judge: { test: [0, 0] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), f.env);
    assert.deepEqual(f.runs, ['cal', 'test', 'cal', 'test', 'next'], 'compare.js says PASS, the witness fails the half, and the rerun is used');
    assert.equal(s.stopped, null, 'a failed half does not stop the queue');
    assert.match(names(s).slice(-2)[0], /^test: FAIL on its rerun \(witness: article:quick: 2 compiles on side B/);
    assert.ok(f.log.some((l) => /FAIL \(witness: .*\): it goes to its one rerun/.test(l)));
    const clean = fake({ witness: { test: [failure, {}] }, judge: { test: [0, 0] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), clean.env);
    assert.equal(names(s2).pop(), 'test: PASS on its rerun');
  });

  it('a judged test the bench refuses at its start goes back to the hold once, with a fresh calibration, and uses no rerun', async () => {
    const refused: RunResult = { exitCode: 1, timedOut: false, resultFile: null };
    const once = fake({ runs: { test: [refused, ok('test2.json')] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), once.env);
    assert.deepEqual(once.runs, ['cal', 'test', 'cal', 'test', 'next'], 'a fresh calibration and the test again');
    assert.equal(s.stopped, null);
    assert.ok(names(s).some((n) => /^test: refused at its start \(exit 1, no result file\): it goes back to the hold and starts once more/.test(n)));
    assert.equal(names(s).filter((n) => n.startsWith('test:')).pop(), 'test: PASS');
    // It did not use the one rerun of a judged FAIL: a FAIL after the restart still gets it.
    const failing = fake({ runs: { test: [refused, ok('t2.json'), ok('t3.json')] }, judge: { test: [1, 0] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), failing.env);
    assert.deepEqual(failing.runs, ['cal', 'test', 'cal', 'test', 'cal', 'test']);
    assert.equal(names(s2).pop(), 'test: PASS on its rerun');
    // A second refusal stops the window as a tool fault.
    const twice = fake({ runs: { test: [refused] } });
    const s3 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' }), step('next', 'measure')]), twice.env);
    assert.deepEqual(twice.runs, ['cal', 'test', 'cal', 'test']);
    assert.match(s3.stopped ?? '', /test failed to run/);
    assert.deepEqual(s3.notRun, ['next']);
    // A bench that exits 4 (the epoch refusal, a tool fault) is not sent back.
    const four = fake({ runs: { test: [{ exitCode: 4, timedOut: false, resultFile: null }] } });
    await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), four.env);
    assert.deepEqual(four.runs, ['cal', 'test']);
  });

  it('a calibration refused at its start is measured again once, then the window stops', async () => {
    const refused: RunResult = { exitCode: 1, timedOut: false, resultFile: null };
    const once = fake({ runs: { cal: [refused, ok('cal.json')] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), once.env);
    assert.deepEqual(once.runs, ['cal', 'cal', 'test']);
    assert.equal(s.stopped, null);
    assert.match(names(s)[0], /^cal: refused at its start/);
    const twice = fake({ runs: { cal: [refused] } });
    const s2 = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), twice.env);
    assert.deepEqual(twice.runs, ['cal', 'cal']);
    assert.match(s2.stopped ?? '', /cal \(a calibration\) exit 1, no result file again/);
    // A calibration that ran and failed (it left a result file), or exited 4 (the epoch), is not retried.
    const ran = fake({ runs: { cal: [{ exitCode: 4, timedOut: false, resultFile: null }] } });
    await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), ran.env);
    assert.deepEqual(ran.runs, ['cal']);
  });

  it('refuses a step when the plan\'s epoch is not today\'s date, and one whose worktree stages another data image', async () => {
    const day = Math.floor(Date.UTC(2026, 10, 3, 12) / 1000);
    const yesterday = fake({});
    const s = await runQueue({ ...plan([step('m0', 'measure'), step('build', 'end')]), epoch: String(day) }, yesterday.env);
    assert.deepEqual(yesterday.runs, ['build'], 'only the end step, which restores plain builds, runs');
    assert.match(s.stopped ?? '', /m0: the plan's epoch is for 2026-11-03 and today is 2026-11-04/);
    const today = fake({});
    const ok2 = await runQueue({ ...plan([step('m0', 'measure')]), epoch: String(Math.floor(Date.UTC(2026, 10, 4, 12) / 1000)) }, today.env);
    assert.equal(ok2.stopped, null);
    const wrong = fake({ staged: { p1: 'ffff0000' } });
    const s3 = await runQueue(plan([step('p1', 'measure', { expectData: 'd4d4', cwd: 'P' }), step('p2', 'measure')]), wrong.env);
    assert.deepEqual(wrong.runs, []);
    assert.match(s3.stopped ?? '', /p1: the data image staged in P is ffff0000, not d4d4/);
    const right = fake({ staged: { p1: 'd4d4aaaa' } });
    assert.equal((await runQueue(plan([step('p1', 'measure', { expectData: 'd4d4', cwd: 'P' })]), right.env)).stopped, null);
  });

  it('checks midnight again after the hold has waited', async () => {
    const f = fake({ start: new Date(2026, 10, 4, 23, 45, 0), holds: { m0: [{ ok: true, waitedMs: 9 * 60000, problems: [] }] } });
    const s = await runQueue(plan([step('m0', 'measure', { estimateMin: 4 })]), f.env);
    assert.deepEqual(f.runs, []);
    assert.match(s.stopped ?? '', /once the hold had waited/);
  });

  it('writes the timers table of every finished run', async () => {
    const f = fake({});
    await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    assert.deepEqual(f.reported, ['cal.json', 'test.json']);
  });

  it('stops on a plan that names no calibration', async () => {
    const s = await runQueue(plan([step('test', 'judged', { calibration: 'nothing' })]), fake({}).env);
    assert.match(s.stopped ?? '', /names no calibration step/);
  });

  it('a calibration that does not finish stops the queue: its test could not be judged', async () => {
    const f = fake({ runs: { cal: [timedOut] } });
    const s = await runQueue(plan([step('cal', 'calibration'), step('test', 'judged', { calibration: 'cal' })]), f.env);
    assert.match(s.stopped ?? '', /cal \(a calibration\) timed out/);
    assert.deepEqual(f.runs, ['cal']);
  });

  it('finds strays by command line, leaving out the queue, its parents and its children', () => {
    const lines = ['100 50 node out/test/speed/queue.js plan.json', '50 1 bash -c mocha and tail -f in its own command line', '110 100 powershell setthreadexecutionstate keep-awake of the queue', '200 1 tail -f log.txt', '300 1 powershell -command get-ciminstance win32_battery; start-sleep', '400 1 c:/code.exe mocha --grep x', '500 1 notepad'];
    const own = ownProcesses(lines, 100);
    assert.deepEqual([...own].sort((x, y) => x - y), [1, 50, 100, 110], 'the queue, every parent up the chain, and its own child');
    const found = findStrays(lines, DEFAULT_STRAYS, own);
    assert.equal(found.length, 3, found.join(' | '));
    assert.ok(found[0].includes('200 1 tail -f log.txt'));
    assert.deepEqual(findStrays(lines, DEFAULT_STRAYS, new Set([100, 50, 110, 200, 300, 400])), []);
    assert.equal(findStrays(['700 1 "c:/program files/git/usr/bin/tail.exe" -f c:/x/plan.json'], DEFAULT_STRAYS, new Set()).length, 1, 'the Windows form of tail');
    assert.deepEqual(findStrays(['600 1 node app.js tail'], DEFAULT_STRAYS, new Set()), [], 'a tail without -f is not a stray');
  });

  it('waits for the own lock of the benchmark while its holder lives, and ignores a lock left by a process that has gone', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-lock-'));
    try {
      const file = path.join(dir, '.measuring.lock');
      assert.equal(lockHolder(file), null, 'no lock file');
      writeFileSync(file, JSON.stringify({ pid: 4242, label: 'snap probe' }));
      assert.equal(lockHolder(file, (pid) => pid === 4242), 'snap probe (pid 4242)');
      assert.equal(lockHolder(file, () => false), null, 'a stale lock');
      writeFileSync(file, 'not json');
      assert.equal(lockHolder(file, () => true), null, 'a lock file that cannot be read holds nothing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a timing lock left by a queue that was killed', () => {
  it('is removed when the process in its owner file has gone, and kept while that process lives or the owner is not ours', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-timing-'));
    try {
      const lock = path.join(dir, 'timing');
      assert.equal(clearStaleTimingLock(lock), null, 'no folder');
      mkdirSync(lock);
      assert.equal(clearStaleTimingLock(lock, () => false), null, 'no owner file (a lock of another tool), kept');
      writeFileSync(path.join(lock, 'queue.json'), JSON.stringify({ shard: 's', pid: 4242 }));
      assert.equal(clearStaleTimingLock(lock, (pid) => pid === 4242), null, 'the owner lives');
      assert.equal(existsSync(lock), true);
      assert.equal(clearStaleTimingLock(lock, () => false), 4242, 'the owner has gone');
      assert.equal(existsSync(lock), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
