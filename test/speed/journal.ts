// The journal of a benchmark shard (test/speed/README.md, "Measuring speed in batches"). bench.js, given --journal, appends
// one line for each finished block (the pairs between two host restarts), flushed as it ends, so that a run which is
// stopped or killed keeps every block it finished. The state of a ledger is these files and nothing else.
//
// A block's line holds its samples, the host restarts, the power readings taken since the last line (the last of them
// taken right after the block ended), and the carried state of the row, which the next block of the row starts from:
// a shard that resumes a row loads it, so a resumed block starts from the state an uninterrupted run would have had
// (gate review, change 1). A torn last line (a kill during the write) is dropped; a bad line anywhere else is an error.

import { existsSync, readFileSync } from 'node:fs';
import type { DocumentState } from '../../src/extension/compile/pipeline';
import type { HostRestart, PowerMode, PowerReading, Run, RunMachine, Sample } from './samples';

/** A DocumentState as JSON: the .aux files in base64. */
export interface SerializedState {
  aux: { path: string; data: string }[];
  bibFingerprints: Record<string, string>;
  bibtexPending?: boolean;
}

export const serializeState = (s: DocumentState | undefined): SerializedState | null =>
  s ? { aux: s.aux.map((f) => ({ path: f.path, data: Buffer.from(f.data).toString('base64') })), bibFingerprints: s.bibFingerprints, ...(s.bibtexPending === undefined ? {} : { bibtexPending: s.bibtexPending }) } : null;

export const deserializeState = (s: SerializedState | null | undefined): DocumentState | undefined =>
  s ? { aux: s.aux.map((f) => ({ path: f.path, data: new Uint8Array(Buffer.from(f.data, 'base64')) })), bibFingerprints: s.bibFingerprints, ...(s.bibtexPending === undefined ? {} : { bibtexPending: s.bibtexPending }) } : undefined;

/**
 * What a row carries from one block to the next in the bench process: the document's own state, the partner
 * document's state in the alternate row (pState) and in the first-compile row with --prepare-next (otherState).
 */
export interface Carry {
  state: SerializedState | null;
  pState?: SerializedState | null;
  otherState?: SerializedState | null;
}

export interface HeaderLine {
  type: 'header';
  version: 1;
  shard: string;
  gen: number;
  cells: string[];
  blocks: [number, number] | null;
  label: string;
  started: string;
  machine: RunMachine & Record<string, unknown>;
}

export interface BlockLine {
  type: 'block';
  doc: string;
  mode: string;
  block: number;
  /** The first and the last repetition of the block (global numbers within the row). */
  reps: [number, number];
  startedAt: number;
  endedAt: number;
  samples: Sample[];
  hostRestarts: HostRestart[];
  /** Power readings since the last line; the last was taken right after `endedAt`. */
  power: PowerReading[];
  carry: Carry | null;
}

export interface RowLine {
  type: 'row';
  doc: string;
  memory?: unknown;
  preambleChecks?: unknown;
  preamblePassesRun?: unknown;
  preambleCounts?: unknown;
  failed?: string;
}

export interface EndLine {
  type: 'end';
  finished: string;
  status: 'finished' | 'stopped';
  reason?: string;
  power: PowerReading[];
  powerModeEnd?: PowerMode;
  hostStarts: { ms: number; host?: string }[];
  freeMemMBAtEnd: number;
}

export type JournalLine = HeaderLine | BlockLine | RowLine | EndLine;

/** The longest a block may go with no power reading after its end (the watcher reads about every 30 s). */
export const BLOCK_POWER_WINDOW_S = 90;

/** The lines of a journal and whether its last line was torn (and dropped). A bad line before the last throws. */
export function readJournal(file: string): { lines: JournalLine[]; torn: boolean } {
  if (!existsSync(file)) {
    return { lines: [], torn: false };
  }
  const rows = readFileSync(file, 'utf8').split('\n');
  // A final newline leaves an empty last element; anything else after the last newline is a line being written.
  const ended = rows.at(-1) === '';
  const text = ended ? rows.slice(0, -1) : rows;
  const lines: JournalLine[] = [];
  let torn = false;
  text.forEach((row, i) => {
    if (row.trim() === '') {
      return;
    }
    try {
      const v = JSON.parse(row) as JournalLine;
      if (typeof v !== 'object' || v === null || typeof v.type !== 'string') {
        throw new Error('not a journal line');
      }
      // Complete JSON without its newline (the kill came between the text and the newline) is still a whole line.
      lines.push(v);
    } catch (err) {
      if (i === text.length - 1) {
        torn = true;
        return;
      }
      throw new Error(`${file}: line ${i + 1} is not a journal line (${err instanceof Error ? err.message : String(err)})`, { cause: err });
    }
  });
  return { lines, torn };
}

/**
 * Whether a block has its closing power reading: a reading at or after its end, within 90 s of it, and every reading
 * from the block's own span on is mains. A system with no watcher (not Windows) passes; a run made on Windows
 * records one (compare.ts's rule for a whole run).
 */
export function blockPowerProblem(block: BlockLine, readings: PowerReading[], platform: string | undefined): string | null {
  if (!(platform ?? '').startsWith('win32')) {
    return null;
  }
  const end = block.endedAt;
  const after = readings.filter((r) => Date.parse(r.at) >= end - 1000);
  if (after.length === 0) {
    return 'no power reading at or after the block\'s end';
  }
  const first = Math.min(...after.map((r) => Date.parse(r.at)));
  if (first - end > BLOCK_POWER_WINDOW_S * 1000) {
    return `the first power reading after the block came ${Math.round((first - end) / 1000)} s later`;
  }
  const span = readings.filter((r) => Date.parse(r.at) >= block.startedAt - 1000 && Date.parse(r.at) <= first);
  const off = span.filter((r) => r.status !== 2 && r.status !== null);
  if (off.length > 0) {
    return `a power reading in the block's span was not mains (status ${String(off[0].status)})`;
  }
  return null;
}

export interface JournalRead {
  header: HeaderLine;
  /** Blocks whose line is whole and that have their closing power reading, in journal order. */
  blocks: BlockLine[];
  /** Blocks with a whole line but no closing power reading (a kill between the line and the reading), and why. */
  unpowered: { block: BlockLine; why: string }[];
  rows: RowLine[];
  end: EndLine | null;
  torn: boolean;
  /** Every power reading in the journal, in order. */
  readings: PowerReading[];
}

/** A journal read into its parts; null for a file with no header (nothing was started). */
export function readShard(file: string): JournalRead | null {
  const { lines, torn } = readJournal(file);
  const header = lines.find((l): l is HeaderLine => l.type === 'header');
  if (!header) {
    return null;
  }
  const end = lines.find((l): l is EndLine => l.type === 'end') ?? null;
  const readings = [...((header.machine.power?.readings as PowerReading[] | undefined) ?? []), ...lines.flatMap((l) => (l.type === 'block' || l.type === 'end' ? l.power : []))];
  const blocks: BlockLine[] = [];
  const unpowered: { block: BlockLine; why: string }[] = [];
  for (const l of lines) {
    if (l.type !== 'block') {
      continue;
    }
    const why = blockPowerProblem(l, readings, header.machine.platform);
    if (why) {
      unpowered.push({ block: l, why });
    } else {
      blocks.push(l);
    }
  }
  return { header, blocks, unpowered, rows: lines.filter((l): l is RowLine => l.type === 'row'), end, torn, readings };
}

/**
 * The result file of a shard that did not end cleanly (stopped, killed), made from its journal: the same shape as the
 * file bench.js writes, so compare.js and the older tools read it. Null for a journal with no header. Only blocks with
 * their closing power reading are in it.
 */
export function recover(file: string): Run | null {
  const j = readShard(file);
  if (!j) {
    return null;
  }
  const machine = { ...j.header.machine, power: { readings: j.readings } } as RunMachine;
  const last = j.blocks.at(-1);
  const rowOf = <K extends keyof RowLine>(k: K) => Object.fromEntries(j.rows.filter((r) => r[k] !== undefined).map((r) => [r.doc, r[k]]));
  const failed = j.rows.filter((r) => r.failed).map((r) => ({ doc: r.doc, error: r.failed as string }));
  const memory = rowOf('memory');
  const checks = rowOf('preambleChecks');
  const passes = rowOf('preamblePassesRun');
  const counts = rowOf('preambleCounts');
  if (j.end?.powerModeEnd) {
    machine.powerModeEnd = j.end.powerModeEnd;
  }
  return {
    label: j.header.label,
    started: j.header.started,
    finished: j.end?.finished ?? (last ? new Date(last.endedAt).toISOString() : j.header.started),
    machine,
    samples: j.blocks.flatMap((b) => b.samples),
    hostStarts: j.end?.hostStarts ?? [],
    hostRestarts: j.blocks.flatMap((b) => b.hostRestarts),
    memory: memory as Run['memory'],
    ...(Object.keys(checks).length > 0 ? { preambleChecks: checks as Run['preambleChecks'] } : {}),
    ...(Object.keys(passes).length > 0 ? { preamblePassesRun: passes as Run['preamblePassesRun'] } : {}),
    ...(Object.keys(counts).length > 0 ? { preambleCounts: counts as Run['preambleCounts'] } : {}),
    ...(failed.length > 0 ? { failedRows: failed } : {}),
    shard: { id: j.header.shard, blocks: j.header.blocks, ...(j.end?.status === 'stopped' ? { stopped: j.end.reason ?? 'stopped' } : {}) },
  };
}
