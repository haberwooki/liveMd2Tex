// The replay of the pattern rule on recorded live sessions (test/speed/README.md). It reads the
// session runner's result files (session.ts) and prints, for each version of the rule, its flags, hits, misses and
// wasted flags, and the net gain per 100 compiles. The thresholds are fixed here, before any data:
//   W = 86.5 ms (the least follow gain measured), c = the overlap cost given with --c (the measures' reference; 2 ms
//   only when m1 showed no cost), at least 10 flagged compiles in all to decide, a net gain above zero for the rule as built.
//
//   node out/test/speed/replay.js [--w 86.5] --c 15 --c-from "m1b R" SESSION.json...
// --c and --c-from are required: c comes from the measures' reference R, never from a default.

import { readFileSync } from 'node:fs';
import { replayAll, MIN_FLAGS_TO_DECIDE, RULE_VARIANTS, sequenceOf, type SessionCompile } from './sequence';

export const DEFAULT_W_MS = 86.5;

export interface ReplayArgs {
  w: number;
  c: number;
  /** Where c came from (a few words): the measures' reference R, or "m1 shows no cost". Printed in the verdict line. */
  cFrom: string;
  files: string[];
}

/**
 * The replay's arguments. The overlap cost --c and its source --c-from are required: the plan takes c from the
 * measures' reference R, and a replay that leaves c out would lean toward "go". Returns an error text when they are not given.
 */
export function parseReplayArgs(argv: string[]): ReplayArgs | { error: string } {
  const value = (name: string): string | null => {
    const at = argv.indexOf(name);
    const v = at < 0 ? undefined : argv[at + 1];
    return v === undefined || v.trim() === '' || v.startsWith('--') ? null : v;
  };
  const c = value('--c');
  if (c === null || !Number.isFinite(Number(c))) {
    return { error: '--c is required: the overlap cost in ms, from the reference R of the measures (use 2 only when m1 shows no cost)' };
  }
  const cFrom = value('--c-from');
  if (cFrom === null) {
    return { error: '--c-from is required: say where c came from (for example "m1b R" or "m1 shows no cost")' };
  }
  const w = value('--w');
  if (w !== null && !Number.isFinite(Number(w))) {
    return { error: '--w needs a number' };
  }
  const valued = new Set(['--w', '--c', '--c-from']);
  const files = argv.filter((a, i) => !a.startsWith('--') && !valued.has(argv[i - 1]));
  return files.length === 0 ? { error: 'give the session result files' } : { w: w === null ? DEFAULT_W_MS : Number(w), c: Number(c), cFrom, files };
}

function main(): void {
  const parsed = parseReplayArgs(process.argv.slice(2));
  if ('error' in parsed) {
    console.error(parsed.error);
    process.exit(2);
  }
  const { w, c, cFrom, files } = parsed;
  const sessions = files.map((f) => (JSON.parse(readFileSync(f, 'utf8')) as { sequence: SessionCompile[] }).sequence);
  // The records hold the derived fields too; the replay reads the raw ones and derives its own.
  const verdict = replayAll(
    sessions.map((s) => sequenceOf(s)),
    w,
    c,
  );
  console.log(`replay of the pattern rule on ${files.length} session${files.length === 1 ? '' : 's'}: W ${w} ms, c ${c} ms (from ${cFrom})`);
  console.log('| version | compiles | flags | hits | misses | wasted flags | net per 100 compiles, ms |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of verdict.results) {
    console.log(`| ${r.variant}: ${RULE_VARIANTS[r.variant]} | ${r.compiles} | ${r.flags} | ${r.hits} | ${r.misses} | ${r.wasted} | ${r.netPer100Ms} |`);
  }
  console.log(`decision on the rule as built: ${verdict.decision.toUpperCase()} (${verdict.totalFlags} flags; at least ${MIN_FLAGS_TO_DECIDE} are needed to decide; c ${c} ms from ${cFrom})`);
}

if (require.main === module) {
  main();
}
