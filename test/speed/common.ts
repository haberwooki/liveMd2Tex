// Shared parts of the speed tools (test/speed/README.md): the measuring lock, the check that the
// worker was built with the probe, the option reader, and small statistics. Nothing here knows the engine's file
// names (assets.ts does).

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import * as path from 'node:path';
import { root } from '../support/helpers';
import type { BuildRecord, UntimedPass } from './samples';

export const sha = (b: Uint8Array | string): string => createHash('sha256').update(b).digest('hex').slice(0, 16);
export const r1 = (x: number): number => Math.round(x * 10) / 10;
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Waits for `pending` at most `ms`; if it has not settled by then, calls `cancel` and waits for it to settle. A pass
 * that ends sooner is not waited out to `ms` (the follow row: the timed pass comes right after the untimed one ends,
 * or right after its cancel). Returns whether `cancel` was called.
 */
export async function cancelAfter(pending: Promise<unknown>, ms: number, cancel: () => Promise<unknown> | void): Promise<boolean> {
  let settled = false;
  const watched = pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([watched, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
  if (settled) {
    return false;
  }
  await cancel();
  await watched;
  return true;
}

/** The clocks timedCancelAfter reads (tests give fake ones). */
export interface Clocks {
  /** Milliseconds since the epoch. */
  wall(): number;
  /** A monotonic clock, ms. */
  mono(): number;
}
const realClocks: Clocks = { wall: () => Date.now(), mono: () => performance.now() };

/**
 * cancelAfter for a pass that `start` begins, with its clock times: when it began and ended (ms since the epoch), how
 * long it ran, and whether it was cancelled (fix 1a; the follow row's untimed pass).
 */
export async function timedCancelAfter(start: () => Promise<unknown>, ms: number, cancel: () => Promise<unknown> | void, clocks: Clocks = realClocks): Promise<UntimedPass> {
  const startedAt = clocks.wall();
  const t0 = clocks.mono();
  const cancelled = await cancelAfter(start(), ms, cancel);
  return { startedAt, endedAt: clocks.wall(), ms: Math.round(clocks.mono() - t0), cancelled };
}

export function median(xs: number[]): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length === 0 ? NaN : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** The default results folder, outside the repository. */
export const defaultOut = path.resolve(root, '..', 'speed_runs');

/** A path as the tools print it: relative to the current folder, never absolute (no user name in a report). */
export function shown(p: string): string {
  return path.relative(process.cwd(), p).replace(/\\/g, '/');
}

/** Makes a write error on these streams (a reader that has gone: EPIPE) end nothing: without a listener, an 'error' event throws. */
export function ignoreStreamErrors(streams: NodeJS.EventEmitter[]): void {
  for (const stream of streams) {
    stream.on('error', () => undefined);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes the measuring lock, `../speed_runs/.measuring.lock` whatever the results folder (one measurement at a time
 * on this machine), or throws if another living process holds it. A lock left by a process that has exited is
 * taken over. Returns the release function.
 */
export function takeLock(label: string): () => void {
  mkdirSync(defaultOut, { recursive: true });
  const file = path.join(defaultOut, '.measuring.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, label, since: new Date().toISOString() }));
      closeSync(fd);
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          try {
            unlinkSync(file);
          } catch {
            // already gone
          }
        }
      };
      process.on('exit', release);
      return release;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
      let holder: { pid?: number; label?: string; since?: string } = {};
      try {
        holder = JSON.parse(readFileSync(file, 'utf8')) as typeof holder;
      } catch {
        holder = {};
      }
      // An empty or half-written lock is one being taken this moment (the owner is written after the file is created).
      let age = Infinity;
      try {
        age = Date.now() - statSync(file).mtimeMs;
      } catch {
        // gone already: the next attempt takes it
      }
      if (holder.pid === undefined && age < 30000) {
        throw new Error('another measurement is taking the lock; one at a time', { cause: err });
      }
      if (holder.pid && alive(holder.pid)) {
        throw new Error(`another measurement holds the lock (${holder.label ?? '?'}, pid ${holder.pid}, since ${holder.since ?? '?'}); one at a time`, { cause: err });
      }
      try {
        unlinkSync(file);
      } catch {
        // removed by its owner meanwhile
      }
    }
  }
  throw new Error('could not take the measuring lock');
}

/**
 * Fails unless the worker and engine host bundles were built with the probe (node scripts/build.mjs --speed-probe):
 * the worker reports its phases through it, and the engine host reads its own switches (standby) from it.
 */
export function requireProbeBuild(): void {
  for (const name of ['engine-worker.js', 'engine-host.js']) {
    const bundle = path.join(root, 'dist', name);
    if (!existsSync(bundle) || !readFileSync(bundle, 'utf8').includes('LIVEMD2TEX_SPEED_PROBE')) {
      throw new Error(`dist/${name} has no speed probe: run node scripts/build.mjs --speed-probe, then node scripts/stage-engine.mjs --data`);
    }
  }
}

/**
 * The one-sided sign test: the chance of `wins` or more wins in `n` fair coin tosses. A gain is called when it is at
 * most 0.05 (7 of 8 pairs, 9 of 10, 10 of 12).
 */
export function signTestP(wins: number, n: number): number {
  let p = 0;
  for (let k = wins; k <= n; k++) {
    let c = 1;
    for (let i = 0; i < k; i++) {
      c = (c * (n - i)) / (i + 1);
    }
    p += c / 2 ** n;
  }
  return p;
}

/**
 * The value after `name` in `argv`, or `fallback` when the option is absent. A missing value, or one that is
 * itself an option, stops the tool (exit 2), and so does a value that is not a number when `number` is set: an
 * option is never silently read from the wrong place.
 */
export function option(argv: string[], name: string, fallback: string): string;
export function option(argv: string[], name: string, fallback: number, number: true): number;
export function option(argv: string[], name: string, fallback: string | number, number = false): string | number {
  const at = argv.indexOf(name);
  if (at < 0) {
    return fallback;
  }
  const v = argv[at + 1];
  if (v === undefined || v.trim() === '' || v.startsWith('--')) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  if (number && !Number.isFinite(Number(v))) {
    console.error(`${name} needs a number, not ${v}`);
    process.exit(2);
  }
  return number ? Number(v) : v;
}

/**
 * The build a run measures: the commit, whether the tree has changes, and the host bundles' hashes (fix 1b). `git`
 * is run in `repo`; a failure gives commit null and dirty true, so a run never claims a clean commit it could not see.
 */
export function buildRecord(repo = root, run: (args: string[]) => string = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true })): BuildRecord {
  let commit: string | null = null;
  let dirty = true;
  try {
    commit = run(['rev-parse', 'HEAD']).trim() || null;
    dirty = run(['status', '--porcelain']).trim() !== '';
  } catch {
    // no git, or not a repository: commit stays null, dirty true
  }
  const hash = (name: string): string | null => {
    const file = path.join(repo, 'dist', name);
    return existsSync(file) ? sha(readFileSync(file)) : null;
  };
  return { commit, dirty, engineHostSha: hash('engine-host.js'), engineWorkerSha: hash('engine-worker.js') };
}

/**
 * The step of the CPU timer, ms: the median of the positive jumps that process.cpuUsage() shows while this process
 * spins (Windows counts in clock ticks of about 15.6 ms). `read` gives the clock in microseconds (tests give a fake).
 */
export function cpuTimerStepMs(read: () => number = () => { const u = process.cpuUsage(); return u.user + u.system; }, budgetMs = 400, now: () => number = () => performance.now()): number {
  const jumps: number[] = [];
  const t0 = now();
  let last = read();
  while (now() - t0 < budgetMs && jumps.length < 12) {
    const v = read();
    if (v > last) {
      jumps.push((v - last) / 1000);
      last = v;
    }
  }
  return jumps.length === 0 ? NaN : r1(median(jumps));
}

/** Writes a file so that a reader sees the old or the new content and never half of it: a temporary file, then a rename. */
export function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** Appends one JSON line to a file and flushes it to the disk: a killed process leaves at most a torn last line. */
export function appendJsonLine(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, 'a');
  try {
    writeSync(fd, `${JSON.stringify(value)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Whether a process is alive (signal 0). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
