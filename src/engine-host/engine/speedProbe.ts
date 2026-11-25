// The speed probe (test/speed/README.md). It is built only into the measuring build of the worker
// (`node scripts/build.mjs --speed-probe`); every other build puts speedProbeOff.ts in its place, so none of this
// file ships. Even in the measuring build it does nothing unless the engine host's environment sets
// LIVEMD2TEX_SPEED_PROBE=1. Then it changes no output: it counts and times what the worker does around the engine
// (file-system calls, LZ4 reads and decoding, the memory restore, packed fonts) and records the worker thread's CPU
// time. The speed tools fix the dates themselves, through the engine host's environment override
// (EngineAssetPaths.env: SOURCE_DATE_EPOCH, FORCE_SOURCE_DATE; test/speed/assets.ts), so two runs give the same PDF
// bytes whether the probe is on or off.
//
// Switches, one experiment each, read only when the probe is on. A value that is not on the list is ignored, so a
// stray or mistyped variable can never break a compile. Each is read from LIVEMD2TEX_SPEED_<NAME>; the per-job ones
// are also read from the job's project file `.speed.json`, which wins for that job (how `bench.js --ab` pairs them).
// A track adds a switch by adding a line to SWITCHES. The engine host (core.ts) reads the environment-only switches
// that concern it too: with --speed-probe the probe is built into both bundles, and every other build bundles the
// stand-in into both.

import type { HostCompileRecord } from '../../shared/engineJobs';
import type { EmscriptenModule } from './glue';

export const PROBE = process.env.LIVEMD2TEX_SPEED_PROBE === '1';

const integer = (lo: number, hi: number) => (v: string) => /^\d+$/.test(v) && Number(v) >= lo && Number(v) <= hi;

/** The known switches: which values each accepts, and whether a job's `.speed.json` may set it. */
const SWITCHES: Record<string, { valid: (v: string) => boolean; perJob: boolean }> = {
  // upper: copy the header back, then zero only the memory above it (the same bytes as today's order).
  // lazy: restore before the next program instead of after this one, so a job's last program skips it.
  restore: { valid: (v) => ['upper', 'lazy', 'lazy-upper'].includes(v), perJob: true },
  // -1: SyncTeX written uncompressed (the SyncTeX worker reads both forms).
  synctex: { valid: (v) => v === '-1', perJob: true },
  // Error.stackTraceLimit while the job runs (the earlier engine's glue, TeXlyre's build, made each file-system error
  // an Error; Emscripten 6.0.13's FS.ErrnoError is a plain class).
  stacklimit: { valid: integer(0, 100), perJob: true },
  // LZ4 chunk cache slots per mounted image (applies when the worker mounts, so environment only).
  lz4slots: { valid: integer(1, 4096), perJob: false },
  // The image files read, bytes each, in the result: 1 the 40 largest, all every one (environment only).
  files: { valid: (v) => v === '1' || v === 'all', perJob: false },
  // The engine host's (core.ts): when the next standby worker starts. settle (the default without the switch, main's
  // order, and the only one in the shipped build): when the compile settles; start: when a compile takes the current
  // one, the earlier standby start of 44add5f, kept as a switch for the measures only (environment only).
  standby: { valid: (v) => v === 'start' || v === 'settle', perJob: false },
  // The engine host's (core.ts): off starts no early run of the next quick pass, whatever the jobs ask (on, or no
  // value: as the jobs ask). Host A of the early runs' paired measurement runs with off, host B without (environment only).
  early: { valid: (v) => v === 'on' || v === 'off', perJob: false },
};

function fromEnvironment(): Record<string, string> {
  const out: Record<string, string> = {};
  if (PROBE) {
    for (const [name, s] of Object.entries(SWITCHES)) {
      const v = process.env[`LIVEMD2TEX_SPEED_${name.toUpperCase()}`];
      if (v !== undefined && s.valid(v)) {
        out[name] = v;
      }
    }
  }
  return out;
}

const environment = fromEnvironment();
let current: Record<string, string> = { ...environment };
const defaultStackLimit = Error.stackTraceLimit;

/** A switch's value for the job now running, or undefined. */
export function switchValue(name: string): string | undefined {
  return current[name];
}

/** Applies a job's `.speed.json` text (null: none) on top of the environment's values; probe mode only. */
export function applyJobSwitches(json: string | null): void {
  if (!PROBE) {
    return;
  }
  // A new job: its own switches and its own file list (a worker that served two jobs would add them up).
  fileBytes.clear();
  current = { ...environment };
  let given: unknown;
  try {
    given = json ? JSON.parse(json) : null;
  } catch {
    given = null;
  }
  if (given && typeof given === 'object') {
    for (const [name, v] of Object.entries(given as Record<string, unknown>)) {
      const s = SWITCHES[name];
      if (s?.perJob && typeof v === 'string' && s.valid(v)) {
        current[name] = v;
      }
    }
  }
  Error.stackTraceLimit = current.stacklimit !== undefined ? Number(current.stacklimit) : defaultStackLimit;
}

export const restoreUpper = (): boolean => current.restore === 'upper' || current.restore === 'lazy-upper';
export const restoreLazy = (): boolean => current.restore === 'lazy' || current.restore === 'lazy-upper';
/** The value of TeX's -synctex option when SyncTeX is wanted. */
export const synctexValue = (): string => current.synctex ?? '1';
/** LZ4 cache slots for an image whose own number is `fallback`. */
export const lz4Slots = (fallback: number): number => (current.lz4slots ? Number(current.lz4slots) : fallback);

export interface ProbeCounters {
  /** Time in the wrapped file-system calls, outermost call only (nested calls are not counted twice). */
  fsMs: number;
  lookups: number;
  lookupMisses: number;
  opens: number;
  openMisses: number;
  stats: number;
  statMisses: number;
  readdirs: number;
  /** LZ4 file reads: calls, bytes served, time (decoding included). */
  lz4Reads: number;
  lz4Bytes: number;
  lz4Ms: number;
  /** LZ4 chunks decoded (2,048 bytes each) and the time spent in the decoder. */
  lz4Chunks: number;
  lz4DecodeMs: number;
  /** Packed Type 1 fonts (t1c) unpacked and checked in this worker, and the time (the LZ4 read included). */
  t1cFiles: number;
  t1cMs: number;
}

const counters: ProbeCounters = {
  fsMs: 0,
  lookups: 0,
  lookupMisses: 0,
  opens: 0,
  openMisses: 0,
  stats: 0,
  statMisses: 0,
  readdirs: 0,
  lz4Reads: 0,
  lz4Bytes: 0,
  lz4Ms: 0,
  lz4Chunks: 0,
  lz4DecodeMs: 0,
  t1cFiles: 0,
  t1cMs: 0,
};

/** Bytes read per image file (with the `files` switch). */
const fileBytes = new Map<string, number>();

export function snapshot(): ProbeCounters {
  return { ...counters };
}

/** The counters since `since` (a copy taken earlier), rounded. */
export function delta(since: ProbeCounters): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(counters) as (keyof ProbeCounters)[]) {
    const d = counters[k] - since[k];
    out[k] = k.endsWith('Ms') ? Math.round(d * 10) / 10 : d;
  }
  return out;
}

/** One packed font unpacked and checked, in `ms`. */
export function noteT1c(ms: number): void {
  counters.t1cFiles++;
  counters.t1cMs += ms;
}

/** The files read so far, largest first, as result entries `file:<path>` (none without the `files` switch). */
export function fileEntries(): Record<string, number> {
  const list = [...fileBytes].sort((a, b) => b[1] - a[1]);
  const kept = current.files === 'all' ? list : list.slice(0, 40);
  return Object.fromEntries(kept.map(([p, n]) => [`file:${p}`, n]));
}

let depth = 0;

// The first open of the .xdv by xdvipdfmx (the split of the time after the last TeX pass): armed before the program
// starts, stamped by the file-system wrapper at the first open of a .xdv file, taken after the program.
let xdvArmed = false;
let xdvOpenedAt: number | null = null;

/** Arms the stamp for the first open of a .xdv file (probe mode only). */
export function armXdvOpen(): void {
  xdvArmed = PROBE;
  xdvOpenedAt = null;
}

/** The performance.now() of the first .xdv open since armXdvOpen, or null when there was none. Disarms. */
export function takeXdvOpen(): number | null {
  xdvArmed = false;
  return xdvOpenedAt;
}

/** The inputs of xdvParts: times are performance.now() stamps (ms), the others durations. */
export interface XdvTimes {
  restoreBeforeMs: number;
  startedAt: number;
  ranAt: number;
  cpuMs: number;
  openedAt: number | null;
  restoreAfterMs: number;
  readPdfMs: number;
}

/**
 * The time from the last TeX pass's end to the PDF in hand, in its five parts (an XeLaTeX job; ms, one decimal): the
 * restore before xdvipdfmx, its start-up to its first open of the .xdv, its run (with its CPU), the restore after it,
 * and the read of the PDF. Without a recorded open (or one outside the program's time) the program counts all as
 * start-up and its run as 0.
 */
export function xdvParts(t: XdvTimes): Record<string, number> {
  const r = (x: number) => Math.round(x * 10) / 10;
  const opened = t.openedAt !== null && t.openedAt >= t.startedAt && t.openedAt <= t.ranAt ? t.openedAt : t.ranAt;
  return {
    xdvRestoreBeforeMs: r(t.restoreBeforeMs),
    xdvStartupMs: r(opened - t.startedAt),
    xdvRunMs: r(t.ranAt - opened),
    xdvRunCpuMs: r(t.cpuMs),
    xdvRestoreAfterMs: r(t.restoreAfterMs),
    xdvReadPdfMs: r(t.readPdfMs),
  };
}

/** Wraps `obj[name]` so its calls are counted (and timed when outermost); `miss` counts the calls that throw. */
function wrap(obj: Record<string, unknown>, name: string, count: keyof ProbeCounters, miss?: keyof ProbeCounters): void {
  const original = obj[name] as (...args: unknown[]) => unknown;
  obj[name] = function (this: unknown, ...args: unknown[]) {
    if (xdvArmed && name === 'open' && typeof args[0] === 'string' && args[0].endsWith('.xdv')) {
      xdvOpenedAt = performance.now();
      xdvArmed = false;
    }
    counters[count]++;
    const outer = depth === 0;
    const t0 = outer ? performance.now() : 0;
    depth++;
    try {
      return original.apply(this, args);
    } catch (err) {
      if (miss) {
        counters[miss]++;
      }
      throw err;
    } finally {
      depth--;
      if (outer) {
        counters.fsMs += performance.now() - t0;
      }
    }
  };
}

/** Installs the counters on a module after its image is mounted (probe mode only). */
export function install(M: EmscriptenModule): void {
  if (!PROBE) {
    return;
  }
  const fs = M.FS as unknown as Record<string, unknown>;
  wrap(fs, 'lookupPath', 'lookups', 'lookupMisses');
  wrap(fs, 'open', 'opens', 'openMisses');
  wrap(fs, 'stat', 'stats', 'statMisses');
  wrap(fs, 'readdir', 'readdirs');
  const lz4 = M.LZ4 as unknown as { stream_ops: Record<string, unknown>; codec: Record<string, unknown> };
  const read = lz4.stream_ops.read as (...a: unknown[]) => number;
  lz4.stream_ops.read = function (this: unknown, ...a: unknown[]) {
    const t0 = performance.now();
    const n = read.apply(this, a);
    if (current.files) {
      const p = (a[0] as { path?: string }).path ?? '?';
      fileBytes.set(p, (fileBytes.get(p) ?? 0) + n);
    }
    counters.lz4Reads++;
    counters.lz4Bytes += n;
    counters.lz4Ms += performance.now() - t0;
    return n;
  };
  const uncompress = lz4.codec.uncompress as (...a: unknown[]) => number;
  lz4.codec.uncompress = function (this: unknown, ...a: unknown[]) {
    const t0 = performance.now();
    const n = uncompress.apply(this, a);
    counters.lz4Chunks++;
    counters.lz4DecodeMs += performance.now() - t0;
    return n;
  };
}

const compiles: HostCompileRecord[] = [];

/** Records one compile the engine host saw (core.ts); the last 20,000 are kept (probe mode only). */
export function noteCompile(record: HostCompileRecord): void {
  if (PROBE) {
    compiles.push(record);
    if (compiles.length > 20000) {
      compiles.shift();
    }
  }
}

/** The compiles recorded so far, oldest first, as a copy. */
export function compileRecords(): HostCompileRecord[] {
  return compiles.slice();
}

/** The worker thread's CPU time so far, ms (probe mode only; 0 otherwise). */
export function threadCpuMs(): number {
  if (!PROBE) {
    return 0;
  }
  const u = process.threadCpuUsage();
  return (u.user + u.system) / 1000;
}
