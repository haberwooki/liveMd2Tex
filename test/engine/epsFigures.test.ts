// Converted EPS figures through the whole route on the real engine (docs/DESIGN.md, "Figures"): pdfLaTeX (epstopdf
// finds our PDF) and XeLaTeX (our graphics rule includes it), with the converter's own test programs in the styles
// of common producers. Each figure gets its %%BoundingBox's size; text in standard fonts is drawn from the core
// data's fonts; the next quick pass takes the early run and equals a fresh worker; a compile from the cache shows the
// same notes. Jobs are made by the extension's own pipeline; dates are fixed.
// A figure whose box does not start at 0 0 lands where its twin at 0 0 does.

import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnosticsFor, prepareCompile, type NextPassContext, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { EngineHost } from '../../src/extension/engineHostClient';
import type { CompileJob, CompileResult, EngineAssetPaths, EngineName } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { engineAssetPaths, record, testPackages, writeResults } from './support';

const FIXTURES = path.join(root, 'test', 'fixtures', 'figures', 'eps');
/** The figures, with their %%BoundingBox sizes in bp. */
const FIGURES: [string, number, number][] = [
  ['gnuplot-style', 360, 252],
  ['matplotlib-style', 216, 144],
  ['r-style', 288, 216],
  ['cairo-style', 120, 80],
  ['dvips-style', 48, 13],
];
const BP = 72.27 / 72;
const MEASURE = '\\newcommand\\measure[2]{\\setbox0=\\hbox{#2}\\typeout{RC-#1=\\the\\wd0,\\the\\ht0,\\the\\dp0}\\par\\box0\\par}\n';
const LIVE: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'all' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (b: Uint8Array | null | undefined) => (b ? createHash('sha256').update(b).digest('hex') : null);
/** epstopdf prints each file's date; a project file's date is the moment the worker wrote it, so it is masked. */
const maskDates = (log: string) => log.replace(/date: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'date: <the mount time>');

function measures(log: string): Map<string, [number, number, number]> {
  const out = new Map<string, [number, number, number]>();
  for (const m of log.matchAll(/RC-([\w-]+)=([\d.]+)pt,([\d.]+)pt,([\d.]+)pt/g)) {
    out.set(m[1], [Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  return out;
}

const near = (actual: number | undefined, expected: number, what: string, tol = 0.05) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tol, `${what}: ${actual} pt, expected ${expected} pt`);

/** The figures' notes, by source. */
const notesOf = (r: CompileResult) => Object.fromEntries((r.figures ?? []).map((f) => [f.source, (f.warnings ?? []).map((w) => w.message)]));

type Matrix = [number, number, number, number, number, number];
const mul = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4],
  a[4] * b[1] + a[5] * b[3] + b[5],
];

/**
 * The page-space box of every path pdf.js builds on page 1, in order: the operator list walked with its own
 * graphics-state stack (save, restore, transform, form XObjects with their matrices).
 */
async function pathBoxes(pdf: Uint8Array): Promise<[number, number, number, number][]> {
  const pdfjs = (await import(pathToFileURL(path.join(root, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs')).href)) as {
    OPS: Record<string, number>;
    getDocument(o: object): { promise: Promise<{ getPage(n: number): Promise<{ getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }> }> }>; destroy(): Promise<void> };
  };
  const task = pdfjs.getDocument({ data: pdf.slice(), verbosity: 0, isEvalSupported: false, useSystemFonts: false, disableFontFace: true });
  const list = await (await (await task.promise).getPage(1)).getOperatorList();
  await task.destroy();
  const O = pdfjs.OPS;
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  const out: [number, number, number, number][] = [];
  list.fnArray.forEach((fn, i) => {
    const args = list.argsArray[i];
    if (fn === O.save) stack.push(ctm);
    else if (fn === O.restore) ctm = stack.pop() ?? ctm;
    else if (fn === O.transform) ctm = mul(args as Matrix, ctm);
    else if (fn === O.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = args[0] as Matrix | null;
      if (m) ctm = mul([...m] as Matrix, ctm);
    } else if (fn === O.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
    else if (fn === O.constructPath) {
      const mm = args[2] as number[] | null;
      if (mm) {
        const xs = [mm[0], mm[2]].flatMap((x) => [mm[1], mm[3]].map((y) => ctm[0] * x + ctm[2] * y + ctm[4]));
        const ys = [mm[0], mm[2]].flatMap((x) => [mm[1], mm[3]].map((y) => ctm[1] * x + ctm[3] * y + ctm[5]));
        out.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      }
    }
  });
  return out;
}

describe('EPS figures through the whole route, on the engine', function () {
  this.timeout(900000);
  let host: EngineHost;
  let tmp = '';
  let packages: PackageContext | undefined;
  const results: Record<string, unknown> = {};

  before(async function () {
    const found = engineAssetPaths();
    if (!found) {
      this.skip(); // needs node scripts/stage-engine.mjs --data after the build
    }
    host = new EngineHost({
      modulePath: path.join(root, 'dist', 'engine-host.js'),
      execArgv: ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')],
      requestTimeoutMs: 120000,
    });
    await host.start();
    await host.init({ ...(found as EngineAssetPaths), env: { ...FIXED_DATES } });
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-epsfigures-'));
    packages = await testPackages();
  });

  after(async () => {
    await host?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    record('epsFigures', results);
    console.log(`      results: ${writeResults()}`);
  });

  let n = 0;
  /** A project with the figures in figs/ and a main file that measures each. */
  function project(engine: EngineName): { folder: string; main: string } {
    const folder = path.join(tmp, `doc${++n}`);
    mkdirSync(path.join(folder, 'figs'), { recursive: true });
    // A comment line of the engine's name, so each case starts with figures the host's cache does not hold.
    for (const [name] of FIGURES) {
      writeFileSync(path.join(folder, 'figs', `${name}.eps`), Buffer.concat([readFileSync(path.join(FIXTURES, `${name}.eps`)), Buffer.from(`% ${engine}\n`)]));
    }
    const main = [
      '\\documentclass{article}',
      '\\usepackage{graphicx}',
      '\\graphicspath{{figs/}}',
      MEASURE,
      '\\begin{document}',
      ...FIGURES.map(([name]) => `\\measure{${name}}{\\includegraphics{${name}.eps}}`),
      '\\end{document}',
      '',
    ].join('\n');
    writeFileSync(path.join(folder, 'main.tex'), main);
    return { folder, main };
  }

  async function prepare(folder: string, engine: EngineName, pass: 'quick' | 'full', text?: string, state?: CompileResult): Promise<PreparedCompile> {
    const prepared = await prepareCompile({
      fs: nodeFs(folder),
      mainRel: 'main.tex',
      engineSetting: engine,
      pass,
      packages,
      ...(text ? { overrides: new Map([['main.tex', new TextEncoder().encode(text)]]) } : {}),
      ...(pass === 'quick' ? { nextPass: LIVE } : {}),
    });
    if (state?.ok) {
      prepared.job.state = state.state;
    }
    return prepared;
  }

  async function untilWaiting(ms = 60000): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      const e = (await host.memory()).early ?? null;
      if (e?.state === 'waiting') {
        return;
      }
      assert.ok(Date.now() - t0 < ms, `the early run did not reach its wait (${JSON.stringify(e)})`);
      await sleep(20);
    }
  }

  /** Each figure at its bounding box's size, converted, with no placeholder and no missing font. */
  function checkFigures(name: string, r: CompileResult, prepared: PreparedCompile, status: 'converted' | 'cached'): void {
    assert.ok(r.ok, `${name}: ${r.error ?? ''}`);
    assert.deepEqual(r.figures?.map((f) => [f.source, f.status]), FIGURES.map(([f]) => [`figs/${f}.eps`, status]));
    const m = measures(r.log);
    for (const [f, w, h] of FIGURES) {
      near(m.get(f)?.[0], w * BP, `${name}: ${f}, its width`);
      near((m.get(f)?.[1] ?? 0) + (m.get(f)?.[2] ?? 0), h * BP, `${name}: ${f}, its height`);
    }
    for (const [source, notes] of Object.entries(notesOf(r))) {
      assert.ok(!notes.some((w) => /no font file|cannot be used/.test(w)), `${name}: ${source}: ${notes.join(' | ')}`);
    }
    const shown = withErrorHelp(diagnosticsFor(r, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    assert.ok(!shown.some((d) => d.severity === 'error' || (d.severity === 'warning' && d.source === 'liveMd2Tex')), `${name}: ${JSON.stringify(shown)}`);
    assert.ok(!shown.some((d) => /Shell escape feature is not enabled/.test(d.message)), `${name}: no epstopdf note`);
    assert.ok(!r.readFiles?.some((f) => /converted-to/.test(f)), `${name}: no generated file is watched`);
    assert.ok(FIGURES.every(([f]) => r.readFiles?.includes(`figs/${f}.eps`)), `${name}: the sources are read files: ${r.readFiles}`);
  }

  for (const engine of ['pdflatex', 'xelatex'] as const) {
    it(`${engine}: real EPS figures converted at their size, text from the core fonts; early start used; the cache keeps the notes`, async () => {
      const { folder, main } = project(engine);
      const cold = await host.compile((await prepare(folder, engine, 'full')).job);
      const coldPrepared = await prepare(folder, engine, 'full');
      checkFigures(`${engine} first compile`, cold, coldPrepared, 'converted');
      assert.match(cold.transcript, /converter thread started 1 times/);
      if (engine === 'pdflatex') {
        assert.match(cold.log, /Package epstopdf Info: Output file is already uptodate\./);
        assert.doesNotMatch(cold.log, /runsystem\(/);
      } else {
        assert.equal(coldPrepared.job.xetexEpsRule, true);
        assert.match(cold.log, /Graphic file \(type epspdf\)/);
        assert.doesNotMatch(cold.transcript, /rungs|Filtering file via command|Image format conversion/);
      }
      const coldNotes = notesOf(cold);
      results[`${engine}-notes`] = coldNotes;

      // A quick pass from the cache starts the early run; the next quick pass takes it.
      const first = await prepare(folder, engine, 'quick', main.replace('\\end{document}', 'first\n\\end{document}'), cold);
      const r1 = await host.compile(first.job);
      checkFigures(`${engine} quick pass`, r1, first, 'cached');
      assert.match(r1.transcript, /converter thread started 0 times/);
      assert.deepEqual(notesOf(r1), coldNotes, 'the same notes from the cache');
      await untilWaiting();
      await sleep(1100);
      const second = await prepare(folder, engine, 'quick', main.replace('\\end{document}', 'first second\n\\end{document}'), r1);
      const quick = await host.compile(second.job);
      checkFigures(`${engine} next quick pass`, quick, second, 'cached');
      assert.deepEqual(notesOf(quick), coldNotes);
      assert.equal(quick.early?.used, true, `the early run was not used (${quick.early?.reason})`);
      const { prepareNext: _drop, ...plain } = second.job;
      void _drop;
      const ref = await host.compile({ ...plain, id: second.job.id + 100000 } as CompileJob);
      assert.equal(sha(quick.pdf), sha(ref.pdf), "the PDF differs from a fresh worker's");
      assert.equal(maskDates(quick.log), maskDates(ref.log), "the log differs from a fresh worker's");
      results[engine] = { early: quick.early, figures: quick.figures };
    });
  }
  for (const engine of ['pdflatex', 'xelatex'] as const) {
    it(`${engine}: a figure whose box does not start at 0 0 lands where its twin at 0 0 does`, async () => {
      // The same 200 x 50 bp rectangle, its box at 0 0 and at 100 200, side by side on one baseline.
      const at = (x: number, y: number) => `%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: ${x} ${y} ${x + 200} ${y + 50}\n%%EndComments\n${x} ${y} 200 50 rectfill\nshowpage\n`;
      const folder = path.join(tmp, `doc${++n}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'zero.eps'), at(0, 0));
      writeFileSync(path.join(folder, 'offset.eps'), at(100, 200));
      writeFileSync(path.join(folder, 'main.tex'), '\\documentclass{article}\n\\usepackage{graphicx}\n\\pagestyle{empty}\n\\begin{document}\n\\noindent\\includegraphics{zero.eps}\\includegraphics{offset.eps}\n\\end{document}\n');
      const r = await host.compile((await prepare(folder, engine, 'full')).job);
      assert.ok(r.ok, r.error);
      // Converted now, or (the second engine) taken from the cache the first one filled.
      assert.ok(r.figures?.every((f) => f.status !== 'placeholder') && r.figures.length === 2, JSON.stringify(r.figures));
      const boxes = await pathBoxes(r.pdf as Uint8Array);
      results[`${engine}-origin`] = boxes;
      assert.equal(boxes.length, 2, JSON.stringify(boxes));
      const [a, b] = boxes;
      const close = (x: number, y: number, what: string) => assert.ok(Math.abs(x - y) < 0.02, `${what}: ${x} against ${y} (${JSON.stringify(boxes)})`);
      close(b[0] - a[0], 200, 'the second starts one width after the first');
      close(b[1], a[1], 'both on one baseline');
      close(b[3] - b[1], 50, 'its height');
    });
  }
});
