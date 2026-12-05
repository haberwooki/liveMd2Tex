// One compile, in a worker_thread of the engine host (docs/DESIGN.md#architecture). The host passes the compiled
// WebAssembly module and the image bytes (a SharedArrayBuffer, not copied); this worker makes its own
// Emscripten instance, mounts the image's file list (LZ4, decompressed only when read), writes the project into
// MEMFS, and runs the tools one after another with BusyTeX's one-instance pattern: one callMain per tool, then
// the WebAssembly memory is cleared and its first 64 MiB restored. The pattern follows BusyTeX's
// busytex_pipeline.js (Vadim Kantorov, MIT; https://github.com/busytex/busytex), written anew here (see step()
// below, and THIRD_PARTY_NOTICES.md). Cancel is the host's worker.terminate().
//
// The image bytes are shared and only read. Each worker decompresses into chunk buffers of its own (the glue's
// file_packager would put them at the end of the image buffer, where two workers could overwrite each other's
// chunks). Because of that, workers may overlap: the host posts a job once the worker it cancelled has exited (core.ts),
// but not before a discarded early run's worker has: that one is idle, reads the image only, into its own buffers, and
// never had the job. A parked one is ended only after the job's result (core.ts, deferTeardown), so its teardown does not
// run beside the job's TeX; one still in its preamble is ended at once, and may overlap the job for a few ms.
//
// A job can also make a pdfLaTeX preamble format, or run on one the host stored (WorkerJob.preamble; docs/DESIGN.md,
// "The preamble format"): preambleDump() below, and the wrapper files' text in preambleFormat.ts.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { ENGINE_FORMATS, failedResult, STATE_FILE, type CompileJob, type CompileResult, type FigureOutcome, type PreambleDump, type ProjectFile, type StepRecord } from '../../shared/engineJobs';
import { FIGURE_FONT_FILES, figureSources, outputRole } from '../../shared/figureFiles';
import { STUB_STATE_KEY, type StubReport } from '../../shared/engineProtocol';
import { pdfProblem } from '../../shared/pdfCheck';
import { t1cUnpack } from './t1c';
import { loadGlue, type EmscriptenModule } from './glue';
import { CheckStop, installStopHooks, markReady, stopIfAsked } from './checkStop';
import { runFigures, type DoneFigure } from './figureStep';
import { FigureThread } from './figureThread';
import { CHECK_STOPPED, checkEnvOverrides, FONT_LIST_IN_IMAGE, fontListText, HEADER_BYTES, headerProblem, WORKER_PREPARED } from './layout';
import { lsR } from './lsR';
import {
  blockLine,
  earlyViews,
  EarlyStop,
  FileRecord,
  installBlockingRead,
  installRecord,
  jobFileMap,
  mountedFiles,
  STATE,
  TIME,
  waitForHandOver,
  wakeProblem,
  type EarlyNotice,
  type MemNode,
  type RecordedFS,
} from './nextPass';
import { damagedMessage, type ImageIndex } from './packageMeta';
import { dumpArgv, dumpRefused, formatPath, isErrorLine, MYLATEXFORMAT_PATHS, parseDumpCheck, PREAMBLE_DIR, WRAPPER_AFTER, WRAPPER_AFTER_PATH, WRAPPER_BEFORE, WRAPPER_BEFORE_PATH } from './preambleFormat';
import * as speed from './speedProbe';
import { xetexEpsInput } from './xetexEps';

interface FsNode {
  mode: number;
  stream_ops?: unknown;
  contents: Record<string, FsNode>;
  node_ops: { mknod(parent: FsNode, name: string, mode: number, dev: number): FsNode };
  atime: number;
  mtime: number;
  ctime: number;
}

/** A data extension's image (CompileJob.dataImages), read by the engine host. */
export interface ExtraImage {
  id: string;
  /** The image's identity (id, version and content; imageKey). */
  key: string;
  image: SharedArrayBuffer;
  index: ImageIndex;
}

export interface WorkerSetup {
  module: WebAssembly.Module;
  image: SharedArrayBuffer;
  index: ImageIndex;
  /** Data extension images the host had read when this worker started; mounted with the core. */
  extras?: ExtraImage[];
  gluePath: string;
  cnfOverride: string;
  /**
   * Variables set over the engine's environment (createInstance), for a tool that compares runs or a test; only those
   * layout.ts's ENV_OVERRIDES names (never shell escape), and the extension sets none. They win over every other
   * variable the worker sets; the speed tools fix the dates here (test/speed/assets.ts).
   */
  env?: Record<string, string>;
  createdAt: number;
  /**
   * The figure converter's bundle (dist/engine-figures.js), started in a thread of its own only when a job has a
   * figure to convert (figureThread.ts). Without it every such figure gets a placeholder.
   */
  figuresBundle?: string;
}

/**
 * Every mounted folder and file gets this time stamp, so a file's date (\pdffilemoddate, the .fls) does not change
 * from one run to the next.
 */
const IMAGE_TIME = Date.UTC(2026, 0, 1);

const FORMATS = ENGINE_FORMATS;
const PROJECT = '/project';
const CNF_DIR = '/engine/cnf';
/** The program path TeX is given (argv[0]): kpathsea derives SELFAUTOLOC from it. An empty file at mount. */
const PROGRAM = '/bin/engine';
/**
 * The font list XeTeX's fontconfig stand-in reads (engine/build/fontlist; LIVEMD2TEX_FONT_LIST): the mounted
 * images' own lists (FONT_LIST_IN_IMAGE), core first, then the add-ons in mount order, each line's path with the
 * image's mount root in front (docs/DESIGN.md, "Engine and data").
 */
const FONT_LIST = '/engine/fonts.list';
/** Where each mounted image's own list is kept (one file per image, in mount order), outside the TeX trees. */
const FONT_LISTS = '/engine/font-lists';
const TEXMFLOG = '/tmp/texmf.log';
/** The user's own package files (CompileJob.texmfFiles). */
const TEXMFHOME = '/texmf-home';
/** Where data extension images are mounted: a texmf tree searched after TEXMFHOME, before the bundle. */
const TEXMF_EXTRA = '/texmf-extra';
// Requests for another pass in the log. Not the word "rerunfilecheck" alone: hyperref loads that package, so its
// name is in every such log; its warning itself says "Rerun to get outlines right".
const RERUN = /Rerun to get|Rerun LaTeX|Please rerun LaTeX|Label\(s\) may have changed/;
const MAX_TRANSCRIPT = 4 * 1024 * 1024;

function stubReport(): StubReport | null {
  const state = (globalThis as Record<symbol, unknown>)[Symbol.for(STUB_STATE_KEY)] as { report(): StubReport } | undefined;
  return state ? state.report() : null;
}

/** Whether a path exists in the engine's file system (FS.stat throws for one that does not). */
function exists(M: EmscriptenModule, path: string): boolean {
  try {
    M.FS.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function createInstance(setup: WorkerSetup, print: (line: string) => void): Promise<EmscriptenModule> {
  const factory = loadGlue(setup.gluePath);
  checkEnvOverrides(setup.env);
  const env: Record<string, string> = {
    // Our texmf.cnf first: its values (no shell escape, no mktex*) win over TeX Live's.
    TEXMFCNF: `${CNF_DIR}:/texlive/texmf-dist/web2c`,
    TEXMFDIST: '/texlive/texmf-dist',
    TEXMFVAR: '/texlive/texmf-dist/texmf-var',
    TEXMFCACHE: '/texlive/texmf-dist/texmf-var',
    // The user's package folder first, then the data extensions' images (kpathsea expands the braces). "!!": the
    // images' files are looked up in their ls-R only (writeExtrasLsR), never by a search of their folders on disk;
    // the user's folder has no ls-R and keeps its disk search.
    TEXMFHOME: `{${TEXMFHOME},!!${TEXMF_EXTRA}}`,
    TEXMFLOG,
    // The font list XeTeX's fontconfig stand-in reads (writeFontList).
    LIVEMD2TEX_FONT_LIST: FONT_LIST,
    MKTEXPK: '0',
    MKTEXTFM: '0',
    MKTEXMF: '0',
    MKTEXFMT: '0',
    MKTEXTEX: '0',
    shell_escape: 'f',
    HOME: '/home/web_user',
    // Last, so it wins: a tool's or a test's override (only layout.ts's ENV_OVERRIDES; the speed tools' fixed dates).
    ...setup.env,
  };
  return factory({
    thisProgram: PROGRAM,
    noInitialRun: true,
    print,
    printErr: print,
    instantiateWasm(imports: Record<string, Record<string, unknown>>, done: (instance: WebAssembly.Instance) => void) {
      WebAssembly.instantiate(setup.module, imports).then(done, (err: unknown) => print(`instantiate failed: ${String(err)}`));
      return {};
    },
    preRun: [
      (M: EmscriptenModule) => {
        Object.assign(M.ENV, env);
      },
    ],
  });
}

/**
 * Mounts the image's files as LZ4 nodes (decompressed only when read). Equivalent to the glue's
 * LZ4.loadPackage, but each folder is created once and each file node is made directly under its parent,
 * which takes the 23,883-file image from about 14 s to well under a second. `owner` is the data extension's id,
 * or null for the core image: a packed file that fails its check names it (damagedMessage). The image's own font
 * list (FONT_LIST_IN_IMAGE) is not mounted in the tree but at `listAs`: two add-ons' lists share one path.
 */
function mountImage(M: EmscriptenModule, image: SharedArrayBuffer, index: ImageIndex, root: string, owner: string | null, listAs: string): void {
  const L = M.LZ4;
  L.init();
  const data = new Uint8Array(image);
  const size = L.CHUNK_SIZE;
  const slots = speed.lz4Slots(index.cacheSlots);
  const compressedData = {
    data,
    cachedOffset: index.cachedOffset,
    cachedIndexes: new Array<number>(slots).fill(-1),
    // This worker's own decompression buffers, never views on the shared image.
    cachedChunks: Array.from({ length: slots }, () => new Uint8Array(size)),
    offsets: index.chunkOffsets,
    sizes: index.chunkSizes,
    successes: index.chunkCompressed,
  };
  // Folders are made through their parent's node operations: a path lookup per folder (FS.mkdir) costs
  // about a millisecond each in this build, because lookups that miss throw internally.
  const folders = new Map<string, FsNode>([['/', M.FS.lookupPath('/').node as FsNode]]);
  const folder = (p: string): FsNode => {
    let node = folders.get(p);
    if (node === undefined) {
      const parent = folder(posix.dirname(p));
      const name = posix.basename(p);
      node = parent.contents[name] ?? parent.node_ops.mknod(parent, name, L.DIR_MODE, 0);
      folders.set(p, node);
    }
    return node;
  };
  const names = index.names.split('\n');
  const ownList = owner === null ? FONT_LIST_IN_IMAGE.core : FONT_LIST_IN_IMAGE.extra;
  for (let i = 0; i < names.length; i++) {
    const name = names[i] === ownList ? listAs : `${root}${names[i]}`;
    const slash = name.lastIndexOf('/');
    const parent = folder(slash <= 0 ? '/' : name.slice(0, slash));
    if (parent.contents[name.slice(slash + 1)]) {
      continue; // a file another data image already has: the first one mounted stays
    }
    const file = L.createNode(parent, name.slice(slash + 1), L.FILE_MODE, 0, {
      compressedData,
      start: index.starts[i],
      end: index.ends[i],
    }) as FsNode;
    file.atime = file.mtime = file.ctime = IMAGE_TIME;
    const sha256 = index.packed?.[names[i]];
    if (sha256 !== undefined) {
      file.stream_ops = packedStreamOps(M, name, sha256, owner);
    }
  }
  for (const [p, node] of folders) {
    if (p !== '/') {
      node.atime = node.mtime = node.ctime = IMAGE_TIME;
    }
  }
}

/** Speed probe, lazy restore: the last program's memory is not restored yet (see step() in compile()). */
let heapDirty = false;

/** Packed files this worker has unpacked, by path: each is unpacked once, when TeX first reads it. */
const unpacked = new Map<string, Uint8Array>();
/**
 * Packed files whose unpacked bytes did not match the original's SHA-256 (this worker serves none of their bytes),
 * by path, with the image's owner (null: the core; else the data extension's id).
 */
const damaged = new Map<string, string | null>();

/**
 * The stream operations of a file the image stores packed with t1c (the core's Type 1 fonts). The first open
 * reads the packed bytes through the LZ4 layer, encrypts them again (src/engine-host/engine/t1c.ts) and checks the result
 * against the original's SHA-256; reads then serve the original's bytes, cached in this worker. A file that fails
 * the check does not open (an I/O error, never other bytes), and the compile's result says which data is damaged.
 */
function packedStreamOps(M: EmscriptenModule, path: string, sha256: string, owner: string | null): Record<string, unknown> {
  const L = M.LZ4;
  const original = (stream: { node: { size: number } }): Uint8Array => {
    let bytes = unpacked.get(path);
    if (bytes === undefined) {
      const t1c0 = speed.PROBE ? performance.now() : 0;
      const packed = new Uint8Array(stream.node.size);
      L.stream_ops.read(stream, packed, 0, packed.length, 0);
      let restored: Uint8Array | null;
      try {
        restored = t1cUnpack(packed);
      } catch {
        restored = null;
      }
      if (restored === null || createHash('sha256').update(restored).digest('hex') !== sha256) {
        damaged.set(path, owner);
        throw new M.FS.ErrnoError(29);
      }
      bytes = restored;
      unpacked.set(path, bytes);
      if (speed.PROBE) {
        speed.noteT1c(performance.now() - t1c0);
      }
    }
    return bytes;
  };
  return {
    ...L.stream_ops,
    // The check runs when the file is opened, so a damaged font fails to open (TeX stops with "cannot open"); an
    // error in the middle of reading would leave pdfTeX's font reader reading forever.
    open(stream: { node: { size: number } }): void {
      original(stream);
    },
    read(stream: { node: { size: number } }, buffer: Uint8Array, offset: number, length: number, position: number): number {
      const bytes = original(stream);
      const n = Math.min(length, bytes.length - position);
      if (n <= 0) {
        return 0;
      }
      buffer.set(bytes.subarray(position, position + n), offset);
      return n;
    },
  };
}

/** The plain message for the packed files that failed their check: one sentence per data set (damagedMessage). */
function damagedReport(): string {
  const byOwner = new Map<string | null, string[]>();
  for (const [path, owner] of damaged) {
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), posix.basename(path)]);
  }
  return [...byOwner]
    .map(([owner, names]) => damagedMessage(owner, names.length === 1 ? `the font file ${names[0]} did not pass its check` : `the font files ${names.join(', ')} did not pass their checks`))
    .join(' ');
}

/** The images mounted in this worker, in mount order: each one's mount root and where its font list is kept. */
const mounted: { root: string; list: string }[] = [];

/** Mounts an image and records it for the font list. */
function mount(M: EmscriptenModule, image: SharedArrayBuffer, index: ImageIndex, root: string, owner: string | null): void {
  const list = `${FONT_LISTS}/${mounted.length}.tsv`;
  mountImage(M, image, index, root, owner, list);
  mounted.push({ root, list });
}

/**
 * Writes FONT_LIST from the mounted images' own lists (fontListText). An image without a list adds nothing; with no
 * list at all the stand-in finds no font by name, and XeTeX still starts.
 */
function writeFontList(M: EmscriptenModule): void {
  const lists = mounted.filter(({ list }) => exists(M, list)).map(({ root, list }) => ({ root, text: M.FS.readFile(list, { encoding: 'utf8' }) as string }));
  M.FS.writeFile(FONT_LIST, fontListText(lists));
}

/** The data images mounted in this worker, by id. */
const mountedExtras = new Set<string>();
/** Their files, relative to TEXMF_EXTRA: the list its ls-R holds. */
const extraFiles = new Set<string>();
/**
 * The files kpathsea reads at the top of a tree in TEXMFDBS (TeX Live's db.c: ls-R, ls-r and the alias table). An
 * image's own are neither listed nor kept: the worker writes the tree's ls-R itself, and an image's alias table
 * would apply to lookups in every tree, the core's too.
 */
const DATABASE_FILES = ['/ls-R', '/ls-r', '/aliases'];

/** Mounts the images not mounted yet, and writes the tree's ls-R and the font list again. */
function mountExtras(M: EmscriptenModule, extras: ExtraImage[]): void {
  let added = false;
  for (const extra of extras) {
    if (!mountedExtras.has(extra.key)) {
      mount(M, extra.image, extra.index, TEXMF_EXTRA, extra.id);
      mountedExtras.add(extra.key);
      for (const name of extra.index.names.split('\n')) {
        if (name.length > 1 && !DATABASE_FILES.includes(name) && name !== FONT_LIST_IN_IMAGE.extra) {
          extraFiles.add(name.slice(1));
        }
      }
      added = true;
    }
  }
  if (added) {
    writeExtrasLsR(M);
    writeFontList(M);
  }
}

/**
 * Writes TEXMF_EXTRA/ls-R, kpathsea's file name database for every file mounted there (lsR.ts), in place of any
 * image's own: with two images, one image's ls-R would leave the other's files out. Our texmf.cnf lists the tree in
 * TEXMFDBS, so kpathsea looks an add-on's files up in this list; TEXMFHOME marks the tree "!!", so kpathsea never
 * searches its folders on disk, whether it finds the file or not (with an add-on's thousands of folders, a search
 * on disk for each lookup made a compile up to a hundred times slower). Before the first image there is no ls-R:
 * the "!!" alone keeps kpathsea off the empty tree, and an empty ls-R would make it warn "No usable entries in
 * ls-R" in every run.
 */
function writeExtrasLsR(M: EmscriptenModule): void {
  for (const name of DATABASE_FILES) {
    if (exists(M, `${TEXMF_EXTRA}${name}`)) {
      M.FS.unlink(`${TEXMF_EXTRA}${name}`);
    }
  }
  M.FS.writeFile(`${TEXMF_EXTRA}/ls-R`, lsR(extraFiles));
}

/** Everything that does not depend on the job: the images, our texmf.cnf, the program file and the font list. */
function mountStatic(M: EmscriptenModule, setup: WorkerSetup): void {
  M.FS.mkdirTree(FONT_LISTS);
  mount(M, setup.image, setup.index, '', null);
  M.FS.mkdirTree(TEXMF_EXTRA);
  mountExtras(M, setup.extras ?? []);
  writeFontList(M);
  M.FS.mkdirTree(CNF_DIR);
  M.FS.writeFile(`${CNF_DIR}/texmf.cnf`, setup.cnfOverride);
  // The program path is a file, as on a TeX installation; kpathsea reads only its name.
  M.FS.mkdirTree(posix.dirname(PROGRAM));
  M.FS.writeFile(PROGRAM, '');
  M.FS.mkdirTree('/tmp');
}

function mountProject(M: EmscriptenModule, job: CompileJob): void {
  for (const file of job.texmfFiles ?? []) {
    const target = posix.join(TEXMFHOME, posix.normalize(file.path));
    if (!target.startsWith(`${TEXMFHOME}/`)) {
      throw new Error(`refused a package path outside its tree: ${file.path}`);
    }
    M.FS.mkdirTree(posix.dirname(target));
    M.FS.writeFile(target, file.data);
  }
  // Project files first, then the figure outputs the engine host's cache gave (mountedFiles), then the previous
  // compile's auxiliary files (never taken from the real folder).
  for (const file of [...mountedFiles(job), ...(job.state ?? [])]) {
    writeProjectFile(M, file.path, file.data);
  }
  M.FS.mkdirTree(posix.join(PROJECT, posix.dirname(job.main)));
  M.FS.chdir(posix.join(PROJECT, posix.dirname(job.main)));
}

/** Writes one file under the project folder (a project-relative path); a path that leaves it is refused. */
function writeProjectFile(M: EmscriptenModule, path: string, data: Uint8Array): void {
  const target = posix.join(PROJECT, posix.normalize(path));
  if (!target.startsWith(`${PROJECT}/`)) {
    throw new Error(`refused a project path outside the project: ${path}`);
  }
  M.FS.mkdirTree(posix.dirname(target));
  M.FS.writeFile(target, data);
}

/** The worker's V8 heap now, MB (CompileTimings.heapUsedMb and heapTotalMb). */
function heapNow(): { heapUsedMb: number; heapTotalMb: number } {
  const h = getHeapStatistics();
  return { heapUsedMb: Math.round(h.used_heap_size / 1048576), heapTotalMb: Math.round(h.total_heap_size / 1048576) };
}

/** The fonts the SVG converter draws text with, read once from the mounted core data (figureFiles.ts). */
let figureFonts: Map<string, Uint8Array> | null = null;

/**
 * The converters' fonts (FIGURE_FONT_FILES), read from this worker's file system: the core data's Type 1 files,
 * by file name. A file that is not there or cannot be read (a damaged packed font) is left out.
 */
function readFigureFonts(M: EmscriptenModule): Map<string, Uint8Array> {
  if (figureFonts === null) {
    figureFonts = new Map();
    for (const path of FIGURE_FONT_FILES) {
      try {
        figureFonts.set(posix.basename(path), M.FS.readFile(path, { encoding: 'binary' }) as Uint8Array);
      } catch {
        // not in this data, or failed its check
      }
    }
  }
  return figureFonts;
}

/** The outcomes of the job's figures (figureStep.ts), for the result; an early run's are replaced at its wake. */
let figureOutcomes: FigureOutcome[] = [];
/** What this worker converted, by source, so an early run's wake does not convert the same bytes twice. */
const figuresDone = new Map<string, DoneFigure>();

/**
 * The figure step (figureStep.ts): the job's figures that the engine host's cache did not have are converted, or get
 * a placeholder, and written into the project folder before TeX reads them. Each outcome goes into the transcript.
 */
function figureStep(M: EmscriptenModule, setup: WorkerSetup, job: CompileJob): FigureOutcome[] {
  if (!job.figures || job.figures.requests.length === 0) {
    return [];
  }
  const bundle = setup.figuresBundle;
  let thread: FigureThread | null = null;
  const t0 = performance.now();
  const outcomes = runFigures(job, {
    converter: () =>
      bundle
        ? (thread = new FigureThread(bundle, undefined, undefined, () => readFigureFonts(M)))
        : { convert: (_k, _s, _b, _t) => ({ seq: 0, ok: false, failure: { message: 'the figure converter is not there', limit: true } }), close: () => undefined },
    writes: { write: (path, data) => writeProjectFile(M, path, data) },
    done: figuresDone,
  });
  for (const o of outcomes) {
    push(`[figure] ${o.source}: ${o.status}${o.failure ? ` (${o.failure.message})` : ''}${o.ms ? `, ${o.ms} ms` : ''}`);
  }
  // The converter thread's starts (none when every figure came from the cache or is a known failure), and the step's time.
  const started = (thread as FigureThread | null)?.starts ?? 0;
  push(`[figures] ${outcomes.length} figures in ${Math.round(performance.now() - t0)} ms; converter thread started ${started} times`);
  return outcomes;
}

// The auxiliary files that carry over to the next compile of the same document: STATE_FILE (engineJobs.ts).

function collectState(M: EmscriptenModule): ProjectFile[] {
  const out: ProjectFile[] = [];
  const walk = (dir: string) => {
    for (const name of M.FS.readdir(dir)) {
      if (name === '.' || name === '..') {
        continue;
      }
      const full = `${dir}/${name}`;
      if (M.FS.isDir(M.FS.stat(full).mode)) {
        walk(full);
      } else if (STATE_FILE.test(name)) {
        out.push({ path: full.slice(PROJECT.length + 1), data: M.FS.readFile(full, { encoding: 'binary' }) as Uint8Array });
      }
    }
  };
  walk(PROJECT);
  return out;
}

/** Files in the project folder that the job did not bring (what the steps made), except logs. */
function newProjectFiles(M: EmscriptenModule, job: CompileJob): ProjectFile[] {
  const brought = new Set(job.files.map((f) => posix.normalize(f.path)));
  const out: ProjectFile[] = [];
  const walk = (dir: string) => {
    for (const name of M.FS.readdir(dir)) {
      if (name === '.' || name === '..') {
        continue;
      }
      const full = `${dir}/${name}`;
      const rel = full.slice(PROJECT.length + 1);
      if (M.FS.isDir(M.FS.stat(full).mode)) {
        walk(full);
      } else if (!brought.has(rel) && !/\.(log|fls|aux)$/i.test(name)) {
        out.push({ path: rel, data: M.FS.readFile(full, { encoding: 'binary' }) as Uint8Array });
      }
    }
  };
  walk(PROJECT);
  return out;
}

function readText(M: EmscriptenModule, path: string): string | null {
  return exists(M, path) ? (M.FS.readFile(path, { encoding: 'utf8' }) as string) : null;
}

function readBytes(M: EmscriptenModule, path: string): Uint8Array | null {
  return exists(M, path) ? (M.FS.readFile(path, { encoding: 'binary' }) as Uint8Array) : null;
}

/** The host's stop word, in a preamble check's worker (checkStop.ts); null in every other worker. */
let stopWord: Int32Array | null = null;
/** The worker thread's CPU when the compile began, so the stop's acknowledgement can tell the run's CPU. */
let cpuAtCompile = 0;
/** What TeX and the tools print: a check worker told to stop stops at the next line (the other hooks are installStopHooks'). */
const printed = (line: string) => {
  stopIfAsked(stopWord);
  push(line);
};

// Everything the tools print, for the result's transcript. A worker runs one job, so one buffer serves.
const out: string[] = [];
let outBytes = 0;
const push = (line: string) => {
  if (outBytes < MAX_TRANSCRIPT) {
    out.push(line);
    outBytes += line.length + 1;
  }
};

interface Prepared {
  M: EmscriptenModule;
  header: Uint8Array;
  workerBootMs: number;
  instantiateMs: number;
  mountMs: number;
  /** The speed probe's split of the start (mountMs holds both): mounting the image and the font lists, and the header copy. */
  mountFilesMs: number;
  headerCopyMs: number;
  readyAt: number;
}

/**
 * The part of a compile that does not depend on the job: the Emscripten instance and the image's file list.
 * It starts as soon as the worker starts, so a worker the host keeps on standby (core.ts) is ready before the
 * next edit's job arrives, and the job pays only for its own files and the TeX run.
 */
/** What the worker is doing with the engine's file system, for a failure's message (describeError). */
let fsStep = 'starting the engine';

async function prepare(setup: WorkerSetup): Promise<Prepared> {
  const workerBootMs = Date.now() - setup.createdAt;
  const t0 = performance.now();
  const M = await createInstance(setup, printed);
  const t1 = performance.now();
  fsStep = 'mounting the core data and writing its file lists (/engine/fonts.list, the add-ons\' ls-R)';
  mountStatic(M, setup);
  speed.install(M);
  const tMounted = performance.now();
  // The header is all of memory: everything live must be inside the part each program's restore brings back.
  headerProblem(M.HEAPU8.length);
  const header = M.HEAPU8.slice(0, HEADER_BYTES);
  const t2 = performance.now();
  return { M, header, workerBootMs, instantiateMs: Math.round(t1 - t0), mountMs: Math.round(t2 - t1), mountFilesMs: Math.round((tMounted - t1) * 10) / 10, headerCopyMs: Math.round((t2 - tMounted) * 10) / 10, readyAt: t2 };
}

/** The job message: the job, and data images. */
export interface WorkerJob {
  job: CompileJob;
  /** Data images the host read after this worker started, which the job needs (mounted before the job). */
  extras?: ExtraImage[];
  /**
   * The preamble format (preambleFormat.ts; pdfLaTeX only, ignored for XeLaTeX): 'dump' runs mylatexformat on the
   * job's main file and returns the format in CompileResult.dump; 'use' runs the quick pass on a stored format, which
   * the host's store shares without a copy.
   */
  preamble?: { mode: 'dump' } | { mode: 'use'; format: SharedArrayBuffer };
  /**
   * A preamble check's worker only: one shared 32-bit word the host sets to ask it to stop (checkStop.ts). The worker
   * then ends its TeX run by a throw from its print callback or a file read or write, says so with CHECK_STOPPED, and
   * stays alive, idle, until the host terminates it.
   */
  stop?: SharedArrayBuffer;
}

/**
 * The preamble dump (docs/DESIGN.md, "The preamble format"): one callMain of `pdflatex -ini` on the standard format,
 * our two wrappers, mylatexformat.ltx and the main file, each by full path (preambleFormat.ts, dumpArgv). The
 * wrappers are written to PREAMBLE_DIR, outside /project. It runs on the real clock (core.ts gives its worker no
 * fixed date). The
 * format comes back gunzipped with Node's zlib (a pass then reads it as it is: web2c's gzread copies a file that is
 * not gzipped). The dump's <base>.fmt, .log and .fls leave the working folder before anything
 * else reads it, so none of them is ever taken for a project or state file. There is no format when mylatexformat is
 * not in the mounted data, when the check refused it, when the run never reached \begin{document} (a preamble that
 * replaced \begin, such as \DocumentMetadata's), or when the log has any error line.
 */
function preambleDump(M: EmscriptenModule, job: CompileJob, base: string, mainName: string, step: (argv: string[]) => number): PreambleDump {
  const none = (reason: string, log = '', check: string | null = null): PreambleDump => ({ format: null, reason, check, log, readFiles: [], texmfRead: [] });
  const mylatexformat = MYLATEXFORMAT_PATHS.find((p) => exists(M, p));
  if (!mylatexformat) {
    return none('mylatexformat.ltx is not in the mounted TeX data');
  }
  M.FS.mkdirTree(PREAMBLE_DIR);
  M.FS.writeFile(WRAPPER_BEFORE_PATH, WRAPPER_BEFORE);
  M.FS.writeFile(WRAPPER_AFTER_PATH, WRAPPER_AFTER);
  const exitCode = step(dumpArgv(base, mainName, mylatexformat));
  const log = readText(M, `${base}.log`) ?? '';
  const fls = readText(M, `${base}.fls`) ?? '';
  const gz = readBytes(M, `${base}.fmt`);
  for (const name of [`${base}.fmt`, `${base}.log`, `${base}.fls`]) {
    if (exists(M, name)) {
      M.FS.unlink(name);
    }
  }
  const check = parseDumpCheck(log);
  const errors = log.split('\n').filter(isErrorLine);
  if (dumpRefused(log)) {
    return none(`the dump-time check refused it (${check ?? 'no check line'})`, log, check);
  }
  if (!gz || check === null) {
    return none(errors[0] ?? 'the preamble run ended before \\begin{document}', log, check);
  }
  if (errors.length > 0 || exitCode !== 0) {
    return none(errors[0] ?? `the preamble run ended with exit code ${exitCode}`, log, check);
  }
  const texmfRead = new Set<string>();
  const mainPath = posix.join(PROJECT, job.main);
  let mainReads = 0;
  let pwd = posix.join(PROJECT, posix.dirname(job.main));
  for (const line of fls.split('\n')) {
    if (line.startsWith('PWD ')) {
      pwd = line.slice(4).trim();
    } else if (line.startsWith('INPUT ')) {
      const input = line.slice(6).trim();
      const name = posix.normalize(input.startsWith('/') ? input : posix.join(pwd, input));
      if (name.startsWith(`${TEXMFHOME}/`)) {
        texmfRead.add(name.slice(TEXMFHOME.length + 1));
      }
      mainReads += name === mainPath ? 1 : 0;
    }
  }
  // The dump reads the main file once, as TeX's input. pdfTeX's recorder also lists each file that \pdffilesize,
  // \pdffilemoddate, \pdffiledump or \pdfmdfivesum file reads (texmfmp.c: getfilesize, getfilemoddate, getfiledump,
  // getmd5sum), and \IfFileExists opens it: a preamble that reads its own main file would carry a value from the
  // dump into passes whose body has changed since, which the key (the bytes up to \begin{document}) does not see.
  if (mainReads > 1) {
    return none('the preamble reads the main file itself (its size, date, checksum or bytes), which changes with every edit', log, check);
  }
  // The files read include state files (an .aux or .idx the preamble opened), so the host's key covers their bytes too.
  const readFiles = filesRead(fls, '', { ...job, files: [...job.files, ...(job.state ?? [])] });
  return { format: new Uint8Array(gunzipSync(gz)), reason: null, check, log, readFiles, texmfRead: [...texmfRead].sort() };
}

/**
 * The early run's message (docs/DESIGN.md#live-behaviour; nextPass.ts): the job the next quick pass is expected to
 * be (the last one's files, and the state files the runner will carry), the buffer the host and the run share, and
 * the run's end of a port, on which the host posts the real job at the wake and the run posts its notices.
 */
export interface WorkerEarly {
  early: { job: CompileJob; shared: SharedArrayBuffer; port: MessagePort };
}

/** The early run of this worker, while it runs (a worker serves one job, early or not). */
interface EarlyRun {
  words: Int32Array;
  times: Float64Array;
  port: MessagePort;
  record: FileRecord;
  /** The job the host handed over at the wake. */
  job?: CompileJob;
  /** Why the run ended at the wait: the cancel word, or a missing hand-over. */
  stopped?: string;
  /** The worker's check at the wake found a difference (nextPass.ts, wakeProblem). */
  thrown?: { problem: string; repeats: boolean };
  texStartedAt?: number;
  reachedAt?: number;
  /** The hand-over taken from the port; the wake's check and writes run from here to wokeAt. */
  takenAt?: number;
  wokeAt?: number;
  cpuAtWait?: number;
}
let earlyRun: EarlyRun | null = null;

function notify(run: EarlyRun, notice: EarlyNotice): void {
  run.port.postMessage(notice);
}

/** The bytes of a file in the engine's file system now, or null for a folder or a path that is not there. */
function fileBytesNow(M: EmscriptenModule, path: string): Uint8Array | null {
  try {
    return M.FS.isDir(M.FS.stat(path).mode) ? null : (M.FS.readFile(path, { encoding: 'binary' }) as Uint8Array);
  } catch {
    return null;
  }
}

/**
 * Sets the early run up after the project is mounted: the record of what TeX looks up and opens, and the main file's
 * read that waits at the line with \begin{document}. At the wait it takes the job, checks every file TeX looked up
 * or opened for writing (wakeProblem), writes the job's other files, and serves the job's main file from that line
 * on. False when the main file has no such line (the run then ends at once).
 */
function setUpEarly(M: EmscriptenModule, setup: WorkerSetup, job: CompileJob, run: EarlyRun): boolean {
  const mainPath = posix.join(PROJECT, posix.normalize(job.main));
  const node = M.FS.lookupPath(mainPath).node as MemNode;
  const blockAt = blockLine(node.contents.subarray(0, node.usedBytes));
  if (blockAt === null) {
    return false;
  }
  const prefix = node.contents.slice(0, blockAt);
  installRecord(M.FS as unknown as RecordedFS, run.record);
  const read = installBlockingRead(node, blockAt, () => {
    run.reachedAt = performance.now();
    run.cpuAtWait = speed.threadCpuMs();
    run.times[TIME.REACHED] = performance.timeOrigin + run.reachedAt;
    run.times[TIME.CPU_AT_WAIT] = run.cpuAtWait;
    let handOver;
    try {
      handOver = waitForHandOver(run.words, () => receiveMessageOnPort(run.port), () =>
        notify(run, { kind: 'waiting', reachMs: Math.round((run.reachedAt as number) - (run.texStartedAt ?? (run.reachedAt as number))) }),
      );
    } catch (err) {
      run.stopped = err instanceof EarlyStop ? err.reason : String(err);
      // An I/O error on the main file: TeX ends its run, and the worker reports the end (runEarly).
      throw new M.FS.ErrnoError(29);
    }
    run.takenAt = performance.now();
    run.record.active = false;
    const files = jobFileMap(handOver.job, PROJECT, TEXMFHOME);
    const newMain = files.files.get(mainPath);
    const samePrefix = newMain !== undefined && newMain.length >= blockAt && Buffer.compare(newMain.subarray(0, blockAt), prefix) === 0;
    // The main file's size or date, asked for after TeX's first read of it, were the early run's text's: the job's
    // differ. That preamble asks again in every run, so it gets no early run again.
    const check = read.statBeforeWake()
      ? { problem: "the preamble read the main file's size or date", repeats: true }
      : samePrefix
        ? wakeProblem(run.record, mainPath, { bytes: (p) => fileBytesNow(M, p) }, files)
        : { problem: 'the preamble changed', repeats: false };
    if ('problem' in check) {
      run.thrown = check;
      Atomics.store(run.words, 1, STATE.THROWN);
      notify(run, { kind: 'thrown', reason: check.problem, repeats: check.repeats });
      throw new M.FS.ErrnoError(29);
    }
    // The job's files the host says changed since the run mounted them, except the main file (served below) and the
    // state files the preamble opened for writing without reading (left as the run made them). None of them is open:
    // a file TeX looked up holds the job's bytes already (checked above), and a file it opened for writing is one of
    // those left alone. Unchanged files are not read back, so the wake costs little on a project of large figures.
    const changed = [...handOver.changed.files.map((p) => posix.join(PROJECT, posix.normalize(p))), ...handOver.changed.texmf.map((p) => posix.join(TEXMFHOME, posix.normalize(p)))];
    for (const path of changed) {
      const data = files.files.get(path);
      if (data === undefined || path === mainPath || check.keep.has(path)) {
        continue;
      }
      M.FS.mkdirTree(posix.dirname(path));
      M.FS.writeFile(path, data);
    }
    // svg.sty warns when a figure's source is newer than its outputs. A source written again here (the host sends
    // every file whose bytes are a new array, unchanged or not) would be newer than outputs mounted before it, so
    // those outputs are written again after it, with the same bytes. A user's own svg.sty pair is not in the request
    // and is not covered: for its source to be written again here alone, its bytes must be a new array while the
    // pair's are not, and then the source is newer on disk and ours replace the pair (FigureRequest.replace).
    const rewritten = new Set(changed);
    for (const request of handOver.job.figures?.requests ?? []) {
      if (!rewritten.has(posix.join(PROJECT, posix.normalize(request.source)))) {
        continue;
      }
      for (const output of request.outputs) {
        const path = posix.join(PROJECT, posix.normalize(output));
        if (!rewritten.has(path) && exists(M, path)) {
          M.FS.writeFile(path, M.FS.readFile(path, { encoding: 'binary' }) as Uint8Array);
        }
      }
    }
    // The job's figures the cache did not give: converted now, or taken from this run's own conversions.
    figureOutcomes = figureStep(M, setup, handOver.job);
    run.job = handOver.job;
    run.wokeAt = performance.now();
    run.times[TIME.WOKE] = performance.timeOrigin + run.wokeAt;
    return new Uint8Array(files.files.get(mainPath) ?? new Uint8Array(0));
  });
  run.record.active = true;
  return true;
}

/** The project-relative paths TeX opened, from its -recorder list (.fls). */
function flsInputs(fls: string, mainDir: string): Set<string> {
  const out = new Set<string>();
  let pwd = posix.join(PROJECT, mainDir);
  for (const line of fls.split('\n')) {
    if (line.startsWith('PWD ')) {
      pwd = line.slice(4).trim();
    } else if (line.startsWith('INPUT ')) {
      const name = line.slice(6).trim();
      const full = posix.normalize(name.startsWith('/') ? name : posix.join(pwd, name));
      if (full.startsWith(`${PROJECT}/`)) {
        out.add(full.slice(PROJECT.length + 1));
      }
    }
  }
  return out;
}

/**
 * The figure outcomes, each marked `rawRead` when TeX read its PDF for svg.sty's inkscapelatex=false: the engine host
 * then hands on the notes about that drawing, and leaves them out otherwise.
 */
function withRawRead(outcomes: FigureOutcome[], fls: string, job: CompileJob): FigureOutcome[] {
  const read = flsInputs(fls, posix.dirname(job.main));
  const requests = new Map((job.figures?.requests ?? []).map((r) => [r.source, r]));
  return outcomes.map((o) => {
    const raw = requests.get(o.source)?.outputs.find((p) => outputRole(p) === 'raw');
    return raw !== undefined && read.has(posix.normalize(raw)) ? { ...o, rawRead: true } : o;
  });
}

/** Project-relative paths of the job's files that TeX opened (its -recorder list) or that BibTeX read. */
function filesRead(fls: string, aux: string, job: CompileJob): string[] {
  const provided = new Set(job.files.map((f) => posix.normalize(f.path)));
  // A figure's outputs are not on disk: reading one counts as reading its source, which is what changes, and the
  // files its images name (FigureRequest.uses).
  const generated = figureSources(job.figures?.requests);
  const uses = new Map((job.figures?.requests ?? []).map((r) => [r.source, r.uses ?? []]));
  const mainDir = posix.dirname(job.main);
  const read = new Set<string>();
  let pwd = posix.join(PROJECT, mainDir);
  const add = (abs: string) => {
    const full = posix.normalize(abs);
    if (!full.startsWith(`${PROJECT}/`)) {
      return;
    }
    const rel = full.slice(PROJECT.length + 1);
    const source = generated.get(rel);
    if (source !== undefined) {
      read.add(source);
      for (const p of uses.get(source) ?? []) {
        if (provided.has(posix.normalize(p))) {
          read.add(posix.normalize(p));
        }
      }
    } else if (provided.has(rel)) {
      read.add(rel);
    }
  };
  for (const line of fls.split('\n')) {
    if (line.startsWith('PWD ')) {
      pwd = line.slice(4).trim();
    } else if (line.startsWith('INPUT ')) {
      const name = line.slice(6).trim();
      add(name.startsWith('/') ? name : posix.join(pwd, name));
    }
  }
  for (const m of aux.matchAll(/\\bibdata\{([^}]*)\}/g)) {
    for (const name of m[1].split(',')) {
      const bib = name.trim().replace(/\.bib$/i, '');
      if (bib) {
        add(posix.join(PROJECT, mainDir, `${bib}.bib`));
      }
    }
  }
  return [...read].sort();
}

/**
 * One compile. With `early`, the early run of the next quick pass (WorkerEarly): `message.job` is the expected job,
 * TeX waits at the main file's line with \begin{document}, and the job the host hands over there is the one this
 * compile answers. Null when the early run ends before the hand-over (its end goes to the host as a notice).
 */
async function compile(setup: WorkerSetup, message: WorkerJob, early?: WorkerEarly['early']): Promise<CompileResult | null> {
  const arrived = performance.now();
  let job = message.job;
  const jobCpu0 = speed.threadCpuMs();
  cpuAtCompile = jobCpu0;
  if (speed.PROBE) {
    const file = job.files.find((f) => f.path === '.speed.json');
    speed.applyJobSwitches(file ? new TextDecoder().decode(file.data) : null);
  }
  const prepared = await preparing;
  const { M, header } = prepared;
  if (stopWord !== null) {
    markReady(stopWord);
    stopIfAsked(stopWord);
    installStopHooks(M.FS as unknown as Parameters<typeof installStopHooks>[0], stopWord);
  }
  const warm = prepared.readyAt <= arrived;
  const t1 = performance.now();
  fsStep = 'mounting the add-on images the job needs';
  mountExtras(M, message.extras ?? []);
  fsStep = `writing the project's files into ${PROJECT}`;
  mountProject(M, job);
  fsStep = 'converting the figures';
  figureOutcomes = figureStep(M, setup, job);
  fsStep = 'running the job';
  const t2 = performance.now();
  let run: EarlyRun | null = null;
  if (early) {
    const { words, times } = earlyViews(early.shared);
    run = { words, times, port: early.port, record: new FileRecord([PROJECT, TEXMFHOME]) };
    earlyRun = run;
    if (!setUpEarly(M, setup, job, run)) {
      Atomics.store(words, 1, STATE.ENDED);
      notify(run, { kind: 'ended', reason: 'the main file has no line with \\begin{document}', exitCode: null });
      return null;
    }
    Atomics.store(words, 1, STATE.PREAMBLE);
  }

  // TeX gets the main file's own name ("Paper.TEX" stays as it is; the in-memory file system is case-sensitive),
  // and its outputs are named after that name without the extension.
  const mainName = posix.basename(job.main);
  const base = mainName.replace(/\.tex$/i, '');
  const steps: StepRecord[] = [];
  // One tool: callMain, then the memory is cleared and its first 64 MiB restored (BusyTeX's one-instance pattern,
  // after its busytex_pipeline.js, MIT).
  const restoreHeap = (): number => {
    const r0 = performance.now();
    if (speed.restoreUpper()) {
      M.HEAPU8.set(header);
      M.HEAPU8.fill(0, HEADER_BYTES);
    } else {
      M.HEAPU8.fill(0);
      M.HEAPU8.set(header);
    }
    return performance.now() - r0;
  };
  // The restore that closed the previous program (0 with the probe's lazy restore), and the last program's times: the
  // probe's split of the time after the last TeX pass (speed.xdvParts).
  let trailingRestoreMs = 0;
  const xdv: { last: { restoreBeforeMs: number; startedAt: number; ranAt: number; cpuMs: number; openedAt: number | null; restoreAfterMs: number } | null } = { last: null };
  const step = (argv: string[]): number => {
    // A program always starts on restored memory: with the probe's lazy restore, the previous program's restore
    // runs here. The flag lives at worker scope, so it would hold across jobs too.
    const lazyMs = heapDirty ? restoreHeap() : 0;
    heapDirty = false;
    const restoreBeforeMs = trailingRestoreMs + lazyMs;
    if (speed.PROBE && argv[0] === 'xdvipdfmx') {
      speed.armXdvOpen();
    }
    stopIfAsked(stopWord);
    push(`$ ${argv.join(' ')}`);
    if (exists(M, TEXMFLOG)) {
      M.FS.unlink(TEXMFLOG);
    }
    const before = speed.snapshot();
    const cpu0 = speed.threadCpuMs();
    const started = performance.now();
    if (run && run.texStartedAt === undefined) {
      run.texStartedAt = started;
      run.times[TIME.TEX_STARTED] = performance.timeOrigin + started;
    }
    let exitCode: number;
    try {
      exitCode = M.callMain([...argv]);
    } catch (err) {
      if (err instanceof CheckStop) {
        throw err; // the host cancelled this check: no more steps, no result
      }
      push(`(the step stopped with ${String(err)})`);
      exitCode = -1;
    }
    const ran = performance.now();
    const cpu1 = speed.threadCpuMs();
    M._flush_streams();
    const texmflog = readText(M, TEXMFLOG);
    if (texmflog) {
      push(`[TEXMFLOG] ${texmflog}`);
    }
    // An early run's TeX step waited for the job at \begin{document}: its time leaves the wait out, so it is TeX's own.
    const waited = run?.wokeAt !== undefined && run.reachedAt !== undefined && started <= run.reachedAt ? run.wokeAt - run.reachedAt : 0;
    const record: StepRecord = { argv, exitCode, ms: Math.round(performance.now() - started - waited), heapBytes: M.HEAPU8.length };
    // Speed probe: with the lazy restore the restore runs before the next program instead, so the last program
    // of a job (whose worker then exits) skips it.
    let restoreMs = lazyMs;
    let trailing = 0;
    if (speed.restoreLazy()) {
      heapDirty = true;
    } else {
      trailing = restoreHeap();
      restoreMs += trailing;
    }
    trailingRestoreMs = trailing;
    if (speed.PROBE && argv[0] === 'xdvipdfmx') {
      xdv.last = { restoreBeforeMs, startedAt: started, ranAt: ran, cpuMs: cpu1 - cpu0, openedAt: speed.takeXdvOpen(), restoreAfterMs: trailing };
    }
    if (speed.PROBE) {
      record.probe = { ...speed.delta(before), callMainMs: Math.round((ran - started - waited) * 10) / 10, callMainCpuMs: Math.round((cpu1 - cpu0) * 10) / 10, restoreMs: Math.round(restoreMs * 10) / 10 };
    }
    steps.push(record);
    return exitCode;
  };

  // The preamble format (preambleFormat.ts), pdfLaTeX only: a dump returns at once; a pass on a stored
  // format mounts it at PREAMBLE_DIR/<base>.fmt, outside /project, as the file system's own view of the host's shared
  // bytes (no copy), and passes it with -fmt.
  const preamble = job.engine === 'pdflatex' && !job.forceShellEscape ? message.preamble : undefined;
  if (preamble?.mode === 'dump') {
    const dump = preambleDump(M, job, base, mainName, step);
    return { ...failedResult(job.id, dump.reason ?? 'the preamble dump ran'), ok: dump.format !== null, error: dump.reason ?? undefined, transcript: out.join('\n'), steps, dump, timings: { workerBootMs: prepared.workerBootMs, instantiateMs: prepared.instantiateMs, mountMs: prepared.mountMs + Math.round(t2 - t1), runMs: Math.round(performance.now() - t2), totalMs: 0, warm } };
  }
  let pdflatexFormat: string = FORMATS.pdflatex;
  if (preamble?.mode === 'use') {
    pdflatexFormat = formatPath(base);
    M.FS.mkdirTree(PREAMBLE_DIR);
    M.FS.writeFile(pdflatexFormat, new Uint8Array(preamble.format), { canOwn: true });
  }

  const synctex = `-synctex=${job.synctex ? speed.synctexValue() : 0}`;
  const shell = job.forceShellEscape ? '-shell-escape' : '-no-shell-escape';
  // -file-line-error: errors read "./file.tex:12: message", which the extension's log parser maps to a file
  // and line (docs/DESIGN.md#live-behaviour).
  // -recorder: TeX lists every file it opens in name.fls; the extension watches those files (docs/DESIGN.md#architecture).
  // XeLaTeX with CompileJob.xetexEpsRule: the input argument carries our .eps graphics rule, then inputs the main file
  // (xetexEps.ts); -jobname keeps the output names.
  const xetexInput = job.xetexEpsRule === true ? xetexEpsInput(mainName) : mainName;
  const texArgv = (): string[] => {
    switch (job.engine) {
      case 'pdflatex':
        return ['pdflatex', shell, '-interaction=nonstopmode', '-file-line-error', '-recorder', synctex, `-jobname=${base}`, '-fmt', pdflatexFormat, mainName];
      case 'xelatex':
        return ['xelatex', shell, '-interaction=nonstopmode', '-file-line-error', '-recorder', synctex, '-no-pdf', `-jobname=${base}`, '-fmt', FORMATS.xelatex, xetexInput];
    }
  };

  // The citation lines of an .aux file: if they and the .bib files are unchanged, the old .bbl still holds.
  const citations = (aux: string | null) =>
    (aux ?? '')
      .split('\n')
      .filter((l) => /^\\(citation|bibdata|bibstyle)\{/.test(l))
      .sort()
      .join('\n');
  const stateText = (name: string) => {
    const f = job.state?.find((s) => posix.basename(s.path) === name);
    return f ? new TextDecoder().decode(f.data) : null;
  };

  let passes = 0;
  if (job.steps) {
    for (const argv of job.steps) {
      step(argv);
    }
    passes = job.maxPasses;
  } else {
    const exitCode = step(texArgv());
    if (run) {
      if (!run.job) {
        // The early run ended before the hand-over: TeX stopped in the preamble, the host cancelled it at the wait, or
        // the check at the wake found a difference (already told). The host ends this worker.
        if (!run.thrown) {
          Atomics.store(run.words, 1, STATE.ENDED);
          notify(run, { kind: 'ended', reason: run.stopped ?? `TeX ended before \\begin{document} (exit code ${exitCode})`, exitCode });
        }
        return null;
      }
      job = run.job;
    }
  }
  passes++;
  // The job's own carried state (for an early run, the job handed over at the wake).
  const previousAux = stateText(`${base}.aux`);
  const hadBbl = stateText(`${base}.bbl`) !== null;
  let bibtexRan = false;
  const aux = readText(M, `${base}.aux`) ?? '';
  const bibliographyMayHaveChanged = !hadBbl || job.bibChanged === true || citations(aux) !== citations(previousAux);
  if (!job.steps && job.bibtex === 'auto' && aux.includes('\\bibdata') && bibliographyMayHaveChanged) {
    step(['bibtex8', '--8bit', `${base}.aux`]);
    bibtexRan = true;
  }
  while (passes < job.maxPasses) {
    const log = readText(M, `${base}.log`) ?? '';
    const wanted = (bibtexRan && passes < 3) || RERUN.test(log);
    if (!wanted) {
      break;
    }
    step(texArgv());
    passes++;
  }
  if (!job.steps && job.engine === 'xelatex') {
    step(['xdvipdfmx', '-o', `${base}.pdf`, `${base}.xdv`]);
  }
  const t3 = performance.now();

  const written = readBytes(M, `${base}.pdf`);
  const readPdfMs = performance.now() - t3;
  // A PDF cut short (xdvipdfmx failed, or TeX stopped in the middle of a page) is no PDF: the compile fails, the
  // viewer keeps the last good PDF, and nothing is written next to the source.
  const problem = written ? pdfProblem(written) : null;
  // A packed font that failed its check (packedStreamOps): no PDF, and a plain message instead.
  const pdf = problem || damaged.size > 0 ? null : written;
  const failedStep = steps.filter((s) => s.exitCode !== 0 && !(s.argv[0] === 'bibtex8' && s.exitCode === 1)).pop();
  const cutShort =
    damaged.size > 0
      ? damagedReport()
      : problem
        ? `The PDF came back cut short (${problem})${failedStep ? `; ${failedStep.argv[0]} stopped with exit code ${failedStep.exitCode}` : ''}. The preview keeps the last good PDF.`
        : undefined;
  const log = readText(M, `${base}.log`) ?? '';
  const finalAux = readText(M, `${base}.aux`) ?? '';
  return {
    id: job.id,
    ok: pdf !== null,
    error: cutShort,
    pdf,
    synctex: readBytes(M, `${base}.synctex.gz`) ?? readBytes(M, `${base}.synctex`),
    log,
    blg: readText(M, `${base}.blg`),
    state: collectState(M),
    passes,
    bibtexRan,
    readFiles: job.steps ? [] : filesRead(readText(M, `${base}.fls`) ?? '', finalAux, job),
    ...(damaged.size > 0 ? { damaged: [...damaged.keys()] } : {}),
    rerunRequested: !job.steps && RERUN.test(log),
    bibtexNeeded: !job.steps && !bibtexRan && aux.includes('\\bibdata') && bibliographyMayHaveChanged,
    readBack: Object.fromEntries((job.readBack ?? []).map((p) => [p, readText(M, p)]).filter((e): e is [string, string] => e[1] !== null)),
    ...(job.figures ? { figures: withRawRead(figureOutcomes, readText(M, `${base}.fls`) ?? '', job) } : {}),
    newFiles: job.returnNewFiles ? newProjectFiles(M, job) : undefined,
    transcript: out.join('\n'),
    steps,
    timings: {
      workerBootMs: prepared.workerBootMs,
      instantiateMs: prepared.instantiateMs,
      mountMs: prepared.mountMs + Math.round(t2 - t1),
      // An early run: from the wake, the part of the run the job waited for.
      runMs: Math.round(t3 - (run?.wokeAt ?? t2)),
      totalMs: 0,
      warm: warm || run !== null,
      ...heapNow(),
    },
    stubs: stubReport(),
    ...(speed.PROBE
      ? {
          probe: {
            waitForPrepareMs: Math.round(Math.max(0, prepared.readyAt - arrived)),
            mountProjectMs: Math.round((t2 - t1) * 10) / 10,
            resultMs: Math.round((performance.now() - t3) * 10) / 10,
            mountStaticMs: prepared.mountMs,
            mountFilesMs: prepared.mountFilesMs,
            headerCopyMs: prepared.headerCopyMs,
            jobCpuMs: Math.round((speed.threadCpuMs() - jobCpu0) * 10) / 10,
            ...(xdv.last ? speed.xdvParts({ ...xdv.last, readPdfMs }) : {}),
            // An early run's timers: TeX's start to the wait, the wait, the wake to the end, and the CPU before the wake.
            ...(run?.wokeAt !== undefined && run.reachedAt !== undefined
              ? {
                  earlyReachMs: Math.round((run.reachedAt - (run.texStartedAt ?? run.reachedAt)) * 10) / 10,
                  earlyWaitedMs: Math.round((run.wokeAt - run.reachedAt) * 10) / 10,
                  earlyWakeToEndMs: Math.round((t3 - run.wokeAt) * 10) / 10,
                  earlyWakeMs: Math.round((run.wokeAt - (run.takenAt ?? run.wokeAt)) * 10) / 10,
                  earlyCpuMs: Math.round(((run.cpuAtWait ?? 0) - jobCpu0) * 10) / 10,
                }
              : {}),
            ...speed.fileEntries(),
          },
        }
      : {}),
  };
}

/** A thrown value as text: an Error with its stack, or the engine file system's errno, which is not an Error. */
/** Emscripten's numbers for the file system errors a mount or a write meets (its errno table). */
const ERRNO_NAMES: Record<number, string> = { 2: 'permission denied', 20: 'the file exists', 28: 'invalid argument', 31: 'a folder is in the way', 44: 'no such file or folder', 51: 'no space left', 54: 'a path part is not a folder', 55: 'the folder is not empty' };

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return `${err.message}\n${err.stack}`;
  }
  if (typeof err === 'object' && err !== null && 'errno' in err) {
    const errno = Number((err as { errno: unknown }).errno);
    return `The engine's file system failed while ${fsStep}: ${ERRNO_NAMES[errno] ?? 'an error'} (errno ${errno}). Reinstall the extension if this repeats.`;
  }
  return String(err);
}

const setup = workerData as WorkerSetup;
const preparing = prepare(setup);
// A failed preparation is reported by the job that waits for it.
preparing.then(
  () => {
    // The measuring build tells the host that this worker is ready for a job (the host's standby state).
    if (speed.PROBE) {
      parentPort?.postMessage({ type: WORKER_PREPARED });
    }
  },
  () => undefined,
);
parentPort?.once('message', (message: WorkerJob | WorkerEarly) => {
  const early = 'early' in message ? message.early : undefined;
  const job: WorkerJob = early ? { job: early.job } : (message as WorkerJob);
  if (job.stop) {
    stopWord = new Int32Array(job.stop);
    // A listener keeps the worker alive after its run ends, stopped or not: the host ends it (core.ts), so its teardown
    // is not left to the worker's own exit.
    parentPort?.on('message', () => undefined);
  }
  compile(setup, job, early).then(
    (result) => {
      if (result) {
        const figureBuffers = (result.figures ?? []).flatMap((f) => (f.outputs ?? []).map((o) => o.data.buffer));
        const transfer = [...new Set([result.pdf?.buffer, result.synctex?.buffer, result.dump?.format?.buffer, ...figureBuffers])].filter((b): b is ArrayBuffer => b instanceof ArrayBuffer);
        parentPort?.postMessage(result, transfer);
      }
    },
    (err: unknown) => {
      if (err instanceof CheckStop) {
        parentPort?.postMessage({ type: CHECK_STOPPED, at: performance.timeOrigin + performance.now(), cpuMs: Math.round((speed.threadCpuMs() - cpuAtCompile) * 10) / 10 });
        return;
      }
      const run = earlyRun;
      if (early && !run?.job) {
        // The early run failed before the wake (its engine did not start, a mount failed): an `ended` notice on its
        // port, never a result, so a job handed over to it runs in the standby worker instead.
        Atomics.store(earlyViews(early.shared).words, 1, STATE.ENDED);
        early.port.postMessage({ kind: 'ended', reason: describeError(err).split('\n')[0], exitCode: null } satisfies EarlyNotice);
        return;
      }
      parentPort?.postMessage(failedResult(run?.job?.id ?? job.job.id, describeError(err), stubReport()));
    },
  );
});
