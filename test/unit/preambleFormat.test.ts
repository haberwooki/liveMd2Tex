// The preamble format's rules without the engine (docs/DESIGN.md, "The preamble format"): the wrapper files' text,
// which documents may have a format, the key and what changes it, the problems of a log, the store's cap and drop
// rules, when a check starts and on which clock its runs go, the rules for a pass whose log shows a problem, and the
// job field the extension sets only for a trusted, live, quick pass with the setting on. The engine fixtures
// (test/engine/preamble.test.ts) run the same rules on the real engine.

import * as assert from 'node:assert/strict';
import { runFields } from '../../src/engine-host/engine/nextPass';
import { CHECK_DUMP_EPOCH, CHECK_PASS_EPOCH, checkPassEnv, documentOf, MIN_BACKOFF_MS, outputsDiffer, PREAMBLE_CAP_BYTES, preambleEligible, preambleKey, PreambleFormats, texDay, type CheckClock, type PreambleEntry, type RunOwn } from '../../src/engine-host/engine/preamble';
import { BASE_FORMAT, dumpArgv, dumpRefused, isErrorLine, MYLATEXFORMAT_PATHS, parseDumpCheck, preamblePrefix, problemList, problemsMissing, withoutPdf, WRAPPED_PRIMITIVES, WRAPPER_AFTER, WRAPPER_AFTER_PATH, WRAPPER_BEFORE, WRAPPER_BEFORE_PATH } from '../../src/engine-host/engine/preambleFormat';
import { diagnosticsFor, mergedReadFiles, nextPassContext, prepareNextFor, type NextPassContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import { failedResult, type CompileJob, type CompileResult } from '../../src/shared/engineJobs';

const enc = new TextEncoder();
const MAIN = '\\documentclass{article}\n\\usepackage{xcolor}\n\\begin{document}\nHello.\n\\end{document}\n';
const TODAY = texDay(undefined);

function job(over: Partial<CompileJob> = {}, main = MAIN): CompileJob {
  return {
    id: 1,
    main: 'paper.tex',
    files: [
      { path: 'paper.tex', data: enc.encode(main) },
      { path: 'macros.tex', data: enc.encode('\\newcommand\\x{x}') },
    ],
    engine: 'pdflatex',
    bibtex: 'never',
    maxPasses: 1,
    synctex: true,
    project: { key: 'file:///p', base: null, version: 1, removed: [] },
    prepareNext: { preamble: true },
    ...over,
  };
}

const ok = (over: Partial<CompileResult> = {}): CompileResult => ({ ...failedResult(1, ''), ok: true, error: undefined, pdf: new Uint8Array([1, 2, 3]), log: '', ...over });

/** A fake RunOwn: answers each of the check's three jobs from `answers` in turn (dump, normal pass, pass on the format). */
function fakeRun(answers: CompileResult[], calls: { mode: string; clock: CheckClock }[] = []): RunOwn {
  let i = 0;
  return (message, clock) => {
    calls.push({ mode: message.preamble?.mode ?? 'normal', clock });
    const r = answers[i++] ?? failedResult(1, 'no more answers');
    return { result: Promise.resolve(r), cancel: () => undefined };
  };
}

const dumpOk = (bytes = 1000, readFiles = ['paper.tex', 'macros.tex']): CompileResult =>
  ok({ pdf: null, dump: { format: new Uint8Array(bytes), reason: null, check: 'stacks 0; forms 0; objects 0; images 0; random seed kept; read streams 0; begin kept; page carried; primitives [].', log: 'LaTeX Warning: from the preamble', readFiles, texmfRead: [] } });

/** Two eligible passes, then the check with `answers`; returns the key. */
async function checked(formats: PreambleFormats, j: CompileJob, answers: CompileResult[]): Promise<string> {
  assert.equal(formats.afterPass(j, ok()), null, 'the first pass starts no check');
  const next = formats.afterPass(j, ok());
  assert.ok(next, 'the second pass in a row with the same key starts the check');
  await formats.runCheck(j, next.key, fakeRun(answers));
  return next.key;
}

const stored = (formats: PreambleFormats, j: CompileJob, bytes = 1000) => checked(formats, j, [dumpOk(bytes, j.files.map((f) => f.path)), ok(), ok()]);

describe('preamble format: the wrapper files (preambleFormat.ts)', () => {
  it('chains to the next file of the command line, and names our licence', () => {
    for (const text of [WRAPPER_BEFORE, WRAPPER_AFTER]) {
      assert.ok(text.endsWith('\\expandafter\\input\\endinput\n'), 'the last line is the file-chaining trick');
      assert.ok(text.startsWith('% liveMd2Tex'), 'the first line says whose file it is');
      assert.match(text.split('\n')[0], /GPL-3\.0-or-later/);
      assert.ok(!text.includes('\r'), 'LF only');
      assert.ok(!text.includes('${'), 'no unfilled template');
    }
  });

  it('wraps each primitive by its plain name, both kernel copies (with and without "pdf") and \\pdfprimitive', () => {
    for (const p of WRAPPED_PRIMITIVES) {
      assert.ok(WRAPPER_BEFORE.includes(`\\LMTPwrap{${p}}{${withoutPdf(p)}}`), p);
      assert.ok(WRAPPER_AFTER.includes(`\\LMTPunwrap{${p}}{${withoutPdf(p)}}`), p);
    }
    // The 2026 kernel's names without "pdf" (expl3-code.tex 764-796) and \letterspacefont's virtual font.
    assert.deepEqual(['pdffontexpand', 'pdfcopyfont', 'pdfsetrandomseed'].map(withoutPdf), ['fontexpand', 'copyfont', 'setrandomseed']);
    assert.ok((WRAPPED_PRIMITIVES as readonly string[]).includes('letterspacefont'));
    assert.match(WRAPPER_BEFORE, /\\LMTPwrapcopy\{tex_#1:D\}\{#1\}\\LMTPwrapcopy\{tex_#2:D\}\{#1\}/);
    for (const p of ['pdfglyphtounicode', 'pdfnoligatures', 'pdfmatch']) {
      assert.ok(!(WRAPPED_PRIMITIVES as readonly string[]).includes(p), `${p} is not wrapped (dumped, or expandable)`);
    }
    assert.match(WRAPPER_BEFORE, /\\let\\pdfprimitive\\LMTPprimitive/);
    assert.match(WRAPPER_BEFORE, /csname tex_primitive:D\\endcsname\\LMTPprimitive/);
    // The lookup compares meanings first, so \escapechar does not matter.
    assert.match(WRAPPER_BEFORE, /\\ifx#1\\LMTPwpdfinfo\\LMTPpick\\LMTPwpdfinfo\\fi/);
  });

  it('probes through copies of the primitives taken before any package runs', () => {
    for (const p of ['pdfcolorstackinit', 'pdflastxform', 'pdflastobj', 'pdflastximage', 'pdfrandomseed']) {
      assert.ok(WRAPPER_BEFORE.includes(`\\let\\LMTP${p.replace(/^pdf/, '')}\\${p}`), p);
    }
    assert.ok(!/\\the\\pdflast|\\pdfcolorstackinit\{\}/.test(WRAPPER_AFTER), 'wrapper 2 never calls the plain names');
  });

  it('makes \\begin \\protected again with the body the preamble left, and no longer puts the kernel\'s back', () => {
    assert.ok(!WRAPPER_BEFORE.includes('LMTPkernelBegin') && !WRAPPER_AFTER.includes('LMTPkernelBegin'));
    assert.match(WRAPPER_AFTER, /\\def\\LMTPreprotect\{\\begingroup\\def\\x##1\{\\endgroup\\protected\\gdef\\begin####1\{##1\}\}\\expandafter\\x\\expandafter\{\\begin\{##1\}\}\}/);
    assert.match(WRAPPER_AFTER, /^\\def\\MYLATEX@fontpreloading\{%\n {2}\\let\\MYLATEX@fontpreloading\\@undefined\n {2}\\LMTPreprotect$/m);
  });

  it('carries the page with no dead cycle left, puts \\deadcycles back, and refuses a used box 32767 or an open stream', () => {
    assert.match(WRAPPER_AFTER, /\\output\{\\global\\setbox32767\\box\\@cclv\}/);
    assert.match(WRAPPER_AFTER, /\\xdef\\LMTPdeadcyclesSaved\{\\the\\deadcycles\}/);
    assert.match(WRAPPER_AFTER, /\\deadcycles=0\\relax/);
    assert.match(WRAPPER_AFTER, /\\def\\LMTPrestore\{\\deadcycles=\\LMTPdeadcyclesSaved\\relax/);
    assert.match(WRAPPER_AFTER, /\\ifvoid32767 \\else\\def\\LMTPpage\{register\}\\fi/);
    assert.match(WRAPPER_AFTER, /\\def\\LMTPok\{register\}\\ifx\\LMTPpage\\LMTPok\\LMTPrefuse\\fi/);
    for (let n = 0; n < 16; n++) {
      assert.ok(WRAPPER_AFTER.includes(`\\ifeof${n} \\else\\LMTPopenone\\fi`), `stream ${n}`);
    }
    assert.match(WRAPPER_AFTER, /\\ifnum\\numexpr\\LMTPstacks\+\\LMTPforms\+\\LMTPopen\\relax=\\z@\\else\\LMTPrefuse\\fi/);
    // pdftexcmds' \pdf@primitive, which the wrapped \pdfprimitive kept it from setting: undefined, or \relax.
    assert.match(WRAPPER_AFTER, /\\@ifpackageloaded\{pdftexcmds\}\{\\ifcsname pdf@primitive\\endcsname\n\s+\\ifx\\pdf@primitive\\relax\\LMTPsetpdfprimitive\\fi\n\s+\\else\\LMTPsetpdfprimitive\\fi\}\{\}%/);
    assert.match(WRAPPER_AFTER, /\\def\\LMTPsetpdfprimitive\{\\global\\let\\pdf@primitive\\pdfprimitive\}/);
  });

  it("refuses code put in front of mylatexformat's test in \\begin, found the way mylatexformat's clean-up splits \\begin", () => {
    assert.match(WRAPPER_AFTER, /^\\let\\LMTPcleanup\\MYLATEX@cleanup\n\\def\\MYLATEX@cleanup\{%\n {2}\\def\\LMTPsplit##1\\MYLATEX@StopAtdocument##2##3\\@nil\{\\if\\relax\\detokenize\{##1\}\\relax\\else\\def\\LMTPbegin\{prepended\}\\fi\}%\n {2}\\expandafter\\LMTPsplit\\begin\{##1\}\\@nil\n {2}\\LMTPcleanup\}$/m);
    assert.match(WRAPPER_AFTER, /begin \\LMTPbegin; page \\LMTPpage;/);
    assert.match(WRAPPER_AFTER, /\\def\\LMTPok\{kept\}\\ifx\\LMTPseed\\LMTPok\\else\\LMTPrefuse\\fi\n {2}\\ifx\\LMTPbegin\\LMTPok\\else\\LMTPrefuse\\fi/);
    // The clean-up is wrapped before mylatexformat's \endofdump can call it: wrapper 2 is read before the document.
    assert.ok(WRAPPER_AFTER.indexOf('\\def\\MYLATEX@cleanup') < WRAPPER_AFTER.indexOf('\\def\\MYLATEX@fontpreloading'));
  });

  it('dumps from the standard format by full path, with every file by full path, and quotes a name with a space', () => {
    const argv = dumpArgv('my paper', 'my paper.tex', MYLATEXFORMAT_PATHS[0]);
    assert.deepEqual(argv.slice(-5), [`&${BASE_FORMAT}`, WRAPPER_BEFORE_PATH, MYLATEXFORMAT_PATHS[0], WRAPPER_AFTER_PATH, '"my paper.tex"']);
    assert.ok(argv.includes('-ini') && argv.includes('-no-shell-escape') && argv.includes('-recorder'));
    for (const p of [BASE_FORMAT, WRAPPER_BEFORE_PATH, WRAPPER_AFTER_PATH, ...MYLATEXFORMAT_PATHS]) {
      assert.ok(p.startsWith('/') && !p.startsWith('/project/'), p);
    }
  });

  it('reads the check line and a refusal from a dump log', () => {
    const log = 'x\nliveMd2Tex preamble check: stacks 1; forms 0; objects 0; images 0; random seed kept; read streams 0; begin kept; page carried; primitives [].\nliveMd2Tex preamble check: refused, no format.\n';
    assert.equal(parseDumpCheck(log), 'stacks 1; forms 0; objects 0; images 0; random seed kept; read streams 0; begin kept; page carried; primitives [].');
    assert.equal(dumpRefused(log), true);
    assert.equal(parseDumpCheck('no line'), null);
  });
});

describe('preamble format: the problems of a log (text and place)', () => {
  const log = [
    './paper.tex:12: Undefined control sequence.',
    'l.12 A typo: \\undefinedcommand',
    '',
    '! Unknown color stack number 3.',
    'pdfTeX warning (dest): name{x} has been referenced',
    "LaTeX Warning: Reference `a' on page 1 undefined on input line 9.",
    './paper.tex:12: Undefined control sequence.',
    'l.12 A typo: \\undefinedcommand',
  ].join('\n');

  it('keeps each problem as written, with its context line, and counts it; LaTeX warnings stay out', () => {
    const p = problemList(log);
    assert.deepEqual([...p.keys()].sort(), ['! Unknown color stack number 3.', './paper.tex:12: Undefined control sequence. | l.12 A typo: \\undefinedcommand', 'pdfTeX warning (dest): name{x} has been referenced']);
    assert.equal(p.get('./paper.tex:12: Undefined control sequence. | l.12 A typo: \\undefinedcommand'), 2);
    assert.equal(isErrorLine('./a b.tex:3: oops'), true);
    assert.equal(isErrorLine('Package hyperref Warning: x'), false);
  });

  it('another command or another place is another problem; a count above the other side\'s is missing there', () => {
    const typo = problemList('./paper.tex:5: Undefined control sequence.\nl.5 \\foo\n');
    const lost = problemList('./paper.tex:5: Undefined control sequence.\nl.5 \\oldbegin\n');
    const moved = problemList('./paper.tex:6: Undefined control sequence.\nl.6 \\foo\n');
    assert.deepEqual(problemsMissing(lost, typo).length, 1);
    assert.deepEqual(problemsMissing(moved, typo).length, 1);
    assert.deepEqual(problemsMissing(typo, typo), []);
    assert.deepEqual(problemsMissing(problemList(log), problemList(log.split('\n').slice(0, 6).join('\n'))), ['./paper.tex:12: Undefined control sequence. | l.12 A typo: \\undefinedcommand']);
  });
});

describe('preamble format: which documents, and the key', () => {
  it('takes the bytes up to the \\begin{document} line, and refuses what mylatexformat would get wrong', () => {
    const p = preamblePrefix('paper.tex', enc.encode(MAIN));
    assert.ok('prefix' in p);
    assert.equal(new TextDecoder().decode(p.prefix), '\\documentclass{article}\n\\usepackage{xcolor}\n\\begin{document}\n');
    // A commented \begin{document} does not count; spaces around it on its line are fine.
    const commented = preamblePrefix('paper.tex', enc.encode('% \\begin{document} here\n\\documentclass{article}\n\\begin{document}\nx\n'));
    assert.ok('prefix' in commented && new TextDecoder().decode(commented.prefix).endsWith('\\documentclass{article}\n\\begin{document}\n'));
    for (const line of ['\\begin{document}   ', '  \\begin{document}', '\\begin {document}']) {
      assert.ok('prefix' in preamblePrefix('paper.tex', enc.encode(`\\documentclass{article}\n${line}\nx\n`)), line);
    }
    for (const [name, text, why] of [
      ['paper.tex', '\\documentclass{article}\nno begin\n', /no line/],
      ['paper.tex', '\\documentclass{article}\n\\x\\begin{document}\n', /before \\begin\{document\}/],
      ['paper.tex', '\\documentclass{article}\n\\begin{document}Hello\n', /after \\begin\{document\}/],
      // A comment hides the line's end, so mylatexformat's scan would take the next line with it.
      ['paper.tex', '\\documentclass{article}\n\\begin{document}%\nHello\n', /a comment follows/],
      ['paper.tex', '\\documentclass{article}\n\\begin{document} % the body\nHello\n', /a comment follows/],
      ['paper.tex', '\\documentclass{article}\n\\endofdump\n\\begin{document}\n', /endofdump/],
      ['a"b.tex', MAIN, /double quote/],
    ] as const) {
      const r = preamblePrefix(name, enc.encode(text));
      assert.ok('refused' in r && why.test(r.refused), `${name}: ${JSON.stringify(r)}`);
    }
  });

  it('only for a plain quick pdfLaTeX pass that carries prepareNext.preamble, and not where the next pass starts early', () => {
    assert.equal(preambleEligible(job()), true);
    for (const over of [
      { prepareNext: undefined },
      { prepareNext: {} },
      { prepareNext: { preamble: true, early: true } },
      { engine: 'xelatex' as const },
      { maxPasses: 4 },
      { bibtex: 'auto' as const },
      { forceShellEscape: true },
      { steps: [['x']] },
      { readBack: ['a'] },
      { returnNewFiles: true },
    ]) {
      assert.equal(preambleEligible(job(over)), false, JSON.stringify(over));
    }
  });

  it("changes with every input of the key (the early run's runFields and pathList, the day among them), not with the body", () => {
    const image = (version: string, sha256: string) => ({ id: 'add-on', version, sha256, data: '/x.data', index: '/x.json' });
    const key = (j: CompileJob, images = [image('1', 'a')], day = TODAY, env?: Record<string, string>, generation = 0) => {
      const withImages = { ...j, dataImages: images };
      const k = preambleKey(withImages, day, runFields(withImages, env, generation));
      assert.ok('key' in k);
      return k.key;
    };
    const base = key(job());
    assert.equal(key(job({}, MAIN.replace('Hello.', 'Hello, world.'))), base, 'a body edit keeps the key');
    const others = [
      key(job({}, MAIN.replace('xcolor', 'graphicx'))),
      key(job({ main: 'other.tex', files: [{ path: 'other.tex', data: enc.encode(MAIN) }, { path: 'macros.tex', data: new Uint8Array() }] })),
      key(job(), [image('2', 'b')]),
      key(job(), []),
      key(job(), undefined, TODAY, { SOURCE_DATE_EPOCH: '1700000000' }),
      key(job(), undefined, TODAY, undefined, 1),
      key(job({ synctex: false })),
      key(job({ files: [...job().files, { path: 'new.tex', data: new Uint8Array() }] })),
      key(job({ files: job().files.filter((f) => f.path !== 'macros.tex') })),
      key(job({ texmfFiles: [{ path: 'tex/latex/my/my.sty', data: new Uint8Array() }] })),
      key(job({ project: { key: 'file:///other', base: null, version: 1, removed: [] } })),
      key(job(), undefined, '2000-01-01'),
      key(job({ state: [{ path: 'paper.toc', data: new Uint8Array() }] })),
    ];
    for (const k of others) {
      assert.notEqual(k, base);
    }
    assert.equal(new Set(others).size, others.length);
    // A state file's bytes are not in the key (the passes rewrite them), only its path.
    assert.equal(key(job({ state: [{ path: 'paper.aux', data: enc.encode('a') }] })), key(job({ state: [{ path: 'paper.aux', data: enc.encode('b') }] })));
  });

  it("the day TeX sees: a fixed date's when FORCE_SOURCE_DATE fixes it, else today's; the check's passes never on the dump's day", () => {
    assert.equal(texDay({ SOURCE_DATE_EPOCH: CHECK_PASS_EPOCH, FORCE_SOURCE_DATE: '1' }), '2023-11-14');
    assert.equal(texDay({ SOURCE_DATE_EPOCH: CHECK_PASS_EPOCH }), TODAY, 'without FORCE_SOURCE_DATE TeX keeps the real clock');
    assert.equal(texDay({ SOURCE_DATE_EPOCH: CHECK_PASS_EPOCH, FORCE_SOURCE_DATE: '0' }), TODAY);
    assert.equal(texDay(undefined, new Date(2026, 10, 2, 23, 59)), '2026-11-02');
    assert.equal(texDay({ FORCE_SOURCE_DATE: '1' }, new Date(Date.UTC(2026, 10, 2, 12))), '2026-11-02', 'forced without an epoch: the UTC day of now');
    assert.equal(checkPassEnv(TODAY).SOURCE_DATE_EPOCH, CHECK_PASS_EPOCH);
    assert.equal(checkPassEnv('2023-11-14').SOURCE_DATE_EPOCH, CHECK_DUMP_EPOCH);
    assert.equal(checkPassEnv(TODAY).FORCE_SOURCE_DATE, '1');
  });
});

describe('preamble format: the check and the store (preamble.ts)', () => {
  it('checks after two eligible passes in a row: the dump on the real clock, both passes at a fixed date', async () => {
    const formats = new PreambleFormats();
    const j = job();
    assert.equal(formats.afterPass(j, ok()), null);
    assert.equal(formats.afterPass(j, failedResult(1, 'x')), null, 'a failed pass counts for nothing');
    const next = formats.afterPass(j, ok());
    assert.ok(next);
    assert.equal(next.delayMs, 0);
    const calls: { mode: string; clock: CheckClock }[] = [];
    await formats.runCheck(j, next.key, fakeRun([dumpOk(), ok(), ok()], calls));
    assert.deepEqual(calls.map((c) => c.mode), ['dump', 'normal', 'use']);
    assert.deepEqual(calls[0].clock, { realClock: true }, 'the dump gets no fixed date');
    assert.deepEqual(calls[1].clock, { env: checkPassEnv(TODAY) });
    assert.deepEqual(calls[2].clock, calls[1].clock);
    const st = formats.status();
    assert.equal(st.formats.length, 1);
    assert.equal(st.formats[0].day, TODAY);
    assert.equal(st.checks.at(-1)?.outcome, 'stored');
    assert.ok((st.checks.at(-1)?.processCpuMs ?? -1) >= 0);
    assert.deepEqual(st.counts.map((c) => [c.started, c.stored]), [[1, 1]]);
    const entry = formats.lookup(j);
    assert.ok(entry);
    assert.equal(entry.document, documentOf(j));
    assert.equal(formats.lookup({ ...j, prepareNext: undefined }), null);
    const edited = { ...j, files: j.files.map((f) => (f.path === 'macros.tex' ? { ...f, data: enc.encode('\\newcommand\\x{y}') } : f)) };
    assert.equal(formats.lookup(edited), null);
    assert.ok(formats.lookup(job({}, MAIN.replace('Hello.', 'Bye.'))), 'a body edit keeps it');
  });

  it('a format made on one day is not used on another', async () => {
    let day = TODAY;
    const formats = new PreambleFormats(() => day);
    const j = job();
    await stored(formats, j);
    assert.ok(formats.lookup(j));
    day = '2099-01-01';
    assert.equal(formats.lookup(j), null, 'the next day finds no format');
  });

  it("refuses, before any job runs, when the passes see another day than the dump (a fixed date in the engine's environment)", async () => {
    const formats = new PreambleFormats(() => '2023-11-14');
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    const calls: { mode: string; clock: CheckClock }[] = [];
    await formats.runCheck(j, next.key, fakeRun([dumpOk(), ok(), ok()], calls));
    assert.deepEqual(calls, [], 'no job ran');
    assert.equal(formats.status().formats.length, 0);
    assert.match(formats.status().checks.at(-1)?.reason ?? '', /the dump ran on .*, the passes see 2023-11-14/);
    assert.equal(formats.status().notCacheable.length, 1, 'marked until the key (and so the day) changes');
  });

  it('refuses, with no job run and nothing marked, a check that starts on another day than its key (a wait across midnight)', async () => {
    // The passes ran yesterday; the check starts today, when the dump's day and the passes' day agree again.
    let day = '2000-01-01';
    const formats = new PreambleFormats(() => day);
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    day = TODAY;
    const calls: { mode: string; clock: CheckClock }[] = [];
    await formats.runCheck(j, next.key, fakeRun([dumpOk(), ok(), ok()], calls));
    assert.deepEqual(calls, [], 'no job ran');
    assert.equal(formats.status().formats.length, 0);
    assert.match(formats.status().checks.at(-1)?.reason ?? '', /the day changed between the passes and the check/);
    assert.equal(formats.status().notCacheable.length, 0);
  });

  it('refuses a format when the day changes while the check runs (a check across midnight)', async () => {
    let day = TODAY;
    const formats = new PreambleFormats(() => day);
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    let i = 0;
    const answers = [dumpOk(), ok(), ok()];
    await formats.runCheck(j, next.key, () => {
      if (++i === 3) {
        day = '2099-01-01';
      }
      return { result: Promise.resolve(answers[i - 1]), cancel: () => undefined };
    });
    assert.equal(formats.status().formats.length, 0);
    assert.match(formats.status().checks.at(-1)?.reason ?? '', /the passes see 2099-01-01/);
  });

  it('refuses a format whose passes differ, that the dump did not make, or whose own pass logs a problem the normal pass lacks', async () => {
    const lost = './paper.tex:4: lost state.\nl.4 \\use\n';
    for (const [answers, why] of [
      [[dumpOk(), ok(), ok({ pdf: new Uint8Array([9]) })], /PDF/],
      [[dumpOk(), ok({ state: [{ path: 'paper.aux', data: new Uint8Array([1]) }] }), ok({ state: [{ path: 'paper.aux', data: new Uint8Array([2]) }] })], /paper\.aux/],
      [[ok({ pdf: null, dump: { format: null, reason: 'the dump-time check refused it', check: 'stacks 1', log: '', readFiles: ['paper.tex', 'macros.tex'], texmfRead: [] } })], /refused it/],
      [[dumpOk(), failedResult(1, 'no pdf'), ok()], /normal pass made no PDF/],
      [[dumpOk(), ok(), ok({ log: lost })], /logged a problem the normal pass did not/],
    ] as const) {
      const formats = new PreambleFormats();
      const j = job();
      await checked(formats, j, [...answers]);
      const st = formats.status();
      assert.equal(st.formats.length, 0);
      assert.equal(st.checks.at(-1)?.outcome, 'refused');
      assert.match(st.checks.at(-1)?.reason ?? '', why);
      assert.equal(st.notCacheable.length, 1);
      formats.afterPass(j, ok());
      assert.equal(formats.afterPass(j, ok()), null, 'not tried again');
      const edited = { ...j, files: j.files.map((f) => (f.path === 'macros.tex' ? { ...f, data: enc.encode('changed') } : f)) };
      formats.afterPass(edited, ok());
      assert.ok(formats.afterPass(edited, ok()), 'tried again after a preamble input changed');
    }
  });

  it('stores only problems both passes show', async () => {
    const formats = new PreambleFormats();
    const j = job();
    const shared = './paper.tex:4: Undefined control sequence.\nl.4 \\typo\n';
    await checked(formats, j, [dumpOk(1000, j.files.map((f) => f.path)), ok({ log: shared }), ok({ log: shared })]);
    const entry = formats.lookup(j) as PreambleEntry;
    assert.deepEqual([...entry.problems.keys()], ['./paper.tex:4: Undefined control sequence. | l.4 \\typo']);
  });

  it('keeps at most its cap, the format used longest ago leaving first, and refuses one larger than the cap', async () => {
    const formats = new PreambleFormats(undefined, 2500);
    const mk = (name: string) => job({ main: name, files: [{ path: name, data: enc.encode(MAIN) }] });
    const [a, b, c] = [mk('a.tex'), mk('b.tex'), mk('c.tex')];
    await stored(formats, a);
    await stored(formats, b);
    assert.ok(formats.lookup(a), 'a is used again, so b is now the one used longest ago');
    await stored(formats, c);
    assert.deepEqual(formats.status().formats.map((f) => f.document.split('\u0000')[1]), ['a.tex', 'c.tex']);
    assert.ok(formats.status().bytes <= 2500);
    await stored(formats, mk('d.tex'), 3000);
    assert.equal(formats.status().checks.at(-1)?.outcome, 'refused');
    assert.match(formats.status().checks.at(-1)?.reason ?? '', /larger than the store's cap/);
    assert.equal(PREAMBLE_CAP_BYTES, 64 * 1024 * 1024);
  });

  it("drops a project's formats, marks, history and running check with the project", async () => {
    const formats = new PreambleFormats();
    await stored(formats, job());
    const other = job({ project: { key: 'file:///q', base: null, version: 1, removed: [] } });
    await checked(formats, other, [dumpOk(1000, other.files.map((f) => f.path)), ok(), ok({ pdf: new Uint8Array([7]) })]);
    assert.equal(formats.status().notCacheable.length, 1);
    formats.dropProject('file:///q');
    assert.equal(formats.status().notCacheable.length, 0, 'the mark went with its project');
    assert.equal(formats.status().formats.length, 1);
    formats.dropProject('file:///p');
    assert.equal(formats.status().formats.length, 0);
    assert.equal(formats.afterPass(job(), ok()), null, 'the history went too: this is a first pass again');
    // A running check of a dropped project is cancelled.
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    let cancelled = false;
    let release: (r: CompileResult) => void = () => undefined;
    const check = formats.runCheck(j, next.key, () => ({ result: new Promise((r) => (release = r)), cancel: () => (cancelled = true) }));
    formats.dropProject('file:///p');
    assert.equal(cancelled, true);
    release(dumpOk());
    await check;
  });

  it('a check that waits is dropped with its project, and a check with no wait starts after the pass, not inside it', async () => {
    const formats = new PreambleFormats();
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    let started = 0;
    const run: RunOwn = (...a) => {
      started++;
      return fakeRun([dumpOk(), ok(), ok()])(...a);
    };
    // No wait: the run does not start in the call, but on the next turn.
    formats.startCheck(j, next.key, run, 0);
    assert.equal(started, 0, 'the check started inside the call');
    assert.equal(formats.status().waiting, true);
    formats.cancelCheck();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, 0, 'a cancelled check started');
    // A wait of its own project is dropped with the project; another project's wait stays.
    formats.startCheck(j, next.key, run, 30);
    formats.dropProject('file:///other');
    assert.equal(formats.status().waiting, true, "another project's drop ended the wait");
    formats.dropProject('file:///p');
    assert.equal(formats.status().waiting, false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(started, 0, 'the dropped project still got its check');
  });

  it('a cancelled check is recorded and cleared at the cancel, before its worker has answered or exited', async () => {
    const formats = new PreambleFormats();
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    let release: (r: CompileResult) => void = () => undefined;
    const check = formats.runCheck(j, next.key, () => ({ result: new Promise((r) => (release = r)), cancel: () => undefined }));
    formats.cancelCheck();
    // The host holds a cancelled worker's end back, so its answer may come after the next pass: the back-off and the
    // idle state must not wait for it.
    assert.equal(formats.status().checking, false);
    assert.equal(formats.status().checks.at(-1)?.outcome, 'cancelled');
    const again = formats.afterPass(j, ok()) as { delayMs: number };
    assert.ok(again.delayMs >= MIN_BACKOFF_MS, `no back-off after the cancel: ${again.delayMs}`);
    release(dumpOk());
    await check;
    assert.equal(formats.status().checks.filter((c) => c.outcome === 'cancelled').length, 1, 'recorded twice');
  });

  it('a compile cancels the check; the next one waits a quiet time as long as the cancelled one ran, at least 1 s', async () => {
    const formats = new PreambleFormats();
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string; delayMs: number };
    let release: (r: CompileResult) => void = () => undefined;
    let cancelled = false;
    const run: RunOwn = () => ({ result: new Promise((r) => (release = r)), cancel: () => (cancelled = true) });
    const check = formats.runCheck(j, next.key, run);
    assert.equal(formats.status().checking, true);
    formats.cancelCheck();
    assert.equal(cancelled, true);
    release(dumpOk());
    await check;
    await formats.idle();
    const st = formats.status();
    assert.equal(st.checking, false);
    assert.equal(st.checks.at(-1)?.outcome, 'cancelled');
    assert.ok((st.checks.at(-1)?.processCpuMs ?? -1) >= 0, 'a cancelled check records its CPU too');
    assert.equal(st.formats.length + st.notCacheable.length, 0, 'nothing stored or marked');
    const again = formats.afterPass(j, ok());
    assert.ok(again && again.delayMs >= MIN_BACKOFF_MS, `the next check waits: ${JSON.stringify(again)}`);
    // A check that waits is dropped by a compile, and does not start.
    let started = 0;
    formats.startCheck(j, again.key, (...a) => {
      started++;
      return fakeRun([dumpOk(), ok(), ok()])(...a);
    }, 30);
    assert.equal(formats.status().waiting, true);
    formats.cancelCheck();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(started, 0);
    assert.equal(formats.status().waiting, false);
  });

  it('a failure inside the check is a refusal with its reason, and marks nothing', async () => {
    const formats = new PreambleFormats();
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    await formats.runCheck(j, next.key, () => {
      throw new Error('no worker');
    });
    const st = formats.status();
    assert.equal(st.checks.at(-1)?.outcome, 'refused');
    assert.match(st.checks.at(-1)?.reason ?? '', /the check failed: no worker/);
    assert.equal(st.notCacheable.length, 0);
    assert.equal(st.checking, false);
  });

  it('after dispose, no check starts and a running one is cancelled', async () => {
    const formats = new PreambleFormats();
    const j = job();
    formats.afterPass(j, ok());
    const next = formats.afterPass(j, ok()) as { key: string };
    let cancelled = false;
    let release: (r: CompileResult) => void = () => undefined;
    const check = formats.runCheck(j, next.key, () => ({ result: new Promise((r) => (release = r)), cancel: () => (cancelled = true) }));
    formats.dispose();
    assert.equal(cancelled, true);
    release(dumpOk());
    await check;
    assert.equal(formats.afterPass(j, ok()), null);
  });

  it('marks a format whose preamble reads a state file that the passes rewrite', async () => {
    const formats = new PreambleFormats();
    const state = (b: string) => [{ path: 'paper.aux', data: enc.encode(b) }];
    const j = job({ state: state('one') });
    await checked(formats, j, [dumpOk(1000, ['paper.tex', 'macros.tex', 'paper.aux']), ok(), ok()]);
    assert.ok(formats.lookup(j));
    const next = job({ state: state('two') });
    assert.equal(formats.lookup(next), null);
    assert.match(formats.status().notCacheable[0]?.reason ?? '', /state file that the passes rewrite/);
    formats.afterPass(next, ok());
    assert.equal(formats.afterPass(next, ok()), null, 'no check after every pass');
  });

  it('throws a pass away on no PDF or a new problem; the format accepts only problems the normal pass shows too', async () => {
    const formats = new PreambleFormats();
    const j = job();
    await stored(formats, j);
    const entry = formats.lookup(j) as PreambleEntry;
    assert.equal(formats.judge(entry, ok({ log: "LaTeX Warning: Citation `x' undefined" })), null, 'a LaTeX warning is no problem here');
    assert.equal(formats.judge(entry, failedResult(1, 'cancelled')), null);
    const typo = ok({ log: './paper.tex:3: Undefined control sequence.\nl.3 \\typo\n' });
    const why = formats.judge(entry, typo);
    assert.match(why ?? '', /logged a problem its check did not have/);
    // The user's own error: the normal pass shows it too, so the format stays and accepts that problem.
    formats.afterFallback(entry, typo, ok({ log: typo.log }), why as string);
    assert.ok(formats.lookup(j));
    assert.equal(formats.judge(entry, typo), null);
    // Another problem of the same kind (lost state) is not the accepted one: thrown away, and the normal pass is clean.
    const lost = ok({ log: './paper.tex:3: Undefined control sequence.\nl.3 \\oldbegin\n' });
    assert.match(formats.judge(entry, lost) ?? '', /logged a problem/);
    formats.afterFallback(entry, lost, ok(), formats.judge(entry, lost) as string);
    assert.equal(formats.lookup(j), null);
    assert.equal(formats.status().notCacheable.length, 1);
  });

  it('with both passes failing, the same per-problem test: a problem the normal pass lacks marks the key', async () => {
    for (const [normalLog, kept] of [
      ['./paper.tex:8: Emergency stop.\nl.8 \\input{gone}\n', false],
      ['./paper.tex:8: Emergency stop.\nl.8 \\input{gone}\n./paper.tex:5: lost.\nl.5 \\use\n', true],
    ] as const) {
      const formats = new PreambleFormats();
      const j = job();
      await stored(formats, j);
      const entry = formats.lookup(j) as PreambleEntry;
      const cached = failedResult(1, 'no PDF');
      cached.log = './paper.tex:5: lost.\nl.5 \\use\n./paper.tex:8: Emergency stop.\nl.8 \\input{gone}\n';
      const normal = failedResult(1, 'no PDF');
      normal.log = normalLog;
      formats.afterFallback(entry, cached, normal, formats.judge(entry, cached) as string);
      assert.equal(formats.lookup(j) !== null, kept, normalLog);
    }
  });

  it('a pass on the format without a PDF marks the key when the normal pass has one', async () => {
    const formats = new PreambleFormats();
    const j = job();
    await stored(formats, j);
    const entry = formats.lookup(j) as PreambleEntry;
    const none = failedResult(1, 'no PDF');
    formats.afterFallback(entry, none, ok(), formats.judge(entry, none) as string);
    assert.equal(formats.lookup(j), null);
  });

  it("compares the check's two passes by PDF bytes and every state file", () => {
    const state = (b: number) => [{ path: 'paper.aux', data: new Uint8Array([b]) }];
    assert.equal(outputsDiffer(ok({ state: state(1) }), ok({ state: state(1) })), null);
    assert.match(outputsDiffer(ok(), ok({ pdf: new Uint8Array([4]) })) ?? '', /PDF/);
    assert.match(outputsDiffer(ok({ state: state(1) }), ok({ state: state(2) })) ?? '', /paper\.aux/);
    assert.match(outputsDiffer(ok({ state: state(1) }), ok()) ?? '', /paper\.aux/);
    assert.match(outputsDiffer(failedResult(1, 'x'), ok()) ?? '', /normal pass made no PDF/);
  });
});

describe('preamble format: what the extension sends and merges (pipeline.ts, runner.ts)', () => {
  const ctx = (o: Partial<NextPassContext> = {}): NextPassContext => ({ trusted: true, compileOn: 'pause', setting: 'off', preambleFormat: true, ...o });

  it('asks for it only in a trusted workspace, in live mode, for a quick pdfLaTeX pass, with the setting on', () => {
    assert.deepEqual(prepareNextFor({ ...ctx(), pass: 'quick', engine: 'pdflatex' }), { preamble: true });
    assert.equal(prepareNextFor({ ...ctx({ trusted: false }), pass: 'quick', engine: 'pdflatex' }), undefined, 'Restricted Mode');
    assert.equal(prepareNextFor({ ...ctx(), pass: 'full', engine: 'pdflatex' }), undefined, 'a full pass');
    assert.equal(prepareNextFor({ ...ctx({ preambleFormat: false }), pass: 'quick', engine: 'pdflatex' }), undefined, 'the setting off');
    assert.equal(prepareNextFor({ ...ctx(), pass: 'quick', engine: 'xelatex' }), undefined, 'XeLaTeX');
  });

  it("one field for both parts: each by its own setting; with both on, both parts (the engine host then acts on the early run's only)", () => {
    assert.deepEqual(prepareNextFor({ ...ctx({ setting: 'all' }), pass: 'quick', engine: 'pdflatex' }), { early: true, preamble: true });
    assert.deepEqual(prepareNextFor({ ...ctx({ setting: 'all' }), pass: 'quick', engine: 'xelatex' }), { early: true });
    assert.deepEqual(prepareNextFor({ ...ctx({ setting: 'pdflatex', preambleFormat: false }), pass: 'quick', engine: 'pdflatex' }), { early: true });
    assert.equal(prepareNextFor({ ...ctx({ setting: 'all', trusted: false }), pass: 'quick', engine: 'pdflatex' }), undefined);
    // A context without the preamble setting (the early run's own tests and tools) asks for no format.
    assert.deepEqual(prepareNextFor({ trusted: true, compileOn: 'pause', setting: 'all', pass: 'quick', engine: 'pdflatex' }), { early: true });
    assert.equal(preambleEligible(job({ prepareNext: { early: true, preamble: true } })), false);
  });

  it('"On save" mode: no pass ever carries it, quick or full', () => {
    for (const pass of ['quick', 'full'] as const) {
      assert.equal(prepareNextFor({ ...ctx({ compileOn: 'save' }), pass, engine: 'pdflatex' }), undefined, pass);
    }
  });

  it("the runner's context: an untrusted workspace never asks, whatever the setting, the mode or the pass", () => {
    for (const compileOn of ['pause', 'save'] as const) {
      for (const preambleFormat of [true, false]) {
        const read = <T>(key: string, fallback: T): T => ((key === 'compileOn' ? compileOn : key === 'preambleFormat' ? preambleFormat : fallback) as T);
        const context = nextPassContext(false, read);
        for (const pass of ['quick', 'full'] as const) {
          assert.equal(prepareNextFor({ ...context, pass, engine: 'pdflatex' }), undefined, `${compileOn} ${preambleFormat} ${pass}`);
        }
      }
    }
    // The early start is on by default (0.2.0): the format alone needs it set to off.
    const on = nextPassContext(true, <T>(key: string, fallback: T): T => ((key === 'preambleFormat' ? true : key === 'nextPassEarly' ? 'off' : key === 'compileOn' ? 'pause' : fallback) as T));
    assert.deepEqual(prepareNextFor({ ...on, pass: 'quick', engine: 'pdflatex' }), { preamble: true });
    const both = nextPassContext(true, <T>(key: string, fallback: T): T => ((key === 'preambleFormat' ? true : key === 'compileOn' ? 'pause' : fallback) as T));
    assert.deepEqual(prepareNextFor({ ...both, pass: 'quick', engine: 'pdflatex' }), { early: true, preamble: true }, 'the default early start, and the format');
  });

  it("merges the files the format's preamble read into the pass's own, and only for a pass on a format", () => {
    assert.deepEqual(mergedReadFiles(ok({ readFiles: ['paper.tex', 'fig.pdf'], preamble: { log: '', readFiles: ['paper.tex', 'macros.tex'] } })), ['fig.pdf', 'macros.tex', 'paper.tex']);
    assert.deepEqual(mergedReadFiles(ok({ readFiles: ['paper.tex'] })), ['paper.tex']);
    assert.deepEqual(mergedReadFiles(ok()), []);
  });

  it("puts the preamble's own problems, from the run that made the format, before the pass's", () => {
    const prepared = { job: { main: 'paper.tex', files: [], dataImages: [] }, confinement: [] } as unknown as PreparedCompile;
    const preambleLog = "(./paper.tex\nLaTeX Warning: You have requested package `old', but the package provides `new'.\n\n";
    const bodyLog = '(./paper.tex\n./paper.tex:7: Undefined control sequence.\nl.7 \\foo\n\n)';
    const normal = diagnosticsFor(ok({ log: `${preambleLog}${bodyLog}` }), prepared).map((d) => `${d.severity} ${d.message.split('\n')[0]}`);
    const merged = diagnosticsFor(ok({ log: bodyLog, preamble: { log: preambleLog, readFiles: [] } }), prepared).map((d) => `${d.severity} ${d.message.split('\n')[0]}`);
    assert.equal(merged.length, 2, merged.join(' | '));
    assert.deepEqual(merged, normal);
    assert.deepEqual(diagnosticsFor(ok({ log: bodyLog }), prepared).length, 1);
  });
});
