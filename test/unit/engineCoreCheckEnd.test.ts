// The end of a cancelled preamble check's worker (src/engine-host/engine/core.ts, deferCheckEnd), with the stand-in
// worker of engineCoreEarly.test.ts. A compile cancels a running check; terminating its worker at once put the
// teardown on the timed job, so the end waits until the job's result has gone out. The worker is busy at a cancel, so
// the host first asks it to stop through a shared word (checkStop.ts) and terminates it at once only when it does not
// stop within a bound. The check here is one worker that the test starts through the engine host's own runOwn.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EngineCore, type LoadedEngine } from '../../src/engine-host/engine/core';
import type { CompileJob } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-early-worker.cjs');
const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tex = (body: string) => `${BS}documentclass{article}\n${BS}begin{document}\n${body}\n${BS}end{document}\n`;

let nextId = 1000;
function job(main: string, extra: Partial<CompileJob> = {}): CompileJob {
  return { id: nextId++, main, files: [{ path: main, data: enc(tex('x')) }], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: true, ...extra };
}

async function until(what: string, ok: () => boolean, ms = 10000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    assert.ok(Date.now() - t0 < ms, `${what}: not within ${ms} ms`);
    await sleep(5);
  }
}

type Own = { result: Promise<unknown>; cancel(): void };
interface Internals {
  runOwn(message: { job: CompileJob }, images: unknown[], clock: unknown): Own;
  preamble: { check: unknown };
  stopping: Promise<void>;
  checkStopBoundMs: number;
  checkStartBoundMs: number;
  checkEnd: { ackAt?: number; cancelledEpoch: number; stepEnded?: boolean; fellBack?: boolean; releasedAt?: number; exitedAt?: number } | null;
  withProjectFiles(job: CompileJob): CompileJob | null;
}

describe('engine core: the end of a cancelled preamble check worker', function () {
  this.timeout(30000);
  const terminate = Worker.prototype.terminate;
  const postMessage = Worker.prototype.postMessage;
  let ends: Array<{ id: number; at: number; seq: number }> = [];
  /** The order of events, not the clock: terminate() calls and the caller's receipt of a result count on one line. */
  let seq = 0;
  /** The check workers' stop words, as the host passed them, by worker (the message that carries `stop`). */
  let words: Array<{ id: number; word: Int32Array }> = [];
  let core: EngineCore | null = null;
  beforeEach(() => {
    ends = [];
    words = [];
    Worker.prototype.terminate = function (this: Worker) {
      ends.push({ id: this.threadId, at: Date.now(), seq: ++seq });
      return terminate.call(this);
    };
    Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
      const stop = (args[0] as { stop?: SharedArrayBuffer } | undefined)?.stop;
      if (stop) {
        words.push({ id: this.threadId, word: new Int32Array(stop) });
      }
      return postMessage.apply(this, args);
    };
  });
  afterEach(() => {
    core?.dispose();
    core = null;
    Worker.prototype.terminate = terminate;
    Worker.prototype.postMessage = postMessage;
  });

  function make(): EngineCore {
    const spawned = new SharedArrayBuffer(4);
    core = new EngineCore({ setup: { spawned } } as unknown as LoadedEngine, fakeWorker, true);
    // The tests of the older rules use a worker that never looks at the word (hang.tex): it must not be ended by the bound.
    (core as unknown as Internals).checkStopBoundMs = 60000;
    return core;
  }

  /** Starts a check worker on `main` and registers it as the running check, as preamble.ts's runCheck does. */
  function startCheck(c: EngineCore, main: string): Own {
    const inner = c as unknown as Internals;
    const own = inner.runOwn({ job: job(main) }, [], { realClock: true });
    const handle = { key: 'k', project: null as string | null, cancel: () => own.cancel(), done: Promise.resolve() };
    inner.preamble.check = handle;
    void own.result.then(() => {
      if (inner.preamble.check === handle) {
        inner.preamble.check = null;
      }
    });
    return own;
  }
  const quiet = () => sleep(150);
  const distinct = () => new Set(ends.map((e) => e.id)).size;

  it('is not terminated while the job runs, and is terminated once after the result', async () => {
    const c = make();
    await c.compile(job('a.tex')); // the first job: its worker and the standby are there
    startCheck(c, 'hang.tex');
    await sleep(100);
    ends = [];
    const pending = c.compile(job('jobslow.tex')); // the stand-in job takes 400 ms
    await sleep(250);
    assert.deepEqual(ends, [], 'a worker was ended while the job ran');
    const r = await pending;
    const resultSeq = ++seq;
    assert.match(r.log, /^normal/);
    await until('the check worker is ended', () => ends.length >= 2);
    await quiet();
    assert.equal(ends.length, 2, 'the job worker and the check worker, once each');
    assert.equal(distinct(), 2, 'a worker was terminated twice');
    // The job's own worker ends as the job settles, just before the result is handed on, however long the caller takes to
    // run its continuation (a busy machine). What must come after the result is the check's worker, whose end is held
    // back to the next turn of the event loop. Order is compared, not milliseconds.
    const checkId = words[words.length - 1].id;
    const checkEnd = (ends as Array<{ id: number; seq: number }>).find((e) => e.id === checkId);
    assert.ok(checkEnd, 'the check worker was not ended');
    assert.ok(checkEnd.seq > resultSeq, 'the check worker was ended before the caller had the result');
    // And the job's own worker, by design, ends as the job settles: before the result reaches the caller.
    const jobEnd = (ends as Array<{ id: number; seq: number }>).find((e) => e.id !== checkId);
    assert.ok(jobEnd && jobEnd.seq < resultSeq, 'the job worker was not ended before the result');
  });

  it('a check that finishes on its own is ended once, at once; a cancel after that ends nothing more', async () => {
    const c = make();
    await c.compile(job('a.tex'));
    ends = [];
    const own = startCheck(c, 'a.tex'); // answered at once
    await own.result;
    await until('the check worker is ended', () => ends.length >= 1);
    own.cancel();
    await quiet();
    assert.equal(ends.length, 1);
  });

  it('is ended when the job fails (need-full) and when it is cancelled', async () => {
    const c = make();
    await c.compile(job('a.tex'));
    startCheck(c, 'hang.tex');
    await sleep(100);
    ends = [];
    const failed = await c.compile(job('b.tex', { project: { key: 'p', base: 7, version: 8, removed: [] } }));
    assert.equal(failed.error, 'need-full');
    await until('the check worker is ended after the failed job', () => ends.length >= 1);
    await quiet();
    assert.equal(distinct(), ends.length, 'a worker was terminated twice');

    startCheck(c, 'hang.tex');
    await sleep(100);
    ends = [];
    const hanging = job('hang.tex');
    const pending = c.compile(hanging);
    await sleep(150);
    assert.deepEqual(ends, [], 'a worker was ended while the job ran');
    assert.equal(c.cancel(hanging.id), true);
    assert.equal((await pending).error, 'cancelled');
    await until('the check worker is ended after the cancel', () => ends.length >= 2);
    await quiet();
    assert.equal(distinct(), ends.length, 'a worker was terminated twice');
  });

  it('a newer job that arrives while the first runs cancels it, and the check worker is ended once', async () => {
    const c = make();
    await c.compile(job('a.tex'));
    await sleep(50);
    const first = c.compile(job('hang.tex'));
    await sleep(100);
    startCheck(c, 'hang.tex'); // a check that began after the first job started
    ends = [];
    const second = await c.compile(job('b.tex'));
    assert.match(second.log, /^normal/, 'the second job did not wait for the check worker');
    assert.equal((await first).error, 'cancelled');
    await until('the check worker is ended', () => ends.length >= 2);
    await quiet();
    assert.equal(distinct(), ends.length, 'a worker was terminated twice');
  });

  it('does not deadlock the next compile, which waits for it through `stopping`', async () => {
    const c = make();
    await c.compile(job('a.tex'));
    startCheck(c, 'hang.tex');
    await sleep(100);
    const first = c.compile(job('b.tex'));
    const second = c.compile(job('c.tex')); // sent at once: cancels the first, waits for every earlier end
    assert.equal((await first).error, 'cancelled');
    assert.match((await second).log, /^normal/);
    await (c as unknown as Internals).stopping;
  });

  it('is ended when the host is disposed during the job, and a cancel after that ends nothing more', async () => {
    const c = make();
    await c.compile(job('a.tex'));
    const own = startCheck(c, 'hang.tex');
    await sleep(100);
    ends = [];
    const pending = c.compile(job('hang.tex'));
    await sleep(100);
    assert.deepEqual(ends, [], 'a worker was ended while the job ran');
    c.dispose();
    await pending;
    await until('the check worker is ended', () => ends.length >= 2);
    own.cancel();
    await quiet();
    assert.equal(distinct(), ends.length, 'a worker was terminated twice');
  });

  it('dropProject ends a cancelled check at once when no job runs', async () => {
    const c = make();
    await c.compile(job('a.tex', { project: { key: 'p', base: null, version: 1, removed: [] } }));
    const own = startCheck(c, 'hang.tex');
    (c as unknown as Internals & { preamble: { check: { project: string | null } } }).preamble.check.project = 'p';
    await sleep(100);
    ends = [];
    c.dropProject('p');
    await until('the check worker is ended', () => ends.length >= 1);
    await quiet();
    assert.equal(ends.length, 1);
    own.cancel();
    await quiet();
    assert.equal(ends.length, 1);
  });

  describe('the cooperative stop', () => {
    it("sets the check worker's word at the cancel; the worker says it stopped and is not terminated until after the job's result", async () => {
      const c = make();
      await c.compile(job('a.tex'));
      startCheck(c, 'coop.tex');
      await sleep(100);
      assert.equal(words.length, 1, 'the check worker got a stop word');
      assert.equal(Atomics.load(words[0].word, 0), 0, 'the word is clear until the cancel');
      const checkId = words[0].id;
      ends = [];
      const pending = c.compile(job('jobslow.tex'));
      assert.equal(Atomics.load(words[0].word, 0), 1, 'the cancel set the word at once, before the job ran');
      await sleep(250);
      assert.deepEqual(ends.filter((e) => e.id === checkId), [], 'the check worker was ended while the job ran');
      const end = (c as unknown as Internals).checkEnd;
      assert.ok(end?.ackAt !== undefined, 'the worker said it had stopped');
      assert.equal(end?.stepEnded, false, 'its run was unwound, not finished');
      assert.equal(end?.fellBack, undefined);
      assert.ok((end?.ackAt ?? 0) - (end?.cancelledEpoch ?? 0) < 100, 'the stop came within the bound');
      await pending;
      await until('the check worker is ended after the result', () => ends.some((e) => e.id === checkId));
      await quiet();
      assert.equal(ends.filter((e) => e.id === checkId).length, 1, 'the check worker was terminated once');
    });

    it('a worker that does not stop within the bound is terminated at once, and once only', async () => {
      const c = make();
      (c as unknown as Internals).checkStopBoundMs = 60;
      await c.compile(job('a.tex'));
      startCheck(c, 'hang.tex');
      await until('the check worker is prepared', () => words.length > 0 && Atomics.load(words[0].word, 1) !== 0, 2000);
      const checkId = words[0].id;
      ends = [];
      const pending = c.compile(job('jobslow.tex'));
      await until('the check worker is terminated at the bound', () => ends.some((e) => e.id === checkId), 1000);
      await until('the check records the fall back', () => (c as unknown as Internals).checkEnd?.fellBack === true, 2000);
      assert.equal((c as unknown as Internals).checkEnd?.fellBack, true);
      await pending;
      await until('the job worker is ended', () => ends.length >= 2);
      await quiet();
      assert.equal(ends.filter((e) => e.id === checkId).length, 1, 'the release did not terminate it again');
    });

    it('a worker cancelled while still starting gets the start bound: it stops when prepared and is not terminated in the job', async () => {
      const c = make();
      (c as unknown as Internals).checkStopBoundMs = 60;
      await c.compile(job('a.tex'));
      startCheck(c, 'starting.tex');
      await sleep(20);
      const checkId = words[0].id;
      assert.equal(Atomics.load(words[0].word, 1), 0, 'not prepared yet');
      ends = [];
      const pending = c.compile(job('jobslow.tex'));
      await sleep(150);
      assert.deepEqual(ends.filter((e) => e.id === checkId), [], 'not terminated at the 60 ms bound while starting');
      await until('the worker says it stopped once prepared', () => (c as unknown as Internals).checkEnd?.ackAt !== undefined, 2000);
      assert.equal((c as unknown as Internals).checkEnd?.fellBack, undefined);
      await pending;
      await until('the check worker is ended after the result', () => ends.some((e) => e.id === checkId));
      await quiet();
      assert.equal(ends.filter((e) => e.id === checkId).length, 1);
    });

    it('a worker that never gets prepared is ended at the start bound', async () => {
      const c = make();
      (c as unknown as Internals).checkStartBoundMs = 80;
      await c.compile(job('a.tex'));
      startCheck(c, 'starting.tex');
      await sleep(20);
      const checkId = words[0].id;
      void c.compile(job('jobslow.tex'));
      await until('terminated at the start bound', () => ends.some((e) => e.id === checkId), 1000);
      await until('the check records the fall back', () => (c as unknown as Internals).checkEnd?.fellBack === true, 2000);
      assert.equal((c as unknown as Internals).checkEnd?.fellBack, true);
    });

    it('a worker that stops after the bound is ended once, at the bound', async () => {
      const c = make();
      (c as unknown as Internals).checkStopBoundMs = 60;
      await c.compile(job('a.tex'));
      startCheck(c, 'slowstop.tex');
      await until('the check worker is prepared', () => words.length > 0 && Atomics.load(words[0].word, 1) !== 0, 2000);
      const checkId = words[0].id;
      await c.compile(job('jobslow.tex'));
      await quiet();
      assert.equal(ends.filter((e) => e.id === checkId).length, 1);
      await until('the check records the fall back', () => (c as unknown as Internals).checkEnd?.fellBack === true, 2000);
      assert.equal((c as unknown as Internals).checkEnd?.fellBack, true);
    });

    it('a step that ends by itself before the stop is recorded as ended, and its worker also waits for the release', async () => {
      const c = make();
      await c.compile(job('a.tex'));
      startCheck(c, 'selfend.tex');
      await sleep(10);
      const checkId = words[0].id;
      ends = [];
      const pending = c.compile(job('jobslow.tex'));
      await until('the step is recorded as ended', () => (c as unknown as Internals).checkEnd?.stepEnded === true, 2000);
      await sleep(200); // still inside the 400 ms job: the check worker must not be ended before its result
      assert.deepEqual(ends.filter((e) => e.id === checkId), [], 'the check worker was ended while the job ran');
      const end = (c as unknown as Internals).checkEnd;
      assert.equal(end?.stepEnded, true);
      await pending;
      await until('the check worker is ended after the result', () => ends.some((e) => e.id === checkId));
    });
  });

  describe('the release is counted when the compile starts', () => {
    it("a compile that cancels the one before it keeps its own check's end until after its own result", async () => {
      const c = make();
      await c.compile(job('a.tex'));
      const first = c.compile(job('hang.tex')); // the job the next compile cancels
      await sleep(50);
      startCheck(c, 'coop.tex'); // a check that began after the first job
      await sleep(50);
      const checkId = words[0].id;
      ends = [];
      const second = c.compile(job('jobslow.tex')); // cancels the first (it settles at once) and the check
      assert.equal((await first).error, 'cancelled');
      await sleep(250);
      assert.deepEqual(
        ends.filter((e) => e.id === checkId),
        [],
        "the first compile's release took the second one's check worker during its job",
      );
      const r = await second;
      const resultAt = Date.now();
      assert.match(r.log, /^normal/);
      await until('the check worker is ended after the second result', () => ends.some((e) => e.id === checkId));
      assert.ok((ends.find((e) => e.id === checkId)?.at ?? 0) >= resultAt - 5, 'ended before the second result');
    });
  });

  describe('a throw in the job after the check was cancelled', () => {
    it("is a failed result, the check's end is released, and the next compile does not wait for it", async () => {
      const c = make();
      await c.compile(job('a.tex'));
      startCheck(c, 'coop.tex');
      await sleep(100);
      const checkId = words[0].id;
      ends = [];
      const inner = c as unknown as Internals;
      const real = inner.withProjectFiles.bind(c);
      inner.withProjectFiles = () => {
        throw new Error('the project files could not be read');
      };
      const failed = await c.compile(job('b.tex'));
      assert.equal(failed.ok, false);
      assert.match(failed.error ?? '', /could not be read/);
      inner.withProjectFiles = real;
      await until('the check worker is ended', () => ends.some((e) => e.id === checkId));
      const next = await c.compile(job('c.tex')); // would wait for the held-back end for ever without the release
      assert.match(next.log, /^normal/);
    });
  });

  describe('the first worker of a preamble check', () => {
    it("is created after the second pass's result has gone out, not inside it", async () => {
      const c = make();
      const preambleJob = (id: number) => job('p.tex', { id, prepareNext: { preamble: true }, project: { key: 'proj', base: null, version: 1, removed: [] } });
      await c.compile(preambleJob(1));
      await sleep(50);
      words = [];
      const r = await c.compile(preambleJob(2)); // the second pass with the same preamble starts the check
      assert.equal(r.ok, true);
      assert.equal(words.length, 0, "the check's worker was created before the result was sent");
      await until("the check's worker is created", () => words.length > 0);
    });
  });
});
