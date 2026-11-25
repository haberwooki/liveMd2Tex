// The cooperative stop of a preamble check's worker on the real engine (src/engine-host/engine/checkStop.ts, core.ts
// runOwn). A check step is a TeX run, so at a cancel the worker is starting up or running TeX. Cancelling a real
// dump at several moments must make the worker stop by itself within a few milliseconds (a throw from its print
// callback or a file read or write that unwinds callMain), after which it is idle, and the host can still end it.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { CHECK_START_BOUND_MS, EngineCore, loadEngine } from '../../src/engine-host/engine/core';
import type { CompileJob, EngineAssetPaths } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { engineAssetPaths } from './support';

const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const main = [`${BS}documentclass{article}`, `${BS}usepackage{amsmath,amssymb,graphicx,booktabs,hyperref}`, `${BS}begin{document}`, `${BS}section{Results}`, 'The measured conductivity follows the model.', `${BS}end{document}`, ''].join('\n');

interface Internals {
  runOwn(message: { job: CompileJob; preamble: { mode: 'dump' } }, images: unknown[], clock: unknown): { result: Promise<{ error?: string }>; cancel(): void };
  checkEnd: { ackAt?: number; cancelledEpoch: number; stepEnded?: boolean; fellBack?: boolean } | null;
  stopping: Promise<void>;
}

describe('a preamble check worker on the real engine stops when asked', function () {
  this.timeout(180000);
  let assets: EngineAssetPaths;
  const workerFile = path.join(root, 'dist', 'engine-worker.js');

  before(function () {
    const found = engineAssetPaths();
    if (!found) {
      this.skip();
    }
    assets = { ...(found as EngineAssetPaths), env: { ...FIXED_DATES } };
  });

  // Cancel moments: while the worker starts (no TeX yet), and at four moments in the dump (about 700 ms on a fast
  // machine). A worker cancelled while it starts finishes its start first, so it gets its own bound
  // (CHECK_START_BOUND_MS) and must stop by itself, without the terminate() fallback. A cancel that comes after the
  // dump has ended by itself has nothing to stop. Every cancel that meets TeX running must unwind it within 200 ms.
  let unwoundInTex = 0;
  for (const [what, afterMs, inStart] of [
    ['while it starts', 20, true],
    ['300 ms in', 300, false],
    ['450 ms in', 450, false],
    ['600 ms in', 600, false],
    ['800 ms in', 800, false],
  ] as const) {
    it(`cancelled ${what}: the worker acknowledges the stop within its bound and can still be ended`, async () => {
      const engine = await loadEngine(assets);
      const core = new EngineCore(engine, workerFile, true);
      const inner = core as unknown as Internals;
      try {
        const job: CompileJob = { id: 1, main: 'main.tex', files: [{ path: 'main.tex', data: enc(main) }], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: false };
        const own = inner.runOwn({ job, preamble: { mode: 'dump' } }, [], { realClock: true });
        let resolved: { error?: string } | null = null;
        void own.result.then((r) => (resolved = r));
        await sleep(afterMs);
        if (resolved) {
          console.log(`      stop latency ${what}: the dump had ended`);
          return; // a fast machine finished the dump first: nothing to cancel
        }
        own.cancel();
        const end = inner.checkEnd;
        if (!end) {
          return; // the dump ended between the look and the cancel
        }
        const result = await Promise.race([own.result, sleep(10000).then(() => 'timeout' as const)]);
        assert.notEqual(result, 'timeout', 'the cancelled step never resolved');
        const latency = (end.ackAt ?? Infinity) - end.cancelledEpoch;
        console.log(`      stop latency ${what}: ${end.fellBack ? 'fell back to terminate' : end.stepEnded ? 'step had ended' : `${latency.toFixed(1)} ms`}`);
        assert.equal(end.fellBack, undefined, 'the stop did not come by itself within the bound');
        if (end.stepEnded === false) {
          const bound = inStart ? CHECK_START_BOUND_MS : 200;
          assert.ok(latency < bound, `the stop took ${latency} ms (bound ${bound} ms)`);
          if (!inStart) {
            unwoundInTex++;
          }
        }
        // Idle now, holding its memory: the host ends it after the job's result (here, at dispose).
        core.dispose();
        const ended = await Promise.race([inner.stopping.then(() => 'ended' as const), sleep(10000).then(() => 'timeout' as const)]);
        assert.equal(ended, 'ended', 'the stopped worker could not be terminated');
      } finally {
        core.dispose();
      }
    });
  }

  it('at least one cancel landed while TeX was running (else the stop in TeX was not exercised)', function () {
    if (unwoundInTex === 0) {
      console.log('      NOT EXERCISED: every dump ended before its cancel');
      this.skip();
    }
  });
});
