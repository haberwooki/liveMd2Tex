// The pdfLaTeX preamble format on the real engine (docs/DESIGN.md, "The preamble format"). Each fixture runs as the
// extension would: a first compile, then quick passes that carry prepareNext.preamble until the engine host has
// checked and stored a format, then a quick pass on the format and the same job as a normal quick pass, compared by
// the rule for a pass on a preamble format: the PDF and every state file byte-identical; the SyncTeX records of the
// project's files the same by path and line (test/speed/samples.ts, synctexByPathAndLine); the Problems list the
// same after the merge; the files read the same after the merge. The passes run as a user's do: TeX's clock (\time,
// \day, \month, \year) is the real one, and only the PDF's own dates are fixed (SOURCE_DATE_EPOCH without
// FORCE_SOURCE_DATE), so two passes give the same bytes. The check's dump runs on the real clock and its two passes
// at a fixed date of another day (preamble.ts, CHECK_PASS_EPOCH), so a date the preamble stores is caught when the
// check's own pass shows it, and a stored date shown only after an edit is today's in both passes.
//
// The fixtures need mylatexformat.ltx in the core data itself: they mount the Extra Packages add-on only where a
// document needs one of its packages, so they are also the test that the file is there.

import * as assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { CHECK_PASS_EPOCH } from '../../src/engine-host/engine/preamble';
import { MYLATEXFORMAT_PATHS, withoutPdf, WRAPPED_PRIMITIVES } from '../../src/engine-host/engine/preambleFormat';
import { diagnosticsFor, mergedReadFiles, nextState, prepareCompile, type DocumentState, type NextPassContext, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { bundledEngineAssets, EngineService } from '../../src/extension/engine/engineService';
import type { CompileResult, PreambleCheckRecord, ProjectFile } from '../../src/shared/engineJobs';
import { materializeCorpus, tinyPng } from '../support/corpusProjects';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { docstripWith } from '../support/prepareV0Workspace';
import { synctexByPathAndLine } from '../speed/samples';
import { materializeBenchSet } from '../speed/docs';
import { needAddOn, record, stagedEngine, testPackages, writeResults } from './support';

/** The PDF's dates fixed, TeX's clock the real one (FORCE_SOURCE_DATE=0: texmfmp.c 2482-2502). */
const PASS_DATES = { SOURCE_DATE_EPOCH: CHECK_PASS_EPOCH, FORCE_SOURCE_DATE: '0' };
/** What a trusted workspace in live mode with the setting on gives prepareCompile (pipeline.ts, nextPassContext). */
const LIVE: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'off', preambleFormat: true };
/** Today as TeX prints it in these passes: \the\year-\the\month-\the\day. */
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

function service(): EngineService {
  const s = new EngineService({
    modulePath: path.join(root, 'dist', 'engine-host.js'),
    // The PDF's dates fixed for every pass; the check sets its own (the dump on the real clock, its passes fixed).
    assets: () => {
      const a = bundledEngineAssets(root);
      return a ? { ...a, env: PASS_DATES } : null;
    },
    idleMinutes: () => 0,
    log: () => undefined,
  });
  s.execArgv = ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')];
  return s;
}

/** The outputs of a pass on the format and of a normal pass, compared by the rule (header). */
interface Comparison {
  used: boolean;
  fallback?: string;
  pdf: boolean;
  state: boolean;
  synctex: boolean;
  problems: boolean;
  readFiles: boolean;
  cached: CompileResult;
  normal: CompileResult;
}
const identical = (c: Comparison) => c.pdf && c.state && c.synctex && c.problems && c.readFiles;
const stateOf = (r: CompileResult) => JSON.stringify(r.state.map((f) => [f.path, Buffer.from(f.data).toString('base64')]).sort());
const synctexOf = (r: CompileResult, main: string) => (r.synctex ? synctexByPathAndLine(gunzipSync(r.synctex).toString('utf8'), '/project', path.posix.join('/project', path.posix.dirname(main))) : null);
const problemsOf = (r: CompileResult, p: PreparedCompile) => diagnosticsFor(r, p).map((d) => `${d.file}:${d.line}:${d.severity}:${d.message}`);

/** One document of a fixture: a project folder on disk, its main file, and the state its compiles carry. */
class Doc {
  state: DocumentState | undefined;
  readonly key: string;
  /** Whether the quick passes also carry prepareNext.early (the next pass started early, where the format does not act). */
  early = false;
  constructor(
    private readonly engine: EngineService,
    readonly folder: string,
    readonly main: string,
    private readonly packages: PackageContext | undefined,
    private readonly texmfFiles: ProjectFile[] = [],
  ) {
    this.key = `file:///${folder.replace(/\\/g, '/')}`;
  }

  text(): string {
    return readFileSync(path.join(this.folder, this.main), 'latin1');
  }

  async prepare(text: string, pass: 'quick' | 'full', prepareNext: boolean): Promise<PreparedCompile> {
    const prepared = await prepareCompile({
      fs: nodeFs(this.folder),
      mainRel: this.main,
      engineSetting: 'pdflatex',
      overrides: new Map([[this.main, new Uint8Array(Buffer.from(text, 'latin1'))]]),
      previous: this.state,
      pass,
      packages: this.packages,
      ...(prepareNext ? { nextPass: LIVE } : {}),
    });
    if (this.early && prepared.job.prepareNext) {
      prepared.job.prepareNext = { ...prepared.job.prepareNext, early: true };
    }
    if (this.texmfFiles.length > 0) {
      prepared.job.texmfFiles = [...(prepared.job.texmfFiles ?? []), ...this.texmfFiles];
    }
    return prepared;
  }

  async compile(text: string, pass: 'quick' | 'full', prepareNext: boolean): Promise<{ prepared: PreparedCompile; result: CompileResult }> {
    const prepared = await this.prepare(text, pass, prepareNext);
    const { result } = await this.engine.compile(prepared.job, this.key);
    return { prepared, result };
  }

  /** A first compile (full), whose state the quick passes carry. */
  async cold(text = this.text()): Promise<CompileResult> {
    const { prepared, result } = await this.compile(text, 'full', false);
    if (result.ok) {
      this.state = nextState(result, prepared);
    }
    return result;
  }

  /** Two quick passes with prepareNext on `text`, then the check's record (null when none ran). */
  async prime(text = this.text()): Promise<PreambleCheckRecord | null> {
    const before = (await this.engine.preambleStatus(true))?.checksRun ?? 0;
    await this.compile(text, 'quick', true);
    await this.compile(text, 'quick', true);
    const status = await this.engine.preambleStatus(true);
    return status && status.checksRun > before ? (status.checks.at(-1) ?? null) : null;
  }

  /** A quick pass with prepareNext and the same job as a normal pass, compared; the normal pass's state carries on. */
  async compare(text: string): Promise<Comparison> {
    const c = await this.compile(text, 'quick', true);
    const n = await this.compile(text, 'quick', false);
    const result: Comparison = {
      used: c.result.preamble !== undefined,
      ...(c.result.preambleFallback ? { fallback: c.result.preambleFallback } : {}),
      // Two passes without a PDF (a fatal error) count as the same.
      pdf: c.result.pdf === null ? n.result.pdf === null : n.result.pdf !== null && Buffer.compare(c.result.pdf, n.result.pdf) === 0,
      state: stateOf(c.result) === stateOf(n.result),
      synctex: JSON.stringify(synctexOf(c.result, this.main)) === JSON.stringify(synctexOf(n.result, this.main)),
      problems: JSON.stringify(problemsOf(c.result, c.prepared)) === JSON.stringify(problemsOf(n.result, n.prepared)),
      readFiles: JSON.stringify(mergedReadFiles(c.result)) === JSON.stringify(n.result.readFiles ?? []),
      cached: c.result,
      normal: n.result,
    };
    if (n.result.ok) {
      this.state = nextState(n.result, n.prepared);
    }
    return result;
  }
}

/** A document's text with `body` in place of everything between \begin{document} and \end{document}. */
const withBody = (text: string, body: string) => text.replace(/(\\begin\{document\}[^\n]*\n)[\s\S]*(\\end\{document\})/, (_m, a: string, b: string) => `${a}${body}\n${b}`);
/** `text` with `line` added right after its \begin{document} line. */
const afterBegin = (text: string, line: string) => text.replace(/(^\\begin\{document\}[^\n]*\n)/m, `$1${line}\n`);
const art = (preamble: string, body = 'Hello, world.') => `\\documentclass{article}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;

describe('the pdfLaTeX preamble format, on the engine', function () {
  this.timeout(900000);
  let engine: EngineService;
  let tmp = '';
  let packages: PackageContext | undefined;
  const results: Record<string, unknown> = {};
  let n = 0;

  before(async function () {
    if (!stagedEngine(this)) {
      return;
    }
    const index = readFileSync(path.join(root, 'dist', 'data', 'core.index.json'), 'utf8');
    assert.ok(index.includes(MYLATEXFORMAT_PATHS[0].slice(1)), `the staged core data has no ${MYLATEXFORMAT_PATHS[0]}: the preamble format needs it there (docs/DEVELOPING.md, "The data sets")`);
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-preamble-'));
    engine = service();
    packages = await testPackages();
  });

  after(async () => {
    await engine?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    record('preamble', results);
    console.log(`      results: ${writeResults()}`);
  });

  /** A project folder with `files`; the main file is main.tex unless named. */
  function project(files: Record<string, string | Uint8Array>, main = 'main.tex', texmf: ProjectFile[] = []): Doc {
    const folder = path.join(tmp, `doc${++n}`);
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      writeFileSync(path.join(folder, name), typeof data === 'string' ? Buffer.from(data, 'latin1') : data);
    }
    return new Doc(engine, folder, main, packages, texmf);
  }

  /** The common fixture: first compile, prime, then each text compared. */
  async function run(name: string, doc: Doc, texts: string[], primeText = doc.text()): Promise<{ check: PreambleCheckRecord | null; comparisons: Comparison[] }> {
    const cold = await doc.cold(primeText);
    assert.ok(cold.ok || cold.pdf, `${name}: the first compile failed: ${cold.error ?? ''}`);
    const check = await doc.prime(primeText);
    const comparisons: Comparison[] = [];
    for (const t of texts) {
      comparisons.push(await doc.compare(t));
    }
    results[name] = {
      check: check && { outcome: check.outcome, reason: check.reason, dumpCheck: check.dumpCheck, ms: check.ms },
      comparisons: comparisons.map((c) => ({ used: c.used, fallback: c.fallback, identical: identical(c), pdf: c.pdf, state: c.state, synctex: c.synctex, problems: c.problems, readFiles: c.readFiles })),
    };
    return { check, comparisons };
  }

  /** Stored, used for every text, and every pass identical to a normal one. */
  async function expectUsed(name: string, doc: Doc, texts: string[], primeText?: string): Promise<{ check: PreambleCheckRecord; comparisons: Comparison[] }> {
    const { check, comparisons } = await run(name, doc, texts, primeText);
    assert.equal(check?.outcome, 'stored', `${name}: ${check?.reason ?? 'no check ran'} [${check?.dumpCheck ?? ''}]`);
    comparisons.forEach((c, i) => {
      assert.ok(c.used, `${name}, text ${i + 1}: the pass did not use the format (${c.fallback ?? 'no fallback'})`);
      assert.ok(identical(c), `${name}, text ${i + 1}: ${JSON.stringify({ pdf: c.pdf, state: c.state, synctex: c.synctex, problems: c.problems, readFiles: c.readFiles })}`);
    });
    return { check: check as PreambleCheckRecord, comparisons };
  }

  /** Refused (no format), and every later pass a normal one. */
  async function expectRefused(name: string, doc: Doc, why: RegExp, texts: string[] = [doc.text()]): Promise<PreambleCheckRecord> {
    const { check, comparisons } = await run(name, doc, texts);
    assert.equal(check?.outcome, 'refused', `${name}: ${check?.outcome ?? 'no check ran'} [${check?.dumpCheck ?? ''}]`);
    assert.match(`${check?.reason ?? ''} ${check?.dumpCheck ?? ''}`, why);
    for (const c of comparisons) {
      assert.equal(c.used, false, `${name}: a refused preamble's format was used`);
      assert.ok(identical(c), `${name}: two normal passes differ`);
    }
    return check as PreambleCheckRecord;
  }

  // ---- The benchmark's four pdfLaTeX documents, with body edits (a word, a label, a citation, a figure) ----

  it('the four benchmark documents: stored, and every pass after a body edit is identical to a normal pass', async () => {
    const bench = (await materializeBenchSet(path.join(tmp, 'bench'))).filter((d) => ['article', 'bib', 'beamer', 'long'].includes(d.id));
    for (const b of bench) {
      const doc = new Doc(engine, b.folder, b.main, packages);
      const t = doc.text();
      const edits =
        b.id === 'bib'
          ? [
              t,
              afterBegin(t, 'A word added, speedword1.'),
              t.replace(/(\\section\{[^}]*\})/, '$1\\label{sec:new} See Section~\\ref{sec:new}.'),
              t.replace(/(\\section\{[^}]*\})/, `$1 A new citation~\\cite{${/@\w+\{([^,]+),/.exec(readFileSync(path.join(b.folder, 'paper.bib'), 'utf8'))?.[1]}}.`),
              t.replace(/(\\section\{[^}]*\})/, '$1\n\\begin{figure}\\centering\\includegraphics[width=2cm]{fig-response}\\caption{A new figure.}\\label{fig:new}\\end{figure}\n'),
            ]
          : b.id === 'beamer'
            ? [t, t.replace(/(\\begin\{frame\}[^\n]*\n)/, '$1A word added, speedword1.\n')]
            : [t, afterBegin(t, 'A word added, speedword1.'), afterBegin(t, '\\section{Added}\\label{sec:added} See Section~\\ref{sec:added}.')];
      await expectUsed(`bench ${b.id}`, doc, edits);
    }
  });

  // ---- What P must show: 1, beamer's missing 0 g 0 G ----

  it("xcolor's \\color{black} on the current page (beamer's missing 0 g 0 G): carried into the format, identical", async () => {
    const doc = project({ 'main.tex': art('\\usepackage{xcolor}', 'Hello \\textcolor{red}{red} world.') });
    const { check, comparisons } = await expectUsed('xcolor page node', doc, [doc.text(), withBody(doc.text(), 'Now \\textcolor{blue}{blue}.')]);
    assert.match(check.dumpCheck ?? '', /page carried/);
    // The normal pass ships the colour push at the top of page 1; so does the pass on the format.
    assert.ok(comparisons.every((c) => c.pdf));
  });

  it('an .eps figure in the body (converted by the figure step): stored, used and identical', async () => {
    // The check's passes take the figure from the engine host's cache only (docs/DESIGN.md, "Figures"); the first
    // compile converted it, so both passes mount the same cached PDF.
    const eps = '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 144 72\n%%EndComments\nshowpage\n';
    const doc = project({ 'main.tex': art('\\usepackage{graphicx}', '\\includegraphics{fig}\n\nHello.'), 'fig.eps': eps });
    const { comparisons } = await expectUsed('eps-figure', doc, [withBody(doc.text(), '\\includegraphics{fig}\n\nHello again.')]);
    assert.deepEqual(comparisons[0].cached.figures?.map((f) => f.status), ['cached']);
    assert.match(comparisons[0].normal.log, /<fig-eps-converted-to\.pdf, id=\d+, 144\.54pt x 72\.27pt>/);
  });

  it('a page that holds a box at the dump (not only whatsits and marks): refused', async () => {
    await expectRefused('page with a box', project({ 'main.tex': art('\\hbox{}') }), /page box/);
  });

  it('a page that holds only a mark and whatsits: carried, identical', async () => {
    const doc = project({ 'main.tex': art('\\mark{preamble mark}\\special{comment: x}', 'Hello.') });
    await expectUsed('page with a mark', doc, [doc.text(), afterBegin(doc.text(), 'More.')]);
  });

  // ---- What P must show: 2, the dump-time check ----

  it("refuses each primitive whose state a format does not keep: plain name, the kernel's copies, \\pdfprimitive and \\tex_primitive:D", async () => {
    const cases: [string, string, RegExp][] = [
      ['pdfmapline', '\\pdfmapline{+cmr10 CMR10 <cmr10.pfb}', /pdfmapline/],
      ['pdfmapfile', '\\pdfmapfile{+pdftex.map}', /pdfmapfile/],
      ['pdfinfo', '\\pdfinfo{/Title (A title)}', /pdfinfo/],
      ['pdfcatalog', '\\pdfcatalog{/PageMode /UseNone}', /pdfcatalog/],
      ['pdfnames', '\\pdfnames{/Dests []}', /pdfnames/],
      ['pdftrailer', '\\pdftrailer{/Extra 1}', /pdftrailer/],
      ['tex_pdfcatalog:D', '\\ExplSyntaxOn \\tex_pdfcatalog:D {/PageMode /UseNone} \\ExplSyntaxOff', /pdfcatalog/],
      ['pdfprimitive', '\\pdfprimitive\\pdfinfo{/Author (Me)}', /pdfinfo/],
      ['seed', '\\pdfsetrandomseed 42', /random seed set/],
      ['form', '\\setbox0\\hbox{x}\\pdfxform0', /forms 1/],
      // The 2026 kernel's copies whose names drop "pdf" (expl3-code.tex 764-796), and its \tex_primitive:D.
      ['tex_primitive:D', '\\csname tex_primitive:D\\endcsname\\pdfmapline{+cmr10 CMR10 <cmr10.pfb}', /pdfmapline/],
      ['tex_copyfont:D', '\\font\\T=cmr10 \\csname tex_copyfont:D\\endcsname\\Tcopy\\T', /pdfcopyfont/],
      ['tex_fontexpand:D', '\\font\\T=cmr10 \\csname tex_fontexpand:D\\endcsname\\T 20 20 5 autoexpand', /pdffontexpand/],
      ['tex_setrandomseed:D', '\\csname tex_setrandomseed:D\\endcsname 42', /pdfsetrandomseed/],
      ['letterspacefont', '\\font\\T=cmr10 \\letterspacefont\\Tspaced\\T 100', /letterspacefont/],
      // A read stream left open: a format does not keep it (mylatexformat reopens only \openout's streams).
      ['open read stream', '\\newread\\data\\openin\\data=data.txt', /read streams 1/],
      // A box kept in register 32767, which the page capture uses.
      ['box 32767', '\\setbox32767\\hbox{kept}', /page register/],
    ];
    for (const [name, line, why] of cases) {
      await expectRefused(`refused: ${name}`, project({ 'main.tex': art(line), 'data.txt': 'one line\n' }), why);
    }
  });

  it('filecontents in the preamble: refused (its text reaches the page during the dump)', async () => {
    const doc = project({ 'main.tex': art('\\begin{filecontents*}[overwrite]{numbers.dat}\n1 2\n\\end{filecontents*}', 'Body.') });
    await expectRefused('refused: filecontents', doc, /page box/);
  });

  it('\\pdfnoligatures in the preamble (font_info, which a format keeps): used and identical', async () => {
    const doc = project({ 'main.tex': art('\\font\\T=cmr10 \\pdfnoligatures\\T', '{\\T office} office.') });
    await expectUsed('pdfnoligatures', doc, [doc.text(), withBody(doc.text(), '{\\T affluent office} office.')]);
  });

  it('text or a comment after \\begin{document} on its line: no check at all; spaces there are fine', async () => {
    // A comment hides the line's end, so mylatexformat's scan takes the next line with it, and that line's last word
    // runs into the following line's first (a first run of this fixture, with the comment allowed: after "More." was
    // added on the next line, the PDF and the SyncTeX records of the pass on the format differed).
    for (const [name, line] of [
      ['text after begin document', '\\begin{document}Hello.'],
      ['comment after begin document', '\\begin{document} % the body'],
    ]) {
      const text = `\\documentclass{article}\n\\usepackage{amsmath}\n${line}\nMore.\nHello.\n\\end{document}\n`;
      const doc = project({ 'main.tex': text });
      await doc.cold();
      const check = await doc.prime();
      assert.equal(check, null, `${name}: a check ran for a document mylatexformat would get wrong`);
      const c = await doc.compare(text);
      assert.equal(c.used, false);
      assert.ok(identical(c));
      results[name] = { check, used: c.used };
    }
    const spaces = project({ 'main.tex': '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}   \nHello.\n\\end{document}\n' });
    await expectUsed('begin document with spaces after it', spaces, [spaces.text(), afterBegin(spaces.text(), 'More.')]);
  });

  it('transparent makes a colour stack in the preamble: refused by the probe', async function () {
    await needAddOn(this);
    await expectRefused('refused: transparent', project({ 'main.tex': art('\\usepackage{transparent}', 'Plain text.') }), /stacks 1/, [art('\\usepackage{transparent}', 'Some {\\transparent{0.5} faint} text.')]);
  });

  it('\\DocumentMetadata: the run never reaches the dump, so there is no format', async () => {
    const doc = project({ 'main.tex': `\\DocumentMetadata{}\n${art('')}` });
    await expectRefused('refused: DocumentMetadata', doc, /ended before|no format|error|refused/);
  });

  // ---- What P must show: 3, a pass whose log shows a problem its check did not have ----

  // A state a format loses that only the body shows: a font's \lpcode (pdfTeX keeps no font array in a format and
  // sets each font's \lpcode base to 0 when it loads one, pdftex.ch 311-342), read back in the body.
  const LPCODE = '\\font\\T=cmr10 \\lpcode\\T`A=100';
  const LOST = '\\ifnum\\lpcode\\T`A=0 \\errmessage{the lpcode is lost}\\fi';
  const marked = async () => (await engine.preambleStatus())?.notCacheable.length ?? 0;

  it('lost state the check\'s own pass shows (its log has a problem the normal pass lacks): refused', async () => {
    await expectRefused('refused: lost state at the check', project({ 'main.tex': art(LPCODE, `${LOST} Body.`) }), /logged a problem the normal pass did not: .*the lpcode is lost/);
  });

  it('lost state shown only by a later edit: the pass is thrown away, run normally, marked', async () => {
    const doc = project({ 'main.tex': art(LPCODE, 'Body.') });
    await expectUsed('lost state: check', doc, []);
    const before = await marked();
    const errorEdit = withBody(doc.text(), `${LOST} Body.`);
    const c = await doc.compare(errorEdit);
    assert.equal(c.used, false);
    assert.match(c.fallback ?? '', /logged a problem/);
    assert.ok(identical(c), 'the thrown-away pass was replaced by a normal one');
    assert.equal(await marked(), before + 1, 'the key is marked not cacheable');
    const again = await doc.compare(errorEdit);
    assert.equal(again.used, false, 'a marked key is not used again');
    results['lost state: error'] = { fallback: c.fallback, identical: identical(c) };
  });

  it('a pass on the format with no PDF (lost state that ends the run): run again normally, marked', async () => {
    const doc = project({ 'main.tex': art(LPCODE, 'Open.') });
    await expectUsed('no PDF: check', doc, []);
    const before = await marked();
    // On the format \lpcode is 0, so the pass reads the terminal, which ends a nonstop run; the normal pass skips it.
    const c = await doc.compare(withBody(doc.text(), '\\ifnum\\lpcode\\T`A=0 \\read16 to\\x\\fi Read.'));
    assert.equal(c.used, false);
    assert.match(c.fallback ?? '', /made no PDF/);
    assert.ok(c.normal.ok && identical(c));
    assert.equal(await marked(), before + 1);
    results['lost state: no PDF'] = { fallback: c.fallback, identical: identical(c) };
  });

  it("the user's own error: the normal pass shows it too, so the format stays and accepts that problem only", async () => {
    const doc = project({ 'main.tex': art(LPCODE, 'Fine.') });
    await expectUsed('own error: check', doc, []);
    const typo = withBody(doc.text(), 'A typo: \\typo here.');
    const first = await doc.compare(typo);
    assert.equal(first.used, false);
    assert.match(first.fallback ?? '', /logged a problem/);
    const second = await doc.compare(withBody(doc.text(), 'A typo: \\typo here, and other words after it.'));
    assert.ok(second.used, `the format was dropped for the user's own error (${second.fallback ?? ''})`);
    assert.ok(identical(second));
    // Lost state that shows as an error of the same kind (an undefined command) is not the accepted problem.
    const before = await marked();
    const third = await doc.compare(withBody(doc.text(), 'A typo: \\typo here.\n\\ifnum\\lpcode\\T`A=0 \\lostlpcode\\fi Lost.'));
    assert.equal(third.used, false, 'lost state passed as the accepted typo');
    assert.match(third.fallback ?? '', /logged a problem its check did not have: .*lostlpcode/);
    assert.ok(identical(third));
    assert.equal(await marked(), before + 1);
    results['own error'] = { first: first.fallback, secondUsed: second.used, third: third.fallback, identical: identical(second) && identical(third) };
  });

  it('both passes fail: the format stays when each problem of its pass is the normal pass\'s too, else it is marked', async () => {
    const doc = project({ 'main.tex': art(LPCODE, 'Fine.') });
    await expectUsed('both fail: check', doc, []);
    const missing = withBody(doc.text(), 'Before.\n\\input{nosuchfilehere}');
    const own = await doc.compare(missing);
    assert.equal(own.used, false);
    assert.equal(own.cached.ok || own.normal.ok, false, 'both passes fail');
    assert.ok(identical(own));
    const fixed = await doc.compare(withBody(doc.text(), 'Before.'));
    assert.ok(fixed.used, `the format was dropped for the user's own fatal error (${fixed.fallback ?? ''})`);
    const before = await marked();
    const extra = await doc.compare(withBody(doc.text(), `Before.\n${LOST}\n\\input{nosuchfilehere}`));
    assert.equal(extra.used, false);
    assert.equal(extra.cached.ok || extra.normal.ok, false);
    assert.equal(await marked(), before + 1, 'a problem only the pass on the format had was accepted');
    results['both fail'] = { own: own.fallback, fixedUsed: fixed.used, extra: extra.fallback };
  });

  // ---- What P must show: 4, edits made after the dump ----

  it('later edits: \\pgfdeclareimage used only later, \\input glyphtounicode, a kernel colour command used only later', async () => {
    const png = tinyPng(8, 8);
    const pgf = project({ 'main.tex': art('\\usepackage{pgf}\n\\pgfdeclareimage[width=1cm]{logo}{dot}', 'Body.'), 'dot.png': png });
    await expectUsed('later: pgfdeclareimage', pgf, [pgf.text(), withBody(pgf.text(), 'Body \\pgfuseimage{logo}.')]);
    const g2u = project({ 'main.tex': art('\\input glyphtounicode\n\\pdfgentounicode=1', 'Body with fi.') });
    await expectUsed('later: glyphtounicode', g2u, [g2u.text(), withBody(g2u.text(), 'Body with ffi, fl and $\\alpha$.')]);
    const kernel = project({ 'main.tex': art('', 'Body.') });
    await expectUsed('later: kernel colour', kernel, [kernel.text(), withBody(kernel.text(), '\\ExplSyntaxOn \\color_select:n {red} \\ExplSyntaxOff Red text.')]);
  });

  it('later edits: cmap and \\pdfmapline are refused at the dump', async () => {
    await expectRefused('later: cmap', project({ 'main.tex': art('\\usepackage{cmap}\n\\usepackage[T1]{fontenc}', 'Body.') }), /pdffontattr|objects/);
    await expectRefused('later: pdfmapline', project({ 'main.tex': art('\\pdfmapline{+cmr10 CMR10 <cmr10.pfb}', 'Body.') }), /pdfmapline/);
  });

  // ---- Dates and the clock: the dump runs on the real clock ----

  it("a date the preamble stores: today's in a pass on the format after an edit, and refused when the check's pass shows it", async () => {
    const store = '\\edef\\storeddate{\\the\\year-\\the\\month-\\the\\day}';
    const doc = project({ 'main.tex': art(store, 'Body.') });
    const { comparisons } = await expectUsed('stored date: used later', doc, [doc.text(), withBody(doc.text(), 'Made on \\storeddate.\\typeout{STORED \\storeddate}')]);
    const line = (r: CompileResult) => r.log.split('\n').find((l) => l.startsWith('STORED ')) ?? '';
    assert.equal(line(comparisons[1].cached), `STORED ${today()}`, 'the format carries another day than today');
    assert.equal(line(comparisons[1].cached), line(comparisons[1].normal));
    // Shown by the check's own passes, which run at a fixed date of another day than the dump's.
    await expectRefused('stored date: shown at the check', project({ 'main.tex': art(store, 'Made on \\storeddate.') }), /PDF of the pass on the format differs/);
  });

  it("pgf's random seed (\\time times \\year when pgfmath loads): today's in the format; drawn at the check, refused", async () => {
    // pgfmathfunctions.random.code.tex 30-37 sets the seed when it loads, so a format keeps the dump's.
    const show = '\\makeatletter\\def\\showseed{\\typeout{SEED \\pgfmath@rnd@z\\space YEAR \\the\\year\\space TIME \\the\\time}}\\makeatother';
    const doc = project({ 'main.tex': art(`\\usepackage{pgf}\n${show}`, 'Body.') });
    const { comparisons } = await expectUsed('pgf seed: used later', doc, [withBody(doc.text(), '\\showseed Body.')]);
    const seed = (r: CompileResult) => {
      const m = /^SEED (\d+) YEAR (\d+) TIME (\d+)/m.exec(r.log);
      assert.ok(m, 'no SEED line');
      return { seed: Number(m[1]), year: Number(m[2]), time: Number(m[3]) };
    };
    const cached = seed(comparisons[0].cached);
    const normal = seed(comparisons[0].normal);
    assert.equal(cached.year, new Date().getFullYear());
    assert.equal(normal.seed, normal.time * normal.year, "the normal pass's seed is its own time");
    assert.equal(cached.seed % cached.year, 0, `the format's seed ${cached.seed} is not from this year`);
    const dumpTime = cached.seed / cached.year;
    assert.ok(dumpTime <= cached.time && cached.time - dumpTime < 60, `the format's seed is from minute ${dumpTime}, the pass ran at minute ${cached.time}`);
    results['pgf seed'] = { cached, normal };
    await expectRefused('pgf seed: drawn at the check', project({ 'main.tex': art('\\usepackage{pgf}', '\\pgfmathparse{rnd}Random: \\pgfmathresult.') }), /PDF of the pass on the format differs/);
  });

  // ---- The dump's state: the page capture, \begin, the state files' paths ----

  it('after the page capture: \\deadcycles, \\outputpenalty and \\@holdpg as in a normal pass, on page 1 and after a page break', async () => {
    const preamble = '\\usepackage{xcolor}\n\\makeatletter\\def\\holdstate{\\ifvoid\\@holdpg void\\else full\\fi}\\makeatother\n\\def\\state{dead cycles \\the\\deadcycles, output penalty \\the\\outputpenalty, hold \\holdstate}';
    const doc = project({ 'main.tex': art(preamble, 'Start: \\state.\\typeout{STATE \\state}\n\\clearpage\nAfter: \\state.\\typeout{STATE \\state}') });
    const { check, comparisons } = await expectUsed('page capture state', doc, [doc.text(), withBody(doc.text(), 'Start: \\textcolor{red}{\\state}.\n\\clearpage\nAfter: \\state.')]);
    assert.match(check.dumpCheck ?? '', /page carried/);
    const states = (r: CompileResult) => r.log.split('\n').filter((l) => l.startsWith('STATE '));
    assert.deepEqual(states(comparisons[0].cached), states(comparisons[0].normal));
    results['page capture state'] = states(comparisons[0].normal);
  });

  it("a \\begin the preamble patched: kept and \\protected (\\apptocmd), refused when the patch runs before mylatexformat's test (\\pretocmd)", async () => {
    const patched = (how: string) => `\\usepackage{etoolbox}\n\\newcounter{begins}\n\\makeatletter\\${how}{\\begin}{\\stepcounter{begins}}{}{\\errmessage{patch failed}}\\makeatother`;
    // Code put in front ran when the dump reached \begin{document} and would run again in every pass on the format
    // (a first run of this fixture, with \pretocmd: "Begins: 2" on the format, 1 in a normal pass).
    await expectRefused('patched begin: in front', project({ 'main.tex': art(patched('pretocmd'), 'Begins: \\thebegins.') }), /begin prepended/);
    const doc = project({ 'main.tex': art(patched('apptocmd'), 'Begins: \\thebegins.\\typeout{BEGINS \\thebegins}') });
    // \typeout, not \show: \show logs an error line, which the check's pass did not have.
    const quote = withBody(doc.text(), '\\begin{quote}Quoted.\\end{quote}\nBegins: \\thebegins.\\typeout{BEGINS \\thebegins}\\typeout{BEGIN IS \\meaning\\begin}');
    const { comparisons } = await expectUsed('patched begin', doc, [doc.text(), quote]);
    const begins = (r: CompileResult) => /^BEGINS (\d+)/m.exec(r.log)?.[1];
    assert.ok(!comparisons[0].normal.log.includes('patch failed'), 'the patch failed in a normal pass, so the fixture shows nothing');
    assert.equal(begins(comparisons[1].normal), '2');
    assert.equal(begins(comparisons[1].cached), '2', 'the patch was lost in the format');
    const meaning = (r: CompileResult) => r.log.split('\n').find((l) => l.startsWith('BEGIN IS ')) ?? '';
    assert.match(meaning(comparisons[1].cached), /^BEGIN IS \\protected macro:.*stepcounter/);
    assert.equal(meaning(comparisons[1].cached), meaning(comparisons[1].normal));
  });

  it('a state file \\IfFileExists looks for (\\jobname.toc): when it appears, the old format is not used', async () => {
    const doc = project({ 'main.tex': art('\\IfFileExists{\\jobname.toc}{\\def\\tocstate{a toc}}{\\def\\tocstate{no toc}}', 'State: \\tocstate.') });
    await expectUsed('toc: before', doc, [doc.text()]);
    const withToc = withBody(doc.text(), '\\tableofcontents\n\\section{One}\nState: \\tocstate.');
    // This pass writes main.toc; the next pass carries it, so its key has another list of state files.
    const writes = await doc.compare(withToc);
    assert.ok(writes.used && identical(writes), JSON.stringify({ used: writes.used, fallback: writes.fallback }));
    assert.ok(writes.normal.state.some((f) => f.path.endsWith('.toc')), 'no .toc was written');
    const next = await doc.compare(withToc);
    assert.equal(next.used, false, 'the format made without a .toc was used');
    assert.ok(identical(next));
    results['IfFileExists toc'] = { firstUsed: writes.used, nextUsed: next.used };
  });

  // ---- Where the next pass starts early, the format does not act ----

  it('a job that also carries prepareNext.early: no check, and no use of a stored format', async () => {
    const doc = project({ 'main.tex': art('\\usepackage{amsmath}', 'Early.') });
    await doc.cold();
    doc.early = true;
    assert.equal(await doc.prime(), null, 'a check ran for a job the early run serves');
    doc.early = false;
    const check = await doc.prime();
    assert.equal(check?.outcome, 'stored', check?.reason);
    doc.early = true;
    const c = await doc.compare(doc.text());
    assert.equal(c.used, false, 'a stored format was used where the next pass starts early');
    assert.ok(identical(c));
    doc.early = false;
    assert.ok((await doc.compare(doc.text())).used, 'without prepareNext.early the format serves again');
    results['prepareNext.early'] = { used: c.used };
  });

  // ---- Objects and images: immediate ones are caught by the check, the others carried ----

  it('an immediate \\pdfobj, \\pdfxform or \\pdfximage in the preamble: no format is used, every pass is a normal one', async () => {
    const png = tinyPng(8, 8);
    for (const [name, line, body] of [
      ['immediate pdfobj', '\\immediate\\pdfobj{(hello)}\\edef\\myobj{\\the\\pdflastobj}', 'Body \\pdfannot width 1cm height 1cm depth 0pt {/Subtype /Text /Contents \\myobj\\space 0 R}.'],
      ['immediate pdfxform', '\\setbox0\\hbox{X}\\immediate\\pdfxform0 \\edef\\myform{\\the\\pdflastxform}', 'Body \\pdfrefxform\\myform.'],
      ['immediate pdfximage', '\\immediate\\pdfximage{dot.png}\\edef\\myimg{\\the\\pdflastximage}', 'Body \\pdfrefximage\\myimg.'],
    ]) {
      const doc = project({ 'main.tex': art(line, body), 'dot.png': png });
      const { check, comparisons } = await run(name, doc, [doc.text()]);
      assert.notEqual(check?.outcome, 'stored', `${name}: stored`);
      assert.equal(comparisons[0].used, false);
      assert.ok(identical(comparisons[0]));
    }
  });

  it('a reserved object filled in the body, a lazy object and a user image used only after a later edit: identical', async () => {
    const png = tinyPng(8, 8);
    const reserved = project({ 'main.tex': art('\\pdfobj reserveobjnum \\edef\\myobj{\\the\\pdflastobj}', 'Body \\pdfobj useobjnum \\myobj {(filled)}\\pdfrefobj\\myobj.') });
    await expectUsed('object: reserved', reserved, [reserved.text()]);
    const lazy = project({ 'main.tex': art('\\pdfobj{(hello)}\\edef\\myobj{\\the\\pdflastobj}', 'Body.') });
    await expectUsed('object: lazy, used later', lazy, [lazy.text(), withBody(lazy.text(), 'Body \\pdfrefobj\\myobj\\pdfannot width 1cm height 1cm depth 0pt {/Subtype /Text /Contents \\myobj\\space 0 R}.')]);
    const image = project({ 'main.tex': art('\\pdfximage{dot.png}\\edef\\myimg{\\the\\pdflastximage}', 'Body.'), 'dot.png': png });
    await expectUsed('image: lazy, used later', image, [image.text(), withBody(image.text(), 'Body \\pdfrefximage\\myimg.')]);
  });

  it('the key covers an image the preamble declared: new bytes, and the old format is not used', async () => {
    const doc = project({ 'main.tex': art('\\usepackage{pgf}\n\\pgfdeclareimage{logo}{dot}', 'Body \\pgfuseimage{logo}.'), 'dot.png': tinyPng(8, 8) });
    await expectUsed('image key: before', doc, [doc.text()]);
    writeFileSync(path.join(doc.folder, 'dot.png'), tinyPng(16, 4));
    const c = await doc.compare(doc.text());
    assert.equal(c.used, false, 'the format made with the old image was used');
    assert.ok(identical(c));
    results['image key: after'] = { used: c.used, identical: identical(c) };
  });

  // ---- The key, the inputs, the check job, and what mylatexformat touches ----

  it('\\jobname, \\makeindex, a preamble warning, and \\everyjob set by the preamble: identical', async () => {
    const jobname = project({ 'main.tex': art('\\edef\\myjob{\\jobname}', 'Job: \\myjob.') });
    await expectUsed('jobname', jobname, [jobname.text(), afterBegin(jobname.text(), 'Again: \\myjob.')]);
    const index = project({ 'main.tex': art('\\usepackage{makeidx}\n\\makeindex', 'Body\\index{body}.') });
    await expectUsed('makeindex', index, [index.text(), withBody(index.text(), 'Body\\index{body} and more\\index{more}.')]);
    const warning = project({ 'main.tex': art('\\PackageWarningNoLine{fixture}{A warning from the preamble}', 'Body.') });
    const w = await expectUsed('preamble warning', warning, [warning.text()]);
    assert.ok(problemsOf(w.comparisons[0].cached, await warning.prepare(warning.text(), 'quick', true)).some((p) => p.includes('A warning from the preamble')), 'the preamble warning is in the merged Problems list');
    const everyjob = project({ 'main.tex': art('\\everyjob\\expandafter{\\the\\everyjob\\gdef\\userjob{ran}}', 'Hook: \\ifdefined\\userjob ran\\else not run\\fi.') });
    await expectUsed('everyjob', everyjob, [everyjob.text(), afterBegin(everyjob.text(), 'Again.')]);
  });

  it('\\input{macros}: an edit there gives no use of the old format, and the file stays watched', async () => {
    const doc = project({ 'main.tex': art('\\input{macros}', 'Macro: \\phrase.'), 'macros.tex': '\\newcommand\\phrase{first}\n' });
    const { comparisons } = await expectUsed('input macros', doc, [doc.text()]);
    assert.ok(mergedReadFiles(comparisons[0].cached).includes('macros.tex'), 'macros.tex dropped out of the watched files');
    writeFileSync(path.join(doc.folder, 'macros.tex'), '\\newcommand\\phrase{second}\n');
    const c = await doc.compare(doc.text());
    assert.equal(c.used, false, 'the format with the old macros was used');
    assert.ok(identical(c));
  });

  it("a user package (the package folder): used; a change to it gives no use of the old format", async () => {
    const sty = (v: string) => [{ path: 'tex/latex/mypkg/mypkg.sty', data: new Uint8Array(Buffer.from(`\\ProvidesPackage{mypkg}\\newcommand\\mine{${v}}\n`)) }];
    const doc = project({ 'main.tex': art('\\usepackage{mypkg}', 'Mine: \\mine.') }, 'main.tex', sty('one'));
    await expectUsed('user package', doc, [doc.text()]);
    const changed = new Doc(engine, doc.folder, doc.main, packages, sty('two'));
    changed.state = doc.state;
    const c = await changed.compare(doc.text());
    assert.equal(c.used, false, 'the format made with the old package was used');
    assert.ok(identical(c));
  });

  it('an add-on package (the Extra Packages add-on mounted): used and identical', async function () {
    await needAddOn(this);
    const doc = project({ 'main.tex': art('\\usepackage{lipsum}', '\\lipsum[1]') });
    await expectUsed('add-on package', doc, [doc.text(), withBody(doc.text(), '\\lipsum[2]')]);
  });

  it('a file \\IfFileExists looks for and finds later: the old format is not used', async () => {
    const doc = project({ 'main.tex': art('\\IfFileExists{extra.tex}{\\input{extra}}{\\newcommand\\extra{none}}', 'Extra: \\extra.') });
    await expectUsed('IfFileExists: before', doc, [doc.text()]);
    writeFileSync(path.join(doc.folder, 'extra.tex'), '\\newcommand\\extra{found}\n');
    const c = await doc.compare(doc.text());
    assert.equal(c.used, false);
    assert.ok(identical(c));
    results['IfFileExists: after'] = { used: c.used, identical: identical(c) };
  });

  it('an XeLaTeX document: no dump is tried', async () => {
    const doc = project({ 'main.tex': '\\documentclass{article}\n\\usepackage{fontspec}\n\\begin{document}\nX.\n\\end{document}\n' });
    await doc.cold();
    const check = await doc.prime();
    assert.equal(check, null, 'a check ran for XeLaTeX');
    const c = await doc.compare(doc.text());
    assert.equal(c.used, false);
    results.xelatex = { check, used: c.used };
  });

  it('a cancelled build: a compile cancels the running check, which stores and marks nothing', async () => {
    const doc = project({ 'main.tex': art('\\usepackage{tikz}', 'Body.') });
    await doc.cold();
    const before = (await engine.preambleStatus(true))?.checksRun ?? 0;
    await doc.compile(doc.text(), 'quick', true);
    await doc.compile(doc.text(), 'quick', true);
    // The check is running now; a compile (any compile) cancels it.
    await doc.compile(doc.text(), 'full', false);
    const status = await engine.preambleStatus(true);
    const checks = status?.checks.slice(status.checks.length - ((status.checksRun ?? 0) - before)) ?? [];
    assert.deepEqual(checks.map((c) => c.outcome), ['cancelled']);
    results.cancelled = checks;
  });

  it('\\show\\begin on the format says \\protected macro, and the macros mylatexformat and the wrappers touch keep their meaning', async () => {
    // Each wrapped primitive by its plain name and by both of the kernel's copy names (one of the two is undefined for
    // most), \pdfprimitive and its kernel copy, pdftexcmds' \pdf@primitive (hyperref loads it), and the macros
    // mylatexformat redefines while it dumps.
    const wrapped = WRAPPED_PRIMITIVES.flatMap((p) => [p, `tex_${p}:D`, `tex_${withoutPdf(p)}:D`]);
    const names = [...new Set(['begin', 'end', 'document', 'enddocument', 'openout', 'immediate', 'input', '@@input', 'listfiles', '@dofilelist', 'protect', 'makeatletter', 'endofdump', 'pdfprimitive', 'tex_primitive:D', 'pdf@primitive', ...wrapped])];
    const body = ['\\show\\begin', ...names.map((m) => `\\typeout{MEANING ${m} IS \\expandafter\\meaning\\csname ${m}\\endcsname}`), '\\typeout{MEANING everyjob IS \\the\\everyjob}', 'Body.'].join('\n');
    const doc = project({ 'main.tex': art('\\usepackage{xcolor}\n\\usepackage{hyperref}', body) });
    // Primed on this text, so the check's own pass on the format has \show's line too.
    const { comparisons } = await expectUsed('show begin', doc, [doc.text()]);
    const c = comparisons[0];
    const show = (r: CompileResult) => r.log.split('\n').find((l) => l.startsWith('> \\begin=')) ?? '';
    assert.match(show(c.cached), /^> \\begin=\\protected macro:/, show(c.cached));
    assert.equal(show(c.cached), show(c.normal));
    const meanings = (r: CompileResult) => new Map(r.log.split('\n').filter((l) => l.startsWith('MEANING ')).map((l) => [l.slice(8, l.indexOf(' IS ')), l.slice(l.indexOf(' IS ') + 4)]));
    const a = meanings(c.normal);
    const b = meanings(c.cached);
    assert.deepEqual([...a.keys()].sort(), [...names, 'everyjob'].sort(), 'a MEANING line is missing');
    // Strict for the primitives: in a normal pass each name is the primitive itself or undefined, never a macro; the
    // copies the 2026 kernel names without "pdf", \tex_primitive:D and \pdf@primitive are defined.
    for (const p of WRAPPED_PRIMITIVES) {
      for (const name of [p, `tex_${p}:D`, `tex_${withoutPdf(p)}:D`]) {
        assert.ok([`\\${p}`, '\\relax'].includes(a.get(name) ?? ''), `${name}: ${a.get(name)}`);
      }
      assert.equal(a.get(p), `\\${p}`, p);
    }
    for (const [name, primitive] of [['tex_fontexpand:D', 'pdffontexpand'], ['tex_copyfont:D', 'pdfcopyfont'], ['tex_setrandomseed:D', 'pdfsetrandomseed'], ['tex_letterspacefont:D', 'letterspacefont'], ['tex_primitive:D', 'pdfprimitive'], ['pdf@primitive', 'pdfprimitive'], ['pdfprimitive', 'pdfprimitive']]) {
      assert.equal(a.get(name), `\\${primitive}`, name);
    }
    const differ = [...a.keys()].filter((k) => a.get(k) !== b.get(k));
    results['show begin: meanings that differ'] = differ.map((k) => ({ name: k, normal: a.get(k), cached: b.get(k) }));
    // Every name, the primitives and their copies among them, means the same in both passes. (An earlier version
    // allowed \endofdump and \@dofilelist to differ, mylatexformat's own leftovers; no run ever showed them differ.)
    assert.deepEqual(differ, []);
  });

  it("a preamble that reads its own main file's size, date or checksum: refused (the value would go stale)", async () => {
    for (const [name, line] of [
      ['size', '\\edef\\mysize{\\pdffilesize{\\jobname.tex}}'],
      ['date', '\\edef\\mydate{\\pdffilemoddate{\\jobname.tex}}'],
      ['checksum', '\\edef\\mysum{\\pdfmdfivesum file{\\jobname.tex}}'],
    ]) {
      const doc = project({ 'main.tex': art(line, 'Body.') });
      await expectRefused(`main file read: ${name}`, doc, /reads the main file itself/, [doc.text(), afterBegin(doc.text(), 'More text, so the main file changes.')]);
    }
  });

  it('a missing package on the line before \\begin{document}, and with a line after it: no format, the normal error', async () => {
    for (const [name, preamble] of [
      ['last line', '\\usepackage{nosuchpackagehere}'],
      ['a line after it', '\\usepackage{nosuchpackagehere}\n\\newcommand\\x{x}'],
    ]) {
      const doc = project({ 'main.tex': art(preamble, 'Body.') });
      const cold = await doc.cold();
      assert.equal(cold.ok, false, `${name}: the first compile succeeded`);
      // Its quick passes fail too, so no check starts and no format is made; each pass is a normal one with the error.
      const check = await doc.prime();
      assert.equal(check, null, `${name}: a check ran`);
      const c = await doc.compare(doc.text());
      assert.equal(c.used, false);
      const problems = problemsOf(c.cached, await doc.prepare(doc.text(), 'quick', true));
      assert.ok(problems.some((p) => p.includes('nosuchpackagehere.sty')), `${name}: the error is missing: ${problems.join(' | ')}`);
      assert.ok(identical(c), `${name}: two normal passes differ`);
      results[`missing package: ${name}`] = { check, used: c.used, identical: identical(c), ok: c.cached.ok };
    }
  });

  it('a main file whose name has a space (the dump quotes it on its command line): used and identical', async () => {
    const doc = project({ 'my paper.tex': art('\\usepackage{amsmath}', 'Spaced name.') }, 'my paper.tex');
    await expectUsed('main name with a space', doc, [doc.text(), afterBegin(doc.text(), 'More.')]);
  });

  it('\\immediate\\write18 in a dumped preamble runs nothing', async () => {
    const doc = project({ 'main.tex': art('\\immediate\\write18{touch preamble-shell-ran}', 'Body.') });
    const { check, comparisons } = await run('write18', doc, [doc.text()]);
    assert.ok(!existsSync(path.join(doc.folder, 'preamble-shell-ran')));
    // Stored or not, the dump's log says the command was not run (shell escape is off for -ini too).
    const status = await engine.preambleStatus();
    results['write18: outcome'] = { check: check?.outcome, reason: check?.reason, used: comparisons[0]?.used, notCacheable: status?.notCacheable.length };
    if (comparisons[0]?.used) {
      assert.match(comparisons[0].cached.preamble?.log ?? '', /runsystem\(touch preamble-shell-ran\)\.\.\.disabled/);
      assert.ok(identical(comparisons[0]));
    }
  });

  // ---- What P must show: 5, the held-out set ----

  it('the held-out set: the corpus pdfLaTeX documents not used to design the wrappers, with the number accepted', async () => {
    const corpus = await materializeCorpus(path.join(tmp, 'corpus'), docstripWith(engine), { includePrivate: false });
    const held = corpus.filter((p) => !p.private && /\.tex$/.test(p.main) && !['P1', 'P3', 'P6'].includes(p.id));
    const rows: Record<string, unknown>[] = [];
    for (const p of held) {
      const doc = new Doc(engine, p.folder, p.main, packages);
      const text = doc.text();
      const cold = await doc.cold();
      const prepared = await doc.prepare(text, 'quick', true);
      if (prepared.job.engine !== 'pdflatex') {
        rows.push({ id: p.id, engine: prepared.job.engine, outcome: 'not pdfLaTeX' });
        continue;
      }
      const check = await doc.prime();
      const row: Record<string, unknown> = { id: p.id, main: p.main, firstCompile: cold.ok, outcome: check?.outcome ?? 'no check', reason: check?.reason, dumpCheck: check?.dumpCheck };
      // Every pdfLaTeX document whose quick passes compile gets a check, stored or refused.
      assert.ok(check || !cold.ok, `${p.id}: no check ran`);
      if (check?.outcome === 'stored') {
        const same = await doc.compare(text);
        const edited = await doc.compare(afterBegin(text, 'A word added, speedword1.'));
        row.dumpedText = { used: same.used, identical: identical(same), fallback: same.fallback };
        row.afterEdit = { used: edited.used, identical: identical(edited), fallback: edited.fallback };
        assert.ok(identical(same) && identical(edited), `${p.id}: ${JSON.stringify(row)}`);
      }
      rows.push(row);
    }
    results['held-out'] = { accepted: rows.filter((r) => r.outcome === 'stored').length, of: rows.filter((r) => r.outcome !== 'not pdfLaTeX').length, rows };
    console.log(`      held-out set: ${rows.filter((r) => r.outcome === 'stored').length} of ${rows.filter((r) => r.outcome !== 'not pdfLaTeX').length} pdfLaTeX documents accepted`);
  });
});
