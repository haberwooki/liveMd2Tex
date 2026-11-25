// The timers table of a result file (test/speed/README.md): per row and side, the medians of the
// timers a window reads beside the pass rule: wall time, the wait for a worker (hiddenWaitMs), the wait for a ready
// standby (standbyWaitMs), the start's parts, the parts after an XeLaTeX job's last TeX pass with their share of the
// compile, and how many compiles started the next standby early (the witness). It also prints N's early-run timers
// (when the file has them) and the host's peak memory per document. It reads a result file only.
//
//   node out/test/speed/timers.js RESULT.json > RESULT.timers.txt

import { readFileSync } from 'node:fs';
import { median, r1 } from './common';
import { kept, type Run, type Sample } from './samples';

const med = (xs: (number | undefined | null)[]): number => median(xs.filter((x): x is number => typeof x === 'number'));
const cell = (x: number): string => (Number.isFinite(x) ? String(r1(x)) : '-');

/** The fields of N's early run (its branch's Sample); absent on the base. */
interface EarlyFields {
  earlyUsed?: boolean;
  earlyReason?: string | null;
  earlyJoinMs?: number | null;
  earlyReachMs?: number | null;
  earlyWakeMs?: number | null;
}

/** A row's samples on one side: the kept samples whose variant is `which` (an unpaired run's samples are side A). */
function side(samples: Sample[], doc: string, mode: string, which: 'A' | 'B'): Sample[] {
  return samples.filter((s) => s.doc === doc && s.mode === mode && (s.variant ?? 'A') === which);
}

/** The table as lines of Markdown. */
export function timersTable(run: Run): string[] {
  const samples = kept(run.samples);
  const rows = [...new Set(samples.map((s) => `${s.doc}:${s.mode}`))];
  const paired = samples.some((s) => s.variant === 'B');
  const sides = paired ? (['A', 'B'] as const) : (['A'] as const);
  const lines: string[] = [];
  lines.push(`timers of ${run.label}${paired ? ' (A / B)' : ''}`);
  lines.push('');
  lines.push('| row | n | wall ms | wait for a worker (hiddenWaitMs) | wait for a ready standby (standbyWaitMs) | early starts of the next standby (of n) | worker boot | mount of files | header copy |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  const pair = (a: number, b: number) => (paired ? `${cell(a)} / ${cell(b)}` : cell(a));
  for (const row of rows) {
    const [doc, mode] = row.split(':');
    const a = side(samples, doc, mode, 'A');
    const b = side(samples, doc, mode, 'B');
    const early = (xs: Sample[]) => (xs.some((s) => s.standbyEarly === undefined) ? '?' : String(xs.filter((s) => s.standbyEarly).length));
    const parts = (f: (s: Sample) => number | undefined) => pair(med(a.map(f)), med(b.map(f)));
    lines.push(
      `| ${row} | ${a.length}${paired ? ` / ${b.length}` : ''} | ${parts((s) => s.serviceMs)} | ${parts((s) => s.hiddenWaitMs)} | ${parts((s) => s.standbyWaitMs)} | ${paired ? `${early(a)} / ${early(b)}` : early(a)} | ${parts((s) => s.workerBootMs)} | ${parts((s) => s.prepMountFilesMs)} | ${parts((s) => s.prepHeaderCopyMs)} |`,
    );
  }
  const xe = rows.filter((row) => samples.some((s) => `${s.doc}:${s.mode}` === row && s.afterTex));
  if (xe.length > 0) {
    lines.push('', 'After the last TeX pass (XeLaTeX), median ms and share of the compile', '');
    lines.push('| row | side | restore before xdvipdfmx | start-up | run | run CPU | restore after | read the PDF | total | share of the compile |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const row of xe) {
      const [doc, mode] = row.split(':');
      for (const which of sides) {
        const xs = side(samples, doc, mode, which).filter((s) => s.afterTex);
        if (xs.length === 0) {
          continue;
        }
        const f = (g: (t: NonNullable<Sample['afterTex']>) => number) => med(xs.map((s) => (s.afterTex ? g(s.afterTex) : undefined)));
        const total = med(xs.map((s) => (s.afterTex ? s.afterTex.restoreBeforeMs + s.afterTex.startupMs + s.afterTex.runMs + s.afterTex.restoreAfterMs + s.afterTex.readPdfMs : undefined)));
        const wall = med(xs.map((s) => s.serviceMs));
        lines.push(
          `| ${row} | ${which} | ${cell(f((t) => t.restoreBeforeMs))} | ${cell(f((t) => t.startupMs))} | ${cell(f((t) => t.runMs))} | ${cell(f((t) => t.runCpuMs))} | ${cell(f((t) => t.restoreAfterMs))} | ${cell(f((t) => t.readPdfMs))} | ${cell(total)} | ${cell((100 * total) / wall)} % |`,
        );
      }
    }
  }
  const follows = samples.filter((s) => s.untimed);
  if (follows.length > 0) {
    lines.push('', 'The untimed pass before each follow (median ms; passes cancelled)', '', '| row | side | length | cancelled |', '|---|---|---|---|');
    for (const row of [...new Set(follows.map((s) => `${s.doc}:${s.mode}`))]) {
      const [doc, mode] = row.split(':');
      for (const which of sides) {
        const xs = side(samples, doc, mode, which).filter((s) => s.untimed);
        if (xs.length > 0) {
          lines.push(`| ${row} | ${which} | ${cell(med(xs.map((s) => s.untimed?.ms)))} | ${xs.filter((s) => s.untimed?.cancelled).length} of ${xs.length} |`);
        }
      }
    }
  }
  // N's early run (present only in a result file of N's branch): the share of compiles it served, the reasons it did
  // not, and its reach and join times, per row and side.
  const early = samples.filter((s) => (s as Sample & EarlyFields).earlyUsed !== undefined);
  if (early.length > 0) {
    lines.push('', "N's early run (median ms; used share; reasons)", '', '| row | side | n | used | reasons | earlyReachMs | earlyJoinMs | earlyWakeMs |', '|---|---|---|---|---|---|---|---|');
    for (const row of [...new Set(early.map((s) => `${s.doc}:${s.mode}`))]) {
      const [doc, mode] = row.split(':');
      for (const which of sides) {
        const xs = side(samples, doc, mode, which).filter((s) => (s as Sample & EarlyFields).earlyUsed !== undefined) as (Sample & EarlyFields)[];
        if (xs.length === 0) {
          continue;
        }
        const reasons = new Map<string, number>();
        for (const x of xs.filter((s) => !s.earlyUsed)) {
          reasons.set(x.earlyReason ?? 'none given', (reasons.get(x.earlyReason ?? 'none given') ?? 0) + 1);
        }
        const used = xs.filter((s) => s.earlyUsed).length;
        lines.push(
          `| ${row} | ${which} | ${xs.length} | ${used} of ${xs.length} (${Math.round((100 * used) / xs.length)} %) | ${reasons.size === 0 ? '-' : [...reasons].map(([k, v]) => `${k} ${v}`).join(', ')} | ${cell(med(xs.map((s) => s.earlyReachMs)))} | ${cell(med(xs.map((s) => s.earlyJoinMs)))} | ${cell(med(xs.map((s) => s.earlyWakeMs)))} |`,
        );
      }
    }
  }
  // Peak memory per document (rule 3.3.8): the host's peak resident set after the document's rows, per side.
  const docs = Object.entries(run.memory ?? {});
  if (docs.length > 0) {
    const mib = (m: { maxRss?: number } | null | undefined) => (typeof m?.maxRss === 'number' ? String(Math.round(m.maxRss / 1048576)) : '-');
    lines.push('', 'Peak memory of the engine host after each document (MiB; the host restarts every few pairs, so this is the peak of its last stretch)', '', paired ? '| document | A | B | B - A |' : '| document | A |', paired ? '|---|---|---|---|' : '|---|---|');
    for (const [doc, m] of docs) {
      const diff = typeof m.A?.maxRss === 'number' && typeof m.B?.maxRss === 'number' ? String(Math.round((m.B.maxRss - m.A.maxRss) / 1048576)) : '-';
      lines.push(paired ? `| ${doc} | ${mib(m.A)} | ${mib(m.B)} | ${diff} |` : `| ${doc} | ${mib(m.A)} |`);
    }
  }
  return lines;
}

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: timers.js RESULT.json');
    process.exit(2);
  }
  console.log(timersTable(JSON.parse(readFileSync(file, 'utf8')) as Run).join('\n'));
}
