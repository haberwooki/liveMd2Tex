// The pdfLaTeX preamble format (docs/DESIGN.md, "The preamble format"): the two wrapper files the worker writes
// around mylatexformat.ltx, and the pure rules both the worker and the engine host apply (which documents may have a
// format, the dump's command line, the dump-time check's line, the problems of a log). No engine here, so the unit
// tests read it as it is.
//
// mylatexformat.ltx (Florent Chervet, 2011/02/12 v3.4, LPPL 1.3 or later; "From an original idea by David Carlisle -
// mylatex.ltx 1994/09/27", per its own header) comes from the TeX data, never from the extension: it redefines
// \begin so that \begin{document} ends the run with \dump, and puts in \everyjob the code that, in each later run,
// skips the document's lines up to \begin{document}. Our two files are short texts of our own, under the
// extension's licence (GPL-3.0-or-later). They work through mylatexformat's internals:
// - both use its file-chaining trick (\expandafter\input\endinput as each file's last line, which mylatexformat
//   takes from David Carlisle's mylatex.ltx): TeX's command line names the four files in turn, and each one, as it
//   ends, inputs the next name on that line;
// - WRAPPER_BEFORE notes what the dump-time check needs (the colour-stack probe, pdfTeX's counters, the random seed,
//   \everyjob), through copies of the primitives taken before any package runs, and wraps the pdfTeX primitives whose
//   state a format does not keep;
// - WRAPPER_AFTER redefines mylatexformat's \MYLATEX@fontpreloading, which \endofdump calls just before \dump. In its
//   place: no font preloading (the extra fonts gave every font of the PDF another resource name), \begin made
//   \protected again (mylatexformat's \gdef dropped it), mylatexformat's own cmap fix (written anew: cmap's
//   per-encoding markers are cleared), the current page carried into the format, the wrapped primitives put back,
//   and the dump-time check, which ends the run without a format when the preamble made state the format cannot
//   keep.
//
// What the dump-time check rests on, in pdfTeX's sources at the engine's commit (TeX Live's texk/web2c/pdftexdir):
// loading a format sets all of pdfTeX's own font arrays to empty (pdftex.ch 311-342). Objects (\pdfobj) and images
// (\pdfximage) made in the preamble are kept by the dump, so the check counts them without refusing them (decided on
// 2026-11-02; an earlier design refused them too, which would have refused every TikZ, pgf and beamer preamble, since
// pgf reserves three objects whenever it loads). A \filecontents environment in the preamble refuses the format:
// during the dump its text reaches the page, because mylatexformat's \openout takes its argument up to the next
// space (mylatexformat.ltx line 190) and the kernel's \filecontents gives it none after the file name (latex.ltx line
// 19291). WRAPPED_PRIMITIVES below holds the primitives whose effect a format loses, with the source lines.

/** Where the worker writes the wrapper files and a stored format: outside /project, so no project file can stand in. */
export const PREAMBLE_DIR = '/engine/preamble';
export const WRAPPER_BEFORE_PATH = `${PREAMBLE_DIR}/livemd2tex-before.tex`;
export const WRAPPER_AFTER_PATH = `${PREAMBLE_DIR}/livemd2tex-after.tex`;
/**
 * mylatexformat.ltx in the mounted data, in kpathsea's order: the core data, then the Extra Packages add-on
 * (/texmf-extra, worker.ts) for an older core data set that lacks it. The dump names it by full path, so a project
 * file of that name cannot take its place.
 */
export const MYLATEXFORMAT_PATHS = ['/texlive/texmf-dist/tex/latex/mylatexformat/mylatexformat.ltx', '/texmf-extra/tex/latex/mylatexformat/mylatexformat.ltx'];
/** The standard pdfLaTeX format the dump starts from, by full path without ".fmt" (web2c adds it to "&name"). */
export const BASE_FORMAT = '/texlive/texmf-dist/texmf-var/web2c/pdftex/pdflatex';

/**
 * The pdfTeX primitives whose effect a format does not keep and that no counter shows (pdftex.web 33215-33251 dumps
 * pdf_mem, the object table, the image meta and the glyph-to-Unicode tree, nothing else of pdfTeX's own state):
 * the info, catalog, names and trailer lists and the trailer ID, map files and lines (mapfile.c dumps nothing),
 * outlines, the font arrays (\pdffontattr, \pdffontexpand, \pdfincludechars, \pdfnobuiltintounicode, \pdfcopyfont;
 * the font dump at pdftex.web 33105-33127 holds none of pdfTeX's font arrays), \letterspacefont (a virtual font in
 * those arrays, pdftex.web 17722-17800) and the random seed (set at each run's start, pdftex.web 33599). Each is
 * wrapped under its plain name, under the LaTeX kernel's copies \tex_<name>:D and \tex_<name without "pdf">:D (the
 * 2026 kernel names \tex_fontexpand:D, \tex_copyfont:D and \tex_setrandomseed:D so, expl3-code.tex 764-796), and
 * through \pdfprimitive and the kernel's \tex_primitive:D. Not wrapped: \pdfglyphtounicode (its tree is dumped,
 * tounicode.c 497-520), \pdfnoligatures (it changes font_info, which is dumped, pdftex.web 17256-17263, and it is also
 * read as a value), \pdfmatch (expandable; its \pdflastmatch is a stated limit).
 */
export const WRAPPED_PRIMITIVES = [
  'pdfmapline',
  'pdfmapfile',
  'pdfinfo',
  'pdfcatalog',
  'pdfnames',
  'pdftrailer',
  'pdftrailerid',
  'pdfoutline',
  'pdffontattr',
  'pdffontexpand',
  'pdfincludechars',
  'pdfnobuiltintounicode',
  'pdfsetrandomseed',
  'pdfcopyfont',
  'letterspacefont',
] as const;

/** A primitive's name without its "pdf" (the kernel's second copy name). */
export const withoutPdf = (name: string): string => name.replace(/^pdf/, '');

const wrapCalls = (macro: string) => WRAPPED_PRIMITIVES.map((p) => `\\${macro}{${p}}{${withoutPdf(p)}}`).join('%\n') + '%';

/** The expandable lookup \pdfprimitive becomes: by meaning first (\escapechar does not matter), then by name. */
const primitiveChain = WRAPPED_PRIMITIVES.map((p) => `\\ifx#1\\LMTPw${p}\\LMTPpick\\LMTPw${p}\\fi`).join('');

/**
 * Wrapper 1 of 2, read before mylatexformat.ltx (our own text; GPL-3.0-or-later). Plain TeX names only: "@" is not a
 * letter yet. It takes copies of the primitives its probes use, records the counters the check compares, and wraps
 * WRAPPED_PRIMITIVES and \pdfprimitive so that a use of any of them is noted (\LMTPnote). \pdfprimitive stays
 * expandable: for a wrapped primitive it gives our wrapper, for any other its own meaning.
 */
export const WRAPPER_BEFORE = `% liveMd2Tex: the preamble format's first wrapper (before mylatexformat.ltx). GPL-3.0-or-later.
\\let\\LMTPcolorstackinit\\pdfcolorstackinit
\\let\\LMTPlastxform\\pdflastxform
\\let\\LMTPlastobj\\pdflastobj
\\let\\LMTPlastximage\\pdflastximage
\\let\\LMTPrandomseed\\pdfrandomseed
\\edef\\LMTPstacksBefore{\\LMTPcolorstackinit{}}%
\\edef\\LMTPformsBefore{\\the\\LMTPlastxform}%
\\edef\\LMTPobjectsBefore{\\the\\LMTPlastobj}%
\\edef\\LMTPimagesBefore{\\the\\LMTPlastximage}%
\\edef\\LMTPseedBefore{\\the\\LMTPrandomseed}%
\\edef\\LMTPjobBefore{\\the\\everyjob}%
\\def\\LMTPused{}%
\\protected\\def\\LMTPnote#1{\\expandafter\\gdef\\expandafter\\LMTPused\\expandafter{\\LMTPused#1 }}%
\\def\\LMTPwrapcopy#1#2{\\ifcsname#1\\endcsname
    \\expandafter\\ifx\\csname#1\\expandafter\\endcsname\\csname LMTPorig#2\\endcsname
      \\expandafter\\let\\csname#1\\expandafter\\endcsname\\csname LMTPw#2\\endcsname
    \\fi
  \\fi}%
\\def\\LMTPwrap#1#2{%
  \\expandafter\\let\\csname LMTPorig#1\\expandafter\\endcsname\\csname#1\\endcsname
  \\expandafter\\protected\\expandafter\\edef\\csname LMTPw#1\\endcsname
    {\\noexpand\\LMTPnote{#1}\\expandafter\\noexpand\\csname LMTPorig#1\\endcsname}%
  \\expandafter\\let\\csname#1\\expandafter\\endcsname\\csname LMTPw#1\\endcsname
  \\LMTPwrapcopy{tex_#1:D}{#1}\\LMTPwrapcopy{tex_#2:D}{#1}}%
${wrapCalls('LMTPwrap')}
\\let\\LMTPorigpdfprimitive\\pdfprimitive
\\def\\LMTPpick#1#2\\fi#3\\LMTPorigpdfprimitive#4{\\fi#1}%
\\def\\LMTPstrip#1{}%
\\def\\LMTPprimitive#1{${primitiveChain}%
  \\ifcsname LMTPw\\expandafter\\LMTPstrip\\string#1\\endcsname
    \\expandafter\\LMTPpick\\csname LMTPw\\expandafter\\LMTPstrip\\string#1\\endcsname\\fi
  \\LMTPorigpdfprimitive#1}%
\\let\\pdfprimitive\\LMTPprimitive
\\ifcsname tex_primitive:D\\endcsname
  \\expandafter\\ifx\\csname tex_primitive:D\\endcsname\\LMTPorigpdfprimitive
    \\expandafter\\let\\csname tex_primitive:D\\endcsname\\LMTPprimitive
  \\fi
\\fi
\\expandafter\\input\\endinput
`;

/** The 16 read streams: a stream the preamble left open is closed in every pass on a format (TeX dumps no stream). */
const streamChecks = Array.from({ length: 16 }, (_, n) => `\\ifeof${n} \\else\\LMTPopenone\\fi`).join('');

/**
 * Wrapper 2 of 2, read after mylatexformat.ltx ("@" is a letter there). It redefines \MYLATEX@fontpreloading, which
 * mylatexformat's \endofdump calls before \dump. The check writes one line to the log ("liveMd2Tex preamble check:
 * ...", parseDumpCheck) and refuses, by stopping the run with a fatal error before \dump, when the preamble made a
 * colour stack (the probe: \pdfcolorstackinit makes a stack and returns its number, so the second call's number less
 * the first's, less one, is the number the preamble made), a form (\pdflastxform), set the random seed, left a read
 * stream open, kept a box in register 32767, put code before mylatexformat's test in \begin, used a wrapped
 * primitive, or left more than whatsits and marks on the current page. Objects (\pdflastobj) and images (\pdflastximage) are counted and reported, not refused: pdfTeX dumps
 * the object table, pdf_mem and the image meta (pdftex.web 33215-33251), and the check job's byte comparison
 * catches an immediate one, which every normal pass writes into its PDF.
 *
 * \begin: mylatexformat's clean-up has put back the body of \begin as the preamble left it (the kernel's, with any
 * patch the preamble made, such as etoolbox's \apptocmd), but with \gdef, so without \protected. \LMTPreprotect
 * defines it again with \protected and the same body, the way mylatexformat itself reads that body
 * (\expandafter\x\expandafter{\begin{#1}}, mylatexformat.ltx 184-186). Code the preamble put in front of
 * mylatexformat's own \begin (etoolbox's \pretocmd) ran when the dump reached \begin{document}, and would run again
 * for \begin{document} in every pass on the format; the wrapped \MYLATEX@cleanup finds it the way the clean-up splits
 * \begin (mylatexformat.ltx 193-196: what comes before \MYLATEX@StopAtdocument), and the check refuses.
 *
 * The current page: a format holds none (every run starts with an empty one, pdftex.web 5014-5021), but a preamble
 * can leave whatsits there, which a normal pass ships on page 1 (xcolor's \color{black} at its end leaves a colour
 * push, the kernel's \clearpage an empty \write). The page goes into \box32767 (never allocated: the kernel's
 * allocator stops below 32767, latex.ltx \e@ch@ck and \float@count; a preamble that uses that register refuses the
 * format), by an output routine of our own in a group, with \outputpenalty put back. \deadcycles is set to 0 before
 * \dump, so \dump runs no output routine of the document's (pdftex.web its_all_over); its value is kept and put back
 * when each run on the format starts, as a normal pass has it there. \everyjob then unpacks the page, less the
 * \hbox{} and \topskip glue the capture added. A user's own \everyjob from the preamble is set back at that moment
 * too, so it runs in no job on the format, as in a normal pass.
 *
 * pdftexcmds defines \pdf@primitive only when \meaning\pdfprimitive is the primitive (pdftexcmds.sty 294-309); while
 * our wrapper is in place it is not, so pdftexcmds leaves \pdf@primitive undefined (its test runs in a group, so it
 * is not even \relax), and it is set here as pdftexcmds would have set it.
 */
export const WRAPPER_AFTER = `% liveMd2Tex: the preamble format's second wrapper (after mylatexformat.ltx). GPL-3.0-or-later.
\\def\\LMTPbegin{kept}
\\let\\LMTPcleanup\\MYLATEX@cleanup
\\def\\MYLATEX@cleanup{%
  \\def\\LMTPsplit##1\\MYLATEX@StopAtdocument##2##3\\@nil{\\if\\relax\\detokenize{##1}\\relax\\else\\def\\LMTPbegin{prepended}\\fi}%
  \\expandafter\\LMTPsplit\\begin{##1}\\@nil
  \\LMTPcleanup}
\\def\\MYLATEX@fontpreloading{%
  \\let\\MYLATEX@fontpreloading\\@undefined
  \\LMTPreprotect
  \\LMTPcmap lae,lfe,lgr,ot1,ot1tt,ot6,t1,t2a,t2b,t2c,t5,LAE,LFE,LGR,OT1,OT1TT,OT6,T1,T2A,T2B,T2C,T5,\\relax,%
  \\edef\\LMTPstacks{\\the\\numexpr\\LMTPcolorstackinit{}-\\LMTPstacksBefore-1\\relax}%
  \\edef\\LMTPforms{\\the\\numexpr\\LMTPlastxform-\\LMTPformsBefore\\relax}%
  \\edef\\LMTPobjects{\\the\\numexpr\\LMTPlastobj-\\LMTPobjectsBefore\\relax}%
  \\edef\\LMTPimages{\\the\\numexpr\\LMTPlastximage-\\LMTPimagesBefore\\relax}%
  \\edef\\LMTPseed{\\ifnum\\LMTPrandomseed=\\LMTPseedBefore\\space kept\\else set\\fi}%
  \\edef\\LMTPjobAfter{\\the\\everyjob}%
  \\def\\LMTPopen{0}%
  ${streamChecks}%
  \\xdef\\LMTPdeadcyclesSaved{\\the\\deadcycles}%
  \\def\\LMTPpage{empty}%
  \\ifvoid32767 \\else\\def\\LMTPpage{register}\\fi
  \\ifvmode
    \\ifnum\\lastnodetype=\\m@ne\\else
      \\ifdim\\pagegoal<\\maxdimen
        \\def\\LMTPpage{box}%
      \\else\\ifvoid32767
        \\def\\LMTPpage{carried}%
        \\edef\\LMTPpenalty{\\the\\outputpenalty}%
        \\begingroup
          \\vbadness\\@M \\vfuzz\\maxdimen
          \\output{\\global\\setbox32767\\box\\@cclv}%
          \\hbox{}\\penalty-\\@Mi
        \\endgroup
        \\global\\outputpenalty\\LMTPpenalty\\relax
      \\fi\\fi
    \\fi
  \\else
    \\def\\LMTPpage{box}%
  \\fi
  \\deadcycles=0\\relax
  \\ifx\\LMTPjobBefore\\LMTPjobAfter
    \\global\\everyjob\\expandafter{\\the\\everyjob\\LMTPrestore}%
  \\else
    \\global\\everyjob\\expandafter{\\LMTPjobBefore\\LMTPrestore\\global\\everyjob\\expandafter{\\LMTPjobUser}}%
    \\global\\let\\LMTPjobUser\\LMTPjobAfter
  \\fi
${wrapCalls('LMTPunwrap')}
  \\ifx\\pdfprimitive\\LMTPprimitive\\let\\pdfprimitive\\LMTPorigpdfprimitive\\fi
  \\ifcsname tex_primitive:D\\endcsname
    \\expandafter\\ifx\\csname tex_primitive:D\\endcsname\\LMTPprimitive
      \\expandafter\\let\\csname tex_primitive:D\\endcsname\\LMTPorigpdfprimitive
    \\fi
  \\fi
  \\@ifpackageloaded{pdftexcmds}{\\ifcsname pdf@primitive\\endcsname
      \\ifx\\pdf@primitive\\relax\\LMTPsetpdfprimitive\\fi
    \\else\\LMTPsetpdfprimitive\\fi}{}%
  \\immediate\\write\\m@ne{liveMd2Tex preamble check: stacks \\LMTPstacks; forms \\LMTPforms; objects \\LMTPobjects;
    images \\LMTPimages; random seed \\LMTPseed; read streams \\LMTPopen; begin \\LMTPbegin; page \\LMTPpage;
    primitives [\\LMTPused].}%
  \\def\\LMTPok{kept}\\ifx\\LMTPseed\\LMTPok\\else\\LMTPrefuse\\fi
  \\ifx\\LMTPbegin\\LMTPok\\else\\LMTPrefuse\\fi
  \\def\\LMTPok{box}\\ifx\\LMTPpage\\LMTPok\\LMTPrefuse\\fi
  \\def\\LMTPok{register}\\ifx\\LMTPpage\\LMTPok\\LMTPrefuse\\fi
  \\ifx\\LMTPused\\@empty\\else\\LMTPrefuse\\fi
  \\ifnum\\numexpr\\LMTPstacks+\\LMTPforms+\\LMTPopen\\relax=\\z@\\else\\LMTPrefuse\\fi
  \\protected\\def\\LMTPnote##1{}%
  \\let\\LMTPstacksBefore\\@undefined \\let\\LMTPformsBefore\\@undefined \\let\\LMTPobjectsBefore\\@undefined
  \\let\\LMTPimagesBefore\\@undefined \\let\\LMTPseedBefore\\@undefined \\let\\LMTPjobBefore\\@undefined
  \\let\\LMTPjobAfter\\@undefined \\let\\LMTPused\\@undefined \\let\\LMTPstacks\\@undefined \\let\\LMTPforms\\@undefined
  \\let\\LMTPobjects\\@undefined \\let\\LMTPimages\\@undefined \\let\\LMTPseed\\@undefined \\let\\LMTPpage\\@undefined
  \\let\\LMTPpenalty\\@undefined \\let\\LMTPok\\@undefined \\let\\LMTPopen\\@undefined \\let\\LMTPwrap\\@undefined
  \\let\\LMTPunwrap\\@undefined \\let\\LMTPwrapcopy\\@undefined \\let\\LMTPcmap\\@undefined \\let\\LMTPrefuse\\@undefined
  \\let\\LMTPreprotect\\@undefined \\let\\LMTPopenone\\@undefined \\let\\LMTPbegin\\@undefined \\let\\LMTPcleanup\\@undefined
  \\let\\LMTPsplit\\@undefined \\let\\LMTPsetpdfprimitive\\@undefined
}
\\def\\LMTPreprotect{\\begingroup\\def\\x##1{\\endgroup\\protected\\gdef\\begin####1{##1}}\\expandafter\\x\\expandafter{\\begin{##1}}}
\\def\\LMTPsetpdfprimitive{\\global\\let\\pdf@primitive\\pdfprimitive}
\\def\\LMTPopenone{\\edef\\LMTPopen{\\the\\numexpr\\LMTPopen+1\\relax}}
\\def\\LMTPcmap#1,{\\ifx\\relax#1\\else
  \\ifcsname cmap@set@#1\\endcsname\\global\\expandafter\\let\\csname cmap@set@#1\\endcsname\\@undefined\\fi
  \\expandafter\\LMTPcmap\\fi}
\\def\\LMTPunwrapcopy#1#2{\\ifcsname#1\\endcsname
    \\expandafter\\ifx\\csname#1\\expandafter\\endcsname\\csname LMTPw#2\\endcsname
      \\expandafter\\let\\csname#1\\expandafter\\endcsname\\csname LMTPorig#2\\endcsname
    \\fi
  \\fi}
\\def\\LMTPunwrap#1#2{%
  \\expandafter\\ifx\\csname#1\\expandafter\\endcsname\\csname LMTPw#1\\endcsname
    \\expandafter\\let\\csname#1\\expandafter\\endcsname\\csname LMTPorig#1\\endcsname
  \\fi
  \\LMTPunwrapcopy{tex_#1:D}{#1}\\LMTPunwrapcopy{tex_#2:D}{#1}}
\\def\\LMTPrefuse{\\immediate\\write\\m@ne{liveMd2Tex preamble check: refused, no format.}%
  \\nonstopmode\\read\\m@ne to\\LMTPrefuse}
\\def\\LMTPrestore{\\deadcycles=\\LMTPdeadcyclesSaved\\relax
  \\ifvoid32767 \\else\\unvbox32767 \\setbox32767\\lastbox\\unskip{\\setbox\\z@\\box32767}\\fi}
\\expandafter\\input\\endinput
`;

/** The check's line in a dump's log ("stacks 0; forms 0; objects 3; ..."), or null when the run never reached it. */
export function parseDumpCheck(log: string): string | null {
  const m = /liveMd2Tex preamble check: (stacks [^\n]*)/.exec(log);
  return m ? m[1].trim() : null;
}

/** Whether a dump's log says the check refused the format. */
export const dumpRefused = (log: string): boolean => log.includes('liveMd2Tex preamble check: refused, no format.');

/** A log line that is an error (TeX's "! " lines and -file-line-error's "file:line:" lines). */
export const isErrorLine = (line: string): boolean => /^! |^\S[^:\n]*:\d+: /.test(line);

/** A line that counts as a problem: an error, a pdfTeX warning, or one of pdfTeX's colour-stack messages. */
const isProblemLine = (line: string): boolean => isErrorLine(line) || /pdfTeX warning|Unknown color stack|is not initialized for use/.test(line);

/**
 * The problems of a log, by their text and place: each error, pdfTeX warning or colour-stack message, as written
 * (its file and line number included), joined for an error with the context line TeX prints after it ("l.<n> ...",
 * the source text up to the error), counted. Two problems are the same only when both lines are the same, so a lost
 * state never passes as a user's own error of the same kind, at the cost that an error that moves is a new problem.
 */
export function problemList(log: string): Map<string, number> {
  const out = new Map<string, number>();
  const lines = log.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!isProblemLine(lines[i])) {
      continue;
    }
    let key = lines[i].trim();
    if (isErrorLine(lines[i])) {
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        if (/^l\.\d+ /.test(lines[j])) {
          key = `${key} | ${lines[j].trimEnd()}`;
          break;
        }
        if (isProblemLine(lines[j])) {
          break;
        }
      }
    }
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}

/** The problems of `a` that `b` lacks, counted (a problem twice in `a` and once in `b` is one). */
export function problemsMissing(a: Map<string, number>, b: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [key, n] of a) {
    for (let k = b.get(key) ?? 0; k < n; k++) {
      out.push(key);
    }
  }
  return out;
}

/** The first line of a main file that holds \begin{document} outside a comment: where mylatexformat stops the dump. */
const BEGIN_LINE = /^([^%\n]*?)\\begin\s*\{document\}([^\n]*)/m;

/**
 * Whether a main file can have a preamble format, and if so the bytes up to and including its \begin{document}
 * line (part of the key). Null, with why, when it cannot: no \begin{document} line; text before or after
 * \begin{document} on that line (the dump would run the text before it, and each pass on the format would run it
 * again; mylatexformat's scan runs the line its own way); a comment after it (it hides the line's end, so the scan,
 * which reads a line up to its end, mylatexformat.ltx 280-288, takes the next line with it and that line loses its
 * end: its last word and the next line's first run together; spaces after it are fine); mylatexformat's own
 * \endofdump in the preamble, which stops the dump elsewhere; or a double quote in the file name (the dump's command
 * line quotes a name that holds a space).
 */
export function preamblePrefix(mainName: string, main: Uint8Array): { prefix: Uint8Array } | { refused: string } {
  if (mainName.includes('"')) {
    return { refused: 'the main file name holds a double quote' };
  }
  // Latin-1 keeps one character per byte, so the match's offsets are byte offsets.
  const text = Buffer.from(main.buffer, main.byteOffset, main.byteLength).toString('latin1');
  const m = BEGIN_LINE.exec(text);
  if (!m) {
    return { refused: 'no line holds \\begin{document}' };
  }
  if (m[1].trim() !== '') {
    return { refused: 'text comes before \\begin{document} on its line' };
  }
  if (/^\s*%/.test(m[2])) {
    return { refused: 'a comment follows \\begin{document} on its line' };
  }
  if (!/^\s*$/.test(m[2])) {
    return { refused: 'text comes after \\begin{document} on its line' };
  }
  const end = text.indexOf('\n', m.index);
  const prefixEnd = end < 0 ? text.length : end + 1;
  if (text.slice(0, prefixEnd).includes('endofdump')) {
    return { refused: "the preamble names mylatexformat's \\endofdump" };
  }
  return { prefix: main.subarray(0, prefixEnd) };
}

/** The dump's command line (one callMain): the base format and mylatexformat between our wrappers, then the main file. */
export function dumpArgv(base: string, mainName: string, mylatexformat: string): string[] {
  const main = /\s/.test(mainName) ? `"${mainName}"` : mainName;
  return ['pdflatex', '-ini', '-no-shell-escape', '-interaction=nonstopmode', '-file-line-error', '-recorder', `-jobname=${base}`, `&${BASE_FORMAT}`, WRAPPER_BEFORE_PATH, mylatexformat, WRAPPER_AFTER_PATH, main];
}

/** Where a pass on a stored format finds it. */
export const formatPath = (base: string): string => `${PREAMBLE_DIR}/${base}.fmt`;
