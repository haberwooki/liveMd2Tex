'use strict';
// A stand-in for the figure converter thread (src/engine-host/figures/converterThread.ts), for
// test/unit/figures.test.ts. It starts like the real one (the ready value in the shared word), then for each request:
// a source whose text is "loop" never answers (a converter that loops), "slow" answers after 200 ms, anything else
// answers at once with a one-byte "PDF" whose size is the request's number, so a test can tell which thread answered.

const { workerData } = require('node:worker_threads');

const { port, shared } = workerData;
const word = new Int32Array(shared);
let started = 0;

port.on('message', (request) => {
  const text = Buffer.from(request.bytes).toString('latin1');
  if (text === 'loop') {
    for (;;) {
      // a converter that never yields
    }
  }
  const answer = () => {
    started++;
    port.postMessage({ seq: request.seq, ok: true, pdf: new Uint8Array([started]), width: request.seq, height: 1, warnings: [] });
    Atomics.store(word, 0, request.seq);
    Atomics.notify(word, 0);
  };
  if (text === 'slow') {
    setTimeout(answer, 200);
  } else {
    answer();
  }
});

Atomics.store(word, 0, -1);
Atomics.notify(word, 0);
