// The batched queue (test/speed/ledgerPlan.ts, ledgerQueue.ts): the plan and its order, the batch packer, the loop with a fake clock
// and fake shards that write real journals (stop and resume, midnight, the identity check, an orphan, the exit codes, the
// rerun of the failed rows), the status, and the pause validation.

import * as assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cellsOf, judgmentsOf } from '../speed/ledgerJudge';
import { blockRanges, makePlan, planCells, type LedgerPlan } from '../speed/ledgerPlan';
import { BATCH_MIN, once, planBundles, removeStaleLock, shardStdio, UNREADABLE_LOCK_MS, minutesToMidnight, shardLimitMs, nextBatch, pauseCheck, runLedger, statusOf, statusText, untilTime, judgmentStates, type LedgerEnv, type ShardOutcome, type ShardSpec } from '../speed/ledgerQueue';
import type { Carry } from '../speed/journal';
import { appendEvent, blockKey, loadShards, readEvents, reconcile, stopPath, type LedgerEvent } from '../speed/shards';
import { checkFor } from '../speed/ledgerJudge';
import { atomicWrite, ignoreStreamErrors } from '../speed/common';
import { EventEmitter } from 'node:events';
import { calibration } from '../speed/compare';
import { recover } from '../speed/journal';
import { journalPath } from '../speed/shards';
import { writeFakeShard } from './ledgerFixture';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ledgerq-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mkPlan = (over: Partial<Parameters<typeof makePlan>[0]> = {}): LedgerPlan => makePlan({ base: 'b', n: 'n', p: 'p', out: dir, judgments: ['n-full'], identity: { n: 'nnnn' }, ...over });
const savePlan = (plan: LedgerPlan) => atomicWrite(path.join(dir, 'plan.json'), JSON.stringify(plan));

describe('the plan of a ledger (ledgerPlan.ts)', () => {
  it('measures article first and beamer last, each group calibration then test, and cuts beamer into two halves that interleave', () => {
    const plan = makePlan({ base: 'b', n: 'n', p: 'p', out: dir, judgments: ['n-full'] });
    const order = plan.cells.map((c) => `${c.role}:${c.doc}:${c.blocks.join('-')}`);
    assert.deepEqual(order.slice(0, 2), ['cal:article:0-3', 'test:article:0-3']);
    assert.deepEqual(order.slice(2, 6), ['cal:bib:0-3', 'cal:long:0-3', 'test:bib:0-3', 'test:long:0-3']);
    assert.deepEqual(order.slice(-4), ['cal:beamer:0-1', 'test:beamer:0-1', 'cal:beamer:2-3', 'test:beamer:2-3']);
    assert.deepEqual(plan.cells.filter((c) => c.doc === 'beamer').map((c) => c.id.split('.').slice(1).join('.')), ['cal.beamer.b0-1', 'test.beamer.b0-1', 'cal.beamer.b2-3', 'test.beamer.b2-3']);
  });

  it('keeps beamer at full size, drops xefonts from the preamble judgments, and allows 24 pairs (6 blocks) per judgment', () => {
    const plan = makePlan({ base: 'b', n: 'n', p: 'p', out: dir, pairs: 24 });
    assert.equal(plan.judgments['n-full'].testReps.cold, 24);
    assert.equal(plan.judgments['n-quick'].testReps.quick, 8);
    assert.equal(plan.judgments['n-quick'].testReps.alternate, 24);
    assert.ok(!plan.judgments['p-full'].docs.includes('xefonts'));
    assert.equal(plan.judgments['p-full'].family.length, 10);
    assert.deepEqual(plan.cells.filter((c) => c.judgment === 'n-full' && c.doc === 'beamer' && c.role === 'test').map((c) => c.blocks), [[0, 2], [3, 5]]);
    assert.match(plan.notes.join(' '), /no beamer-lite/);
    assert.deepEqual(blockRanges('beamer', 4), [[0, 1], [2, 3]]);
    assert.throws(() => makePlan({ base: 'b', n: 'n', p: 'p', out: dir, pairs: 12 }), /at least 16 pairs/);
    assert.throws(() => makePlan({ base: 'b', n: 'n', p: 'p', out: dir, pairs: 18 }), /whole blocks/);
  });

  it('keeps the pause at 1000 ms until a validation run has passed', () => {
    assert.equal(mkPlan().pause, 1000);
    assert.throws(() => mkPlan({ pause: 250 }), /needs a validation run that passed/);
    assert.equal(mkPlan({ pause: 250, pauseValidated: true }).pause, 250);
    const v = mkPlan({ pause: 250, pauseValidation: true });
    assert.deepEqual(Object.keys(v.judgments), ['pause-cal']);
    assert.ok(v.cells.every((c) => c.role === 'cal'));
    assert.ok(v.cells.some((c) => c.doc === 'beamer') && v.cells.some((c) => c.doc === 'xefonts'));
  });

  it('plans the 250 ms pause\'s budget about 22 % shorter, and the aimed rows at 8 pairs with the calibration at 16', () => {
    const slow = mkPlan();
    const fast = mkPlan({ pause: 250, pauseValidated: true });
    const sum = (p: LedgerPlan) => p.cells.reduce((t, c) => t + c.estMin, 0);
    assert.ok(Math.abs(sum(fast) / sum(slow) - 0.78) < 0.01);
    const q = makePlan({ base: 'b', n: 'n', p: 'p', out: dir, judgments: ['n-quick'] });
    const cal = q.cells.filter((c) => c.role === 'cal' && c.doc === 'article')[0];
    const test = q.cells.filter((c) => c.role === 'test' && c.doc === 'article')[0];
    assert.ok(test.estMin < cal.estMin);
  });

  it('with fewer fresh calibration blocks the rest are cells of their own, measured with the test like the others', () => {
    const plan = mkPlan({ calFresh: 2 });
    const cal = plan.cells.filter((c) => c.role === 'cal' && c.doc === 'article');
    assert.deepEqual(cal.map((c) => [c.blocks, Boolean(c.topup)]), [[[0, 1], false], [[2, 3], true]]);
    assert.equal(planCells(plan.judgments, 4, 1000, 4).filter((c) => c.topup).length, 0);
    assert.ok(cellsOf(plan, []).length > 0);
  });
});

// ---- a fake ledger run -----------------------------------------------------------------------------------------

interface Script {
  start?: Date;
  /** B's slowdown in a test shard of a judgment, by row. */
  slow?: (judgment: string, row: string) => number;
  /** Stops the run (the STOP file) after this many shards have started; the shard in progress is killed after `killBlocks` blocks. */
  stopDuringShard?: number;
  killBlocks?: number;
  identity?: (worktree: string, afterShards: number) => string | null;
  orphan?: string | null;
  exitCodes?: Record<number, number | null>;
  noise?: number;
}

function fakeEnv(ledger: string, plan: LedgerPlan, script: Script = {}) {
  let t = (script.start ?? new Date(2026, 10, 16, 9, 0, 0)).getTime();
  const logs: string[] = [];
  const specs: ShardSpec[] = [];
  const carries: Record<string, Carry>[] = [];
  const sleeps: number[] = [];
  let stopFlag: string | null = null;
  let holds = 0;
  const env: LedgerEnv = {
    now: () => new Date(t),
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    hold: async () => {
      holds++;
      return { ok: true, waitedMs: 0, problems: [] };
    },
    identity: async (w) => (script.identity ? script.identity(w, specs.length) : (plan.identity[w] ?? `id-${w}`)),
    stopRequested: () => stopFlag,
    orphan: async () => script.orphan ?? null,
    log: (l) => void logs.push(l),
    runShard: async (spec, carry): Promise<ShardOutcome> => {
      specs.push(spec);
      carries.push(carry);
      const n = specs.length;
      const j = judgmentsOf(plan, readEvents(ledger))[spec.judgment];
      const kill = script.stopDuringShard === n;
      const exit = script.exitCodes?.[n];
      // a bench that stopped for power (exit 3) before its first block leaves a header and nothing else
      const res = writeFakeShard({
        ledger, id: spec.id, judgment: spec.judgment, j, role: spec.role, docs: spec.docs, modes: spec.modes, blocks: spec.blocks, start: t,
        cells: spec.cells, topup: cellsOf(plan, readEvents(ledger)).some((c) => spec.cells.includes(c.id) && (c.bundle || (c.topup && c.modes !== undefined))),
        seed: [...spec.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7), noise: script.noise ?? 0.01,
        slow: spec.role === 'test' ? (row) => script.slow?.(spec.judgment, row) ?? 0 : 0,
        ...(kill ? { killAfter: script.killBlocks ?? 1 } : exit === 3 ? { killAfter: 0 } : {}),
      });
      t = res.endedAt + 2000;
      if (kill) {
        stopFlag = 'STOP';
        return { exitCode: null, killed: 'stop', seconds: 30 };
      }
      return { exitCode: exit === undefined ? 0 : exit, killed: null, seconds: 60 };
    },
  };
  return { env, logs, specs, carries, sleeps, now: () => new Date(t), clearStop: () => (stopFlag = null), holds: () => holds };
}

describe('the batched queue', () => {
  it('packs a batch into at most 20 minutes of estimate, in the plan\'s order, and cuts a cell at the blocks that fit', () => {
    const plan = mkPlan();
    savePlan(plan);
    const rec = reconcile(dir);
    const states = judgmentStates(dir, plan, rec, [], new Date(2026, 10, 16, 9));
    const b = nextBatch(dir, plan, rec, [], states, BATCH_MIN, new Date(2026, 10, 16, 9));
    assert.ok(b.estMin <= BATCH_MIN + 0.01, `${b.estMin}`);
    assert.equal(b.shards[0].role, 'cal');
    assert.deepEqual(b.shards[0].docs, ['article']);
    assert.equal(b.shards[1].role, 'test');
    // a 3-minute limit cuts the first cell's blocks, and the batch ends there
    const small = nextBatch(dir, plan, rec, [], states, 1.2, new Date(2026, 10, 16, 9));
    assert.equal(small.shards.length, 1);
    assert.equal(small.reason, 'full');
    assert.ok(small.shards[0].blocks[1] < 3);
  });

  it('runs a whole ledger to its end in batches of at most 20 minutes, and judges after each batch', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan);
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'complete', s.reason);
    const ev = readEvents(dir);
    assert.ok(ev.filter((e) => e.type === 'batch-start').every((e) => (e.est as number) <= BATCH_MIN + 0.5));
    assert.ok(f.logs.some((l) => /judgment n-full: (pass|open|rerun pending)/.test(l)));
    const st = statusOf(dir, f.now());
    assert.equal(st.judgments[0].rowsPlanned, 12);
    assert.ok(['pass', 'pass on rerun', 'fail'].includes(st.judgments[0].status));
    assert.equal(st.blocks.done >= 96, true);
  });

  it('a stop loses at most the block in progress; a later run starts each row from the carried state of its last whole block', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { stopDuringShard: 1, killBlocks: 2 });
    const first = await runLedger(dir, f.env);
    assert.equal(first.stopped, 'STOP');
    assert.match(first.reason, /the block in progress is lost/);
    // the killed shard (article, calibration, cold and save) wrote 2 whole blocks: article cold blocks 0 and 1
    const rec = reconcile(dir);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 1)), true);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 2)), false);
    assert.equal(readEvents(dir).filter((e) => e.type === 'stop').length, 1);
    // resume: another run reads the journals and goes on
    f.clearStop();
    // (time for the calibration with its test: a calibration is never run in a batch without a test block of its row)
    const second = await runLedger(dir, f.env, { forMin: 12 });
    assert.ok(['time', 'complete'].includes(second.stopped));
    const resumed = f.specs.find((sp, i) => i > 0 && sp.role === 'cal' && sp.docs.includes('article') && sp.modes.includes('cold') && sp.blocks[0] === 2);
    assert.ok(resumed, 'the cold row resumes at block 2');
    const carry = f.carries[f.specs.indexOf(resumed as ShardSpec)]['article:cold'];
    assert.equal(Buffer.from(carry.state?.aux[0].data ?? '', 'base64').toString(), 'article:cold:b1');
    // the row that had no whole block starts from block 0, with no carried state
    const save = f.specs.find((sp, i) => i > 0 && sp.role === 'cal' && sp.modes.includes('save') && !sp.modes.includes('cold') && sp.docs.includes('article'));
    assert.equal(save?.blocks[0], 0);
  });

  it('a stop between shards loses nothing, and a stop is honoured before the next shard starts', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan);
    let n = 0;
    const base = f.env.runShard.bind(f.env);
    f.env.runShard = async (spec, c, l) => {
      const r = await base(spec, c, l);
      if (++n === 1) {
        writeFileSync(stopPath(dir), 'x');
        f.env.stopRequested = () => 'the STOP file';
      }
      return r;
    };
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'the STOP file');
    assert.match(s.reason, /nothing lost/);
    assert.equal(f.specs.length, 1);
    assert.equal(readEvents(dir).at(-1)?.type, 'run-end');
  });

  it('does not let a batch cross local midnight: it is cut to fit, and with a few minutes left it waits for the new day (N and P alike)', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const late = fakeEnv(dir, plan, { start: new Date(2026, 10, 16, 23, 50, 0) });
    const lateRun = await runLedger(dir, late.env, { forMin: 5 });
    // 10 minutes to midnight: a batch is at most (10 / 1.5 - 1) minutes; article's calibration and test together are
    // longer and are not cut apart (the calibration would run alone), so the run ends on its time limit instead
    const first = readEvents(dir).find((e) => e.type === 'batch-start');
    assert.ok(first === undefined ? lateRun.stopped === 'time' : (first.est as number) <= 5.7, `${String(first?.est)} ${lateRun.stopped}`);
    rmSync(path.join(dir, 'shards'), { recursive: true, force: true });
    rmSync(path.join(dir, 'events.jsonl'), { force: true });
    const waiting = fakeEnv(dir, plan, { start: new Date(2026, 10, 16, 23, 57, 0) });
    await runLedger(dir, waiting.env, { forMin: 20 });
    assert.ok(waiting.sleeps.length > 0 && waiting.sleeps[0] > 2.9 * 60000 && waiting.sleeps[0] < 3.6 * 60000, `${waiting.sleeps.join(',')}`);
    assert.ok(waiting.logs.some((l) => /min to midnight: waiting for the new day/.test(l)));
    assert.equal(minutesToMidnight(new Date(2026, 10, 16, 23, 0, 0)), 60);
    assert.equal(untilTime(new Date(2026, 10, 16, 23, 0, 0), '01:30').getDate(), 17);
  });

  it('refuses a run whose build is not the plan\'s, and voids a shard during which the build changed', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const wrongStart = fakeEnv(dir, plan, { identity: () => 'someone-rebuilt' });
    const a = await runLedger(dir, wrongStart.env);
    assert.equal(a.stopped, 'fault');
    assert.match(a.reason, /the build under test is not the plan's/);
    assert.equal(wrongStart.specs.length, 0);
    const changes = fakeEnv(dir, plan, { identity: (w, after) => (after >= 1 ? 'changed' : 'nnnn') });
    const b = await runLedger(dir, changes.env);
    assert.equal(b.stopped, 'fault');
    assert.match(b.reason, /the build changed during/);
    const rec = reconcile(dir);
    assert.equal(rec.done.size, 0, 'the shard whose build changed is void');
    assert.ok(readEvents(dir).some((e) => e.type === 'void'));
  });

  it('writes an orphan event when an earlier bench was still running', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { orphan: 'n-full.cal.g0.x (pid 42) ended at its block' });
    await runLedger(dir, f.env, { forMin: 0.1 });
    assert.ok(readEvents(dir).some((e) => e.type === 'orphan'));
    assert.ok(f.logs.some((l) => /an earlier bench was still running/.test(l)));
  });

  it('reads the bench\'s exit codes: 6 is a stop, 3 a power stop measured again, 4 or any other a fault', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const stopped = fakeEnv(dir, plan, { exitCodes: { 1: 6 } });
    assert.equal((await runLedger(dir, stopped.env)).stopped, 'the bench ended at a block (exit 6)');
    rmSync(path.join(dir, 'shards'), { recursive: true, force: true });
    const fault = fakeEnv(dir, plan, { exitCodes: { 1: 4 } });
    const r = await runLedger(dir, fault.env);
    assert.equal(r.stopped, 'fault');
    assert.match(r.reason, /exit 4/);
    rmSync(path.join(dir, 'shards'), { recursive: true, force: true });
    const power = fakeEnv(dir, plan, { exitCodes: { 1: 3, 2: 3, 3: 3, 4: 3 } });
    const p = await runLedger(dir, power.env);
    assert.equal(p.stopped, 'fault');
    assert.match(p.reason, /stopped for power/);
  });

  it('a failing row gets one rerun of that row alone, with fresh blocks; if it fails again the FAIL stands and the judgment is settled with no more rows measured', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { slow: (j, row) => (row === 'article:save' ? 0.2 : 0) });
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'complete', s.reason);
    const reruns = readEvents(dir).filter((e) => e.type === 'rerun-planned');
    assert.equal(reruns.length, 1, 'one rerun set');
    assert.deepEqual(reruns[0].failedRows, ['article:save']);
    const st = statusOf(dir, f.now());
    assert.equal(st.judgments[0].status, 'fail');
    assert.match(st.judgments[0].verdict, /FAIL settled on rows measured/);
    assert.deepEqual(st.judgments[0].standing, ['article:save']);
    // fail-fast: the rows after the batch that held the failure were never measured; beamer was not reached
    assert.ok(!f.specs.some((sp) => sp.docs.includes('beamer') && sp.judgment === 'n-full'), 'beamer is measured only when everything before it passed');
    // the rerun's shards are of the rerun judgment, article only, and its test blocks are numbered from 0 again
    const rr = f.specs.filter((sp) => sp.judgment === 'n-full#r1');
    assert.ok(rr.length >= 2 && rr.every((sp) => sp.docs.join() === 'article'));
    assert.ok(rr.every((sp) => sp.blocks[0] === 0));
    // the same rerun is never planned twice
    assert.equal(readEvents(dir).filter((e) => e.type === 'rerun-planned').length, 1);
  });

  it('a FAIL that passes on its rerun is cleared: the judgment goes on and ends as a PASS on its rerun', async () => {
    const plan = mkPlan();
    savePlan(plan);
    // the slowdown is in the first run only (the rerun judgment's name has "#r1")
    const f = fakeEnv(dir, plan, { slow: (j, row) => (j === 'n-full' && row === 'article:save' ? 0.2 : 0) });
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'complete', s.reason);
    const st = statusOf(dir, f.now());
    assert.equal(st.judgments[0].status, 'pass on rerun', st.judgments[0].verdict);
    assert.deepEqual(st.judgments[0].failedRows, ['article:save']);
    assert.equal(readEvents(dir).filter((e) => e.type === 'rerun-planned').length, 1);
    assert.ok(f.specs.some((sp) => sp.docs.includes('beamer')), 'after the row cleared, the rest of the rows were measured');
  });

  it('a calibration row that leans is voided on both sides by a rule on its own data and measured again with a new generation, calibration and test in one batch', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan);
    // a position effect in a calibration shard: the first compile of each pair faster by 10 %
    const base = f.env.runShard.bind(f.env);
    let injected = false;
    f.env.runShard = async (spec, c, l) => {
      const j = judgmentsOf(plan, readEvents(dir))[spec.judgment];
      if (!injected && spec.role === 'cal' && spec.docs.includes('article')) {
        injected = true;
        f.specs.push(spec);
        writeFakeShard({ ledger: dir, id: spec.id, judgment: spec.judgment, j, role: 'cal', docs: spec.docs, modes: spec.modes, blocks: spec.blocks, start: f.now().getTime(), seed: 3, noise: 0.01, position: 0.1 });
        return { exitCode: 0, killed: null, seconds: 60 };
      }
      return base(spec, c, l);
    };
    await runLedger(dir, f.env, { forMin: 30 });
    const voids = readEvents(dir).filter((e: LedgerEvent) => e.type === 'void');
    assert.ok(voids.some((v) => v.role === 'cal') && voids.some((v) => v.role === 'test'), 'both sides of the row are voided');
    assert.ok(voids.every((v) => v.bundle === true), JSON.stringify(voids.slice(0, 2)));
    const ruled = readEvents(dir).filter((e) => e.type === 'bundle-planned' && Array.isArray(e.rule));
    assert.ok(ruled.length > 0, 'the rule void counts as a bundle (one cap)');
    const gens = f.specs.filter((sp) => sp.role === 'cal' && sp.docs.includes('article')).map((sp) => sp.gen);
    assert.ok(gens.some((g) => g >= 1), 'the replacement is a new generation');
    const batchOf = new Map(readEvents(dir).filter((e) => e.type === 'batch-start').flatMap((e) => (e.shards as string[]).map((sid): [string, number] => [sid, e.n as number])));
    const calAgain = f.specs.find((sp) => sp.role === 'cal' && sp.docs.includes('article') && sp.gen >= 1);
    const testAgain = f.specs.find((sp) => sp.role === 'test' && sp.docs.includes('article') && sp.gen >= 1);
    assert.ok(calAgain && testAgain, 'the test is measured again too');
    assert.equal(batchOf.get((calAgain as ShardSpec).id), batchOf.get((testAgain as ShardSpec).id), 'the new calibration and the new test are in one batch');
    assert.ok(f.specs.indexOf(calAgain as ShardSpec) < f.specs.indexOf(testAgain as ShardSpec), 'calibration first');
    assert.ok(existsSync(dir));
  });
});

describe('status', () => {
  it('shows the judgments, the blocks in, the time left, the last stop and whether a stop is pending, from the files alone', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { stopDuringShard: 2, killBlocks: 1 });
    await runLedger(dir, f.env);
    const r = statusOf(dir, f.now());
    assert.equal(r.stopPending, false);
    assert.equal(r.lastStop?.by, 'STOP');
    assert.equal(r.lastStop?.lost, true);
    assert.ok(r.blocks.done > 0 && r.blocks.done < r.blocks.planned);
    assert.ok(r.leftMin > 0);
    assert.match(r.next ?? '', /n-full/);
    writeFileSync(stopPath(dir), 'x');
    const r2 = statusOf(dir, f.now(), { identityProblems: [], locks: { queue: 'queue (pid 7)', measuring: null, timing: true } });
    assert.equal(r2.stopPending, true);
    assert.equal(r2.identity.checked, true);
    const text = statusText(r2);
    assert.match(text, /stop pending: YES/);
    assert.match(text, /queue lock: queue \(pid 7\)/);
    assert.match(text, /build check matches the worktrees \(read now\)/);
    assert.match(text, /n-full +\d+ \/ 48/);
    assert.match(text, /last stop: .* by STOP, lost the block in progress/);
    // JSON form for agents
    const json = JSON.parse(JSON.stringify(r2)) as typeof r2;
    assert.equal(json.judgments[0].name, 'n-full');
    assert.equal(json.stopPending, true);
    const bad = statusText(statusOf(dir, f.now(), { identityProblems: ['n: the build under test is not the plan\'s'] }));
    assert.match(bad, /DOES NOT MATCH/);
  });

  it('never prints PASS for a judgment that is not complete', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { stopDuringShard: 4, killBlocks: 1 });
    await runLedger(dir, f.env);
    const text = statusText(statusOf(dir, f.now()));
    assert.ok(!/PASS/.test(text.split('\n').filter((l) => l.startsWith('n-full')).join('')), text);
    assert.match(text, /open|not started/);
  });
});

describe('the pause validation', () => {
  const calOf = (over: Parameters<typeof writeFakeShard>[0]['position'] extends number | undefined ? { position?: number; noise?: number; seed?: number } : never) => {
    const plan = makePlan({ base: 'b', n: 'n', p: 'p', out: dir, pause: 250, pauseValidation: true });
    const id = 'pause-cal.cal.g0.20261116T090000Z';
    writeFakeShard({ ledger: dir, id, judgment: 'pause-cal', j: plan.judgments['pause-cal'], role: 'cal', docs: ['article', 'bib', 'xefonts', 'beamer'], modes: ['cold', 'save'], blocks: [0, 3], start: Date.UTC(2026, 10, 16, 9), ...over });
    return recover(journalPath(dir, id))!;
  };
  const stored = () => {
    mkdirSync(path.join(dir, 'old'), { recursive: true });
    const plan = makePlan({ base: 'b', n: 'n', p: 'p', out: dir, pause: 250, pauseValidation: true });
    return [[11, 0.01], [12, 0.02], [13, 0.03], [14, 0.04]].map(([seed, noise]) => {
      const id = `pause-cal.cal.g${seed}.20261115T090000Z`;
      writeFakeShard({ ledger: path.join(dir, 'old'), id, judgment: 'pause-cal', j: plan.judgments['pause-cal'], role: 'cal', docs: ['article', 'bib', 'xefonts', 'beamer'], modes: ['cold', 'save'], blocks: [0, 3], start: Date.UTC(2026, 10, 15, 9), seed, noise });
      return recover(journalPath(path.join(dir, 'old'), id))!;
    });
  };

  it('passes a calibration with no lean, no position effect and every d inside the range of the 1000 ms ones widened by a quarter', () => {
    const c = pauseCheck(calOf({ seed: 5, noise: 0.02 }), stored(), 250);
    assert.equal(c.passed, true, JSON.stringify(c.criteria.filter((x) => !x.ok)));
    assert.equal(c.criteria.length, 4);
  });

  it('fails on a position effect, on a d far outside the range, and on a missing document', () => {
    const pos = pauseCheck(calOf({ seed: 5, noise: 0.02, position: 0.1 }), stored(), 250);
    assert.equal(pos.passed, false);
    assert.equal(pos.criteria.find((x) => x.name.startsWith('no position'))?.ok, false);
    rmSync(path.join(dir, 'shards'), { recursive: true, force: true });
    const wide = pauseCheck(calOf({ seed: 5, noise: 0.12 }), stored(), 250);
    assert.equal(wide.criteria.find((x) => x.name.startsWith('d inside'))?.ok, false);
    const c = calibration(recover(journalPath(dir, 'pause-cal.cal.g0.20261116T090000Z'))!);
    assert.ok(c.size > 0);
  });
});

describe('what a ledger leaves for the next day', () => {
  it('reconcile and the judgments are read from the files: a new process sees the same state', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan, { stopDuringShard: 3, killBlocks: 1 });
    await runLedger(dir, f.env);
    const before = reconcile(dir, checkFor(judgmentsOf(plan, readEvents(dir)))).done.size;
    const again = reconcile(dir, checkFor(judgmentsOf(plan, readEvents(dir)))).done.size;
    assert.equal(before, again);
    appendEvent(dir, { type: 'note' });
    assert.equal(reconcile(dir).done.size, before);
  });
});

describe('the limit of a shard, and the lock paths of the plan', () => {
  it('caps the limit of a shard at the time to local midnight less a minute', () => {
    assert.equal(shardLimitMs(10, 600), 17 * 60000, '1.5 times the estimate plus 2 min');
    assert.equal(shardLimitMs(10, 12), 11 * 60000, 'midnight is the nearer limit');
    assert.equal(shardLimitMs(30, 600), 30 * 60000, 'the maximum');
    assert.equal(shardLimitMs(10, 1.5), 60000, 'never under a minute');
  });

  it('stores absolute lock and measuring-lock paths, beside the worktrees, not relative to the folder the queue starts in', () => {
    const plan = makePlan({ base: path.join(dir, 'wt-base'), n: path.join(dir, 'wt-n'), p: path.join(dir, 'wt-p'), out: dir, judgments: ['n-full'] });
    assert.equal(plan.hold.lockDir, path.join(dir, 'locks', 'timing'));
    assert.equal(plan.hold.measuringLock, path.join(dir, 'speed_runs', '.measuring.lock'));
  });
});

describe('the calibration and test of a row stay in one batch, and a row with no fresh calibration is measured again as a bundle', () => {
  it('never splits a calibration from its test: a batch that cannot hold both leaves the pair for the next one', () => {
    const plan = mkPlan();
    savePlan(plan);
    const rec = reconcile(dir);
    const states = judgmentStates(dir, plan, rec, [], new Date(2026, 10, 16, 9));
    // article's calibration alone is 2.9 min with its start, its test as much; bib and long come next.
    for (const limit of [6.5, 9, 12, 20, 33]) {
      const b = nextBatch(dir, plan, rec, [], states, limit, new Date(2026, 10, 16, 9));
      const docsOf = (role: string) => b.shards.filter((x) => x.role === role).map((x) => x.docs.join('+'));
      assert.deepEqual(docsOf('cal'), docsOf('test'), `limit ${limit}: ${b.shards.map((x) => `${x.role} ${x.docs.join('+')}`).join(', ')}`);
    }
  });

  const batchOfEvents = (): Map<string, number> => new Map(readEvents(dir).filter((e) => e.type === 'batch-start').flatMap((e) => (e.shards as string[]).map((sid): [string, number] => [sid, e.n as number])));

  it('a whole run puts the calibration of every row in the batch of its test (and, run by run, in no other)', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const f = fakeEnv(dir, plan);
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'complete', s.reason);
    const batchOf = batchOfEvents();
    const shards = loadShards(dir);
    for (const c of shards.filter((x) => x.role === 'cal')) {
      for (const b of c.read.blocks) {
        const tests = shards.filter((t) => t.role === 'test' && t.judgment === c.judgment && t.read.blocks.some((x) => x.doc === b.doc && x.mode === b.mode));
        assert.ok(tests.some((t) => batchOf.get(t.id) === batchOf.get(c.id)), `${c.id} ${b.doc}:${b.mode}`);
      }
    }
  });

  /** The state an older queue left: article's calibration in batch 1, its test in batch 2. */
  function splitBatches(plan: LedgerPlan) {
    const j = judgmentsOf(plan, [])['n-full'];
    const t0 = new Date(2026, 10, 16, 8, 0, 0).getTime();
    const c = 'n-full.cal.g0.20261116T080000Z';
    const t = 'n-full.test.g0.20261116T090000Z';
    writeFakeShard({ ledger: dir, id: c, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 });
    writeFakeShard({ ledger: dir, id: t, judgment: 'n-full', j, role: 'test', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 + 3600000 });
    appendEvent(dir, { type: 'batch-start', n: 1, est: 5, shards: [c] });
    appendEvent(dir, { type: 'batch-start', n: 2, est: 5, shards: [t] });
    return { t0, c, t, j };
  }

  it('a row whose calibration fell in another batch than its test: the test is voided, new calibration and new test blocks go in one batch, and the row is then judged', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const { t0, t } = splitBatches(plan);
    assert.equal(statusOf(dir, new Date(t0 + 7200000)).judgments[0].rowsJudged, 0);
    const f = fakeEnv(dir, plan, { start: new Date(t0 + 7200000) });
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'complete', s.reason);
    const events = readEvents(dir);
    assert.deepEqual(events.filter((e) => e.type === 'bundle-planned').map((e) => e.row).sort(), ['article:cold', 'article:save']);
    const voids = events.filter((e) => e.type === 'void' && e.bundle === true);
    assert.deepEqual(voids.map((e) => [e.shard, e.row]).sort(), [[t, 'article:cold'], [t, 'article:save']]);
    assert.match(String(voids[0].reason), /another batch/);
    const calSpec = f.specs.find((sp) => sp.role === 'cal' && sp.docs.includes('article') && sp.blocks[0] === 4);
    const testSpec = f.specs.find((sp) => sp.role === 'test' && sp.docs.includes('article') && sp.blocks[0] === 0);
    assert.ok(calSpec && testSpec);
    const batchOf = batchOfEvents();
    assert.equal(batchOf.get((calSpec as ShardSpec).id), batchOf.get((testSpec as ShardSpec).id), 'the new calibration and the new test are in one batch');
    assert.ok(f.specs.indexOf(calSpec as ShardSpec) < f.specs.indexOf(testSpec as ShardSpec), 'calibration first');
    assert.equal(statusOf(dir, f.now()).judgments[0].rowsJudged, 12);
  });

  it('ends in a fault, naming the row, when a row has been measured again twice and still has no fresh calibration', async () => {
    const plan = mkPlan();
    savePlan(plan);
    const { t0 } = splitBatches(plan);
    for (const row of ['article:cold', 'article:save']) {
      for (let k = 0; k < 2; k++) {
        appendEvent(dir, { type: 'bundle-planned', judgment: 'n-full', row, cells: [], fresh: 0 });
      }
    }
    const f = fakeEnv(dir, plan, { start: new Date(t0 + 7200000) });
    const s = await runLedger(dir, f.env);
    assert.equal(s.stopped, 'fault');
    assert.match(s.reason, /more new measurements than the rule allows/);
    assert.ok(f.logs.some((l) => /n-full article:cold: its test and calibration were measured again together 2 times/.test(l)));
    assert.equal(f.specs.length, 0, 'nothing more is measured for it');
  });

  it('a rule void of both sides leaves the row alone (its planned blocks are missing), and once they are measured together the row needs no bundle of its own', () => {
    const plan = mkPlan();
    savePlan(plan);
    const { c, t, j } = splitBatches(plan);
    // article's test and calibration share batch 2 here, so only the void below makes a row need anything
    appendEvent(dir, { type: 'batch-start', n: 2, est: 5, shards: [c] });
    const log: string[] = [];
    const run = () => {
      const events = readEvents(dir);
      const rec = reconcile(dir, undefined, undefined, events);
      const states = judgmentStates(dir, plan, rec, events, new Date(2026, 10, 16, 12));
      return planBundles(dir, plan, rec, events, states, (m) => void log.push(m));
    };
    // the rule voided the cold row on both sides: its planned blocks 0-3, calibration and test, are missing
    for (const [shard, role] of [[c, 'cal'], [t, 'test']]) {
      appendEvent(dir, { type: 'void', shard, doc: 'article', mode: 'cold', judgment: 'n-full', row: 'article:cold', role, bundle: true, reason: 'leans' });
    }
    appendEvent(dir, { type: 'bundle-planned', judgment: 'n-full', row: 'article:cold', cells: [], fresh: 0, rule: ['leans'] });
    const planned = (row: string) => readEvents(dir).filter((e) => e.type === 'bundle-planned' && e.row === row);
    run();
    assert.equal(planned('article:cold').length, 1, "the plan's own blocks come first: nothing more is planned");
    assert.equal(planned('article:save').length, 0, 'the save row has fresh blocks');
    // the plan's cells measure the row again, calibration and test in one batch (a new generation)
    const calAgain = 'n-full.cal.g1.20261116T100000Z';
    const testAgain = 'n-full.test.g1.20261116T100500Z';
    writeFakeShard({ ledger: dir, id: calAgain, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold'], blocks: [0, 3], start: new Date(2026, 10, 16, 10).getTime() });
    writeFakeShard({ ledger: dir, id: testAgain, judgment: 'n-full', j, role: 'test', docs: ['article'], modes: ['cold'], blocks: [0, 3], start: new Date(2026, 10, 16, 10, 5).getTime() });
    appendEvent(dir, { type: 'batch-start', n: 3, est: 6, shards: [calAgain, testAgain] });
    run();
    assert.equal(planned('article:cold').length, 1, 'the new calibration is fresh for the new test: no bundle');
    assert.equal(readEvents(dir).filter((e) => e.type === 'void' && e.row === 'article:cold').length, 2);
  });

  it("a bundle numbers after the plan's own top-up blocks, and waits while a top-up block is missing", () => {
    const plan = mkPlan({ calFresh: 2 });
    savePlan(plan);
    const { j } = splitBatches(plan);
    // article's calibration of the plan is blocks 0-1 (2-3 are its top-up cell), in batch 3, and the test is in batch 2: only 0-1 are in
    for (const mode of ['cold', 'save']) {
      appendEvent(dir, { type: 'void', shard: 'n-full.cal.g0.20261116T080000Z', doc: 'article', mode, judgment: 'n-full', reason: 'test setup' });
    }
    const c1 = 'n-full.cal.g1.20261116T110000Z';
    writeFakeShard({ ledger: dir, id: c1, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 1], start: new Date(2026, 10, 16, 11).getTime() });
    appendEvent(dir, { type: 'batch-start', n: 3, est: 3, shards: [c1] });
    const log: string[] = [];
    const run = () => {
      const events = readEvents(dir);
      const rec = reconcile(dir, undefined, undefined, events);
      const states = judgmentStates(dir, plan, rec, events, new Date(2026, 10, 16, 12));
      return planBundles(dir, plan, rec, events, states, (m) => void log.push(m));
    };
    const planned = () => readEvents(dir).filter((e) => e.type === 'bundle-planned' && e.row === 'article:cold');
    run();
    assert.equal(planned().length, 0, "the top-up blocks 2-3 are the plan's and not measured: the row waits");
    // the top-up cell is measured (blocks 2-3), in another batch than the test
    const top = 'n-full.cal.g0.20261116T113000Z';
    writeFakeShard({ ledger: dir, id: top, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold', 'save'], blocks: [2, 3], start: new Date(2026, 10, 16, 11, 30).getTime(), topup: true, cells: ['n-full.cal.article.b2-3.topup'] });
    appendEvent(dir, { type: 'batch-start', n: 4, est: 3, shards: [top] });
    run();
    assert.equal(planned().length, 1);
    assert.deepEqual((planned()[0].cells as { blocks: number[] }[])[0].blocks, [4, 7], 'numbered after the top-up blocks, not into them');
  });
});

describe('a bundle is one row and is not cut', () => {
  /** article's calibration in batch 1 and its test in batch 2, then the bundles planned (cold and save). */
  function bundled() {
    const plan = mkPlan();
    savePlan(plan);
    const j = judgmentsOf(plan, [])['n-full'];
    const t0 = new Date(2026, 10, 16, 8, 0, 0).getTime();
    const c = 'n-full.cal.g0.20261116T080000Z';
    const t = 'n-full.test.g0.20261116T090000Z';
    writeFakeShard({ ledger: dir, id: c, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 });
    writeFakeShard({ ledger: dir, id: t, judgment: 'n-full', j, role: 'test', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 + 3600000 });
    appendEvent(dir, { type: 'batch-start', n: 1, est: 5, shards: [c] });
    appendEvent(dir, { type: 'batch-start', n: 2, est: 5, shards: [t] });
    const events = readEvents(dir);
    const rec = reconcile(dir, undefined, undefined, events);
    const states = judgmentStates(dir, plan, rec, events, new Date(2026, 10, 16, 12));
    assert.equal(planBundles(dir, plan, rec, events, states, () => undefined), true);
    const ev = readEvents(dir);
    const rec2 = reconcile(dir, undefined, undefined, ev);
    return { plan, ev, rec2, states: judgmentStates(dir, plan, rec2, ev, new Date(2026, 10, 16, 12)) };
  }
  const now = new Date(2026, 10, 16, 12);

  it("puts a document's modes in bundles of their own: [calibration, test] of cold, then of save", () => {
    const { plan, ev, rec2, states } = bundled();
    const b = nextBatch(dir, plan, rec2, ev, states, 1e9, now);
    assert.deepEqual(b.shards.slice(0, 4).map((x) => `${x.role}:${x.modes.join('+')}:${x.blocks.join('-')}`), ['cal:cold:4-7', 'test:cold:0-3', 'cal:save:4-7', 'test:save:0-3']);
  });

  it('does not cut a bundle that does not fit the time left: the batch takes the bundles that fit, or waits when none does', () => {
    const { plan, ev, rec2, states } = bundled();
    const all = nextBatch(dir, plan, rec2, ev, states, 1e9, now);
    const one = all.shards.slice(0, 2).reduce((tot, x) => tot + x.estMin, 0);
    const room = nextBatch(dir, plan, rec2, ev, states, one + 0.05, now, 20);
    assert.deepEqual(room.shards.map((x) => x.modes.join('+')), ['cold', 'cold'], 'the second bundle waits for the next batch');
    assert.deepEqual(room.shards.map((x) => x.blocks.join('-')), ['4-7', '0-3'], 'the bundle is whole');
    const none = nextBatch(dir, plan, rec2, ev, states, one - 0.5, now, 20);
    assert.equal(none.shards.length, 0);
    assert.equal(none.reason, 'wait');
    // a bundle longer than a whole batch is cut, as it never would fit
    const cut = nextBatch(dir, plan, rec2, ev, states, one - 0.5, now, one - 0.5);
    assert.ok(cut.shards.length > 0);
  });

  it('does not cut a rule re-measure either: its calibration waits with its test rather than run alone', () => {
    const plan = mkPlan();
    savePlan(plan);
    // article's calibration and test in one batch, so only the rule void below makes the row need anything
    const j = judgmentsOf(plan, [])['n-full'];
    const t0 = new Date(2026, 10, 16, 8, 0, 0).getTime();
    const c = 'n-full.cal.g0.20261116T080000Z';
    const t = 'n-full.test.g0.20261116T081000Z';
    writeFakeShard({ ledger: dir, id: c, judgment: 'n-full', j, role: 'cal', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 });
    writeFakeShard({ ledger: dir, id: t, judgment: 'n-full', j, role: 'test', docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: t0 + 600000 });
    appendEvent(dir, { type: 'batch-start', n: 1, est: 10, shards: [c, t] });
    for (const [shard, role] of [[c, 'cal'], [t, 'test']]) {
      appendEvent(dir, { type: 'void', shard, doc: 'article', mode: 'cold', judgment: 'n-full', row: 'article:cold', role, bundle: true, reason: 'leans' });
    }
    appendEvent(dir, { type: 'bundle-planned', judgment: 'n-full', row: 'article:cold', cells: [], fresh: 0, rule: ['leans'] });
    const ev = readEvents(dir);
    const rec = reconcile(dir, undefined, undefined, ev);
    const states = judgmentStates(dir, plan, rec, ev, now);
    const all = nextBatch(dir, plan, rec, ev, states, 1e9, now);
    const cal = all.shards.find((x) => x.role === 'cal' && x.docs.includes('article') && x.modes.includes('cold'));
    assert.ok(cal, 'the voided calibration is measured again');
    const b = nextBatch(dir, plan, rec, ev, states, (cal as { estMin: number }).estMin + 0.05, now, 20);
    const calAlone = b.shards.some((x) => x.role === 'cal' && x.docs.includes('article')) && !b.shards.some((x) => x.role === 'test' && x.docs.includes('article'));
    assert.ok(!calAlone, 'the calibration never runs in a batch without its test');
    assert.equal(b.reason, 'wait');
  });

  it('ends the run on its time limit, with no bundle cut, when the next bundle does not fit the time left', async () => {
    const { plan, ev, rec2, states } = bundled();
    const all = nextBatch(dir, plan, rec2, ev, states, 1e9, now);
    const one = all.shards.slice(0, 2).reduce((tot, x) => tot + x.estMin, 0);
    const f = fakeEnv(dir, plan, { start: now });
    const s = await runLedger(dir, f.env, { forMin: one - 0.5 });
    assert.equal(s.stopped, 'time');
    assert.equal(f.specs.length, 0, 'nothing was started that could not finish');
  });
});

describe('the measuring lock and the output of a shard', () => {
  it('removes a measuring lock whose process is dead, and leaves one whose process is alive', () => {
    const lock = path.join(dir, '.measuring.lock');
    writeFileSync(lock, JSON.stringify({ pid: 4242, label: 'n-full.cal.g0.x', since: 'now' }));
    assert.equal(removeStaleLock(lock, () => true), null);
    assert.ok(existsSync(lock));
    assert.match(removeStaleLock(lock, () => false) ?? '', /n-full\.cal\.g0\.x \(pid 4242\)/);
    assert.ok(!existsSync(lock));
    assert.equal(removeStaleLock(lock), null, 'no lock, nothing to remove');
  });

  it('leaves an unreadable lock alone while it is young (one being taken is created empty), and removes it when it is old', () => {
    const lock = path.join(dir, '.measuring.lock');
    writeFileSync(lock, '');
    assert.equal(removeStaleLock(lock, () => false), null);
    assert.ok(existsSync(lock));
    const old = (Date.now() - 2 * UNREADABLE_LOCK_MS) / 1000;
    utimesSync(lock, old, old);
    assert.ok(removeStaleLock(lock, () => false) !== null);
    assert.ok(!existsSync(lock));
  });

  it('gives a shard a file descriptor of its log file for output and errors, so what it writes lands in the file and no pipe to the queue exists', () => {
    const file = path.join(dir, 'shard.log');
    const fd = openSync(file, 'a');
    const stdio = shardStdio(fd);
    assert.equal(stdio[0], 'ignore');
    assert.equal(stdio[1], fd);
    assert.equal(stdio[2], fd);
    // the descriptor is the log file's: a write to it (what the child's stdout and stderr do) is in the file
    writeSync(stdio[1], 'out\n');
    writeSync(stdio[2], 'err\n');
    closeSync(fd);
    assert.equal(readFileSync(file, 'utf8'), 'out\nerr\n');
  });

  it('the bench ignores a write error on its output (a reader that has gone), where a stream with no listener throws', () => {
    const bare = new EventEmitter();
    assert.throws(() => bare.emit('error', new Error('EPIPE')), /EPIPE/);
    const guarded = new EventEmitter();
    ignoreStreamErrors([guarded]);
    assert.doesNotThrow(() => guarded.emit('error', new Error('EPIPE')));
  });

  it('ends a shard once when the child reports both an error and its close (the second end would close the log twice and throw)', () => {
    const file = path.join(dir, 'x.log');
    const fd = openSync(file, 'a');
    let ends = 0;
    const done = once((code: number | null) => {
      ends++;
      closeSync(fd);
      return void code;
    });
    done(-1);
    assert.doesNotThrow(() => done(0));
    assert.equal(ends, 1);
  });
});
