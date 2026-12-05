// The figure converter thread (docs/DESIGN.md, "Figures"): the entry of its own bundle, dist/engine-figures.js, which
// the engine worker starts only when a job has a figure to convert. It takes one request at a time on its port,
// posts the answer, then stores the request's number in the shared word and wakes the engine worker, which waits
// for it synchronously (protocol.ts). A converter that loops past its time is ended by the engine worker
// (terminate), and one that runs out of memory ends only this thread (its heap limit is set where it is started).
//
// The thread reads no file. An SVG's images come with its request, as bytes keyed by project path; the converter
// asks for them by the name the SVG gives, which svgImagePath turns into that path, so only those files can be
// read. The fonts come once, with the first figure that may need them, and stay for the thread's life.

import { workerData } from 'node:worker_threads';
import { svgImagePath } from '../../shared/figureFiles';
import { convertFigure } from './convertOne';
import { THREAD_READY, type ConvertAnswer, type ConvertRequest, type ThreadSetup } from './protocol';

const setup = workerData as ThreadSetup;
const word = new Int32Array(setup.shared);
/** The fonts the engine worker sent (with this thread's first figure that may need them). */
let fonts: ReadonlyMap<string, Uint8Array> | undefined;

setup.port.on('message', (request: ConvertRequest) => {
  let answer: ConvertAnswer;
  try {
    if (request.fonts) {
      fonts = new Map(request.fonts);
    }
    const files = request.files ?? {};
    const result = convertFigure(request.kind, request.bytes, request.timeMs, {
      memoryBytes: request.memoryBytes,
      ...(request.wants ? { wants: request.wants } : {}),
      ...(request.pdfName !== undefined ? { pdfName: request.pdfName } : {}),
      sourceName: request.source.slice(request.source.lastIndexOf('/') + 1),
      resolveFile: (href) => {
        const path = svgImagePath(request.source, href);
        return path !== null && Object.prototype.hasOwnProperty.call(files, path) ? files[path] : undefined;
      },
      ...(fonts ? { fonts } : {}),
    });
    answer = { seq: request.seq, ...result };
  } catch (err) {
    answer = { seq: request.seq, ok: false, failure: { message: `the converter stopped: ${err instanceof Error ? err.message : String(err)}` } };
  }
  const transfer: ArrayBuffer[] = [];
  if (answer.ok) {
    for (const data of [answer.pdf, answer.raw]) {
      if (data && !transfer.includes(data.buffer as ArrayBuffer)) {
        transfer.push(data.buffer as ArrayBuffer);
      }
    }
  }
  setup.port.postMessage(answer, transfer);
  Atomics.store(word, 0, request.seq);
  Atomics.notify(word, 0);
});

Atomics.store(word, 0, THREAD_READY);
Atomics.notify(word, 0);
