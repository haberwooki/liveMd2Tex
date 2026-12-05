// The engine worker's side of the figure converter thread (docs/DESIGN.md, "Figures"; the thread is
// src/engine-host/figures/converterThread.ts). The thread starts on the first figure that needs converting, from its
// own bundle, so a compile without one never loads the converters. Each request is answered synchronously: the
// worker posts it and waits on the shared word with Atomics.wait, then takes the answer from its port with
// receiveMessageOnPort. Past the figure's time the thread is ended (terminate stops even a loop) and the next figure
// starts a new one; a thread that does not start in time is reported as such. A thread that dies (out of memory) is
// noticed only when the figure's time runs out: its exit event cannot reach this thread while it waits in Atomics.wait.

import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import type { FigureKind } from '../../shared/engineJobs';
import { CONVERTER_MEMORY_BYTES, mayHoldText, mayNeedFonts, type OutputRole } from '../../shared/figureFiles';
import { THREAD_READY, THREAD_WORD_BYTES, type ConvertAnswer, type ConvertRequest } from '../figures/protocol';

/** The heap the converter thread may use, MB: a hostile figure that allocates past it ends only that thread. */
export const CONVERTER_HEAP_MB = 512;
/** How long a new thread has to start (load its bundle), ms. Not counted in any figure's time. */
export const THREAD_START_MS = 5000;

export type ThreadAnswer = ConvertAnswer | { seq: number; ok: false; failure: { message: string; limit: true; slow?: boolean } };

/** What a figure is to become besides its PDF (protocol.ts, ConvertRequest). */
export interface ConvertExtra {
  wants?: OutputRole[];
  pdfName?: string;
  files?: Record<string, Uint8Array>;
}

/** What the figure step needs of a converter: one figure at a time, answered synchronously. */
export interface FigureConverter {
  convert(kind: FigureKind, source: string, bytes: Uint8Array, timeMs: number, extra?: ConvertExtra): ThreadAnswer;
  close(): void;
}

/** Runs the converter thread from `file` (dist/engine-figures.js). */
export class FigureThread implements FigureConverter {
  private worker: Worker | null = null;
  private port: MessagePort | null = null;
  private word: Int32Array | null = null;
  private seq = 0;
  /** Why the thread cannot start (its bundle is missing, it did not start in time); then every figure gets this. */
  private broken: string | null = null;
  /** Whether this thread has the fonts (they go with the first figure that may need them). */
  private fontsSent = false;
  /** The time the last start took, ms, and the number of starts (for the tests and the transcript). */
  startMs = 0;
  starts = 0;

  constructor(
    private readonly file: string,
    private readonly heapMb = CONVERTER_HEAP_MB,
    /** How long a new thread has to start, ms (tests pass less). */
    private readonly startLimitMs = THREAD_START_MS,
    /** The fonts for SVG and EPS text (figureFiles.ts, FIGURE_FONT_FILES), read when first needed. */
    private readonly fonts?: () => ReadonlyMap<string, Uint8Array>,
  ) {}

  private start(): string | null {
    if (this.broken) {
      return this.broken;
    }
    const t0 = performance.now();
    const shared = new SharedArrayBuffer(THREAD_WORD_BYTES);
    const { port1, port2 } = new MessageChannel();
    let worker: Worker;
    try {
      worker = new Worker(this.file, {
        workerData: { port: port2, shared },
        transferList: [port2],
        resourceLimits: { maxOldGenerationSizeMb: this.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 16 },
        stdout: false,
        stderr: false,
      });
    } catch (err) {
      this.broken = `the figure converter could not start: ${err instanceof Error ? err.message : String(err)}`;
      return this.broken;
    }
    // Errors reach this thread only between waits; the shared word is what counts.
    worker.on('error', () => undefined);
    worker.unref();
    const word = new Int32Array(shared);
    const deadline = performance.now() + this.startLimitMs;
    while (Atomics.load(word, 0) !== THREAD_READY) {
      const left = deadline - performance.now();
      if (left <= 0) {
        void worker.terminate();
        this.broken = 'the figure converter did not start in time';
        return this.broken;
      }
      Atomics.wait(word, 0, 0, left);
    }
    this.worker = worker;
    this.port = port1;
    this.word = word;
    this.startMs = Math.round(performance.now() - t0);
    this.starts++;
    return null;
  }

  /** Ends the thread now (after a figure past its time, and when the job is done). */
  close(): void {
    if (this.worker) {
      void this.worker.terminate();
      this.port?.close();
    }
    this.worker = null;
    this.port = null;
    this.word = null;
    this.fontsSent = false;
  }

  convert(kind: FigureKind, source: string, bytes: Uint8Array, timeMs: number, extra: ConvertExtra = {}): ThreadAnswer {
    const seq = ++this.seq;
    if (!this.worker) {
      const why = this.start();
      if (why) {
        return { seq, ok: false, failure: { message: why, limit: true } };
      }
    }
    const port = this.port as MessagePort;
    const word = this.word as Int32Array;
    const request: ConvertRequest = { seq, kind, source, bytes, timeMs, memoryBytes: CONVERTER_MEMORY_BYTES, ...extra };
    // The fonts go with the first figure that may need them (an SVG, or an SVG image it names, that may hold text; an
    // EPS that names a font), and only once.
    if (!this.fontsSent && this.fonts && (mayNeedFonts(kind, bytes) || Object.entries(extra.files ?? {}).some(([path, data]) => /\.svg$/i.test(path) && mayHoldText(data)))) {
      const fonts = this.fonts();
      if (fonts.size > 0) {
        request.fonts = [...fonts];
      }
      this.fontsSent = true;
    }
    const started = performance.now();
    port.postMessage(request);
    for (;;) {
      const now = Atomics.load(word, 0);
      if (now === seq) {
        // The answer is posted before the word is stored; it may still be on its way to the port.
        for (let tries = 0; tries < 200; tries++) {
          const got = receiveMessageOnPort(port);
          if (got) {
            return got.message as ConvertAnswer;
          }
          Atomics.wait(word, 0, seq, 5);
        }
        this.close();
        return { seq, ok: false, failure: { message: 'the figure converter did not answer', limit: true } };
      }
      const left = timeMs - (performance.now() - started);
      if (left <= 0) {
        // Past its time: the thread is ended (a converter that loops never yields), and the next figure starts a new one.
        this.close();
        return { seq, ok: false, failure: { message: `converting it took longer than ${timeMs} ms`, limit: true, slow: true } };
      }
      Atomics.wait(word, 0, now, left);
    }
  }
}
