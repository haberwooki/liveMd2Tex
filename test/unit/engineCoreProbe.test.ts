// The engine host's records for the measuring tools (src/engine-host/engine/core.ts with the speed probe built in):
// the standby's state (none, preparing, ready), the order each compile used, and the list of compiles with their
// arrival and end. The shipped host, whose probe is the stand-in, records nothing. Stand-in workers, as in
// engineCore.test.ts.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { EngineCore, LoadedEngine } from '../../src/engine-host/engine/core';
import type { CompileJob } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-engine-worker.cjs');
const corePath = require.resolve('../../src/engine-host/engine/core');
const probePath = require.resolve('../../src/engine-host/engine/speedProbe');
type CoreModule = typeof import('../../src/engine-host/engine/core');

/** A fresh copy of core.ts and the probe, loaded with the probe on (or off) and the standby switch as given. */
function load(env: Record<string, string>): CoreModule {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env).filter((k) => k.startsWith('LIVEMD2TEX_SPEED_'))) {
    delete process.env[k];
  }
  Object.assign(process.env, env);
  delete require.cache[corePath];
  delete require.cache[probePath];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the probe reads its variables when it loads
    return require(corePath) as CoreModule;
  } finally {
    for (const k of Object.keys(process.env).filter((k) => k.startsWith('LIVEMD2TEX_SPEED_'))) {
      delete process.env[k];
    }
    Object.assign(process.env, saved);
    delete require.cache[corePath];
    delete require.cache[probePath];
  }
}

let nextId = 5000;
const job = (main: string): CompileJob => ({ id: nextId++, main, files: [], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: false });
const engine = (announce?: number): LoadedEngine => ({ setup: announce === undefined ? {} : { announce } }) as unknown as LoadedEngine;
const until = async (ok: () => boolean, what: string): Promise<void> => {
  const t0 = Date.now();
  while (!ok()) {
    assert.ok(Date.now() - t0 < 10000, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('engine host records for the measuring tools', () => {
  const cores: EngineCore[] = [];
  afterEach(() => {
    for (const c of cores.splice(0)) {
      c.dispose();
    }
  });
  const make = (Core: CoreModule['EngineCore'], announce?: number, keep = true): EngineCore => {
    const c = new Core(engine(announce), fakeWorker, keep);
    cores.push(c);
    return c;
  };

  it('the standby is preparing until its worker says it is ready, none without one, and none again once taken', async () => {
    const { EngineCore: Core } = load({ LIVEMD2TEX_SPEED_PROBE: '1' });
    const core = make(Core, 60);
    assert.equal(core.standbyState(), 'preparing');
    await until(() => core.standbyState() === 'ready', 'the standby to be ready');
    assert.equal(make(Core, undefined, false).standbyState(), 'none', 'a host that keeps no standby has none');
    const done = core.compile(job('hang.tex'));
    // The job took the standby; in main's order (the default) the next one starts only when the job settles.
    assert.equal(core.standbyState(), 'none');
    core.cancel();
    assert.equal((await done).error, 'cancelled');
    await until(() => core.standbyState() === 'ready', 'the next standby to be ready');

    // With standby=start the next one starts at once and prepares.
    const early = make(load({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' }).EngineCore, 60);
    await until(() => early.standbyState() === 'ready', 'the early standby to be ready');
    const hung = early.compile(job('hang.tex'));
    assert.equal(early.standbyState(), 'preparing');
    early.cancel();
    assert.equal((await hung).error, 'cancelled');
    await until(() => early.standbyState() === 'ready', 'the next standby to be ready');
  });

  it('a prepared message is never taken for a compile result, and the shipped host adds nothing to the memory answer', async () => {
    const { EngineCore: Core } = load({});
    const core = make(Core, 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const r = await core.compile(job('main.tex'));
    assert.ok(r.ok, 'the result of the job came back, not the prepared message');
    assert.deepEqual(core.probeReport(), {}, 'the stand-in adds nothing to the memory answer');
  });

  it('records the order, the early start and the standby\'s state at arrival in the result', async () => {
    const start = make(load({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' }).EngineCore, 20);
    await until(() => start.standbyState() === 'ready', 'a ready standby');
    const r = await start.compile(job('main.tex'));
    assert.ok(r.ok);
    assert.equal(r.probe?.standbyEarly, 1);
    assert.equal(r.probe?.standbyOrder, 1);
    assert.equal(r.probe?.standbyAtArrival, 2);

    // Without a switch the measuring host takes main's order (the flip), as standby=settle does.
    const settle = make(load({ LIVEMD2TEX_SPEED_PROBE: '1' }).EngineCore, undefined);
    const s = await settle.compile(job('main.tex'));
    assert.ok(s.ok);
    assert.equal(s.probe?.standbyEarly, 0);
    assert.equal(s.probe?.standbyOrder, 0);
    assert.equal(s.probe?.standbyAtArrival, 1, 'the standby was still preparing: no worker said it was ready');
  });

  it('the measuring host reports a cancelled check that stopped: how long the stop took, and that its exit time comes on the next compile', async () => {
    const stopper = path.join(root, 'test', 'fixtures', 'fake-early-worker.cjs');
    const core = new (load({ LIVEMD2TEX_SPEED_PROBE: '1' }).EngineCore)(engine(), stopper, true);
    cores.push(core);
    await core.compile(job('main.tex'));
    const inner = core as unknown as {
      runOwn(message: { job: CompileJob }, images: unknown[], clock: unknown): { result: Promise<unknown>; cancel(): void };
      preamble: { check: unknown };
    };
    const own = inner.runOwn({ job: job('coop.tex') }, [], { realClock: true });
    inner.preamble.check = { key: 'k', project: null, cancel: () => own.cancel(), done: Promise.resolve() };
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = await core.compile(job('jobslow.tex'));
    assert.equal(first.probe?.checkCancelled, 1);
    assert.equal(first.probe?.checkStoppedAtResult, 1, 'the check worker had stopped before the result');
    assert.equal(first.probe?.checkStepEnded, 0, 'the stop unwound its run');
    assert.equal(first.probe?.checkStopFellBack, undefined);
    const ack = first.probe?.checkStopAckMs;
    assert.ok(typeof ack === 'number' && ack >= 0 && ack < 100, `the stop took ${String(ack)} ms`);
    assert.equal(typeof first.probe?.checkCancelledMs, 'number');
    assert.equal(first.probe?.prevCheckExitMs, undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await core.compile(job('main.tex'));
    assert.equal(second.probe?.checkCancelled, undefined);
    assert.equal(typeof second.probe?.prevCheckExitMs, 'number', 'the previous check worker exit time');
  });

  it('the measuring host reports a check whose worker did not stop within the bound', async () => {
    const stopper = path.join(root, 'test', 'fixtures', 'fake-early-worker.cjs');
    const core = new (load({ LIVEMD2TEX_SPEED_PROBE: '1' }).EngineCore)(engine(), stopper, true);
    cores.push(core);
    await core.compile(job('main.tex'));
    const inner = core as unknown as {
      runOwn(message: { job: CompileJob }, images: unknown[], clock: unknown): { result: Promise<unknown>; cancel(): void };
      preamble: { check: unknown };
      checkStopBoundMs: number;
    };
    inner.checkStopBoundMs = 30;
    const own = inner.runOwn({ job: job('hang.tex') }, [], { realClock: true });
    inner.preamble.check = { key: 'k', project: null, cancel: () => own.cancel(), done: Promise.resolve() };
    await new Promise((resolve) => setTimeout(resolve, 100));
    const r = await core.compile(job('jobslow.tex')); // the job takes 400 ms, longer than the bound
    assert.equal(r.probe?.checkCancelled, 1);
    assert.equal(r.probe?.checkStopFellBack, 1);
    assert.equal(r.probe?.checkStoppedAtResult, 1, 'it was terminated at the bound');
    assert.equal(r.probe?.checkStopAckMs, undefined, 'no stop was acknowledged');
  });

  it('a result carries no probe record in the shipped host', async () => {
    const core = make(load({}).EngineCore);
    const r = await core.compile(job('main.tex'));
    assert.ok(r.ok);
    assert.equal(r.probe, undefined);
  });

  it('lists each compile with its arrival, its end and whether it was cancelled', async () => {
    const core = make(load({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' }).EngineCore, 10);
    await until(() => core.standbyState() === 'ready', 'a ready standby');
    const first = core.compile(job('hang.tex'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await core.compile(job('main.tex'));
    assert.equal((await first).error, 'cancelled');
    assert.ok(second.ok);
    const list = core.probeReport().compiles ?? [];
    assert.equal(list.length, 2);
    const [a, b] = list;
    assert.equal(a.main, 'hang.tex');
    assert.equal(a.cancelled, true);
    assert.equal(b.main, 'main.tex');
    assert.equal(b.cancelled, false);
    assert.ok(a.arrivedAt <= a.endedAt && b.arrivedAt <= b.endedAt);
    // The second arrived at the moment it cancelled the first: the first's end is not before the second's arrival.
    assert.ok(a.endedAt >= b.arrivedAt);
    assert.equal(a.standbyAtArrival, 'ready');
    assert.equal(a.order, 'start');
    assert.equal(a.standbyEarly, true);
  });
});
