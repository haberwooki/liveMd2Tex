// The engine host's witness and standby state on a branch with early runs (src/engine-host/engine/core.ts, with the
// speed probe built in): the worker's "prepared" message is not an answer for a job or for an early run, a compile
// run in an early run records that it started no early standby, and a compile run in the standby records the order
// the host used. Stand-in workers, as in engineCoreEarly.test.ts.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import type { EngineCore, LoadedEngine } from '../../src/engine-host/engine/core';
import type { CompileJob } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-early-worker.cjs');
const corePath = require.resolve('../../src/engine-host/engine/core');
const probePath = require.resolve('../../src/engine-host/engine/speedProbe');
type CoreModule = typeof import('../../src/engine-host/engine/core');

/** A fresh copy of core.ts and the probe, loaded with the given LIVEMD2TEX_SPEED_ variables. */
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = (s: string) => new TextEncoder().encode(s);
let nextId = 9000;
const quick = (main: string, text: string): CompileJob => ({ id: nextId++, main, files: [{ path: main, data: enc(text) }], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: true, prepareNext: { early: true } });
const BS = '\\';
const doc = (body: string) => `${BS}documentclass{article}\n\n${BS}begin{document}\n${body}\n${BS}end{document}\n`;
const engine = (): LoadedEngine => ({ setup: { spawned: new SharedArrayBuffer(4), announce: 15 } }) as unknown as LoadedEngine;
const until = async (ok: () => boolean, what: string): Promise<void> => {
  const t0 = Date.now();
  while (!ok()) {
    assert.ok(Date.now() - t0 < 10000, `timed out waiting for ${what}`);
    await sleep(5);
  }
};

describe('engine core with early runs: the witness and the prepared message', function () {
  this.timeout(30000);
  const cores: EngineCore[] = [];
  afterEach(() => {
    for (const c of cores.splice(0)) {
      c.dispose();
    }
  });
  const make = (env: Record<string, string>): EngineCore => {
    const c = new (load(env).EngineCore)(engine(), fakeWorker, true);
    cores.push(c);
    return c;
  };

  it('a job run in the standby records the order and an early standby; the standby\'s state follows its worker', async () => {
    const c = make({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' });
    await until(() => c.standbyState() === 'ready', 'a ready standby');
    const r = await c.compile(quick('main.tex', doc('One.')));
    assert.match(r.log, /^normal/, 'the prepared message was not taken for the result');
    assert.equal(r.probe?.standbyEarly, 1);
    assert.equal(r.probe?.standbyOrder, 1);
    assert.equal(r.probe?.standbyAtArrival, 2);
    const settle = make({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'settle' });
    const s = await settle.compile(quick('main.tex', doc('One.')));
    assert.equal(s.probe?.standbyEarly, 0);
    assert.equal(s.probe?.standbyOrder, 0);
    // The default is main's order (the flip): the same as standby=settle.
    const dflt = make({ LIVEMD2TEX_SPEED_PROBE: '1' });
    const d = await dflt.compile(quick('main.tex', doc('One.')));
    assert.equal(d.probe?.standbyEarly, 0);
    assert.equal(d.probe?.standbyOrder, 0);
  });

  it('a job run in an early run records no early standby, and the early run is not undone by the prepared message', async () => {
    const c = make({ LIVEMD2TEX_SPEED_PROBE: '1', LIVEMD2TEX_SPEED_STANDBY: 'start' });
    await c.compile(quick('main.tex', doc('One.')));
    await until(() => c.earlyStatus()?.state === 'waiting', 'the early run to wait');
    await sleep(60); // past the early run's own prepared message
    assert.equal(c.earlyStatus()?.state, 'waiting', 'the prepared message ended the early run');
    const r = await c.compile(quick('main.tex', doc('One two.')));
    assert.match(r.log, /^early/);
    assert.equal(r.early?.used, true);
    assert.equal(r.probe?.standbyEarly, 0, 'no early standby when the job ran in an early run');
    assert.equal(r.probe?.standbyOrder, 1);
    // The host's list of compiles holds the compile run in the early run too, not only the standby's.
    const list = c.probeReport().compiles ?? [];
    assert.equal(list.length, 2);
    assert.equal(list[1].standbyEarly, false);
    assert.equal(list[1].order, 'start');
    assert.equal(list[1].cancelled, false);
  });

  it('a host without the probe adds no probe record and reports no standby state in its memory answer', async () => {
    const c = make({});
    const r = await c.compile(quick('main.tex', doc('One.')));
    assert.match(r.log, /^normal/);
    assert.equal(r.probe, undefined);
    assert.deepEqual(c.probeReport(), {});
  });
  it('the job of a check worker is answered by its result, not by the prepared message', async () => {
    const c = new (load({ LIVEMD2TEX_SPEED_PROBE: '1' }).EngineCore)({ setup: { spawned: new SharedArrayBuffer(4), announce: 5, answerAfter: 150 } } as unknown as LoadedEngine, fakeWorker, true);
    cores.push(c);
    const own = (c as unknown as { runOwn(m: { job: CompileJob }, images: unknown[], clock: { realClock: true }): { result: Promise<{ log: string }>; cancel(): void } }).runOwn;
    const run = own.call(c, { job: quick('main.tex', doc('One.')) }, [], { realClock: true });
    const t0 = Date.now();
    const result = await run.result;
    assert.match(result.log, /^normal/);
    assert.ok(Date.now() - t0 < 5000);
  });
});
