// The job's wait for a worker, and the TeX time of a pass woken in an early run (docs/DEVELOPING.md, "Measuring
// speed"). On a pass woken in an early run the TeX step also counts the preamble run before the hand-over (the early
// run's time from TeX's start to the wait, `earlyReachMs`), so the step total is that much too long: left alone,
// hiddenWaitMs comes out negative (-94 to -831 ms in the first window's n-quick rows) and a live session's quick-pass
// TeX median cannot be set beside the median with early runs off. The reach is taken out of the TeX time here.

/** The early run's time to the wait to take out of a pass's TeX time: its reach when the pass was woken in it, else 0. */
export function reachToSubtract(early: { used: boolean } | undefined, probe: Record<string, number> | undefined): number {
  const reach = probe?.earlyReachMs;
  return early?.used === true && typeof reach === 'number' && Number.isFinite(reach) ? reach : 0;
}

export interface HiddenWaitInput {
  totalMs: number;
  /** Each program's time and its restore (ms). */
  steps: { ms: number; restoreMs?: number }[];
  mountProjectMs: number;
  resultMs: number;
  /** reachToSubtract's value. */
  reachMs: number;
}

/** The job's time in the host that is not TeX work, mounting the project or building the result: mostly the wait for its worker. */
export function hiddenWaitMs(i: HiddenWaitInput): number {
  return Math.round(i.totalMs - (i.steps.reduce((n, x) => n + x.ms + (x.restoreMs ?? 0), 0) - i.reachMs) - i.mountProjectMs - i.resultMs);
}

/** A pass's TeX time (the programs' times added up) without the early run's preamble. */
export function texMsOf(steps: { ms: number }[], reachMs: number): number {
  return steps.reduce((n, s) => n + s.ms, 0) - reachMs;
}
