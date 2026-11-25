// The engine host's side of the next quick pass started early (src/engine-host/engine/core.ts; nextPass.ts), with a
// stand-in worker (test/fixtures/fake-early-worker.cjs) that plays the early run's side of the protocol: when an
// early run starts, which job takes it, what ends it, and the five states with their time limits. The engine fixtures
// (test/engine/nextPass.test.ts) check the same on the real engine, with every output compared byte for byte.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EngineCore, type LoadedEngine } from '../../src/engine-host/engine/core';
import type { CompileJob, CompileResult } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-early-worker.cjs');
const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tex = (preamble: string, body: string) => `${BS}documentclass{article}\n${preamble}\n${BS}begin{document}\n${body}\n${BS}end{document}\n`;

let nextId = 1;
function quick(main: string, text: string, extra: Partial<CompileJob> = {}): CompileJob {
  return { id: nextId++, main, files: [{ path: main, data: enc(text) }], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: true, prepareNext: { early: true }, ...extra };
}

function engine(): { engine: LoadedEngine; started: () => number } {
  const spawned = new SharedArrayBuffer(4);
  return { engine: { setup: { spawned } } as unknown as LoadedEngine, started: () => Atomics.load(new Int32Array(spawned), 0) };
}

async function until(what: string, ok: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    assert.ok(Date.now() - t0 < ms, `${what}: not within ${ms} ms`);
    await sleep(5);
  }
}

describe('engine core: the next quick pass started early, with a stand-in worker', function () {
  this.timeout(30000);
  let core: EngineCore | null = null;
  afterEach(() => {
    core?.dispose();
    core = null;
  });

  function make(clock?: () => Date, earlyMaxAgeMs?: number): EngineCore {
    core = new EngineCore(engine().engine, fakeWorker, true, EngineCore.KEPT_BYTES, { clock, earlyMaxAgeMs });
    return core;
  }
  const waiting = (c: EngineCore) => until('the early run waits', () => c.earlyStatus()?.state === 'waiting');

  it('after a quick pass that asks for it, an early run starts and waits; the next quick pass runs in it', async () => {
    const c = make();
    const r1 = await c.compile(quick('main.tex', tex('', 'One.')));
    assert.match(r1.log, /^normal/);
    assert.equal(r1.early?.used, false, 'no early run was there for the first pass');
    await waiting(c);
    const r2 = await c.compile(quick('main.tex', tex('', 'One two.')));
    assert.match(r2.log, /^early/);
    assert.equal(r2.early?.used, true);
    assert.ok((r2.early?.joinMs ?? Infinity) < 100, `the hand-over took ${r2.early?.joinMs} ms`);
    assert.ok((r2.early?.reachMs ?? 0) >= 0);
    // A new early run started after that pass too.
    await waiting(c);
  });

  it('no early run without prepareNext, or after a fixture-only field, or for a full pass', async () => {
    const c = make();
    for (const extra of [{ prepareNext: undefined }, { prepareNext: { preamble: true } }, { forceShellEscape: true }, { steps: [['pdflatex', 'main.tex']] }, { readBack: ['x'] }, { returnNewFiles: true }, { maxPasses: 4, bibtex: 'auto' as const }]) {
      await c.compile(quick('main.tex', tex('', 'One.'), extra));
      await sleep(80);
      assert.equal(c.earlyStatus(), null, JSON.stringify(extra));
    }
  });

  const discards: [string, (j: CompileJob) => CompileJob, RegExp][] = [
    ['a save (no prepareNext, all passes)', (j) => ({ ...j, prepareNext: undefined, maxPasses: 4, bibtex: 'auto' }), /does not ask|not a quick pass/],
    ['another document', (j) => ({ ...j, main: 'other.tex', files: [{ path: 'other.tex', data: j.files[0].data }] }), /another document/],
    ['the preamble changed', (j) => ({ ...j, files: [{ path: 'main.tex', data: enc(tex(`${BS}usepackage{x}`, 'One two.')) }] }), /the preamble changed/],
    ['a file added', (j) => ({ ...j, files: [...j.files, { path: 'fig.png', data: enc('x') }] }), /added, removed or renamed/],
    ['a carried state file more', (j) => ({ ...j, state: [{ path: 'main.toc', data: enc('') }] }), /added, removed or renamed/],
    ['a package folder file added', (j) => ({ ...j, texmfFiles: [{ path: 'tex/latex/a/a.sty', data: enc('') }] }), /added, removed or renamed/],
    ['SyncTeX off', (j) => ({ ...j, synctex: false }), /another engine, setting/],
    ['the engine changed', (j) => ({ ...j, engine: 'xelatex' }), /another engine/],
    ['an add-on added', (j) => ({ ...j, knownImages: ['extra@1#abc'] }), /data image/],
    ['shell escape forced', (j) => ({ ...j, forceShellEscape: true }), /fixture-only/],
  ];
  for (const [what, change, reason] of discards) {
    it(`the match in the host: ${what} throws the early run away, and the job runs in the standby worker`, async () => {
      const c = make();
      await c.compile(quick('main.tex', tex('', 'One.')));
      await waiting(c);
      const r = await c.compile(change(quick('main.tex', tex('', 'One two.'))));
      assert.match(r.log, /^normal/);
      assert.equal(r.early?.used, false);
      assert.match(r.early?.reason ?? '', reason);
      assert.ok(r.early?.discardMs !== undefined && r.early.discardMs < 1000, `discardMs ${r.early?.discardMs}`);
    });
  }

  // An early run still in its preamble is ended at once (a parked one is ended after the result, see below).
  describe('a slow-exiting early worker (the job does not wait for its exit)', () => {
    const terminate = Worker.prototype.terminate;
    let slowOnce = 0;
    beforeEach(() => {
      // The next terminate() call (the early run's, at the discard) takes `slowOnce` ms longer to resolve.
      Worker.prototype.terminate = function (this: Worker) {
        const wait = slowOnce;
        slowOnce = 0;
        const ended = terminate.call(this);
        return wait > 0 ? ended.then(async (code) => (await sleep(wait), code)) : ended;
      };
    });
    afterEach(() => {
      Worker.prototype.terminate = terminate;
    });

    it('the job is posted at once, and the result still carries discardMs once the exit has happened', async () => {
      const c = make();
      await c.compile(quick('slow.tex', tex('', 'A.')));
      await until('the early run is in its preamble', () => c.earlyStatus()?.state === 'preamble');
      slowOnce = 300;
      const t0 = Date.now();
      // The job takes 400 ms in the stand-in. Waiting for the exit first would make it 700 ms or more.
      const r = await c.compile(quick('jobslow.tex', tex('', 'B.')));
      const took = Date.now() - t0;
      assert.match(r.log, /^normal/);
      assert.equal(r.early?.used, false);
      const discardMs = r.early?.discardMs ?? 0;
      assert.ok(discardMs >= 290, `discardMs ${r.early?.discardMs}`);
      // Waiting for the exit before the job would take at least discardMs + 400.
      assert.ok(took < discardMs + 400, `the job was delayed by the early worker's exit: ${took} ms, discardMs ${discardMs}`);
    });

    it('the next compile still waits for the exit of the early worker', async () => {
      const c = make();
      await c.compile(quick('slow.tex', tex('', 'A.')));
      await until('the early run is in its preamble', () => c.earlyStatus()?.state === 'preamble');
      slowOnce = 400;
      // The discarding job ends at once (a stand-in); its result comes with the exit. A second job sent without waiting
      // for the first is posted only after the exit (stopping), so it cannot finish before the exit has happened.
      const t0 = Date.now();
      const first = c.compile(quick('b.tex', tex('', 'B.')));
      const second = c.compile(quick('b.tex', tex('', 'B two.')));
      const r2 = await second;
      assert.ok(Date.now() - t0 >= 390, `the next compile did not wait for the exit: ${Date.now() - t0} ms`);
      assert.match(r2.log, /^normal|^early|cancelled/);
      await first;
    });

    // Not a guard against a race: a compile in that gap waits for the same exit before it is sent, so the old order
    // was safe too. It shows the order end to end.
    it('a compile that arrives while a result waits for the exit runs after it, and an early run follows', async () => {
      const c = make();
      await c.compile(quick('slow.tex', tex('', 'A.')));
      await until('the early run is in its preamble', () => c.earlyStatus()?.state === 'preamble');
      slowOnce = 300;
      const first = c.compile(quick('b.tex', tex('', 'B.')));
      await sleep(60); // the first job has ended; its result waits for the exit
      const second = await c.compile(quick('b.tex', tex('', 'B two.')));
      assert.match(second.log, /^(normal|early)/);
      await first;
      await waiting(c);
      // One early run, for the newest pass.
      assert.equal(c.earlyStatus()?.state, 'waiting');
    });

    it('a job that ends before the exit waits for it, so discardMs is never missing', async () => {
      const c = make();
      await c.compile(quick('slow.tex', tex('', 'A.')));
      await until('the early run is in its preamble', () => c.earlyStatus()?.state === 'preamble');
      slowOnce = 300;
      const r = await c.compile(quick('b.tex', tex('', 'B.')));
      assert.match(r.log, /^normal/);
      assert.ok((r.early?.discardMs ?? 0) >= 290, `discardMs ${r.early?.discardMs}`);
    });
  });

  describe('the teardown of a discarded early worker', () => {
    const terminate = Worker.prototype.terminate;
    let ends: Array<{ id: number; at: number }> = [];
    const ended = () => new Set(ends.map((e) => e.id)).size;
    beforeEach(() => {
      ends = [];
      Worker.prototype.terminate = function (this: Worker) {
        ends.push({ id: this.threadId, at: Date.now() });
        return terminate.call(this);
      };
    });
    afterEach(() => {
      Worker.prototype.terminate = terminate;
    });
    const quiet = () => sleep(150);
    // The thread of the parked early worker (the engine host's private early run), read before the job arrives.
    const parkedId = (c: unknown) => (c as { early: { worker: Worker } }).early.worker.threadId;
    const endsOf = (id: number) => ends.filter((e) => e.id === id);

    it('a parked early worker is discarded at once but ended only after the job result has been delivered', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      ends = [];
      const parked = parkedId(c);
      const t0 = Date.now();
      const pending = c.compile(quick('jobslow.tex', tex('', 'B.')));
      await sleep(250); // the stand-in job takes 400 ms
      assert.deepEqual(ends, [], 'a worker was ended while the job ran');
      assert.equal(c.earlyStatus()?.state === 'waiting', false, 'the discarded run still counts as an early run');
      const r = await pending;
      const resultAt = Date.now();
      assert.match(r.log, /^normal/);
      assert.equal(r.early?.used, false);
      assert.ok((r.early?.discardMs ?? 99999) < 100, `discardMs ${r.early?.discardMs}`);
      assert.ok(resultAt - t0 < 600, 'the result was held back');
      await until('the early worker is ended', () => endsOf(parked).length >= 1);
      await quiet();
      assert.equal(ends.length, 2, 'the job worker and the early worker, once each');
      assert.equal(ended(), 2, 'a worker was terminated twice');
      assert.equal(endsOf(parked).length, 1, 'the parked worker was not ended exactly once');
      assert.ok(endsOf(parked)[0].at >= resultAt, 'the parked worker was ended before the caller had the result');
    });

    it('a parked early worker ended after a job result does not block the next compile or early run', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      await c.compile(quick('b.tex', tex('', 'B.')));
      const next = await c.compile(quick('b.tex', tex('', 'B two.')));
      assert.match(next.log, /^(normal|early)/);
      await waiting(c);
    });

    it('an early worker still in its preamble is ended at once', async () => {
      const c = make();
      await c.compile(quick('slow.tex', tex('', 'A.')));
      await until('the early run is in its preamble', () => c.earlyStatus()?.state === 'preamble');
      ends = [];
      const pending = c.compile(quick('jobslow.tex', tex('', 'B.')));
      await sleep(150);
      assert.equal(ends.length, 1, 'the running early worker was not ended at once');
      const r = await pending;
      assert.equal(r.early?.used, false);
      assert.equal(typeof r.early?.discardMs, 'number');
      await quiet();
      assert.equal(ended(), ends.length, 'a worker was terminated twice');
    });

    it('the deferred end still happens when the job is cancelled', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      ends = [];
      const parked = parkedId(c);
      const job = quick('hang.tex', tex('', 'B.'));
      const pending = c.compile(job);
      await sleep(150);
      assert.deepEqual(ends, [], 'a worker was ended while the job ran');
      assert.equal(c.cancel(job.id), true);
      const r = await pending;
      assert.equal(r.error, 'cancelled');
      await until('the parked worker is ended', () => endsOf(parked).length >= 1);
      await quiet();
      assert.equal(ended(), ends.length, 'a worker was terminated twice');
    });

    it('the deferred end still happens on dispose', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      ends = [];
      const parked = parkedId(c);
      const pending = c.compile(quick('hang.tex', tex('', 'B.')));
      await sleep(150);
      assert.deepEqual(ends, [], 'a worker was ended while the job ran');
      c.dispose();
      await pending;
      await until('the parked worker is ended', () => endsOf(parked).length >= 1);
      await quiet();
      assert.equal(ended(), ends.length, 'a worker was terminated twice');
    });

    it('a second job that arrives while the first runs cancels it and ends the parked worker once', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      ends = [];
      const parked = parkedId(c);
      const first = c.compile(quick('hang.tex', tex('', 'B.')));
      await sleep(100);
      const second = await c.compile(quick('b.tex', tex('', 'C.')));
      assert.match(second.log, /^(normal|early)/);
      assert.equal((await first).error, 'cancelled');
      await quiet();
      assert.equal(ended(), ends.length, 'a worker was terminated twice');
      assert.equal(endsOf(parked).length, 1, 'the parked worker was not ended exactly once');
    });

    it('a parked early worker that exits by itself while its end is deferred breaks nothing', async () => {
      const c = make();
      await c.compile(quick('a.tex', tex('', 'A.')));
      await waiting(c);
      ends = [];
      const worker = (c as unknown as { early: { worker: Worker } }).early.worker;
      const pending = c.compile(quick('jobslow.tex', tex('', 'B.')));
      await sleep(100);
      await worker.terminate(); // the parked worker dies on its own while its teardown is deferred
      const r = await pending;
      assert.match(r.log, /^normal/);
      await quiet();
      const next = await c.compile(quick('b.tex', tex('', 'B two.')));
      assert.match(next.log, /^(normal|early)/);
      await waiting(c);
      c.dispose();
      await (c as unknown as { stopping: Promise<void> }).stopping;
    });
  });

  it('the next early run starts after the quick pass has settled, not inside its result', async () => {
    const c = make();
    const r = await c.compile(quick('main.tex', tex('', 'One.')));
    assert.equal(r.early?.used, false);
    // The await resumes before setImmediate fires: the start is still pending, and no early worker exists yet.
    assert.notEqual((c as unknown as { pendingEarly: unknown }).pendingEarly, null, 'the early start ran inside the result');
    await waiting(c);
    assert.equal((c as unknown as { pendingEarly: unknown }).pendingEarly, null);
  });

  it('state 2, waiting: ended by the cancel word and terminate() when another job comes; one early run at a time', async () => {
    const c = make();
    await c.compile(quick('a.tex', tex('', 'A.')));
    await waiting(c);
    const r = await c.compile(quick('b.tex', tex('', 'B.')));
    assert.match(r.early?.reason ?? '', /another document/);
    // b's own early run now waits; a's is gone.
    await waiting(c);
    const r2 = await c.compile(quick('b.tex', tex('', 'B two.')));
    assert.equal(r2.early?.used, true);
  });

  it('state 3, ended before the wait: the host ends the worker, and that preamble gets no early run again', async () => {
    const c = make();
    await c.compile(quick('end.tex', tex('', 'One.')));
    await until('the early run ends', () => c.earlyStatus() === null);
    const r = await c.compile(quick('end.tex', tex('', 'One two.')));
    assert.equal(r.early?.used, false);
    assert.equal(c.earlyStatus(), null, 'an early run started again for a preamble that ended before the wait');
    // Another preamble of the same document may have one (it starts as the pass settles).
    await c.compile(quick('end.tex', tex(`${BS}usepackage{y}`, 'One two.')));
    assert.notEqual(c.earlyStatus(), null);
  });

  it('a barred preamble gets early runs again when the installed data sets change (an add-on with the missing package)', async () => {
    const c = make();
    await c.compile(quick('end.tex', tex('', 'One.')));
    await until('the early run ends', () => c.earlyStatus() === null);
    await c.compile(quick('end.tex', tex('', 'One two.')));
    assert.equal(c.earlyStatus(), null, 'barred');
    await c.compile(quick('end.tex', tex('', 'One two three.'), { knownImages: ['extra@1#abc'] }));
    assert.notEqual(c.earlyStatus(), null, 'the new add-on lifts the bar');
  });

  it('the budget counts from TeX\'s start: a worker that is slow to start is not taken for a loop', async () => {
    const c = make();
    // TeX starts 2.5 s after the run (past the 2 s budget) and reaches the wait at once.
    await c.compile(quick('slowstart.tex', tex('', 'One.')));
    await until('the early run waits', () => c.earlyStatus()?.state === 'waiting', 6000);
    const r = await c.compile(quick('slowstart.tex', tex('', 'One two.')));
    assert.equal(r.early?.used, true, r.early?.reason);
  });

  it('the age limit ends a waiting early run by itself, and starts nothing', async () => {
    const c = make(undefined, 300);
    await c.compile(quick('main.tex', tex('', 'One.')));
    await waiting(c);
    await until('the age limit ends it', () => c.earlyStatus() === null, 2000);
    await sleep(300);
    assert.equal(c.earlyStatus(), null, 'a new early run started without a job');
    const r = await c.compile(quick('main.tex', tex('', 'One two.')));
    assert.match(r.early?.reason ?? '', /no early run was there/);
  });

  for (const [what, main] of [
    ['posts a result before its wake (a failed start)', 'failpost.tex'],
    ['says it ended before its wake', 'failnotice.tex'],
  ] as const) {
    it(`a run that ${what}, with a job handed over: the job runs in the standby worker, with its own id`, async () => {
      const c = make();
      await c.compile(quick(main, tex('', 'One.')));
      // At once, while the run starts: the job is handed over (its limit is 1.5 times 220 ms).
      const job = quick(main, tex('', 'One two.'));
      const r = await c.compile(job);
      assert.equal(r.id, job.id);
      assert.match(r.log, /^normal/);
      assert.equal(r.early?.used, false);
      assert.match(r.early?.reason ?? '', /answered before its wake|could not start/);
    });
  }

  it('the hand-over names only the files that are not the arrays the run mounted', async () => {
    const c = make();
    const fig = { path: 'fig.png', data: enc('a figure') };
    const first = quick('main.tex', tex('', 'One.'), { project: { key: 'K', base: null, version: 1, removed: [] } });
    first.files.push(fig);
    await c.compile(first);
    await waiting(c);
    const next = quick('main.tex', tex('', 'One two.'), { project: { key: 'K', base: 1, version: 2, removed: [] } });
    const r = await c.compile(next);
    assert.equal(r.early?.used, true, r.early?.reason);
    assert.match(r.log, /; changed main\.tex$/, 'fig.png did not change and is not written at the wake');
  });

  it('state 4, looping: the host ends it at its budget (3 times the last TeX time, at least 2 s), and no early run again for that preamble', async () => {
    const c = make();
    await c.compile(quick('loop.tex', tex('', 'One.')));
    assert.match(c.earlyStatus()?.state ?? 'none', /starting|preamble/);
    await sleep(1500);
    assert.notEqual(c.earlyStatus(), null, 'ended before its 2 s budget');
    await until('the budget ends the early run', () => c.earlyStatus() === null, 3000);
    await c.compile(quick('loop.tex', tex('', 'One two.')));
    await sleep(100);
    assert.equal(c.earlyStatus(), null);
  });

  it('state 1, still in the preamble: a matching job is handed over, and taken when the run reaches the wait in time', async () => {
    const c = make();
    // The first pass gives the document a TeX time of 200 ms and a worker start of 20 ms: the limit is 1.5 times 220 ms.
    await c.compile(quick('medium.tex', tex('', 'One.')));
    const r = await c.compile(quick('medium.tex', tex('', 'One two.')));
    assert.equal(r.early?.used, true, r.early?.reason);
    assert.ok((r.early?.joinMs ?? 0) > 0, 'the job waited for the run to reach the wait');
  });

  it('state 1 on a slowed run: the job goes to the standby worker at 1.5 times the last time to the wait', async () => {
    const c = make();
    await c.compile(quick('slow.tex', tex('', 'One.')));
    const t0 = performance.now();
    const r = await c.compile(quick('slow.tex', tex('', 'One two.')));
    const ms = performance.now() - t0;
    assert.match(r.log, /^normal/);
    assert.equal(r.early?.used, false);
    assert.match(r.early?.reason ?? '', /slower than usual/);
    // The limit is 1.5 times (200 + 20) ms = 330 ms from the run's start; the run would take 600 ms.
    assert.ok(ms < 590, `the job waited ${Math.round(ms)} ms`);
    assert.ok((r.early?.joinMs ?? 0) >= 200, `the job went to the standby worker after ${r.early?.joinMs} ms`);
    // The run is not barred: its preamble was only slow.
    await until('a new early run', () => c.earlyStatus() !== null);
  });

  it('state 5, too old: a job more than 5 minutes after the early run started, or on another day, runs in the standby worker', async () => {
    let now = new Date(2026, 10, 2, 12, 0, 0).getTime();
    const c = make(() => new Date(now));
    await c.compile(quick('main.tex', tex('', 'One.')));
    await waiting(c);
    now += 5 * 60 * 1000 + 1;
    const r = await c.compile(quick('main.tex', tex('', 'One two.')));
    assert.match(r.early?.reason ?? '', /too old/);
    await waiting(c);
    now = new Date(2026, 10, 2, 23, 59, 30).getTime();
    await c.compile(quick('main.tex', tex('', 'One two three.')));
    await waiting(c);
    now += 60 * 1000; // a minute later: another day
    const r2 = await c.compile(quick('main.tex', tex('', 'One two three four.')));
    assert.match(r2.early?.reason ?? '', /too old/);
  });

  it('a difference the worker finds at the wake sends the job to the standby worker; a cause that repeats bars the preamble', async () => {
    const c = make();
    await c.compile(quick('writes.tex', tex('', 'One.')));
    await waiting(c);
    const r = await c.compile(quick('writes.tex', tex('', 'One two.')));
    assert.match(r.log, /^normal/);
    assert.equal(r.early?.used, false);
    assert.match(r.early?.reason ?? '', /wrote main\.toc/);
    await sleep(100);
    assert.equal(c.earlyStatus(), null, 'the preamble writes a carried file every time: no early run again');
  });

  it('a cancel of a job handed to the early run ends it, and the next compile runs', async () => {
    const c = make();
    await c.compile(quick('slow.tex', tex('', 'One.')));
    // A second pass gives the document its time to the wait (600 ms), so a job in the preamble is handed over.
    await c.compile(quick('slow.tex', tex('', 'One two.')));
    await waiting(c);
    await c.compile(quick('slow.tex', tex('', 'One two three.')));
    const pending = c.compile(quick('slow.tex', tex('', 'One two three four.')));
    await sleep(50);
    assert.equal(c.cancel(), true);
    const r: CompileResult = await pending;
    assert.equal(r.error, 'cancelled');
    const next = await c.compile(quick('other.tex', tex('', 'Other.')));
    assert.ok(next.ok);
  });

  it('dropProject ends the early run of that project; dispose ends it too', async () => {
    const c = make();
    const project = { key: 'P', base: null, version: 1, removed: [] };
    await c.compile(quick('main.tex', tex('', 'One.'), { project }));
    await waiting(c);
    c.dropProject('P');
    assert.equal(c.earlyStatus(), null);
    await c.compile(quick('main.tex', tex('', 'One.')));
    await waiting(c);
    c.dispose();
    assert.equal(c.earlyStatus(), null);
  });

  it("the speed probe's early=off starts no early run, for host A of the paired measurement", async () => {
    const corePath = require.resolve('../../src/engine-host/engine/core');
    const probePath = require.resolve('../../src/engine-host/engine/speedProbe');
    const saved = { probe: process.env.LIVEMD2TEX_SPEED_PROBE, early: process.env.LIVEMD2TEX_SPEED_EARLY };
    let Off: typeof EngineCore;
    try {
      process.env.LIVEMD2TEX_SPEED_PROBE = '1';
      process.env.LIVEMD2TEX_SPEED_EARLY = 'off';
      delete require.cache[corePath];
      delete require.cache[probePath];
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the probe reads its switches when it loads
      Off = (require(corePath) as typeof import('../../src/engine-host/engine/core')).EngineCore;
    } finally {
      for (const [k, v] of [['LIVEMD2TEX_SPEED_PROBE', saved.probe], ['LIVEMD2TEX_SPEED_EARLY', saved.early]] as const) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      delete require.cache[corePath];
      delete require.cache[probePath];
    }
    const c = new Off(engine().engine, fakeWorker, true);
    core = c;
    await c.compile(quick('main.tex', tex('', 'One.')));
    await sleep(100);
    assert.equal(c.earlyStatus(), null);
  });
});
