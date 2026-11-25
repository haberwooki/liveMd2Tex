// The cooperative stop of a preamble check's worker (docs/DEVELOPING.md, "The preamble check's cancel"). The host
// cannot interrupt TeX from outside, but TeX's own run goes through hooks the worker owns: the print callback (every
// line TeX or a tool prints), the file system's write (the .log and .fls, and the terminal) and its read (every file
// TeX opens). A check worker is given one shared word; the host sets it at the cancel, and the first hook to see it
// throws a CheckStop. The throw passes up through the WebAssembly frames (Emscripten's invoke_ wrappers rethrow
// anything that is not a C++ exception) and out of callMain, so the worker's TeX ends within milliseconds and the
// worker then waits, idle, holding its memory, until the host ends it.

/** The shared word's two values: not asked, and asked to stop. */
export const STOP = { NONE: 0, STOP: 1 } as const;

/**
 * The second shared word: the worker sets it to 1 once its engine is prepared, just before it first looks at the stop
 * word. A worker still starting has no hook to see the stop yet; it will see it right after, so the host gives it the
 * longer start bound rather than terminating it in the job's first 100 ms.
 */
export const READY_INDEX = 1;

/** The bytes of the shared buffer: the stop word and the ready word. */
export const STOP_BYTES = 8;

/** Marks the worker prepared (READY_INDEX). */
export function markReady(word: Int32Array | null): void {
  if (word !== null && word.length > READY_INDEX) {
    Atomics.store(word, READY_INDEX, 1);
  }
}

/** Whether the worker has said it is prepared. */
export const isReady = (word: Int32Array): boolean => word.length > READY_INDEX && Atomics.load(word, READY_INDEX) === 1;

/** Thrown from a hook when the host has asked the check worker to stop; the worker answers it with an acknowledgement. */
export class CheckStop extends Error {
  constructor() {
    super('the preamble check was cancelled');
    this.name = 'CheckStop';
  }
}

/** The file system functions the stop hooks wrap. */
export interface StopFS {
  read: (...args: never[]) => unknown;
  write: (...args: never[]) => unknown;
}

/** Throws a CheckStop when the host has set the word. */
export function stopIfAsked(word: Int32Array | null): void {
  if (word !== null && Atomics.load(word, 0) !== STOP.NONE) {
    throw new CheckStop();
  }
}

/** Wraps the file system's read and write so that each first looks at the word (the print callback does the same, in the worker). */
export function installStopHooks(fs: StopFS, word: Int32Array): void {
  for (const name of ['read', 'write'] as const) {
    const original = fs[name] as (...args: unknown[]) => unknown;
    (fs as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
      stopIfAsked(word);
      return original.apply(this, args);
    };
  }
}
