// Figures before TeX, on the real engine (docs/DESIGN.md, "Figures"): an .eps figure on pdfLaTeX compiles with a
// placeholder of the figure's size, and an .svg figure through svg.sty (the Extra Packages add-on) is converted, each
// made in the worker's figure step, under the names epstopdf and svg.sty look for (svgFigures.test.ts has svg.sty's
// options and modes). epstopdf finds its output up to date and runs
// nothing; svg.sty gives no shell-escape warning; the figure's source is among the files read, so a change to it
// compiles again; the placeholder's warning is on the line that includes the figure. With early start on, the next
// quick pass takes the early run (a job with figures is still a plain quick pass) and its outputs equal a fresh
// worker's. Jobs are made by the extension's own pipeline from a project folder. Dates are fixed (FIXED_DATES).
// The converted route also runs through the cache with a stand-in converter bundle.

import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { diagnosticsFor, prepareCompile, type NextPassContext, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { EngineCore, loadEngine } from '../../src/engine-host/engine/core';
import { EngineHost } from '../../src/extension/engineHostClient';
import type { CompileJob, CompileResult, EarlyStatus, EngineAssetPaths } from '../../src/shared/engineJobs';
import { FIXED_DATES } from '../speed/assets';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { engineAssetPaths, needAddOn, record, testPackages, writeResults } from './support';

const EPS = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 144 72\n%%EndComments\nnewpath 0 0 moveto 144 72 lineto stroke\nshowpage\n';
/** A figure the converter refuses (it reads another file), for the placeholder route. */
const EPS_REFUSED = EPS.replace('showpage', '(other.ps) (r) file pop\nshowpage');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="200pt" height="100pt" viewBox="0 0 200 100"><rect width="200" height="100" fill="red"/></svg>\n';
const LIVE: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'all' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (b: Uint8Array | null | undefined) => (b ? createHash('sha256').update(b).digest('hex') : null);
/** epstopdf prints each file's date; a project file's date is the moment the worker wrote it, so it is masked. */
const maskDates = (log: string) => log.replace(/date: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'date: <the mount time>');

describe('figures before TeX, on the engine', function () {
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
    const assets: EngineAssetPaths = { ...(found as EngineAssetPaths), env: { ...FIXED_DATES } };
    host = new EngineHost({
      modulePath: path.join(root, 'dist', 'engine-host.js'),
      execArgv: ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')],
      requestTimeoutMs: 120000,
    });
    await host.start();
    await host.init(assets);
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-figures-'));
    packages = await testPackages();
  });

  after(async () => {
    await host?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    record('figures', results);
    console.log(`      results: ${writeResults()}`);
  });

  let n = 0;
  function project(files: Record<string, string>): string {
    const folder = path.join(tmp, `doc${++n}`);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      writeFileSync(path.join(folder, name), text);
    }
    return folder;
  }

  async function prepare(folder: string, pass: 'quick' | 'full', text?: string, state?: CompileResult): Promise<PreparedCompile> {
    const prepared = await prepareCompile({
      fs: nodeFs(folder),
      mainRel: 'main.tex',
      engineSetting: 'pdflatex',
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

  async function earlyNow(): Promise<EarlyStatus | null> {
    return (await host.memory()).early ?? null;
  }
  async function untilWaiting(ms = 60000): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      const e = await earlyNow();
      if (e?.state === 'waiting') {
        return;
      }
      assert.ok(Date.now() - t0 < ms, `the early run did not reach its wait (${JSON.stringify(e)})`);
      await sleep(20);
    }
  }

  /**
   * A first compile, a quick pass that starts the early run, and the next quick pass (a word added), which must take
   * the early run; then the same job on a fresh worker, whose outputs must be the same.
   */
  async function earlyRoute(name: string, folder: string, main: string): Promise<{ cold: CompileResult; quick: CompileResult; prepared: PreparedCompile }> {
    const cold = await host.compile((await prepare(folder, 'full')).job);
    assert.ok(cold.ok, `${name}: the first compile failed: ${cold.error ?? ''}`);
    const first = await prepare(folder, 'quick', main.replace('\\end{document}', 'first\n\\end{document}'), cold);
    const r1 = await host.compile(first.job);
    assert.ok(r1.ok);
    await untilWaiting();
    // A second passes before the wake, so a source written again at the wake has a later date than outputs mounted
    // before it (svg.sty then warned that the figure is out of date).
    await sleep(1100);
    const second = await prepare(folder, 'quick', main.replace('\\end{document}', 'first second\n\\end{document}'), r1);
    assert.ok(second.job.figures, `${name}: the job has its figures field`);
    assert.deepEqual(second.job.prepareNext, { early: true }, `${name}: a job with figures still asks for an early run`);
    const quick = await host.compile(second.job);
    assert.equal(quick.early?.used, true, `${name}: the early run was not used (${quick.early?.reason})`);
    const { prepareNext: _drop, ...plain } = second.job;
    void _drop;
    const ref = await host.compile({ ...plain, id: second.job.id + 100000 } as CompileJob);
    assert.equal(sha(quick.pdf), sha(ref.pdf), `${name}: the PDF differs from a fresh worker's`);
    assert.equal(maskDates(quick.log), maskDates(ref.log), `${name}: the log differs from a fresh worker's`);
    assert.deepEqual(quick.readFiles, ref.readFiles);
    const plainOutcomes = (r: CompileResult) => r.figures?.map(({ ms: _ms, ...rest }) => rest);
    assert.deepEqual(plainOutcomes(quick), plainOutcomes(ref));
    results[name] = { early: quick.early, figures: quick.figures, coldFigures: cold.figures, thread: cold.transcript.split('\n').filter((l) => l.startsWith('[figure]')) };
    return { cold, quick, prepared: second };
  }

  it('\\includegraphics{fig.eps} on pdfLaTeX: a figure the converter refuses gets a placeholder under epstopdf\'s name, the right size, nothing run; early start used', async () => {
    const main = '\\documentclass{article}\n\\usepackage{graphicx}\n\\graphicspath{{figs/}}\n\\begin{document}\n\\includegraphics{fig.eps}\n\\includegraphics{sub}\n\\end{document}\n';
    const folder = project({ 'main.tex': main, 'fig.eps': EPS_REFUSED, 'figs/sub.eps': EPS_REFUSED.replace('144 72', '50 200') });
    const { cold, quick, prepared } = await earlyRoute('eps', folder, main);
    for (const r of [cold, quick]) {
      assert.deepEqual(r.figures?.map((f) => [f.source, f.status]), [['fig.eps', 'placeholder'], ['figs/sub.eps', 'placeholder']]);
      assert.match(r.log, /<fig-eps-converted-to\.pdf, id=\d+, 144\.54pt x 72\.27pt>/, 'the placeholder has the bounding box\'s size');
      assert.match(r.log, /<figs\/sub-eps-converted-to\.pdf, id=\d+, 50\.1875pt x 200\.75pt>/, 'with \\graphicspath, beside the .eps found there');
      assert.match(r.log, /Package epstopdf Info: Output file is already uptodate\./);
      assert.doesNotMatch(r.log, /runsystem/);
      assert.ok(r.readFiles?.includes('fig.eps') && r.readFiles.includes('figs/sub.eps'), `the sources are read files: ${r.readFiles}`);
      assert.ok(!r.readFiles?.some((f) => /converted-to/.test(f)), 'no generated file is watched');
    }
    // The first compile tried to convert (the converter refuses the file operator); the cache keeps that failure, so
    // the quick passes write the placeholder without starting the thread.
    assert.match(cold.transcript, /\[figure\] fig\.eps: placeholder \(.*file/);
    assert.match(cold.transcript, /converter thread started 1 times/);
    assert.match(quick.transcript, /\[figures\] 2 figures in \d+ ms; converter thread started 0 times/, 'no thread on a quick pass');
    const shown = withErrorHelp(diagnosticsFor(quick, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    const placeholders = shown.filter((d) => d.source === 'liveMd2Tex' && d.severity === 'warning');
    assert.deepEqual(placeholders.map((d) => [d.file, d.line]), [['main.tex', 5], ['main.tex', 6]]);
    assert.match(placeholders[0].message, /^fig\.eps: .*file.*\. A placeholder box stands in for it\./);
    assert.ok(!shown.some((d) => /Shell escape feature is not enabled/.test(d.message)), 'no epstopdf note: each .eps has its own line');
    assert.ok(!shown.some((d) => d.severity === 'error'), shown.map((d) => d.message).join(' | '));
  });

  it('\\includesvg{fig} through svg.sty: converted under svg.sty\'s names, the right size, no shell-escape warning; early start used', async function () {
    await needAddOn(this); // svg.sty is in the Extra Packages add-on
    const main = '\\documentclass{article}\n\\usepackage{svg}\n\\svgpath{{art/}}\n\\begin{document}\n\\includesvg{fig}\n\\includesvg[width=3cm]{logo}\n\\end{document}\n';
    const folder = project({ 'main.tex': main, 'fig.svg': SVG, 'art/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 48"/>\n' });
    const { cold, quick, prepared } = await earlyRoute('svg', folder, main);
    assert.deepEqual(prepared.job.dataImages?.map((i) => i.id), ['livemd2tex-extra-data']);
    for (const r of [cold, quick]) {
      // The first compile converts; the quick passes take both from the cache.
      const status = r === cold ? 'converted' : 'cached';
      assert.deepEqual(r.figures?.map((f) => [f.source, f.status]), [['fig.svg', status], ['art/logo.svg', status]]);
      assert.match(r.log, /<\.\/svg-inkscape\/fig_svg-tex\.pdf, id=\d+, page=1, 200\.75pt x 100\.375pt>/);
      assert.match(r.log, /\(\.\/svg-inkscape\/logo_svg-tex\.pdf_tex/, '\\svgpath is followed; the outputs are in svg-inkscape/');
      assert.doesNotMatch(r.log, /Package svg Warning/);
      assert.doesNotMatch(r.log, /is missing/);
      assert.ok(r.readFiles?.includes('fig.svg') && r.readFiles.includes('art/logo.svg'), `the sources are read files: ${r.readFiles}`);
      assert.ok(!r.readFiles?.some((f) => f.startsWith('svg-inkscape/')), 'no generated file is watched');
    }
    assert.match(cold.transcript, /converter thread started 1 times/);
    assert.match(quick.transcript, /converter thread started 0 times/);
    // Nothing to warn about: no placeholder, and the shell-escape notes svg.sty brings are left out.
    const shown = withErrorHelp(diagnosticsFor(quick, prepared), prepared.job.files.map((f) => f.path), prepared.figures?.found);
    assert.deepEqual(shown.filter((d) => d.severity === 'error' || d.severity === 'warning'), [], 'nothing to warn about');
  });
  it('a converted figure: the cache gives it to the next passes, and an early run takes a changed cached output at its wake', async () => {
    // A stand-in converter bundle answers with a real one-page PDF (test/fixtures/test-figures-thread.cjs), so the
    // converted route runs on the real engine: converted, kept, mounted from the cache, and handed over at the wake.
    const found = engineAssetPaths() as EngineAssetPaths;
    const engine = await loadEngine({ ...found, env: { ...FIXED_DATES } });
    const core = new EngineCore(engine, path.join(root, 'dist', 'engine-worker.js'), true, EngineCore.KEPT_BYTES, {
      figuresBundle: path.join(root, 'test', 'fixtures', 'test-figures-thread.cjs'),
    });
    const main = '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\includegraphics{fig.eps}\n\\end{document}\n';
    const folder = project({ 'main.tex': main, 'fig.eps': EPS });
    const setEps = (text: string) => writeFileSync(path.join(folder, 'fig.eps'), text);
    const changed = `${EPS}% one more line\n`;
    const withWords = (words: string) => main.replace('\\end{document}', `${words}\n\\end{document}`);
    try {
      const a = await core.compile((await prepare(folder, 'full')).job);
      assert.deepEqual(a.figures?.map((f) => f.status), ['converted']);
      assert.match(a.transcript, /converter thread started 1 times/);
      assert.match(a.log, /<fig-eps-converted-to\.pdf, id=\d+, 72\.27pt x 36\.135pt>/);
      setEps(changed);
      const b = await core.compile((await prepare(folder, 'full', undefined, a)).job);
      assert.deepEqual(b.figures?.map((f) => f.status), ['converted']);
      setEps(EPS);
      const q1 = await core.compile((await prepare(folder, 'quick', withWords('first'), b)).job);
      assert.deepEqual(q1.figures?.map((f) => f.status), ['cached']);
      assert.match(q1.transcript, /converter thread started 0 times/);
      const t0 = Date.now();
      while (core.earlyStatus()?.state !== 'waiting') {
        assert.ok(Date.now() - t0 < 60000, 'the early run did not reach its wait');
        await sleep(20);
      }
      // The next pass's source changed back to the second one: another cached output than the early run mounted.
      setEps(changed);
      const second = await prepare(folder, 'quick', withWords('first second'), q1);
      const q2 = await core.compile(second.job);
      assert.equal(q2.early?.used, true, `the early run was not used (${q2.early?.reason})`);
      assert.deepEqual(q2.figures?.map((f) => f.status), ['cached']);
      const { prepareNext: _p, ...plain } = second.job;
      void _p;
      const ref = await core.compile({ ...plain, id: second.job.id + 200000 } as CompileJob);
      assert.equal(sha(q2.pdf), sha(ref.pdf), "the PDF differs from a fresh worker's");
      assert.notEqual(sha(q2.pdf), sha(q1.pdf), 'the changed figure reached the PDF');
      assert.equal(maskDates(q2.log), maskDates(ref.log));
      assert.equal(core.figures.size().entries, 2);
      results['converted-route'] = { early: q2.early, figures: q2.figures };
    } finally {
      core.dispose();
    }
  });
});
