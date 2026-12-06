// Waiting for a ready standby before a timed compile, and reading the witness of which order each compile
// used. The first window's standby start hid a fault of the paired rows: an untimed pass came right before a timed
// one, and only the host whose standby was ready (B) saved the start. Both hosts now wait, outside the timing.

import { sleep as realSleep } from './common';
import type { Run, Sample } from './samples';

/** A host as the wait sees it: a name for the message, and its memory answer (null: not running). */
export interface WaitHost {
  name: string;
  memory(): Promise<{ standby?: 'none' | 'preparing' | 'ready' } | null>;
}

/**
 * Waits until every host's standby is ready; returns the milliseconds waited. After `limitMs` it throws, naming the
 * hosts and their states: a pair that hits the limit fails loudly, it is never timed. A host whose answer has no
 * standby state (a build without the probe) throws at once. A host that is not running has nothing to wait for.
 */
export async function waitForStandby(hosts: WaitHost[], limitMs = 5000, pollMs = 10, sleep: (ms: number) => Promise<void> = realSleep, now: () => number = () => performance.now()): Promise<number> {
  const t0 = now();
  for (;;) {
    const states: string[] = [];
    for (const h of hosts) {
      const m = await h.memory();
      if (m === null) {
        continue;
      }
      if (m.standby === undefined) {
        throw new Error(`host ${h.name} reports no standby state: build it with node scripts/build.mjs --speed-probe`);
      }
      if (m.standby !== 'ready') {
        states.push(`${h.name} ${m.standby}`);
      }
    }
    if (states.length === 0) {
      return Math.round(now() - t0);
    }
    if (now() - t0 >= limitMs) {
      throw new Error(`no ready standby after ${limitMs} ms (${states.join(', ')}): the pair is not timed`);
    }
    await sleep(pollMs);
  }
}

/** The witness fields of a result's probe record, or nothing when the host did not report them. */
export function witnessOf(probe: Record<string, number> | undefined): Pick<Sample, 'standbyEarly' | 'standbyOrder' | 'standbyAtArrival'> {
  const e = probe?.standbyEarly;
  const o = probe?.standbyOrder;
  const a = probe?.standbyAtArrival;
  return {
    ...(e === 0 || e === 1 ? { standbyEarly: e === 1 } : {}),
    ...(o === 0 || o === 1 ? { standbyOrder: o === 1 ? ('start' as const) : ('settle' as const) } : {}),
    ...(a === 0 || a === 1 || a === 2 ? { standbyAtArrival: (['none', 'preparing', 'ready'] as const)[a] } : {}),
  };
}

export interface WitnessOptions {
  /**
   * Rows (doc:mode) where side B may start the next standby early: the follow and flag rows (test/speed/README.md,
   * "The witness"). Never side A.
   */
  earlyOnB?: string[];
  /** Rows exempt from the early-start rule on both sides (doc:mode): a row built to start the next standby early. */
  exempt?: string[];
}

export interface WitnessResult {
  /** A bench fault: a missing field, or an early start on side A. The run is void, not judged. */
  faults: string[];
  /**
   * A half that fails: an early start on side B in a row that does not allow it. Counted per row; the pass rule's one
   * rerun applies.
   */
  failures: string[];
}

/**
 * The witness check the queue runs before it judges a run:
 *  - a sample with no `standbyEarly` is a bench fault (the host did not report, or the bench did not copy it);
 *  - an early start on side A (or in an unpaired run) is a bench fault, and the half is void;
 *  - an early start on side B in a row that does not allow it fails that half, counted per row.
 * Warm-up samples are read too: they run in the same host.
 */
export function witnessProblems(run: Run, o: WitnessOptions = {}): WitnessResult {
  const faults: string[] = [];
  const failures: string[] = [];
  const missing = run.samples.filter((s) => s.standbyEarly === undefined);
  if (missing.length > 0) {
    faults.push(`${missing.length} of ${run.samples.length} samples carry no standbyEarly field (first: ${missing[0].doc}:${missing[0].mode} ${missing[0].rep}${missing[0].variant ?? ''})`);
  }
  const exempt = o.exempt ?? [];
  const earlyBy = new Map<string, { A: number; B: number }>();
  for (const s of run.samples) {
    const row = `${s.doc}:${s.mode}`;
    if (s.standbyEarly === true && !exempt.includes(row)) {
      const n = earlyBy.get(row) ?? { A: 0, B: 0 };
      n[s.variant === 'B' ? 'B' : 'A']++;
      earlyBy.set(row, n);
    }
  }
  const onA = [...earlyBy].filter(([, n]) => n.A > 0);
  if (onA.length > 0) {
    faults.push(`${onA.reduce((t, [, n]) => t + n.A, 0)} compiles on side A started the next standby early where none may (${onA.slice(0, 6).map(([row, n]) => `${row} ${n.A}`).join(', ')})`);
  }
  for (const [row, n] of earlyBy) {
    if (n.B > 0 && !(o.earlyOnB ?? []).includes(row)) {
      failures.push(`${row}: ${n.B} compile${n.B === 1 ? '' : 's'} on side B started the next standby early where none may (this half fails)`);
    }
  }
  return { faults, failures };
}
