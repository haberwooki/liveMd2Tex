// The engine service and early runs of the next quick pass (src/extension/engine/engineService.ts): after a compile
// that hit its request time limit, whatever that limit is, no later job of that engine host asks for an early run
// (its engine may still be busy with the compile); a new engine host starts afresh. A stand-in engine host records
// the jobs it gets.

import * as assert from 'node:assert/strict';
import { EngineService, type EngineHostLike } from '../../src/extension/engine/engineService';
import { RequestTimeoutError, type EngineHostOptions } from '../../src/extension/engineHostClient';
import type { CompileJob, CompileResult, EngineAssetPaths } from '../../src/shared/engineJobs';

const ASSETS: EngineAssetPaths = { glue: 'g', wasm: 'w', data: 'd', index: 'i', cnfOverride: 'c' };

function okResult(job: CompileJob): CompileResult {
  return { id: job.id, ok: true, pdf: null, synctex: null, log: '', blg: null, transcript: '', steps: [], state: [], passes: 1, bibtexRan: false, timings: { workerBootMs: 0, instantiateMs: 0, mountMs: 0, runMs: 0, totalMs: 0 }, stubs: null };
}

/** Engine hosts that record each job, and time out on a job whose main file is "slow.tex". */
function fakeHosts(): { jobs: CompileJob[]; made: number; createHost: (o: EngineHostOptions) => EngineHostLike; stopAll(): void } {
  const out = { jobs: [] as CompileJob[], made: 0, createHost: (_o: EngineHostOptions): EngineHostLike => fake(), stopAll: (): void => undefined };
  const hosts: { running: boolean }[] = [];
  const fake = (): EngineHostLike => {
    out.made++;
    const h = {
      running: false,
      async start() {
        h.running = true;
        return {};
      },
      async init() {
        return { compileMs: 0, readImageMs: 0, metadataMs: 0, imageBytes: 0, files: 0 };
      },
      async compile(job: CompileJob) {
        out.jobs.push(job);
        if (job.main === 'slow.tex') {
          throw new RequestTimeoutError('compile', job.id);
        }
        return okResult(job);
      },
      async cancel() {
        return false;
      },
      async memory() {
        return { rss: 0, maxRss: 0, heapUsed: 0, external: 0, arrayBuffers: 0 };
      },
      async stop() {
        h.running = false;
      },
    };
    hosts.push(h);
    return h;
  };
  out.stopAll = () => {
    for (const h of hosts) {
      h.running = false;
    }
  };
  return out;
}

let nextId = 1;
const job = (main: string): CompileJob => ({ id: nextId++, main, files: [{ path: main, data: new Uint8Array(1) }], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: true, prepareNext: { early: true } });

describe('engine service: no early run after a compile that hit its request time limit', () => {
  it('passes prepareNext on until a compile times out; then asks for no early run until a new engine host starts', async () => {
    const hosts = fakeHosts();
    const service = new EngineService({ modulePath: 'x', assets: () => ASSETS, idleMinutes: () => 0, log: () => undefined, createHost: hosts.createHost });
    await service.compile(job('main.tex'));
    assert.deepEqual(hosts.jobs.at(-1)?.prepareNext, { early: true });
    await assert.rejects(service.compile(job('slow.tex')), RequestTimeoutError);
    await service.compile(job('main.tex'));
    assert.deepEqual(hosts.jobs.at(-1)?.prepareNext, { early: false }, 'a job after the timeout still asked for an early run');
    // A new engine host (the old one stopped) starts afresh.
    hosts.stopAll();
    await service.compile(job('main.tex'));
    assert.equal(hosts.made, 2);
    assert.deepEqual(hosts.jobs.at(-1)?.prepareNext, { early: true });
    await service.stop();
  });

  it('another error (not a time limit) changes nothing', async () => {
    const hosts = fakeHosts();
    const service = new EngineService({ modulePath: 'x', assets: () => ASSETS, idleMinutes: () => 0, log: () => undefined, createHost: hosts.createHost });
    await service.compile(job('main.tex'));
    assert.deepEqual(hosts.jobs.at(-1)?.prepareNext, { early: true });
    await service.stop();
  });
});
