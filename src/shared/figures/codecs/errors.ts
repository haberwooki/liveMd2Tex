// What the shared decoders (inflate, JPEG) throw, and what they ask of their caller's budget. The SVG converter and
// the EPS converter each keep their own budget; any object with these two methods will do.

/** A failure in the input itself (a broken stream or image): stops the figure with a message. */
export class InputError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
  }
}

/**
 * The caller's time and memory budget: `tick` counts work and throws when the time is spent; `charge` counts bytes
 * of decoded data and throws when the memory budget is spent. The decoders let those throws through.
 */
export interface CodecBudget {
  tick(units?: number): void;
  charge(bytes: number): void;
}

/** The most pixels one decoded image may have (100 megapixels). */
export const MAX_PIXELS = 100_000_000;
