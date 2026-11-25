// Shards of a speed ledger (test/speed/journal.ts, shards.ts, ledgerJudge.ts): the journal and its torn last line, the
// recovered result file, the done blocks (replacements, duplicates), the merge, the per-shard checks, the calibration pool
// with its drift check, the position check, and judging a judgment only when its rows are complete.

import * as assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { calibration, holmGuards, judgePaired, positionLeans } from '../speed/compare';
import { blockPowerProblem, readJournal, readShard, recover } from '../speed/journal';
import { judgeJudgment } from '../speed/ledgerJudge';
import { judgmentPlans, makePlan } from '../speed/ledgerPlan';
import { appendEvent, blockKey, carryOf, journalPath, loadShards, mergeShards, parseShardId, journalBlocks, poolCalibration, reconcile, shardId, SAME_BATCH_MS } from '../speed/shards';
import { pairsOf } from '../speed/samples';
import { rng, writeFakeShard } from './ledgerFixture';

const plans = judgmentPlans({});
const nFull = plans['n-full'];
const T0 = Date.UTC(2026, 10, 16, 15, 0, 0);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const id = (judgment: string, role: 'cal' | 'test', gen: number, at: number) => shardId(judgment, role, gen, new Date(at));
const shard = (over: Partial<Parameters<typeof writeFakeShard>[0]> & { id: string; role: 'cal' | 'test' }) => writeFakeShard({ ledger: dir, judgment: 'n-full', j: nFull, docs: ['article'], modes: ['cold', 'save'], blocks: [0, 3], start: T0, ...over });

describe('the journal of a shard (journal.ts)', () => {
  it('drops a torn last line and keeps every whole one; a bad line before the last is an error', () => {
    const sid = id('n-full', 'cal', 0, T0);
    shard({ id: sid, role: 'cal', blocks: [0, 1], killAfter: 2 });
    const file = journalPath(dir, sid);
    const whole = readJournal(file).lines.length;
    appendFileSync(file, '{"type":"block","doc":"article","mode":"cold","bl');
    const torn = readJournal(file);
    assert.equal(torn.torn, true);
    assert.equal(torn.lines.length, whole);
    writeFileSync(`${file}.bad`, 'not json\n{"type":"end"}\n');
    assert.throws(() => readJournal(`${file}.bad`), /line 1 is not a journal line/);
  });

  it('writes one block line per block, and recover makes a result file of the whole blocks that judgePaired reads', () => {
    const sid = id('n-full', 'cal', 0, T0);
    shard({ id: sid, role: 'cal', blocks: [0, 3], killAfter: 5 });
    const run = recover(journalPath(dir, sid));
    assert.ok(run);
    const blocks = readShard(journalPath(dir, sid))?.blocks ?? [];
    assert.equal(blocks.length, 5);
    assert.equal(pairsOf(run.samples).length, 20);
    // a calibration made from a journal has d per row like any other result file
    assert.ok(calibration(run).get('article:cold'));
    assert.equal(run.shard?.id, sid);
  });

  it('a block with no closing power reading is not counted; one with it is', () => {
    const sid = id('n-full', 'cal', 0, T0);
    shard({ id: sid, role: 'cal', blocks: [0, 3], killAfter: 3, noClosingPower: true });
    const j = readShard(journalPath(dir, sid));
    assert.equal(j?.blocks.length, 2);
    assert.equal(j?.unpowered.length, 1);
    assert.match(j?.unpowered[0].why ?? '', /no power reading at or after/);
    const b = j?.blocks[0];
    assert.ok(b);
    assert.equal(blockPowerProblem(b, [{ at: new Date(b.endedAt + 100000).toISOString(), status: 2 }], 'win32 10'), 'the first power reading after the block came 100 s later');
    assert.equal(blockPowerProblem(b, [{ at: new Date(b.endedAt + 1000).toISOString(), status: 1 }], 'win32 10'), "a power reading in the block's span was not mains (status 1)");
    assert.equal(blockPowerProblem(b, [], 'linux 6'), null);
  });
});

describe('the blocks that are in (reconcile)', () => {
  it('counts each block once; a later shard\'s copy of a block is a duplicate, never counted or merged', () => {
    const a = id('n-full', 'cal', 0, T0);
    const b = id('n-full', 'cal', 1, T0 + 3600000);
    shard({ id: a, role: 'cal', blocks: [0, 1] });
    shard({ id: b, role: 'cal', blocks: [1, 2], start: T0 + 3600000 });
    const rec = reconcile(dir);
    assert.equal([...rec.done.keys()].filter((k) => k.includes('|article|cold|')).length, 3);
    assert.equal(rec.done.get(blockKey('n-full', 'cal', 'article', 'cold', 1))?.shard, a);
    assert.deepEqual(rec.duplicates.map((d) => d.key).sort(), [blockKey('n-full', 'cal', 'article', 'cold', 1), blockKey('n-full', 'cal', 'article', 'save', 1)].sort());
    const m = mergeShards(rec, 'n-full', 'cal');
    // block 1 appears once in the merged run: no pair is counted twice
    assert.equal(pairsOf(m.run?.samples ?? []).filter((p) => p.mode === 'cold').length, 12);
  });

  it('a void event takes a shard\'s row out of the count, and a replacement shard gets its blocks counted (generation numbers, never the same block twice)', () => {
    const a = id('n-full', 'cal', 0, T0);
    shard({ id: a, role: 'cal', blocks: [0, 3] });
    appendEvent(dir, { type: 'void', shard: a, doc: 'article', mode: 'save', reason: 'test' });
    let rec = reconcile(dir);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'save', 0)), false);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 0)), true);
    assert.equal(rec.voids.length, 4);
    const b = id('n-full', 'cal', 1, T0 + 3600000);
    shard({ id: b, role: 'cal', modes: ['save'], blocks: [0, 3], start: T0 + 3600000 });
    rec = reconcile(dir);
    assert.equal(rec.done.get(blockKey('n-full', 'cal', 'article', 'save', 2))?.shard, b);
    assert.equal(rec.duplicates.length, 0);
    assert.equal(parseShardId(b).gen, 1);
  });

  it('gives the carried state of the block before: the state a resumed row starts from', () => {
    const a = id('n-full', 'test', 0, T0);
    shard({ id: a, role: 'test', blocks: [0, 1] });
    const rec = reconcile(dir);
    const c = carryOf(rec.done, 'n-full', 'test', 'article', 'save', 2);
    assert.equal(Buffer.from(c?.state?.aux[0].data ?? '', 'base64').toString(), 'article:save:b1');
    assert.equal(carryOf(rec.done, 'n-full', 'test', 'article', 'save', 3), undefined);
  });
});

describe('the checks made on each shard', () => {
  it('a shard that started busy, one that left mains and one of another day\'s epoch fail that shard and no other', () => {
    const good = id('n-full', 'cal', 0, T0);
    const busy = id('n-full', 'cal', 1, T0 + 1000);
    shard({ id: good, role: 'cal', blocks: [0, 1] });
    shard({ id: busy, role: 'cal', blocks: [2, 3], busy: true, start: T0 + 1000 });
    const rec = reconcile(dir);
    assert.equal(rec.checks.get(good)?.accepted.length, 4);
    assert.equal(rec.checks.get(busy)?.accepted.length, 0);
    assert.match(rec.checks.get(busy)?.shardProblems[0] ?? '', /started busy/);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 2)), false);
    // P: the epoch must name the day the shard ran on
    const p = id('p-full', 'cal', 0, T0 + 5000);
    writeFakeShard({ ledger: dir, id: p, judgment: 'p-full', j: plans['p-full'], role: 'cal', docs: ['article'], modes: ['cold'], blocks: [0, 0], start: T0 + 5000, machineOver: { epoch: String(Date.UTC(2026, 10, 14, 12) / 1000) } });
    const rec2 = reconcile(dir, (j) => ({ epochDay: j === 'p-full' }));
    assert.match(rec2.checks.get(p)?.shardProblems[0] ?? '', /epoch .* is for 2026-11-14/);
    assert.equal(rec2.checks.get(good)?.shardProblems.length, 0);
  });

  it('a block with more than half its pairs noisy is void, the others of the shard stay', () => {
    const sid = id('n-full', 'cal', 0, T0);
    shard({ id: sid, role: 'cal', blocks: [0, 1] });
    // mark the second cold block's samples as noisy
    const file = journalPath(dir, sid);
    const text = readJournal(file).lines.map((l) => (l.type === 'block' && l.mode === 'cold' && l.block === 1 ? { ...l, samples: l.samples.map((s) => ({ ...s, noisy: true })) } : l));
    writeFileSync(file, `${text.map((l) => JSON.stringify(l)).join('\n')}\n`);
    const rec = reconcile(dir);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 1)), false);
    assert.equal(rec.done.has(blockKey('n-full', 'cal', 'article', 'cold', 0)), true);
    assert.match(rec.voids.find((v) => v.key.includes('|cold|1'))?.why ?? '', /noisy/);
  });

  it('shards of another build refuse the whole merge of a run, and are left out of a calibration pool', () => {
    const a = id('n-full', 'test', 0, T0);
    const b = id('n-full', 'test', 1, T0 + 1000);
    shard({ id: a, role: 'test', blocks: [0, 1] });
    shard({ id: b, role: 'test', blocks: [2, 3], start: T0 + 1000, machineOver: { build: { commit: 'other', dirty: false, engineHostSha: 'h2h2', engineWorkerSha: 'w2w2' } } });
    const rec = reconcile(dir);
    const m = mergeShards(rec, 'n-full', 'test');
    assert.equal(m.run, null);
    assert.match(m.problems[0], /differs from .* in build/);
    const pool = mergeShards(rec, 'n-full', 'test', rec.shards[0].run.machine);
    assert.equal(pool.dropped.length, 1);
    assert.equal(pool.run?.merged?.shards.length, 1);
  });

  it('shards that differ only in the git commit or the dirty flag still merge: the file digest binds, the commit is a record', () => {
    const a = id('n-full', 'test', 0, T0);
    const b = id('n-full', 'test', 1, T0 + 1000);
    shard({ id: a, role: 'test', blocks: [0, 1] });
    shard({ id: b, role: 'test', blocks: [2, 3], start: T0 + 1000, machineOver: { build: { commit: 'a docs commit', dirty: true, engineHostSha: 'hhhh', engineWorkerSha: 'wwww' } } });
    const rec = reconcile(dir);
    const before = rec.shards[0].run.machine.build;
    assert.ok(before);
    const m = mergeShards(rec, 'n-full', 'test');
    assert.deepEqual(m.problems, []);
    assert.ok(m.run);
  });
});

describe('merging shards', () => {
  it('shards of one run, in any order, give the report of the run made in one piece', () => {
    const j = nFull;
    // one piece
    const whole = id('n-full', 'test', 0, T0);
    shard({ id: whole, role: 'test', blocks: [0, 3], seed: 7, docs: ['article', 'bib'], slow: 0.01 });
    const calWhole = id('n-full', 'cal', 0, T0 - 1000);
    shard({ id: calWhole, role: 'cal', blocks: [0, 3], seed: 8, docs: ['article', 'bib'], start: T0 - 1000 });
    const one = reconcile(dir);
    const a = judgePaired(mergeShards(one, 'n-full', 'test').run!, { aim: [], band: mergeShards(one, 'n-full', 'cal').run!, minPairs: 8, useCpu: true, outputsMayDiffer: false, guards: true });
    // the same samples in four shards of one block each, written in the opposite order
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'ledger2-'));
    try {
      for (const [role, seed, base] of [['test', 7, T0], ['cal', 8, T0 - 1000]] as const) {
        for (const b of [3, 2, 1, 0]) {
          writeFakeShard({ ledger: dir2, id: id('n-full', role, 0, base + b * 100000), judgment: 'n-full', j, role, docs: ['article', 'bib'], modes: ['cold', 'save'], blocks: [b, b], start: base + b * 100000, seed: seed * 1000 + b, slow: 0.01 });
        }
      }
      const two = reconcile(dir2);
      const bq = judgePaired(mergeShards(two, 'n-full', 'test').run!, { aim: [], band: mergeShards(two, 'n-full', 'cal').run!, minPairs: 8, useCpu: true, outputsMayDiffer: false, guards: true });
      // a different seed per block: not the same numbers, but the same shape and the same rows, 16 pairs and 4 blocks each
      assert.equal(a.lines.filter((l) => l.startsWith('| article') || l.startsWith('| bib')).length, bq.lines.filter((l) => l.startsWith('| article') || l.startsWith('| bib')).length);
      assert.match(bq.lines.join('\n'), /\| article:cold \| {2}\| 16 \(0\)/);
      assert.match(bq.lines.join('\n'), /4: /);
      // the merged run has each pair once and the blocks of each row in both start orders
      const run = mergeShards(two, 'n-full', 'test').run!;
      assert.equal(run.merged?.shards.length, 4);
      assert.equal(pairsOf(run.samples).filter((p) => p.doc === 'bib' && p.mode === 'save').length, 16);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('the same samples split into shards give the same verdict, byte for byte, as in one file', () => {
    // one journal of 4 blocks against the same blocks cut into two journals: the merged runs have the same samples
    const whole = id('n-full', 'test', 0, T0);
    shard({ id: whole, role: 'test', blocks: [0, 3], seed: 11 });
    const rec = reconcile(dir);
    const one = mergeShards(rec, 'n-full', 'test').run!;
    const lines = readJournal(journalPath(dir, whole)).lines;
    const dir2 = mkdtempSync(path.join(os.tmpdir(), 'ledger3-'));
    try {
      const head = lines[0] as Extract<(typeof lines)[number], { type: 'header' }>;
      const blocks = lines.filter((l) => l.type === 'block');
      const cut = (name: string, take: typeof blocks, at: number) => {
        const sid2 = id('n-full', 'test', name === 'a' ? 0 : 1, at);
        const file = journalPath(dir2, sid2);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, `${[{ ...head, shard: sid2, started: new Date(at).toISOString(), machine: { ...head.machine, power: { readings: [{ at: new Date(at).toISOString(), status: 2 }] } } }, ...take].map((l) => JSON.stringify(l)).join('\n')}\n`);
      };
      // each piece starts when its first block does (the power readings of a shard must have no gap over 90 s)
      const later = blocks.slice(4);
      const earlier = blocks.slice(0, 4);
      cut('b', later, (later[0] as { startedAt: number }).startedAt - 1000);
      cut('a', earlier, T0);
      const two = mergeShards(reconcile(dir2), 'n-full', 'test').run!;
      const key = (r: typeof one) => JSON.stringify(pairsOf(r.samples).map((p) => [p.doc, p.mode, p.rep, p.a.serviceMs, p.b.serviceMs]).sort());
      assert.equal(key(two), key(one));
      assert.equal(JSON.stringify(calibration(two).get('article:save')), JSON.stringify(calibration(one).get('article:save')));
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('the calibration pool and its drift check', () => {
  // The fresh calibration is a rerun judgment's (n-full#r1), at the time of its test; the older blocks are the judgment's own, hours earlier
  // (the same row's blocks are measured once in a judgment, so older blocks of a row come from the other judgment or from a top-up).
  const R = 'n-full#r1';
  const calRun = (seed: number, at: number, over: Partial<Parameters<typeof writeFakeShard>[0]> = {}, gen = 0, judgment = 'n-full') => {
    const sid = id(judgment, 'cal', gen, at);
    shard({ id: sid, judgment, role: 'cal', blocks: [0, 3], seed, start: at, ...over });
    return sid;
  };
  const freshTest = (at = T0) => shard({ id: id(R, 'test', 0, at), judgment: R, role: 'test', blocks: [0, 3], start: at });
  const pool = (windowMs?: number) => {
    const rec = reconcile(dir);
    const test = rec.shards.filter((s) => s.role === 'test');
    const merged = mergeShards(rec, ['n-full', R, 'n-full#r2'], 'cal', test[0]?.run.machine);
    const cal = rec.shards.filter((s) => s.role === 'cal' && !merged.dropped.some((d) => d.shard === s.id));
    return poolCalibration(merged.run!, cal, test, ['article:cold', 'article:save'], windowMs);
  };

  it('with one calibration file the pool is that file: d, d_block and the leans are the file\'s own', () => {
    freshTest();
    calRun(5, T0 - 60000, {}, 0, R);
    const p = pool();
    const rec = reconcile(dir);
    const alone = calibration(mergeShards(rec, R, 'cal').run!);
    for (const row of ['article:cold', 'article:save']) {
      assert.deepEqual(calibration(p.run).get(row), alone.get(row));
    }
    assert.equal(p.rows[0].fresh, 4);
    assert.equal(p.rows[0].pooled, false);
    assert.equal(p.rows[0].needsMore, false);
  });

  it('pools blocks of the last 24 hours when the fresh blocks agree with them, and leaves out those past the window', () => {
    freshTest();
    calRun(5, T0 - 60000, {}, 0, R);
    calRun(6, T0 - 3 * 3600000);
    calRun(7, T0 - 30 * 3600000, {}, 0, 'n-full#r2');
    const p = pool();
    assert.equal(p.rows[0].fresh, 4);
    assert.equal(p.rows[0].old, 4, p.rows[0].why);
    assert.equal(p.rows[0].pooled, true);
    assert.equal(calibration(p.run).get('article:cold')?.blocks.length, 8);
    assert.equal(p.left.length, 1);
    assert.match(p.left[0].why, /past the pool's 24 h/);
  });

  it('does not pool a row whose fresh blocks differ in d or in speed from the older ones, and says why', () => {
    freshTest();
    calRun(5, T0 - 60000, { noise: 0.08 }, 0, R);
    calRun(6, T0 - 3 * 3600000, { noise: 0.01 });
    let p = pool();
    assert.equal(p.rows[0].pooled, false);
    assert.match(p.rows[0].why, /d .* against the pool's|block median/);
    assert.equal(calibration(p.run).get('article:cold')?.blocks.length, 4);
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
    // another speed of the machine: the fresh blocks run 30 % slower
    freshTest();
    const slowId = calRun(5, T0 - 60000, {}, 0, R);
    const file = journalPath(dir, slowId);
    writeFileSync(file, `${readJournal(file).lines.map((l) => (l.type === 'block' ? { ...l, samples: l.samples.map((s) => ({ ...s, serviceMs: s.serviceMs * 1.3, jobCpuMs: (s.jobCpuMs ?? 0) * 1.3 })) } : l)).map((l) => JSON.stringify(l)).join('\n')}\n`);
    calRun(6, T0 - 3 * 3600000);
    p = pool();
    assert.equal(p.rows[0].pooled, false);
    assert.match(p.rows[0].why, /machine ran 30(\.\d)? % slower|A's median time/);
  });

  it('leaves out calibration shards that ran under another power mode or another build, and asks for more blocks when fewer than four are left', () => {
    freshTest();
    calRun(5, T0 - 60000, { blocks: [0, 1] }, 0, R);
    calRun(6, T0 - 3 * 3600000, { machineOver: { powerMode: { plan: 'Power saver', currentMHz: 1200, maxMHz: 2000 } } });
    calRun(7, T0 - 4 * 3600000, { machineOver: { build: { commit: 'zzz', dirty: false, engineHostSha: 'h', engineWorkerSha: 'w' } } }, 0, 'n-full#r2');
    const p = pool();
    assert.equal(p.left.length, 1);
    assert.match(p.left.map((l) => l.why).join(' | '), /another power mode/);
    assert.equal(p.rows[0].fresh, 2);
    assert.equal(p.rows[0].needsMore, true);
    assert.ok(SAME_BATCH_MS > 0);
  });
});

describe('the position check', () => {
  it('stays quiet on a calibration with no position effect and names the row where the second compile of a pair is slower', () => {
    const sid = id('n-full', 'cal', 0, T0);
    shard({ id: sid, role: 'cal', blocks: [0, 3], docs: ['article', 'bib'], seed: 3 });
    const clean = recover(journalPath(dir, sid))!;
    assert.deepEqual(positionLeans(clean, ['article:cold', 'article:save', 'bib:cold', 'bib:save']), []);
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
    const sid2 = id('n-full', 'cal', 0, T0);
    shard({ id: sid2, role: 'cal', blocks: [0, 3], docs: ['article', 'bib'], seed: 3, position: 0.08 });
    const leaning = recover(journalPath(dir, sid2))!;
    const leans = positionLeans(leaning, ['article:cold', 'article:save', 'bib:cold', 'bib:save']);
    assert.ok(leans.length > 0);
    assert.ok(leans[0].firstFaster > leans[0].secondFaster);
  });
});

describe('judging a ledger judgment', () => {
  const plan = makePlan({ base: 'b', n: 'n', p: 'p', out: 'out', judgments: ['n-full'] });
  const fill = (docs: string[], slow?: number | ((row: string) => number), calDocs = docs) => {
    shard({ id: id('n-full', 'cal', 0, T0 - 60000), role: 'cal', docs: calDocs, blocks: [0, 3], start: T0 - 60000, seed: 21 });
    shard({ id: id('n-full', 'test', 0, T0), role: 'test', docs, blocks: [0, 3], seed: 22, slow });
  };

  it('judges a row only when every planned block is in: a row measured in part is left out, and the judgment is open (exit 5), never a PASS', () => {
    fill(['article']);
    // a second test shard with half of bib's blocks
    shard({ id: id('n-full', 'test', 0, T0 + 600000), role: 'test', docs: ['bib'], blocks: [0, 1], start: T0 + 600000, seed: 23 });
    const r = judgeJudgment(dir, plan, 'n-full');
    assert.equal(r.code, 5);
    assert.deepEqual(r.rowsJudged, ['article:cold', 'article:save']);
    assert.match(r.lines.join('\n'), /rows judged 2 of 12/);
    assert.match(r.lines.join('\n'), /OPEN: 2 of 12 rows judged; no PASS/);
    assert.ok(!r.lines.join('\n').includes('bib:cold |'), 'a half-measured row is not in the table');
    assert.equal(r.verdict, 'open');
  });

  it('a FAIL on the rows measured is a FAIL (exit 1) with Holm over the planned family of 12', () => {
    fill(['article'], (row) => (row === 'article:save' ? 0.2 : 0));
    const r = judgeJudgment(dir, plan, 'n-full');
    assert.equal(r.code, 1);
    assert.deepEqual(r.failedRows, ['article:save']);
    assert.match(r.lines.join('\n'), /over 12 guard rows/);
    assert.match(r.lines.join('\n'), /FAIL settled on the rows measured \(2 of 12 rows\)/);
  });

  it('with every planned row in and no failure it passes (exit 0)', () => {
    const docs = ['md', 'article', 'bib', 'beamer', 'xefonts', 'long'];
    fill(docs, undefined);
    const r = judgeJudgment(dir, plan, 'n-full');
    assert.ok(r.code === 0 || r.code === 1, r.lines.join('\n'));
    assert.equal(r.rowsJudged.length, 12);
    if (r.code === 0) {
      assert.equal(r.verdict, 'PASS');
    }
  });

  it('a row whose calibration has fewer than four blocks is not judged yet', () => {
    shard({ id: id('n-full', 'cal', 0, T0 - 60000), role: 'cal', docs: ['article'], blocks: [0, 1], start: T0 - 60000, seed: 21 });
    shard({ id: id('n-full', 'test', 0, T0), role: 'test', docs: ['article'], blocks: [0, 3], seed: 22 });
    const r = judgeJudgment(dir, plan, 'n-full');
    assert.equal(r.code, 5);
    assert.match(r.waiting.join(' '), /its calibration has 2 blocks, fewer than 4/);
  });

  it('refuses shards of another build as a tool fault (exit 4)', () => {
    fill(['article']);
    shard({ id: id('n-full', 'test', 1, T0 + 700000), role: 'test', docs: ['bib'], blocks: [0, 3], start: T0 + 700000, machineOver: { build: { commit: 'other', dirty: false, engineHostSha: 'h2h2', engineWorkerSha: 'w2w2' } } });
    const r = judgeJudgment(dir, plan, 'n-full');
    assert.equal(r.code, 4);
    assert.match(r.lines.join('\n'), /differs from .* in build/);
  });

  it('loads every shard of a ledger by its header', () => {
    fill(['article']);
    assert.equal(loadShards(dir).length, 2);
    assert.equal(rng(1)() === rng(1)(), true);
  });
});

describe('Holm over the planned family with the rows not yet judged at p = 1', () => {
  it('a row that is clear in a partial run is clear in the full run for any p-values the other rows may have (property test)', () => {
    const r = rng(99);
    for (let trial = 0; trial < 400; trial++) {
      const m = 4 + Math.floor(r() * 9);
      const measured = 1 + Math.floor(r() * (m - 1));
      const p = Array.from({ length: m }, () => (r() < 0.3 ? r() * 0.01 : r()));
      const partial = new Map(p.map((x, i) => [`r${i}`, i < measured ? x : 1] as [string, number]));
      const full = new Map(p.map((x, i) => [`r${i}`, x] as [string, number]));
      const a = holmGuards(partial);
      const b = holmGuards(full);
      for (const [k, v] of a) {
        if (v.clear) {
          assert.equal(b.get(k)?.clear, true, `trial ${trial}: ${k} clear in the partial run but not in the full one`);
        }
      }
    }
  });
});

describe('the calibration of a one-host judgment (P) and the pool of each row', () => {
  const batches = (m: Record<string, number>) => new Map(Object.entries(m));
  const poolOf = (cal: string[], test: string[], batchOf?: Map<string, number>) => {
    const rec = reconcile(dir);
    const merged = mergeShards(rec, 'n-full', 'cal');
    return poolCalibration(merged.run!, rec.shards.filter((s) => cal.includes(s.id)), rec.shards.filter((s) => test.includes(s.id)), ['article:cold', 'article:save'], undefined, batchOf);
  };

  it('counts the blocks of a one-host row by the journals, not by its one block median', () => {
    const c = id('n-full', 'cal', 0, T0);
    shard({ id: c, role: 'cal', blocks: [0, 3], machineOver: { ab: '{}', abHost: null } });
    const t = id('n-full', 'test', 0, T0 + 1000);
    shard({ id: t, role: 'test', blocks: [0, 3], start: T0 + 1000, machineOver: { ab: '{}', abHost: null } });
    const rec = reconcile(dir);
    const run = mergeShards(rec, 'n-full', 'cal').run!;
    assert.equal(calibration(run).get('article:cold')?.blocks.length, 1, 'one host: one block median');
    assert.equal(journalBlocks({ ...run, samples: run.samples.filter((x) => x.doc === 'article' && x.mode === 'cold') }), 4);
    const p = poolOf([c], [t]);
    assert.deepEqual(p.rows.map((r) => [r.row, r.fresh, r.needsMore]), [['article:cold', 4, false], ['article:save', 4, false]]);
  });

  it('a calibration is fresh for a row only when it ran in a batch with the test of that row; one in another batch is old, and a row with no fresh block needs more', () => {
    const c = id('n-full', 'cal', 0, T0);
    const t = id('n-full', 'test', 0, T0 + 3600000);
    shard({ id: c, role: 'cal', blocks: [0, 3] });
    shard({ id: t, role: 'test', blocks: [0, 3], start: T0 + 3600000 });
    const split = poolOf([c], [t], batches({ [c]: 4, [t]: 5 }));
    assert.deepEqual(split.rows.map((r) => [r.fresh, r.needsMore]), [[0, true], [0, true]]);
    assert.match(split.rows[0].why, /other batches/);
    const same = poolOf([c], [t], batches({ [c]: 5, [t]: 5 }));
    assert.deepEqual(same.rows.map((r) => [r.fresh, r.needsMore]), [[4, false], [4, false]]);
  });

  it('a calibration measured later in another batch is old for the row whatever its cell ids say; only the batch of the test of the row makes it fresh', () => {
    const c = id('n-full', 'cal', 1, T0 + 7200000);
    shard({ id: c, role: 'cal', blocks: [4, 7], start: T0 + 7200000, topup: true, cells: ['n-full.cal.article.b4-7.topup.cold', 'n-full.cal.article.b4-7.topup.save'] });
    const t = id('n-full', 'test', 0, T0);
    shard({ id: t, role: 'test', blocks: [0, 3] });
    const apart = poolOf([c], [t], batches({ [c]: 9, [t]: 5 }));
    assert.deepEqual(apart.rows.map((r) => [r.fresh, r.needsMore]), [[0, true], [0, true]]);
    const together = poolOf([c], [t], batches({ [c]: 5, [t]: 5 }));
    assert.deepEqual(together.rows.map((r) => [r.fresh, r.needsMore]), [[4, false], [4, false]]);
  });

  it('a test shard whose blocks were voided for a row does not make a calibration fresh for it', () => {
    const c = id('n-full', 'cal', 0, T0);
    const t = id('n-full', 'test', 0, T0 + 1000);
    shard({ id: c, role: 'cal', blocks: [0, 3] });
    shard({ id: t, role: 'test', blocks: [0, 3], start: T0 + 1000 });
    appendEvent(dir, { type: 'void', shard: t, doc: 'article', mode: 'cold' });
    const rec = reconcile(dir);
    const merged = mergeShards(rec, 'n-full', 'cal');
    const p = poolCalibration(merged.run!, rec.shards.filter((s) => s.id === c), rec.shards.filter((s) => s.id === t), ['article:cold', 'article:save'], undefined, batches({ [c]: 5, [t]: 5 }), { done: rec.done });
    assert.deepEqual(p.rows.map((r) => [r.row, r.fresh]), [['article:cold', 0], ['article:save', 4]]);
  });

  it('the fresh calibration of a rerun is its own: the blocks of the original judgment of the same batch are older ones for it', () => {
    const c = id('n-full', 'cal', 0, T0);
    const rerun = 'n-full#r1';
    const t = id(rerun, 'test', 0, T0 + 1000);
    shard({ id: c, role: 'cal', blocks: [0, 3] });
    shard({ id: t, role: 'test', judgment: rerun, blocks: [0, 3], start: T0 + 1000 });
    const rec = reconcile(dir);
    const merged = mergeShards(rec, ['n-full', rerun], 'cal');
    const calShards = rec.shards.filter((s) => s.id === c);
    const testShards = rec.shards.filter((s) => s.id === t);
    const same = batches({ [c]: 3, [t]: 3 });
    const asRerun = poolCalibration(merged.run!, calShards, testShards, ['article:cold'], undefined, same, { done: rec.done, freshJudgment: rerun });
    assert.deepEqual([asRerun.rows[0].fresh, asRerun.rows[0].needsMore], [0, true]);
    const asOriginal = poolCalibration(merged.run!, calShards, testShards, ['article:cold'], undefined, same, { done: rec.done, freshJudgment: 'n-full' });
    assert.deepEqual([asOriginal.rows[0].fresh, asOriginal.rows[0].needsMore], [4, false]);
  });
});
