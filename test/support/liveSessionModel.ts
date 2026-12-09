// The scripted editing session of the live-preview exit criterion (docs/DESIGN.md#testing), shared by the engine test
// (test/engine/liveSession.test.ts) and the speed tools' session runner (test/speed/session.ts). The model (seeded, so
// runs compare): bursts of 4 to 30 keystrokes 60 to 220 ms apart, inserted into the first paragraph after the first
// \section (with an occasional backspace); in 15 percent of bursts a 1.0 to 1.8 s hesitation mid-burst, which starts a
// compile that the next keystroke cancels; between bursts a pause of 2 to 10 s, and at 10 percent of pauses a save (a
// full pass). Only the pauses between bursts count toward the share; the hesitations are reported apart. Every
// compile that reaches the engine is listed in `engineJobs` with its job id, pass kind and triggers, which the speed
// tools merge with the engine host's own list.

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { convertMarkdown } from '../../src/converter/markdownToLatex';
import { nextState, prepareCompile, prepareMarkdownCompile, type DocumentState, type NextPassContext } from '../../src/extension/compile/pipeline';
import { CompileScheduler, type CompileOutcome, type CompileRequest } from '../../src/extension/compile/scheduler';
import type { EngineService } from '../../src/extension/engine/engineService';
import type { PreambleStatus } from '../../src/shared/engineJobs';
import { reachToSubtract, texMsOf } from '../speed/hiddenWait';
import type { CorpusProject } from './corpusProjects';
import { nodeFs } from './nodeFs';

/** The setting that asks for early runs of the next quick pass (docs/DESIGN.md#live-behaviour), as the extension does with it on. */
export const NEXT_PASS_ON: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'all' };

/** LIVE_PREAMBLE=1: the session runs with the preamble format's setting on (see the header of the engine test). */
export const PREAMBLE: NextPassContext | undefined = process.env.LIVE_PREAMBLE === '1' ? { trusted: true, compileOn: 'pause', setting: 'off', preambleFormat: true } : undefined;
/** The preamble format's setting alone (what the speed tools' session runner asks for with --preamble on). */
const PREAMBLE_ON: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'off', preambleFormat: true };

/** The engine host's checks between two status readings (PreambleStatus.counts and checkProcessCpuMs grow only). */
function checksBetween(before: PreambleStatus | null, after: PreambleStatus | null) {
  const sum = (s: PreambleStatus | null, k: 'started' | 'cancelled' | 'refused' | 'stored') => (s?.counts ?? []).reduce((n, c) => n + c[k], 0);
  return {
    started: sum(after, 'started') - sum(before, 'started'),
    cancelled: sum(after, 'cancelled') - sum(before, 'cancelled'),
    refused: sum(after, 'refused') - sum(before, 'refused'),
    stored: sum(after, 'stored') - sum(before, 'stored'),
    processCpuMs: (after?.checkProcessCpuMs ?? 0) - (before?.checkProcessCpuMs ?? 0),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** Where typing goes: the end of the first plain text line after the first \section. */
function insertionPoint(text: string): number {
  let pos = text.indexOf('\n', text.indexOf('\\section')) + 1;
  while (pos > 0 && pos < text.length) {
    const end = text.indexOf('\n', pos);
    const line = text.slice(pos, end < 0 ? undefined : end).replace(/\r$/, '');
    if (/^[A-Za-z]/.test(line) && !line.includes('%')) {
      return pos + line.length;
    }
    pos = end + 1;
  }
  throw new Error('no plain text line after the first \\section');
}

interface Pdf {
  at: number;
  /** Keystrokes in the text this compile read. */
  edits: number;
  kind: string;
  trigger: string;
  totalMs: number;
  texMs: number;
  /** tex + the worker's boot, instantiate and mount: the first engine measurement's way of timing a single pass. */
  s1StyleMs: number;
  warm: boolean;
}

export async function session(engine: EngineService, project: CorpusProject, seconds: number, seed: number, early = false, preamble = PREAMBLE !== undefined) {
  const random = rng(seed);
  const between = (lo: number, hi: number) => lo + (hi - lo) * random();
  const fs = nodeFs(project.folder);
  const original = readFileSync(path.join(project.folder, project.main), 'utf8');
  const markdown = project.main.endsWith('.md');
  // Markdown: the end of the first line of the Results section; LaTeX: the first plain line after the first \section.
  const at = markdown ? original.indexOf('\n', original.indexOf('The measured conductivity')) : insertionPoint(original);
  /** The Markdown pattern: the first table at the third pause, the title edited at the sixth (both change the preamble). */
  let table = '';
  let title = 'Conductivity notes';
  const outcomes: { used: boolean; reason?: string; joinMs?: number; discardMs?: number }[] = [];
  const cpu0 = (await engine.memory())?.cpuMs ?? 0;
  let typed = '';
  let edits = 0;
  const phrase = ' the measured conductivity follows the model within the error bars';
  let state: DocumentState | undefined;
  const pdfs: Pdf[] = [];
  /** Every job that reached the engine: its id, pass kind and triggers (merged with the host's list of compiles). */
  const engineJobs: { jobId: number; kind: string; trigger: string; startMs: number }[] = [];
  let cancelled = 0;
  let superseded = 0;
  let onFormat = 0;
  let thrownAway = 0;
  const key = project.id;

  const run = async (request: CompileRequest): Promise<CompileOutcome> => {
    const editsRead = edits;
    const text = (original.slice(0, at) + typed + original.slice(at)).replace('title: Conductivity notes', `title: ${title}`) + table;
    // Early runs and the preamble format are separate settings; both on is a job that may ask for either.
    const nextPass = early && preamble ? { ...NEXT_PASS_ON, preambleFormat: true } : early ? NEXT_PASS_ON : preamble ? PREAMBLE_ON : undefined;
    let prepared;
    if (markdown) {
      const c = convertMarkdown(text, { sourceName: project.main });
      prepared = await prepareMarkdownCompile({ fs, markdownRel: project.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, previous: state, pass: request.kind, nextPass });
    } else {
      prepared = await prepareCompile({
        fs,
        mainRel: project.main,
        engineSetting: 'pdflatex',
        overrides: new Map([[project.main, new TextEncoder().encode(text)]]),
        previous: state,
        pass: request.kind,
        nextPass,
      });
    }
    if (request.superseded() && !request.first) {
      superseded++;
      return { cancelled: true, pdf: false, wantsFullPass: false };
    }
    const { result } = await engine.compile(prepared.job);
    if (result.early && request.kind === 'quick') {
      outcomes.push(result.early);
    }
    // The start of a worker as the job's worker reported it (boot, instantiate, mount): the replay's measured start.
    engineJobs.push({ jobId: prepared.job.id, kind: request.kind, trigger: request.triggers.join('+'), startMs: result.timings.workerBootMs + result.timings.instantiateMs + (result.probe?.mountStaticMs ?? 0) });
    if (result.error === 'cancelled') {
      cancelled++;
      return { cancelled: true, pdf: false, wantsFullPass: false };
    }
    onFormat += result.preamble ? 1 : 0;
    thrownAway += result.preambleFallback ? 1 : 0;
    if (result.ok) {
      state = nextState(result, prepared);
    }
    if (result.pdf) {
      // The TeX time of a pass woken in an early run without the early run's preamble (the fix for hiddenWaitMs, too).
      const texMs = texMsOf(result.steps, reachToSubtract(result.early, result.probe));
      pdfs.push({
        at: performance.now(),
        edits: editsRead,
        kind: request.kind,
        trigger: request.triggers.join('+'),
        totalMs: result.timings.totalMs,
        texMs,
        s1StyleMs: texMs + result.timings.workerBootMs + result.timings.instantiateMs + result.timings.mountMs,
        warm: result.timings.warm === true,
      });
    }
    return { cancelled: false, pdf: result.pdf !== null, wantsFullPass: result.rerunRequested === true || result.bibtexNeeded === true };
  };

  const scheduler = new CompileScheduler({
    pauseMs: () => 1000,
    mode: () => 'pause',
    hasState: () => state !== undefined,
    run,
    cancelRunning: () => void engine.cancel(),
  });

  // The document is open and compiled once before the session (not counted).
  scheduler.request(key);
  while (pdfs.length === 0) {
    await sleep(50);
  }
  await sleep(500);
  pdfs.length = 0;
  onFormat = 0;
  thrownAway = 0;
  const checksBefore = await engine.preambleStatus();

  let lastKeyAt = 0;
  const keystroke = () => {
    if (typed.length > 0 && random() < 0.1) {
      typed = typed.slice(0, -1);
    } else {
      typed += phrase[typed.length % phrase.length];
    }
    edits++;
    lastKeyAt = performance.now();
    scheduler.edit(key);
  };

  const pauses: { start: number; end: number; edits: number; save: boolean }[] = [];
  const hesitations: { start: number; end: number; edits: number }[] = [];
  const t0 = performance.now();
  while (performance.now() - t0 < seconds * 1000) {
    const n = Math.round(between(4, 30));
    const hesitateAt = random() < 0.15 ? Math.floor(between(1, n - 1)) : -1;
    for (let i = 0; i < n; i++) {
      keystroke();
      if (i === hesitateAt) {
        const start = lastKeyAt;
        await sleep(between(1000, 1800));
        hesitations.push({ start, end: performance.now(), edits });
      } else {
        await sleep(between(60, 220));
      }
    }
    const save = random() < 0.1;
    // The pause starts at the last keystroke (latency is measured from it).
    const start = lastKeyAt;
    if (markdown && pauses.length === 2) {
      table = '\n| run | k (W/m K) |\n|---|---|\n| 1 | 401 |\n';
      scheduler.edit(key);
    } else if (markdown && pauses.length === 5) {
      title = 'Conductivity notes, revised';
      scheduler.edit(key);
    }
    if (save) {
      scheduler.save(key);
    }
    await sleep(between(2000, 10000));
    pauses.push({ start, end: performance.now(), edits, save });
  }
  // Let the last compile finish before the engine is reused.
  const settleUntil = performance.now() + 30000;
  while (scheduler.runningKey && performance.now() < settleUntil) {
    await sleep(100);
  }
  scheduler.dispose();
  // With `wait`, after a running check has ended: its counts are then complete.
  const checks = checksBetween(checksBefore, await engine.preambleStatus(true));

  const fresh = (p: { start: number; end: number; edits: number }) => pdfs.find((d) => d.edits >= p.edits && d.at >= p.start && d.at <= p.end);
  const latencies: number[] = [];
  let freshCount = 0;
  for (const p of pauses) {
    const d = fresh(p);
    if (d) {
      freshCount++;
      latencies.push(d.at - p.start);
    }
  }
  const quick = pdfs.filter((d) => d.kind === 'quick');
  const cpu1 = (await engine.memory())?.cpuMs ?? 0;
  const minutes = (performance.now() - t0) / 60000;
  const reasons: Record<string, number> = {};
  for (const o of outcomes.filter((x) => !x.used)) {
    reasons[o.reason ?? '?'] = (reasons[o.reason ?? '?'] ?? 0) + 1;
  }
  const slow = outcomes.filter((o) => (o.used && (o.joinMs ?? 0) > 20) || /slower than usual/.test(o.reason ?? ''));
  const earlyMeasures = early
    ? {
        earlyQuickPasses: outcomes.length,
        earlyFoundWaitingShare: outcomes.filter((o) => o.used && (o.joinMs ?? 0) <= 20).length / Math.max(1, outcomes.length),
        earlyUsedShare: outcomes.filter((o) => o.used).length / Math.max(1, outcomes.length),
        earlyMetInPreamble: slow.length,
        earlyMetInPreambleAddedMsMedian: Math.round(median(slow.map((o) => o.joinMs ?? 0))),
        earlyThrownAway: reasons,
        earlyDiscardMsMedian: Math.round(median(outcomes.filter((o) => o.discardMs !== undefined).map((o) => o.discardMs as number))),
      }
    : {};
  return {
    engineJobs,
    nextPassEarly: early,
    ...earlyMeasures,
    engineCpuMsPerMinute: Math.round((cpu1 - cpu0) / Math.max(minutes, 1e-9)),
    seconds: Math.round((performance.now() - t0) / 1000),
    keystrokes: edits,
    pauses: pauses.length,
    freshPauses: freshCount,
    freshShare: freshCount / pauses.length,
    saves: pauses.filter((p) => p.save).length,
    hesitations: hesitations.length,
    hesitationsWithPdf: hesitations.filter((h) => fresh(h)).length,
    compiles: pdfs.length,
    quickPasses: quick.length,
    fullPasses: pdfs.filter((d) => d.kind === 'full').length,
    cancelledByEdit: cancelled,
    supersededBeforeEngine: superseded,
    warmShare: quick.filter((d) => d.warm).length / Math.max(1, quick.length),
    latencyMedianMs: Math.round(median(latencies)),
    latencyP90Ms: Math.round(quantile(latencies, 0.9)),
    quickTotalMedianMs: Math.round(median(quick.map((d) => d.totalMs))),
    quickTexMedianMs: Math.round(median(quick.map((d) => d.texMs))),
    s1StyleSinglePassMedianMs: Math.round(median(quick.map((d) => d.s1StyleMs))),
    preamble: {
      on: preamble,
      checks,
      checksPerMinute: Math.round((10 * checks.started) / minutes) / 10,
      checkProcessCpuMsPerMinute: Math.round(checks.processCpuMs / minutes),
      quickPassesOnFormat: onFormat,
      thrownAway,
    },
  };
}

