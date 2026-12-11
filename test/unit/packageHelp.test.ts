// Package help, without the engine (docs/DESIGN.md#architecture, #engine-and-data): the preamble scan's reading of a
// document, its resolution through the data sets' package indexes, the plain messages, the data-set checks, and the
// preparation of picked package files (ZIP, .dtx with .ins, single files).
// Also: an add-on from another TeX Live snapshot is refused.

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { diagnosticsFor, filesForNotFound, imagesForNotFound, notFoundFiles, prepareCompile, type PackageContext, type PreparedCompile } from '../../src/extension/compile/pipeline';
import type { ProjectFs } from '../../src/extension/project/collect';
import { scanReferences } from '../../src/extension/project/confine';
import { checkDataManifest } from '../../src/extension/engine/dataSets';
import type { CompileResult } from '../../src/shared/engineJobs';
import { preparePackages, projectCopies, texmfPathFor } from '../../src/extension/packages/userPackages';
import { auxStyleRequests, missingMessage, OTHER_FILE_LIMIT, packageRequests, SCAN_BUDGET, scanDiagnostics, scannedFiles, scanPackages, type ScanInput, type ScanWork } from '../../src/extension/project/packageScan';
import { buildPackageIndex, filesBothHold, loadsOf, type PackageIndex } from '../../src/shared/packageIndex';
import type { TexCode } from '../../src/extension/project/texText';
import { clockMessage, timeOf, withinClock } from '../support/clock';
import { importScript, root } from '../support/helpers';
import { storedZip } from '../support/zipWrite';

const index = (packages: Record<string, { files: string[]; requires?: string[]; kind?: 'tex' | 'fonts' }>): PackageIndex => {
  const out: PackageIndex = { format: 1, packages: {}, files: {} };
  for (const [name, p] of Object.entries(packages)) {
    out.packages[name] = { kind: p.kind ?? 'tex', files: p.files.map((f) => `tex/latex/${name}/${f}`), requires: p.requires ?? [] };
    for (const f of p.files) {
      out.files[f] = name;
    }
  }
  return out;
};

describe('the preamble scan reads the document', () => {
  it('finds every kind of request, with options and lists, in the preamble only (inputs anywhere)', () => {
    const text = [
      '\\documentclass[11pt,twocolumn]{revtex4-2}',
      '\\usepackage[utf8]{inputenc}',
      '\\usepackage{amsmath, amssymb}',
      '% \\usepackage{commented}',
      '\\RequirePackage{xcolor}',
      '\\usetikzlibrary{calc,arrows.meta}',
      '\\usepgfplotslibrary{fillbetween}',
      '\\usetheme{Darmstadt}',
      '\\usecolortheme{beaver}',
      '\\bibliographystyle{apsrev4-2}',
      '\\begin{document}',
      '\\usepackage{toolate}',
      '\\input{glyphtounicode}',
      '\\include{chapter1}',
      '\\end{document}',
    ].join('\n');
    const r = packageRequests(text, 'paper.tex', true);
    const got = r.map((x) => `${x.command} ${x.name} ${x.candidates[0]} @${x.line}`);
    assert.deepEqual(got, [
      '\\documentclass revtex4-2 revtex4-2.cls @1',
      '\\usepackage inputenc inputenc.sty @2',
      '\\usepackage amsmath amsmath.sty @3',
      '\\usepackage amssymb amssymb.sty @3',
      '\\RequirePackage xcolor xcolor.sty @5',
      '\\usetikzlibrary calc tikzlibrarycalc.code.tex @6',
      '\\usetikzlibrary arrows.meta tikzlibraryarrows.meta.code.tex @6',
      '\\usepgfplotslibrary fillbetween pgfplotslibraryfillbetween.code.tex @7',
      '\\usetheme Darmstadt beamerthemeDarmstadt.sty @8',
      '\\usecolortheme beaver beamercolorthemebeaver.sty @9',
      '\\bibliographystyle apsrev4-2 apsrev4-2.bst @10',
      '\\input glyphtounicode glyphtounicode @13',
      '\\include chapter1 chapter1 @14',
    ]);
    assert.equal(r[0].options, '11pt,twocolumn');
    assert.deepEqual(r.find((x) => x.name === 'calc')?.candidates, ['tikzlibrarycalc.code.tex', 'pgflibrarycalc.code.tex']);
  });

  it('reads no name from comments, verbatim text or after \\end{document}, and keeps the real ones', () => {
    // As in a package's guide: the preamble is real, and the body shows a preamble as code.
    const text = [
      '\\documentclass{article}',
      '\\usepackage{real} % \\usepackage{commented}',
      'a line break\\\\% \\usepackage{after-break}',
      '50\\% of it: \\usepackage{afterpercent}',
      '\\begin{document}',
      '\\begin{verbatim}',
      '\\documentclass{beamer}',
      '\\usetheme{shown}',
      '\\bibliographystyle{shown}',
      '\\end{verbatim}',
      'Write \\verb|\\bibliographystyle{inline}| near the end, and \\lstinline!\\input{inline}!.',
      '\\begin{lstlisting}\n\\input{listed}\n\\end{lstlisting}',
      '\\bibliographystyle{realstyle}',
      '\\input{realinput}',
      '\\end{document}',
      '\\bibliographystyle{after}',
      '\\input{after}',
    ].join('\n');
    assert.deepEqual(
      packageRequests(text, 'guide.tex', true).map((x) => `${x.command} ${x.name} @${x.line}`),
      ['\\documentclass article @1', '\\usepackage real @2', '\\usepackage afterpercent @4', '\\bibliographystyle realstyle @15', '\\input realinput @16'],
    );
    // A file the root includes is read whole, without its comments and verbatim text.
    const part = '\\usepackage{inpart}\n% \\usepackage{no}\n\\begin{verbatim}\n\\usepackage{no}\n\\end{verbatim}\n\\usepackage{inpart2}';
    assert.deepEqual(packageRequests(part, 'part.tex', false).map((x) => `${x.name} @${x.line}`), ['inpart @1', 'inpart2 @6']);
  });

  it('reads a package whose options run over many lines, comments included', () => {
    const options = Array.from({ length: 80 }, (_, i) => `    %style=choice-number-${i},`).join('\n');
    const text = `\\documentclass{article}\n\\usepackage[\n${options}\n    style=aefkw,\n]{biblatex}\n\\begin{document}\n\\end{document}`;
    assert.deepEqual(packageRequests(text, 'doc.tex', true).map((x) => x.name), ['article', 'biblatex']);
  });

  it('skips a placeholder name such as "..."', () => {
    const text = '\\documentclass{...}\n\\usepackage{..., amsmath}\n\\begin{document}\n\\bibliographystyle{...}\n\\end{document}';
    assert.deepEqual(packageRequests(text, 'doc.tex', true).map((x) => x.name), ['amsmath']);
  });
});

describe('the preamble scan reads only the files TeX reads', () => {
  const run = (files: Record<string, string>, main: string) => scannedFiles(main, Object.keys(files), (rel) => files[rel]);

  it('follows \\input, \\include, \\subfile and \\import from the root, and leaves the other .tex files out', () => {
    const files: Record<string, string> = {
      'paper/main.tex': [
        '\\documentclass{article}',
        '\\input{preamble}',
        '% \\input{commented}',
        '\\begin{document}',
        '\\include{chapters/one}',
        '\\input chapters/two.tex',
        '\\subfile{sub/part}',
        '\\import{appendix/}{app}',
        '\\begin{verbatim}\n\\input{shown}\n\\end{verbatim}',
        '\\input{../shared/macros}',
        '\\end{document}',
        '\\input{after}',
      ].join('\n'),
      'paper/preamble.tex': '\\usepackage{a}',
      'paper/chapters/one.tex': '\\input{chapters/nested}',
      'paper/chapters/nested.tex': 'Nested.',
      'paper/chapters/two.tex': 'Two.',
      'paper/sub/part.tex': '\\documentclass[../main]{subfiles}\n\\begin{document}Part.\\end{document}',
      'paper/appendix/app.tex': '\\input{table}',
      'paper/appendix/table.tex': 'A table, found from the folder of the file that names it.',
      'shared/macros.tex': 'Macros.',
      'paper/commented.tex': '\\usepackage{no}',
      'paper/shown.tex': '\\usepackage{no}',
      'paper/after.tex': '\\usepackage{no}',
      'paper/manual.tex': '\\documentclass{article}\n\\usepackage{no}',
      'paper/old-copy.tex': '\\documentclass{beamer}',
    };
    assert.deepEqual(run(files, 'paper/main.tex'), [
      'paper/main.tex',
      'paper/preamble.tex',
      'paper/chapters/one.tex',
      'paper/chapters/two.tex',
      'paper/sub/part.tex',
      'paper/appendix/app.tex',
      'shared/macros.tex',
      'paper/chapters/nested.tex',
      'paper/appendix/table.tex',
    ]);
  });

  it('a root that names nothing is read alone; a missing or unreadable file is passed over', () => {
    assert.deepEqual(run({ 'a.tex': 'Text \\input{gone}', 'b.tex': '\\usepackage{x}' }, 'a.tex'), ['a.tex']);
    // A file that cannot be read is left out: only read files come back.
    assert.deepEqual(scannedFiles('a.tex', ['a.tex', 'b.tex'], (rel) => (rel === 'a.tex' ? '\\input{b}' : undefined)), ['a.tex']);
  });

  // Each case: a file TeX reads that holds \usepackage{siunitx}. If the walk misses it and siunitx is in the user's
  // own package folder, the package is never mounted and every compile fails.
  const reaches = (files: Record<string, string>, file: string) => {
    const all = { ...files, [file]: '\\usepackage{siunitx}' };
    const got = run(all, 'main.tex');
    assert.ok(got.includes(file), `${file} not read; read: ${got.join(', ')}`);
    assert.ok(
      got.flatMap((f) => packageRequests(all[f] ?? '', f, f === 'main.tex')).some((r) => r.name === 'siunitx'),
      'the request in it was not taken',
    );
  };
  const doc = (...lines: string[]) => ['\\documentclass{article}', ...lines, '\\begin{document}', 'Text.', '\\end{document}'].join('\n');

  it('a name found through \\input@path, or not found from any folder, is matched by its base name', () => {
    reaches({ 'main.tex': doc('\\makeatletter\\def\\input@path{{chapters/}}\\makeatother', '\\input{pre}') }, 'chapters/pre.tex');
    reaches({ 'main.tex': doc('\\input{"my pre"}') }, 'my pre.tex');
  });

  it('\\csname input\\endcsname and probsoln\'s \\loadrandomproblems', () => {
    reaches({ 'main.tex': doc('\\csname input\\endcsname{a}') }, 'a.tex');
    reaches({ 'main.tex': doc('\\loadrandomproblems[easy]{5}{prob-easy}') }, 'prob-easy.tex');
  });

  it('a subfile reads its main document\'s preamble, beside it or in the folder above', () => {
    const sub = (cls: string) => ['\\documentclass[' + cls + ']{subfiles}', '\\begin{document}', 'A chapter.', '\\end{document}'].join('\n');
    const all = { 'ch1.tex': sub('main'), 'main.tex': '\\documentclass{article}\n\\usepackage{siunitx}\n\\begin{document}\n\\subfile{ch1}\n\\end{document}' };
    assert.ok(scannedFiles('ch1.tex', Object.keys(all), (r) => all[r as keyof typeof all]).includes('main.tex'));
    const up = { 'ch/ch1.tex': sub('../main'), 'main.tex': all['main.tex'] };
    const got = scannedFiles('ch/ch1.tex', Object.keys(up), (r) => up[r as keyof typeof up]);
    assert.ok(got.includes('main.tex'), got.join(', '));
    assert.ok(got.flatMap((f) => packageRequests(up[f as keyof typeof up], f, f === 'ch/ch1.tex')).some((r) => r.name === 'siunitx'));
    // The project collection takes the class option as a file too, so ../main.tex goes into the compile.
    const refs = scanReferences(up['ch/ch1.tex'], 'ch/ch1.tex', 'ch/ch1.tex').references;
    assert.ok(refs.some((r) => r.candidates.includes('main.tex')), JSON.stringify(refs));
  });

  it('expl3\'s \\file_input:n and catchfile\'s \\CatchFileDef are input commands; \\string\\input is text', () => {
    reaches({ 'main.tex': doc('\\ExplSyntaxOn', '\\file_input:n {settings/pk}', '\\ExplSyntaxOff') }, 'settings/pk.tex');
    reaches({ 'main.tex': doc('\\CatchFileDef{\\setup}{settings/pk.tex}{}', '\\setup') }, 'settings/pk.tex');
    const shown = { 'main.tex': doc('Type \\texttt{\\string\\input sample} to read it.'), 'sample.tex': '\\usepackage{minted}' };
    assert.deepEqual(run(shown, 'main.tex'), ['main.tex']);
  });

  it('a whole document written out by filecontents does not end the root', () => {
    const files = {
      'main.tex': [
        '\\documentclass{article}',
        '\\begin{filecontents}{sub.tex}',
        '\\documentclass{article}',
        '\\begin{document}Hi\\end{document}',
        '\\end{filecontents}',
        '\\usepackage{userpkg}',
        '\\input{pre}',
        '\\begin{document}',
        '\\end{document}',
      ].join('\n'),
      'pre.tex': '\\usepackage{siunitx}',
    };
    const got = run(files, 'main.tex');
    assert.deepEqual(got, ['main.tex', 'pre.tex']);
    const names = got.flatMap((f) => packageRequests(files[f as keyof typeof files], f, f === 'main.tex')).map((r) => r.name);
    assert.ok(names.includes('userpkg') && names.includes('siunitx'), names.join(', '));
  });

  it('\\import and \\inputfrom are read from the main document\'s folder too; \\subimport from the file\'s own', () => {
    reaches({ 'main.tex': doc('\\input{ch/a}'), 'ch/a.tex': '\\import{sec/}{b}' }, 'sec/b.tex');
    reaches({ 'main.tex': doc('\\input{ch/a}'), 'ch/a.tex': '\\inputfrom{sec}{b}' }, 'sec/b.tex');
    reaches({ 'main.tex': doc('\\input{ch/a}'), 'ch/a.tex': '\\subimport{sec/}{b}' }, 'ch/sec/b.tex');
  });

  it('the project\'s own class and packages are read for the files they input, not for their requests', () => {
    reaches({ 'main.tex': doc('\\usepackage{mystyle}'), 'mystyle.sty': '\\RequirePackage{xcolor}\n\\input{macros}' }, 'macros.tex');
    const cls = { 'main.tex': doc().replace('{article}', '{mythesis}'), 'mythesis.cls': '\\LoadClass{base}', 'base.cls': '\\input{thesis-setup.tex}' };
    reaches(cls, 'thesis-setup.tex');
    // The class's own loads are not requests: only the document's and the files' it inputs are.
    const all = { ...cls, 'thesis-setup.tex': '' };
    const requests = run(all, 'main.tex').flatMap((f) => packageRequests(all[f as keyof typeof all] ?? '', f, f === 'main.tex'));
    assert.deepEqual(requests.map((r) => r.name), ['mythesis']);
  });

  it('a name on the line after "\\input{%" is still followed', () => {
    reaches({ 'main.tex': doc('\\input{% the first chapter', '  chapters/intro}') }, 'chapters/intro.tex');
  });

  it('a name in braces outside an input command reads no file', () => {
    // Each file here holds \usepackage{minted}: read by mistake, it would bring a false notice.
    const cases: [string, string][] = [
      ['\\texttt{sample.tex}', 'sample.tex'],
      ['\\texttt{sample}', 'sample.tex'],
      ['\\texttt{docs/sample.tex}', 'docs/sample.tex'],
      ['\\href{sample.tex}{x}', 'sample.tex'],
      ['\\url{https://x.org/sample.tex}', 'sample.tex'],
      ['\\href{https://x.org/sample}{y}', 'sample.tex'],
      ['\\caption{manual}', 'manual.tex'],
      ['a plain {manual}', 'manual.tex'],
      ['\\cite{intro}', 'intro.tex'],
      ['\\cite{smith2020,intro}', 'intro.tex'],
      ['\\label{intro}', 'intro.tex'],
      ['\\ref{intro}', 'intro.tex'],
      ['\\section{intro}', 'intro.tex'],
      ['\\gls{intro}', 'intro.tex'],
      ['\\index{intro}', 'intro.tex'],
      ['\\newtheorem{example}{Example}', 'example.tex'],
      ['\\newenvironment{example}{}{}', 'example.tex'],
      ['\\theoremstyle{definition}', 'definition.tex'],
      ['\\pagestyle{empty}', 'empty.tex'],
      ['\\selectlanguage{english}', 'english.tex'],
      ['\\title{template}', 'template.tex'],
      ['\\textcolor{red}{x}', 'red.tex'],
      ['\\hypersetup{pdftitle={paper}}', 'paper.tex'],
      ['\\tikz\\node{sample};', 'sample.tex'],
      ['\\ifthenelse{\\equal{a}{sample}}{}{}', 'sample.tex'],
      ['\\includeonly{a}', 'a.tex'],
      ['\\excludeonly{a}', 'a.tex'],
      ['\\lstinputlisting[language=TeX,\nframe=single]{sample.tex}', 'sample.tex'],
      ['\\includegraphics[\nwidth=3cm]{fig}', 'fig.tex'],
    ];
    for (const [text, file] of cases) {
      const files: Record<string, string> = {
        'main.tex': `\\documentclass{article}\n\\begin{document}\n${text}\n\\end{document}`,
        [file]: '\\documentclass{beamer}\n\\usepackage{minted}',
      };
      const got = run(files, 'main.tex');
      assert.deepEqual(got, ['main.tex'], `${text}: read ${got.join(', ')}`);
      const requests = got.flatMap((f) => packageRequests(files[f], f, f === 'main.tex'));
      assert.ok(!requests.some((r) => r.name === 'minted'), `${text}: minted was requested`);
    }
  });

  it('the primitive \\@@input, with or without braces', () => {
    reaches({ 'main.tex': doc('\\makeatletter\\@@input a.tex \\makeatother') }, 'a.tex');
    reaches({ 'main.tex': doc('\\makeatletter\\@@input{b}\\makeatother') }, 'b.tex');
  });

  it('rule 1: a file of another extension named exactly is part of the document, and is followed too', () => {
    reaches({ 'main.tex': doc('\\input{defs.sty}'), 'defs.sty': '\\input{more}' }, 'more.tex');
    reaches({ 'main.tex': doc('\\input{defs.def}'), 'defs.def': '\\input{more}' }, 'more.tex');
    reaches({ 'main.tex': doc('\\input{preamble.inc}') }, 'preamble.inc');
    reaches({ 'main.tex': doc('\\input{settings.cfg}') }, 'settings.cfg');
    // A package reached by \usepackage is read for its inputs only, not for its own loads.
    const pkg = { 'main.tex': doc('\\usepackage{mine}'), 'mine.sty': '\\RequirePackage{minted}' };
    assert.deepEqual(run(pkg, 'main.tex'), ['main.tex']);
  });

  it('rule 2: a name that does not resolve is matched by its base name, in any folder', () => {
    reaches({ 'main.tex': doc('\\makeatletter\\def\\input@path{{chapters/}}\\makeatother', '\\input{pre}') }, 'chapters/pre.tex');
    reaches({ 'main.tex': doc('\\input{"my pre"}') }, 'my pre.tex');
    reaches({ 'main.tex': doc('\\loadglsentries{terms}') }, 'terms.tex');
    reaches({ 'main.tex': doc('\\InputIfFileExists{local-conf}{}{}') }, 'local-conf.tex');
  });

  it('rule 3: a name with a parameter, macro or loop variable reads its literal folder\'s files that start with its prefix', () => {
    // Include macros, whatever defines them, and loops: the literal folder is enough.
    reaches({ 'main.tex': doc('\\newcommand{\\chap}[1]{\\input{chapters/#1}}', '\\chap{intro}') }, 'chapters/intro.tex');
    reaches({ 'main.tex': doc('\\DeclareRobustCommand{\\load}[1]{\\input{settings/#1}}', '\\load{pk}') }, 'settings/pk.tex');
    reaches({ 'main.tex': doc('\\newcommand{\\load}[1]{\\def\\current{#1}\\input{settings/#1}}', '\\load{pk}') }, 'settings/pk.tex');
    reaches({ 'main.tex': doc('\\NewDocumentCommand{\\sect}{m}{\\include{s/#1}}', '\\sect{two}') }, 's/two.tex');
    reaches({ 'main.tex': doc('\\foreach \\x in {intro,methods}{\\input{chapters/\\x}}') }, 'chapters/methods.tex');
    reaches({ 'main.tex': doc('\\makeatletter\\@for\\x:=a,b\\do{\\input{p/\\x}}\\makeatother') }, 'p/b.tex');
    reaches({ 'main.tex': doc('\\renewcommand*{\\do}[1]{\\input{r/#1}}', '\\docsvlist{x,y}') }, 'r/y.tex');
    reaches({ 'main.tex': doc('\\usepackage{mine}', '\\chap{intro}'), 'mine.sty': '\\newcommand{\\chap}[1]{\\input{chapters/#1}}' }, 'chapters/intro.tex');
    // A literal prefix without a folder: pre1, pre2, pre3, not other files.
    const range = { 'main.tex': doc('\\foreach \\n in {1,...,3}{\\input{pre\\n}}'), 'pre1.tex': '', 'other.tex': '\\usepackage{minted}' };
    reaches(range, 'pre2.tex');
    assert.ok(!run({ ...range, 'pre2.tex': '' }, 'main.tex').includes('other.tex'));
    // The folder only, not its subfolders; the prefix filters.
    const files = { 'main.tex': doc('\\newcommand{\\chap}[1]{\\input{ch/c#1}}', '\\chap{1}'), 'ch/c1.tex': '', 'ch/c2.tex': '', 'ch/notes.tex': '', 'ch/old/c1.tex': '' };
    assert.deepEqual(run(files, 'main.tex'), ['main.tex', 'ch/c1.tex', 'ch/c2.tex']);
  });

  it('rule 3\'s last plain part is looked for below the literal folder and prefix only; a doubled "/" is the same', () => {
    const files = {
      'main.tex': doc('\\newcommand{\\chap}[1]{\\input{ch#1/main}}', '\\input{chapters//c\\n}', '\\chap{1}'),
      'ch1/main.tex': '',
      'chapters/x/main.tex': '',
      'chapters/c1.tex': '',
      'other/main.tex': '\\usepackage{minted}',
      'book/ch/main.tex': '\\usepackage{minted}',
    };
    assert.deepEqual(run(files, 'main.tex').sort(), ['ch1/main.tex', 'chapters/c1.tex', 'chapters/x/main.tex', 'main.tex']);
  });

  it('rule 3 also reads the files under its folder named like its last plain part, and nothing else there', () => {
    const files = {
      'main.tex': doc('\\newcommand{\\chap}[1]{\\input{chapters/#1/main}}', '\\input{parts/\\lang/intro}', '\\chap{a}'),
      'chapters/a/main.tex': '',
      'chapters/b/main.tex': '',
      'chapters/a/notes.tex': '\\usepackage{minted}',
      'other/x/main.tex': '\\usepackage{minted}',
      'parts/en/intro.tex': '',
      'parts/en/outro.tex': '\\usepackage{minted}',
    };
    assert.deepEqual(run(files, 'main.tex').sort(), ['chapters/a/main.tex', 'chapters/b/main.tex', 'main.tex', 'parts/en/intro.tex']);
  });

  it('rule 3 and the base-name rule cost one step per file found, not per file of the folder', () => {
    // 40 names over a folder of 5,000 files, and 3,000 names that all end in one base name.
    const files: Record<string, string> = { 'main.tex': doc(...Array.from({ length: 40 }, (_, i) => `\\input{d/p${i}_#1}`), ...Array.from({ length: 3000 }, (_, i) => `\\input{z${i}/same}`)) };
    for (let i = 0; i < 5000; i++) {
      files[`d/q${i}.tex`] = '';
    }
    files['d/p7_a.tex'] = '\\usepackage{siunitx}';
    for (let i = 0; i < 2999; i++) {
      files[`s${i}/same.tex`] = '';
    }
    const work: ScanWork = { steps: 0, exhausted: false };
    const got = scannedFiles('main.tex', Object.keys(files), (r) => files[r], new Map(), work);
    assert.equal(work.exhausted, false);
    assert.ok(got.includes('d/p7_a.tex') && got.includes('s0/same.tex'));
    assert.equal(got.length, 1 + 1 + 2999);
    // The root, 3,040 names, 2,999 same-named files found and read, one prefix file found and read.
    assert.ok(work.steps < 10000, `${work.steps} steps`);
    // Prefixes that each match the same files (a, aa, aaa, ...), and sub-folder names that all end in one base
    // name: each file is looked at once in all.
    const nested: Record<string, string> = {
      'main.tex': doc(...Array.from({ length: 40 }, (_, i) => `\\input{d/${'a'.repeat(i + 1)}#1}`), ...Array.from({ length: 3000 }, (_, i) => `\\input{p${i}#1/same}`)),
    };
    for (let i = 0; i < 5000; i++) {
      nested[`d/${'a'.repeat(40)}${i}.tex`] = '';
    }
    for (let i = 0; i < 3000; i++) {
      nested[`s${i}/same.tex`] = '';
    }
    const nestedWork: ScanWork = { steps: 0, exhausted: false };
    const nestedGot = scannedFiles('main.tex', Object.keys(nested), (r) => nested[r], new Map(), nestedWork);
    assert.equal(nestedWork.exhausted, false);
    assert.equal(nestedGot.length, 1 + 5000);
    assert.ok(nestedWork.steps < 20000, `${nestedWork.steps} steps`);
  });

  it('rule 3 reads nothing without a literal folder or prefix, and only for a name inside an input command', () => {
    const lone = (...lines: string[]) => ({ 'main.tex': doc(...lines), 'chapters/intro.tex': '\\usepackage{minted}', 'intro.tex': '\\usepackage{minted}' });
    for (const lines of [
      ['\\newcommand{\\chap}[1]{\\input{#1}}', '\\chap{intro}'],
      ['\\newcommand{\\pre}{chapters/intro}', '\\input{\\pre}'],
      ['\\def\\pre{intro}', '\\input\\pre'],
      ['\\newcommand{\\show}[1]{\\texttt{chapters/#1}}', '\\show{intro}'],
      ['See \\texttt{chapters/\\x} and \\path{chapters/#1}.'],
      ['\\foreach \\x in {intro}{\\node{chapters/\\x};}'],
    ]) {
      assert.deepEqual(run(lone(...lines), 'main.tex'), ['main.tex'], lines.join(' '));
    }
  });

  it('the walk is linear and guarded: steps grow with the files read, and a spent budget returns what was read', () => {
    const chapters = Array.from({ length: 300 }, (_, i) => `\\input{ch/c${i}}`);
    const files: Record<string, string> = { 'main.tex': doc('\\usepackage{amsmath}', '\\input{first}', ...chapters) };
    for (let i = 0; i < 300; i++) {
      files[`ch/c${i}.tex`] = `\\newcommand{\\a${i}}[1]{\\input{ch/c#1}}\n\\foreach \\x in {1,...,9}{\\input{ch/c\\x}}`;
    }
    files['first.tex'] = '\\usepackage{siunitx}';
    const work: ScanWork = { steps: 0, exhausted: false };
    const got = scannedFiles('main.tex', Object.keys(files), (r) => files[r], new Map(), work);
    assert.equal(got.length, 302);
    // One step per file read, per new name and per file a folder rule looks at (each folder and prefix once).
    assert.ok(work.steps < 1000, `${work.steps} steps`);
    // A small budget stops early and returns the files read, with their requests: here the root (1 step), its 301
    // names (1 step each) and one more file.
    const small: ScanWork = { steps: 0, exhausted: false };
    const codes = new Map<string, TexCode>();
    const some = scannedFiles('main.tex', Object.keys(files), (r) => files[r], codes, small, 1 + 301 + 1);
    assert.equal(small.exhausted, true);
    assert.deepEqual(some, ['main.tex', 'first.tex']);
    const names = some.flatMap((f) => packageRequests(files[f], f, f === 'main.tex', codes.get(f))).map((r) => r.name);
    assert.ok(names.includes('amsmath') && names.includes('siunitx'), names.join(', '));
  });

  // Macro and loop forms that cost a walk which expands them a long time: this walk reads each as text, in one pass,
  // timed against a normal document of a similar size (test/support/clock.ts).
  it('hostile macro and loop forms cost no more than a normal document of their size', () => {
    const time = (files: Record<string, string>) => timeOf(() => scannedFiles('main.tex', Object.keys(files), (r) => files[r], new Map()));
    const nested = (open: string, close: string, n: number) => open.repeat(n) + close.repeat(n);
    const inputs = Array.from({ length: 300 }, (_, i) => `\\input{${i}/#1}`).join('');
    const forms: [string, string][] = [
      ['self-calling macro', '\\newcommand{\\a}[1]{\\a{#1a}\\a{#1b}\\input{#1}}\n\\a{x}'],
      ['nested uses, long names', `\\newcommand{\\a}[1]{${'\\input{A#1#1#1#1}'.repeat(30)}}\n${nested('\\a{', '}', 1300)}`],
      ['nested loops', `${nested('\\foreach \\x in {100000,...,101000}{', '}', 90)}${`\\input{p${'\\x'.repeat(120)}}`.repeat(8)}`],
      ['nested definitions', Array.from({ length: 30 }, (_, i) => nested(`\\def\\q${String.fromCharCode(97 + (i % 26))}{`, '}', 370)).join('\n')],
      ['300 inputs x 30,000 uses', `\\newcommand{\\a}[1]{${inputs}} ${Array.from({ length: 30000 }, (_, i) => `\\a{${i.toString(36)}}`).join('')}`],
      ['open range, 24 places', `\\foreach \\x in {alpha,...,omega}{\\input{${'\\x'.repeat(24)}/z}}`],
    ];
    for (const [label, body] of forms) {
      const files = { 'main.tex': `\\documentclass{article}\n${body}\n\\begin{document}x\\end{document}`, [`${'a'.repeat(70)}/q.tex`]: 'x' };
      const size = files['main.tex'].length;
      const normal = { 'main.tex': 'Some text with \\emph{words}, see \\cite{key}.\n\\input{part}\n'.repeat(Math.ceil(size / 50) + 200) };
      const reference = time(normal);
      const elapsed = time(files);
      assert.ok(withinClock(elapsed, 200, reference, 20), clockMessage(label, elapsed, 200, reference, 20));
    }
  });

  it('a file of another extension named exactly is read only up to a size', () => {
    const big = `\\usepackage{minted}\n${'\\draw (0,0) -- (1,1);\n'.repeat(Math.ceil(OTHER_FILE_LIMIT / 20))}`;
    const files = { 'main.tex': doc('\\input{plot.pgf}', '\\input{preamble.inc}'), 'plot.pgf': big, 'preamble.inc': '\\usepackage{siunitx}' };
    assert.deepEqual(run(files, 'main.tex'), ['main.tex', 'preamble.inc']);
  });

  it('stays fast on long lines of half-typed commands (each pattern has bounded parts)', () => {
    const size = 200000;
    const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    // The reference: a normal document of the same size, scanned the same way, under the same load.
    const normal = fill('Some text with \\emph{words} and $x^2$, see \\cite{key} and \\ref{fig:a}.\n\\usepackage{amsmath}\n\\input{part}\n');
    const scan = (text: string) => () => {
      const files = { 'main.tex': `\\documentclass{article}\n${text}\n\\begin{document}\n${text}\n\\end{document}`, 'part.tex': text };
      const codes = new Map<string, TexCode>();
      for (const f of scannedFiles('main.tex', Object.keys(files), (rel) => files[rel as keyof typeof files], codes)) {
        packageRequests(files[f as keyof typeof files], f, f === 'main.tex', codes.get(f));
      }
    };
    const reference = timeOf(scan(normal));
    for (const unit of ['\\begin{', '\\q[', '\\import{', '\\input[', '\\InputIfFileExists[\n', '\\url{', '\\verb|', '{', '\\usepackage{a,']) {
      const elapsed = timeOf(scan(fill(unit)));
      assert.ok(withinClock(elapsed, 1500, reference, 20), clockMessage(JSON.stringify(unit), elapsed, 1500, reference, 20));
    }
  });
});

describe('the preamble scan finds a bibliography style that a class sets', () => {
  const core = index({ base: { files: ['article.cls'] }, bibtex: { files: ['plain.bst'] } });
  const input: ScanInput = { projectFiles: ['main.tex'], mainRel: 'main.tex', core, installed: [], elsewhere: [] };
  const aux = '\\relax\n\\citation{RSA78}\n\\bibstyle{alphaurl}\n\\bibdata{refs}\n';

  it('from the previous compile\'s .aux file, when the document names no style', () => {
    const own = packageRequests('\\documentclass{iacrj}\n\\begin{document}\n\\cite{RSA78}\n\\bibliography{refs}\n\\end{document}', 'main.tex', true);
    const added = auxStyleRequests(own, [aux], 'main.tex');
    assert.deepEqual(added.map((r) => [r.command, r.name, r.candidates, r.file, r.line]), [['\\bibliographystyle', 'alphaurl', ['alphaurl.bst'], 'main.tex', 0]]);
    const r = scanPackages([...own, ...added], { ...input, elsewhere: [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', files: { 'iacrj.cls': 'iacrj' } }] });
    assert.deepEqual(r.missing.map((m) => m.file), ['iacrj.cls', 'alphaurl.bst']);
    const diag = scanDiagnostics(r, 'main.tex').find((d) => d.message.includes('alphaurl'));
    assert.deepEqual([diag?.file, diag?.line], ['main.tex', 0]);
    assert.match(diag?.message ?? '', /^"alphaurl\.bst" \(bibliography style alphaurl\) is not inside the installed packages/);
  });

  it('BibTeX\'s own "couldn\'t open style file" names the data set that has the style, like TeX\'s "not found"', () => {
    const elsewhere = [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', files: { 'cmpj.bst': 'cmpj' } }];
    const prepared = { job: { main: 'main.tex', files: [], dataImages: [] }, confinement: [], packages: { core, installed: [], elsewhere } } as unknown as PreparedCompile;
    const blg = "I couldn't open style file cmpj.bst\n---line 3 of file main.aux\nI couldn't open style file nowhere.bst\n";
    const result = { ok: true, log: '', blg, bibtexRan: true } as unknown as CompileResult;
    assert.deepEqual(
      diagnosticsFor(result, prepared).map((d) => d.message),
      ["I couldn't open style file cmpj.bst (cmpj.bst is in package cmpj, in the Extra Packages add-on)", "I couldn't open style file nowhere.bst"],
    );
    // A style the scan already lists as missing (from the .aux, on the next compile) is not listed again.
    const scan = scanPackages(auxStyleRequests([], ['\\bibstyle{nowhere}\n'], 'main.tex'), input);
    assert.deepEqual(scan.missing.map((m) => m.file), ['nowhere.bst']);
    assert.deepEqual(
      diagnosticsFor(result, { ...prepared, packageScan: scan }).map((d) => d.message),
      [
        `"nowhere.bst" (bibliography style nowhere) is not inside the installed packages. Add it with "liveMd2Tex: Add a Package from a File" (download it from CTAN: https://ctan.org/pkg/nowhere), or put a copy in the project folder.`,
        "I couldn't open style file cmpj.bst (cmpj.bst is in package cmpj, in the Extra Packages add-on)",
      ],
    );
  });

  it('not when the document names a style itself (the .aux file may be older than the edit), and no placeholder', () => {
    const own = packageRequests('\\documentclass{article}\n\\begin{document}\n\\bibliographystyle{plain}\n\\end{document}', 'main.tex', true);
    assert.deepEqual(auxStyleRequests(own, [aux], 'main.tex'), []);
    assert.deepEqual(auxStyleRequests([], ['\\bibstyle{...}\n\\bibstyle{\\x}\n'], 'main.tex'), []);
    // Several .aux files (multibib, bibunits) can each name one; each name is asked for once.
    assert.deepEqual(auxStyleRequests([], [aux, '\\bibstyle{plain}\n', aux], 'main.tex').map((r) => r.name), ['alphaurl', 'plain']);
  });
});

describe('the preamble scan resolves through the data sets', () => {
  const core = index({ amsmath: { files: ['amsmath.sty'] }, xcolor: { files: ['xcolor.sty'] }, base: { files: ['article.cls'] } });
  const extra = index({ fancy: { files: ['fancy.sty', 'fancy.cfg'], requires: ['xcolor.sty', 'gone.sty'] } });
  const input = (over: Partial<ScanInput> = {}): ScanInput => ({
    projectFiles: ['paper/main.tex', 'paper/mine.sty', 'shared/macros.tex'],
    mainRel: 'paper/main.tex',
    core,
    installed: [],
    elsewhere: [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', files: { 'fancy.sty': 'fancy', 'revtex4-2.cls': 'revtex' } }],
    ...over,
  });
  const reqs = (text: string) => packageRequests(text, 'paper/main.tex', true);

  it('lists every missing file at once, says where it is, and leaves the project and the core alone', () => {
    const text = '\\documentclass{revtex4-2}\n\\usepackage{amsmath}\n\\usepackage{mine}\n\\usepackage{fancy,nowhere}\n\\input{../shared/macros}\n\\begin{document}\\end{document}';
    const r = scanPackages(reqs(text), input());
    assert.deepEqual(
      r.missing.map((m) => [m.file, m.package, m.offer?.id ?? null]),
      [
        ['revtex4-2.cls', 'revtex', 'livemd2tex-extra-data'],
        ['fancy.sty', 'fancy', 'livemd2tex-extra-data'],
        ['nowhere.sty', 'nowhere', null],
      ],
    );
    assert.equal(r.requests, 6);
  });

  it('an installed add-on supplies the package; a dependency nobody has is only "may be needed", not missing', () => {
    const r = scanPackages(reqs('\\documentclass{article}\n\\usepackage{fancy}\n\\begin{document}\\end{document}'), input({ installed: [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', index: extra }], elsewhere: [] }));
    assert.deepEqual([...(r.needed.get('livemd2tex-extra-data') ?? [])], ['fancy']);
    assert.deepEqual(r.missing, [], 'a file TeX was not asked for is never a missing notice');
    assert.deepEqual(r.mayNeed.map((m) => [m.file, 'package' in m.via ? m.via.package : 'doc']), [['gone.sty', 'fancy']]);
    assert.deepEqual(scanDiagnostics(r, 'paper/main.tex'), []);
  });

  it('a KOMA-like package whose requires lists a file in neither data set gives no missing-file notice', () => {
    const koma = index({ 'koma-script': { files: ['scrartcl.cls'], requires: ['pdfmetadata.sty', 'luatex85.sty'] } });
    const r = scanPackages(reqs('\\documentclass{scrartcl}\n\\begin{document}\\end{document}'), input({ installed: [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', index: koma }], elsewhere: [] }));
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.mayNeed.map((m) => m.file).sort(), ['luatex85.sty', 'pdfmetadata.sty']);
    assert.deepEqual(scanDiagnostics(r, 'paper/main.tex'), []);
    // The same package, not installed: the add-on is offered for the class, and its requires stay quiet.
    const elsewhere = [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', files: { 'scrartcl.cls': 'koma-script' }, requires: { 'koma-script': ['pdfmetadata.sty'] } }];
    const off = scanPackages(reqs('\\documentclass{scrartcl}\n\\begin{document}\\end{document}'), input({ elsewhere }));
    assert.deepEqual(off.missing.map((m) => [m.file, m.offer?.id ?? null]), [['scrartcl.cls', 'livemd2tex-extra-data']]);
    assert.deepEqual(off.mayNeed.map((m) => m.file), ['pdfmetadata.sty']);
  });

  it('a file the document names stays in missing when an installed package also requires it', () => {
    const text = '\\documentclass{article}\n\\usepackage{fancy}\n\\usepackage{gone}\n\\begin{document}\\end{document}';
    const r = scanPackages(reqs(text), input({ installed: [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', index: extra }], elsewhere: [] }));
    assert.deepEqual(r.missing.map((m) => [m.file, 'file' in m.via ? m.via.line : 0]), [['gone.sty', 3]]);
    assert.deepEqual(r.mayNeed, []);
  });

  it('a package only in a set that is not installed: its dependency that no set has is kept as "may be needed"', () => {
    const elsewhere = [{ id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', files: { 'fancy.sty': 'fancy', 'fancy.cfg': 'fancy' }, requires: { fancy: ['xcolor.sty', 'gone.sty', 'fancy.cfg'] } }];
    const r = scanPackages(reqs('\\documentclass{article}\n\\usepackage{fancy}\n\\begin{document}\\end{document}'), input({ elsewhere }));
    assert.deepEqual(r.missing.map((m) => [m.file, m.offer?.id ?? null]), [['fancy.sty', 'livemd2tex-extra-data']]);
    assert.deepEqual(r.mayNeed.map((m) => [m.file, m.offer?.id ?? null, 'package' in m.via ? m.via.package : 'doc']), [['gone.sty', null, 'fancy']]);
  });

  it('a \\bibliographystyle in the body counts too', () => {
    const r = scanPackages(reqs('\\documentclass{article}\n\\begin{document}\nText.\n\\bibliographystyle{elsarticle-num}\n\\bibliography{refs}\n\\end{document}'), input());
    assert.deepEqual(r.missing.map((m) => [m.file, m.via && 'line' in m.via ? m.via.line : 0]), [['elsarticle-num.bst', 4]]);
  });

  it('without a core index nothing is called missing', () => {
    assert.deepEqual(scanPackages(reqs('\\usepackage{anything}'), input({ core: null })).missing, []);
  });

  it('font packages and outside programs get their own messages', () => {
    const text = '\\usepackage{newtxtext}\n\\usepackage{minted}\n\\usepackage[backend=biber]{biblatex}\n\\usepackage[record]{glossaries-extra}\n\\usepackage[backend=bibtex]{biblatex}\n\\begin{document}';
    const r = scanPackages(reqs(text), input({ core: index({ minted: { files: ['minted.sty'] }, biblatex: { files: ['biblatex.sty'] }, 'glossaries-extra': { files: ['glossaries-extra.sty'] } }) }));
    assert.deepEqual(r.missing.map((m) => [m.file, m.font]), [['newtxtext.sty', true]]);
    assert.match(missingMessage(r.missing[0]), /font package.*a copy of the \.sty is not enough/);
    assert.deepEqual(r.outside.map((o) => o.name), ['minted', 'biblatex', 'glossaries-extra']);
    const diags = scanDiagnostics(r, 'paper/main.tex');
    assert.ok(diags.every((d) => d.severity === 'warning' && d.source === 'liveMd2Tex'));
    assert.match(diags.find((d) => /minted/.test(d.message))?.message ?? '', /minted needs Pygments, a Python program, which liveMd2Tex cannot run: use the listings package/);
  });

  it('the plain messages name the file, the package and the fix', () => {
    const base = { via: { file: 'main.tex', line: 2 }, font: false, command: '\\usepackage' } as const;
    assert.equal(
      missingMessage({ ...base, file: 'revtex4-2.cls', package: 'revtex', offer: { id: 'x', label: 'Extra Packages add-on' } }),
      '"revtex4-2.cls" (class revtex) is not inside the installed packages. The Extra Packages add-on has it: run "liveMd2Tex: Install Extra Packages".',
    );
    assert.equal(
      missingMessage({ ...base, file: 'foo.sty', package: 'foo' }),
      '"foo.sty" (package foo) is not inside the installed packages. Add it with "liveMd2Tex: Add a Package from a File" (download it from CTAN: https://ctan.org/pkg/foo), or put a copy in the project folder.',
    );
  });
});

describe('data sets must fit the engine', () => {
  const expected = { texLive: 2026, abi: 'abc' };
  it('accepts a matching set and refuses another year, another engine build or another format, in plain words', () => {
    assert.deepEqual(checkDataManifest({ format: 1, texLive: 2026, abi: 'abc' }, expected, 'Extra Packages add-on'), { ok: true });
    const year = checkDataManifest({ format: 1, texLive: 2027, abi: 'abc' }, expected, 'Extra Packages add-on');
    assert.ok(!year.ok && /built from TeX Live 2027, but this version of the extension uses TeX Live 2026/.test(year.message));
    const abi = checkDataManifest({ format: 1, texLive: 2026, abi: 'zzz' }, expected, 'Extra Packages add-on');
    assert.ok(!abi.ok && /different engine build/.test(abi.message));
    const format = checkDataManifest({ format: 9 }, expected, 'Extra Packages add-on');
    assert.ok(!format.ok && /cannot read/.test(format.message));
    // Two missing engine builds are not a match.
    assert.equal(checkDataManifest({ format: 1, texLive: 2026 }, { texLive: 2026, abi: undefined as unknown as string }, 'Extra Packages add-on').ok, false);
    assert.equal(checkDataManifest({ format: 1, texLive: 2026, abi: '' }, { texLive: 2026, abi: '' }, 'Extra Packages add-on').ok, false);
  });

  it('refuses an add-on from another TeX Live snapshot than the core (their font maps go together)', () => {
    const b1 = { ...expected, snapshot: '2026/10/15' };
    assert.deepEqual(checkDataManifest({ format: 1, texLive: 2026, abi: 'abc', snapshot: '2026/10/15' }, b1, 'Extra Packages add-on'), { ok: true });
    for (const other of [{ snapshot: '2026/11/01' }, {}]) {
      const r = checkDataManifest({ format: 1, texLive: 2026, abi: 'abc', ...other }, b1, 'Extra Packages add-on');
      assert.ok(!r.ok && /built from another TeX Live snapshot .* than the core packages \(2026\/10\/15\)\. Update both to the same release\./.test(r.message));
    }
    // A core that names no snapshot is not checked against the add-on's (the stand-in add-on names none either).
    assert.equal(checkDataManifest({ format: 1, texLive: 2026, abi: 'abc', snapshot: '2026/10/15' }, expected, 'Extra Packages add-on').ok, true);
  });

  it('a font the add-on holds brings the add-on: a Type 1 file pdfTeX cannot open, a font XeTeX cannot find by name', () => {
    const index = (files: Record<string, string>) => ({ format: 1, packages: {}, files }) as unknown as PackageIndex;
    const fonts = { set: { id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', index: index({ 'pbkl8r.pfb': 'bookman', 'FiraSans-Regular.otf': 'fira' }) }, image: { id: 'livemd2tex-extra-data' } };
    const macros = { set: { id: 'other-data', label: 'other', index: index({ 'foo.sty': 'foo' }) }, image: { id: 'other-data' } };
    const prepared = (mounted: string[] = []) =>
      ({ packages: { core: null, installed: [fonts, macros], elsewhere: [] }, job: { dataImages: mounted.map((id) => ({ id })) } }) as unknown as PreparedCompile;
    const result = (log: string) => ({ log, blg: null }) as unknown as CompileResult;
    const type1 = '!pdfTeX error: /bin/engine (file pbkl8r.pfb): cannot open Type 1 font file for reading\n';
    assert.deepEqual(imagesForNotFound(result(type1), prepared()), ['livemd2tex-extra-data']);
    assert.deepEqual(imagesForNotFound(result(type1), prepared(['livemd2tex-extra-data'])), [], 'already mounted');
    assert.deepEqual(imagesForNotFound(result(type1.replace('pbkl8r', 'other8r')), prepared()), [], 'a file no set holds');
    // A name is no file: every installed add-on with OpenType or TrueType fonts is offered.
    const byName = './main.tex:3: Package fontspec Error: \n(fontspec)                The font "Fira Sans" cannot be found; this\n';
    assert.deepEqual(imagesForNotFound(result(byName), prepared()), ['livemd2tex-extra-data']);
  });
});

describe('"Add a Package from a File" prepares the files', () => {
  it('places files by kind', () => {
    assert.equal(texmfPathFor('foo', 'foo.sty'), 'tex/latex/foo/foo.sty');
    assert.equal(texmfPathFor('foo', 'foo.bst'), 'bibtex/bst/foo/foo.bst');
    assert.equal(texmfPathFor('foo', 'foo.tfm'), 'fonts/tfm/public/foo/foo.tfm');
    assert.equal(texmfPathFor('foo', 'README.md'), null);
  });

  it('runs a .ins file with its .dtx and keeps what docstrip made', async () => {
    const runs: string[] = [];
    const prepared = await preparePackages(
      [
        { name: 'tensor.dtx', data: new TextEncoder().encode('%<package>\\ProvidesPackage{tensor}') },
        { name: 'tensor.ins', data: new TextEncoder().encode('\\input docstrip') },
      ],
      async (files, ins) => {
        runs.push(`${ins}: ${files.map((f) => f.path).sort().join(',')}`);
        return [{ path: 'tensor.sty', data: new TextEncoder().encode('\\ProvidesPackage{tensor}') }];
      },
    );
    assert.deepEqual(runs, ['tensor.ins: tensor.dtx,tensor.ins']);
    assert.deepEqual(prepared.packages, ['tensor']);
    assert.deepEqual(prepared.built, ['tensor.sty']);
    assert.deepEqual([...prepared.files.keys()], ['tex/latex/tensor/tensor.sty']);
    assert.deepEqual(projectCopies(prepared).map((f) => f.path), ['tensor.sty']);
  });

  it('opens a CTAN ZIP: a TDS tree keeps its paths; a plain folder is placed by kind; documentation is left out', async () => {
    const tds = storedZip({ 'tex/latex/pkg/pkg.sty': 'x', 'bibtex/bst/pkg/pkg.bst': 'y', 'doc/latex/pkg/pkg.pdf': 'z' });
    const a = await preparePackages([{ name: 'pkg.tds.zip', data: new Uint8Array(tds) }], async () => []);
    assert.deepEqual([...a.files.keys()].sort(), ['bibtex/bst/pkg/pkg.bst', 'tex/latex/pkg/pkg.sty']);
    assert.deepEqual(a.skipped, ['doc/latex/pkg/pkg.pdf']);
    const plain = storedZip({ 'other/other.sty': 'x', 'other/README.md': 'r', 'other/other.cfg': 'c' });
    const b = await preparePackages([{ name: 'other.zip', data: new Uint8Array(plain) }], async () => []);
    assert.deepEqual([...b.files.keys()].sort(), ['tex/latex/other/other.cfg', 'tex/latex/other/other.sty']);
    const evil = storedZip({ '../escape.sty': 'x' });
    const c = await preparePackages([{ name: 'evil.zip', data: new Uint8Array(evil) }], async () => []);
    assert.equal(c.files.size, 0);
  });
});

describe('the package index is the same in the extension and in the build scripts', () => {
  it('loadsOf and buildPackageIndex give the same results in TypeScript and in scripts/lib/package-index.mjs', async () => {
    const mjs = await importScript<{
      loadsOf(t: string): string[];
      buildPackageIndex(files: string[], read: (rel: string) => string): PackageIndex;
    }>('scripts/lib/package-index.mjs');
    const texts: Record<string, string> = {
      'tex/latex/a/a.sty': '\\RequirePackage[opt]{b,c}\n% \\RequirePackage{commented}\n\\input{d.cfg}\n\\LoadClass{article}\n\\usepackage{\\x}',
      'tex/latex/b/b.sty': '\\RequirePackageWithOptions{a}\n\\input e.tex ',
      'tex/latex/a/d.cfg': '',
      'bibtex/bst/a/a.bst': '',
      'fonts/tfm/public/f/f.tfm': '',
      'fonts/map/dvips/f/f.map': '',
      'tex/generic/c/c.sty': '',
    };
    for (const t of Object.values(texts)) {
      assert.deepEqual(loadsOf(t), mjs.loadsOf(t));
    }
    const files = Object.keys(texts);
    assert.deepEqual(buildPackageIndex(files, (r) => texts[r]), mjs.buildPackageIndex(files, (r: string) => texts[r]));
    assert.deepEqual(buildPackageIndex(files, (r) => texts[r]).packages.a.requires, ['article.cls', 'b.sty', 'c.sty']);
  });
});

describe('an add-on shares no file name with the core', () => {
  it("names the files an add-on's index shares with the core's, which the extension and the builder refuse", () => {
    const index = (files: Record<string, string>) => ({ format: 1, packages: {}, files });
    assert.deepEqual(filesBothHold(index({ 'article.cls': 'base', 't1.cmap': 'cmap' }), index({ 'memoir.cls': 'memoir', 't1.cmap': 'mmap' })), ['t1.cmap']);
    assert.deepEqual(filesBothHold(index({ 'article.cls': 'base' }), index({ 'memoir.cls': 'memoir' })), []);
    assert.deepEqual(filesBothHold(null, index({ 'memoir.cls': 'memoir' })), [], 'no core index, nothing to compare');
  });

  it("the builder's stop is the extension's rule: scripts/lib/package-index.mjs's filesBothHold gives the same names", async () => {
    const mjs = await importScript<{ filesBothHold(core: PackageIndex | null, addOn: PackageIndex): string[] }>('scripts/lib/package-index.mjs');
    const index = (files: Record<string, string>) => ({ format: 1, packages: {}, files });
    const cases: [PackageIndex | null, PackageIndex][] = [
      [index({ 'article.cls': 'base', 't1.cmap': 'cmap', 'ot1.cmap': 'cmap' }), index({ 'memoir.cls': 'memoir', 't1.cmap': 'mmap', 'ot1.cmap': 'mmap' })],
      [index({ 'article.cls': 'base' }), index({ 'memoir.cls': 'memoir' })],
      [null, index({ 'memoir.cls': 'memoir' })],
    ];
    for (const [core, addOn] of cases) {
      assert.deepEqual(mjs.filesBothHold(core, addOn), filesBothHold(core, addOn));
    }
    assert.deepEqual(mjs.filesBothHold(...cases[0]), ['t1.cmap', 'ot1.cmap']);
    // The builder calls it, not a copy of its own.
    const builder = readFileSync(path.join(root, 'scripts', 'build-bundle.mjs'), 'utf8');
    assert.match(builder, /import \{[^}]*\bfilesBothHold\b[^}]*\} from '\.\/lib\/package-index\.mjs'/);
    assert.match(builder, /const shared = filesBothHold\(coreIndex, extraIndex\);/);
  });
});

describe('a file of the user\'s package folder that the scan did not see is asked for on the next compile', () => {
  // A project in memory, for prepareCompile.
  const memoryFs = (files: Record<string, string>): ProjectFs => ({
    async readDirectory(rel) {
      const prefix = rel ? `${rel}/` : '';
      const seen = new Map<string, 'file' | 'dir'>();
      for (const p of Object.keys(files).filter((f) => f.startsWith(prefix))) {
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf('/');
        seen.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir');
      }
      return [...seen];
    },
    async readFile(rel) {
      if (!(rel in files)) {
        throw new Error(`no such file: ${rel}`);
      }
      return new TextEncoder().encode(files[rel]);
    },
  });
  const core = index({ base: { files: ['article.cls'] } });
  const userIndex = index({ userpkg: { files: ['userpkg.sty'] } });
  const packages: PackageContext = {
    core,
    installed: [{ set: { id: 'user-packages', label: 'your package folder', index: userIndex }, read: async () => new TextEncoder().encode('% the package') }],
    elsewhere: [],
  };
  // Loaded through a macro the scan does not know: the scan sees no request for userpkg.
  const project = { 'main.tex': '\\documentclass{article}\n\\expandafter\\usepackage\\expandafter{\\csname pkgname\\endcsname}\n\\begin{document}\nText.\n\\end{document}\n' };
  const notFound = (file: string) => ({ ok: true, log: `! LaTeX Error: File \`${file}' not found.\n`, blg: null, bibtexRan: false }) as unknown as CompileResult;

  it('names the file after the "not found", mounts its package on the compile that asks for it, and asks once', async () => {
    const first = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'pdflatex', packages });
    assert.equal(first.job.texmfFiles, undefined, 'the scan alone cannot see the package');
    assert.deepEqual(filesForNotFound(notFound('userpkg.sty'), first), ['userpkg.sty']);
    // A file no installed set holds, or one only an image holds, is not asked for here.
    assert.deepEqual(filesForNotFound(notFound('elsewhere.sty'), first), []);
    const second = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'pdflatex', packages, askFiles: new Set(['userpkg.sty']) });
    assert.deepEqual(second.job.texmfFiles?.map((f) => f.path), ['tex/latex/userpkg/userpkg.sty']);
    assert.deepEqual(second.packageScan?.missing, [], 'a file asked for this way is no missing notice');
    // A file asked for that the folder no longer holds (removed meanwhile) gives no notice either.
    const gone = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'pdflatex', packages, askFiles: new Set(['gone.sty']) });
    assert.deepEqual(gone.packageScan?.missing, []);
    // The runner keeps what it asked for per document and asks only for new names, so a file that is still not
    // found after it was mounted starts no further compile.
    const asked = new Set(['userpkg.sty']);
    assert.deepEqual(filesForNotFound(notFound('userpkg.sty'), second).filter((f) => !asked.has(f)), []);
    const runner = readFileSync(path.join(root, 'src', 'extension', 'compile', 'runner.ts'), 'utf8');
    assert.match(runner, /const ask = filesForNotFound\(result, prepared\)\.filter\(\(f\) => !asked\.has\(f\)\);/);
  });

  it('a scan that stops at its budget is marked, and the runner says so in its log', async () => {
    // More distinct input names than the budget has steps: the walk stops, and the compile still runs. (Names with
    // a parameter in them, which the project collection does not try to read as files.)
    const names = Array.from({ length: SCAN_BUDGET + 10 }, (_, i) => `\\input{n#${i}}`).join('\n');
    const big = { 'main.tex': `\\documentclass{article}\n${names}\n\\begin{document}x\\end{document}\n` };
    const prepared = await prepareCompile({ fs: memoryFs(big), mainRel: 'main.tex', engineSetting: 'pdflatex', packages });
    assert.equal(prepared.scanStopped, true);
    const small = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'pdflatex', packages });
    assert.equal(small.scanStopped, undefined);
    const runner = readFileSync(path.join(root, 'src', 'extension', 'compile', 'runner.ts'), 'utf8');
    assert.match(runner, /if \(prepared\.scanStopped\) \{\n\s+log\.warn\(`\$\{target\.label\}: the package scan stopped at its work limit/);
  });
});

describe('the forms the walk does not follow are mounted on the compile after "not found"', () => {
  // Each document loads userpkg, which the user's package folder holds, in a file or through a name the walk does
  // not follow (docs/DEVELOPING.md, "When a package is missing"). The first compile cannot mount it; the log's
  // "not found" names it, and the next compile, asking for it, mounts it.
  const memoryFs = (files: Record<string, string>): ProjectFs => ({
    async readDirectory(rel) {
      const prefix = rel ? `${rel}/` : '';
      const seen = new Map<string, 'file' | 'dir'>();
      for (const p of Object.keys(files).filter((f) => f.startsWith(prefix))) {
        const rest = p.slice(prefix.length);
        const slash = rest.indexOf('/');
        seen.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir');
      }
      return [...seen];
    },
    async readFile(rel) {
      if (!(rel in files)) {
        throw new Error(`no such file: ${rel}`);
      }
      return new TextEncoder().encode(files[rel]);
    },
  });
  const packages: PackageContext = {
    core: index({ base: { files: ['article.cls'] } }),
    installed: [{ set: { id: 'user-packages', label: 'your package folder', index: index({ userpkg: { files: ['userpkg.sty'] } }) }, read: async () => new TextEncoder().encode('% the package') }],
    elsewhere: [],
  };
  const D = '\\documentclass{article}\n';
  const E = '\n\\begin{document}x\\end{document}\n';
  const P = '\\usepackage{userpkg}\n';
  const cases: [string, Record<string, string>][] = [
    ['a file name held in a macro', { 'main.tex': `${D}\\newcommand{\\prefile}{settings/pk}\n\\input{\\prefile}${E}`, 'settings/pk.tex': P }],
    ['the same with \\def and no braces', { 'main.tex': `${D}\\def\\prefile{pk}\n\\input\\prefile${E}`, 'pk.tex': P }],
    ['a folder held in a macro', { 'main.tex': `${D}\\newcommand\\figdir{figs}\\input{\\figdir/setup}${E}`, 'figs/setup.tex': P }],
    ['the import package with a macro folder', { 'main.tex': `${D}\\usepackage{import}\\def\\d{settings/}\\import{\\d}{pk}${E}`, 'settings/pk.tex': P }],
    ['\\let alias of \\input', { 'main.tex': `${D}\\let\\load\\input\n\\load{settings/pk}${E}`, 'settings/pk.tex': P }],
    ['\\let alias of \\include, with "="', { 'main.tex': `${D}\\let\\load=\\include\n\\load{ch}${E}`, 'ch.tex': P }],
    ['a macro whose input name starts with a parameter', { 'main.tex': `${D}\\newcommand\\ld[2][x]{\\input{#1/#2}}\n\\ld[settings]{pk}${E}`, 'settings/pk.tex': P }],
    ['a \\def with two parameters', { 'main.tex': `${D}\\def\\ld#1#2{\\input{#1/#2}}\n\\ld{settings}{pk}${E}`, 'settings/pk.tex': P }],
    ['etoolbox\'s \\forcsvlist with \\input', { 'main.tex': `${D}\\forcsvlist{\\input}{q/one,q/two}${E}`, 'q/one.tex': '', 'q/two.tex': P }],
    ['the project\'s own package loads it', { 'main.tex': `${D}\\usepackage{my}${E}`, 'my.sty': '\\RequirePackage{userpkg}' }],
  ];
  const notFound = { ok: true, log: "! LaTeX Error: File `userpkg.sty' not found.\n", blg: null, bibtexRan: false } as unknown as CompileResult;

  for (const [label, files] of cases) {
    it(label, async () => {
      const first = await prepareCompile({ fs: memoryFs(files), mainRel: 'main.tex', engineSetting: 'pdflatex', packages });
      assert.equal(first.job.texmfFiles, undefined, 'the walk followed it after all; move the case to the walk\'s tests');
      const ask = filesForNotFound(notFound, first);
      assert.deepEqual(ask, ['userpkg.sty']);
      const second = await prepareCompile({ fs: memoryFs(files), mainRel: 'main.tex', engineSetting: 'pdflatex', packages, askFiles: new Set(ask) });
      assert.deepEqual(second.job.texmfFiles?.map((f) => f.path), ['tex/latex/userpkg/userpkg.sty']);
    });
  }
});

describe('the "not found" wordings the retry reads', () => {
  // Each line as the engine writes it (checked on the bundled engine; biblatex's from its source), and the files it
  // names. A name counts only when an installed set holds it.
  const wordings: [string, string, string[]][] = [
    ['LaTeX', "! LaTeX Error: File `userpkg.sty' not found.", ['userpkg.sty']],
    ['a pgf module', "! LaTeX Error: File `pgfmodulefoo.code.tex' not found.", ['pgfmodulefoo.code.tex']],
    ['fontenc', "fontenc.sty:115: Package fontenc Error: Encoding file `xx9enc.def' not found.", ['xx9enc.def']],
    [
      'TikZ',
      "./main.tex:3: Package tikz Error: I did not find the tikz library 'hobby'. I looked for files named tikzlibraryhobby.code.tex and pgflibraryhobby.code.tex, but neither could be found in the current texmf trees..",
      ['tikzlibraryhobby.code.tex', 'pgflibraryhobby.code.tex'],
    ],
    [
      'pgf',
      "./main.tex:3: Package pgf Error: I did not find the pgf library 'x'. I looked for the file named pgflibraryx.code.tex, but could not find it in the current texmf trees..",
      ['pgflibraryx.code.tex'],
    ],
    ['pgfplots', "./main.tex:3: I can't find file `pgflibrarypgfplots.fillbetween.code.tex'.", ['pgflibrarypgfplots.fillbetween.code.tex', 'tikzlibrarypgfplots.fillbetween.code.tex']],
    ['a font definition, by the name as written', 'LaTeX Font Info:    No file T1uag.fd. on input line 3.', ['T1uag.fd']],
    ['a name with a space', "! LaTeX Error: File `my pkg.sty' not found.", ['my pkg.sty']],
    ['babel', "babel.sty:4481: Package babel Error: Unknown option 'ngerman'.", ['ngerman.ldf']],
    ['biblatex style', "Package biblatex Error: Style 'apa' not found.", ['apa.bbx', 'apa.cbx']],
    ['biblatex language', "Package biblatex Error: File 'german.lbx' not found!", ['german.lbx']],
    ['BibTeX', "I couldn't open style file alphaurl.bst", ['alphaurl.bst']],
    ['an auxiliary file, which is no request', 'No file main.aux.', []],
  ];
  for (const [label, line, names] of wordings) {
    it(label, () => {
      assert.deepEqual(notFoundFiles({ log: line, blg: null }), names);
    });
  }

  it('a TikZ library is asked for from the user\'s folder, and its image is mounted from an add-on', () => {
    const log = wordings[3][1];
    const result = { ok: true, log, blg: null, bibtexRan: false } as unknown as CompileResult;
    const user = { set: { id: 'user-packages', label: 'your package folder', index: index({ hobbylib: { files: ['tikzlibraryhobby.code.tex'] } }) }, read: async () => new Uint8Array() };
    const image = { set: { id: 'livemd2tex-extra-data', label: 'Extra Packages add-on', index: index({ hobby: { files: ['tikzlibraryhobby.code.tex'] } }) }, image: { id: 'livemd2tex-extra-data' } };
    const prepared = (installed: unknown[]) => ({ job: { main: 'main.tex', files: [], dataImages: [] }, packages: { core: null, installed, elsewhere: [] } }) as unknown as PreparedCompile;
    assert.deepEqual(filesForNotFound(result, prepared([user])), ['tikzlibraryhobby.code.tex']);
    assert.deepEqual(imagesForNotFound(result, prepared([image])), ['livemd2tex-extra-data']);
    // TikZ's error in the Problems panel names the package and the set that has the library, as "not found" does.
    const shown = diagnosticsFor({ ...result, log: `./main.tex:3: ${log.slice(log.indexOf('Package tikz Error'))}` }, { ...prepared([image]), confinement: [] });
    assert.ok(shown.some((d) => d.message.endsWith('(tikzlibraryhobby.code.tex is in package hobby, in the Extra Packages add-on)')), shown.map((d) => d.message).join('\n'));
  });
});
