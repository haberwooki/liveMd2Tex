// The sequence of compiles in a live session (test/speed/README.md), and the replay of the pattern
// rule on it. The engine host lists each compile with its arrival and end (the speed probe's HostCompileRecord); the
// session runner adds the document, the pass kind and the trigger. From these:
// - per compile: the time since the previous end, whether the old order would have made it wait for a worker, whether
//   it was followed (the next compile arrived before a worker could start, or while it ran), and whether its
//   predecessor of the same kind was followed;
// - per session: the counts that tell how often follows happen, and how often they come in a row.
// The replay runs three versions of the rule over such a list and reports its flags, hits, misses and wasted flags,
// with the net gain per 100 compiles. It reads records only; nothing here starts an engine.

import type { HostCompileRecord } from '../../src/shared/engineJobs';
import { median } from './common';

/** What the session runner records per compile: the host's record, plus what only the session knows. */
export interface SessionCompile extends HostCompileRecord {
  doc: string;
  /** The scheduler's pass kind: quick or full. */
  kind: string;
  trigger: string;
  /** The start of this job's worker as it reported it (boot, instantiate, mount), ms; null when not reported. */
  startMs: number | null;
}

/** The start used when a session has not reported one yet: the middle of the measured 120 to 140 ms. */
export const DEFAULT_START_MS = 130;
/** How many earlier compiles the measured start is the median of. */
const START_WINDOW = 5;

/**
 * Whether a compile arrived after a pause, or right after the previous one: the threshold is one worker start
 * (test/speed/README.md, "Live sessions").
 */
export type ArrivalKind = 'afterPause' | 'rightAfter';

export interface SequenceRecord extends SessionCompile {
  /** Arrival minus the previous compile's end, ms (negative: it arrived while the previous ran); null for the first. */
  sinceEndMs: number | null;
  arrivalKind: ArrivalKind;
  /** The old order would have made this compile wait for a worker: it arrived sooner than one start after the previous end. */
  wouldWait: boolean;
  /** The next compile arrived sooner than one start after this one's end (or while it ran, which cancels it). */
  followed: boolean;
  /** Whether the last earlier compile of the same arrival kind was followed; null when there is none. */
  predecessorOfKindFollowed: boolean | null;
  /** The same for the last earlier compile of the same pass kind (quick or full). */
  predecessorOfPassKindFollowed: boolean | null;
}

/** The measured start before compile `i`: the median of the last few reported starts, else the default. */
export function measuredStart(compiles: Pick<SessionCompile, 'startMs'>[], i: number): number {
  const seen = compiles
    .slice(0, i)
    .map((c) => c.startMs)
    .filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0)
    .slice(-START_WINDOW);
  return seen.length > 0 ? median(seen) : DEFAULT_START_MS;
}

/** The compiles in arrival order, each with its derived fields. `margin` multiplies the threshold (the earlier draft of the rule used 1.5). */
export function sequenceOf(compiles: SessionCompile[], margin = 1): SequenceRecord[] {
  const sorted = [...compiles].sort((a, b) => a.arrivedAt - b.arrivedAt);
  const out: SequenceRecord[] = [];
  const lastFollowedByArrival = new Map<ArrivalKind, boolean>();
  const lastFollowedByPass = new Map<string, boolean>();
  for (const [i, c] of sorted.entries()) {
    const start = measuredStart(sorted, i) * margin;
    const prev = i > 0 ? sorted[i - 1] : null;
    const sinceEndMs = prev ? c.arrivedAt - prev.endedAt : null;
    const rightAfter = sinceEndMs !== null && sinceEndMs < start;
    const next = i + 1 < sorted.length ? sorted[i + 1] : null;
    const followed = next !== null && next.arrivedAt - c.endedAt < measuredStart(sorted, i + 1) * margin;
    const arrivalKind: ArrivalKind = rightAfter ? 'rightAfter' : 'afterPause';
    out.push({
      ...c,
      sinceEndMs,
      arrivalKind,
      wouldWait: rightAfter,
      followed,
      predecessorOfKindFollowed: lastFollowedByArrival.get(arrivalKind) ?? null,
      predecessorOfPassKindFollowed: lastFollowedByPass.get(c.kind) ?? null,
    });
    lastFollowedByArrival.set(arrivalKind, followed);
    lastFollowedByPass.set(c.kind, followed);
  }
  return out;
}

export interface SessionCounts {
  compiles: number;
  /** Started within 150 ms of the previous one's end (or while it ran). */
  within150ms: number;
  /** Started within one worker start of the previous one's end (or while it ran): the old order makes these wait. */
  withinStart: number;
  /** Compiles whose worker was not ready when the job arrived (warm false), and their waits for it, ms. */
  waitedForWorker: number;
  waitsMs: number[];
  cancelled: number;
  followed: number;
  /** Followed compiles whose predecessor of the same arrival kind was followed too: the figure that decides the rule. */
  followedAfterFollowed: number;
}

export function countsOf(records: SequenceRecord[]): SessionCounts {
  const gap = (r: SequenceRecord) => r.sinceEndMs;
  const waited = records.filter((r) => r.warm === false);
  return {
    compiles: records.length,
    within150ms: records.filter((r) => gap(r) !== null && (gap(r) as number) < 150).length,
    withinStart: records.filter((r) => r.wouldWait).length,
    waitedForWorker: waited.length,
    waitsMs: waited.map((r) => r.waitForPrepareMs ?? NaN).filter(Number.isFinite),
    cancelled: records.filter((r) => r.cancelled).length,
    followed: records.filter((r) => r.followed).length,
    followedAfterFollowed: records.filter((r) => r.followed && r.predecessorOfKindFollowed === true).length,
  };
}

export type RuleVariant = 'built' | 'keyed' | 'margin';

/** The three versions the choice of the rule replays: as built (4.1), keyed by document and pass kind, and with a margin of half a start on the threshold (1.5 starts, the earlier draft of the rule). */
export const RULE_VARIANTS: Record<RuleVariant, string> = {
  built: 'the rule as built: one answer per arrival kind, a threshold of one measured start',
  keyed: 'the answer kept per document and pass kind as well',
  margin: 'a margin of half a start on the threshold, as the earlier draft had',
};

export interface ReplayResult {
  variant: RuleVariant;
  compiles: number;
  flags: number;
  /** Flagged and followed. */
  hits: number;
  /** Followed (and made to wait by the old order) but not flagged. */
  misses: number;
  /** Flagged and not followed. */
  wasted: number;
  /** (hits x (W - c) - wasted x c) / compiles x 100, ms per 100 compiles. */
  netPer100Ms: number;
}

/**
 * Replays a variant of the rule over one session's compiles in arrival order. The host keeps one yes or no per
 * arrival kind (per kind, document and pass kind for `keyed`): was the last compile of this kind followed right
 * after? When a compile arrives, the previous compile's answer is set first (was this arrival right after it?); then
 * the compile starts the next standby early when its own kind's answer is yes (a flag). A hit also needs the follow to
 * be real, judged with the measured start and no margin: W is only gained if the old order would have made it wait.
 */
export function replay(compiles: SessionCompile[], variant: RuleVariant, w: number, c: number): ReplayResult {
  const margin = variant === 'margin' ? 1.5 : 1;
  const sorted = [...compiles].sort((a, b) => a.arrivedAt - b.arrivedAt);
  const answers = new Map<string, boolean>();
  const keyOf = (r: { arrivalKind: ArrivalKind; doc: string; kind: string }) => (variant === 'keyed' ? `${r.arrivalKind}|${r.doc}|${r.kind}` : r.arrivalKind);
  let flags = 0;
  let hits = 0;
  let wasted = 0;
  let misses = 0;
  let previousKey: string | null = null;
  for (const [i, comp] of sorted.entries()) {
    const start = measuredStart(sorted, i);
    const prev = i > 0 ? sorted[i - 1] : null;
    const since = prev ? comp.arrivedAt - prev.endedAt : null;
    if (previousKey !== null && since !== null) {
      answers.set(previousKey, since < start * margin);
    }
    const arrivalKind: ArrivalKind = since !== null && since < start * margin ? 'rightAfter' : 'afterPause';
    const key = keyOf({ arrivalKind, doc: comp.doc, kind: comp.kind });
    const flagged = answers.get(key) === true;
    const next = i + 1 < sorted.length ? sorted[i + 1] : null;
    const reallyFollowed = next !== null && next.arrivedAt - comp.endedAt < measuredStart(sorted, i + 1);
    if (flagged) {
      flags++;
      if (reallyFollowed) {
        hits++;
      } else {
        wasted++;
      }
    } else if (reallyFollowed) {
      misses++;
    }
    previousKey = key;
  }
  const n = Math.max(1, sorted.length);
  return { variant, compiles: sorted.length, flags, hits, misses, wasted, netPer100Ms: Math.round(((hits * (w - c) - wasted * c) / n) * 100 * 10) / 10 };
}

/** The fewest flagged compiles over all sessions that let the replay decide. */
export const MIN_FLAGS_TO_DECIDE = 10;

export interface ReplayVerdict {
  results: ReplayResult[];
  totalFlags: number;
  /** go (above zero), stop (below zero), cannot decide (fewer than MIN_FLAGS_TO_DECIDE flags in all, or exactly zero). */
  decision: 'go' | 'stop' | 'cannot decide';
}

/** Replays each variant over every session, sums them, and decides on the rule as built (the other two are reported for comparison). */
export function replayAll(sessions: SessionCompile[][], w: number, c: number): ReplayVerdict {
  const variants: RuleVariant[] = ['built', 'keyed', 'margin'];
  const results = variants.map((variant) => {
    const parts = sessions.map((s) => replay(s, variant, w, c));
    const compiles = parts.reduce((n, p) => n + p.compiles, 0);
    const sum = (f: (p: ReplayResult) => number) => parts.reduce((n, p) => n + f(p), 0);
    const hits = sum((p) => p.hits);
    const wasted = sum((p) => p.wasted);
    return {
      variant,
      compiles,
      flags: sum((p) => p.flags),
      hits,
      misses: sum((p) => p.misses),
      wasted,
      netPer100Ms: compiles === 0 ? 0 : Math.round(((hits * (w - c) - wasted * c) / compiles) * 100 * 10) / 10,
    };
  });
  const built = results[0];
  const decision = built.flags < MIN_FLAGS_TO_DECIDE || built.netPer100Ms === 0 ? 'cannot decide' : built.netPer100Ms > 0 ? 'go' : 'stop';
  return { results, totalFlags: built.flags, decision };
}
