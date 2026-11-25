// The speed benchmark (test/speed/README.md). It drives the extension's own compile route without
// VS Code, as the live-session test does: the converter for Markdown, the pipeline's prepareCompile (collect, engine
// choice, the previous compile's .aux), the engine service (the forked engine host, change sets, the standby
// worker), and times every stage. The worker must be built with the speed probe (node scripts/build.mjs
// --speed-probe); the probe then reports the worker's own phases. The dates are fixed through the engine host's
// environment override (assets.ts, FIXED_DATES), so every compile's outputs can be compared by hash with another
// run's.
//
//   node out/test/speed/bench.js [--label NAME] [--docs md,article,bib,beamer,xefonts,long]
//        [--modes cold,quick,save,fresh,follow,alternate] [--cold N] [--quick N] [--save N] [--fresh N] [--follow N]
//        [--alternate N] [--follow-cancel MS] [--pause MS] [--prepare-next [--no-idle-wait]]
//        [--host-starts N] [--host-arg FLAG]... [--data DIR] [--engine DIR] [--no-render] [--keep-pdfs DIR] [--out DIR]
//        [--ab JSON | --ab-host FLAG|none ... | --ab-data DIR | --ab-env KEY=VALUE ... | --ab-engine DIR]
//        [--max-busy PCT] [--min-free-mb MB] [--min-start-free-mb MB] [--retries N] [--restart-every N]
//        [--epoch fixed|auto|SECONDS] [--preamble-passes]
//        [--blocks FROM-TO --carry FILE] [--journal FILE [--shard ID --gen N --cells A,B] [--stop-file FILE]]
//
// benchArgs.ts reads these options (and its unit test checks them). --engine takes the glue and WebAssembly from an
// engine folder (engine.js and engine.wasm) instead of dist/engine, for instance one build variant's output;
// --ab-engine gives host B another such folder. --data takes a core-data package's data/ folder (its manifest.json
// names the image and its index) instead of dist/data. assets.ts is the one file that knows the engine's file
// names. The result file records each side's engine by the hash of its files (the glue, the WebAssembly and our
// texmf.cnf) and each image by the hash of its index file, so compare.js can tell an A/A run and match a
// calibration to a run.
//
// Modes: "cold" is a document's first compile (no .aux; LaTeX, bibtex8 and the passes the log asks for; all files
// cross to the engine host). "quick" is the live preview's pass while typing: one TeX pass on the carried .aux after
// an edit. "save" is the full pass after an edit, with the carried .aux. "fresh" is a session's first compile: the
// engine host is stopped first. "follow" is a quick pass that comes at once after an untimed quick pass of the same
// document in the same host, at once when that pass ends, or after its cancel at --follow-cancel ms (400) if it is
// still running then: a compile right after another, or after a cancel, which waited for a worker to start before
// the earlier standby start.
// "alternate" is a quick pass right after an untimed quick pass of another document (article, or bib for the
// article): someone switching between two documents. Each edit inserts a numbered word, so the n-th compile of a
// mode reads the same text in every run.
//
// --prepare-next: quick and alternate passes ask for an early run of the next quick pass (CompileJob.prepareNext), as
// the extension does with livemd2tex.nextPassEarly on. Its pairs run two hosts, A with
// LIVEMD2TEX_SPEED_EARLY=off in the calling environment (it ignores the field) and B with --ab-env
// LIVEMD2TEX_SPEED_EARLY=on. Before each timed compile the benchmark waits until neither host has an early run still
// in its preamble (so B's background work never slows A's timed compile), and each sample records what happened to
// the early run, its CPU before the wake, and that wait. --no-idle-wait leaves the wait out, so that with --pause 0 a
// job meets host B's early run still in its preamble: a row that measures that path (how often, what it adds), read
// as a measure and not judged, since B's background work can then overlap A's timed compile.
//
// The preamble format (docs/DESIGN.md, "The preamble format"): --ab '{"preamble":"on"}' with --epoch auto (or an epoch of the
// run's day) and --preamble-passes, in one host, with no --prepare-next. B's quick passes ask for a format, A's do not.
// --preamble-passes, which the calibration takes too, makes the same untimed passes in both runs, for each document
// whose quick pass can have a format (a pdfLaTeX one, Markdown included; never XeLaTeX): two quick passes of its first
// text before its timed quick pairs (with the switch they make the host check and store B's format, and the check's
// time and CPU go into the result file, preambleChecks, for compare.js's break-even lines; a format that is not stored
// is recorded there and the row runs without one), and, for a LaTeX document, two quick passes of a text with one
// more comment line in its preamble (a new key each time) before each timed cold and save compile (with the switch
// they leave a check running on B, which the timed compile then cancels). Each sample records what the preamble
// format's output rule compares (stateSha, synctexLinesSha, readFilesSha) and whether the pass ran on a format.
// A format needs the passes to see the day its dump ran, so the run's epoch must name the run's local date (--epoch
// auto, or an epoch given by the calibration); the calibration of such a run uses the same epoch. A document whose rows fail is recorded in
// the result file (failedRows) and the run goes on to the next; compare.js fails such a run.
//
// Paired runs compile the same text twice, A then B (B then A on odd pairs): --ab sets worker switches for B through
// the job's .speed.json in one engine host; --ab-host, --ab-data, --ab-env and --ab-engine start a second engine host
// for B with extra flags (none: no flag, for a calibration), another data image, other environment variables, or
// another engine. With two hosts, both are started again every --restart-every pairs (default 4) within each row,
// the host started first alternating, and each warmed with one uncounted compile, so neither host always gets the
// memory the other left; the result file records each restart (hostRestarts). Each host keeps its own speed while
// it runs, so the pairs between two restarts are one block, and compare.ts treats the blocks, not the
// pairs, as the independent units of a two-host row: 16 pairs make 4 blocks, 2 in each start order. A pair (or a single compile,
// unpaired) during which the machine's CPU use passed --max-busy (default 40 %), or before which free memory was
// below --min-free-mb (default 1000), is set aside and run again, up to --retries times (default 3); each try
// records its number, and the last is kept and marked noisy. compare.js applies its own thresholds (40 %, 1000 MB)
// to every pair whatever these options say.
//
// The result file records the load at the start: the machine's CPU use over two seconds and its free memory, and
// what the calling script saw, given as JSON in LIVEMD2TEX_SPEED_START_LOAD ({"wslLoad":<WSL's 1-minute load
// average>,"windowsCpuPct":<Windows' CPU %>,"power":"<mains or battery>"}, read at that moment; measure.sh does it).
// A field of the wrong type stops the tool. compare.ts fails a run that started busy, or with no WSL load reported.
// The tool does not start with less than --min-start-free-mb free (default 3000). On Windows its power watcher reads
// the battery status at the start, about every 30 s and at the end, and the result file keeps every reading
// (machine.power); compare.ts fails a run with a reading that is not mains, or with no record (--no-power elsewhere).
//
// Ledger runs (test/speed/README.md, "Measuring speed in batches"): --journal appends one line per finished block (the
// --restart-every pairs between two host restarts), with the carried state of its row, flushed as the block ends;
// --blocks FROM-TO runs only those blocks of each row, starting each row from the state --carry gives (the state a
// run of the whole row would have had at that block), so a row stopped at any block goes on later with the same
// text, the same carried .aux and the same host restart a run of the whole row would have had. A stop file (--stop-file),
// or a parent (LIVEMD2TEX_SPEED_PARENT_PID) that has gone, ends the run at the end of the block in progress, never in the
// middle of one, with exit code 6. Exit codes: 0 done, 1 error, 3 power, 4 tool fault (the epoch), 6 stopped.
//
// One measurement at a time: the tool takes ../speed_runs/.measuring.lock. Results go to --out (default
// ../speed_runs/, outside the repository); tables go to stdout with no absolute path. compare.ts applies the pass
// rule to the result files; samples.ts holds their shape.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { convertMarkdown } from '../../src/converter/markdownToLatex';
import { diagnosticsFor, nextState, prepareCompile, prepareMarkdownCompile, type DocumentState, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { EngineService } from '../../src/extension/engine/engineService';
import type { CompileResult, EngineMemory } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { engineAssets, engineHashFiles, epochDay, epochDayProblem, epochForRun } from './assets';
import { parseBenchArgs, parseStartLoad } from './benchArgs';
import { appendJsonLine, buildRecord, cpuTimerStepMs, ignoreStreamErrors, median, pidAlive, r1, requireProbeBuild, sha, shown, signTestP, sleep, takeLock, timedCancelAfter } from './common';
import { materializeBenchSet, type BenchDoc } from './docs';
import { hiddenWaitMs } from './hiddenWait';
import { deserializeState, serializeState, type Carry, type JournalLine } from './journal';
import { readPowerMode, startPowerWatcher } from './power';
import { EARLY_SUPPORTED, earlyFields, earlyReach, earlyState, formatApplies as formatAppliesTo, nextPassArg, PREAMBLE_SUPPORTED, preambleChecks as preambleChecksOf, preambleContext, preambleFields, type NextPassContext } from './productHooks';
import { afterTexOf, checkEndOf, startParts } from './sampleFields';
import { waitForStandby, witnessOf } from './standby';
import { kept, pairsOf, pdfTailOk, sameOutputs, stepTotals, type HostRestart, type Mode, type ReportedLoad, type RunMachine, type Sample, type UntimedPass } from './samples';

type Variant = 'A' | 'B' | undefined;

/** The exit code of a run that ended at a block's end because it was asked to (a stop file, or a parent that is gone). */
export const EXIT_STOPPED = 6;

/** Thrown at the end of a block when the run was asked to stop; caught in main, never by a row's own handler. */
class StopRequested extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Machine-wide CPU use between two samples of os.cpus(), as a fraction of all logical processors. */
function cpuSample(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
  }
  return { idle, total };
}
const busy = (a: { idle: number; total: number }, b: { idle: number; total: number }) =>
  b.total > a.total ? r1(100 * (1 - (b.idle - a.idle) / (b.total - a.total))) : NaN;

/** Where an edit goes: the end of the first plain text line after the first heading. */
function insertionPoint(text: string, markdown: boolean): number {
  const heading = markdown ? text.search(/^## /m) : text.indexOf('\\section');
  let pos = text.indexOf('\n', Math.max(0, heading)) + 1;
  while (pos > 0 && pos < text.length) {
    const end = text.indexOf('\n', pos);
    const line = text.slice(pos, end < 0 ? undefined : end).replace(/\r$/, '');
    if (/^\s*[A-Za-z]/.test(line) && !line.includes('%')) {
      return pos + line.length;
    }
    pos = end + 1;
  }
  throw new Error('no plain text line after the first heading');
}

function pages(result: CompileResult): number | null {
  const m = /Output written on [^(]+\((\d+) pages?/.exec(result.log) ?? /(\d+) pages?, \d+ bytes/.exec(result.transcript);
  return m ? Number(m[1]) : null;
}

function synctexText(bytes: Uint8Array | null | undefined): string | null {
  if (!bytes) {
    return null;
  }
  return sha(bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes);
}

/** Waits until `service`'s engine host has no early run still starting or in its preamble (at most 60 s); the wait, ms. */
async function untilIdle(service: EngineService | null): Promise<number> {
  const t0 = performance.now();
  while (service?.running) {
    const state = await earlyState(service);
    if (state !== 'starting' && state !== 'preamble') {
      break;
    }
    if (performance.now() - t0 > 60000) {
      throw new Error('an early run stayed in its preamble for 60 s');
    }
    await sleep(10);
  }
  return Math.round(performance.now() - t0);
}

/** A line of the final pass's log that asks for a rerun or names an undefined reference or citation (the same check a comparison with other TeX tools applies to theirs). */
const UNRESOLVED = /(Reference|Citation) [`'][^']*' on page \d+ undefined|There were undefined (references|citations)|Label\(s\) may have changed|Rerun to get/i;
/** The characters the final pass's log reports as missing from a font other than nullfont, as sorted code points ("U+2081"). */
function missingChars(log: string): string[] {
  const found = new Set<string>();
  for (const m of log.matchAll(/Missing character: There is no (.+?) (?:\(U\+([0-9A-Fa-f]+)\) )?in font (?!nullfont)/g)) {
    found.add(m[2] ? `U+${m[2].toUpperCase()}` : `U+${(m[1].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`);
  }
  return [...found].sort();
}

function sampleOf(doc: BenchDoc, mode: Mode, rep: number, prepared: PreparedCompile, result: CompileResult, convertMs: number | null, serviceMs: number, engineStartMs: number, cpu: number, freeMemMB: number): Sample {
  // A missing CPU time or restore time stays null (stepTotals): never a number that looks like a gain.
  const { tools, callMainMs, callMainCpuMs, restoreMs, sums: p } = stepTotals(result.steps);
  const aux = result.state.find((f) => f.path.endsWith('.aux'));
  const problems = diagnosticsFor(result, prepared).map((d) => [d.file, d.line, d.severity, d.message]);
  return {
    doc: doc.id,
    mode,
    rep,
    convertMs,
    collectMs: prepared.collectMs,
    serviceMs: Math.round(serviceMs),
    hostTotalMs: result.timings.totalMs,
    ipcMs: Math.round(serviceMs - result.timings.totalMs),
    engineStartMs,
    // Fix 1e: a pass woken in an early run counts the preamble run in its TeX time; take the early run's reach out.
    hiddenWaitMs: hiddenWaitMs({ totalMs: result.timings.totalMs, steps: result.steps.map((x) => ({ ms: x.ms, restoreMs: x.probe?.restoreMs })), mountProjectMs: result.probe?.mountProjectMs ?? 0, resultMs: result.probe?.resultMs ?? 0, reachMs: earlyReach(result) }),
    prepInstantiateMs: result.timings.instantiateMs,
    prepMountMs: result.probe?.mountStaticMs ?? 0,
    ...startParts(result.timings.workerBootMs, result.probe),
    ...afterTexOf(result.probe),
    ...witnessOf(result.probe),
    ...checkEndOf(result.probe),
    mountProjectMs: result.probe?.mountProjectMs ?? 0,
    tools,
    callMainMs: r1(callMainMs),
    callMainCpuMs: callMainCpuMs === null ? null : r1(callMainCpuMs),
    jobCpuMs: typeof result.probe?.jobCpuMs === 'number' && Number.isFinite(result.probe.jobCpuMs) ? result.probe.jobCpuMs : null,
    restoreMs: restoreMs === null ? null : r1(restoreMs),
    lz4DecodeMs: r1(p.lz4DecodeMs),
    lz4ReadMs: r1(p.lz4Ms),
    lz4Bytes: p.lz4Bytes,
    lz4Chunks: p.lz4Chunks,
    fsMs: r1(p.fsMs),
    lookups: p.lookups,
    lookupMisses: p.lookupMisses,
    opens: p.opens,
    openMisses: p.openMisses,
    t1cFiles: p.t1cFiles,
    t1cMs: r1(p.t1cMs),
    resultMs: result.probe?.resultMs ?? 0,
    passes: result.passes,
    heapMB: Math.round(Math.max(0, ...result.steps.map((s) => s.heapBytes)) / 1048576),
    pdfBytes: result.pdf?.length ?? 0,
    pages: pages(result),
    errors: result.log.split('\n').filter((l) => l.startsWith('!') || /^[^\s:]+:\d+: /.test(l)).length,
    unresolved: UNRESOLVED.exec(result.log)?.[0] ?? null,
    missingChars: missingChars(result.log),
    pdfSha: result.pdf ? sha(result.pdf) : null,
    ...(result.pdf ? { pdfTail: pdfTailOk(result.pdf) } : {}),
    auxSha: aux ? sha(aux.data) : null,
    problemsSha: sha(JSON.stringify(problems)),
    synctexSha: synctexText(result.synctex),
    cpuBusyPct: cpu,
    freeMemMB,
    files: Object.fromEntries(Object.entries(result.probe ?? {}).filter(([k]) => k.startsWith('file:')).map(([k, v]) => [k.slice(5), v])),
    ...earlyFields(result),
    ...preambleFields(result, prepared.job.main),
  };
}

/** pdf.js in Node on the first page, as the viewer's worker parses it (no drawing: Node has no canvas). */
async function renderProxy(pdf: Uint8Array, reps: number): Promise<{ openMs: number; firstPageOpsMs: number; firstPageTextMs: number; pages: number }[]> {
  const build = path.join(root, 'node_modules', 'pdfjs-dist', 'legacy', 'build');
  const pdfjs = (await import(pathToFileURL(path.join(build, 'pdf.mjs')).href)) as {
    GlobalWorkerOptions: { workerSrc: string };
    getDocument(src: Record<string, unknown>): { promise: Promise<{ numPages: number; getPage(n: number): Promise<{ getOperatorList(): Promise<unknown>; getTextContent(): Promise<unknown> }> }>; destroy(): Promise<void> };
  };
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(build, 'pdf.worker.mjs')).href;
  }
  const out = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    const task = pdfjs.getDocument({ data: pdf.slice(), verbosity: 0, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, standardFontDataUrl: pathToFileURL(path.join(root, 'node_modules', 'pdfjs-dist', 'standard_fonts')).href + '/' });
    const doc = await task.promise;
    const t1 = performance.now();
    const page = await doc.getPage(1);
    await page.getOperatorList();
    const t2 = performance.now();
    await page.getTextContent();
    const t3 = performance.now();
    out.push({ openMs: r1(t1 - t0), firstPageOpsMs: r1(t2 - t1), firstPageTextMs: r1(t3 - t2), pages: doc.numPages });
    await task.destroy();
  }
  return out;
}

async function main(): Promise<void> {
  // A reader that has gone (a pipe to a dead queue or tee) must not end the run in the middle of a block: the
  // parent-gone check ends it at the next block.
  ignoreStreamErrors([process.stdout, process.stderr]);
  const args = parseBenchArgs(process.argv.slice(2));
  if (!EARLY_SUPPORTED && args.prepareNext) {
    throw new Error('this build has no early run of the next quick pass: --prepare-next is for the branch that has it');
  }
  if (!PREAMBLE_SUPPORTED && (args.preamble || args.preamblePasses)) {
    throw new Error('this build has no preamble format: --ab {"preamble":"on"} and --preamble-passes are for the branch that has it');
  }
  // Read before the lock: a broken report stops the tool at once.
  const reported = parseStartLoad(process.env.LIVEMD2TEX_SPEED_START_LOAD);
  const release = takeLock(args.label);
  requireProbeBuild();
  process.env.LIVEMD2TEX_SPEED_PROBE = '1';
  const start = await startLoad(reported);
  console.log(`start: machine CPU ${start.cpuPct} % over 2 s, free memory ${start.freeMemMB} MB${start.reported ? `, reported ${JSON.stringify(start.reported)}` : ''}`);
  if (start.freeMemMB < args.minStartFreeMB) {
    // A calibration that started with 1.3 GB free once reached 705 MB and had to retry pairs.
    throw new Error(`${start.freeMemMB} MB free at the start, under --min-start-free-mb (${args.minStartFreeMB}): close something and start again`);
  }
  // On battery the run does not start, and it stops at the first reading that is not mains (fix 1g). The exit
  // handlers release the lock and end the watcher.
  const power = startPowerWatcher((problem) => {
    console.error(`stopping: ${problem}`);
    process.exit(3);
  });
  if (power) {
    console.log(`power: battery status ${power.first()} at the start (2 is mains; null: no battery)`);
  }
  const powerMode = readPowerMode();
  if (args.journal) {
    console.log(`power plan: ${powerMode.plan ?? 'unknown'}, CPU clock ${powerMode.currentMHz ?? '?'} of ${powerMode.maxMHz ?? '?'} MHz`);
  }
  // The frozen clock (fix 1c): one epoch for both hosts; a test is given its calibration's.
  const epoch = args.epoch === 'fixed' ? null : args.epoch === 'auto' ? epochForRun() : args.epoch;
  if (epoch !== null) {
    const day = epochDay(epoch);
    console.log(`epoch: ${epoch} (UTC day ${day})`);
    const refusal = epochDayProblem(epoch);
    if (refusal) {
      // P's format check is refused on every job when the epoch's day is not the run's local date, so the run
      // would fail or pass without measuring what it claims. Exit 4, the tool-fault code (the lock and the watcher end at exit).
      console.error(`refusing to run: ${refusal}`);
      process.exit(4);
    }
  }
  const assets = engineAssets(args.data, args.engine, root, epoch);
  const service = new EngineService({ modulePath: path.join(root, 'dist', 'engine-host.js'), assets: () => assets, idleMinutes: () => 0, log: () => undefined });
  service.execArgv = args.hostArgs;
  const twoHosts = args.abHostGiven || args.abData !== null || Object.keys(args.abEnv).length > 0 || args.abEngine !== null;
  const assetsB = args.abData || args.abEngine ? engineAssets(args.abData ?? args.data, args.abEngine ?? args.engine, root, epoch) : assets;
  const serviceB = twoHosts ? new EngineService({ modulePath: path.join(root, 'dist', 'engine-host.js'), assets: () => assetsB, idleMinutes: () => 0, log: () => undefined }) : null;
  if (serviceB) {
    serviceB.execArgv = [...args.hostArgs, ...args.abHost];
  }
  /** Runs `f` with host B's environment (the fork copies the environment when host B starts). */
  const asB = async <T>(f: () => Promise<T>): Promise<T> => {
    const saved = Object.fromEntries(Object.keys(args.abEnv).map((k) => [k, process.env[k]]));
    Object.assign(process.env, args.abEnv);
    try {
      return await f();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  };
  const paired = args.ab !== null || serviceB !== null;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-speed-'));
  const started = new Date();
  // An image folder by its own name, or its package's when it is a package's data/ folder; an engine folder by its
  // own name. Names are for reading; the hashes decide what is the same: an engine by its files (glue, WebAssembly,
  // texmf-override.cnf), an image by its index file.
  const folderName = (d: string | null) => (d ? (path.basename(d) === 'data' ? path.basename(path.dirname(d)) : path.basename(d)) : null);
  const engineName = (d: string | null) => (d ? path.basename(d) : null);
  const engineSha = (a: typeof assets) => sha(engineHashFiles(a).map((p) => sha(readFileSync(p))).join(''));
  const dataSha = (a: typeof assets) => sha(readFileSync(a.index));
  const machine: RunMachine & Record<string, unknown> = {
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    freeMemMBAtStart: start.freeMemMB,
    start,
    platform: `${os.platform()} ${os.release()}`,
    // The build under test and the CPU timer's step (fix 1b): compare.js refuses a calibration of another build.
    build: buildRecord(),
    cpuTimerStepMs: cpuTimerStepMs(),
    runtime: { node: process.versions.node, v8: process.versions.v8, electron: process.versions.electron ?? null },
    hostArgs: args.hostArgs,
    data: folderName(args.data) ?? 'the staged image (dist/data)',
    dataSha: dataSha(assets),
    engine: engineName(args.engine) ?? 'the staged engine (dist/engine)',
    engineSha: engineSha(assets),
    // The variables both hosts set over the engine's environment (the fixed dates; assets.ts).
    engineEnv: assets.env ?? {},
    // The frozen clock, seconds (null: the fixed 2023 dates); compare.js refuses a calibration of another epoch.
    epoch: epoch ?? assets.env?.SOURCE_DATE_EPOCH ?? null,
    env: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[0].startsWith('LIVEMD2TEX_SPEED_') && e[1] !== undefined)),
    ab: args.ab,
    abHost: args.abHostGiven ? args.abHost : null,
    abData: folderName(args.abData),
    abDataSha: args.abData ? dataSha(assetsB) : null,
    abEnv: args.abEnv,
    abEngine: engineName(args.abEngine),
    abEngineSha: args.abEngine ? engineSha(assetsB) : null,
    pauseMs: args.pauseMs,
    restartEvery: args.restartEvery,
    prepareNext: args.prepareNext,
    idleWait: args.idleWait,
    preamblePasses: args.preamblePasses,
    powerMode,
    maxBusy: args.maxBusy,
    minFreeMB: args.minFreeMB,
    retries: args.retries,
  };
  const hostRestarts: HostRestart[] = [];
  const samples: Sample[] = [];
  // The journal (journal.ts): the header now, a line for each finished block, one for each document's row facts, an end line.
  const journalLine = (line: JournalLine): void => {
    if (args.journal) {
      appendJsonLine(args.journal, line);
    }
  };
  const shardId = args.shard ?? args.label;
  if (args.journal) {
    machine.power = { readings: power?.readings() ?? [], ...(power ? {} : { noWatcher: `no power watcher on ${os.platform()}` }) };
    journalLine({ type: 'header', version: 1, shard: shardId, gen: args.gen, cells: args.cells, blocks: args.blocks, label: args.label, started: started.toISOString(), machine });
  }
  let flushedPower = power?.readings().length ?? 0;
  let flushedSamples = 0;
  let flushedRestarts = 0;
  let blockStartedAt = Date.now();
  const carries: Record<string, Carry> = args.carry ? (JSON.parse(readFileSync(args.carry, 'utf8')) as Record<string, Carry>) : {};
  const re = args.restartEvery;
  /** The repetitions [from, to) of a mode's row that this run does, or null when the row has none in the block range. */
  const repRange = (mode: Mode): [number, number] | null => {
    const total = args.reps[mode];
    if (args.blocks === null) {
      return [0, total];
    }
    const from = args.blocks[0] * re;
    const to = Math.min((args.blocks[1] + 1) * re, total);
    return from < to ? [from, to] : null;
  };
  /** Why the run is asked to stop, or null: the stop file exists, or the parent that started it has gone. */
  const stopReason = (): string | null => {
    if (args.stopFile && existsSync(args.stopFile)) {
      return 'the stop file exists';
    }
    const parent = Number(process.env.LIVEMD2TEX_SPEED_PARENT_PID);
    if (Number.isInteger(parent) && parent > 0 && !pidAlive(parent)) {
      return `the parent process ${parent} has gone`;
    }
    return null;
  };
  /**
   * After a pair: when it ended a block (the last pair before a restart, or the row's last asked for), append the
   * block's line (its samples, restarts, the power readings since the last line with one taken right now, the row's
   * carried state), then end the run if it was asked to stop.
   */
  const blockEnd = (doc: BenchDoc, mode: Mode, rep: number, range: [number, number], carryOf: () => Carry): void => {
    if (!args.journal || !((rep + 1) % re === 0 || rep + 1 === range[1])) {
      return;
    }
    const endedAt = Date.now();
    power?.reading();
    const readings = power ? power.readings() : [];
    journalLine({
      type: 'block',
      doc: doc.id,
      mode,
      block: Math.floor(rep / re),
      reps: [Math.floor(rep / re) * re, rep],
      startedAt: blockStartedAt,
      endedAt,
      samples: samples.slice(flushedSamples),
      hostRestarts: hostRestarts.slice(flushedRestarts),
      power: readings.slice(flushedPower),
      carry: carryOf(),
    });
    flushedSamples = samples.length;
    flushedRestarts = hostRestarts.length;
    flushedPower = readings.length;
    blockStartedAt = Date.now();
    const why = stopReason();
    if (why) {
      throw new StopRequested(why);
    }
  };
  let stopped: string | null = null;
  /** With the preamble format's switch: each document's check, made before its timed quick pairs. */
  const preambleChecks: Record<string, { ms: number; cpuMs: number | null; processCpuMs: number; dumpCheck: string | null; bytes: number; stored: boolean; reason?: string }> = {};
  /** Documents whose rows failed: recorded, and the run goes on (compare.js fails it). */
  const failedRows: { doc: string; error: string }[] = [];
  /**
   * With --preamble-passes, per document: the untimed passes made (before the quick pairs, before the cold and save
   * compiles), and the engine host's preamble checks after its rows (started, cancelled, refused, stored, in all).
   */
  const preamblePassesRun: Record<string, { priming: number; guard: number }> = {};
  const preambleCounts: Record<string, { started: number; cancelled: number; refused: number; stored: number }> = {};
  /** The order of a pair: A then B on even repetitions, B then A on odd ones; one plain run without pairing. */
  const pairOrder = (rep: number): Variant[] => (paired ? (rep % 2 === 0 ? ['A', 'B'] : ['B', 'A']) : [undefined]);
  const hostStarts: { ms: number; host: 'A' | 'B' }[] = [];
  const renders: Record<string, unknown> = {};
  const memory: Record<string, { A: EngineMemory | null; B?: EngineMemory | null }> = {};
  try {
    /** Stops and starts the engine hosts, B first when `bFirst`, and returns each start's time. */
    const startHosts = async (bFirst: boolean): Promise<{ ms: number; host: 'A' | 'B' }[]> => {
      const out: { ms: number; host: 'A' | 'B' }[] = [];
      for (const host of serviceB ? (bFirst ? (['B', 'A'] as const) : (['A', 'B'] as const)) : (['A'] as const)) {
        const s = host === 'B' && serviceB ? serviceB : service;
        await s.stop();
        const t0 = performance.now();
        await (host === 'B' ? asB(() => s.prepare()) : s.prepare());
        out.push({ ms: Math.round(performance.now() - t0), host });
      }
      return out;
    };
    // Engine host start: fork, compile the module, read the image (paid once per window, or after the idle stop).
    for (let i = 0; i < args.hostStarts; i++) {
      hostStarts.push(...(await startHosts(i % 2 === 1)));
      await sleep(args.pauseMs);
    }
    const all = await materializeBenchSet(tmp);
    const docs = all.filter((d) => !args.docs || args.docs.includes(d.id));
    /** With --prepare-next, quick passes ask for an early run, as the extension does with the setting on. */
    const nextPass: NextPassContext | undefined = args.prepareNext ? { trusted: true, compileOn: 'pause', setting: 'all' } : undefined;
    /** With the preamble format's switch, B's quick passes ask for a format (early runs off), as the setting does. */
    const preambleOn: NextPassContext = preambleContext();
    const nextPassOf = (variant: Variant): NextPassContext | undefined => (args.preamble ? (variant === 'B' ? preambleOn : undefined) : nextPass);
    for (const listed of docs) {
      let doc = listed;
      // The row's place in the whole document set, not in this run's list: which host starts first in a block then
      // depends on the document and the block, whichever shard the block is in.
      const d = all.findIndex((x) => x.id === listed.id);
      try {
        // A document whose main file has gone from the temporary folder (once, on 2026-11-15, the beamer file was
        // missing before its rows; nothing in the bench deletes it) is copied again into a fresh folder, untimed,
        // so one lost file does not end the run as a tool fault. The log says so.
        if (!existsSync(path.join(doc.folder, doc.main))) {
          const again = (await materializeBenchSet(path.join(tmp, `again-${d}`))).find((x) => x.id === doc.id);
          if (again && existsSync(path.join(again.folder, again.main))) {
            console.log(`  ${doc.id.padEnd(8)} its main file was missing from the temporary folder: copied again`);
            doc = again;
          }
        }
        const fs = nodeFs(doc.folder);
        const original = readFileSync(path.join(doc.folder, doc.main), 'utf8');
        const at = insertionPoint(original, doc.source === 'markdown');
        const textFor = (edits: number) => original.slice(0, at) + Array.from({ length: edits }, (_, i) => ` speedword${i + 1}`).join('') + original.slice(at);
        let state: DocumentState | undefined;
        let lastPdf: Uint8Array | null = null;
        /** The carried state a row's first block starts from when it is not block 0 (--carry); a missing entry is a mistake. */
        const carryFor = (mode: Mode, range: [number, number]): Carry | null => {
          if (range[0] === 0) {
            return null;
          }
          const c = carries[`${doc.id}:${mode}`];
          if (!c) {
            throw new Error(`the row ${doc.id}:${mode} starts at block ${Math.floor(range[0] / re)} and --carry has no state for it`);
          }
          return c;
        };

        const once = async (mode: Mode, rep: number, edits: number, key: string, variant: Variant, untimed?: UntimedPass): Promise<Sample> => {
          const text = textFor(edits);
          const pass = mode === 'quick' || mode === 'alternate' ? 'quick' : 'full';
          let convertMs: number | null = null;
          let prepared: PreparedCompile;
          if (doc.source === 'markdown') {
            const c0 = performance.now();
            const conversion = convertMarkdown(text, { sourceName: doc.main });
            convertMs = r1(performance.now() - c0);
            prepared = await prepareMarkdownCompile({
              fs,
              markdownRel: doc.main,
              latex: conversion.latex,
              lineMap: conversion.lineMap,
              engine: conversion.engine,
              previous: state,
              pass,
              ...nextPassArg(nextPassOf(variant)),
            });
          } else {
            prepared = await prepareCompile({ fs, mainRel: doc.main, engineSetting: 'pdflatex', overrides: new Map([[doc.main, new TextEncoder().encode(text)]]), previous: state, pass, ...nextPassArg(nextPassOf(variant)) });
          }
          if (args.ab !== null) {
            prepared.job.files.push({ path: '.speed.json', data: new TextEncoder().encode(variant === 'B' ? args.ab : '{}') });
          }
          // Both hosts idle first: an early run still in its preamble would take CPU from this timed compile.
          const idleWaitMs = args.prepareNext && args.idleWait ? (await untilIdle(service)) + (await untilIdle(serviceB)) : undefined;
          // Fix 1h: and both standbys ready, A's included. The alternate, cold and save rows put an untimed pass (the guard
          // row's check passes, for P) right before the timed one; on the old order only the host with time to start a
          // standby would have one. The wait is for the standby, not for the check: the guard row times a compile that
          // cancels a running check. The follow and fresh rows do not wait.
          const standbyWaitMs =
            args.standbyWaitMs > 0 && (mode === 'cold' || mode === 'quick' || mode === 'save' || mode === 'alternate')
              ? await waitForStandby([{ name: 'A', memory: () => service.memory() }, ...(serviceB ? [{ name: 'B', memory: () => serviceB.memory() }] : [])], args.standbyWaitMs)
              : undefined;
          const freeMemMB = Math.round(os.freemem() / 1048576);
          const c0 = cpuSample();
          const t0 = performance.now();
          const startedAt = Date.now();
          const onB = serviceB !== null && variant === 'B';
          const { result, engineStartMs } = onB ? await asB(() => serviceB.compile(prepared.job, key)) : await service.compile(prepared.job, key);
          const serviceMs = performance.now() - t0;
          const endedAt = Date.now();
          const cpu = busy(c0, cpuSample());
          if (!result.ok && !result.pdf) {
            console.log(`      ${doc.id} ${mode} ${rep}: no PDF (${result.error ?? ''})`);
          }
          if (result.ok) {
            state = nextState(result, prepared);
          }
          lastPdf = result.pdf ?? lastPdf;
          if (args.keepPdfs && result.pdf) {
            // After the timing, before the pause: the PDF of every compile, for a look at the bytes.
            mkdirSync(args.keepPdfs, { recursive: true });
            writeFileSync(path.join(args.keepPdfs, `${args.label}-${doc.id}-${mode}-${rep}${variant ?? ''}-${Date.now()}.pdf`), result.pdf);
          }
          const s: Sample = { ...sampleOf(doc, mode, rep, prepared, result, convertMs, serviceMs, engineStartMs, cpu, freeMemMB), startedAt, endedAt, ...(standbyWaitMs === undefined ? {} : { standbyWaitMs }), ...(untimed ? { untimed } : {}), ...(idleWaitMs !== undefined ? { idleWaitMs } : {}), ...(variant ? { variant } : {}) };
          samples.push(s);
          const steps = result.steps.map((x) => `${x.argv[0]} ${x.ms}`).join(', ');
          const early = s.earlyUsed === undefined ? '' : s.earlyUsed ? ` early used (CPU before the wake ${s.earlyCpuMs})` : ` early not used (${s.earlyReason})`;
          console.log(`  ${doc.id.padEnd(8)} ${mode.padEnd(6)} ${rep}${variant ?? ''}: service ${s.serviceMs} ms [${steps}] job CPU ${s.jobCpuMs} restore ${s.restoreMs} wait ${s.hiddenWaitMs} machine ${s.cpuBusyPct}% pdf ${s.pdfSha}${early}`);
          await sleep(args.pauseMs);
          return s;
        };

        /**
         * Runs one unit (a pair, or one compile unpaired) and runs it again while the machine was busier than
         * --max-busy during any of its compiles, or had less than --min-free-mb free before one; each try records its
         * number; the busy tries are kept, marked discarded; the last is marked noisy.
         */
        const unit = async (run: () => Promise<Sample[]>): Promise<void> => {
          for (let attempt = 0; ; attempt++) {
            const got = await run();
            for (const s of got) {
              s.attempt = attempt;
            }
            const tooBusy = got.some((s) => !(s.cpuBusyPct <= args.maxBusy) || !(s.freeMemMB >= args.minFreeMB));
            if (!tooBusy) {
              return;
            }
            if (attempt >= args.retries) {
              for (const s of got) {
                s.noisy = true;
              }
              return;
            }
            for (const s of got) {
              s.discarded = true;
            }
          }
        };

        // A first compile of each document in each engine host, not counted: it carries all the document's files to
        // the host, and the engine's code runs for the first time in that host.
        for (const variant of serviceB ? (['A', 'B'] as const) : [undefined]) {
          await once('warmup', 0, 0, `${doc.id}-warmup`, variant);
        }
        service.forget(`${doc.id}-warmup`);
        serviceB?.forget(`${doc.id}-warmup`);

        /** One uncounted compile of the unedited text in each host after a restart; the row's carried state stays. */
        const rewarm = async (): Promise<void> => {
          const carried = state;
          const pdf = lastPdf;
          for (const variant of ['A', 'B'] as const) {
            state = undefined;
            await once('warmup', 2, 0, `${doc.id}-rewarm`, variant);
          }
          service.forget(`${doc.id}-rewarm`);
          serviceB?.forget(`${doc.id}-rewarm`);
          state = carried;
          lastPdf = pdf;
        };
        /**
         * Two hosts: before every --restart-every pairs of a row, both hosts start again, the one started first
         * alternating within the row (and between documents), so a host's start order never stays with A or B for a
         * whole row; recorded in the result file. Returns whether they did.
         */
        const restartBefore = async (mode: Mode, rep: number): Promise<boolean> => {
          if (!serviceB || rep % args.restartEvery !== 0) {
            return false;
          }
          const starts = await startHosts((Math.floor(rep / args.restartEvery) + d) % 2 === 1);
          hostRestarts.push({ doc: doc.id, mode, beforeRep: rep, order: starts.map((s) => s.host), ms: starts.map((s) => s.ms) });
          await rewarm();
          return true;
        };
        /**
         * With --prepare-next: an untimed quick pass of this document in one host, on the carried state, which asks for
         * an early run (host B starts one; host A, off, does not). The row's carried state is left as it was.
         */
        const untimedQuick = async (edits: number, key: string, variant: Variant): Promise<void> => {
          const carried = state;
          const text = textFor(edits);
          const prepared =
            doc.source === 'markdown'
              ? await (async () => {
                  const c = convertMarkdown(text, { sourceName: doc.main });
                  return prepareMarkdownCompile({ fs, markdownRel: doc.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, previous: carried, pass: 'quick', ...nextPassArg(nextPass) });
                })()
              : await prepareCompile({ fs, mainRel: doc.main, engineSetting: 'pdflatex', overrides: new Map([[doc.main, new TextEncoder().encode(text)]]), previous: carried, pass: 'quick', ...nextPassArg(nextPass) });
          const host = serviceB !== null && variant === 'B' ? serviceB : service;
          await (variant === 'B' && serviceB ? asB(() => host.compile(prepared.job, key)) : host.compile(prepared.job, key));
          state = carried;
        };
        /**
         * With --prepare-next: before a row's timed pairs, and after each restart, one untimed quick pass in each host,
         * so host B's first timed pass already has an early run waiting.
         */
        const primeEarly = async (edits: number, key: string): Promise<void> => {
          if (!args.prepareNext) {
            return;
          }
          for (const variant of serviceB ? (['A', 'B'] as const) : [undefined]) {
            await untimedQuick(edits, key, variant);
          }
        };
        /**
         * With --prepare-next: an untimed quick pass of another document (article, or bib for the article), in one host,
         * so a waiting early run is there for the timed first compile to end. Its state is kept between pairs.
         */
        /**
         * With --preamble-passes: an untimed quick pass's job for `text`, as B or A sends it (with the format's switch,
         * B's asks for a format), on the carried state; Markdown through the converter, as a timed pass.
         */
        const preamblePassJob = async (text: string, variant: Variant): Promise<PreparedCompile> => {
          const prepared =
            doc.source === 'markdown'
              ? await (async () => {
                  const c = convertMarkdown(text, { sourceName: doc.main });
                  return prepareMarkdownCompile({ fs, markdownRel: doc.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, previous: state, pass: 'quick', ...nextPassArg(nextPassOf(variant)) });
                })()
              : await prepareCompile({ fs, mainRel: doc.main, engineSetting: 'pdflatex', overrides: new Map([[doc.main, new TextEncoder().encode(text)]]), previous: state, pass: 'quick', ...nextPassArg(nextPassOf(variant)) });
          if (args.ab !== null) {
            prepared.job.files.push({ path: '.speed.json', data: new TextEncoder().encode(variant === 'B' ? args.ab : '{}') });
          }
          return prepared;
        };
        /** With --preamble-passes: one untimed quick pass in the one host; the row's carried state is left as it was. */
        const untimedPreamblePass = async (text: string, key: string, variant: Variant, kind: 'priming' | 'guard'): Promise<void> => {
          const prepared = await preamblePassJob(text, variant);
          await service.compile(prepared.job, key);
          const n = (preamblePassesRun[doc.id] ??= { priming: 0, guard: 0 });
          n[kind]++;
        };
        /**
         * Whether this document's quick pass can have a format: the field its job would carry with the switch on, decided
         * by the job's own engine (never XeLaTeX), the same in the test and in its calibration.
         */
        let applies: boolean | undefined;
        const formatApplies = async (): Promise<boolean> => {
          if (applies === undefined) {
            const prepared = await preamblePassJob(textFor(1), 'A');
            applies = formatAppliesTo(prepared.engine.engine);
            if (!applies) {
              console.log(`  ${doc.id.padEnd(8)} no preamble format for this document (${prepared.engine.engine}): no untimed passes`);
            }
          }
          return applies;
        };
        /**
         * With --preamble-passes, before a document's timed quick pairs: two untimed quick passes of B's first text; with
         * the switch, then the host's answer after its check. A format that is not stored is recorded (the row then runs
         * without one, and compare.js fails it if it is aimed).
         */
        const primePreamble = async (key: string): Promise<void> => {
          if (!args.preamblePasses || !(await formatApplies())) {
            return;
          }
          const carried = state;
          for (let i = 0; i < 2; i++) {
            await untimedPreamblePass(textFor(1), key, 'B', 'priming');
            state = carried;
          }
          if (!args.preamble) {
            return; // the calibration: the same passes, which ask for nothing
          }
          const status = await preambleChecksOf(service);
          const prefix = `${key}\u0000`;
          const format = status?.formats.find((f) => f.document.startsWith(prefix));
          const check = status?.checks.filter((c) => c.document.startsWith(prefix)).at(-1);
          const recorded = { ms: check?.ms ?? 0, cpuMs: check?.cpuMs ?? null, processCpuMs: check?.processCpuMs ?? 0, dumpCheck: check?.dumpCheck ?? null };
          if (!format || !check) {
            const reason = check ? `${check.outcome}: ${check.reason ?? ''}` : 'no check ran';
            preambleChecks[doc.id] = { ...recorded, bytes: 0, stored: false, reason };
            console.log(`  ${doc.id.padEnd(8)} no preamble format was stored (${reason}): the row runs without one`);
            return;
          }
          preambleChecks[doc.id] = { ...recorded, bytes: format.bytes, stored: true };
          console.log(`  ${doc.id.padEnd(8)} preamble format stored: check ${check.ms} ms, CPU ${check.cpuMs ?? '?'} ms, ${format.bytes} bytes`);
        };
        /**
         * With --preamble-passes, before a timed cold or save compile of a LaTeX document whose quick pass can have a
         * format: two untimed quick passes of a text whose preamble has one more comment line (a new key each time, so no
         * back-off applies), on the side's own terms. With the switch a check is then running on B, which the timed
         * compile cancels; on A, and in the calibration, the passes ask for nothing.
         */
        const guardCheck = async (rep: number, variant: Variant): Promise<void> => {
          if (!args.preamblePasses || doc.source === 'markdown' || !(await formatApplies())) {
            return;
          }
          const original = readFileSync(path.join(doc.folder, doc.main), 'utf8');
          const text = original.replace(/^(\\begin\{document\})/m, `% guard ${rep}${variant ?? ''}\n$1`);
          const carried = state;
          for (let i = 0; i < 2; i++) {
            await untimedPreamblePass(text, `${doc.id}-guard`, variant, 'guard');
            state = carried;
          }
        };
        const partner = all.find((x) => x.id === (doc.id === 'article' ? 'bib' : 'article'));
        let otherState: DocumentState | undefined;
        const otherDocPass = async (n: number, variant: Variant): Promise<void> => {
          if (!partner) {
            throw new Error('the first-compile row with --prepare-next needs the article and bib documents');
          }
          const pOriginal = readFileSync(path.join(partner.folder, partner.main), 'utf8');
          const pAt = insertionPoint(pOriginal, false);
          const text = pOriginal.slice(0, pAt) + ` otherword${n}` + pOriginal.slice(pAt);
          const prepared = await prepareCompile({ fs: nodeFs(partner.folder), mainRel: partner.main, engineSetting: 'pdflatex', overrides: new Map([[partner.main, new TextEncoder().encode(text)]]), previous: otherState, pass: otherState ? 'quick' : 'full', ...nextPassArg(nextPass) });
          const host = serviceB !== null && variant === 'B' ? serviceB : service;
          const { result } = variant === 'B' && serviceB ? await asB(() => host.compile(prepared.job, `${partner.id}-other`)) : await host.compile(prepared.job, `${partner.id}-other`);
          if (result.ok) {
            otherState = nextState(result, prepared);
          }
        };
        for (const mode of args.modes) {
          if (mode === 'fresh') {
            for (let rep = 0; rep < args.reps.fresh; rep++) {
              await unit(async () => {
                const got: Sample[] = [];
                for (const variant of pairOrder(rep)) {
                  await (serviceB && variant === 'B' ? serviceB : service).stop();
                  state = undefined;
                  got.push(await once('fresh', rep, 0, `${doc.id}-fresh-${rep}${variant ?? ''}`, variant));
                }
                return got;
              });
            }
          } else if (mode === 'cold') {
            const range = repRange('cold');
            if (!range) {
              continue;
            }
            const resumed = carryFor('cold', range);
            if (resumed) {
              otherState = deserializeState(resumed.otherState);
            }
            for (let rep = range[0]; rep < range[1]; rep++) {
              await restartBefore('cold', rep);
              await unit(async () => {
                const got: Sample[] = [];
                for (const variant of pairOrder(rep)) {
                  // With --prepare-next, a quick pass of another document first: the first compile then ends its early
                  // run, as when someone opens a document while editing another.
                  if (args.prepareNext) {
                    await otherDocPass(rep + 1, variant);
                  }
                  state = undefined;
                  await guardCheck(rep, variant);
                  const key = `${doc.id}-cold-${rep}${variant ?? ''}`;
                  got.push(await once('cold', rep, 0, key, variant));
                  service.forget(key);
                  serviceB?.forget(key);
                }
                return got;
              });
              blockEnd(doc, 'cold', rep, range, () => ({ state: null, otherState: serializeState(otherState) }));
            }
          } else if (mode === 'follow') {
            // Each timed quick pass comes at once after an untimed quick pass of the same document in the same host,
            // cancelled after --follow-cancel ms if still running, so every pair's compile meets the moment the
            // earlier standby start is for: its worker was taken a moment ago.
            const key = `${doc.id}-follow`;
            for (const variant of serviceB ? (['A', 'B'] as const) : [undefined]) {
              state = undefined;
              await once('warmup', 1, 0, key, variant);
            }
            const interrupted = async (edits: number, variant: Variant): Promise<UntimedPass> => {
              const text = textFor(edits);
              const prepared =
                doc.source === 'markdown'
                  ? await (async () => {
                      const c = convertMarkdown(text, { sourceName: doc.main });
                      return prepareMarkdownCompile({ fs, markdownRel: doc.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, previous: state, pass: 'quick' });
                    })()
                  : await prepareCompile({ fs, mainRel: doc.main, engineSetting: 'pdflatex', overrides: new Map([[doc.main, new TextEncoder().encode(text)]]), previous: state, pass: 'quick' });
              const host = serviceB !== null && variant === 'B' ? serviceB : service;
              const run = () => host.compile(prepared.job, key);
              // Cancelled only if still running after --follow-cancel ms; a pass that ends sooner is not waited out.
              return timedCancelAfter(() => (variant === 'B' && serviceB ? asB(run) : run()), args.followCancelMs, () => host.cancel(prepared.job.id));
            };
            for (let rep = 0; rep < args.reps.follow; rep++) {
              await restartBefore('follow', rep);
              const carried: DocumentState | undefined = state;
              await unit(async () => {
                const got: Sample[] = [];
                for (const variant of pairOrder(rep)) {
                  state = carried;
                  const untimed = await interrupted(rep + 1, variant);
                  state = carried;
                  got.push(await once('follow', rep, rep + 2, key, variant, untimed));
                }
                return got;
              });
            }
            service.forget(key);
            serviceB?.forget(key);
          } else if (mode === 'alternate') {
            // A quick pass of this document right after an untimed quick pass of another one (article, or bib for the
            // article itself), in the same host: someone switching between two documents. With early runs on, the other
            // document's early run is waiting when this pass comes, and this pass ends it.
            const partner = all.find((x) => x.id === (doc.id === 'article' ? 'bib' : 'article'));
            if (!partner) {
              throw new Error('the alternate row needs the article and bib documents');
            }
            const pfs = nodeFs(partner.folder);
            const pOriginal = readFileSync(path.join(partner.folder, partner.main), 'utf8');
            const pAt = insertionPoint(pOriginal, false);
            const pKey = `${partner.id}-alternate`;
            let pState: DocumentState | undefined;
            const partnerPass = async (n: number, variant: Variant) => {
              const text = pOriginal.slice(0, pAt) + ` otherword${n}` + pOriginal.slice(pAt);
              const prepared = await prepareCompile({ fs: pfs, mainRel: partner.main, engineSetting: 'pdflatex', overrides: new Map([[partner.main, new TextEncoder().encode(text)]]), previous: pState, pass: pState ? 'quick' : 'full', ...nextPassArg(nextPass) });
              const host = serviceB !== null && variant === 'B' ? serviceB : service;
              const { result } = variant === 'B' && serviceB ? await asB(() => host.compile(prepared.job, pKey)) : await host.compile(prepared.job, pKey);
              if (result.ok) {
                pState = nextState(result, prepared);
              }
            };
            const key = `${doc.id}-alternate`;
            for (const variant of serviceB ? (['A', 'B'] as const) : [undefined]) {
              state = undefined;
              pState = undefined;
              await partnerPass(0, variant);
              await once('warmup', 1, 0, key, variant);
            }
            const range = repRange('alternate');
            if (!range) {
              continue;
            }
            const resumed = carryFor('alternate', range);
            if (resumed) {
              state = deserializeState(resumed.state);
              pState = deserializeState(resumed.pState);
            }
            for (let rep = range[0]; rep < range[1]; rep++) {
              await restartBefore('alternate', rep);
              const carried: DocumentState | undefined = state;
              await unit(async () => {
                const got: Sample[] = [];
                for (const variant of pairOrder(rep)) {
                  await partnerPass(rep + 1, variant);
                  state = carried;
                  got.push(await once('alternate', rep, rep + 1, key, variant));
                }
                return got;
              });
              blockEnd(doc, 'alternate', rep, range, () => ({ state: serializeState(state), pState: serializeState(pState) }));
            }
            service.forget(key);
            serviceB?.forget(key);
            service.forget(pKey);
            serviceB?.forget(pKey);
          } else if (mode === 'quick' || mode === 'save') {
            // From the state of a first compile of the unedited text, one more word per compile.
            const key = `${doc.id}-${mode}`;
            for (const variant of serviceB ? (['A', 'B'] as const) : [undefined]) {
              state = undefined;
              await once('warmup', 1, 0, key, variant);
            }
            if (mode === 'quick') {
              await primeEarly(0, key);
              await primePreamble(key);
            }
            const range = repRange(mode);
            if (!range) {
              continue;
            }
            const resumed = carryFor(mode, range);
            if (resumed) {
              // The chain's state at the start of the block, in place of the row's first compile: the same carried
              // .aux a run of the whole row has there (the restart and re-warm below then do what it does).
              state = deserializeState(resumed.state);
            }
            for (let rep = range[0]; rep < range[1]; rep++) {
              if ((await restartBefore(mode, rep)) && mode === 'quick') {
                await primeEarly(rep, key);
              }
              // Both compiles of a pair read the same text and the same carried .aux.
              const carried: DocumentState | undefined = state;
              await unit(async () => {
                const got: Sample[] = [];
                for (const variant of pairOrder(rep)) {
                  // With --prepare-next, a save comes after typing: an untimed quick pass of the same text first, whose
                  // early run the save then ends.
                  if (mode === 'save' && args.prepareNext) {
                    await untimedQuick(rep + 1, key, variant);
                  }
                  state = carried;
                  if (mode === 'save') {
                    await guardCheck(rep, variant);
                  }
                  got.push(await once(mode, rep, rep + 1, key, variant));
                }
                return got;
              });
              blockEnd(doc, mode, rep, range, () => ({ state: serializeState(state) }));
            }
            service.forget(key);
            serviceB?.forget(key);
          }
        }
        memory[doc.id] = { A: await service.memory(), ...(serviceB ? { B: await serviceB.memory() } : {}) };
        if (args.preamblePasses) {
          // After a running check has ended: the host's counts, in all so far.
          const counts = (await preambleChecksOf(service))?.counts ?? [];
          const sum = (k: 'started' | 'cancelled' | 'refused' | 'stored') => counts.reduce((n, c) => n + c[k], 0);
          preambleCounts[doc.id] = { started: sum('started'), cancelled: sum('cancelled'), refused: sum('refused'), stored: sum('stored') };
        }
        if (args.render && lastPdf) {
          renders[doc.id] = await renderProxy(lastPdf, 5);
        }
        journalLine({ type: 'row', doc: doc.id, memory: memory[doc.id], ...(preambleChecks[doc.id] ? { preambleChecks: preambleChecks[doc.id] } : {}), ...(preamblePassesRun[doc.id] ? { preamblePassesRun: preamblePassesRun[doc.id] } : {}), ...(preambleCounts[doc.id] ? { preambleCounts: preambleCounts[doc.id] } : {}) });
      } catch (err) {
        if (err instanceof StopRequested) {
          throw err;
        }
        // The run goes on, and its file says which document's rows failed (compare.js fails such a run).
        const error = err instanceof Error ? err.message : String(err);
        failedRows.push({ doc: doc.id, error });
        console.log(`  ${doc.id.padEnd(8)} FAILED: ${error}`);
        journalLine({ type: 'row', doc: doc.id, failed: error });
        flushedSamples = samples.length;
        flushedRestarts = hostRestarts.length;
      }
    }
  } catch (err) {
    if (!(err instanceof StopRequested)) {
      throw err;
    }
    stopped = err.reason;
  } finally {
    await service.stop();
    await serviceB?.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
  if (power) {
    machine.power = power.stop();
    const off = machine.power.readings.filter((r) => r.status !== 2 && r.status !== null).length;
    console.log(`power: ${machine.power.readings.length} readings, ${off} not mains${off > 0 ? ' (compare.js fails this run)' : ''}`);
  } else {
    // No watcher on this system: the file says so, and compare.js accepts the missing readings only with --no-power,
    // which it refuses for a run made on Windows.
    machine.power = { readings: [], noWatcher: `no power watcher on ${os.platform()}` };
  }
  machine.powerModeEnd = readPowerMode();
  if (stopped !== null) {
    // Asked to stop at the end of a block: the journal says so, and no result file is written (journal.ts, recover,
    // makes one from the journal). The lock and the watcher end with the process.
    journalLine({ type: 'end', finished: new Date().toISOString(), status: 'stopped', reason: stopped, power: (machine.power?.readings ?? []).slice(flushedPower), powerModeEnd: machine.powerModeEnd, hostStarts, freeMemMBAtEnd: Math.round(os.freemem() / 1048576) });
    release();
    console.log(`stopped at the end of a block: ${stopped}`);
    process.exit(EXIT_STOPPED);
  }
  mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, `${args.label}-${started.toISOString().replace(/[:.]/g, '-')}.json`);
  journalLine({ type: 'end', finished: new Date().toISOString(), status: 'finished', power: (machine.power?.readings ?? []).slice(flushedPower), powerModeEnd: machine.powerModeEnd, hostStarts, freeMemMBAtEnd: Math.round(os.freemem() / 1048576) });
  writeFileSync(file, `${JSON.stringify({ label: args.label, started: started.toISOString(), finished: new Date().toISOString(), machine, freeMemMBAtEnd: Math.round(os.freemem() / 1048576), hostStarts, hostRestarts, samples, renders, memory, ...(args.journal ? { shard: { id: shardId, blocks: args.blocks } } : {}), ...(args.preamble ? { preambleChecks } : {}), ...(args.preamblePasses ? { preamblePassesRun, preambleCounts } : {}), ...(failedRows.length > 0 ? { failedRows } : {}) }, null, 1)}\n`);
  release();
  console.log(`\nresults: ${shown(file)}`);
  printSummary(samples, hostStarts, renders);
  if (paired) {
    const what = [
      args.ab,
      args.abData ? `the image ${folderName(args.abData)}` : null,
      args.abEngine ? `the engine ${engineName(args.abEngine)}` : null,
      Object.keys(args.abEnv).length > 0 ? `host B with ${Object.entries(args.abEnv).map(([k, v]) => `${k}=${v}`).join(' ')}` : null,
      args.abHost.length > 0 ? `host B with ${args.abHost.join(' ')}` : null,
    ].filter(Boolean);
    printPairs(samples, what.join('; ') || 'host B with no extra flag');
  }
}

/**
 * The load when the run starts: the machine's CPU use over two seconds, its free memory, and what the calling script
 * reported (parseStartLoad). compare.ts fails a run that started busy or reported no WSL load.
 */
async function startLoad(reported: ReportedLoad | undefined): Promise<NonNullable<RunMachine['start']>> {
  const c0 = cpuSample();
  await sleep(2000);
  const cpuPct = busy(c0, cpuSample());
  const freeMemMB = Math.round(os.freemem() / 1048576);
  return reported ? { cpuPct, freeMemMB, reported } : { cpuPct, freeMemMB };
}

function printSummary(samples: Sample[], hostStarts: { ms: number; host: string }[], renders: Record<string, unknown>): void {
  console.log(`\nengine host start (fork, module, image): ${hostStarts.map((h) => `${h.ms}${h.host === 'B' ? ' (B)' : ''}`).join(', ')} ms`);
  console.log('\n| doc | mode | n (noisy) | service ms (median, min-max) | TeX + tools ms | job CPU ms | restore | LZ4 decode | FS calls ms | IPC | collect | convert | wait for the worker (its start) | machine CPU % |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const groups = new Map<string, Sample[]>();
  for (const s of kept(samples).filter((x) => x.variant !== 'B')) {
    groups.set(`${s.doc}|${s.mode}`, [...(groups.get(`${s.doc}|${s.mode}`) ?? []), s]);
  }
  for (const [k, g] of groups) {
    const [doc, mode] = k.split('|');
    const m = (f: (s: Sample) => number | null) => r1(median(g.map((s) => f(s) ?? NaN)));
    const toolText = Object.keys(g[0].tools)
      .map((t) => `${t} ${Math.round(median(g.map((s) => s.tools[t]?.ms ?? 0)))}`)
      .join(' + ');
    console.log(
      `| ${doc} | ${mode} | ${g.length} (${g.filter((s) => s.noisy).length}) | ${m((s) => s.serviceMs)} (${Math.min(...g.map((s) => s.serviceMs))}-${Math.max(...g.map((s) => s.serviceMs))}) | ${toolText} | ${m((s) => s.jobCpuMs)} | ${m((s) => s.restoreMs)} | ${m((s) => s.lz4DecodeMs)} | ${m((s) => s.fsMs)} | ${m((s) => s.ipcMs)} | ${m((s) => s.collectMs)} | ${m((s) => s.convertMs ?? NaN)} | ${m((s) => s.hiddenWaitMs)} (start ${m((s) => s.prepInstantiateMs + s.prepMountMs)}) | ${m((s) => s.cpuBusyPct)} |`,
    );
  }
  for (const [doc, r] of Object.entries(renders)) {
    const rs = r as { openMs: number; firstPageOpsMs: number; firstPageTextMs: number; pages: number }[];
    console.log(`pdf.js (Node, first page, no drawing) ${doc}: open ${median(rs.map((x) => x.openMs))} ms, operators ${median(rs.map((x) => x.firstPageOpsMs))} ms, text ${median(rs.map((x) => x.firstPageTextMs))} ms, ${rs[0]?.pages} pages`);
  }
}

/** Paired comparison: per document and mode, B minus A pair by pair, wall time and the worker's CPU time. */
function printPairs(samples: Sample[], what: string): void {
  console.log(`\nPairs, B = ${what} (each pair: the same text, the same .aux, one after the other)`);
  console.log('| doc | mode | pairs (noisy) | B faster | sign test p | A service ms | (B - A) / A, wall: median (min..max) | (B - A) / A, job CPU: median | restore A / B | wait for the worker A / B (hiddenWaitMs) | same outputs | PDF ends (%%EOF, startxref) A / B |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  const pairs = pairsOf(samples);
  for (const k of [...new Set(pairs.map((p) => `${p.doc}|${p.mode}`))]) {
    const [doc, mode] = k.split('|');
    const g = pairs.filter((p) => p.doc === doc && p.mode === mode);
    const am = median(g.map((p) => p.a.serviceMs));
    const share = g.map((p) => (100 * (p.b.serviceMs - p.a.serviceMs)) / am);
    // CPU time only when both sides have it in every pair (a missing value is never read as zero).
    const cpuKnown = g.every((p) => p.a.jobCpuMs !== null && p.b.jobCpuMs !== null);
    const cpuText = cpuKnown ? `${r1(median(g.map((p) => (100 * ((p.b.jobCpuMs as number) - (p.a.jobCpuMs as number))) / median(g.map((q) => q.a.jobCpuMs as number)))))} %` : 'missing';
    // Ties count as neither faster nor slower, as in compare.ts.
    const wins = g.filter((p) => p.b.serviceMs < p.a.serviceMs).length;
    const untied = wins + g.filter((p) => p.b.serviceMs > p.a.serviceMs).length;
    console.log(
      `| ${doc} | ${mode} | ${g.length} (${g.filter((p) => p.a.noisy || p.b.noisy).length}) | ${wins} of ${untied} untied | ${signTestP(wins, untied).toFixed(3)} | ${am} | ${r1(median(share))} % (${r1(Math.min(...share))}..${r1(Math.max(...share))}) | ${cpuText} | ${r1(median(g.map((p) => p.a.restoreMs ?? NaN)))} / ${r1(median(g.map((p) => p.b.restoreMs ?? NaN)))} | ${r1(median(g.map((p) => p.a.hiddenWaitMs)))} / ${r1(median(g.map((p) => p.b.hiddenWaitMs)))} | ${g.filter(sameOutputs).length}/${g.length} | ${g.filter((p) => p.a.pdfTail === true).length}/${g.length} / ${g.filter((p) => p.b.pdfTail === true).length}/${g.length} |`,
    );
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
