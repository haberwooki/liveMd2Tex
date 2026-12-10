// The SVG converter on the figure route (docs/DESIGN.md, "Figures"): the three files svg.sty's two modes read, the
// files an SVG's images name (found by the extension, confined to the project, sent with the request, in the cache
// key and in the files read), and the conversion itself in this process. The converter's own drawing is tested in
// test/unit/figures/svg/; the real engine runs it in test/engine/figures.test.ts.
// Also: which of svg.sty's files a user's own files replace, the image files compared before an early run's
// conversion is reused, the notes a cached figure keeps, which figures get the fonts, and the conversion for both
// of svg.sty's modes.

import * as assert from 'node:assert/strict';
import { prepareCompile } from '../../src/extension/compile/pipeline';
import type { ProjectFs } from '../../src/extension/project/collect';
import { svgImageUses, withUsersOutputs } from '../../src/extension/project/figures';
import { FigureCache } from '../../src/engine-host/engine/figureCache';
import { runFigures, type DoneFigure } from '../../src/engine-host/engine/figureStep';
import type { ConvertExtra, FigureConverter, ThreadAnswer } from '../../src/engine-host/engine/figureThread';
import { convertFigure } from '../../src/engine-host/figures/convertOne';
import type { CompileJob, CompileResult, FigureOutcome, FigureRequest, ProjectFile } from '../../src/shared/engineJobs';
import { mayHoldText, mayNeedFonts, outputGroups, outputRole, SVG_IMAGE_FILES, svgImageHrefs, svgImagePath, svgOutputs } from '../../src/shared/figureFiles';
import { pdfProblem } from '../../src/shared/pdfCheck';
import { pageOf, readPdf } from '../support/pdfStructure';
import { makePfb, t1cs } from './figures/svg/fontKit';
import { makePng } from './figures/svg/svgTestKit';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const latin1 = (b: Uint8Array) => Buffer.from(b).toString('latin1');

function memoryFs(files: Record<string, string | Uint8Array>): ProjectFs {
  return {
    async readDirectory(rel) {
      const prefix = rel ? `${rel}/` : '';
      const seen = new Map<string, 'file' | 'dir'>();
      for (const p of Object.keys(files)) {
        if (p.startsWith(prefix)) {
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf('/');
          seen.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir');
        }
      }
      return [...seen];
    },
    async readFile(rel) {
      if (!(rel in files)) {
        throw new Error(`no such file: ${rel}`);
      }
      const data = files[rel];
      return typeof data === 'string' ? enc(data) : data;
    },
  };
}

const PNG = makePng({ width: 2, height: 2, colorType: 2, depth: 8, samples: [[255, 0, 0, 0, 255, 0], [0, 0, 255, 255, 255, 255]] });
const WITH_IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="40" height="20"><image xlink:href="img/p.png" width="20" height="20"/><rect x="20" width="20" height="20"/></svg>';
const WITH_TEXT = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="10" height="10"/><text x="10" y="30" font-size="12">Label</text></svg>';
/** A one-glyph Type 1 font ("A", a triangle), built here. */
const TEST_SERIF = {
  family: 'Test Serif',
  fontName: 'TestSerif-Regular',
  weight: 'Regular',
  subrs: [t1cs('return'), t1cs('return'), t1cs('return'), t1cs('return')],
  glyphs: {
    '.notdef': t1cs(0, 500, 'hsbw', 'endchar'),
    A: t1cs(0, 600, 'hsbw', 100, 0, 'rmoveto', 400, 0, 'rlineto', -200, 700, 'rlineto', 'closepath', 'endchar'),
  },
};
const svgRequest = (source: string, extra: Partial<FigureRequest> = {}): FigureRequest => ({ source, kind: 'svg', outputs: svgOutputs(source, 'main.tex'), ...extra });

describe('figures: the SVG route', () => {
  describe('names', () => {
    it("each output's role, and the groups a user's own files win as", () => {
      const outs = svgOutputs('figs/a.svg', 'main.tex');
      assert.deepEqual(outs.map(outputRole), ['pdf', 'pdfTex', 'raw']);
      assert.equal(outputRole('figs/a-eps-converted-to.pdf'), 'pdf');
      assert.deepEqual(outputGroups(outs), [['svg-inkscape/a_svg-tex.pdf', 'svg-inkscape/a_svg-tex.pdf_tex'], ['svg-inkscape/a_svg-raw.pdf']]);
      assert.deepEqual(outputGroups(['a-eps-converted-to.pdf']), [['a-eps-converted-to.pdf']]);
    });

    it("an image's name is read relative to the SVG and only inside the project", () => {
      assert.equal(svgImagePath('figs/a.svg', 'img/p.png'), 'figs/img/p.png');
      assert.equal(svgImagePath('figs/a.svg', '../p.png'), 'p.png');
      assert.equal(svgImagePath('figs/a.svg', './img\\p.png'), 'figs/img/p.png');
      assert.equal(svgImagePath('a.svg', 'p.png'), 'p.png');
      for (const outside of ['../p.png', '../../x.png', '/etc/passwd', '\\\\host\\share\\x.png', 'C:/x.png', 'file:///x.png', 'http://example.com/x.png', '']) {
        assert.equal(svgImagePath('a.svg', outside), null, outside);
      }
    });

    it("the names an SVG's href attributes give, as the converter asks for them", () => {
      const text = `<svg><image xlink:href="a%20b.png"/><image href='c.png?x=1#y'/><image href="d&amp;e.png"/><use href="#id"/><image href="data:image/png;base64,AAAA"/><image href="&#x66;.png"/></svg>`;
      assert.deepEqual(svgImageHrefs(enc(text)).sort(), ['a b.png', 'c.png', 'd&e.png', 'f.png']);
    });

    it("finds the files an SVG's images name, nested SVG images too, and names the ones still to collect", () => {
      const files = new Map<string, Uint8Array>([
        ['figs/a.svg', enc('<svg><image href="b.svg"/><image href="missing.png"/><image href="../../out.png"/></svg>')],
        ['figs/b.svg', enc('<svg><image href="img/p.png"/></svg>')],
        ['figs/img/p.png', PNG],
      ]);
      assert.deepEqual(svgImageUses('figs/a.svg', (p) => files.get(p)), { uses: ['figs/b.svg', 'figs/img/p.png'], wanted: ['figs/missing.png'] });
    });
  });

  describe("the pipeline and the user's files", () => {
    it("a user's svg.sty pair wins as a pair: then only the PDF for inkscapelatex=false is made", async () => {
      const outs = svgOutputs('a.svg', 'main.tex');
      const r = svgRequest('a.svg');
      const none = await withUsersOutputs([r], new Set(['a.svg']), async () => undefined);
      assert.deepEqual(none.requests[0].outputs, outs);
      const pair = await withUsersOutputs([r], new Set(['a.svg', outs[0], outs[1]]), async () => undefined);
      assert.deepEqual(pair.requests[0].outputs, [outs[2]]);
      const half = await withUsersOutputs([r], new Set(['a.svg', outs[0]]), async () => undefined);
      assert.deepEqual(half.requests[0].outputs, outs, 'a PDF without its .pdf_tex is no pair');
      const all = await withUsersOutputs([r], new Set(['a.svg', ...outs]), async () => undefined);
      assert.deepEqual(all.requests, []);
      // An older pair is replaced, with a note naming only those files.
      const times = new Map([['a.svg', 300], [outs[0], 100], [outs[1], 100], [outs[2], 500]]);
      const stale = await withUsersOutputs([r], new Set(['a.svg', ...outs]), async (p) => times.get(p));
      assert.deepEqual(stale.requests.map((q) => [q.outputs, q.replace]), [[[outs[0], outs[1]], true]]);
      assert.deepEqual(stale.replaced.map((q) => q.outputs), [[outs[0], outs[1]]]);
    });

    it("the job carries the files an SVG's images name, collected from the project, and only those inside it", async () => {
      // The main file is in its own folder, so the figures are collected by name, through every level of SVG images.
      const nested = (href: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="${href}" width="10" height="10"/></svg>`;
      const project = {
        'paper/main.tex': '\\documentclass{article}\\usepackage{svg}\\begin{document}\n\\includesvg{../figs/a}\n\\end{document}\n',
        'figs/a.svg': WITH_IMAGE.replace('</svg>', '<image href="../../secret.png"/><image href="n1.svg" width="1" height="1"/></svg>'),
        'figs/img/p.png': PNG,
        'figs/n1.svg': nested('n2.svg'),
        'figs/n2.svg': nested('n3.svg'),
        'figs/n3.svg': nested('img/e.png'),
        'figs/img/e.png': PNG,
      };
      const prepared = await prepareCompile({ fs: memoryFs(project), mainRel: 'paper/main.tex', engineSetting: 'pdflatex' });
      const request = prepared.job.figures?.requests[0];
      assert.deepEqual(request?.outputs, svgOutputs('figs/a.svg', 'paper/main.tex'));
      assert.deepEqual(request?.uses, ['figs/img/p.png', 'figs/n1.svg', 'figs/n2.svg', 'figs/n3.svg', 'figs/img/e.png']);
      for (const p of request?.uses ?? []) {
        assert.ok(prepared.job.files.some((f) => f.path === p), p);
      }
    });

    it('asks for at most SVG_IMAGE_FILES image names, however many an SVG gives', () => {
      const many = `<svg>${Array.from({ length: 5000 }, (_, i) => `<image href="m${i}.png"/>`).join('')}</svg>`;
      const found = svgImageUses('a.svg', (p) => (p === 'a.svg' ? enc(many) : undefined));
      assert.equal(found.wanted.length, SVG_IMAGE_FILES);
      assert.deepEqual(found.uses, []);
    });

    it('finds whether an SVG may hold text by its bytes', () => {
      assert.equal(mayHoldText(enc(WITH_TEXT)), true);
      assert.equal(mayHoldText(enc(WITH_IMAGE)), false);
      assert.equal(mayHoldText(new Uint8Array([0x3c, 0, 0x73, 0])), true, 'UTF-16 cannot be searched: maybe');
      assert.equal(mayNeedFonts('eps', enc('%!PS\n/Helvetica findfont 10 scalefont setfont\n')), true);
      assert.equal(mayNeedFonts('eps', enc('%!PS\n0 0 moveto 10 10 lineto stroke\n')), false);
      // Encoded code may name a font where the bytes cannot show it.
      assert.equal(mayNeedFonts('eps', enc('%!PS\ncurrentfile /ASCIIHexDecode filter cvx exec\n2F48656C76>\n')), true);
      assert.equal(mayNeedFonts('eps', enc('%!PS\n/F { 1 0 } def % a filter, nothing run\n')), false);
      assert.equal(mayNeedFonts('eps', new Uint8Array([0x25, 0x21, 0, 0])), false, 'zero bytes in an EPS are binary data, not UTF-16');
      assert.equal(mayNeedFonts('eps', new Uint8Array([0x1f, 0x8b, 8, 0])), true, 'a gzipped program cannot be read without inflating it');
      assert.equal(mayNeedFonts('svg', enc(WITH_TEXT)), true);
    });
  });

  describe('the cache and the step before TeX', () => {
    const job = (requests: FigureRequest[], files: ProjectFile[]): CompileJob => ({
      id: 1,
      main: 'main.tex',
      files: [{ path: 'main.tex', data: enc('x') }, ...files],
      engine: 'pdflatex',
      bibtex: 'auto',
      maxPasses: 4,
      synctex: false,
      figures: { requests },
    });

    it("the cache key holds the bytes of the files an SVG's images name", () => {
      const cache = new FigureCache();
      const r = svgRequest('figs/a.svg', { uses: ['figs/img/p.png'] });
      const base = [{ path: 'figs/a.svg', data: enc(WITH_IMAGE) }];
      const k1 = cache.key({ files: [...base, { path: 'figs/img/p.png', data: PNG }] }, r);
      const k2 = cache.key({ files: [...base, { path: 'figs/img/p.png', data: PNG.slice() }] }, r);
      const k3 = cache.key({ files: [...base, { path: 'figs/img/p.png', data: enc('other') }] }, r);
      const k4 = cache.key({ files: base }, svgRequest('figs/a.svg'));
      assert.equal(k1, k2);
      assert.notEqual(k1, k3);
      assert.notEqual(k1, k4);
    });

    it('asks the converter for the roles the request names, with the files its images name; writes each output by its role', () => {
      const asked: ConvertExtra[] = [];
      const converter: FigureConverter = {
        convert(_k, _s, _b, _t, extra) {
          asked.push(extra ?? {});
          return { seq: 1, ok: true, pdf: enc('PDF'), pdfTex: 'TEX', raw: enc('RAW'), width: 10, height: 5, warnings: [] } as ThreadAnswer;
        },
        close() {},
      };
      const written = new Map<string, Uint8Array>();
      const r = svgRequest('figs/a.svg', { uses: ['figs/img/p.png'] });
      const outcomes = runFigures(job([r], [{ path: 'figs/a.svg', data: enc(WITH_IMAGE) }, { path: 'figs/img/p.png', data: PNG }]), { converter: () => converter, writes: { write: (p, d) => written.set(p, d) } });
      assert.equal(outcomes[0].status, 'converted');
      assert.deepEqual(asked[0].wants, ['pdf', 'pdfTex', 'raw']);
      assert.equal(asked[0].pdfName, 'a_svg-tex.pdf');
      assert.deepEqual(Object.keys(asked[0].files ?? {}), ['figs/img/p.png']);
      assert.deepEqual([...written].map(([p, d]) => [p, dec(d)]), [
        ['svg-inkscape/a_svg-tex.pdf', 'PDF'],
        ['svg-inkscape/a_svg-tex.pdf_tex', 'TEX'],
        ['svg-inkscape/a_svg-raw.pdf', 'RAW'],
      ]);
      // Only the PDF for inkscapelatex=false (the user has the pair): only that role is asked for and written.
      written.clear();
      const rawOnly = { ...r, outputs: [svgOutputs('figs/a.svg', 'main.tex')[2]] };
      runFigures(job([rawOnly], [{ path: 'figs/a.svg', data: enc(WITH_IMAGE) }]), { converter: () => converter, writes: { write: (p, d) => written.set(p, d) } });
      assert.deepEqual(asked[1].wants, ['raw']);
      assert.equal(asked[1].pdfName, undefined);
      assert.deepEqual([...written.keys()], ['svg-inkscape/a_svg-raw.pdf']);
    });

    it("a placeholder fills all three files; an early run's conversion is not reused when an image it read has changed", () => {
      const written = new Map<string, Uint8Array>();
      const failing: FigureConverter = { convert: () => ({ seq: 1, ok: false, failure: { message: 'no' } }), close() {} };
      runFigures(job([svgRequest('a.svg')], [{ path: 'a.svg', data: enc(WITH_IMAGE) }]), { converter: () => failing, writes: { write: (p, d) => written.set(p, d) } });
      assert.deepEqual([...written.keys()], svgOutputs('a.svg', 'main.tex'));
      assert.equal(pdfProblem(written.get('svg-inkscape/a_svg-raw.pdf') as Uint8Array), null);
      assert.match(dec(written.get('svg-inkscape/a_svg-tex.pdf_tex') as Uint8Array), /\{a_svg-tex\.pdf\}/);

      let calls = 0;
      const ok: FigureConverter = { convert: () => (calls++, { seq: 1, ok: true, pdf: enc('PDF'), width: 1, height: 1, warnings: [] }), close() {} };
      const done = new Map<string, DoneFigure>();
      const r = svgRequest('a.svg', { uses: ['p.png'] });
      const files = (png: Uint8Array) => [{ path: 'a.svg', data: enc(WITH_IMAGE) }, { path: 'p.png', data: png }];
      const opts = { converter: () => ok, writes: { write: () => undefined }, done };
      runFigures(job([r], files(PNG)), opts);
      runFigures(job([r], files(PNG.slice())), opts);
      assert.equal(calls, 1, 'same bytes: reused');
      runFigures(job([r], files(enc('changed'))), opts);
      assert.equal(calls, 2, 'a changed image: converted again');
      runFigures(job([{ ...r, outputs: [r.outputs[2]] }], files(enc('changed'))), opts);
      assert.equal(calls, 3, 'other outputs: converted again');
    });
  });

  describe('the conversion (in this process)', () => {
    it("draws an image beside the SVG through the confined reader, and names one it cannot read", () => {
      const files: Record<string, Uint8Array> = { 'figs/img/p.png': PNG };
      const resolveFile = (href: string) => {
        const p = svgImagePath('figs/a.svg', href);
        return p !== null ? files[p] : undefined;
      };
      const r = convertFigure('svg', enc(WITH_IMAGE), 10000, { wants: ['pdf', 'pdfTex', 'raw'], pdfName: 'a_svg-tex.pdf', resolveFile });
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(pdfProblem(r.pdf), null);
      assert.match(latin1(r.pdf), /\/Subtype \/Image/);
      assert.deepEqual(r.warnings, []);
      assert.ok(r.raw && Buffer.from(r.raw).equals(Buffer.from(r.pdf)), 'no text: one drawing for both modes');
      const missing = convertFigure('svg', enc(WITH_IMAGE), 10000, { wants: ['pdf'] });
      assert.ok(missing.ok);
      assert.match(missing.warnings.map((w) => w.message).join('\n'), /the image file "img\/p\.png" is not available/);
      assert.doesNotMatch(latin1(missing.pdf), /\/Subtype \/Image/);
    });

    it('text: the .pdf_tex sets it for the default mode; the PDF for inkscapelatex=false draws it, and its notes say which mode', () => {
      const r = convertFigure('svg', enc(WITH_TEXT), 10000, { wants: ['pdf', 'pdfTex', 'raw'], pdfName: 'a_svg-tex.pdf' });
      assert.ok(r.ok, JSON.stringify(r));
      assert.match(r.pdfTex ?? '', /Label/);
      assert.ok(r.raw && !Buffer.from(r.raw).equals(Buffer.from(r.pdf)), 'two drawings');
      assert.equal(pdfProblem(r.raw), null);
      // No fonts given here: the outline drawing leaves the text out, and says so for its own mode only.
      assert.deepEqual(r.warnings.map((w) => w.message), ['with inkscapelatex=false: text is not drawn: no font was supplied to draw its outlines']);
      // The default mode's page is the drawing with room for the label; the other, the drawing alone.
      assert.ok(r.width > pageOf(readPdf(r.raw)).mediaBox[2] - 1);
      const rawOnly = convertFigure('svg', enc(WITH_TEXT), 10000, { wants: ['raw'] });
      assert.ok(rawOnly.ok && rawOnly.pdfTex === undefined && rawOnly.raw === undefined);
      assert.deepEqual(rawOnly.warnings.map((w) => w.message), ['text is not drawn: no font was supplied to draw its outlines']);
    });

    it("the default mode draws the text of an SVG image inside with the fonts too (it is always drawn as outlines)", () => {
      const fonts = new Map([['serif.pfb', makePfb(TEST_SERIF)]]);
      const inner = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><text x="2" y="15" font-family="Test Serif" font-size="10">A</text></svg>';
      const outer = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#eee"/><image href="data:image/svg+xml;base64,${Buffer.from(inner).toString('base64')}" width="20" height="20"/></svg>`;
      const r = convertFigure('svg', enc(outer), 10000, { wants: ['pdf', 'pdfTex'], pdfName: 'a_svg-tex.pdf', fonts });
      assert.ok(r.ok, JSON.stringify(r));
      assert.ok(!r.warnings.some((w) => /no font was supplied/.test(w.message)), JSON.stringify(r.warnings));
      const without = convertFigure('svg', enc(outer), 10000, { wants: ['pdf'], pdfName: 'a_svg-tex.pdf' });
      assert.ok(without.ok && without.warnings.some((w) => /no font was supplied/.test(w.message)));
      assert.ok(r.pdf.length > without.pdf.length, 'the glyph is in the drawing');
    });
  });

  describe("a converted figure's notes", () => {
    const req = svgRequest('a.svg');
    const files = [{ path: 'main.tex', data: enc('x') }, { path: 'a.svg', data: enc(WITH_TEXT) }];
    const job = (): CompileJob => ({ id: 1, main: 'main.tex', files, engine: 'pdflatex', bibtex: 'auto', maxPasses: 4, synctex: false, figures: { requests: [req] } });
    const notes = [{ message: 'filters are not drawn', line: 3 }, { message: 'with inkscapelatex=false: a font note', rawOnly: true }];
    const result = (outcome: FigureOutcome): CompileResult => ({ ...({} as CompileResult), figures: [outcome] });

    it('stay with the cached figure: kept by the cache, handed to the job, put on the cached outcome', () => {
      const cache = new FigureCache();
      const first = cache.resolve(job());
      const outputs = req.outputs.map((p) => ({ path: p, data: enc(`PDF ${p}`) }));
      const stored = cache.store(first, result({ source: 'a.svg', kind: 'svg', status: 'converted', warnings: notes, outputs }));
      // The default mode: TeX did not read the raw PDF, so its note is not shown.
      assert.deepEqual(stored.figures?.[0].warnings, [notes[0]]);
      const second = cache.resolve(job());
      assert.deepEqual(second.figures?.notes, { 'a.svg': notes });
      const outcomes = runFigures(second, { converter: () => assert.fail('nothing to convert'), writes: { write: () => undefined } });
      assert.deepEqual(outcomes.map((o) => [o.status, o.warnings]), [['cached', notes]]);
      assert.deepEqual(cache.store(second, result(outcomes[0])).figures?.[0].warnings, [notes[0]]);
      // TeX read the raw PDF: its note is shown too.
      assert.deepEqual(cache.store(second, result({ ...outcomes[0], rawRead: true })).figures?.[0], { source: 'a.svg', kind: 'svg', status: 'cached', warnings: notes, ms: 0 });
      // Notes a job brings are replaced: only the engine host sets them.
      const forged = job();
      forged.figures = { requests: [req], notes: { 'a.svg': [{ message: 'forged' }] } };
      assert.equal(new FigureCache().resolve(forged).figures?.notes, undefined);
    });

    it('an SVG without text keeps one shared copy of its PDF for both modes', () => {
      const cache = new FigureCache();
      const pdf = enc('one PDF');
      const outputs = [{ path: req.outputs[0], data: pdf }, { path: req.outputs[1], data: enc('tex') }, { path: req.outputs[2], data: pdf }];
      cache.store(cache.resolve(job()), result({ source: 'a.svg', kind: 'svg', status: 'converted', outputs }));
      assert.equal(cache.size().bytes, pdf.length + 3);
      const ready = cache.resolve(job()).figures?.ready ?? [];
      assert.equal(ready[0].data, ready[2].data);
    });
  });
});
