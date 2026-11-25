// The benchmark's options and its start-load report (test/speed/README.md). They live apart from
// the benchmark itself (bench.ts), which starts the engine's files by name, so that they and their unit test know no
// engine file name.

import * as path from 'node:path';
import { defaultOut } from './common';
import type { Mode, ReportedLoad } from './samples';

export interface BenchArgs {
  label: string;
  docs: string[] | null;
  modes: Mode[];
  reps: Record<Mode, number>;
  pauseMs: number;
  hostStarts: number;
  /** Flags for every engine host (repeatable; a flag starts with "--"). */
  hostArgs: string[];
  render: boolean;
  /** --keep-pdfs DIR: write each sample's PDF there (optional; the samples record pdfSha and pdfTail either way). */
  keepPdfs: string | null;
  out: string;
  /** A data folder (core.data, core.index.json) instead of the staged image. */
  data: string | null;
  /** Paired in one engine host: B's worker switches (the job's .speed.json). */
  ab: string | null;
  /** Paired between two engine hosts: whether --ab-host was given, and B's extra flags ("none": no flag). */
  abHostGiven: boolean;
  abHost: string[];
  /** Paired between two engine hosts: B mounts this data folder's image. */
  abData: string | null;
  /** Paired between two engine hosts: B's extra environment variables. */
  abEnv: Record<string, string>;
  /** An engine folder for A (and B unless --ab-engine), instead of dist/engine. */
  engine: string | null;
  /** Paired between two engine hosts: B's engine folder. */
  abEngine: string | null;
  maxBusy: number;
  minFreeMB: number;
  /** The least free memory at the start of a run, MB: below it the benchmark does not start. */
  minStartFreeMB: number;
  retries: number;
  /**
   * Two hosts: restart both every this many pairs within a row, in alternating order. Each host keeps its own speed
   * while it runs, so a 16-pair row needs 4 blocks, 2 in each start order.
   */
  restartEvery: number;
  /** The follow row: how long its untimed quick pass may run before it is cancelled, ms (0: cancelled at once). */
  followCancelMs: number;
  /**
   * TeX's frozen clock for both hosts (fix 1c): "fixed" (assets.ts FIXED_DATES, 2023-11-14), "auto" (12:00 UTC on
   * the run's local date, made fresh for the run), or an epoch in seconds. A calibration and its test use one epoch:
   * the test is given the calibration's (bench.js prints it and the result file records it).
   */
  epoch: 'fixed' | 'auto' | string;
  /**
   * Fix 1h: before each timed cold, quick or save compile, wait (outside the timing) until each host's standby is
   * ready, at most this many ms; 0 turns the wait off (--no-standby-wait). Follow and fresh rows never wait: the
   * follow row measures the very wait, and a fresh row starts its host on purpose.
   */
  standbyWaitMs: number;
  /**
   * Quick passes ask for an early run of the next quick pass (CompileJob.prepareNext), as the extension does with
   * the setting on; before each timed compile the benchmark waits until no early run is still in its preamble in
   * either host. A host whose environment has LIVEMD2TEX_SPEED_EARLY=off ignores the field.
   */
  prepareNext: boolean;
  /**
   * With --prepare-next: do not wait for the hosts to be idle before a timed compile, so a job can meet host B's early
   * run still in its preamble (the slow path). Such a row is read as a measure of that path, not judged: host B's
   * background work can then overlap host A's timed compile.
   */
  idleWait: boolean;
  /** --ab '{"preamble":"on"}': B's quick passes ask for the preamble format (docs/DESIGN.md, "The preamble format"). */
  preamble: boolean;
  /**
   * The preamble format's untimed passes, on both sides, in its test and in its calibration alike: two before a
   * document's timed quick pairs (with the switch, they make the host check and store B's format) and two of a new
   * preamble before each timed cold and save compile (with the switch, they leave a check running on B).
   */
  preamblePasses: boolean;
  /**
   * Ledger runs (test/speed/README.md, "Measuring speed in batches"): only blocks FROM to TO of each row (a block is
   * --restart-every pairs; a row with fewer blocks runs the ones it has). null: the whole row.
   */
  blocks: [number, number] | null;
  /** Append one line per finished block to this file (journal.ts). */
  journal: string | null;
  /** A file whose existence asks the run to end at the end of the block in progress (exit 6). */
  stopFile: string | null;
  /** The carried state of each row at the first block asked for: a JSON file from the ledger (journal.ts, Carry). */
  carry: string | null;
  /** The shard's id and generation, and the cells it runs, as the ledger named them (recorded in the journal). */
  shard: string | null;
  gen: number;
  cells: string[];
}

/** Options whose value is itself a flag (it starts with "--"). */
const FLAG_VALUED = new Set(['--host-arg', '--ab-host']);
const MODES: Mode[] = ['cold', 'quick', 'save', 'fresh', 'follow', 'alternate'];

/** Reads bench.js's arguments; throws on a missing value, a value that is not a number where one is due, or an unknown option or mode. */
export function parseBenchArgs(argv: string[]): BenchArgs {
  const a: BenchArgs = {
    label: 'run',
    docs: null,
    modes: ['cold', 'quick', 'save'],
    reps: { warmup: 1, cold: 3, quick: 7, save: 3, fresh: 3, follow: 7, alternate: 7 },
    pauseMs: 1000,
    hostStarts: 3,
    hostArgs: [],
    render: true,
    keepPdfs: null,
    out: defaultOut,
    data: null,
    ab: null,
    abHostGiven: false,
    abHost: [],
    abData: null,
    abEnv: {},
    engine: null,
    abEngine: null,
    maxBusy: 40,
    minFreeMB: 1000,
    minStartFreeMB: 3000,
    retries: 3,
    restartEvery: 4,
    followCancelMs: 400,
    epoch: 'fixed',
    standbyWaitMs: 5000,
    prepareNext: false,
    idleWait: true,
    preamble: false,
    preamblePasses: false,
    blocks: null,
    journal: null,
    stopFile: null,
    carry: null,
    shard: null,
    gen: 0,
    cells: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    const v = () => {
      const next = argv[++i];
      if (next === undefined || next === '' || (next.startsWith('--') && !FLAG_VALUED.has(name))) {
        throw new Error(`${name} needs a value`);
      }
      return next;
    };
    /** A number in [lo, hi]; whole when `whole`. */
    const num = (lo: number, hi = Infinity, whole = false) => {
      const s = v();
      const n = Number(s);
      if (s.trim() === '' || !Number.isFinite(n) || n < lo || n > hi || (whole && !Number.isInteger(n))) {
        throw new Error(`${name} needs ${whole ? 'a whole number' : 'a number'} from ${lo}${hi === Infinity ? ' up' : ` to ${hi}`}, not ${s}`);
      }
      return n;
    };
    const count = () => num(1, Infinity, true);
    switch (name) {
      case '--label': a.label = v(); break;
      case '--docs': a.docs = v().split(',').filter(Boolean); break;
      case '--modes': a.modes = v().split(',').filter(Boolean) as Mode[]; break;
      case '--cold': a.reps.cold = count(); break;
      case '--quick': a.reps.quick = count(); break;
      case '--save': a.reps.save = count(); break;
      case '--fresh': a.reps.fresh = count(); break;
      case '--follow': a.reps.follow = count(); break;
      case '--follow-cancel': a.followCancelMs = num(0); break;
      case '--no-standby-wait': a.standbyWaitMs = 0; break;
      case '--standby-wait': a.standbyWaitMs = num(1); break;
      case '--epoch': {
        const e = v();
        // Seconds since 1970 as a whole number from year 2001 to 2100, so a stray value cannot name a day by accident.
        if (e !== 'fixed' && e !== 'auto' && !(/^\d{10}$/.test(e) && Number(e) >= 1e9 && Number(e) < 4.1e9)) {
          throw new Error(`--epoch takes fixed, auto or an epoch in seconds (10 digits), not ${e}`);
        }
        a.epoch = e;
        break;
      }
      case '--alternate': a.reps.alternate = count(); break;
      case '--prepare-next': a.prepareNext = true; break;
      case '--no-idle-wait': a.idleWait = false; break;
      case '--pause': a.pauseMs = num(0); break;
      case '--host-starts': a.hostStarts = num(0, Infinity, true); break;
      case '--host-arg': a.hostArgs.push(v()); break;
      case '--no-render': a.render = false; break;
      case '--keep-pdfs': a.keepPdfs = path.resolve(v()); break;
      case '--out': a.out = path.resolve(v()); break;
      case '--data': a.data = path.resolve(v()); break;
      case '--ab': a.ab = v(); break;
      case '--ab-host': {
        // "none": a second engine host with no extra flag (an A/A calibration of two hosts).
        a.abHostGiven = true;
        const flag = v();
        if (flag !== 'none') {
          a.abHost.push(flag);
        }
        break;
      }
      case '--ab-data': a.abData = path.resolve(v()); break;
      case '--ab-env': {
        const [k, ...rest] = v().split('=');
        if (!k || rest.length === 0) {
          throw new Error(`--ab-env needs KEY=VALUE, not ${k}`);
        }
        a.abEnv[k] = rest.join('=');
        break;
      }
      case '--engine': a.engine = path.resolve(v()); break;
      case '--ab-engine': a.abEngine = path.resolve(v()); break;
      case '--max-busy': a.maxBusy = num(0, 100); break;
      case '--min-free-mb': a.minFreeMB = num(0); break;
      case '--min-start-free-mb': a.minStartFreeMB = num(0); break;
      case '--retries': a.retries = num(0, Infinity, true); break;
      case '--restart-every': a.restartEvery = count(); break;
      case '--preamble-passes': a.preamblePasses = true; break;
      case '--blocks': {
        const m = /^(\d+)-(\d+)$/.exec(v());
        if (!m || Number(m[1]) > Number(m[2])) {
          throw new Error('--blocks needs FROM-TO, two block numbers from 0 with FROM at most TO (for example 0-3)');
        }
        a.blocks = [Number(m[1]), Number(m[2])];
        break;
      }
      case '--journal': a.journal = path.resolve(v()); break;
      case '--stop-file': a.stopFile = path.resolve(v()); break;
      case '--carry': a.carry = path.resolve(v()); break;
      case '--shard': a.shard = v(); break;
      case '--gen': a.gen = num(0, Infinity, true); break;
      case '--cells': a.cells = v().split(',').filter(Boolean); break;
      default: throw new Error(`unknown argument ${name}`);
    }
  }
  if (a.prepareNext && a.ab !== null) {
    // One host: B's switches travel in the job's .speed.json, which an early run reads from the expected job when it
    // starts, outside the host's match. Early runs are paired in two hosts only (--ab-env LIVEMD2TEX_SPEED_EARLY=on).
    throw new Error('--prepare-next pairs in two hosts only: drop --ab, give host B --ab-env LIVEMD2TEX_SPEED_EARLY=on');
  }
  try {
    a.preamble = a.ab !== null && (JSON.parse(a.ab) as Record<string, unknown>).preamble === 'on';
  } catch {
    throw new Error('--ab needs a JSON object');
  }
  if (a.preamble && (a.abHostGiven || a.abData !== null || Object.keys(a.abEnv).length > 0 || a.abEngine !== null)) {
    throw new Error('the preamble format is timed in one host: --ab \'{"preamble":"on"}\' takes no --ab-host, --ab-data, --ab-env or --ab-engine');
  }
  if (a.preamble && !a.preamblePasses) {
    // The calibration takes --preamble-passes too, so both runs do the same untimed work before their timed compiles.
    throw new Error(`--ab '{"preamble":"on"}' needs --preamble-passes (give its calibration the same)`);
  }
  if (a.preamblePasses && a.prepareNext) {
    throw new Error('--preamble-passes goes without --prepare-next: where the next pass starts early the format does not act');
  }
  if (a.preamble && a.epoch === 'fixed') {
    // With the 2023 dates, the passes see another day than the dump, and every format would be refused.
    throw new Error(`--ab '{"preamble":"on"}' needs --epoch auto or an epoch of the run's day (both hosts; give the calibration the same)`);
  }
  if (!a.idleWait && !a.prepareNext) {
    throw new Error('--no-idle-wait goes with --prepare-next');
  }
  if (a.blocks !== null) {
    const unsupported = a.modes.filter((m) => m === 'fresh' || m === 'follow');
    if (unsupported.length > 0) {
      throw new Error(`--blocks does not take the ${unsupported.join(' and ')} row: it carries no state a later block could start from`);
    }
    if (a.journal === null) {
      throw new Error('--blocks needs --journal: a block range that writes no journal loses what it measures when it is stopped');
    }
  }
  if (a.carry !== null && a.blocks === null) {
    throw new Error('--carry goes with --blocks');
  }
  if (a.shard !== null && a.journal === null) {
    throw new Error('--shard goes with --journal');
  }
  const bad = a.modes.filter((m) => !MODES.includes(m));
  if (bad.length > 0 || a.modes.length === 0) {
    throw new Error(`unknown mode ${bad.join(', ') || '(none given)'}: use ${MODES.join(', ')}`);
  }
  return a;
}

/**
 * The load a calling script saw at the start, from LIVEMD2TEX_SPEED_START_LOAD (JSON: wslLoad, windowsCpuPct,
 * power). Absent: undefined. A field of the wrong type, an unknown field or text that is not a JSON object throws,
 * so a broken report never passes as a quiet machine. null for wslLoad or windowsCpuPct means "could not read it"
 * and is left out, so compare.js says the WSL load was not reported.
 */
export function parseStartLoad(text: string | undefined): ReportedLoad | undefined {
  if (text === undefined || text === '') {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('LIVEMD2TEX_SPEED_START_LOAD is not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LIVEMD2TEX_SPEED_START_LOAD must be a JSON object');
  }
  const out: ReportedLoad = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (k === 'wslLoad' || k === 'windowsCpuPct') {
      if (v === null) {
        continue;
      }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        throw new Error(`LIVEMD2TEX_SPEED_START_LOAD: ${k} must be a number, not ${JSON.stringify(v)}`);
      }
      out[k] = v;
    } else if (k === 'power') {
      if (typeof v !== 'string') {
        throw new Error(`LIVEMD2TEX_SPEED_START_LOAD: power must be text, not ${JSON.stringify(v)}`);
      }
      out.power = v;
    } else {
      throw new Error(`LIVEMD2TEX_SPEED_START_LOAD: unknown field ${k}`);
    }
  }
  return out;
}
