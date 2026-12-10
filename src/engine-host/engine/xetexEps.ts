// .eps figures under XeLaTeX (docs/DESIGN.md, "EPS figures under XeLaTeX"). Under pdfLaTeX, epstopdf-base includes
// `fig-eps-converted-to.pdf` for `\includegraphics{fig.eps}`. Under XeTeX epstopdf does nothing, and xetex.def hands
// an .eps figure to xdvipdfmx, which would run Ghostscript through a system() that our engine refuses: the figure is
// lost and xdvipdfmx fails. For a job with CompileJob.xetexEpsRule, the XeTeX pass loads one graphics rule of ours
// instead, so the same converted PDF is included. No engine here, so the unit tests read it as it is.
//
// How it is loaded. A XeTeX pass has no file of ours to load it from, and a file named on the command line would run
// before \documentclass, when the graphics package and its driver are not loaded yet. So the command line itself
// carries the rule: it makes @ a letter, adds the rule to the hook `package/graphics/after` (the LaTeX kernel runs it
// right after graphics.sty, which loads xetex.def, whether the document loads graphicx or graphics), makes @ other
// again and inputs the main file with the \input primitive (\@@input), as TeX does with a file name on the command
// line. The worker passes -jobname, so \jobname and the output names stay the main file's. TeX opens the main file
// as the first file, as without the rule: SyncTeX's inputs, the log's file nesting and the "./main.tex:12:" error
// positions do not change, and an early run waits on the main file's \begin{document} line as before. The log
// differs in four places (test/engine/xetexEps.test.ts compares the logs):
// - the command line TeX echoes ("**" and the line);
// - the two lines the format's \everyjob prints (LaTeX's and L3's release dates), which go to the terminal only,
//   since TeX opens the log at the first \input;
// - so "(./main.tex" and the class file's "(" now share one line;
// - the memory statistics at the end (the rule's macros are in TeX's string pool).
// A figure with no converted PDF also logs "Graphic file (type epspdf)" where TeX Live logs "(type eps)": graphics.sty
// takes the type from the rule before the read. An expandable \filesize test could choose the type, but the
// difference is one log line, and no code reads it.
//
// The rule (our own text, under the extension's licence, GPL-3.0-or-later), checked against xetex.def and
// graphics.sty of TeX Live 2026:
// - A graphics type of our own, `epspdf`, for .eps, .EPS, .ps and .PS, each with the file xetex.def reads for it
//   (\Gin@rule@.eps and its siblings: .EPS reads ".eps", .PS reads ".ps"). Only when the driver is xetex.def.
// - The same type for gzipped figures, .eps.gz and .ps.gz (graphics.sty reads a final ".gz" with the extension
//   before it). xetex.def has no rule of its own for them: its fallback rule (\Gin@rule@*) reads the gzipped file
//   itself as EPS, so TeX finds no %%BoundingBox there and xdvipdfmx would need Ghostscript. Ours reads the
//   converted PDF; without one it falls back to that same read and include, so the result is TeX Live's.
// - The converted file is epstopdf's name: `<base>-<extension without the dot>-converted-to.pdf` in the figure's own
//   folder, so `figs/fig.eps` gives `figs/fig-eps-converted-to.pdf` and `fig.eps.gz` gives
//   `fig-eps.gz-converted-to.pdf` (with \graphicspath, graphics.sty's \Gin@base
//   holds the folder it found the figure in).
// - The read (\Gread@epspdf) measures the converted file: xetex.def's \Gread@pdf ignores its argument and measures
//   \Gin@base\Gin@ext, so the read sets both to the converted file's, calls it, and puts both back. The size is then
//   the PDF's page box (XeTeX takes the crop box, else the media box), and no `fig.bb` beside the figure is read.
// - The include (\Ginclude@epspdf) builds the converted name itself from \Gin@base and \Gin@ext and calls
//   xetex.def's \Ginclude@pdf. It does not depend on the read: graphics.sty skips the read when bb, natwidth or
//   viewport gives the size.
// - Where the converted file is not there, both fall back to what xetex.def does (\Gread@eps, \Ginclude@eps), so a
//   figure without one behaves as on TeX Live.
// - Code in a hook runs in the order it was added, and code added at the document's top level runs last. Ours is
//   added first, on the command line, and a \DeclareGraphicsRule{.eps} in the preamble runs after the hook: a
//   document's own rule wins, as on TeX Live.
// - graphicx's type= key (type=eps,ext=.eps,read=.eps) names the type itself and uses no rule, so such a figure goes
//   to xdvipdfmx as on TeX Live.

/** The hook label of the rule, for a document that wants to remove it (\RemoveFromHook{package/graphics/after}[livemd2tex]). */
export const EPS_RULE_LABEL = 'livemd2tex';

/**
 * The rule, as TeX code with @ a letter. Each line ends in % and the lines are joined into one (epsRuleLine), so the
 * text holds no other %.
 */
export const EPS_RULE = String.raw`\AddToHook{package/graphics/after}[${EPS_RULE_LABEL}]{%
  \def\Gin@epspdf@driver{xetex.def}%
  \ifx\Gin@driver\Gin@epspdf@driver
    \def\Gin@epspdf@name{\Gin@base-\expandafter\@gobble\Gin@ext-converted-to.pdf}%
    \def\Gread@epspdf#1{%
      \IfFileExists{\Gin@epspdf@name}%
        {\let\Gin@epspdf@base\Gin@base
         \let\Gin@epspdf@ext\Gin@ext
         \edef\Gin@base{\Gin@base-\expandafter\@gobble\Gin@ext-converted-to}%
         \def\Gin@ext{.pdf}%
         \Gread@pdf{\Gin@base\Gin@ext}%
         \let\Gin@base\Gin@epspdf@base
         \let\Gin@ext\Gin@epspdf@ext}%
        {\Gread@eps{#1}}}%
    \def\Ginclude@epspdf#1{%
      \IfFileExists{\Gin@epspdf@name}%
        {\edef\Gin@epspdf@file{\Gin@epspdf@name}%
         \expandafter\Ginclude@pdf\expandafter{\Gin@epspdf@file}}%
        {\Ginclude@eps{#1}}}%
    \@namedef{Gin@rule@.eps}#1{{epspdf}{.eps}{#1}}%
    \@namedef{Gin@rule@.EPS}#1{{epspdf}{.eps}{#1}}%
    \@namedef{Gin@rule@.ps}#1{{epspdf}{.ps}{#1}}%
    \@namedef{Gin@rule@.PS}#1{{epspdf}{.ps}{#1}}%
    \@namedef{Gin@rule@.eps.gz}#1{{epspdf}{.eps.gz}{#1}}%
    \@namedef{Gin@rule@.ps.gz}#1{{epspdf}{.ps.gz}{#1}}%
  \fi}%
`;

/**
 * The rule on one line: each "%", the line end and the next line's indent go; a line end without "%" becomes one
 * space, as TeX reads it.
 */
export function epsRuleLine(): string {
  return EPS_RULE.replace(/%\r?\n[ \t]*/g, '').replace(/\r?\n[ \t]*/g, ' ').trim();
}

/**
 * The XeTeX pass's input argument with the rule (in place of the main file's name): @ a letter, the rule, @ other
 * again, then the main file through the \input primitive, its name in quotes as web2c quotes a name with a space.
 */
export function xetexEpsInput(mainName: string): string {
  return `\\catcode\`\\@=11\\relax${epsRuleLine()}\\catcode\`\\@=12\\relax\\csname @@input\\endcsname"${mainName}"`;
}
