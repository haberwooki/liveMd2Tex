// The figure route before TeX (docs/DESIGN.md, "Figures"), without the engine: the output names TeX Live's packages
// look for, the placeholder and its size, the svg.sty LaTeX file, the worker's figure step with a stand-in converter,
// the engine host's cache, the converter thread's client (with a stand-in thread, and the real bundle when built), the
// early start's file lists, the scan that finds the figures, and the pipeline's job field.
// The cache's "too slow" set is marked only after a figure's whole quick-pass time.

import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { diagnosticsFor, prepareCompile } from '../../src/extension/compile/pipeline';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { scanEpstopdfRules, scanGraphicsPaths, scanReferences } from '../../src/extension/project/confine';
import { figureCandidates, figureDiagnostics, onFigureLine, resolveFigure, withUsersOutputs } from '../../src/extension/project/figures';
import { EngineCore, type LoadedEngine } from '../../src/engine-host/engine/core';
import { FigureCache } from '../../src/engine-host/engine/figureCache';
import { DEFAULT_SIZE, epsBoundingBox, figureSize, placeholderPdf, svgPdfTex, svgSize } from '../../src/engine-host/engine/figurePlaceholder';
import { runFigures } from '../../src/engine-host/engine/figureStep';
import { FigureThread, type FigureConverter, type ThreadAnswer } from '../../src/engine-host/engine/figureThread';
import { jobFileMap, mountedFiles, pathList, runFields } from '../../src/engine-host/engine/nextPass';
import type { CompileJob, CompileResult, FigureOutcome, FigureRequest, ProjectFile } from '../../src/shared/engineJobs';
import { epsOutput, figureKind, FULL_LIMITS, figureLimits, postScriptExtension, figureOutputs, MAX_FIGURE_REQUESTS, QUICK_LIMITS, svgOutputs } from '../../src/shared/figureFiles';
import type { Converter } from '../../src/shared/figures/displayList';
import { convertFigure } from '../../src/engine-host/figures/convertOne';
import { register } from '../../src/engine-host/figures/registry';
import { epsConverter } from '../../src/shared/figures/eps';
import { pdfProblem } from '../../src/shared/pdfCheck';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { pageOf, readPdf } from '../support/pdfStructure';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const EPS = enc('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 10 20 154 92\n%%EndComments\nshowpage\n');
const SVG = enc('<svg xmlns="http://www.w3.org/2000/svg" width="200pt" height="100pt"><rect/></svg>');

const epsRequest: FigureRequest = { source: 'figs/a.eps', kind: 'eps', outputs: ['figs/a-eps-converted-to.pdf'] };
const svgRequest: FigureRequest = { source: 'b.svg', kind: 'svg', outputs: ['svg-inkscape/b_svg-tex.pdf', 'svg-inkscape/b_svg-tex.pdf_tex', 'svg-inkscape/b_svg-raw.pdf'] };

let nextId = 1;
function job(requests: FigureRequest[], extra: Partial<CompileJob> = {}, files: ProjectFile[] = [{ path: 'figs/a.eps', data: EPS }, { path: 'b.svg', data: SVG }]): CompileJob {
  return { id: nextId++, main: 'main.tex', files: [{ path: 'main.tex', data: enc('\\documentclass{article}') }, ...files], engine: 'pdflatex', bibtex: 'never', maxPasses: 1, synctex: false, figures: { requests }, ...extra };
}

/** A converter that answers from a table of source text, and records what it was asked. */
function fakeConverter(answers: (source: string, text: string, timeMs: number) => ThreadAnswer): FigureConverter & { asked: string[]; closed: number } {
  const c = {
    asked: [] as string[],
    closed: 0,
    convert(_kind: string, source: string, bytes: Uint8Array, timeMs: number) {
      c.asked.push(source);
      return answers(source, dec(bytes), timeMs);
    },
    close() {
      c.closed++;
    },
  };
  return c as FigureConverter & { asked: string[]; closed: number };
}

const okAnswer = (width = 50, height = 25): ThreadAnswer => ({ seq: 1, ok: true, pdf: enc('%PDF-converted'), width, height, warnings: [] });

describe('figures: output names and limits', () => {
  it('epstopdf names the PDF beside the .eps, with the extension in its suffix', () => {
    assert.equal(epsOutput('figs/a.eps'), 'figs/a-eps-converted-to.pdf');
    assert.equal(epsOutput('a.EPS'), 'a-EPS-converted-to.pdf');
    // A PostScript page and gzipped figures: epstopdf's \SourceExt is the whole extension graphics.sty read.
    assert.equal(epsOutput('figs/a.ps'), 'figs/a-ps-converted-to.pdf');
    assert.equal(epsOutput('a.PS'), 'a-PS-converted-to.pdf');
    assert.equal(epsOutput('g/a.eps.gz'), 'g/a-eps.gz-converted-to.pdf');
    assert.equal(epsOutput('a.ps.gz'), 'a-ps.gz-converted-to.pdf');
    assert.equal(postScriptExtension('a.EPS.gz'), null, 'graphics.sty reads only a lowercase .gz with the extension before it');
    assert.equal(postScriptExtension('a.eps'), '.eps');
    assert.equal(figureKind('x/a.ps.gz'), 'eps');
    assert.equal(figureKind('a.pdf'), null);
  });

  it("svg.sty's outputs are in svg-inkscape/ under the main file's folder, named by the file name alone", () => {
    assert.deepEqual(svgOutputs('figs/b.svg', 'main.tex'), ['svg-inkscape/b_svg-tex.pdf', 'svg-inkscape/b_svg-tex.pdf_tex', 'svg-inkscape/b_svg-raw.pdf']);
    assert.deepEqual(svgOutputs('b.svg', 'paper/main.tex'), ['paper/svg-inkscape/b_svg-tex.pdf', 'paper/svg-inkscape/b_svg-tex.pdf_tex', 'paper/svg-inkscape/b_svg-raw.pdf']);
    assert.deepEqual(figureOutputs('eps', 'x/y.eps', 'main.tex'), ['x/y-eps-converted-to.pdf']);
  });

  it('a quick pass gets 300 ms per figure and 2 s in all; a full pass 10 s per figure', () => {
    assert.deepEqual(figureLimits({ maxPasses: 1, bibtex: 'never' }), QUICK_LIMITS);
    assert.deepEqual(QUICK_LIMITS, { perFigureMs: 300, totalMs: 2000 });
    assert.deepEqual(figureLimits({ maxPasses: 4, bibtex: 'auto' }), FULL_LIMITS);
    assert.equal(FULL_LIMITS.perFigureMs, 10000);
  });
});

describe('figures: placeholder and size', () => {
  it("reads an EPS file's %%BoundingBox, also at the end and after a DOS binary header", () => {
    assert.deepEqual(epsBoundingBox(EPS), [10, 20, 154, 92]);
    const atend = enc(`%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: (atend)\n${'% filler\n'.repeat(10000)}%%Trailer\n%%BoundingBox: 0 0 30 40\n`);
    assert.deepEqual(epsBoundingBox(atend), [0, 0, 30, 40]);
    const ps = enc('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 7 8\n');
    const dos = new Uint8Array(30 + ps.length);
    dos.set([0xc5, 0xd0, 0xd3, 0xc6]);
    new DataView(dos.buffer).setUint32(4, 30, true);
    new DataView(dos.buffer).setUint32(8, ps.length, true);
    dos.set(ps, 30);
    assert.deepEqual(epsBoundingBox(dos), [0, 0, 7, 8]);
    assert.equal(epsBoundingBox(enc('no box here')), null);
  });

  it("reads a gzipped figure's %%BoundingBox from its first bytes only, even for a file that inflates hugely", () => {
    assert.deepEqual(epsBoundingBox(new Uint8Array(zlib.gzipSync(EPS))), [10, 20, 154, 92]);
    assert.deepEqual(figureSize('eps', new Uint8Array(zlib.gzipSync(EPS))), { width: 144, height: 72 });
    const bomb = new Uint8Array(zlib.gzipSync(Buffer.concat([Buffer.from('%!PS\n%'), Buffer.alloc(100 << 20, 0x30)])));
    const t0 = performance.now();
    assert.deepEqual(figureSize('eps', bomb), DEFAULT_SIZE);
    assert.ok(performance.now() - t0 < 500);
    assert.deepEqual(figureSize('eps', new Uint8Array([0x1f, 0x8b, 8, 0])), DEFAULT_SIZE, 'a broken file');
  });

  it("reads an SVG file's size: width and height with units, else the viewBox in px (96 px = 72 points)", () => {
    assert.deepEqual(svgSize(SVG), { width: 200, height: 100 });
    assert.deepEqual(svgSize(enc('<?xml version="1.0"?><!-- <svg width="1"> --><svg viewBox="0 0 96 48">')), { width: 72, height: 36 });
    assert.deepEqual(svgSize(enc("<svg width='1in' height='25.4mm'>")), { width: 72, height: 72 });
    assert.deepEqual(svgSize(enc('<svg width="100%" height="100%" viewBox="0,0,40,20">')), { width: 30, height: 15 });
    assert.deepEqual(svgSize(enc('<svg width="40px" viewBox="0 0 20 10">')), { width: 30, height: 15 });
    assert.equal(svgSize(enc('<html>')), null);
    assert.deepEqual(figureSize('svg', enc('<svg width="0.001pt" height="1pt">')), DEFAULT_SIZE);
    assert.deepEqual(figureSize('eps', null), DEFAULT_SIZE);
  });

  it('the placeholder is a whole one-page PDF of the figure size, the same bytes each time, with no page group', () => {
    const pdf = placeholderPdf({ width: 144, height: 72.5 });
    assert.equal(pdfProblem(pdf), null);
    const read = readPdf(pdf);
    const page = pageOf(read);
    assert.equal(read.version, '1.4');
    assert.deepEqual(page.mediaBox, [0, 0, 144, 72.5]);
    assert.match(page.content, /^q 0.93 g 0 0 144 72.5 re f Q$/m);
    assert.doesNotMatch(Buffer.from(pdf).toString('latin1'), /\/Group|\/ID|Date/);
    assert.ok(Buffer.from(pdf).equals(Buffer.from(placeholderPdf({ width: 144, height: 72.5 }))));
  });

  it("svg.sty's LaTeX file: a picture of width 1, the PDF placed with only width and page, and no font size", () => {
    const tex = svgPdfTex('b_svg-tex.pdf', { width: 200, height: 100 }, 'b.svg');
    assert.match(tex, /\\setlength\{\\unitlength\}\{200bp\}/);
    assert.match(tex, /\\begin\{picture\}\(1,0.5\)/);
    assert.match(tex, /\\put\(0,0\)\{\\includegraphics\[width=\\unitlength,page=1\]\{b_svg-tex\.pdf\}\}/);
    assert.doesNotMatch(tex, /fontsize|selectfont|\\small|\\large/i);
  });
});

describe('figures: the step before TeX', () => {
  const written = () => {
    const files = new Map<string, Uint8Array>();
    return { files, writes: { write: (p: string, d: Uint8Array) => files.set(p, d) } };
  };

  it('converts what the cache did not give, writes the outputs (and for an SVG its LaTeX file), and closes the converter', () => {
    const w = written();
    const converter = fakeConverter(() => okAnswer(200, 100));
    const outcomes = runFigures(job([epsRequest, svgRequest]), { converter: () => converter, writes: w.writes });
    assert.deepEqual(outcomes.map((o) => [o.source, o.status]), [['figs/a.eps', 'converted'], ['b.svg', 'converted']]);
    assert.deepEqual([...w.files.keys()], ['figs/a-eps-converted-to.pdf', 'svg-inkscape/b_svg-tex.pdf', 'svg-inkscape/b_svg-tex.pdf_tex', 'svg-inkscape/b_svg-raw.pdf']);
    assert.match(dec(w.files.get('svg-inkscape/b_svg-tex.pdf_tex') as Uint8Array), /\\begin\{picture\}\(1,0.5\)/);
    assert.deepEqual(outcomes[1].outputs?.map((f) => f.path), svgRequest.outputs);
    assert.equal(converter.closed, 1);
  });

  it('starts no converter when the cache had every figure, and writes nothing', () => {
    const w = written();
    let made = 0;
    const ready = [{ path: 'figs/a-eps-converted-to.pdf', data: enc('x') }];
    const outcomes = runFigures(job([epsRequest], { figures: { requests: [epsRequest], ready } }), {
      converter: () => {
        made++;
        return fakeConverter(() => okAnswer());
      },
      writes: w.writes,
    });
    assert.deepEqual(outcomes.map((o) => o.status), ['cached']);
    assert.equal(made, 0);
    assert.equal(w.files.size, 0);
  });

  it('a failure the cache knows, a cache-only pass, a missing source and an oversized one get a placeholder without converting', () => {
    const w = written();
    const converter = fakeConverter(() => okAnswer());
    const big: FigureRequest = { source: 'big.svg', kind: 'svg', outputs: svgOutputs('big.svg', 'main.tex') };
    const gone: FigureRequest = { source: 'gone.eps', kind: 'eps', outputs: [epsOutput('gone.eps')] };
    const j = job([epsRequest, gone, big], {}, [{ path: 'figs/a.eps', data: EPS }, { path: 'big.svg', data: new Uint8Array(20 * 1024 * 1024 + 1) }]);
    j.figures = { ...j.figures, requests: j.figures?.requests ?? [], failed: { 'figs/a.eps': { message: 'it uses the operator `foo`', line: 3 } } };
    const outcomes = runFigures(j, { converter: () => converter, writes: w.writes });
    assert.deepEqual(outcomes.map((o) => [o.status, o.failure?.message, o.failure?.limit ?? false]), [
      ['placeholder', 'it uses the operator `foo`', false],
      ['placeholder', 'the file is not in the project', false],
      ['placeholder', 'the file is larger than 20 MB, the most this extension converts', false],
    ]);
    assert.deepEqual(converter.asked, []);
    // The placeholder has the figure's own size (the EPS box is 144 × 72).
    assert.deepEqual(pageOf(readPdf(w.files.get('figs/a-eps-converted-to.pdf') as Uint8Array)).mediaBox, [0, 0, 144, 72]);
    const cacheOnly = job([epsRequest]);
    cacheOnly.figures = { requests: [epsRequest], cacheOnly: true };
    const only = runFigures(cacheOnly, { converter: () => converter, writes: w.writes });
    assert.deepEqual(only.map((o) => [o.status, o.failure?.limit]), [['placeholder', true]]);
    assert.deepEqual(converter.asked, []);
  });

  it("a quick pass's total time: once used up, the rest get a placeholder that the next full pass converts", () => {
    let clock = 0;
    const converter = fakeConverter((_s, _t, timeMs) => {
      clock += 1500;
      return { ...okAnswer(), seq: timeMs };
    });
    const c: FigureRequest = { source: 'c.eps', kind: 'eps', outputs: [epsOutput('c.eps')] };
    const j = job([epsRequest, c, { ...epsRequest, source: 'd.eps', outputs: [epsOutput('d.eps')] }], {}, [{ path: 'figs/a.eps', data: EPS }, { path: 'c.eps', data: EPS }, { path: 'd.eps', data: EPS }]);
    const outcomes = runFigures(j, { converter: () => converter, writes: written().writes, now: () => clock });
    assert.deepEqual(outcomes.map((o) => o.status), ['converted', 'converted', 'placeholder']);
    assert.equal(outcomes[2].failure?.limit, true);
    assert.deepEqual(converter.asked, ['figs/a.eps', 'c.eps']);
  });

  it("each figure's time is the smaller of its own limit and what is left of the pass's", () => {
    let clock = 0;
    const times: number[] = [];
    const converter = fakeConverter((_s, _t, timeMs) => {
      times.push(timeMs);
      clock += 1900;
      return okAnswer();
    });
    const j = job([epsRequest, { ...epsRequest, source: 'c.eps', outputs: [epsOutput('c.eps')] }], {}, [{ path: 'figs/a.eps', data: EPS }, { path: 'c.eps', data: EPS }]);
    runFigures(j, { converter: () => converter, writes: written().writes, now: () => clock });
    assert.deepEqual(times, [300, 100]);
  });

  it('a converter failure and a time limit both give a placeholder with the failure', () => {
    const converter = fakeConverter((source) =>
      source === 'b.svg' ? { seq: 1, ok: false, failure: { message: 'converting it took longer than 300 ms', limit: true } } : { seq: 1, ok: false, failure: { message: 'it uses `foreignObject`', line: 9 } },
    );
    const outcomes = runFigures(job([epsRequest, svgRequest]), { converter: () => converter, writes: written().writes });
    assert.deepEqual(outcomes.map((o) => o.failure), [{ message: 'it uses `foreignObject`', line: 9 }, { message: 'converting it took longer than 300 ms', limit: true }]);
  });

  it("an early run's conversions are reused at its wake when the source has the same bytes", () => {
    const done = new Map();
    const converter = fakeConverter(() => okAnswer());
    runFigures(job([epsRequest]), { converter: () => converter, writes: written().writes, done });
    const w = written();
    const again = runFigures(job([epsRequest]), { converter: () => converter, writes: w.writes, done });
    assert.deepEqual(converter.asked, ['figs/a.eps']);
    assert.equal(again[0].status, 'converted');
    assert.ok(w.files.has('figs/a-eps-converted-to.pdf'));
    // Other bytes: converted again.
    runFigures(job([epsRequest], {}, [{ path: 'figs/a.eps', data: enc('%!PS other') }]), { converter: () => converter, writes: written().writes, done });
    assert.deepEqual(converter.asked, ['figs/a.eps', 'figs/a.eps']);
  });
});

describe("figures: the engine host's cache", () => {
  const result = (figures: FigureOutcome[]): CompileResult => ({
    id: 1,
    ok: true,
    pdf: null,
    synctex: null,
    log: '',
    blg: null,
    state: [],
    passes: 1,
    bibtexRan: false,
    transcript: '',
    steps: [],
    timings: { workerBootMs: 0, instantiateMs: 0, mountMs: 0, runMs: 0, totalMs: 0 },
    stubs: null,
    figures,
  });
  const converted = (r: FigureRequest, bytes = 'PDF'): FigureOutcome => ({ source: r.source, kind: r.kind, status: 'converted', outputs: r.outputs.map((p) => ({ path: p, data: enc(`${bytes}:${p}`) })) });

  it('keeps what the worker converted, gives it to the next job of the same bytes, and takes the bytes off the result', () => {
    const cache = new FigureCache();
    const j = cache.resolve(job([epsRequest, svgRequest]));
    assert.equal(j.figures?.ready, undefined);
    const stored = cache.store(j, result([converted(epsRequest), converted(svgRequest)]));
    assert.equal(stored.figures?.[0].outputs, undefined, 'the outputs stay in the engine host');
    const next = cache.resolve(job([epsRequest, svgRequest]));
    assert.deepEqual(next.figures?.ready?.map((f) => [f.path, dec(f.data)]), [
      ['figs/a-eps-converted-to.pdf', 'PDF:figs/a-eps-converted-to.pdf'],
      ['svg-inkscape/b_svg-tex.pdf', 'PDF:svg-inkscape/b_svg-tex.pdf'],
      ['svg-inkscape/b_svg-tex.pdf_tex', 'PDF:svg-inkscape/b_svg-tex.pdf_tex'],
      ['svg-inkscape/b_svg-raw.pdf', 'PDF:svg-inkscape/b_svg-raw.pdf'],
    ]);
    assert.ok(next.figures?.ready?.every((f) => f.data.buffer instanceof SharedArrayBuffer), 'shared with the workers, not copied');
    // A changed source is a new key.
    const changed = cache.resolve(job([epsRequest], {}, [{ path: 'figs/a.eps', data: enc('%!PS changed') }]));
    assert.equal(changed.figures?.ready, undefined);
  });

  it('never keeps a placeholder as a result; keeps a failure only when it is not a limit; keeps nothing from a cache-only pass', () => {
    const cache = new FigureCache();
    const j = cache.resolve(job([epsRequest, svgRequest]));
    cache.store(j, result([
      { source: epsRequest.source, kind: 'eps', status: 'placeholder', failure: { message: 'it uses `foo`', line: 2 } },
      { source: svgRequest.source, kind: 'svg', status: 'placeholder', failure: { message: 'took too long', limit: true } },
    ]));
    const next = cache.resolve(job([epsRequest, svgRequest]));
    assert.equal(next.figures?.ready, undefined);
    assert.deepEqual(next.figures?.failed, { 'figs/a.eps': { message: 'it uses `foo`', line: 2 } });
    const only = cache.resolve(job([svgRequest]), true);
    assert.equal(only.figures?.cacheOnly, true);
    cache.store(only, result([converted(svgRequest)]));
    assert.equal(cache.resolve(job([svgRequest])).figures?.ready, undefined);
  });

  it('replaces any ready or failed figures the job brought: only the engine host sets them', () => {
    const cache = new FigureCache();
    const forged = job([epsRequest]);
    forged.figures = { requests: [epsRequest], ready: [{ path: 'figs/a-eps-converted-to.pdf', data: enc('x') }], failed: { x: { message: 'y' } }, cacheOnly: true };
    assert.deepEqual(cache.resolve(forged).figures, { requests: [epsRequest] });
  });

  it('keeps at most its byte limit, the entry used longest ago leaving first', () => {
    const cache = new FigureCache(100);
    const a: FigureRequest = { source: 'a.eps', kind: 'eps', outputs: ['a-eps-converted-to.pdf'] };
    const b: FigureRequest = { source: 'b.eps', kind: 'eps', outputs: ['b-eps-converted-to.pdf'] };
    const files = [{ path: 'a.eps', data: enc('A') }, { path: 'b.eps', data: enc('B') }];
    const store = (r: FigureRequest) => {
      const j = cache.resolve(job([r], {}, files));
      cache.store(j, result([{ source: r.source, kind: 'eps', status: 'converted', outputs: [{ path: r.outputs[0], data: new Uint8Array(60) }] }]));
    };
    store(a);
    store(b);
    assert.deepEqual(cache.size(), { bytes: 60, entries: 1 });
    assert.equal(cache.resolve(job([a], {}, files)).figures?.ready, undefined);
    assert.equal(cache.resolve(job([b], {}, files)).figures?.ready?.length, 1);
    const huge = new FigureCache(10);
    const j = huge.resolve(job([a], {}, files));
    huge.store(j, result([{ source: 'a.eps', kind: 'eps', status: 'converted', outputs: [{ path: a.outputs[0], data: new Uint8Array(60) }] }]));
    assert.deepEqual(huge.size(), { bytes: 0, entries: 0 });
  });
});

describe('figures: the converter thread', function () {
  this.timeout(20000);
  const fake = path.join(root, 'test', 'fixtures', 'fake-figures-thread.cjs');

  it('answers each figure synchronously from a thread started on the first one', () => {
    const t = new FigureThread(fake);
    const a = t.convert('eps', 'a.eps', enc('a'), 2000);
    const b = t.convert('eps', 'b.eps', enc('b'), 2000);
    t.close();
    assert.ok(a.ok && b.ok);
    assert.deepEqual([a.seq, b.seq], [1, 2]);
    assert.ok(t.startMs >= 0);
  });

  it('ends a converter that runs past its time, and the next figure gets a new thread', () => {
    const t = new FigureThread(fake);
    const t0 = performance.now();
    const loop = t.convert('eps', 'a.eps', enc('loop'), 150);
    assert.ok(performance.now() - t0 < 2000);
    assert.equal(loop.ok, false);
    assert.ok(!loop.ok && loop.failure.limit && /took longer than 150 ms/.test(loop.failure.message));
    const slow = t.convert('eps', 'b.eps', enc('slow'), 50);
    assert.equal(slow.ok, false);
    const next = t.convert('eps', 'c.eps', enc('c'), 2000);
    t.close();
    assert.ok(next.ok);
    // A new thread answered: its own count starts again at 1.
    assert.deepEqual(next.ok ? [...next.pdf] : [], [1]);
  });

  it('a thread that does not start says so for every figure, as a limit (nothing is kept)', () => {
    const t = new FigureThread(path.join(root, 'test', 'fixtures', 'no-such-thread.cjs'), 64, 300);
    const a = t.convert('svg', 'a.svg', enc('a'), 2000);
    const b = t.convert('svg', 'b.svg', enc('b'), 2000);
    t.close();
    assert.ok(!a.ok && a.failure.limit && /did not start/.test(a.failure.message));
    assert.ok(!b.ok && /did not start/.test(b.failure.message));
  });

  it("the shipped converter bundle starts, and converts an EPS and an SVG for both of svg.sty's modes", function () {
    const bundle = path.join(root, 'dist', 'engine-figures.js');
    if (!existsSync(bundle)) {
      this.skip(); // built by node scripts/build.mjs, which npm run test:unit runs first
    }
    let fontsRead = 0;
    const t = new FigureThread(bundle, undefined, undefined, () => {
      fontsRead++;
      return new Map();
    });
    const eps = t.convert('eps', 'a.eps', EPS, 5000);
    const svg = t.convert('svg', 'b.svg', SVG, 5000, { wants: ['pdf', 'pdfTex', 'raw'], pdfName: 'b_svg-tex.pdf' });
    const raw = t.convert('svg', 'b.svg', SVG, 5000, { wants: ['raw'] });
    assert.equal(fontsRead, 0, 'an SVG without text gets no fonts');
    const withText = t.convert('svg', 'c.svg', enc('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><text x="1" y="8">A</text></svg>'), 5000, { wants: ['raw'] });
    t.convert('svg', 'c.svg', enc('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><text x="1" y="8">B</text></svg>'), 5000, { wants: ['raw'] });
    t.close();
    assert.ok(withText.ok);
    assert.ok(eps.ok, JSON.stringify(eps));
    assert.equal(pdfProblem(eps.pdf), null);
    // The %%BoundingBox 10 20 154 92: a 144 x 72 page.
    assert.deepEqual([eps.width, eps.height], [144, 72]);
    assert.ok(svg.ok, JSON.stringify(svg));
    assert.equal(pdfProblem(svg.pdf), null);
    assert.match(svg.pdfTex ?? '', /\\includegraphics\[width=\\unitlength,page=1\]\{b_svg-tex\.pdf\}/);
    // No text: the drawing for inkscapelatex=false is the same PDF.
    assert.ok(svg.raw && Buffer.from(svg.raw).equals(Buffer.from(svg.pdf)));
    assert.ok(raw.ok && raw.pdfTex === undefined && Buffer.from(raw.pdf).equals(Buffer.from(svg.pdf)));
    assert.equal(fontsRead, 1, 'the fonts are read once, for the first SVG with text');
  });
});

describe('figures: the engine core with a stand-in worker', () => {
  const fakeWorker = path.join(root, 'test', 'fixtures', 'fake-engine-worker.cjs');
  const fakeEngine = { setup: {} } as unknown as LoadedEngine;

  it('the first compile converts, the next gets the outputs from the cache, and no output bytes reach the extension', async () => {
    const core = new EngineCore(fakeEngine, fakeWorker, false);
    const first = await core.compile(job([epsRequest]));
    assert.deepEqual(first.figures, [{ source: 'figs/a.eps', kind: 'eps', status: 'converted' }]);
    assert.equal(first.transcript, 'ready: ');
    const second = await core.compile(job([epsRequest]));
    assert.deepEqual(second.figures?.map((f) => f.status), ['cached']);
    assert.equal(second.transcript, 'ready: figs/a-eps-converted-to.pdf');
    assert.deepEqual(core.figures.size().entries, 1);
    core.dispose();
  });
});

describe('figures: early start and the preamble format see the same files', () => {
  it('the path list holds every figure output, whether the cache had it or not; the run fields do not change', () => {
    const miss = job([epsRequest, svgRequest]);
    const hit: CompileJob = { ...miss, figures: { requests: [epsRequest, svgRequest], ready: [{ path: 'figs/a-eps-converted-to.pdf', data: enc('x') }] } };
    assert.equal(pathList(miss), pathList(hit));
    assert.match(pathList(miss), /figs\/a-eps-converted-to\.pdf\n/);
    assert.match(pathList(miss), /svg-inkscape\/b_svg-tex\.pdf_tex\n/);
    const cacheOnly: CompileJob = { ...miss, figures: { requests: [epsRequest, svgRequest], cacheOnly: true } };
    assert.equal(runFields(miss, undefined, 1), runFields(cacheOnly, undefined, 1));
    // A job without figures keeps its old list.
    const plain = { files: [{ path: 'b', data: enc('') }, { path: 'a', data: enc('') }], state: [{ path: 'a.aux', data: enc('') }] };
    assert.equal(pathList(plain), 'a\na.aux\nb\n\u0000\n');
  });

  it("the cache's outputs are mounted after the job's files, so a stale user's file under that name loses", () => {
    const stale = enc('old');
    const ours = enc('new');
    const j = job([{ ...epsRequest, replace: true }], {}, [{ path: 'figs/a.eps', data: EPS }, { path: 'figs/a-eps-converted-to.pdf', data: stale }]);
    j.figures = { requests: [{ ...epsRequest, replace: true }], ready: [{ path: 'figs/a-eps-converted-to.pdf', data: ours }] };
    assert.deepEqual(mountedFiles(j).map((f) => f.path).slice(-2), ['figs/a-eps-converted-to.pdf', 'figs/a-eps-converted-to.pdf']);
    assert.equal(jobFileMap(j, '/project', '/texmf-home').files.get('/project/figs/a-eps-converted-to.pdf'), ours);
  });
});

describe('figures: which figures a document converts', () => {
  it('\\includesvg looks for an .svg in \\svgpath, then \\graphicspath; \\includegraphics also tries .svg names', () => {
    const text = '\\graphicspath{{g/}}\\svgpath{{s/}}\n\\includesvg[width=2cm]{a}\n\\includegraphics{b}\n';
    const paths = scanGraphicsPaths(text, 'main.tex', 'main.tex');
    assert.deepEqual(paths, { dirs: ['g/'], svgDirs: ['s/'], refused: [] });
    const refs = scanReferences(text, 'main.tex', 'main.tex', paths.dirs, paths.svgDirs).references;
    assert.deepEqual(refs[0].candidates, ['a.svg', 's/a.svg', 'g/a.svg']);
    assert.equal(refs[0].command, 'includesvg');
    assert.deepEqual(refs[0].bases, ['a', 's/a', 'g/a']);
    assert.ok(refs[1].candidates.includes('b.svg') && refs[1].candidates.includes('g/b.eps'));
    const outside = scanGraphicsPaths('\\svgpath{{../x/}}', 'main.tex', 'main.tex');
    assert.match(outside.refused[0]?.message ?? '', /the svg folder "..\/x\/" is outside the project folder/);
  });

  it("finds the file TeX picks: each extension in pdftex.def's order, in each folder; a PDF beside an .eps wins", () => {
    const ref = scanReferences('\\graphicspath{{g/}}\\includegraphics{a}', 'main.tex', 'main.tex', ['g/']).references[0];
    assert.equal(resolveFigure(ref, (p) => ['a.eps', 'g/a.pdf'].includes(p)), 'g/a.pdf');
    assert.equal(resolveFigure(ref, (p) => ['a.eps', 'g/a.eps'].includes(p)), 'a.eps');
    const explicit = scanReferences('\\includegraphics{a.eps}', 'main.tex', 'main.tex').references[0];
    assert.equal(resolveFigure(explicit, (p) => ['a.eps', 'a.pdf'].includes(p)), 'a.eps');
  });

  it('requests .eps and .svg figures on both engines, each source once, with every line that includes it', () => {
    const refs = scanReferences('\\includegraphics{a}\n\\includesvg{b}\n\\includegraphics[width=1cm]{a.eps}\n', 'ch.tex', 'main.tex').references;
    const files = new Set(['a.eps', 'b.svg']);
    const pdf = figureCandidates(refs, files, 'main.tex', 'pdflatex');
    assert.deepEqual(pdf.requests.map((r) => [r.source, r.kind, r.outputs]), [
      ['a.eps', 'eps', ['a-eps-converted-to.pdf']],
      ['b.svg', 'svg', ['svg-inkscape/b_svg-tex.pdf', 'svg-inkscape/b_svg-tex.pdf_tex', 'svg-inkscape/b_svg-raw.pdf']],
    ]);
    assert.deepEqual(pdf.sites.get('a.eps'), [{ file: 'ch.tex', line: 1 }, { file: 'ch.tex', line: 3 }]);
    assert.deepEqual(figureCandidates(refs, files, 'main.tex', 'xelatex').requests.map((r) => r.source), ['a.eps', 'b.svg']);
  });

  it("on XeLaTeX finds the file in xetex.def's order (.ps before .eps) and requests every PostScript form", () => {
    const ref = scanReferences('\\includegraphics{a}', 'main.tex', 'main.tex').references[0];
    assert.ok(ref.candidates.includes('a.ps'), 'a .ps is collected too');
    assert.equal(resolveFigure(ref, (p) => ['a.ps', 'a.eps'].includes(p), 'xelatex'), 'a.ps');
    assert.equal(resolveFigure(ref, (p) => ['a.ps', 'a.eps'].includes(p), 'pdflatex'), 'a.eps');
    const refs = scanReferences('\\includegraphics{a}\n\\includegraphics{b.EPS}\n\\includegraphics{c}\n\\includegraphics{d.PS}\n\\includegraphics{e.eps.gz}\n\\includegraphics{f.ps.gz}\n', 'main.tex', 'main.tex').references;
    const files = new Set(['a.ps', 'a.eps', 'b.EPS', 'c.eps', 'd.PS', 'e.eps.gz', 'f.ps.gz']);
    assert.deepEqual(figureCandidates(refs, files, 'main.tex', 'xelatex').requests.map((r) => [r.source, r.outputs]), [
      ['a.ps', ['a-ps-converted-to.pdf']],
      ['b.EPS', ['b-EPS-converted-to.pdf']],
      ['c.eps', ['c-eps-converted-to.pdf']],
      ['d.PS', ['d-PS-converted-to.pdf']],
      ['e.eps.gz', ['e-eps.gz-converted-to.pdf']],
      ['f.ps.gz', ['f-ps.gz-converted-to.pdf']],
    ]);
    // pdftex.def has no rule for the others, as on TeX Live: they are left to TeX.
    assert.deepEqual(figureCandidates(refs, files, 'main.tex', 'pdflatex').requests.map((r) => r.source), ['a.eps', 'c.eps']);
  });

  it("on pdfLaTeX requests a .ps or gzipped figure when the document declares an epstopdf rule for its extension", () => {
    const text = '% \\epstopdfDeclareGraphicsRule{.PS}{pdf}{.pdf}{x}\n\\usepackage{epstopdf}\n\\epstopdfDeclareGraphicsRule{.ps}{pdf}{.pdf}{ps2pdf -dEPSCrop #1 \\OutputFile}\n\\epstopdfDeclareGraphicsRule{ .eps.gz }{ pdf }{ .pdf }{x}\n\\epstopdfDeclareGraphicsRule{.ps.gz}{png}{.png}{x}\n';
    const rules = new Set(scanEpstopdfRules(text));
    assert.deepEqual([...rules], ['.ps', '.eps.gz'], 'a rule in a comment, or one to PNG, does not count');
    const refs = scanReferences('\\includegraphics{a.ps}\n\\includegraphics{b.eps.gz}\n\\includegraphics{c.ps.gz}\n\\includegraphics{d.PS}\n\\includegraphics{e}\n', 'main.tex', 'main.tex').references;
    const files = new Set(['a.ps', 'b.eps.gz', 'c.ps.gz', 'd.PS', 'e.ps']);
    assert.deepEqual(figureCandidates(refs, files, 'main.tex', 'pdflatex', rules).requests.map((r) => [r.source, r.outputs]), [
      ['a.ps', ['a-ps-converted-to.pdf']],
      ['b.eps.gz', ['b-eps.gz-converted-to.pdf']],
    ]);
  });

  it("drops the folder of a name ending in .gz, as graphics.sty does, and looks in \\graphicspath's folders", () => {
    const refs = scanReferences('\\includegraphics{figs/a.eps.gz}', 'main.tex', 'main.tex', ['g/']).references;
    assert.deepEqual(refs[0].bases, ['a.eps.gz', 'g/a.eps.gz']);
    assert.deepEqual(figureCandidates(refs, new Set(['figs/a.eps.gz']), 'main.tex', 'xelatex').requests, [], 'TeX does not find it either');
    assert.deepEqual(figureCandidates(refs, new Set(['g/a.eps.gz']), 'main.tex', 'xelatex').requests.map((r) => r.outputs), [['g/a-eps.gz-converted-to.pdf']]);
  });

  it("a user's own outputs win, unless the source is newer on disk: then ours replaces them", async () => {
    const req = { source: 'a.eps', kind: 'eps' as const, outputs: ['a-eps-converted-to.pdf'] };
    const have = new Set(['a.eps', 'a-eps-converted-to.pdf']);
    const times = new Map([['a.eps', 100], ['a-eps-converted-to.pdf', 200]]);
    const mtime = async (p: string) => times.get(p);
    assert.deepEqual(await withUsersOutputs([req], have, mtime), { requests: [], replaced: [] });
    times.set('a.eps', 300);
    const stale = await withUsersOutputs([req], have, mtime);
    assert.deepEqual(stale.requests, [{ ...req, replace: true }]);
    assert.deepEqual(stale.replaced, stale.requests);
    assert.deepEqual((await withUsersOutputs([req], new Set(['a.eps']), mtime)).requests, [req]);
    // No times: the user's file wins.
    assert.deepEqual((await withUsersOutputs([req], have, async () => undefined)).requests, []);
  });

  it('shows a placeholder on each line that includes the figure, a time limit as a note, and the converter notes on the figure', () => {
    const sites = new Map([['a.eps', [{ file: 'main.tex', line: 4 }, { file: 'ch.tex', line: 2 }]], ['b.svg', [{ file: 'main.tex', line: 5 }]]]);
    const d = figureDiagnostics(
      [
        { source: 'a.eps', kind: 'eps', status: 'placeholder', failure: { message: 'it uses `foo`', line: 7 } },
        { source: 'b.svg', kind: 'svg', status: 'placeholder', failure: { message: 'converting it took longer than 300 ms', limit: true }, warnings: [{ message: 'a filter was left out', line: 3 }] },
        { source: 'c.svg', kind: 'svg', status: 'cached' },
      ],
      sites,
    );
    assert.deepEqual(d.map((x) => [x.file, x.line, x.severity]), [['main.tex', 4, 'warning'], ['ch.tex', 2, 'warning'], ['main.tex', 5, 'info'], ['b.svg', 3, 'info']]);
    assert.match(d[0].message, /^a\.eps: it uses `foo` \(line 7\)\. A placeholder box stands in for it\. Put a PDF copy beside it/);
    assert.match(d[2].message, /until the next full compile \(a save\) converts it/);
    const moved = onFigureLine({ file: 'svg-inkscape/b_svg-tex.pdf_tex', line: 12, severity: 'error', message: 'Undefined control sequence.', source: 'TeX' }, [svgRequest], sites);
    assert.deepEqual([moved.file, moved.line], ['main.tex', 5]);
    assert.match(moved.message, /\(in the text of b\.svg\)$/);
  });

  it("drops epstopdf's shell-escape note when every .eps is one the compile handles", () => {
    const note = { file: 'main.tex', line: 0, severity: 'warning' as const, message: 'epstopdf: Shell escape feature is not enabled.', source: 'TeX' as const };
    assert.equal(withErrorHelp([note], ['main.tex', 'a.eps']).length, 1);
    assert.equal(withErrorHelp([note], ['main.tex', 'a.eps'], ['a.eps']).length, 0);
    assert.equal(withErrorHelp([note], ['main.tex', 'a.eps', 'b.eps'], ['a.eps']).length, 1);
  });
});

describe('figures: the pipeline sets the job field', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-figures-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (rel: string, text: string | Uint8Array, mtimeS?: number) => {
    const file = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    if (mtimeS !== undefined) {
      utimesSync(file, mtimeS, mtimeS);
    }
  };

  it('a quick pass with figures keeps its early start: figures is a field of its own', async () => {
    write('main.tex', '\\documentclass{article}\\usepackage{graphicx}\\graphicspath{{figs/}}\\begin{document}\n\\includegraphics{a}\n\\includesvg{b}\n\\end{document}\n');
    write('figs/a.eps', EPS);
    write('figs/b.svg', SVG);
    const prepared = await prepareCompile({ fs: nodeFs(dir), mainRel: 'main.tex', engineSetting: 'pdflatex', pass: 'quick', nextPass: { trusted: true, compileOn: 'pause', setting: 'pdflatex' } });
    assert.deepEqual(prepared.job.figures?.requests.map((r) => [r.source, r.outputs]), [
      ['figs/a.eps', ['figs/a-eps-converted-to.pdf']],
      ['figs/b.svg', ['svg-inkscape/b_svg-tex.pdf', 'svg-inkscape/b_svg-tex.pdf_tex', 'svg-inkscape/b_svg-raw.pdf']],
    ]);
    assert.deepEqual(prepared.job.prepareNext, { early: true });
    assert.equal(prepared.job.steps, undefined);
    assert.equal(prepared.job.returnNewFiles, undefined);
    assert.deepEqual(prepared.figures?.found, ['figs/a.eps', 'figs/b.svg']);
    // The outcome shows on the figure's line.
    const res = { ...({} as CompileResult), log: '', ok: true, figures: [{ source: 'figs/a.eps', kind: 'eps' as const, status: 'placeholder' as const, failure: { message: 'no converter' } }] };
    const shown = diagnosticsFor(res, prepared).filter((d) => d.source === 'liveMd2Tex');
    assert.deepEqual(shown.map((d) => [d.file, d.line, d.severity]), [['main.tex', 2, 'warning']]);
  });

  it("a user's PDF under epstopdf's name wins; one older than its .eps is replaced, with a note", async () => {
    write('main.tex', '\\documentclass{article}\\usepackage{graphicx}\\begin{document}\n\\includegraphics{a.eps}\n\\end{document}\n');
    write('a.eps', EPS, 1000);
    write('a-eps-converted-to.pdf', '%PDF-1.4 user', 2000);
    const fresh = await prepareCompile({ fs: nodeFs(dir), mainRel: 'main.tex', engineSetting: 'pdflatex' });
    assert.equal(fresh.job.figures, undefined);
    assert.deepEqual(fresh.figures?.found, ['a.eps'], 'the .eps is still handled: its note goes');
    utimesSync(path.join(dir, 'a.eps'), 3000, 3000);
    const stale = await prepareCompile({ fs: nodeFs(dir), mainRel: 'main.tex', engineSetting: 'pdflatex' });
    assert.deepEqual(stale.job.figures?.requests, [{ source: 'a.eps', kind: 'eps', outputs: ['a-eps-converted-to.pdf'], replace: true }]);
    const note = diagnosticsFor({ ...({} as CompileResult), log: '', ok: true }, stale).find((d) => d.severity === 'info');
    assert.match(note?.message ?? '', /a\.eps is newer than a-eps-converted-to\.pdf in the project, so the preview converts it again/);
  });

  it('no figure field for a document without .eps or .svg figures', async () => {
    write('main.tex', '\\documentclass{article}\\usepackage{graphicx}\\begin{document}\n\\includegraphics{a}\n\\end{document}\n');
    write('a.pdf', '%PDF-1.4');
    write('a.eps', EPS);
    const prepared = await prepareCompile({ fs: nodeFs(dir), mainRel: 'main.tex', engineSetting: 'pdflatex' });
    assert.equal(prepared.job.figures, undefined, 'a.pdf comes before a.eps in pdftex.def\'s order');
  });
});

describe('figures: time limits, caps and notes', () => {
  // Stand-ins replace the EPS converter in these tests; the real one is put back after each.
  afterEach(() => register(epsConverter));

  it("a converted figure's missing text is a warning on each line that includes it; its other notes stay on the figure", () => {
    const shown = figureDiagnostics(
      [{ source: 'figs/a.eps', kind: 'eps', status: 'converted', warnings: [{ message: 'no font file for Foo: its text was not drawn', line: 7 }, { message: 'a CIE-based colour space was drawn as RGB' }] }],
      new Map([['figs/a.eps', [{ file: 'main.tex', line: 4 }, { file: 'ch.tex', line: 2 }]]]),
    );
    assert.deepEqual(shown.map((d) => [d.file, d.line, d.severity]), [['main.tex', 4, 'warning'], ['ch.tex', 2, 'warning'], ['figs/a.eps', 0, 'info']]);
  });

  it('a drawing the PDF writer cannot write (a number that is not finite) gives a placeholder with a plain warning, kept as a failure', () => {
    register({ kind: 'eps', convert: () => ({ box: [0, 0, 10, 10], ops: [{ op: 'fill', path: [{ op: 'M', x: Number.NaN, y: 0 }, { op: 'L', x: 1, y: 1 }], rule: 'nonzero', paint: { kind: 'color', color: { space: 'gray', v: [0] } } }], warnings: [] }) });
    const r = convertFigure('eps', EPS, 5000);
    assert.deepEqual(r, { ok: false, failure: { message: 'its drawing holds a number a PDF cannot hold (NaN), so it cannot be written' } });
    const shown = figureDiagnostics([{ source: 'figs/a.eps', kind: 'eps', status: 'placeholder', failure: r.ok ? undefined : r.failure }], new Map([['figs/a.eps', [{ file: 'main.tex', line: 4 }]]]));
    assert.deepEqual(shown.map((d) => [d.file, d.line, d.severity]), [['main.tex', 4, 'warning']]);
    assert.match(shown[0].message, /^a\.eps: its drawing holds a number a PDF cannot hold \(NaN\), so it cannot be written\. A placeholder box stands in for it/);
  });

  /** A stand-in converter that waits `ms`, then gives up with a ConvertFailure, as the contract tells it to. */
  const givesUpAfter = (ms: number): Converter => ({
    kind: 'eps',
    convert() {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        // busy, as a converter that checks its budget now and then
      }
      return { failed: true, message: 'it ran out of its time budget' };
    },
  });

  it("a converter that gives up at or past 90% of its time is a time limit: never cached, and a full pass converts it", () => {
    register(givesUpAfter(60));
    const late = convertFigure('eps', EPS, 50);
    assert.ok(!late.ok && late.failure.limit === true && late.failure.slow === true, JSON.stringify(late));
    // The same answer well inside its time is about the file: kept.
    const early = convertFigure('eps', EPS, 5000);
    assert.ok(!early.ok && early.failure.limit === undefined, JSON.stringify(early));
    // Through the cache: the late failure leaves nothing; a full pass of the same bytes converts again.
    const cache = new FigureCache();
    const quick = cache.resolve(job([epsRequest]));
    const converter = fakeConverter((_s, text, timeMs) => {
      const r = convertFigure('eps', enc(text), timeMs);
      return r.ok ? { seq: 1, ...r } : { seq: 1, ok: false, failure: r.failure };
    });
    register(givesUpAfter(400));
    const outcomes = runFigures(quick, { converter: () => converter, writes: { write: () => undefined } });
    assert.equal(outcomes[0].failure?.limit, true);
    cache.store(quick, { ...({} as CompileResult), figures: outcomes });
    assert.deepEqual(cache.size(), { bytes: 0, entries: 0 });
    const full = cache.resolve(job([epsRequest], { maxPasses: 4, bibtex: 'auto' }));
    assert.equal(full.figures?.failed, undefined);
    register({ kind: 'eps', convert: () => ({ box: [0, 0, 10, 10], ops: [], warnings: [] }) });
    const again = runFigures(full, { converter: () => converter, writes: { write: () => undefined } });
    assert.deepEqual(again.map((o) => o.status), ['converted']);
  });

  it('a figure that ran out of time in a quick pass: later quick passes give a placeholder at once, full passes convert it', () => {
    const cache = new FigureCache();
    const quick = cache.resolve(job([epsRequest]));
    cache.store(quick, { ...({} as CompileResult), figures: [{ source: 'figs/a.eps', kind: 'eps', status: 'placeholder', failure: { message: 'took too long', limit: true, slow: true } }] });
    assert.ok(cache.isSlow(cache.key(quick, epsRequest) as string));
    const next = cache.resolve(job([epsRequest]));
    assert.deepEqual(next.figures?.slow, ['figs/a.eps']);
    const converter = fakeConverter(() => okAnswer());
    const out = runFigures(next, { converter: () => converter, writes: { write: () => undefined } });
    assert.deepEqual(out.map((o) => [o.status, o.failure?.limit]), [['placeholder', true]]);
    assert.deepEqual(converter.asked, []);
    const full = cache.resolve(job([epsRequest], { maxPasses: 4, bibtex: 'auto' }));
    assert.equal(full.figures?.slow, undefined, 'full passes ignore the list');
    // Its conversion, once stored, takes it off the list.
    cache.store(full, { ...({} as CompileResult), figures: [{ source: 'figs/a.eps', kind: 'eps', status: 'converted', outputs: [{ path: epsRequest.outputs[0], data: enc('pdf') }] }] });
    assert.ok(!cache.isSlow(cache.key(full, epsRequest) as string));
    assert.equal(cache.resolve(job([epsRequest])).figures?.slow, undefined);
  });

  it('marks a figure too slow only when it had its whole per-figure time, not when the pass total squeezed it', () => {
    let clock = 0;
    const timeOut = (timeMs: number): ThreadAnswer => ({ seq: 1, ok: false, failure: { message: `converting it took longer than ${timeMs} ms`, limit: true, slow: true } });
    // The first figure uses 1980 ms of the 2 s total; the second gets 20 ms and runs out of them.
    const converter = fakeConverter((source, _t, timeMs) => {
      if (source === 'figs/a.eps') {
        clock += 1980;
        return okAnswer();
      }
      clock += timeMs;
      return timeOut(timeMs);
    });
    const c: FigureRequest = { source: 'c.eps', kind: 'eps', outputs: [epsOutput('c.eps')] };
    const files = [{ path: 'figs/a.eps', data: EPS }, { path: 'c.eps', data: EPS }];
    const squeezed = runFigures(job([epsRequest, c], {}, files), { converter: () => converter, writes: { write: () => undefined }, now: () => clock });
    assert.deepEqual(squeezed[1].failure, { message: 'converting it took longer than 20 ms', limit: true });
    const cache = new FigureCache();
    const j = cache.resolve(job([epsRequest, c], {}, files));
    cache.store(j, { ...({} as CompileResult), figures: squeezed });
    assert.equal(cache.isSlow(cache.key(j, c) as string), false, 'not marked: it never had its own 300 ms');
    assert.equal(cache.resolve(job([c], {}, files)).figures?.slow, undefined);
    // With its whole 300 ms it is marked.
    clock = 0;
    const whole = runFigures(job([c], {}, files), { converter: () => converter, writes: { write: () => undefined }, now: () => clock });
    assert.deepEqual(whole[0].failure, { message: 'converting it took longer than 300 ms', limit: true, slow: true });
    cache.store(cache.resolve(job([c], {}, files)), { ...({} as CompileResult), figures: whole });
    assert.equal(cache.isSlow(cache.key(j, c) as string), true);
  });

  it('a full pass has a 60 s total, below the compile request time', () => {
    assert.equal(FULL_LIMITS.totalMs, 60000);
  });

  it('caps the figures of one job, with one note; leaves an uppercase .EPS to TeX on pdfLaTeX; notes two .svg files with one name', () => {
    const many = Array.from({ length: MAX_FIGURE_REQUESTS + 2 }, (_, i) => `\\includegraphics{f${i}.eps}`).join('\n');
    const files = new Set(Array.from({ length: MAX_FIGURE_REQUESTS + 2 }, (_, i) => `f${i}.eps`));
    const capped = figureCandidates(scanReferences(many, 'main.tex', 'main.tex').references, files, 'main.tex', 'pdflatex');
    assert.equal(capped.requests.length, MAX_FIGURE_REQUESTS);
    assert.equal(capped.notes.length, 1);
    assert.match(capped.notes[0].message, /more than 500 \.eps and \.svg figures/);
    const upper = figureCandidates(scanReferences('\\includegraphics{a.EPS}', 'main.tex', 'main.tex').references, new Set(['a.EPS']), 'main.tex', 'pdflatex');
    assert.deepEqual(upper.requests, []);
    const twins = figureCandidates(scanReferences('\\includesvg{a/x}\n\\includesvg{b/x}', 'main.tex', 'main.tex').references, new Set(['a/x.svg', 'b/x.svg']), 'main.tex', 'pdflatex');
    assert.equal(twins.requests.length, 2);
    assert.deepEqual(twins.notes.map((n) => [n.line, n.severity]), [[2, 'info']]);
    assert.match(twins.notes[0].message, /x\.svg and a\/x\.svg have the same name/);
  });

  it('an EPS box too large for TeX or a PDF page gives the default placeholder size', () => {
    assert.deepEqual(figureSize('eps', enc('%!PS\n%%BoundingBox: 0 0 100000 100000\n')), DEFAULT_SIZE);
    assert.deepEqual(figureSize('eps', enc('%!PS\n%%BoundingBox: 0 0 14400 10\n')), { width: 14400, height: 10 });
  });
});
