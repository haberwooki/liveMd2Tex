// .eps figures under XeLaTeX on the real engine (docs/DESIGN.md, "EPS figures under XeLaTeX";
// src/engine-host/engine/xetexEps.ts). A job with xetexEpsRule includes `fig-eps-converted-to.pdf` for
// \includegraphics{fig.eps}: no Ghostscript call, and the figure's size is the converted PDF's page box, for every way
// of giving the size. The test makes its converted PDFs itself (onePagePdf), with page boxes unlike the .eps files'
// own %%BoundingBox, so a size taken from the .eps (or from a fig.bb beside it) would show. A document's own .eps
// rule still wins; a document with no .eps gives the same PDF, SyncTeX, state and files read with the rule as
// without it, and the same log apart from the lines xetexEps.ts names; error positions still point at the user's
// files; and the next quick pass started early still runs. The dates are fixed (FIXED_DATES), so two runs give the
// same bytes.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { parseTexLog } from '../../src/extension/diagnostics/logParser';
import { EngineHost } from '../../src/extension/engineHostClient';
import type { CompileJob, CompileResult, EarlyStatus, EngineAssetPaths, ProjectFile } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { engineAssetPaths, record, writeResults } from './support';

const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
type Files = Record<string, string | Uint8Array>;
const toFiles = (f: Files): ProjectFile[] => Object.entries(f).map(([p, d]) => ({ path: p, data: typeof d === 'string' ? enc(d) : d }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A one-page PDF whose media box is `w` x `h` bp, with a filled rectangle: what the converter would write. */
export function onePagePdf(w: number, h: number): Uint8Array {
  const content = `0 0 1 rg 2 2 ${w - 4} ${h - 4} re f`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${w} ${h}]/Contents 4 0 R/Resources<<>>>>`,
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return enc(out);
}

/** An .eps file with this %%BoundingBox. */
const eps = (bb: string) => `%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: ${bb}\nnewpath 0 0 moveto 300 300 lineto stroke\nshowpage\n`;

/** bp to TeX's pt. A box's size as \the prints it is within 0.05 pt of this (scaling rounds in sp). */
const bp = (n: number) => n * (72.27 / 72);

/** A document: `preamble` after \usepackage{graphicx}, `body` in the document, with \measure{name}{options}{file}. */
const doc = (preamble: string, body: string) =>
  [
    `${BS}documentclass{article}`,
    `${BS}usepackage{graphicx}`,
    preamble,
    `${BS}newcommand${BS}measure[3]{${BS}setbox0${BS}hbox{${BS}includegraphics[#2]{#3}}${BS}typeout{SIZE #1 ${BS}the${BS}wd0 x ${BS}the${BS}ht0}${BS}box0${BS}par}`,
    `${BS}begin{document}`,
    body,
    `${BS}end{document}`,
    '',
  ].join('\n');

/** The \measure lines of a log: name to [width, height] in pt. */
function sizes(log: string): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const m of log.matchAll(/^SIZE (\S+) ([\d.]+)pt ?x ([\d.]+)pt$/gm)) {
    out[m[1]] = [Number(m[2]), Number(m[3])];
  }
  return out;
}

function near(got: [number, number] | undefined, want: [number, number], what: string): void {
  assert.ok(got, `${what}: no size in the log`);
  assert.ok(Math.abs(got[0] - want[0]) < 0.05 && Math.abs(got[1] - want[1]) < 0.05, `${what}: ${got.join(' x ')} pt, expected ${want.map((n) => n.toFixed(3)).join(' x ')} pt`);
}

/** What xdvipdfmx prints when it tries Ghostscript (its system() is our stub, which runs nothing). */
const GHOSTSCRIPT = /rungs|Filtering file via command|Image format conversion/;

/** The figures: fig.eps (its own box 300 x 300, a bogus fig.bb beside it) and its converted PDF, 100 x 50 bp. */
const FIGURES: Files = {
  'fig.eps': eps('0 0 300 300'),
  'fig.bb': '%%BoundingBox: 0 0 7 7\n',
  'fig-eps-converted-to.pdf': onePagePdf(100, 50),
  'figs/sub.eps': eps('0 0 300 300'),
  'figs/sub-eps-converted-to.pdf': onePagePdf(30, 60),
  'up.EPS': eps('0 0 300 300'),
  'up-EPS-converted-to.pdf': onePagePdf(44, 22),
  'pg.ps': eps('0 0 300 300'),
  'pg-ps-converted-to.pdf': onePagePdf(66, 33),
};

const BODY_SIZES = [
  `${BS}measure{eps}{}{fig.eps}`,
  `${BS}measure{noext}{}{fig}`,
  `${BS}measure{again}{}{fig.eps}`,
  `${BS}measure{pdf}{}{fig-eps-converted-to.pdf}`,
  `${BS}measure{width}{width=200bp}{fig.eps}`,
  `${BS}measure{pdf-width}{width=200bp}{fig-eps-converted-to.pdf}`,
  `${BS}measure{bb}{bb=0 0 40 20}{fig.eps}`,
  `${BS}measure{pdf-bb}{bb=0 0 40 20}{fig-eps-converted-to.pdf}`,
  `${BS}measure{natwidth}{natwidth=80,natheight=40}{fig.eps}`,
  `${BS}measure{pdf-natwidth}{natwidth=80,natheight=40}{fig-eps-converted-to.pdf}`,
  `${BS}measure{viewport}{viewport=10 10 60 40,clip}{fig.eps}`,
  `${BS}measure{pdf-viewport}{viewport=10 10 60 40,clip}{fig-eps-converted-to.pdf}`,
  `${BS}measure{trim}{trim=10 10 10 10,clip}{fig.eps}`,
  `${BS}measure{pdf-trim}{trim=10 10 10 10,clip}{fig-eps-converted-to.pdf}`,
  `${BS}measure{page}{page=1}{fig.eps}`,
  `${BS}measure{graphicspath}{}{sub}`,
  `${BS}measure{upper}{}{up.EPS}`,
  `${BS}measure{ps}{}{pg.ps}`,
].join('\n');

let nextId = 9000;
const id = () => nextId++;

function xeJob(files: Files, extra: Partial<CompileJob> = {}): CompileJob {
  return { id: id(), main: 'main.tex', files: toFiles(files), engine: 'xelatex', bibtex: 'never', maxPasses: 1, synctex: true, ...extra };
}

const synctexText = (b: Uint8Array | null) => (b ? gunzipSync(b).toString('utf8') : null);
const stateOf = (r: CompileResult) => JSON.stringify(r.state.map((f) => [f.path, Buffer.from(f.data).toString('base64')]).sort());

/**
 * The log with the lines that xetexEps.ts says the rule changes taken out: the command line TeX echoes ("**"), the
 * release lines the format's \everyjob prints before TeX opens the log, the line break before the main file's first
 * file, and the memory statistics (the rule's macros are in TeX's string pool).
 */
function withoutRuleLines(log: string): string {
  return log
    .replace(/^\*\*.*\n/m, '')
    .replace(/^(LaTeX2e|L3 programming layer) <[^>]*>\n/gm, '')
    .replace(/^\(\.\/main\.tex\n/m, '(./main.tex ')
    .replace(/^Here is how much of TeX's memory you used:\n(?: .*\n)*/m, '<memory>\n');
}

describe('.eps figures under XeLaTeX, on the engine', function () {
  this.timeout(900000);
  let host: EngineHost;
  const outcomes: Record<string, unknown> = {};

  before(async function () {
    const found = engineAssetPaths();
    if (!found) {
      this.skip();
    }
    host = new EngineHost({
      modulePath: path.join(root, 'dist', 'engine-host.js'),
      execArgv: ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')],
      requestTimeoutMs: 120000,
    });
    await host.start();
    await host.init({ ...(found as EngineAssetPaths), env: { ...FIXED_DATES } });
  });

  after(async () => {
    await host?.stop();
    record('xetex-eps', outcomes);
    console.log(`      results: ${writeResults()}`);
  });

  /** Waits until the early run waits at \begin{document}. */
  async function untilWaiting(ms = 60000): Promise<void> {
    const t0 = Date.now();
    let early: EarlyStatus | null = null;
    while (early?.state !== 'waiting') {
      assert.ok(Date.now() - t0 < ms, `the early run did not reach its wait (${JSON.stringify(early)})`);
      await sleep(20);
      early = (await host.memory()).early ?? null;
    }
  }

  it('includes the converted PDF for every form of \\includegraphics, at its page box, with no Ghostscript call', async () => {
    const files = { ...FIGURES, 'main.tex': doc(`${BS}graphicspath{{figs/}}`, BODY_SIZES) };
    const r = await host.compile(xeJob(files, { xetexEpsRule: true }));
    const s = sizes(r.log);
    outcomes.sizes = s;
    assert.ok(r.ok, `${r.error ?? ''}\n${r.log.split('\n').filter((l) => /^!|:\d+: /.test(l)).join('\n')}`);
    assert.doesNotMatch(r.transcript, GHOSTSCRIPT);
    assert.deepEqual(r.log.split('\n').filter((l) => /^!|^\.\/.*:\d+: /.test(l)), [], 'no error in the log');
    // The size is the converted PDF's (100 x 50 bp), not the .eps's own box (300 x 300) or fig.bb's (7 x 7).
    near(s.eps, [bp(100), bp(50)], 'fig.eps');
    near(s.noext, [bp(100), bp(50)], 'fig without extension');
    near(s.again, [bp(100), bp(50)], 'fig.eps again (xetex.def keeps the size it measured)');
    near(s.width, [bp(200), bp(100)], 'width=200bp');
    near(s.bb, [bp(40), bp(20)], 'bb');
    near(s.natwidth, [bp(80), bp(40)], 'natwidth, natheight');
    near(s.viewport, [bp(50), bp(30)], 'viewport with clip');
    near(s.trim, [bp(80), bp(30)], 'trim with clip');
    near(s.page, [bp(100), bp(50)], 'page=1');
    near(s.graphicspath, [bp(30), bp(60)], '\\graphicspath');
    near(s.upper, [bp(44), bp(22)], '.EPS');
    near(s.ps, [bp(66), bp(33)], '.ps');
    // Each form gives what the converted PDF itself gives.
    for (const k of ['width', 'bb', 'natwidth', 'viewport', 'trim']) {
      assert.deepEqual(s[k], s[`pdf-${k}`], k);
    }
    assert.deepEqual(s.eps, s.pdf);
    // The log names the converted files, and each figure is read as the user's files are (the files TeX opened).
    for (const used of ['fig-eps-converted-to.pdf', 'figs/sub-eps-converted-to.pdf', 'up-EPS-converted-to.pdf', 'pg-ps-converted-to.pdf']) {
      assert.ok(r.log.includes(`<use ${used}>`), `the log has no <use ${used}>`);
      assert.ok(r.readFiles?.includes(used), `${used} is not among the files read`);
    }
    assert.match(r.log, /^File: fig\.eps Graphic file \(type epspdf\)$/m);
  });

  it('without the rule, the same document calls Ghostscript and fails (what the rule prevents)', async () => {
    const files = { ...FIGURES, 'main.tex': doc(`${BS}graphicspath{{figs/}}`, BODY_SIZES) };
    const r = await host.compile(xeJob(files));
    outcomes.withoutRule = { ok: r.ok, error: r.error };
    assert.match(r.transcript, GHOSTSCRIPT);
    assert.equal(r.ok, false);
  });

  it('a figure with no converted PDF beside it is handed on as xetex.def does', async () => {
    const files = { ...FIGURES, 'other.eps': eps('0 0 120 60'), 'main.tex': doc('', `${BS}measure{eps}{}{fig.eps}\n${BS}measure{other}{}{other.eps}`) };
    const r = await host.compile(xeJob(files, { xetexEpsRule: true }));
    const s = sizes(r.log);
    near(s.eps, [bp(100), bp(50)], 'fig.eps');
    near(s.other, [bp(120), bp(60)], 'other.eps: its own %%BoundingBox, as on TeX Live');
    assert.match(r.transcript, /other\.eps/);
    assert.match(r.log, /^File: other\.eps Graphic file \(type epspdf\)$/m);
    assert.ok(!r.log.includes('<use other-eps-converted-to.pdf>'));
  });

  it("a document's own .eps rule, set after graphicx, wins", async () => {
    const files = { ...FIGURES, 'main.tex': doc(`${BS}DeclareGraphicsRule{.eps}{eps}{.eps}{}`, `${BS}measure{eps}{}{fig.eps}`) };
    const r = await host.compile(xeJob(files, { xetexEpsRule: true }));
    near(sizes(r.log).eps, [bp(300), bp(300)], "the document's rule reads the .eps's own box");
    assert.match(r.log, /^File: fig\.eps Graphic file \(type eps\)$/m);
    assert.match(r.transcript, GHOSTSCRIPT);
  });

  it('a document with no .eps: the same PDF, SyncTeX, state and files read with the rule, and the same log but for the named lines', async () => {
    const body = `${BS}section{One}${BS}label{s:one}\nSee section~${BS}ref{s:one}.\n${BS}includegraphics{plain.pdf}\n${BS}input{sub}\n`;
    const files = { 'main.tex': doc('', body), 'sub.tex': 'Text from a second file.\n', 'plain.pdf': onePagePdf(40, 40) };
    for (const engine of ['xelatex', 'pdflatex'] as const) {
      const without = await host.compile(xeJob(files, { engine }));
      const withRule = await host.compile(xeJob(files, { engine, xetexEpsRule: true }));
      assert.ok(without.ok && withRule.ok, `${engine}: ${without.error ?? withRule.error ?? ''}`);
      assert.ok(without.pdf && withRule.pdf && Buffer.compare(without.pdf, withRule.pdf) === 0, `${engine}: the PDF differs`);
      assert.equal(synctexText(withRule.synctex), synctexText(without.synctex), `${engine}: SyncTeX`);
      assert.equal(stateOf(withRule), stateOf(without), `${engine}: the state files`);
      assert.deepEqual(withRule.readFiles, without.readFiles, `${engine}: the files read`);
      if (engine === 'pdflatex') {
        assert.equal(withRule.log, without.log, 'pdfLaTeX ignores the field');
      } else {
        assert.notEqual(withRule.log, without.log, 'the rule was not loaded');
        assert.equal(withoutRuleLines(withRule.log), withoutRuleLines(without.log));
        assert.match(synctexText(withRule.synctex) ?? '', /^Input:1:\/project\/\.\/main\.tex$/m);
      }
    }
  });

  it('figure names with a space, an underscore, a dot, a non-ASCII letter, and a \\graphicspath folder with a space', async () => {
    const files = {
      'my fig.eps': eps('0 0 300 300'),
      'my fig-eps-converted-to.pdf': onePagePdf(20, 10),
      'a_b.eps': eps('0 0 300 300'),
      'a_b-eps-converted-to.pdf': onePagePdf(22, 11),
      'v1.2.eps': eps('0 0 300 300'),
      'v1.2-eps-converted-to.pdf': onePagePdf(24, 12),
      'é fig.eps': eps('0 0 300 300'),
      'é fig-eps-converted-to.pdf': onePagePdf(26, 13),
      'd ir/x.eps': eps('0 0 300 300'),
      'd ir/x-eps-converted-to.pdf': onePagePdf(28, 14),
      'main.tex': doc(
        `${BS}graphicspath{{d ir/}}`,
        [
          `${BS}measure{space}{}{my fig.eps}`,
          `${BS}measure{space-noext}{}{my fig}`,
          `${BS}measure{underscore}{}{a_b.eps}`,
          `${BS}measure{dots}{}{v1.2.eps}`,
          `${BS}measure{nonascii}{}{é fig.eps}`,
          `${BS}measure{folder-space}{}{x}`,
        ].join('\n'),
      ),
    };
    const r = await host.compile(xeJob(files, { xetexEpsRule: true }));
    const s = sizes(r.log);
    outcomes.names = s;
    assert.ok(r.ok, r.error);
    assert.doesNotMatch(r.transcript, GHOSTSCRIPT);
    near(s.space, [bp(20), bp(10)], 'my fig.eps');
    near(s['space-noext'], [bp(20), bp(10)], 'my fig');
    near(s.underscore, [bp(22), bp(11)], 'a_b.eps');
    near(s.dots, [bp(24), bp(12)], 'v1.2.eps');
    near(s.nonascii, [bp(26), bp(13)], 'é fig.eps');
    near(s['folder-space'], [bp(28), bp(14)], 'x in "d ir/"');
  });

  it('a main file named "my paper é.tex": the figure, the error positions and SyncTeX', async () => {
    const main = doc('', `Line six.\n${BS}undefinedcommand\n${BS}measure{eps}{}{fig.eps}\n`);
    const r = await host.compile(xeJob({ ...FIGURES, 'my paper é.tex': main }, { main: 'my paper é.tex', xetexEpsRule: true }));
    assert.ok(r.pdf, r.error);
    assert.doesNotMatch(r.transcript, GHOSTSCRIPT);
    near(sizes(r.log).eps, [bp(100), bp(50)], 'fig.eps');
    const lineOf = (needle: string) => main.split('\n').findIndex((l) => l.includes(needle)) + 1;
    const errors = parseTexLog(r.log, 'my paper é.tex').filter((d) => d.severity === 'error').map((d) => `${d.file}:${d.line}`);
    assert.deepEqual(errors, [`my paper é.tex:${lineOf('undefinedcommand')}`]);
    assert.match(synctexText(r.synctex) ?? '', /^Input:1:\/project\/\.\/my paper é\.tex$/m);
  });

  it('graphics without graphicx: the rule comes with the graphics package', async () => {
    const main = [
      `${BS}documentclass{article}`,
      `${BS}usepackage{graphics}`,
      `${BS}begin{document}`,
      `${BS}setbox0${BS}hbox{${BS}includegraphics{fig.eps}}${BS}typeout{SIZE eps ${BS}the${BS}wd0 x ${BS}the${BS}ht0}${BS}box0`,
      `${BS}end{document}`,
      '',
    ].join('\n');
    const r = await host.compile(xeJob({ ...FIGURES, 'main.tex': main }, { xetexEpsRule: true }));
    assert.ok(r.ok, r.error);
    assert.doesNotMatch(r.transcript, GHOSTSCRIPT);
    near(sizes(r.log).eps, [bp(100), bp(50)], 'fig.eps under graphics');
  });

  it('error positions and SyncTeX point at the user\'s files', async () => {
    const main = doc('', `Line six.\n${BS}undefinedcommand\n${BS}input{sub}\n${BS}includegraphics{fig.eps}\n`);
    const files = { ...FIGURES, 'main.tex': main, 'sub.tex': `First line.\n${BS}alsoundefined\n` };
    const r = await host.compile(xeJob(files, { xetexEpsRule: true }));
    const errors = parseTexLog(r.log, 'main.tex').filter((d) => d.severity === 'error').map((d) => `${d.file}:${d.line}`);
    const lineOf = (needle: string) => main.split('\n').findIndex((l) => l.includes(needle)) + 1;
    assert.deepEqual(errors, [`main.tex:${lineOf('undefinedcommand')}`, 'sub.tex:2']);
    const sync = synctexText(r.synctex) ?? '';
    assert.match(sync, /^Input:1:\/project\/\.\/main\.tex$/m);
    // A record on the \includegraphics line of the main file (tag 1).
    assert.match(sync, new RegExp(`^.1,${lineOf('includegraphics{fig.eps}')}[:,]`, 'm'));
  });

  it('the next quick pass started early still runs, on the main file\'s \\begin{document} line, and gives what a fresh worker gives', async () => {
    const main = doc('', `${BS}section{Results}\nText.\n${BS}includegraphics[width=3cm]{fig.eps}\n`);
    const files = { ...FIGURES, 'main.tex': main };
    const r0 = await host.compile({ ...xeJob(files, { xetexEpsRule: true }), bibtex: 'auto', maxPasses: 4 });
    assert.ok(r0.ok, r0.error);
    const files1 = { ...files, 'main.tex': main.replace('Text.', 'Text, first.') };
    const r1 = await host.compile(xeJob(files1, { xetexEpsRule: true, state: r0.state, prepareNext: { early: true } }));
    assert.ok(r1.ok, r1.error);
    await untilWaiting();
    const job2 = xeJob({ ...files1, 'main.tex': main.replace('Text.', 'Text, second.') }, { xetexEpsRule: true, state: r1.state, prepareNext: { early: true } });
    const r2 = await host.compile(job2);
    outcomes.early = r2.early;
    assert.equal(r2.early?.used, true, `not used: ${r2.early?.reason ?? ''}`);
    // A job without the rule does not take the early run that r2 started with it (asked before the reference compile,
    // which would end that run).
    await untilWaiting();
    const r3 = await host.compile(xeJob({ ...files1, 'main.tex': main.replace('Text.', 'Text, third.') }, { state: r2.state, prepareNext: { early: true } }));
    assert.equal(r3.early?.used, false);
    assert.match(r3.early?.reason ?? '', /another engine/);
    const { prepareNext: _drop, ...plain } = job2;
    void _drop;
    const ref = await host.compile({ ...plain, id: id() });
    assert.ok(r2.pdf && ref.pdf && Buffer.compare(r2.pdf, ref.pdf) === 0, 'the PDF differs from a fresh worker\'s');
    assert.equal(r2.log, ref.log);
    assert.equal(synctexText(r2.synctex), synctexText(ref.synctex));
    assert.doesNotMatch(r2.transcript, GHOSTSCRIPT);
  });
});
