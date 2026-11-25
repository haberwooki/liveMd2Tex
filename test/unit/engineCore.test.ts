// The engine host's compile core (src/engine-host/engine/core.ts) with a stand-in worker
// (test/fixtures/fake-engine-worker.cjs), so the rules can be checked without the engine:
// - When a compile is cancelled by the next one, the next job is posted to its worker
//   only after the old worker has exited. Without that rule the order below would be "post, post, exited".
// - Kept project files are bounded by bytes, and a dropped project gets "need-full" at its next compile.
// - The standby order (docs/DEVELOPING.md, "Live preview"): the shipped host starts the next standby worker when a
//   compile settles (main's order). The earlier start, when a compile takes the current one, runs only with the speed
//   probe's switch standby=start, for the measures.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EngineCore, type LoadedEngine } from '../../src/engine-host/engine/core';
import type { CompileJob } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-engine-worker.cjs');
const fakeEngine = { setup: {} } as unknown as LoadedEngine;
const tick = () => new Promise((resolve) => setImmediate(resolve));

let nextId = 1;
const job = (main: string, files: [string, number][] = [], project?: CompileJob['project']): CompileJob => ({
  id: nextId++,
  main,
  files: files.map(([p, size]) => ({ path: p, data: new Uint8Array(size) })),
  engine: 'pdflatex',
  bibtex: 'never',
  maxPasses: 1,
  synctex: false,
  project,
});

describe('engine core with a stand-in worker', () => {
  const originalPost = Worker.prototype.postMessage;
  const originalTerminate = Worker.prototype.terminate;
  let events: string[] = [];

  beforeEach(() => {
    events = [];
    Worker.prototype.postMessage = function (this: Worker, message: { job?: CompileJob }, ...rest: unknown[]) {
      events.push(`post ${message.job?.main}`);
      return (originalPost as (...a: unknown[]) => void).call(this, message, ...rest);
    } as typeof Worker.prototype.postMessage;
    Worker.prototype.terminate = function (this: Worker) {
      return originalTerminate.call(this).then((code) => {
        events.push('exited');
        return code;
      });
    };
  });

  afterEach(() => {
    Worker.prototype.postMessage = originalPost;
    Worker.prototype.terminate = originalTerminate;
  });

  it('the next job reaches its worker only after the cancelled worker has exited', async () => {
    const core = new EngineCore(fakeEngine, fakeWorker, false);
    const first = core.compile(job('hang.tex'));
    await tick();
    const second = core.compile(job('main.tex'));
    assert.equal((await first).error, 'cancelled');
    assert.ok((await second).ok);
    assert.deepEqual(events.slice(0, 3), ['post hang.tex', 'exited', 'post main.tex']);
    core.dispose();
  });

  /** An engine whose stand-in workers count themselves in as they start (fake-engine-worker.cjs). */
  const countingEngine = () => {
    const spawned = new SharedArrayBuffer(4);
    return { engine: { setup: { spawned } } as unknown as LoadedEngine, started: () => Atomics.load(new Int32Array(spawned), 0) };
  };
  /** Waits until `count()` reaches `n` (a worker thread takes some milliseconds to start), or fails after 10 s. */
  const until = async (count: () => number, n: number): Promise<void> => {
    const t0 = Date.now();
    while (count() < n) {
      assert.ok(Date.now() - t0 < 10000, `only ${count()} of ${n} workers started`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  /** A fresh copy of core.ts and the probe, loaded with the given probe variables (none: the shipped host's stand-in). */
  const freshCore = (env: Record<string, string>): typeof EngineCore => {
    const corePath = require.resolve('../../src/engine-host/engine/core');
    const probePath = require.resolve('../../src/engine-host/engine/speedProbe');
    const names = ['LIVEMD2TEX_SPEED_PROBE', 'LIVEMD2TEX_SPEED_STANDBY'];
    const saved = names.map((k) => [k, process.env[k]] as const);
    try {
      for (const k of names) {
        delete process.env[k];
      }
      Object.assign(process.env, env);
      delete require.cache[corePath];
      delete require.cache[probePath];
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- the probe reads its switches when it loads, so each case loads fresh copies
      return (require(corePath) as typeof import('../../src/engine-host/engine/core')).EngineCore;
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      delete require.cache[corePath];
      delete require.cache[probePath];
    }
  };

  /** The old (main's) order: no standby starts while a job runs; one starts when the job settles. */
  const checkSettleOrder = async (Core: typeof EngineCore, why: string): Promise<void> => {
    const { engine, started } = countingEngine();
    const core = new Core(engine, fakeWorker, true);
    await until(started, 1);
    const hang = core.compile(job('hang.tex'));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(started(), 1, `${why}: a standby started while the job ran`);
    core.cancel();
    assert.equal((await hang).error, 'cancelled');
    await until(started, 2); // the old order: the standby starts when the job settles
    core.dispose();
  };

  it("the shipped host gives main's order: the next standby starts when a compile settles, not when it takes the current one", async () => {
    // The shipped build bundles the probe's stand-in; this test loads core.ts the same way (no probe, no switch).
    await checkSettleOrder(freshCore({}), 'with no probe');
    // A switch value in the environment is ignored without the probe, so the shipped host cannot be made to start early.
    await checkSettleOrder(freshCore({ LIVEMD2TEX_SPEED_STANDBY: 'start' }), 'with the switch set but no probe');
  });

  it("the measuring build's default is main's order too, and standby=settle names it", async () => {
    await checkSettleOrder(freshCore({ LIVEMD2TEX_SPEED_PROBE: '1' }), 'with the probe and no switch');
    await checkSettleOrder(freshCore({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'settle' }), 'with standby=settle');
  });

  it("the earlier standby start, as a probe switch only: standby=start starts the next standby when a compile takes the current one, and a cancel finds it", async () => {
    const { engine, started } = countingEngine();
    const core = new (freshCore({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' }))(engine, fakeWorker, true);
    await until(started, 1); // the first standby, started with the core
    const hang = core.compile(job('hang.tex'));
    // The job took worker 1; worker 2 starts now, while the job still runs (in main's order it starts when the job settles).
    await until(started, 2);
    let settled = false;
    void hang.then(() => (settled = true));
    await tick();
    assert.equal(settled, false, 'the first job settled before its standby replacement started');
    // The next compile cancels the running one and gets worker 2, which was started ahead of it.
    const next = await core.compile(job('main.tex'));
    assert.equal((await hang).error, 'cancelled');
    assert.ok(next.ok);
    assert.match(next.log, /; worker 2$/);
    // And worker 3 started when worker 2 was taken; no job ran in two workers, and the cancel-then-post order holds.
    await until(started, 3);
    // (An earlier test's worker may report its exit late, so the order is read from this test's first post on.)
    assert.deepEqual(events.slice(events.indexOf('post hang.tex')).slice(0, 3), ['post hang.tex', 'exited', 'post main.tex']);
    core.dispose();
  });

  it('kept project files are bounded by bytes; a dropped project is asked for all its files again', async () => {
    const core = new EngineCore(fakeEngine, fakeWorker, false, 1000);
    const a = await core.compile(job('a.tex', [['a.tex', 600]], { key: 'A', base: null, version: 1, removed: [] }));
    assert.ok(a.ok);
    const b = await core.compile(job('b.tex', [['b.tex', 600]], { key: 'B', base: null, version: 1, removed: [] }));
    assert.ok(b.ok);
    assert.deepEqual(core.keptProjects(), ['B'], 'project A was kept past the byte limit');
    const again = await core.compile(job('a.tex', [], { key: 'A', base: 1, version: 2, removed: [] }));
    assert.equal(again.error, 'need-full');
    assert.equal(core.dropProject('B'), true);
    assert.deepEqual(core.keptProjects(), []);
    core.dispose();
  });
});
