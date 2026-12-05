// The time and memory budget of one SVG conversion (ConvertLimits). Every loop that grows with the input calls
// tick(), and every structure that grows with it calls charge(); either throws a LimitError when the budget is
// spent, which the converter turns into a ConvertFailure. The memory count is rough: bytes of strings, path points,
// decoded image samples and drawing operations, not the JavaScript heap.

import type { ConvertLimits } from '../displayList';

export class LimitError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
  }
}

/** A failure in the input itself (not well-formed XML, a broken image): stops the figure with a message. */
export { InputError } from '../codecs/errors';

export class Budget {
  private readonly deadline: number;
  private used = 0;
  private ticks = 0;

  constructor(
    readonly limits: ConvertLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.deadline = now() + Math.max(0, limits.timeMs);
  }

  /** Counts work; looks at the clock every 512 units. */
  tick(units = 1): void {
    this.ticks += units;
    if (this.ticks >= 512) {
      this.ticks = 0;
      this.checkTime();
    }
  }

  checkTime(): void {
    if (this.now() > this.deadline) {
      throw new LimitError(`the conversion took longer than its time limit of ${this.limits.timeMs} ms`);
    }
  }

  /** Counts bytes of the converter's own data. */
  charge(bytes: number): void {
    this.used += bytes;
    if (this.used > this.limits.memoryBytes) {
      throw new LimitError(`the figure needs more than its memory limit of ${formatBytes(this.limits.memoryBytes)}`);
    }
  }

  get bytesUsed(): number {
    return this.used;
  }
}

function formatBytes(n: number): string {
  if (n >= 1 << 20) return `${Math.round(n / (1 << 20))} MB`;
  if (n >= 1 << 10) return `${Math.round(n / (1 << 10))} KB`;
  return `${n} bytes`;
}
