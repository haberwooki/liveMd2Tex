// PostScript pages (.ps) and gzipped EPS (.eps.gz, .ps.gz) through the whole route on the real engine
// (docs/DESIGN.md, "Figures"). The figures are made here: small programs, gzipped by the test with Node's zlib.
// - XeLaTeX: our graphics rule (src/engine-host/engine/xetexEps.ts) takes .ps, .eps.gz and .ps.gz, so each figure
//   is included at its %%BoundingBox's size with no placeholder and no Ghostscript call.
// - pdfLaTeX: pdftex.def has no rule for these, as on TeX Live, so a document declares one with epstopdf's
//   \epstopdfDeclareGraphicsRule (as the epstopdf package's manual shows); the converted PDF then has epstopdf's name
//   and is included. Without that rule TeX stops with "Unknown graphics extension", as on TeX Live, and the error
//   gets help that says what to add.
// The gzipped figures are named without their folder and found through \graphicspath: graphics.sty drops the folder
// of a name ending in ".gz" (it reads the name twice), on TeX Live as here.
// Jobs are made by the extension's own pipeline; dates are fixed.

import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gzipSync } from 'node:zlib';
import { diagnosticsFor, prepareCompile, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { EngineHost } from '../../src/extension/engineHostClient';
import type { CompileResult, EngineAssetPaths, EngineName } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { engineAssetPaths, record, testPackages, writeResults } from './support';

const BS = '\\';
const BP = 72.27 / 72;
const MEASURE = `${BS}newcommand${BS}measure[2]{${BS}setbox0=${BS}hbox{#2}${BS}typeout{RC-#1=${BS}the${BS}wd0,${BS}the${BS}ht0}${BS}par${BS}box0${BS}par}`;

/** A PostScript page of two pages: the first a filled box, the second a box far larger than the page. */
const PAGE_PS = [
  '%!PS-Adobe-3.0',
  '%%BoundingBox: 0 0 150 90',
  '%%Pages: 2',
  '%%EndComments',
  '%%Page: 1 1',
  '0 0 1 setrgbcolor 10 10 130 70 rectfill',
  '/Helvetica findfont 12 scalefont setfont 20 40 moveto (page one) show',
  'showpage',
  '%%Page: 2 2',
  '1 0 0 setrgbcolor -500 -500 2000 2000 rectfill',
  'showpage',
  '%%EOF',
  '',
].join('\n');

/** An EPS figure whose box does not start at 0 0. */
const PLOT_EPS = ['%!PS-Adobe-3.0 EPSF-3.0', '%%BoundingBox: 20 30 220 130', '%%EndComments', '0 0.5 0 setrgbcolor 20 30 200 100 rectfill', 'showpage', ''].join('\n');
/** A second PostScript page, gzipped. */
const SMALL_PS = ['%!PS-Adobe-3.0', '%%BoundingBox: 0 0 60 40', '%%EndComments', '0.5 setgray 0 0 60 40 rectfill', 'showpage', ''].join('\n');

/** The figures and their sizes in bp. */
const SIZES: Record<string, [number, number]> = { page: [150, 90], plot: [200, 100], small: [60, 40] };

function measures(log: string): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const m of log.matchAll(/RC-([\w-]+)=([\d.]+)pt,([\d.]+)pt/g)) {
    out.set(m[1], [Number(m[2]), Number(m[3])]);
  }
  return out;
}

const near = (actual: number | undefined, expected: number, what: string) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= 0.05, `${what}: ${actual} pt, expected ${expected} pt`);

describe('.ps and .eps.gz figures through the whole route, on the engine', function () {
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
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-figureformats-'));
    packages = await testPackages();
  });

  after(async () => {
    await host?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    record('figureFormats', results);
    console.log(`      results: ${writeResults()}`);
  });

  let n = 0;
  /** A project with the three figures in figs/ and a main file with `preamble` that measures each. */
  function project(engine: EngineName, preamble: string): string {
    const folder = path.join(tmp, `doc${++n}`);
    mkdirSync(path.join(folder, 'figs'), { recursive: true });
    // A comment of the engine's name and the case, so each case starts with figures the host's cache does not hold.
    const mark = `% ${engine} ${n}\n`;
    writeFileSync(path.join(folder, 'figs', 'page.ps'), PAGE_PS + mark);
    writeFileSync(path.join(folder, 'figs', 'plot.eps.gz'), gzipSync(Buffer.from(PLOT_EPS + mark)));
    writeFileSync(path.join(folder, 'figs', 'small.ps.gz'), gzipSync(Buffer.from(SMALL_PS + mark)));
    const main = [
      `${BS}documentclass{article}`,
      `${BS}usepackage{graphicx}`,
      `${BS}graphicspath{{figs/}}`,
      preamble,
      MEASURE,
      `${BS}begin{document}`,
      `${BS}measure{page}{${BS}includegraphics{figs/page.ps}}`,
      `${BS}measure{plot}{${BS}includegraphics{plot.eps.gz}}`,
      `${BS}measure{small}{${BS}includegraphics{small.ps.gz}}`,
      `${BS}end{document}`,
      '',
    ].join('\n');
    writeFileSync(path.join(folder, 'main.tex'), main);
    return folder;
  }

  async function prepare(folder: string, engine: EngineName): Promise<PreparedCompile> {
    return prepareCompile({ fs: nodeFs(folder), mainRel: 'main.tex', engineSetting: engine, pass: 'full', packages });
  }

  /** Each figure converted, at its %%BoundingBox's size, and nothing shown but notes. */
  function check(name: string, r: CompileResult, prepared: PreparedCompile): void {
    assert.ok(r.ok, `${name}: ${r.error ?? ''}\n${r.log.split('\n').filter((l) => /^!|:\d+: /.test(l)).join('\n')}`);
    assert.deepEqual(
      r.figures?.map((f) => [f.source, f.status]),
      [
        ['figs/page.ps', 'converted'],
        ['figs/plot.eps.gz', 'converted'],
        ['figs/small.ps.gz', 'converted'],
      ],
      JSON.stringify(r.figures),
    );
    const m = measures(r.log);
    for (const [f, [w, h]] of Object.entries(SIZES)) {
      near(m.get(f)?.[0], w * BP, `${name}: ${f}, its width`);
      near(m.get(f)?.[1], h * BP, `${name}: ${f}, its height`);
    }
    const shown = withErrorHelp(diagnosticsFor(r, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    assert.ok(!shown.some((d) => d.severity === 'error' || (d.severity === 'warning' && d.source === 'liveMd2Tex')), `${name}: ${JSON.stringify(shown)}`);
    assert.doesNotMatch(r.transcript, /rungs|Filtering file via command|Image format conversion/);
    assert.ok(['figs/page.ps', 'figs/plot.eps.gz', 'figs/small.ps.gz'].every((f) => r.readFiles?.includes(f)), `${name}: the sources are read files: ${r.readFiles}`);
    assert.ok(!r.readFiles?.some((f) => /converted-to/.test(f)), `${name}: no generated file is watched`);
    results[name] = { figures: r.figures, sizes: Object.fromEntries(m) };
  }

  it('xelatex: a .ps page, an .eps.gz and a .ps.gz figure are converted and included at their size', async () => {
    const folder = project('xelatex', '');
    const prepared = await prepare(folder, 'xelatex');
    assert.deepEqual(prepared.job.figures?.requests.map((r) => r.outputs), [['figs/page-ps-converted-to.pdf'], ['figs/plot-eps.gz-converted-to.pdf'], ['figs/small-ps.gz-converted-to.pdf']]);
    assert.equal(prepared.job.xetexEpsRule, true);
    const r = await host.compile(prepared.job);
    check('xelatex', r, prepared);
    assert.match(r.log, /Graphic file \(type epspdf\)/);
    const notes = r.figures?.find((f) => f.source === 'figs/page.ps')?.warnings?.map((w) => w.message) ?? [];
    assert.ok(notes.some((m) => /has 2 pages; the figure is the first/.test(m)), JSON.stringify(notes));
  });

  it("pdflatex: with epstopdf's rules for them declared, the same figures are converted and included at their size", async () => {
    const rules = [
      `${BS}usepackage{epstopdf}`,
      `${BS}epstopdfDeclareGraphicsRule{.ps}{pdf}{.pdf}{ps2pdf -dEPSCrop #1 ${BS}OutputFile}`,
      `${BS}epstopdfDeclareGraphicsRule{.eps.gz}{pdf}{.pdf}{gzip -dc #1 | epstopdf --filter --outfile=${BS}OutputFile}`,
      `${BS}epstopdfDeclareGraphicsRule{.ps.gz}{pdf}{.pdf}{gzip -dc #1 | epstopdf --filter --outfile=${BS}OutputFile}`,
    ].join('\n');
    const folder = project('pdflatex', rules);
    const prepared = await prepare(folder, 'pdflatex');
    assert.deepEqual(prepared.job.figures?.requests.map((r) => r.outputs), [['figs/page-ps-converted-to.pdf'], ['figs/plot-eps.gz-converted-to.pdf'], ['figs/small-ps.gz-converted-to.pdf']]);
    const r = await host.compile(prepared.job);
    check('pdflatex', r, prepared);
    assert.match(r.log, /Package epstopdf Info: Output file is already uptodate\./);
  });

  it('pdflatex: without a rule, TeX stops on the extension as on TeX Live, nothing is converted, and the error says what to add', async () => {
    const folder = project('pdflatex', '');
    const prepared = await prepare(folder, 'pdflatex');
    assert.equal(prepared.job.figures, undefined);
    const r = await host.compile(prepared.job);
    assert.match(r.log, /Unknown graphics extension: \.ps\b/);
    assert.match(r.log, /Unknown graphics extension: \.eps\.gz\b/);
    const shown = withErrorHelp(diagnosticsFor(r, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    const unknown = shown.filter((d) => /Unknown graphics extension/.test(d.message));
    assert.ok(unknown.length >= 2, JSON.stringify(shown));
    for (const d of unknown) {
      assert.match(d.help?.help ?? '', /epstopdfDeclareGraphicsRule/, JSON.stringify(d));
    }
    results['pdflatex-no-rule'] = unknown.map((d) => [d.line, d.message]);
  });
});
