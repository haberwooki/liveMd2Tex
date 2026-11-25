// Fixtures for the ledger tests (speedShards.test.ts, speedLedger.test.ts): synthetic shards that write real journals
// (test/speed/journal.ts), so that reconcile, merge, pool, judge and the queue loop read real files. Nothing here
// measures anything: the times are drawn from a seeded generator around a base time, with a slowdown on B where a test asks.

import { mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { appendJsonLine } from '../speed/common';
import type { BlockLine, Carry, HeaderLine } from '../speed/journal';
import { journalPath } from '../speed/shards';
import type { JudgmentPlan } from '../speed/ledgerPlan';
import type { HostRestart, PowerMode, RunMachine, Sample } from '../speed/samples';

/** A seeded generator (mulberry32): the same numbers in every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A standard normal draw from a generator (Box-Muller). */
export const gauss = (r: () => number): number => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

export const DOC_ORDER = ['md', 'article', 'bib', 'beamer', 'xefonts', 'long'];
export const BASE_MS: Record<string, number> = { md: 1800, article: 1700, bib: 2500, beamer: 5500, xefonts: 3000, long: 2400 };

export function sample(doc: string, mode: string, rep: number, variant: 'A' | 'B', ms: number, at: number): Sample {
  return {
    doc, mode: mode as Sample['mode'], rep, variant, attempt: 0, convertMs: null, collectMs: 1, serviceMs: ms, hostTotalMs: ms, ipcMs: 0, engineStartMs: 0, hiddenWaitMs: 0,
    prepInstantiateMs: 0, prepMountMs: 0, mountProjectMs: 0, tools: {}, callMainMs: ms, callMainCpuMs: ms, jobCpuMs: ms, restoreMs: 0, lz4DecodeMs: 0, lz4ReadMs: 0, lz4Bytes: 0, lz4Chunks: 0,
    fsMs: 0, lookups: 0, lookupMisses: 0, opens: 0, openMisses: 0, t1cFiles: 0, t1cMs: 0, resultMs: 0, passes: 1, heapMB: 1, pdfBytes: 1, pages: 1, errors: 0, pdfSha: 'p', auxSha: 'a',
    problemsSha: 'x', synctexSha: 's', cpuBusyPct: 5, freeMemMB: 5000, startedAt: at, endedAt: at + Math.round(ms), standbyEarly: false, standbyOrder: 'settle', standbyAtArrival: 'ready',
  };
}

export interface MachineOver {
  ab?: string | null;
  abHost?: string[] | null;
  abEnv?: Record<string, string>;
  start?: RunMachine['start'];
  power?: RunMachine['power'];
  build?: RunMachine['build'];
  powerMode?: PowerMode;
  epoch?: string;
  pauseMs?: number;
  platform?: string;
  runtime?: RunMachine['runtime'];
}

export function machine(over: MachineOver = {}): RunMachine & Record<string, unknown> {
  return {
    runtime: over.runtime ?? { node: '24.0.0', v8: '15.0', electron: '43.0.0' },
    hostArgs: [], env: { LIVEMD2TEX_SPEED_EARLY: 'off', LIVEMD2TEX_SPEED_START_LOAD: '{}' }, data: 'image', dataSha: 'dddd', engine: 'engine', engineSha: 'eeee',
    engineEnv: { SOURCE_DATE_EPOCH: over.epoch ?? '1700000000', FORCE_SOURCE_DATE: '1' }, ab: over.ab ?? null, abHost: over.abHost === undefined ? [] : over.abHost, abData: null, abEnv: over.abEnv ?? {},
    pauseMs: over.pauseMs ?? 1000, restartEvery: 4, start: over.start ?? { cpuPct: 3, freeMemMB: 5000, reported: { wslLoad: 0, windowsCpuPct: 4, power: 'mains' } },
    power: over.power ?? { readings: [] }, platform: over.platform ?? 'win32 10.0.26300', build: over.build ?? { commit: 'abc1234', dirty: false, engineHostSha: 'hhhh', engineWorkerSha: 'wwww' },
    powerMode: over.powerMode ?? { plan: 'Balanced', currentMHz: 2000, maxMHz: 2000 }, prepareNext: true, idleWait: true,
  } as RunMachine & Record<string, unknown>;
}

export interface FakeShardOptions {
  ledger: string;
  id: string;
  judgment: string;
  j: JudgmentPlan;
  role: 'cal' | 'test';
  docs: string[];
  modes: string[];
  blocks: [number, number];
  /** Wall time (ms since the epoch) the shard starts at; each block takes `blockMs`. */
  start: number;
  blockMs?: number;
  seed?: number;
  /** B's relative slowdown for a row (test role; 0.1 is 10 % slower), or a function of the row. */
  slow?: number | ((row: string) => number);
  /** Stop after this many blocks have been written (a killed shard): no end line. */
  killAfter?: number;
  machineOver?: MachineOver;
  /** A shard that started busy: its start load. */
  busy?: boolean;
  /** Leave out the closing power reading of the last block (a kill between the block line and the reading). */
  noClosingPower?: boolean;
  /** The noise of one side as a share of the time (default 2 %). */
  noise?: number;
  /** The first compile of a pair is faster by this share (a position effect). */
  position?: number;
  /** The cell ids of the header (default: one per document), and whether the blocks go past the plan's (a top-up: its repetitions continue). */
  cells?: string[];
  topup?: boolean;
}

/** Writes a shard's journal as bench.js would: a header, a line for each block, a row line for each document, an end line. Returns the ms the shard ended at. */
export function writeFakeShard(o: FakeShardOptions): { endedAt: number; blocksWritten: number } {
  const file = journalPath(o.ledger, o.id);
  mkdirSync(path.dirname(file), { recursive: true });
  const r = rng(o.seed ?? 1);
  const blockMs = o.blockMs ?? 40000;
  const abEnv: Record<string, string> = o.role === 'test' ? { LIVEMD2TEX_SPEED_EARLY: 'on' } : {};
  const m = machine({ ...o.machineOver, abEnv, ...(o.busy ? { start: { cpuPct: 60, freeMemMB: 5000, reported: { wslLoad: 0, windowsCpuPct: 4, power: 'mains' } } } : {}), power: { readings: [{ at: new Date(o.start).toISOString(), status: 2 }] } });
  const header: HeaderLine = { type: 'header', version: 1, shard: o.id, gen: Number(/\.g(\d+)\./.exec(o.id)?.[1] ?? 0), cells: o.cells ?? o.docs.map((d) => `${o.judgment}.${o.role}.${d}.b${o.blocks[0]}-${o.blocks[1]}`), blocks: o.blocks, label: o.id, started: new Date(o.start).toISOString(), machine: m };
  appendJsonLine(file, header);
  let t = o.start;
  let written = 0;
  const reps = o.role === 'cal' ? o.j.calReps : o.j.testReps;
  rows: for (const doc of o.docs) {
    const d = DOC_ORDER.indexOf(doc);
    for (const mode of o.modes) {
      const slow = o.role === 'test' ? (typeof o.slow === 'function' ? o.slow(`${doc}:${mode}`) : (o.slow ?? 0)) : 0;
      const re = 4;
      const nBlocks = o.topup ? o.blocks[1] + 1 : Math.ceil(reps[mode] / re);
      for (let b = o.blocks[0]; b <= Math.min(o.blocks[1], nBlocks - 1); b++) {
        if (o.killAfter !== undefined && written >= o.killAfter) {
          break rows;
        }
        const samples: Sample[] = [];
        const restarts: HostRestart[] = [{ doc, mode, beforeRep: b * re, order: (b + d) % 2 === 0 ? ['A', 'B'] : ['B', 'A'], ms: [100, 100] }];
        const start = t;
        for (let rep = b * re; rep < (o.topup ? (b + 1) * re : Math.min((b + 1) * re, reps[mode])); rep++) {
          const base = BASE_MS[doc];
          const noise = o.noise ?? 0.02;
          const blockEffect = gauss(r) * 0.004;
          const aMs = base * (1 + blockEffect + gauss(r) * noise);
          const bMs = base * (1 + blockEffect + slow + gauss(r) * noise);
          const firstA = rep % 2 === 0;
          const first = Math.round((firstA ? aMs : bMs) * (1 - (o.position ?? 0)));
          const second = Math.round(firstA ? bMs : aMs);
          samples.push(sample(doc, mode, rep, firstA ? 'A' : 'B', first, t));
          samples.push(sample(doc, mode, rep, firstA ? 'B' : 'A', second, t + first));
          t += 500;
        }
        t = start + blockMs;
        written++;
        const carry: Carry = { state: { aux: [{ path: `${doc}.aux`, data: Buffer.from(`${doc}:${mode}:b${b}`).toString('base64') }], bibFingerprints: {} } };
        const last = o.noClosingPower && o.killAfter !== undefined && written >= o.killAfter;
        const line: BlockLine = { type: 'block', doc, mode, block: b, reps: [b * re, (o.topup ? (b + 1) * re : Math.min((b + 1) * re, reps[mode])) - 1], startedAt: start, endedAt: t, samples, hostRestarts: restarts, power: last ? [] : [{ at: new Date(t + 1000).toISOString(), status: 2 }], carry };
        appendJsonLine(file, line);
      }
    }
  }
  if (o.killAfter === undefined) {
    appendJsonLine(file, { type: 'end', finished: new Date(t + 1000).toISOString(), status: 'finished', power: [{ at: new Date(t + 1000).toISOString(), status: 2 }], hostStarts: [], freeMemMBAtEnd: 5000 });
  }
  return { endedAt: t, blocksWritten: written };
}
