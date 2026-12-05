'use strict';
// A stand-in for the engine's compile worker (src/engine-host/engine/worker.ts), for test/unit/engineCore.test.ts:
// it answers a job at once with the names of the files it received, except a job whose main file is "hang.tex",
// which it never answers (a compile that is still running when the next one comes). When the test's engine setup
// holds a counter (`spawned`, a SharedArrayBuffer), each worker counts itself in as it starts and names its number in
// its answer's log, so a test sees when the host started each worker and which one ran a job.

const { parentPort, workerData } = require('node:worker_threads');

const counter = workerData && workerData.spawned ? new Int32Array(workerData.spawned) : null;
const number = counter ? Atomics.add(counter, 0, 1) + 1 : 0;

// The measuring build's worker tells the host when its preparation is done; a test asks for it with `announce`
// (setup.announce, in milliseconds after the worker starts).
if (workerData && typeof workerData.announce === 'number') {
  setTimeout(() => parentPort.postMessage({ type: 'prepared' }), workerData.announce);
}

parentPort.once('message', ({ job }) => {
  if (job.main === 'hang.tex') {
    setInterval(() => undefined, 1000);
    return;
  }
  parentPort.postMessage({
    id: job.id,
    ok: true,
    pdf: null,
    synctex: null,
    log: `files: ${job.files.map((f) => f.path).join(', ')}; worker ${number}`,
    blg: null,
    transcript: '',
    steps: [],
    state: [],
    passes: 1,
    bibtexRan: false,
    timings: { workerBootMs: 0, instantiateMs: 0, mountMs: 0, runMs: 0, totalMs: 0 },
    stubs: null,
    // A job with figures: the ones the host's cache gave are "cached", the others "converted" here, with outputs
    // that name the worker; the log's figures line lists the outputs the job brought.
    ...(job.figures
      ? {
          figures: job.figures.requests.map((r) =>
            (job.figures.ready || []).some((f) => f.path === r.outputs[0])
              ? { source: r.source, kind: r.kind, status: 'cached' }
              : { source: r.source, kind: r.kind, status: 'converted', outputs: r.outputs.map((p) => ({ path: p, data: new TextEncoder().encode(`made by worker ${number}`) })) },
          ),
          transcript: `ready: ${(job.figures.ready || []).map((f) => f.path).join(', ')}`,
        }
      : {}),
  });
});
