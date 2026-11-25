'use strict';
// A stand-in for the engine's compile worker (src/engine-host/engine/worker.ts) that also plays an early run
// (src/engine-host/engine/nextPass.ts), for test/unit/engineCoreEarly.test.ts. A job is answered at once, with
// "normal" and the worker's number in the log. An early run's message is answered as the real worker answers it,
// through the shared buffer and the port, by the main file's name:
//   end.tex        TeX ends before the wait (a notice "ended");
//   loop.tex       never reaches the wait (the preamble loops);
//   slow.tex       reaches the wait after 600 ms; medium.tex after 60 ms;
//   slowstart.tex  its TeX starts only after 2,500 ms (a slow worker start), then reaches the wait at once;
//   writes.tex     reaches the wait, and at the wake finds that the preamble wrote a carried file (a notice "thrown");
//   failpost.tex   fails before the wait and posts a failed result on its main channel (the old worker did);
//   failnotice.tex fails 100 ms into its preamble, before the wait, and says so with a notice "ended";
//   any other      reaches the wait after 20 ms.
// A job (not an early run) whose main file is jobslow.tex is answered after 400 ms.
// A preamble check's worker (the host passes `stop`, one shared word, in the message) plays the cooperative stop of
// src/engine-host/engine/checkStop.ts by the main file's name:
//   hang.tex       never answers and never looks at the word (a worker in a long stretch with no print or read);
//   coop.tex       looks at the word every 2 ms, as TeX's prints and file reads do, and when it is set says
//                  "check-stopped" (with `at` and a CPU time of 7 ms) and then stays alive, idle;
//   selfend.tex    ignores the word and answers after 60 ms (the step ends by itself);
//   slowstop.tex   looks at the word only after 300 ms, then says "check-stopped".
// At the wait it blocks in Atomics.wait as the real one does, claims a GO with compareExchange (GO 1 -> TAKEN 3),
// takes the job with receiveMessageOnPort and answers it with "early", the worker's number and the hand-over's changed
// files in the log; CANCEL (2) ends it ("ended", "cancelled at the wait"). It writes TeX's start and the wake into the
// shared times as the real worker does.

const { parentPort, workerData, receiveMessageOnPort } = require('node:worker_threads');

const counter = workerData && workerData.spawned ? new Int32Array(workerData.spawned) : null;
const number = counter ? Atomics.add(counter, 0, 1) + 1 : 0;
const CONTROL = { NONE: 0, GO: 1, CANCEL: 2, TAKEN: 3 };
const STATE = { PREAMBLE: 1, WAITING: 2, WOKE: 3, ENDED: 4, THROWN: 5 };
const TIME = { TEX_STARTED: 0, REACHED: 1, WOKE: 2 };
const now = () => performance.timeOrigin + performance.now();

function result(job, log) {
  return {
    id: job.id,
    ok: true,
    pdf: null,
    synctex: null,
    log,
    blg: null,
    transcript: '',
    steps: [{ argv: ['pdflatex'], exitCode: 0, ms: 200, heapBytes: 0 }],
    state: [],
    passes: 1,
    bibtexRan: false,
    timings: { workerBootMs: 0, instantiateMs: 10, mountMs: 10, runMs: 50, totalMs: 0, warm: true },
    stubs: null,
  };
}

function early({ job, shared, port }) {
  const words = new Int32Array(shared, 0, 2);
  const times = new Float64Array(shared, 8, 4);
  const main = job.main;
  if (main === 'failpost.tex') {
    setTimeout(() => parentPort.postMessage({ ...result({ id: -1 }, 'failed before the wait'), ok: false, error: 'the engine could not start' }), 30);
    return;
  }
  const texStart = () => {
    Atomics.store(words, 1, STATE.PREAMBLE);
    times[TIME.TEX_STARTED] = now();
  };
  if (main === 'end.tex') {
    texStart();
    setTimeout(() => {
      Atomics.store(words, 1, STATE.ENDED);
      port.postMessage({ kind: 'ended', reason: 'TeX ended before \\begin{document} (exit code 1)', exitCode: 1 });
    }, 20);
    return;
  }
  if (main === 'failnotice.tex') {
    texStart();
    setTimeout(() => {
      Atomics.store(words, 1, STATE.ENDED);
      port.postMessage({ kind: 'ended', reason: 'the engine could not start', exitCode: null });
    }, 100);
    return;
  }
  if (main === 'loop.tex') {
    texStart();
    setInterval(() => undefined, 1000);
    return;
  }
  const startIn = main === 'slowstart.tex' ? 2500 : 0;
  const delay = main === 'slow.tex' ? 600 : main === 'medium.tex' ? 60 : 20;
  setTimeout(() => {
    texStart();
    setTimeout(() => {
      Atomics.store(words, 1, STATE.WAITING);
      times[TIME.REACHED] = now();
      port.postMessage({ kind: 'waiting', reachMs: delay });
      while (Atomics.load(words, 0) === CONTROL.NONE) {
        Atomics.wait(words, 0, CONTROL.NONE, 1000);
      }
      if (Atomics.compareExchange(words, 0, CONTROL.GO, CONTROL.TAKEN) !== CONTROL.GO) {
        Atomics.store(words, 1, STATE.ENDED);
        port.postMessage({ kind: 'ended', reason: 'cancelled at the wait', exitCode: 1 });
        return;
      }
      let got = receiveMessageOnPort(port);
      for (let i = 0; got === undefined && i < 400; i++) {
        Atomics.wait(words, 0, CONTROL.TAKEN, 5);
        got = receiveMessageOnPort(port);
      }
      if (main === 'writes.tex') {
        Atomics.store(words, 1, STATE.THROWN);
        port.postMessage({ kind: 'thrown', reason: 'the preamble wrote main.toc, which the job carries (after reading it)', repeats: true });
        return;
      }
      Atomics.store(words, 1, STATE.WOKE);
      times[TIME.WOKE] = now();
      const changed = got.message.changed;
      parentPort.postMessage(result(got.message.job, `early ${number}; changed ${[...changed.files, ...changed.texmf.map((p) => `texmf:${p}`)].join(',')}`));
    }, delay);
  }, startIn);
}

// The measuring build's worker tells the host when its preparation is done; a test asks for it with `announce`
// (setup.announce, in milliseconds after the worker starts). Every worker does, an early run's too.
if (workerData && typeof workerData.announce === 'number') {
  setTimeout(() => parentPort.postMessage({ type: 'prepared' }), workerData.announce);
}

/** Says "check-stopped" when the host has set the word, looking every 2 ms from `after` ms on; then idles. */
function stopWhenAsked(word, after) {
  setTimeout(() => {
    const timer = setInterval(() => {
      if (Atomics.load(word, 0) !== 0) {
        clearInterval(timer);
        parentPort.postMessage({ type: 'check-stopped', at: now(), cpuMs: 7 });
      }
    }, 2);
  }, after);
}

parentPort.once('message', (message) => {
  if (message.early) {
    early(message.early);
    return;
  }
  const { job } = message;
  if (message.stop) {
    // Like the real worker: a listener keeps it alive after its run ends, so only the host's terminate() ends it.
    parentPort.on('message', () => undefined);
    const word = new Int32Array(message.stop);
    if (job.main === 'starting.tex') {
      // still starting when the cancel comes: prepared (the ready word) only after 200 ms, then it sees the stop
      setTimeout(() => {
        Atomics.store(word, 1, 1);
        stopWhenAsked(word, 0);
      }, 200);
      return;
    }
    // prepared at once, as a worker whose engine is ready (the ready word, checkStop.ts)
    if (word.length > 1) {
      Atomics.store(word, 1, 1);
    }
    if (job.main === 'coop.tex') {
      stopWhenAsked(word, 0);
      return;
    }
    if (job.main === 'slowstop.tex') {
      stopWhenAsked(word, 300);
      return;
    }
    if (job.main === 'selfend.tex') {
      setTimeout(() => parentPort.postMessage(result(job, 'selfend')), 60);
      return;
    }
  }
  if (job.main === 'hang.tex') {
    setInterval(() => undefined, 1000);
    return;
  }
  if (job.main === 'jobslow.tex') {
    setTimeout(() => parentPort.postMessage(result(job, `normal ${number}`)), 400);
    return;
  }
  // A test may delay the answer (setup.answerAfter, ms), so the worker's prepared message comes first.
  setTimeout(() => parentPort.postMessage(result(job, `normal ${number}`)), workerData && typeof workerData.answerAfter === 'number' ? workerData.answerAfter : 0);
});
