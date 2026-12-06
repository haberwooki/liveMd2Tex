// Converted SVG figures through svg.sty on the real engine (docs/DESIGN.md, "Figures"), and .eps figures under XeLaTeX
// through our graphics rule. svg.sty's options that touch the figure (width, height, scale, distort, angle, pretex,
// apptex) each place it at the size svg.sty gives; the default mode sets the SVG's text with LaTeX (real text in the
// PDF, in the document's font and size), inkscapelatex=false draws it as outlines from the core data's fonts; an
// image beside the SVG is drawn and is among the files read. Under XeLaTeX an .eps figure gets its placeholder through
// the rule, and an SVG works as under pdfLaTeX. Jobs are made by the extension's own pipeline; dates are fixed.
// Both of svg.sty's modes are also tested in one document and on one cached figure.

import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { diagnosticsFor, prepareCompile, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { EngineHost } from '../../src/extension/engineHostClient';
import type { CompileResult, EngineAssetPaths, EngineName } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { makePng } from '../unit/figures/svg/svgTestKit';
import { engineAssetPaths, needAddOn, record, testPackages, writeResults } from './support';

/** 200 x 100 bp, filled to its edges (so svg.sty's drawing area is the whole page), with one label. */
const LABELLED =
  '<svg xmlns="http://www.w3.org/2000/svg" width="200pt" height="100pt" viewBox="0 0 200 100"><rect width="200" height="100" fill="#dde"/><text x="20" y="60" font-family="Helvetica" font-size="20" fill="#00f">Label</text></svg>\n';
const EPS = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 144 72\n%%EndComments\nnewpath 0 0 moveto 144 72 lineto stroke\nshowpage\n';
/** Measures what #2 typesets, in the log: "RC-#1=<width>,<height>,<depth>". */
const MEASURE = '\\newcommand\\measure[2]{\\setbox0=\\hbox{#2}\\typeout{RC-#1=\\the\\wd0,\\the\\ht0,\\the\\dp0}\\par\\box0\\par}\n';

interface TextItem {
  str: string;
  transform: number[];
}

/** The PDF's text items with their font size (the text matrix's vertical scale), as pdf.js reads them. */
async function textItems(pdf: Uint8Array): Promise<{ str: string; size: number }[]> {
  const build = path.join(root, 'node_modules', 'pdfjs-dist', 'legacy', 'build');
  const pdfjs = (await import(pathToFileURL(path.join(build, 'pdf.mjs')).href)) as {
    getDocument(src: Record<string, unknown>): { promise: Promise<{ numPages: number; getPage(n: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }> }>; destroy(): Promise<void> };
  };
  const task = pdfjs.getDocument({ data: pdf.slice(), verbosity: 0, isEvalSupported: false, useSystemFonts: false, disableFontFace: true });
  const doc = await task.promise;
  const out: { str: string; size: number }[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    for (const item of (await (await doc.getPage(p)).getTextContent()).items as TextItem[]) {
      if (typeof item.str === 'string' && item.str.trim() !== '') {
        out.push({ str: item.str, size: Math.round(Math.hypot(item.transform[2], item.transform[3]) * 100) / 100 });
      }
    }
  }
  await task.destroy();
  return out;
}

/** Every Flate stream of a PDF, inflated, as text (the figure's content streams pdfTeX copied in). */
function inflatedStreams(pdf: Uint8Array): string[] {
  const text = Buffer.from(pdf).toString('latin1');
  const out: string[] = [];
  for (const m of text.matchAll(/\/FlateDecode[^>]*>>\s*stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = text.indexOf('endstream', start);
    try {
      out.push(inflateSync(Buffer.from(pdf.subarray(start, end))).toString('latin1'));
    } catch {
      // not a whole zlib stream (an object stream's tail, an image): skipped
    }
  }
  return out;
}

/** The sizes \measure wrote, by name, in points. */
function measures(log: string): Map<string, [number, number, number]> {
  const out = new Map<string, [number, number, number]>();
  for (const m of log.matchAll(/RC-([\w-]+)=([\d.]+)pt,([\d.]+)pt,([\d.]+)pt/g)) {
    out.set(m[1], [Number(m[2]), Number(m[3]), Number(m[4])]);
  }
  return out;
}

const near = (actual: number | undefined, expected: number, what: string, tol = 0.05) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tol, `${what}: ${actual} pt, expected ${expected} pt`);

describe('SVG figures through svg.sty, and .eps under XeLaTeX, on the engine', function () {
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
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-svgfigures-'));
    packages = await testPackages();
  });

  after(async () => {
    await host?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    record('svgFigures', results);
    console.log(`      results: ${writeResults()}`);
  });

  let n = 0;
  function project(files: Record<string, string | Uint8Array>): string {
    const folder = path.join(tmp, `doc${++n}`);
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      writeFileSync(path.join(folder, name), data);
    }
    return folder;
  }

  async function compile(folder: string, engine: EngineName = 'pdflatex'): Promise<{ r: CompileResult; prepared: PreparedCompile }> {
    const prepared = await prepareCompile({ fs: nodeFs(folder), mainRel: 'main.tex', engineSetting: engine, pass: 'full', packages });
    const r = await host.compile(prepared.job);
    return { r, prepared };
  }

  it("svg.sty's options place a converted figure at the size svg.sty gives: width, height, scale, distort, angle", async function () {
    await needAddOn(this);
    const main = [
      '\\documentclass{article}',
      '\\usepackage{svg}',
      MEASURE,
      '\\begin{document}',
      '\\measure{natural}{\\includesvg{fig}}',
      '\\measure{width}{\\includesvg[width=3cm]{fig}}',
      '\\measure{height}{\\includesvg[height=2cm]{fig}}',
      '\\measure{scale}{\\includesvg[scale=0.5]{fig}}',
      '\\measure{keep}{\\includesvg[width=3cm,height=3cm]{fig}}',
      '\\measure{distort}{\\includesvg[width=3cm,height=3cm,distort]{fig}}',
      '\\measure{angle}{\\includesvg[angle=90]{fig}}',
      '\\end{document}',
      '',
    ].join('\n');
    const { r, prepared } = await compile(project({ 'main.tex': main, 'fig.svg': LABELLED }));
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.figures?.map((f) => [f.source, f.status]), [['fig.svg', 'converted']]);
    assert.doesNotMatch(r.log, /Package svg Warning|is missing|runsystem/);
    const m = measures(r.log);
    results.options = Object.fromEntries(m);
    const W = 200.75; // 200 bp
    const H = 100.375;
    const cm3 = 85.35826;
    near(m.get('natural')?.[0], W, 'natural width');
    near(m.get('natural')?.[1], H, 'natural height');
    near(m.get('width')?.[0], cm3, 'width=3cm');
    near(m.get('width')?.[1], cm3 / 2, 'width=3cm, its height');
    near(m.get('height')?.[1], 56.90552, 'height=2cm');
    near(m.get('height')?.[0], 2 * 56.90552, 'height=2cm, its width');
    near(m.get('scale')?.[0], W / 2, 'scale=0.5');
    near(m.get('scale')?.[1], H / 2, 'scale=0.5, its height');
    near(m.get('keep')?.[0], cm3, 'width and height: the aspect ratio kept');
    near(m.get('keep')?.[1], cm3 / 2, 'width and height: the aspect ratio kept, its height');
    near(m.get('distort')?.[0], cm3, 'distort');
    near(m.get('distort')?.[1], cm3, 'distort, its height');
    near(m.get('angle')?.[0], H, 'angle=90: the width is the height');
    near((m.get('angle')?.[1] ?? 0) + (m.get('angle')?.[2] ?? 0), W, 'angle=90: the height is the width');
    // The label is real text in the PDF, once for each \includesvg, in the document's size (10 pt is 9.96 bp). With
    // distort, svg.sty stretches the whole picture, its text too: twice as high here.
    const labels = (await textItems(r.pdf as Uint8Array)).filter((t) => t.str.includes('Label')).map((t) => t.size);
    assert.equal(labels.length, 7, JSON.stringify(labels));
    for (const [i, size] of labels.entries()) {
      near(size, i === 5 ? 19.93 : 9.96, `the label's size in figure ${i + 1}`);
    }
    // As the Problems panel gets them: no error and no warning (the shell-escape notes svg.sty brings are left out).
    const shown = withErrorHelp(diagnosticsFor(r, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    assert.ok(!shown.some((d) => d.severity === 'error' || d.severity === 'warning'), JSON.stringify(shown));
    results.optionsNotes = shown.map((d) => `${d.severity}: ${d.message}`);
  });

  it('pretex and apptex run around the figure; pretex sets the size of its text', async function () {
    await needAddOn(this);
    const main = [
      '\\documentclass{article}',
      '\\usepackage{svg}',
      '\\begin{document}',
      '\\includesvg[pretex=\\typeout{RC-PRETEX}\\small,apptex=\\typeout{RC-APPTEX}]{fig}',
      '',
      '\\includesvg[pretex=\\Large]{fig}',
      '\\end{document}',
      '',
    ].join('\n');
    const { r } = await compile(project({ 'main.tex': main, 'fig.svg': LABELLED }));
    assert.ok(r.ok, r.error);
    assert.match(r.log, /RC-PRETEX[\s\S]*fig_svg-tex\.pdf_tex[\s\S]*RC-APPTEX/, 'pretex before the figure, apptex after it');
    const sizes = (await textItems(r.pdf as Uint8Array)).filter((t) => t.str.includes('Label')).map((t) => t.size);
    results.pretex = sizes;
    assert.equal(sizes.length, 2);
    near(sizes[0], 8.97, '\\small (9 pt) label, in bp');
    near(sizes[1], 14.35, '\\Large (14.4 pt) label, in bp');
  });

  it('inkscapelatex=false: the text drawn from the core fonts; the notes stay with the cached figure, and its font note only where TeX read that drawing', async function () {
    await needAddOn(this);
    // Bytes of its own (no other test converts them first), a filter for a note in both modes, a green label.
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="200pt" height="100pt" viewBox="0 0 200 100"><filter id="blur"/><rect width="200" height="100" fill="#dde" filter="url(#blur)"/><text x="20" y="60" font-family="Helvetica" font-size="20" fill="#0f0">Raw</text></svg>\n';
    const doc = (options: string) =>
      ['\\documentclass{article}', '\\usepackage{svg}', MEASURE, '\\begin{document}', `\\measure{fig}{\\includesvg${options}{fig}}`, '\\end{document}', ''].join('\n');
    const folder = project({ 'main.tex': doc('[inkscapelatex=false]'), 'fig.svg': svg });
    const notesOf = (r: CompileResult) => (r.figures?.[0].warnings ?? []).map((w) => w.message);

    const first = await compile(folder);
    assert.ok(first.r.ok, first.r.error);
    assert.deepEqual(first.r.figures?.map((f) => f.status), ['converted']);
    assert.match(first.r.log, /<\.\/svg-inkscape\/fig_svg-raw\.pdf, id=\d+/, 'the PDF for inkscapelatex=false is used');
    assert.doesNotMatch(first.r.log, /fig_svg-tex\.pdf_tex|Package svg Warning|is missing/);
    near(measures(first.r.log).get('fig')?.[0], 200.75, 'the drawing area (the whole page here)');
    const notes = notesOf(first.r);
    results.rawNotes = notes;
    assert.ok(notes.some((n) => /filters .* are not drawn/.test(n)), notes.join(' | '));
    assert.ok(notes.some((n) => /^with inkscapelatex=false: the font "Helvetica" is not available; its text is drawn with TeXGyreHeros$/.test(n)), notes.join(' | '));
    assert.ok(!notes.some((n) => /no font was supplied|cannot be used|cannot be drawn|is not in TeXGyre/.test(n)), notes.join(' | '));
    // The label is outlines, not text: a path filled in its colour, in one of the PDF's streams.
    assert.equal((await textItems(first.r.pdf as Uint8Array)).filter((t) => t.str.includes('Raw')).length, 0);
    assert.ok(inflatedStreams(first.r.pdf as Uint8Array).some((c) => /0 1 0 rg [^Q]* f\b/.test(c)), 'a filled path in the label\'s colour');

    // The next compile takes the figure from the cache, with the same notes.
    const again = await compile(folder);
    assert.deepEqual(again.r.figures?.map((f) => f.status), ['cached']);
    assert.deepEqual(notesOf(again.r), notes);

    // The default mode on the same figure (cached): the filter note, but no note about the other mode's fonts.
    writeFileSync(path.join(folder, 'main.tex'), doc(''));
    const tex = await compile(folder);
    assert.ok(tex.r.ok, tex.r.error);
    assert.deepEqual(tex.r.figures?.map((f) => f.status), ['cached']);
    assert.match(tex.r.log, /\(\.\/svg-inkscape\/fig_svg-tex\.pdf_tex/);
    assert.deepEqual(notesOf(tex.r), notes.filter((n) => !n.startsWith('with inkscapelatex=false')));
    assert.equal((await textItems(tex.r.pdf as Uint8Array)).filter((t) => t.str.includes('Raw')).length, 1);
    assert.ok(!diagnosticsFor(tex.r, tex.prepared).some((d) => d.severity === 'error'));
  });

  it("both of svg.sty's modes in one document: the .pdf_tex for one include, the PDF with outlines for the other", async function () {
    await needAddOn(this);
    const svg = LABELLED.replace('Label', 'Both').replace('#00f', '#f00');
    const main = [
      '\\documentclass{article}',
      '\\usepackage{svg}',
      MEASURE,
      '\\begin{document}',
      '\\measure{raw}{\\includesvg[inkscapelatex=false]{fig}}',
      '\\measure{tex}{\\includesvg{fig}}',
      '\\end{document}',
      '',
    ].join('\n');
    const { r, prepared } = await compile(project({ 'main.tex': main, 'fig.svg': svg }));
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.figures?.map((f) => f.status), ['converted']);
    assert.match(r.log, /<\.\/svg-inkscape\/fig_svg-raw\.pdf, id=\d+/);
    assert.match(r.log, /\(\.\/svg-inkscape\/fig_svg-tex\.pdf_tex/);
    assert.doesNotMatch(r.log, /Package svg Warning|is missing/);
    const m = measures(r.log);
    near(m.get('raw')?.[0], 200.75, 'the PDF for inkscapelatex=false');
    near(m.get('tex')?.[0], 200.75, 'the default mode');
    // The label is text once (the default mode) and outlines once (a fill in its red).
    assert.equal((await textItems(r.pdf as Uint8Array)).filter((t) => t.str.includes('Both')).length, 1);
    assert.ok(inflatedStreams(r.pdf as Uint8Array).some((c) => /1 0 0 rg [^Q]* f\b/.test(c)), "a filled path in the label's colour");
    // TeX read the raw PDF here, so its font note is shown.
    assert.ok((r.figures?.[0].warnings ?? []).some((w) => /^with inkscapelatex=false: .*TeXGyreHeros/.test(w.message)));
    assert.ok(!diagnosticsFor(r, prepared).some((d) => d.severity === 'error'));
  });

  it('an image beside the SVG is drawn, read from the project only, and is among the files read', async function () {
    await needAddOn(this);
    const png = makePng({ width: 2, height: 1, colorType: 2, depth: 8, samples: [[255, 0, 0, 0, 0, 255]] });
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100pt" height="50pt"><image xlink:href="img/dot.png" width="100" height="50" preserveAspectRatio="none"/><image href="../outside.png" width="10" height="10"/></svg>\n';
    const main = '\\documentclass{article}\n\\usepackage{svg}\n\\begin{document}\n\\includesvg{figs/pic}\n\\end{document}\n';
    const folder = project({ 'main.tex': main, 'figs/pic.svg': svg, 'figs/img/dot.png': png });
    writeFileSync(path.join(tmp, 'outside.png'), png);
    const { r, prepared } = await compile(folder);
    assert.ok(r.ok, r.error);
    assert.deepEqual(prepared.job.figures?.requests[0].uses, ['figs/img/dot.png']);
    assert.deepEqual(r.figures?.map((f) => f.status), ['converted']);
    const notes = (r.figures?.[0].warnings ?? []).map((w) => w.message);
    assert.ok(notes.some((w) => /the image file "\.\.\/outside\.png" is not available/.test(w)), notes.join(' | '));
    assert.ok(!notes.some((w) => /img\/dot\.png/.test(w)), notes.join(' | '));
    assert.ok(r.readFiles?.includes('figs/img/dot.png'), `the image is a read file: ${r.readFiles}`);
    assert.match(Buffer.from(r.pdf as Uint8Array).toString('latin1'), /\/Subtype\s*\/Image/);
  });

  it('XeLaTeX: an .eps figure is converted and included through our graphics rule, at its size, with no Ghostscript call; an SVG works too', async function () {
    await needAddOn(this);
    const main = [
      '\\documentclass{article}',
      '\\usepackage{graphicx}',
      '\\usepackage{svg}',
      MEASURE,
      '\\begin{document}',
      '\\measure{eps}{\\includegraphics{fig.eps}}',
      '\\measure{noext}{\\includegraphics{other}}',
      '\\measure{svg}{\\includesvg{pic}}',
      '\\end{document}',
      '',
    ].join('\n');
    const { r, prepared } = await compile(project({ 'main.tex': main, 'fig.eps': EPS, 'other.eps': EPS.replace('144 72', '30 60'), 'pic.svg': LABELLED }), 'xelatex');
    assert.equal(prepared.job.engine, 'xelatex');
    assert.equal(prepared.job.xetexEpsRule, true, 'the rule is set for the figures the worker writes');
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.figures?.map((f) => [f.source, f.status]), [['fig.eps', 'converted'], ['other.eps', 'converted'], ['pic.svg', 'converted']]);
    const m = measures(r.log);
    results.xetex = Object.fromEntries(m);
    near(m.get('eps')?.[0], 144.54, 'the figure has the bounding box');
    near(m.get('eps')?.[1], 72.27, 'the figure has the bounding box, its height');
    near(m.get('noext')?.[0], 30.11, 'a name without extension');
    near(m.get('svg')?.[0], 200.75, 'the SVG under XeLaTeX');
    assert.match(r.log, /Graphic file \(type epspdf\)/);
    assert.doesNotMatch(r.transcript, /rungs|Filtering file via command|Image format conversion/);
    assert.ok(r.readFiles?.includes('fig.eps') && !r.readFiles.some((f) => /converted-to/.test(f)), `${r.readFiles}`);
    const labels = (await textItems(r.pdf as Uint8Array)).filter((t) => t.str.includes('Label'));
    assert.equal(labels.length, 1, 'the SVG label is text under XeLaTeX too');
    // No error and no warning of ours (transparent.sty's note that pdfTeX is not in PDF mode is XeTeX's own).
    const shown = withErrorHelp(diagnosticsFor(r, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    assert.ok(!shown.some((d) => d.severity === 'error' || (d.severity === 'warning' && d.source === 'liveMd2Tex')), JSON.stringify(shown));
  });
});
