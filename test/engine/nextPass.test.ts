// The next quick pass started early (docs/DESIGN.md#live-behaviour; src/engine-host/engine/nextPass.ts), on the real
// engine and the staged core data. Each case compiles a document (a first compile), then a quick pass that asks for
// an early run (`prepareNext`), lets the early run reach its wait (or not), and sends the next quick pass. That pass
// either runs in the early run (used) or in the standby worker (not used), as the case expects, and every output is
// compared byte for byte with a normal quick pass of the same job on a fresh worker: the PDF, the carried state files
// (.aux and the rest), the log (and so the problems list), the SyncTeX text and the files read. The dates are fixed
// (test/speed/assets.ts, FIXED_DATES), so the early run's start and the fresh worker's give the same bytes.
//
// One engine host for the file, with the engine-host stubs; a few cases drive the compile core in this process
// instead, with a clock of their own (the age limit) or the worker alone (terminate() and the cancel word).
// The two cases that print the main file's own date (embedfile, \pdffilemoddate) compare with that date masked:
// a project file's date is the moment its run mounted it, which two normal runs need not share to the second. A
// preamble barred from early runs is checked by seeing that no early run starts after its next pass, before any
// other compile could end one.

import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { deflateSync, gunzipSync } from 'node:zlib';
import { convertMarkdown } from '../../src/converter/markdownToLatex';
import { prepareCompile, prepareMarkdownCompile, type NextPassContext } from '../../src/extension/compile/pipeline';
import { EngineCore, loadEngine, WORKER_STACK_MB } from '../../src/engine-host/engine/core';
import { CONTROL, EARLY_SHARED_BYTES, earlyViews, type EarlyNotice } from '../../src/engine-host/engine/nextPass';
import type { WorkerEarly, WorkerSetup } from '../../src/engine-host/engine/worker';
import { EngineHost } from '../../src/extension/engineHostClient';
import { imageKey, type CompileJob, type CompileResult, type EarlyStatus, type EngineAssetPaths, type EngineName, type ProjectFile } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { materializeBenchSet } from '../speed/docs';
import { root, tempFolder } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { engineAssetPaths, extraAddOn, record, writeResults } from './support';

const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
type Files = Record<string, string | Uint8Array>;
const toFiles = (f: Files): ProjectFile[] => Object.entries(f).map(([p, d]) => ({ path: p, data: typeof d === 'string' ? enc(d) : d }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A small pdfLaTeX document: `preamble` after \documentclass, `body` inside the document. */
const doc = (preamble: string, body: string, cls = 'article') => `${BS}documentclass{${cls}}\n${preamble}\n${BS}begin{document}\n${body}\n${BS}end{document}\n`;
/** The same text with `word` added at the end of the body. */
const addWord = (text: string, word: string) => text.replace(`${BS}end{document}`, `${word}\n${BS}end{document}`);
const BODY = `${BS}section{Results}\nThe measured conductivity follows the model within the error bars.\n`;

let nextId = 5000;
const id = () => nextId++;

function coldJob(main: string, files: Files, extra: Partial<CompileJob> = {}): CompileJob {
  return { id: id(), main, files: toFiles(files), engine: 'pdflatex', bibtex: 'auto', maxPasses: 4, synctex: true, ...extra };
}
function quickJob(main: string, files: Files, state: ProjectFile[] | undefined, extra: Partial<CompileJob> = {}): CompileJob {
  return { id: id(), main, files: toFiles(files), engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: true, state, prepareNext: { early: true }, ...extra };
}

const sha = (b: Uint8Array | null | undefined) => (b ? createHash('sha256').update(b).digest('hex') : null);
const synctexText = (b: Uint8Array | null) => (b ? (b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : Buffer.from(b)).toString('utf8') : null);

/**
 * A PDF date, D:YYYYMMDDhhmmss, masked. Every run writes the project's files when it mounts them, so a file's date is
 * that moment to the second, and two normal runs of the same job may differ in it (the data images have a fixed time;
 * the project's files keep the real one, as the user's preview should). Only the cases that print the main file's
 * date compare with it masked.
 */
const maskDates = (text: string) => text.replace(/D:\d{14}/g, 'D:<the mount time>');

/**
 * Every output of `a` equals `b`'s, byte for byte; with `maskMainDate`, the PDF and the log are compared with every
 * date masked (they must still be the same length and differ nowhere else).
 */
function sameOutputs(a: CompileResult, b: CompileResult, what: string, maskMainDate = false): void {
  assert.equal(a.ok, b.ok, `${what}: ok`);
  assert.equal(a.error ?? null, b.error ?? null, `${what}: error`);
  if (maskMainDate) {
    const text = (pdf: Uint8Array | null) => (pdf ? maskDates(Buffer.from(pdf).toString('latin1')) : null);
    assert.equal(a.pdf?.length, b.pdf?.length, `${what}: the PDF's length differs`);
    assert.ok(text(a.pdf) === text(b.pdf), `${what}: the PDF differs (dates masked)`);
    assert.equal(maskDates(a.log), maskDates(b.log), `${what}: the log differs (dates masked)`);
  } else {
    assert.equal(sha(a.pdf), sha(b.pdf), `${what}: the PDF differs`);
    assert.equal(a.log, b.log, `${what}: the log differs`);
  }
  assert.deepEqual(
    Object.fromEntries(a.state.map((f) => [f.path, sha(f.data)])),
    Object.fromEntries(b.state.map((f) => [f.path, sha(f.data)])),
    `${what}: the carried state files differ`,
  );
  assert.equal(synctexText(a.synctex), synctexText(b.synctex), `${what}: the SyncTeX text differs`);
  assert.deepEqual(a.readFiles, b.readFiles, `${what}: the files read differ`);
  assert.equal(a.passes, b.passes);
  assert.equal(a.rerunRequested, b.rerunRequested);
  assert.equal(a.bibtexNeeded, b.bibtexNeeded);
}

describe('the next quick pass started early: engine fixtures', function () {
  this.timeout(900000);
  let host: EngineHost;
  let assets: EngineAssetPaths;
  const outcomes: Record<string, unknown> = {};

  before(async function () {
    const found = engineAssetPaths();
    if (!found) {
      this.skip();
    }
    assets = { ...(found as EngineAssetPaths), env: { ...FIXED_DATES } };
    host = new EngineHost({
      modulePath: path.join(root, 'dist', 'engine-host.js'),
      execArgv: ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')],
      requestTimeoutMs: 120000,
    });
    await host.start();
    await host.init(assets);
  });

  after(async () => {
    await host?.stop();
    record('next-pass-early', outcomes);
    console.log(`      results: ${writeResults()}`);
  });

  async function earlyNow(): Promise<EarlyStatus | null> {
    return (await host.memory()).early ?? null;
  }
  /** Waits until the early run waits at \begin{document} (or fails after `ms`). */
  async function untilWaiting(ms = 60000): Promise<EarlyStatus> {
    const t0 = Date.now();
    for (;;) {
      const e = await earlyNow();
      if (e?.state === 'waiting' && typeof e.reachMs === 'number') {
        return e;
      }
      assert.ok(Date.now() - t0 < ms, `the early run did not reach its wait (${JSON.stringify(e)})`);
      await sleep(20);
    }
  }
  /** Waits until no early run exists (it ended, or never started). */
  async function untilNone(ms = 30000): Promise<void> {
    const t0 = Date.now();
    while ((await earlyNow()) !== null) {
      assert.ok(Date.now() - t0 < ms, 'an early run is still there');
      await sleep(50);
    }
  }

  /** A normal quick pass of the same job on a fresh worker: the standby worker, with no early run asked for. */
  async function reference(job: CompileJob): Promise<CompileResult> {
    const { prepareNext: _drop, ...plain } = job;
    void _drop;
    return host.compile({ ...plain, id: id() });
  }

  interface Case {
    main?: string;
    files: Files;
    /** The files of the quick pass that starts the early run (default: a word added). */
    first?: (f: Files) => Files;
    /** The files of the quick pass that comes next. */
    next: (f: Files) => Files;
    /** More fields of each job. */
    extra?: Partial<CompileJob>;
    nextExtra?: Partial<CompileJob>;
    /** The state files the next pass carries, from the ones the runner's rule gives (default: those). */
    nextState?: (carried: ProjectFile[] | undefined) => ProjectFile[] | undefined;
    /** Wait for the early run to reach its wait before the next pass (default true). */
    wait?: boolean;
    used: boolean;
    reason?: RegExp;
    /** The next pass's preamble is barred: no early run starts after it (checked before the reference compile). */
    barred?: boolean;
    /** Compare with the dates masked (the main file's date is printed: see maskDates). */
    maskMainDate?: boolean;
  }

  /**
   * No early run starts after the last job: checked at once and for half a second. The host sets an early run up
   * before it answers the job, so one that a missing bar lets start is seen here; a later job of another kind (the
   * reference compile) would end it and hide it.
   */
  async function noEarlyAfter(what: string): Promise<void> {
    for (let i = 0; i < 5; i++) {
      assert.equal(await earlyNow(), null, `${what}: an early run started for a barred preamble`);
      await sleep(100);
    }
  }

  /** First compile, a quick pass that starts the early run, the next quick pass, and a fresh worker's reference. */
  async function earlyCase(name: string, c: Case): Promise<{ r1: CompileResult; r2: CompileResult; ref: CompileResult; job2: CompileJob }> {
    const main = c.main ?? 'main.tex';
    const r0 = await host.compile(coldJob(main, c.files, c.extra));
    const state0 = r0.ok ? r0.state : undefined;
    const files1 = c.first ? c.first(c.files) : { ...c.files, [main]: addWord(c.files[main] as string, 'first') };
    const r1 = await host.compile(quickJob(main, files1, state0, c.extra));
    const carried = r1.ok ? r1.state : state0;
    if (c.wait !== false) {
      await untilWaiting();
    }
    const job2 = quickJob(main, c.next(files1), c.nextState ? c.nextState(carried) : carried, { ...c.extra, ...c.nextExtra });
    const r2 = await host.compile(job2);
    if (c.barred) {
      await noEarlyAfter(name);
    }
    const ref = await reference(job2);
    outcomes[name] = { early: r2.early, ok: r2.ok, pages: /\((\d+) pages?/.exec(r2.log)?.[1] ?? null };
    assert.ok(r2.early, `${name}: the result says nothing of the early run`);
    assert.equal(r2.early.used, c.used, `${name}: early run ${r2.early.used ? 'used' : `not used (${r2.early.reason})`}`);
    if (c.reason) {
      assert.match(r2.early.reason ?? '', c.reason, name);
    }
    sameOutputs(r2, ref, name, c.maskMainDate);
    return { r1, r2, ref, job2 };
  }

  const article = { 'main.tex': doc(`${BS}usepackage{amsmath}`, BODY) };

  // ---- The match: what lets a job take the early run, and what throws it away ------------------------------------

  it('a word added in the body: the early run is used, and every output equals a fresh worker', async () => {
    const { r2 } = await earlyCase('word', { files: article, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: true });
    // The early run was waiting: the job waited only for the hand-over and the check at the wake.
    assert.ok((r2.early?.joinMs ?? Infinity) < 100, `the hand-over took ${r2.early?.joinMs} ms`);
    assert.ok((r2.early?.reachMs ?? 0) > 0);
  });

  it('an edit that changes the .aux (a new label, a new reference, a new citation): used, the same outputs', async () => {
    const bib = `@article{k1, author={A. Author}, title={A title}, journal={J}, year={2020}}\n@article{k2, author={B. Author}, title={Another}, journal={J}, year={2021}}\n`;
    const files = { 'main.tex': doc('', `${BODY}See~${BS}cite{k1}.\n${BS}bibliographystyle{plain}\n${BS}bibliography{refs}`), 'refs.bib': bib };
    const next = (f: Files) => ({ ...f, 'main.tex': (f['main.tex'] as string).replace('See~', `${BS}label{sec:new}Section~${BS}ref{sec:new} and ${BS}cite{k2}. See~`) });
    const { r2 } = await earlyCase('aux-changes', { files, next, used: true });
    assert.ok(r2.state.some((f) => f.path === 'main.aux'));
  });

  it('an edit in the preamble: thrown away, and the job runs in the standby worker', async () => {
    await earlyCase('preamble-edit', { files: article, next: (f) => ({ ...f, 'main.tex': (f['main.tex'] as string).replace('{amsmath}', '{amsmath,amssymb}') }), used: false, reason: /the preamble changed/ });
  });

  it('\\input{macros} edited: the worker sees it at the wake, and the job runs in the standby worker', async () => {
    const files = { 'main.tex': doc(`${BS}input{macros}`, `${BODY}${BS}greet.`), 'macros.tex': `${BS}newcommand{${BS}greet}{Hello}\n` };
    await earlyCase('input-macros', { files, next: (f) => ({ ...f, 'macros.tex': `${BS}newcommand{${BS}greet}{Good day}\n` }), used: false, reason: /macros\.tex changed/ });
  });

  it('a file that \\IfFileExists finds later: a file added throws the early run away', async () => {
    const files = { 'main.tex': doc(`${BS}IfFileExists{extra.tex}{${BS}input{extra}}{${BS}newcommand{${BS}extra}{none}}`, `${BODY}Extra: ${BS}extra.`) };
    await earlyCase('iffileexists', { files, next: (f) => ({ ...f, 'extra.tex': `${BS}newcommand{${BS}extra}{found}\n` }), used: false, reason: /added, removed or renamed/ });
  });

  it('a new subfolder in the package folder: thrown away (kpathsea lists such a folder once per run)', async () => {
    const texmf = [{ path: 'tex/latex/mine/mine.sty', data: enc(`${BS}ProvidesPackage{mine}\n${BS}newcommand{${BS}mine}{mine}\n`) }];
    const files = { 'main.tex': doc(`${BS}usepackage{mine}`, `${BODY}${BS}mine.`) };
    await earlyCase('texmf-subfolder', {
      files,
      extra: { texmfFiles: texmf },
      next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }),
      nextExtra: { texmfFiles: [...texmf, { path: 'tex/latex/newer/newer.sty', data: enc(`${BS}ProvidesPackage{newer}\n`) }] },
      used: false,
      reason: /added, removed or renamed/,
    });
  });

  it('an add-on added: thrown away (the images and their order are part of the match)', async function () {
    const extra = await extraAddOn();
    if (!extra) {
      this.skip();
    }
    await earlyCase('addon-added', {
      files: article,
      next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }),
      nextExtra: { dataImages: [extra.image], knownImages: [imageKey(extra.image)] },
      used: false,
      reason: /another engine, setting, data image/,
    });
  });

  it('the engine setting changed: thrown away', async () => {
    await earlyCase('engine-changed', { files: article, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), nextExtra: { engine: 'xelatex' as EngineName }, used: false, reason: /another engine/ });
  });

  it('SyncTeX switched off: thrown away', async () => {
    await earlyCase('synctex-off', { files: article, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), nextExtra: { synctex: false }, used: false, reason: /another engine, setting/ });
  });

  it('an edit in a chapter file the body reads: used, and the chapter is written in at the wake', async () => {
    const files = { 'main.tex': doc('', `${BODY}${BS}input{chapter}`), 'chapter.tex': 'The chapter, first version.\n' };
    await earlyCase('chapter-edit', { files, next: (f) => ({ ...f, 'chapter.tex': 'The chapter, second version, longer.\n' }), used: true });
  });

  it('a deleted chapter: thrown away (the body would read the old copy)', async () => {
    const files = { 'main.tex': doc('', `${BODY}${BS}IfFileExists{chapter.tex}{${BS}input{chapter}}{No chapter.}`), 'chapter.tex': 'The chapter.\n' };
    await earlyCase('chapter-deleted', {
      files,
      next: (f) => {
        const { 'chapter.tex': _gone, ...rest } = f;
        void _gone;
        return rest;
      },
      used: false,
      reason: /added, removed or renamed/,
    });
  });

  it('a renamed image: thrown away', async () => {
    const png = pngFile();
    const files = { 'main.tex': doc(`${BS}usepackage{graphicx}`, `${BODY}${BS}IfFileExists{fig-a.png}{${BS}includegraphics[width=2cm]{fig-a}}{${BS}includegraphics[width=2cm]{fig-b}}`), 'fig-a.png': png };
    await earlyCase('image-renamed', {
      files,
      next: (f) => {
        const { 'fig-a.png': img, ...rest } = f;
        return { ...rest, 'fig-b.png': img };
      },
      used: false,
      reason: /added, removed or renamed/,
    });
  });

  it('a job with a changed preamble while the early run is still in its preamble: ended at once', async () => {
    const slow = `${BS}newcount${BS}n ${BS}loop${BS}advance${BS}n by 1 ${BS}ifnum${BS}n<4000000 ${BS}repeat`;
    const files = { 'main.tex': doc(slow, BODY) };
    const { r2 } = await earlyCase('preamble-edit-while-in-preamble', {
      files,
      wait: false,
      next: (f) => ({ ...f, 'main.tex': (f['main.tex'] as string).replace('4000000', '4000001') }),
      used: false,
      reason: /the preamble changed/,
    });
    assert.ok((r2.early?.ageMs ?? 0) < 2000);
  });

  // ---- Files the preamble writes -------------------------------------------------------------------------------

  it('\\makeindex with a carried .idx: the early run is used, and every output equals a fresh worker', async () => {
    const files = { 'main.tex': doc(`${BS}usepackage{makeidx}\n${BS}makeindex`, `${BODY}Conductivity${BS}index{conductivity} and heat${BS}index{heat}.`) };
    const { r1, r2 } = await earlyCase('makeindex', { files, next: (f) => ({ ...f, 'main.tex': (f['main.tex'] as string).replace('heat}.', `heat}, flow${BS}index{flow}.`) }), used: true });
    assert.ok(r1.state.some((f) => f.path === 'main.idx'), 'the quick pass carries main.idx');
    assert.match(new TextDecoder().decode(r2.state.find((f) => f.path === 'main.idx')?.data), /flow/);
  });

  it('a preamble that writes a carried state file after reading it: thrown away, then no early run again for that preamble', async () => {
    // The preamble reads \jobname.toc, then writes it: a normal run reads the carried copy first, so the early run's
    // read is part of what the job would differ in.
    const pre = `${BS}newread${BS}r ${BS}immediate${BS}openin${BS}r=${BS}jobname.toc ${BS}immediate${BS}closein${BS}r\n${BS}newwrite${BS}w ${BS}immediate${BS}openout${BS}w=${BS}jobname.toc ${BS}immediate${BS}write${BS}w{${BS}relax} ${BS}immediate${BS}closeout${BS}w`;
    const files = { 'main.tex': doc(pre, BODY) };
    const { r2, job2 } = await earlyCase('state-read-then-written', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: false, reason: /wrote main\.toc.*after reading/, barred: true });
    // The same preamble gets no early run again: the next quick pass finds none.
    await untilNone();
    const r3 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(new TextDecoder().decode(job2.files[0].data), 'third') }, r2.state));
    assert.equal(r3.early?.used, false);
    assert.match(r3.early?.reason ?? '', /no early run was there/);
    await untilNone();
  });

  it('filecontents in the preamble with its data edited: thrown away, and the result equals a fresh worker', async () => {
    const pre = `${BS}begin{filecontents*}{data.txt}\nfirst data\n${BS}end{filecontents*}`;
    const files = { 'main.tex': doc(pre, `${BODY}Data: ${BS}input{data.txt}`) };
    await earlyCase('filecontents-edited', { files, next: (f) => ({ ...f, 'main.tex': (f['main.tex'] as string).replace('first data', 'second data') }), used: false, reason: /the preamble changed/ });
  });

  it('filecontents in the preamble and a body edit: used, the same outputs', async () => {
    const pre = `${BS}begin{filecontents*}{data.txt}\nfirst data\n${BS}end{filecontents*}`;
    const files = { 'main.tex': doc(pre, `${BODY}Data: ${BS}input{data.txt}`) };
    await earlyCase('filecontents-body', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: true });
  });

  it('a main file opened twice in the body (a verbatim copy): used, the same outputs', async () => {
    const files = { 'main.tex': doc(`${BS}usepackage{verbatim}`, `${BODY}${BS}verbatiminput{${BS}jobname.tex}`) };
    await earlyCase('main-opened-twice-in-body', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: true });
  });

  // ---- The main file's size, date and checksum in the preamble -------------------------------------------------
  // The early run serves the main file's old text up to the wait, so its size and date are the old text's until the
  // wake. A preamble that asks for them throws the run away, and that preamble gets no early run again. A preamble
  // that reads the main file again reads through the wait, so it gets the job's text and the run is used.

  const mainFileCase = async (name: string, pre: string, body: string, extra: Partial<CompileJob> = {}, maskMainDate = false) => {
    const files = { 'main.tex': doc(pre, `${BODY}${body}`) };
    const { r2 } = await earlyCase(name, { files, extra, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'a longer second edit') }), used: false, reason: /the preamble read the main file's size or date/, barred: true, maskMainDate });
    await untilNone();
    // No early run again for that preamble: the next quick pass finds none.
    const r3 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'third') }, r2.state, extra));
    assert.match(r3.early?.reason ?? '', /no early run was there/);
    await untilNone();
  };

  it('\\pdffilesize{\\jobname.tex} in the preamble: thrown away, then no early run again; the same outputs', async () => {
    await mainFileCase('pdffilesize', `${BS}edef${BS}mainsize{${BS}pdffilesize{${BS}jobname.tex}}`, `Size: ${BS}mainsize.`);
  });

  it('embedfile, \\embedfile{\\jobname.tex} in the preamble (the add-on): thrown away, then no early run again; the same outputs', async function () {
    const extra = await extraAddOn();
    if (!extra) {
      this.skip();
    }
    // The embedded file's /ModDate is the main file's mount time: compared masked.
    await mainFileCase('embedfile', `${BS}usepackage{embedfile}\n${BS}embedfile{${BS}jobname.tex}`, 'The source is in the PDF.', { dataImages: [extra.image], knownImages: [imageKey(extra.image)] }, true);
  });

  it('\\pdffilemoddate{\\jobname.tex} in the preamble: thrown away, then no early run again; the same outputs', async () => {
    // The date goes to the log, where it is compared masked (it is the main file's mount time); the PDF has none.
    await mainFileCase('pdffilemoddate', `${BS}edef${BS}maindate{${BS}pdffilemoddate{${BS}jobname.tex}}`, `${BS}typeout{The main file's date: ${BS}maindate}`, {}, true);
  });

  it('\\pdfmdfivesum file{\\jobname.tex} in the preamble: its read wakes the run inside the preamble; used, the same outputs', async () => {
    const files = { 'main.tex': doc(`${BS}edef${BS}mainsum{${BS}pdfmdfivesum file{${BS}jobname.tex}}`, `${BODY}Sum: ${BS}mainsum.`) };
    await earlyCase('pdfmdfivesum', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'a longer second edit') }), used: true });
  });

  it('the main file read again in the preamble (\\openin of its first line): used, the same outputs', async () => {
    const pre = `${BS}newread${BS}self ${BS}immediate${BS}openin${BS}self=${BS}jobname.tex ${BS}immediate${BS}read${BS}self to${BS}firstline ${BS}immediate${BS}closein${BS}self`;
    const files = { 'main.tex': doc(pre, `${BODY}First line read.`) };
    await earlyCase('main-opened-twice-in-preamble', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: true });
  });

  it('the job carries another .aux than the early run mounted: the run reads the job\'s at the wake; used, the same outputs', async () => {
    const files = { 'main.tex': doc('', `${BODY}See section ${BS}ref{x}.`) };
    const other = enc(`${BS}relax\n${BS}newlabel{x}{{42}{1}}\n`);
    const { r2 } = await earlyCase('aux-read-at-wake', {
      files,
      next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }),
      nextState: (carried) => (carried ?? []).map((f) => (f.path === 'main.aux' ? { path: f.path, data: other } : f)),
      used: true,
    });
    assert.match(r2.log, /Output written/);
  });

  it('a \\begin{document} in a comment above the real one: the run waits sooner; used, the same outputs', async () => {
    const files = { 'main.tex': `${BS}documentclass{article}\n% ${BS}begin{document} is below\n${BS}usepackage{amsmath}\n${BS}begin{document}\n${BODY}\n${BS}end{document}\n` };
    await earlyCase('begin-document-in-comment', { files, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), used: true });
  });

  // ---- The early run's states ----------------------------------------------------------------------------------

  it('\\endinput in the preamble: the early run ends before the wait, and no early run starts again for it', async () => {
    const files = { 'main.tex': doc(`${BS}usepackage{amsmath}\n${BS}endinput`, BODY) };
    const r0 = await host.compile(coldJob('main.tex', files));
    const r1 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'first') }, r0.state));
    await untilNone();
    const job2 = quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'second') }, r1.ok ? r1.state : r0.state);
    const r2 = await host.compile(job2);
    assert.equal(r2.early?.used, false);
    assert.match(r2.early?.reason ?? '', /no early run was there/);
    // That only says the first early run ended; the bar shows in that none starts after this job.
    await noEarlyAfter('endinput');
    sameOutputs(r2, await reference(job2), 'endinput');
    await untilNone();
    outcomes.endinput = r2.early;
  });

  it('a missing package in the preamble: fatal in nonstop mode, so the early run ends before the wait, and no early run again', async () => {
    // Another preamble line follows \usepackage, so TeX meets the missing file (an emergency stop) before it reads
    // the line with \begin{document}.
    const files = { 'main.tex': doc(`${BS}usepackage{nosuchpackage}\n${BS}usepackage{amsmath}`, BODY) };
    const r0 = await host.compile(coldJob('main.tex', files));
    assert.match(r0.log, /Emergency stop/);
    const r1 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'first') }, r0.state));
    assert.equal(r1.pdf, null);
    await untilNone();
    const job2 = quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'second') }, r0.state);
    const r2 = await host.compile(job2);
    assert.equal(r2.early?.used, false);
    assert.match(r2.early?.reason ?? '', /no early run was there/);
    await noEarlyAfter('missing package');
    sameOutputs(r2, await reference(job2), 'missing package');
    outcomes['missing-package'] = r2.early;
  });

  it('a missing package on the line before \\begin{document}: the early run waits first (\\usepackage looks ahead), and gives the same emergency stop', async () => {
    // \usepackage looks at the next line for an optional date before it looks for the file, so TeX reads the line with
    // \begin{document} first: the early run reaches its wait, and the job meets the missing file after the wake, as a
    // fresh worker does.
    const files = { 'main.tex': doc(`${BS}usepackage{nosuchpackage}`, BODY) };
    const r0 = await host.compile(coldJob('main.tex', files));
    const r1 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'first') }, r0.state));
    assert.equal(r1.pdf, null);
    await untilWaiting();
    const job2 = quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'second') }, r0.state);
    const r2 = await host.compile(job2);
    assert.equal(r2.early?.used, true, r2.early?.reason);
    assert.match(r2.log, /Emergency stop/);
    sameOutputs(r2, await reference(job2), 'missing package before the line');
    outcomes['missing-package-last-line'] = r2.early;
  });

  it('a main file with no \\begin{document} line: no early run starts', async () => {
    const text = `${BS}documentclass{article}\n${BS}input{body}\n`;
    const files = { 'main.tex': text, 'body.tex': `${BS}begin{document}\nThe body is in another file.\n${BS}end{document}\n` };
    const r0 = await host.compile(coldJob('main.tex', files));
    await host.compile(quickJob('main.tex', files, r0.state));
    await sleep(300);
    assert.equal(await earlyNow(), null);
  });

  it('a looping preamble, then fixed: the loop ends at its budget, the fixed compile finishes, and no CPU is used afterwards', async () => {
    // The body writes a counter into the .aux; the preamble reads it, and loops once it is past 1. So the first
    // compile and the first quick pass finish, and the early run (which reads the quick pass's .aux) loops.
    const pre = `${BS}makeatletter\n${BS}def${BS}stage{0}\n${BS}IfFileExists{${BS}jobname.aux}{${BS}input{${BS}jobname.aux}}{}\n${BS}ifnum${BS}stage>1 ${BS}def${BS}spin{${BS}spin}${BS}spin${BS}fi\n${BS}makeatother`;
    const body = `${BODY}${BS}makeatletter${BS}immediate${BS}write${BS}@auxout{${BS}string${BS}gdef${BS}string${BS}stage{${BS}the${BS}numexpr${BS}stage+1${BS}relax}}${BS}makeatother`;
    const files = { 'main.tex': doc(pre, body) };
    const r0 = await host.compile(coldJob('main.tex', files, { maxPasses: 1 }));
    assert.ok(r0.ok, r0.error);
    const r1 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(files['main.tex'], 'first') }, r0.state));
    assert.ok(r1.ok, r1.error);
    const looping = await earlyNow();
    assert.ok(looping && looping.state !== 'waiting', 'the early run should be looping in its preamble');
    // Its budget is 3 times the last TeX time, at least 2 s: then the host ends it.
    await untilNone(15000);
    const fixed = (f: string) => f.replace(`${BS}ifnum${BS}stage>1 ${BS}def${BS}spin{${BS}spin}${BS}spin${BS}fi`, '');
    const job2 = quickJob('main.tex', { 'main.tex': fixed(addWord(files['main.tex'], 'second')) }, r1.state);
    const r2 = await host.compile(job2);
    assert.ok(r2.ok, 'the fixed compile finishes');
    // The fixed preamble's early run reaches its wait; then the engine host uses no CPU.
    await untilWaiting();
    const c0 = (await host.memory()).cpuMs ?? 0;
    await sleep(2000);
    const c1 = (await host.memory()).cpuMs ?? 0;
    assert.ok(c1 - c0 < 300, `the engine host used ${c1 - c0} ms of CPU in 2 s while the early run waited`);
    outcomes.looping = { r2: r2.early, idleCpuMsIn2s: c1 - c0 };
    sameOutputs(r2, await reference(job2), 'looping then fixed');
  });

  it('a job while the early run is in its preamble, on a slowed run: it ends at 1.5 times the last time to the wait', async () => {
    // A fast preamble first, so the document's last time to the wait is short; then a slow one, whose early run the
    // next pass meets in its preamble: the host gives it until 1.5 times that time, then runs the job in the standby worker.
    const fast = doc('', BODY);
    const slow = doc(`${BS}newcount${BS}n ${BS}loop${BS}advance${BS}n by 1 ${BS}ifnum${BS}n<6000000 ${BS}repeat`, BODY);
    const r0 = await host.compile(coldJob('main.tex', { 'main.tex': fast }));
    const r1 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(fast, 'first') }, r0.state));
    const waiting = await untilWaiting();
    const r2 = await host.compile(quickJob('main.tex', { 'main.tex': addWord(slow, 'second') }, r1.state));
    assert.equal(r2.early?.used, false, 'the preamble changed');
    const job3 = quickJob('main.tex', { 'main.tex': addWord(slow, 'third') }, r2.state);
    const t0 = performance.now();
    const r3 = await host.compile(job3);
    const ms = performance.now() - t0;
    assert.equal(r3.early?.used, false);
    assert.match(r3.early?.reason ?? '', /slower than usual/);
    // It waited for the run about 1.5 times the last time to the wait (less the run's age when the job came).
    assert.ok((r3.early?.joinMs ?? 0) <= 1.5 * (waiting.reachMs ?? 0) + 500, `waited ${r3.early?.joinMs} ms for a run whose last time to the wait was ${waiting.reachMs} ms`);
    outcomes.slowed = { lastReachMs: waiting.reachMs, r3: r3.early, compileMs: Math.round(ms) };
    sameOutputs(r3, await reference(job3), 'slowed');
  });

  // ---- Other compiles while it waits ---------------------------------------------------------------------------

  for (const kind of ['a save', 'a first compile', 'a quick pass of a second document'] as const) {
    it(`${kind} right after a quick pass runs in the standby worker, ends the early run, and gives a fresh worker's outputs`, async () => {
      const r0 = await host.compile(coldJob('main.tex', article));
      await host.compile(quickJob('main.tex', { 'main.tex': addWord(article['main.tex'], 'first') }, r0.state));
      await untilWaiting();
      const other =
        kind === 'a save'
          ? coldJob('main.tex', { 'main.tex': addWord(article['main.tex'], 'saved') }, { state: r0.state })
          : kind === 'a first compile'
            ? coldJob('other.tex', { 'other.tex': doc('', 'Another document.') })
            : quickJob('other.tex', { 'other.tex': doc('', 'Another document.') }, undefined);
      const r = await host.compile(other);
      assert.ok(r.ok, r.error);
      // The host's own word: the job did not run in the early run, so it ran in the standby worker; and ending the
      // early run took about what a waiting worker's end takes. Whether that is as fast as before is the timing's.
      assert.equal(r.early?.used, false);
      assert.ok(r.early?.discardMs !== undefined && r.early.discardMs < 200, `ending the early run took ${r.early?.discardMs} ms`);
      outcomes[`other-${kind}`] = r.early;
      if (kind === 'a quick pass of a second document') {
        // The second document's quick pass starts its own early run: one at a time. The reference compile below,
        // a job of another kind, ends it.
        await untilWaiting();
      }
      sameOutputs(r, await reference(other), kind);
      await untilNone();
    });
  }

  it('a job with forceShellEscape never starts an early run', async () => {
    const r0 = await host.compile(coldJob('main.tex', article));
    await untilNone();
    await host.compile(quickJob('main.tex', { 'main.tex': addWord(article['main.tex'], 'first') }, r0.state, { forceShellEscape: true }));
    await sleep(300);
    assert.equal(await earlyNow(), null);
  });

  it('a project sent as change sets (as the extension sends it): used, the same outputs', async () => {
    const project = (version: number) => ({ key: 'changeset-doc', base: null, version, removed: [] });
    await earlyCase('change-sets', { files: article, extra: { project: project(1) }, next: (f) => ({ ...f, 'main.tex': addWord(f['main.tex'] as string, 'second') }), nextExtra: { project: project(3) }, used: true });
  });

  // ---- The six benchmark documents, through the extension's own pipeline -----------------------------------------

  it('the six benchmark documents: the next quick pass runs in the early run, with every output a fresh worker gives', async () => {
    const tmp = tempFolder('livemd2tex-early-bench-');
    const docs = await materializeBenchSet(tmp);
    const nextPass: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'all' };
    for (const d of docs) {
      const fs = nodeFs(d.folder);
      const original = readFileSync(path.join(d.folder, d.main), 'utf8');
      const markdown = d.source === 'markdown';
      const at = markdown ? original.indexOf('\n', original.search(/^## /m)) : original.indexOf('\n', original.indexOf(`${BS}section`));
      const text = (n: number) => original.slice(0, at) + Array.from({ length: n }, (_, i) => ` earlyword${i + 1}`).join('') + original.slice(at);
      const prepare = async (n: number, pass: 'quick' | 'full', previous?: ProjectFile[]) => {
        const state = previous ? { aux: previous, bibFingerprints: {} } : undefined;
        if (markdown) {
          const c = convertMarkdown(text(n), { sourceName: d.main });
          return prepareMarkdownCompile({ fs, markdownRel: d.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, previous: state, pass, nextPass });
        }
        return prepareCompile({ fs, mainRel: d.main, engineSetting: 'pdflatex', overrides: new Map([[d.main, enc(text(n))]]), previous: state, pass, nextPass });
      };
      const r0 = await host.compile((await prepare(0, 'full')).job);
      assert.ok(r0.ok, `${d.id}: ${r0.error}`);
      const p1 = await prepare(1, 'quick', r0.state);
      assert.deepEqual(p1.job.prepareNext, { early: true }, `${d.id}: the pipeline did not ask for an early run`);
      const r1 = await host.compile(p1.job);
      await untilWaiting();
      const job2 = (await prepare(2, 'quick', r1.ok ? r1.state : r0.state)).job;
      const r2 = await host.compile(job2);
      outcomes[`bench-${d.id}`] = r2.early;
      assert.equal(r2.early?.used, true, `${d.id}: ${r2.early?.reason}`);
      sameOutputs(r2, await reference(job2), d.id);
    }
  });
});

/** A small valid PNG (8 x 8, grey), written here. */
function pngFile(): Uint8Array {
  const crc = (buf: Buffer) => {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) {
        c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grey
  const raw = Buffer.alloc(8 * 9, 0x80);
  for (let y = 0; y < 8; y++) {
    raw[y * 9] = 0;
  }
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---- In this process: the age limit with a clock of the test's own, and the worker's ends at the wait ------------

describe('the next quick pass started early: the age limit, terminate() and the cancel word', function () {
  this.timeout(300000);
  let assets: EngineAssetPaths;
  const workerFile = path.join(root, 'dist', 'engine-worker.js');

  before(function () {
    const found = engineAssetPaths();
    if (!found) {
      this.skip();
    }
    assets = { ...(found as EngineAssetPaths), env: { ...FIXED_DATES } };
  });

  const article = { 'main.tex': doc(`${BS}usepackage{amsmath}`, BODY) };

  async function waitingIn(core: EngineCore): Promise<void> {
    const t0 = Date.now();
    while (core.earlyStatus()?.state !== 'waiting') {
      assert.ok(Date.now() - t0 < 60000, 'the early run did not reach its wait');
      await sleep(20);
    }
  }

  for (const [what, gapMs, start] of [
    ['more than 5 minutes old', 5 * 60 * 1000 + 1000, new Date(2026, 10, 2, 12, 0, 0)],
    ['from another day', 2 * 60 * 1000, new Date(2026, 10, 2, 23, 59, 0)],
  ] as const) {
    it(`the age limit: an early run ${what} is not used, and the job runs as on a fresh worker`, async () => {
      const engine = await loadEngine(assets);
      let now = start.getTime();
      const core = new EngineCore(engine, workerFile, true, EngineCore.KEPT_BYTES, { clock: () => new Date(now) });
      try {
        const r0 = await core.compile(coldJob('main.tex', article));
        const r1 = await core.compile(quickJob('main.tex', { 'main.tex': addWord(article['main.tex'], 'first') }, r0.state));
        await waitingIn(core);
        now += gapMs;
        const job2 = quickJob('main.tex', { 'main.tex': addWord(article['main.tex'], 'second') }, r1.state);
        const r2 = await core.compile(job2);
        assert.equal(r2.early?.used, false);
        assert.match(r2.early?.reason ?? '', /too old/);
        const { prepareNext: _p, ...plain } = job2;
        void _p;
        sameOutputs(r2, await core.compile({ ...plain, id: id() }), `age: ${what}`);
      } finally {
        core.dispose();
      }
    });
  }

  /** The real worker, given an early run's message for the article; resolves when it waits. */
  async function earlyWorker(): Promise<{ worker: Worker; words: Int32Array; notices: EarlyNotice[]; exited: Promise<number> }> {
    const engine = await loadEngine(assets);
    const worker = new Worker(workerFile, { workerData: { ...engine.setup, extras: [], createdAt: Date.now() } satisfies WorkerSetup, resourceLimits: { stackSizeMb: WORKER_STACK_MB } });
    const exited = new Promise<number>((resolve) => worker.once('exit', resolve));
    const shared = new SharedArrayBuffer(EARLY_SHARED_BYTES);
    const { words } = earlyViews(shared);
    const { port1, port2 } = new MessageChannel();
    const notices: EarlyNotice[] = [];
    port1.on('message', (n: EarlyNotice) => notices.push(n));
    port1.unref();
    const message: WorkerEarly = { early: { job: quickJob('main.tex', article, undefined), shared, port: port2 } };
    worker.postMessage(message, [port2]);
    const t0 = Date.now();
    while (!notices.some((n) => n.kind === 'waiting')) {
      assert.ok(Date.now() - t0 < 60000, `the early run did not wait: ${JSON.stringify(notices)}`);
      await sleep(10);
    }
    return { worker, words, notices, exited };
  }

  it('terminate() while the early run waits ends its worker at once', async () => {
    const { worker, exited } = await earlyWorker();
    const t0 = performance.now();
    await worker.terminate();
    await exited;
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `terminate took ${ms} ms`);
  });

  it('the cancel word ends the early run at the wait: TeX stops, the worker says so and exits by itself', async () => {
    const { words, notices, exited } = await earlyWorker();
    Atomics.store(words, 0, CONTROL.CANCEL);
    Atomics.notify(words, 0);
    const code = await Promise.race([exited, sleep(10000).then(() => 'still running')]);
    assert.notEqual(code, 'still running', 'the worker did not exit after the cancel word');
    const ended = notices.find((n) => n.kind === 'ended');
    assert.ok(ended && ended.kind === 'ended');
    assert.match(ended.reason, /cancelled at the wait/);
  });
});
