# liveMd2Tex

A VS Code extension that shows a real LaTeX PDF of a `.tex` or `.md` file beside the editor and updates it as you
type. The TeX engines run inside the extension, so you need no TeX installation. Licence: `GPL-3.0-or-later`
for our own code; the TeX engine's parts keep their own terms (see Licence below, `LICENSE` and
`THIRD_PARTY_NOTICES.md`).

Status: a preview for testers. It is not in any store yet; you install it from a file on GitHub (see Preview,
below).

## What it does

- Typesets a LaTeX document after a short pause in typing, and on save. A save also writes `name.pdf` next to
  the source.
- Typesets Markdown too. Its own converter writes the LaTeX: pandoc's Markdown with citations,
  cross-references, maths, tables, figures and front matter (see Markdown, below).
- Goes from a click in the PDF to the source line, and from a source line to its place in the PDF.
- Lists TeX's errors in the Problems panel on their lines. The 21 most common errors also get a sentence in
  plain words: what usually causes the error, and what to try.
- Turns `.eps` figures into PDF itself, on pdfLaTeX and on XeLaTeX, with its own PostScript interpreter: TeX
  finds the PDF where epstopdf would have made it. Text in standard PostScript fonts is drawn with TeX Gyre fonts
  (Symbol and ZapfDingbats with URW's). PostScript pages (`.ps`, the first page) and gzipped figures (`.eps.gz`,
  `.ps.gz`, unpacked by the extension's own code) are converted too: on XeLaTeX as they are, on pdfLaTeX when the
  document declares an epstopdf rule for them, as TeX Live needs.
- Turns `.svg` figures into PDF itself, for the svg package (`\includesvg`, in the Extra Packages add-on). The
  SVG's text is set by LaTeX, in the document's font, as Inkscape and the svg package do. With
  `inkscapelatex=false` the text is drawn in the PDF instead, in TeX Gyre fonts. Images in the SVG are read only
  from files inside the project folder.
- Names the packages a document needs and does not have, before it compiles, and says how to get each one.
- Gets you started: "New Document from Template" and a walkthrough.

## What it never does

- **No download after installation.** Everything it needs comes with the package when you install it. The
  optional Extra Packages add-on is a second extension, which you install yourself.
- **No network.** It opens no network connection: no update check of its own, no package or font download.
- **No outside program.** It starts no program on your computer. Its only helper process runs the extension's
  own TeX engine, and VS Code's own program runs it. The TeX engines are WebAssembly code inside that process, and
  TeX's shell escape (`\write18`) is off.
- **No telemetry.** It sends nothing, ever, and contains no telemetry library.
- **No administrator rights.** It installs into your VS Code profile like any other extension. It writes your
  PDFs next to their sources, the files you ask for, and its own folder in VS Code's storage.

A few things only you can start. VS Code, not the extension, then does them:

- opening a web or e-mail link you click in the PDF, after VS Code's link prompt;
- opening the CTAN page of a missing package, or "Report a Missing Package", after the same prompt;
- showing a web image in VS Code's own Markdown preview, when you open that preview;
- "Install Extra Packages", which opens VS Code's Extensions view on the add-on.

These rules are checked, not only promised: lint rules, test stubs that block and record every program start
and every connection, and a scan of every file in the package (`docs/DEVELOPING.md` lists them).

## Getting started

Open the walkthrough: in the Command Palette (Ctrl+Shift+P) run "Welcome: Open Walkthrough..." and choose "Get
started with liveMd2Tex". In a few minutes it shows how to open a sample, see the preview, try Markdown, deal
with a missing package, and use the extension beside LaTeX Workshop.

"New Document from Template" (Command Palette, or File > New File) makes a new folder with a starting
document: a LaTeX article, report or slides; a Physical Review, IEEE or Elsevier paper; or a Markdown article,
notes, report, journal paper, or two-column paper with the example preset. The new folder never replaces one
that exists. They are public domain (CC0 1.0), so you can use them for anything.

## Preview

Please try it and tell us what breaks. Issues are answered as time allows, and the TeX package set is rebuilt once
a year with TeX Live.

**Install it.**

1. On https://github.com/haberwooki/liveMd2Tex/releases, open the newest release marked "Pre-release" and
   download its `.vsix` file (the one named `livemd2tex-<version>-preview.vsix`). It is large, about 147 MB,
   because it holds the TeX engine and the core TeX data.
2. In VS Code, open the Extensions view, choose the `...` menu at its top, then "Install from VSIX...", and pick
   the file. Or run `code --install-extension livemd2tex-<version>-preview.vsix` in a terminal.
3. Open a `.tex` or `.md` file. A `.tex` file compiles as you type. If no preview shows, click the PDF
   button at the top right of the editor, press Ctrl+K V (in a Markdown file, Ctrl+K Ctrl+V; Cmd for Ctrl on macOS),
   or right-click in the text, or on the file in the Explorer, and choose "Show PDF Preview". The Command
   Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS) has the same command. A Markdown file gets its PDF this way
   too, as it does from "Open LaTeX Preview".

You need no other extension and no TeX installation. To remove it, uninstall it in the Extensions view.

**What works.** The compile loop and the PDF preview, pdfLaTeX and XeLaTeX, click-through between the PDF and
the source, errors on their lines, Markdown to PDF, templates, and the walkthrough.

**Extra packages.** For more packages and fonts, install the Extra Packages add-on, a second `.vsix`:

1. Open https://github.com/haberwooki/liveMd2Tex/releases/tag/extra-data-ae9dbba-2 and download the `.vsix`
   file (about 240 MB).
2. Install it the same way as above: Extensions view, the `...` menu, "Install from VSIX...".
3. Reload VS Code if it asks.

The "Install Extra Packages" button and the Extensions search will not find the add-on during the preview, because
it is in no store yet. Use the steps above instead.

**What does not work yet.** It is not in the VS Code Marketplace or Open VSX, so VS Code does not update it:
install the next preview by hand. The data holds only part of TeX Live's packages ("How many documents compile"),
remote windows are untested, VS Code 1.123 or later is needed, and the list under "What does not work" applies.

**Report a problem or a missing package** at https://github.com/haberwooki/liveMd2Tex/issues ("Report a Missing
Package" in the Command Palette opens it). Say what you did, what you expected and what happened, and the VS Code
version. The liveMd2Tex output channel (View > Output) has a log you can paste; remove anything private first.

## Markdown

A Markdown file gets a PDF when you ask for its preview (the PDF button at the top right of the editor, "Show PDF
Preview" or "Open LaTeX Preview"), or when its front matter has `latex-preview: true`, or its folder's
`.latexpreview.json` has `"latexPreview": true`. Other Markdown files are left alone. The
extension's own converter writes the LaTeX; there is no pandoc and no other program. The dialect is pandoc's
Markdown, so existing documents work, plus the GitHub and Obsidian habits people use:

- tables with column alignment, footnotes, definition lists, task lists, strikeout and smart quotes; long text
  in a table wraps in its column (with `tabularx`, or under REVTeX in boxes of a fixed width); in a two-column
  document a table spans both columns, at the top of a page (a `table*` float), when it is too wide for a
  column, or when its long text columns would get less than 8em each there (not under acmart);
- maths between `$...$` and `$$...$$` (also `\(...\)`, `\[...\]` and GitHub's forms); `$$...$$ {#eq:id}` is a
  numbered equation;
- LaTeX written in the text, such as `\ref{a}` or `\SI{3}{\metre}`, passes through as written;
- citations `[@key]`, `[@a; @b]`, `[see @a, p. 3]` and `@a`, with natbib, or biblatex with `biblatex: true`;
  cross-references `[@fig:a]`, `[@tbl:b]`, `[@eq:c]`, `[@sec:d]`;
- figures from an image with a caption, tables with `Table: caption {#tbl:id}`, and pandoc's front matter
  (`title`, `author`, `abstract`, `bibliography`, `documentclass`, `header-includes` and the others);
- GitHub alerts and Obsidian callouts (`> [!NOTE]`), `==highlight==`, `[[wikilinks]]` and a few HTML elements.

A document is typeset with pdfLaTeX unless it has characters pdfLaTeX cannot print; then it uses XeTeX, with
DejaVu fonts when Latin Modern lacks a character. `engine: xelatex` and `template: notes` in the front matter
choose directly. "Show Generated LaTeX" shows the LaTeX beside the Markdown and follows the cursor, and "Export
LaTeX" saves it as a `.tex` file. A folder's `.latexpreview.json` can set defaults for its Markdown files and name
a preset: a set of rules for a group's house style, such as the example in `examples/presets/two-column-paper/`.

What the converter does not support gives one plain warning each (see What does not work, below).

## The preview

- The PDF updates after a short pause in typing (1 second; the setting `livemd2tex.pauseMilliseconds`). The
  status bar switches between **Live** and **On save** when you click it. The compile item next to it shows the
  PDF preview when you click it, or the compile log when the last compile failed. Two experimental settings can
  make the preview come sooner (see Settings).
- When a compile you start from a command makes no PDF and no preview is open, a notification says so, with the
  number of errors, and offers the Problems panel and the log.
- A double-click or a Ctrl+click (Cmd+click on macOS) in the PDF opens the source line, with the word selected;
  for Markdown, the Markdown line. Shift+Alt+J in the editor shows the cursor's line in the PDF.
- Several documents in one folder each get their own preview, and the preview follows the editor you work in.
- By keyboard, while the preview has focus: Alt+PageDown and Alt+PageUp turn the pages, Ctrl+= and Ctrl+- zoom,
  Ctrl+0 fits the width, and Shift+Alt+J opens the source of the view's centre. These keys replace VS Code's own
  (window zoom, and Ctrl+0 for the Side Bar) only while the preview has focus. F6 moves between VS Code's parts.
- The preview's tab has three buttons at its top right, on every preview that is the tab shown in its group, focused
  or not: compile now, go to the source of the view's centre (the same action as the page's Source button), and show
  the compile log. The "..." menu there has the switch between live and on-save. A PDF opened as a file has none of
  these: it has no source, compile or log. If two previews are showing and a command cannot tell which one you mean,
  it says so, and a click in the one you want settles it.
- The toolbar and pages have labels for screen readers, and a live region says when the preview is updated and
  how many errors a compile had. Under a High Contrast theme, a toggle draws the pages in the theme's colours.

## Settings

All settings start with `livemd2tex.`.

- `compileOn` (`pause`): when to compile, after each pause in typing or only on save. The status bar switch
  changes it.
- `pauseMilliseconds` (1000): how long a pause in typing is, in milliseconds (200 to 10000).
- `engine` (`pdflatex`): the engine for documents that do not choose one, `pdflatex` or `xelatex`.
- `writePdfOnSave` (on): write the PDF next to the source file after each compile.
- `openPreviewOnCompile` (on): open the PDF preview beside the editor when a document compiles. When it is off,
  the preview opens only when you ask for it ("Show PDF Preview").
- `engineIdleMinutes` (10): stop the engine after this many minutes without a compile; 0 means never.
- `markdown.htmlViewPlugin` (off): show this extension's Markdown dialect in VS Code's own Markdown preview.
- `syncFollowCursor` (off): move the PDF to the cursor's line as the cursor moves.
- `previewFollowsEditor` (on): the preview follows the active editor, and a document without a preview gets one.

Two settings are experimental:

- `nextPassEarly` (`pdflatex`, `all` or `off`; the default is `pdflatex`). After each preview, a copy of the
  engine prepares the next preview: it runs everything before `\begin{document}` in advance. When you next stop
  typing, only the rest is typeset, so the preview comes sooner. The cost: while you edit in live mode, that
  copy holds memory and a copy of the project's files until the engine's idle stop, and it uses CPU time to run
  the preamble after each preview. The date and time printed in the preview can be up to 5 minutes old.
  `pdflatex` turns it on for pdfLaTeX documents, Markdown included. `all` adds XeLaTeX documents. `off` turns it
  off. It never runs in Restricted Mode or in "On save" mode.
- `preambleFormat` (off by default). Saves the start of a pdfLaTeX document, everything before
  `\begin{document}`, in memory only, so later previews skip it. Before it uses a saved start, the extension
  checks in the background that a preview made with it is identical to one made without it. One effect the check
  cannot always see: if the document's preamble records the time of day, or seeds random numbers from it, the
  preview shows the time the saved start was made, earlier the same day. docs/DESIGN.md, "The preamble format",
  lists the other limits. It does nothing for a document that `nextPassEarly` already covers.

## What you install

The first store release will have three items. The two data packages are already released on GitHub
(`core-data-ae9dbba-2` and `extra-data-ae9dbba-2`, each a `.vsix` with its sources).

| Item | What it holds | Size |
|---|---|---|
| liveMd2Tex (`haberwooki.livemd2tex`) | The extension: the compile loop, the TeX engines, the viewer, the Markdown converter, the notices | in the preview `.vsix`, with the core data |
| liveMd2Tex core data (`haberwooki.livemd2tex-core-data`) | The packages and fonts most documents use, the prebuilt formats | 131.7 MB |
| Extra Packages (`haberwooki.livemd2tex-extra-data`) | Optional: many more packages and fonts, publishers' classes among them | 239.9 MB |

The TeX engines are part of the extension itself. The two data items hold TeX's files only, and no code. The
preview `.vsix` holds the extension and the core data, and the extension reads the core data from inside its own
package, so it needs nothing else. For the store release, the core data is planned as a separate item that VS
Code installs with the extension; that link is not built yet.

## Beside LaTeX Workshop

Keep LaTeX Workshop if you use it: it gives completion and the outline, which need no TeX installation, and this
extension builds and previews. The first time you open a `.tex` file in a workspace, this extension offers once
to turn off LaTeX Workshop's automatic build for that workspace, so that a change does not build twice. Nothing is
changed without your yes. The two share no keys, and PDF files still open in LaTeX Workshop's viewer.

## Restricted Mode

In a folder you have not trusted, nothing compiles by itself; a compile you start from a command asks first. The
folder's settings cannot switch on the HTML view for VS Code's own Markdown preview.

## When a package is missing

Before each compile the extension reads the preamble. Each file that the document asks for and no installed package
set has is listed in the Problems panel and in one notification, with what to do. A file that only another package
loads is not listed, since TeX may never ask for it. If TeX does, its error in the Problems panel names the file and
where to get it. The extension reads the main document and the files it includes, without comments, verbatim
text, or what follows `\end{document}`. A bibliography style that the document class chooses is
listed from the second compile on, and BibTeX's own error names where to get it. If TeX reports a file as not
found that your package folder has, which the extension did not see the document load, it compiles once more
with that package.

- **Install Extra Packages**, when the add-on has it. The button opens VS Code's Extensions view on the add-on,
  and you install it there. In the preview the button finds nothing; install the add-on's `.vsix` (see Preview).
- **Add a Package from a File**: a `.sty` or `.cls` file, a `.dtx` file with its `.ins` file (built with the
  extension's own TeX), or a ZIP file from CTAN. The package is kept for all your documents, or put in the
  document's folder.
- Or copy the package's files into the document's folder.

Packages that need a program outside TeX (minted, gnuplottex, pythontex, sagetex, biblatex with Biber) get their
own message, with what to use instead. The svg and epstopdf packages are not among them: the extension converts
`.svg` figures and PostScript figures (`.eps`, `.ps`, `.eps.gz`, `.ps.gz`) itself.

## How many documents compile

Measured on 2026-12-04, on the 0.2.0 code plus the coverage counting fix, with the 2026-10-15 data: the share
of TeX Live's own example and template documents that compile, one document per package (2026-10-15 snapshot,
seed 20261026), with the built-in data alone and with the Extra Packages add-on. On 2026-12-08 the same run's
results were scored again with a stricter rule (below); no document was compiled again.

| Part | Documents measured | Built-in data alone | With the add-on | Left out: fail on TeX Live too / broken as submitted |
|---|---|---|---|---|
| Package examples | 334 | 4 % (95 % interval 3-7 %) | 50 % (45-55 %) | 36 / 30 |
| Journal, conference and thesis templates | 106 | 2 % (1-7 %) | 73 % (63-80 %) | 24 / 18 |
| Beamer packages | 27 | 11 % (4-28 %) | 59 % (41-75 %) | 1 / 4 |

No document was left unmeasured, so each share's worst and best case equal the share.

Each document shows off one package, and the built-in data holds few of them. So these shares measure how many of
TeX Live's packages the data sets cover, not how often a real paper compiles. Most documents that fail ask for a
package or font the data does not hold; with the built-in data alone, most of those are in the add-on. With the
add-on, about 1 failure in 6 has nothing missing: it has more TeX errors than TeX Live, a fatal error or a PDF
of another length, some because the extension has no LuaTeX or Biber.

A document counts as compiling when nothing is reported missing, its PDF is within one page of TeX Live's, and
its last log has no more TeX errors than TeX Live's log for the same document. The error test catches documents
with visible faults, such as a missing font, whose PDF has the right length. Until 2026-12-08 the error test
applied only when the extension ran another engine than TeX Live. With that looser rule, the package examples give
5 % (16 of 334) with the built-in data and 52 % (175 of 334) with the add-on, the templates 79 % (84 of 106) and
the Beamer packages 67 % (18 of 27) with the add-on. The other shares are the same under both rules. Three package
examples, and one template with the add-on, also pass without their bibliography style, which neither data set
holds, so their bibliography is empty. The next run counts such a document as failing.

Fonts are the largest gap. With the add-on, 13 % of the font packages' examples compile (9 of 67). Biber does
not run, so a biblatex bibliography can come out empty. LuaTeX-only, pTeX/CJK and PSTricks documents cannot be
fixed by adding data. The method is in `docs/coverage-method.md`, and every document's result is in
`docs/coverage-report.json`. The page and error counts behind each verdict are in `docs/coverage-shards/`.

## Speed compared with other TeX tools

On five test documents, on one laptop (AMD Ryzen 7 5825U, 15.7 GB, Windows 11), compared with TeX Live 2026 with
latexmk 4.89, Tectonic 0.17.0 and TeXlyre's BusyTeX build 46ebb62 (run by our own driver), 12 repetitions each.
Our side was the code released as 0.2.0, measured with `preambleFormat` and `nextPassEarly` off;
`docs/COMPARISON.md` lists what changed since. Each time is a compile to a finished PDF, with nothing displayed.
Ours leaves out the package scan and writing the PDF. Ours and latexmk reuse the previous run's files; Tectonic and
BusyTeX recompile from the sources.

- Rebuild after a one-line edit: faster than every other tool on all five documents (1.09 to 5.25 times).
- First compile with our engine already running: faster than TeX Live and BusyTeX on all five documents (1.13 to
  4.96 times), and faster than Tectonic on four (1.23 to 1.88 times).
- Tectonic is faster on the Beamer talk's first compile (5091 ms versus 6096 ms). With our engine starting, the
  closer match to TeX Live and Tectonic, which start a process for every compile, it is also faster on the article
  (556 ms versus 627 ms) and slightly faster on the BibTeX document (1526 ms versus 1544 ms). On the long article
  the two are about the same (1501 ms versus 1523 ms).
- Tectonic was timed on edited copies of the Beamer talk (in Latin-1) and the XeTeX document (fonts it finds only
  among those installed in Windows), which it does not compile as written. TeX Live and BusyTeX needed a
  hand-chosen XeTeX setting for the XeTeX document.

The tables, the method, the one-time costs and every per-document number are in `docs/COMPARISON.md`.

## What does not work

- Parts of `.eps` figures: binary tokens, Type 0 (CID) and CFF fonts, `strokepath`, blend modes and soft masks,
  12-bit, lossless or arithmetic-coded JPEG images, and the CCITT fax filter. Each gives a note on the figure, or a
  gray box of the figure's size and a warning on its line when the figure cannot be drawn. Fonts a figure names
  without embedding them are drawn with TeX Gyre's equivalents, so its text can be a little wider or narrower. The
  figure's size is its `%%BoundingBox`, as epstopdf's. A `.ps` file of several pages gives only its first page. On
  pdfLaTeX, `.ps`, `.eps.gz` and `.ps.gz` figures need a rule in the document, as on TeX Live (pdftex.def has none):
  `\usepackage{epstopdf}` and, for example,
  `\epstopdfDeclareGraphicsRule{.ps}{pdf}{.pdf}{ps2pdf -dEPSCrop #1 \OutputFile}` (for a gzipped figure,
  `{gzip -dc #1 | epstopdf --filter --outfile=\OutputFile}`). The extension never runs the command and needs no
  shell escape; it converts the figure itself. On TeX Live the command runs only with `-shell-escape`. Without the
  rule TeX stops with "Unknown graphics extension", and the error's help says what to add. A gzipped figure is named
  without its folder (graphics.sty drops the folder of a name ending in `.gz`), so it must be in the document's folder
  or a `\graphicspath` folder. A figure is converted only when the document names its file in plain text: a name built
  by a macro is not found, and TeX then stops with a missing `...-eps-converted-to.pdf`. A figure over 50 MB (a
  gzipped one also when unpacked), or one that needs more than 10 seconds or more memory than the converter allows,
  gets the gray box. The PDF goes under epstopdf's default name beside the figure, so epstopdf's `outdir` and `suffix`
  options are not followed.
- Parts of `.svg` figures: filters, masks, blend modes, scripts, HTML (`foreignObject`), animation, flowed text and
  text on a path are left out, with a note on the figure. Text set by LaTeX always sits above the drawing, and it
  ignores a clip or a transparency around it. Text in the SVG may use only common formatting, maths and symbol
  commands; text with any other command is shown as plain text. With `inkscapelatex=false`, text in ZapfDingbats is
  drawn only from the font's own codes, not from the Unicode dingbat characters (U+2700 to U+27BF). The svg package's
  `inkscapearea=page` gets the drawing's own box, and its `inkscapeformat=png` or `eps` and a changed `inkscapepath`
  are not supported. A figure that cannot be converted gets a gray box of its size and a warning on its line, and so
  does one over 20 MB, or one that needs more than 10 seconds or more memory than the converter allows.
- Chinese, Japanese and Korean text: their fonts are not included.
- Packages that need an outside program (listed above), and anything else that needs shell escape.
- LuaLaTeX: the engines are pdfLaTeX and XeLaTeX. biblatex runs with its bibtex8 backend, since Biber is not
  included.
- The LaTeX development release (`latex-dev`) and the `mmap` package are left out of the Extra Packages add-on,
  because their files have the same names as files of the core data. The `cmap` package, which the core data
  holds, makes the PDF's text searchable and copyable.
- Also left out of the add-on, because they cannot work here: Chinese thesis and document classes, and four
  general classes whose default font setup loads ctex (they need ctex and its Chinese fonts), LuaLaTeX-only
  classes, packages that need shell escape or a program, packages that need files TeX Live does not ship (the URW
  Arial and MathTime fonts, AcroTeX's form packages), packages whose fonts exist only as Metafont sources (the
  Concrete fonts), and PSTricks, whose figures draw through PostScript and come out empty here.
  `engine/bundle-sets.json` gives each package's reason.
- Some larger font packages are not in the add-on (Fira, Roboto, Source Sans and Source Code Pro, Alegreya,
  Merriweather, New PX, KP Fonts, XCharter and others). The classes and themes that load them are in the add-on,
  but stop with a missing file; `engine/bundle-closure.json` names each.
- Cyrillic in the T2A encoding (`\usepackage[T2A]{fontenc}`, with the Extra Packages add-on) works only in the
  sizes and styles whose font metrics TeX Live ships ready-made. The others need Metafont, which the engine does
  not have, and their text is left out. In a 10 pt document (yes: the text is set; no: it is left out):

  | Size | roman | bold | italic | slanted | bold italic | sans | bold sans | typewriter |
  |---|---|---|---|---|---|---|---|---|
  | `\tiny` (5 pt) | no | no | no | no | no | no | no | yes |
  | `\scriptsize` (7 pt) | yes | yes | no | no | no | no | no | yes |
  | `\footnotesize` (8 pt) | yes | no | no | no | no | no | no | yes |
  | `\small` (9 pt) | yes | yes | yes | yes | no | no | no | yes |
  | `\normalsize` (10 pt) | yes | yes | yes | yes | no | yes | yes | yes |
  | `\large` (12 pt) | yes | yes | yes | no | no | no | no | no |
  | `\Large` (14.4 pt) | no | no | no | no | no | no | no | no |
  | `\LARGE` (17.28 pt) | yes | yes | no | no | no | no | no | no |
  | `\huge` (20.74 pt) | no | no | no | no | no | no | no | no |
  | `\Huge` (24.88 pt) | no | no | no | no | no | no | no | no |

  So `\section` headings, which are bold `\Large`, do not appear.
- In Markdown: CSL styles and citeproc (natbib or biblatex is used instead), grid, simple and multiline tables,
  example lists, letter and Roman list markers, and Markdown to Beamer slides. Each gives one plain warning.
- In a two-column Markdown document, about 30 or more tables wide enough to span both columns, one right after the
  other with almost no text between them, are more floats than LaTeX can hold: it stops with "Too many
  unprocessed floats" and tables are lost. A paragraph of text between the tables avoids it. Tables in an acmart
  document do not span (acmart can drop a table at the end of the document otherwise).

## Remote windows

By default the extension and its engine run on your own computer, and the project's files are read over the
remote link. To run the engine on the remote machine instead, set `remote.extensionKind` for the extension and, if
you have it, the Extra Packages add-on to `["workspace"]`. In a browser Codespace, VS Code runs it on the remote
side. Remote windows (Remote-SSH, WSL, Dev Containers, Codespaces) have not been tested yet (as of 2026-11-24;
`docs/DEVELOPING.md` has a manual check), and the download per container and the memory per window are not yet
measured.

## VS Code version

VS Code 1.123 or later. This is the measured floor: on 2026-11-24, 1.123.0 passed every test, and 1.122.0 failed
21 tests, all of which open the PDF viewer. The viewer uses features of the browser engine that first arrive in VS
Code 1.123 (Chromium 148). `docs/DEVELOPING.md`, "The oldest VS Code", gives the runs.

The 0.1.0 preview said it needed VS Code 1.105. That was wrong: its PDF viewer did not work before 1.123. Editors
built on an older VS Code than 1.123 cannot install this version. Whether a given fork has a new enough base is not
checked here, so look at the VS Code version in its About box.

## Licence

liveMd2Tex is free software. Our own code is GPL-3.0-or-later (`LICENSE`), and `package.json` declares
`GPL-3.0-or-later`. The TeX engine as a whole can be passed on under GPL-3.0, because one of its parts, xpdf,
allows GPL-2.0 or GPL-3.0 and no later version. Each part of the engine keeps its own terms. No program code under
the AGPL ships, but some TeX packages in the Extra Packages add-on stay under the AGPL. Copyright (C) 2026 the
liveMd2Tex authors; `AUTHORS.md` in the repository says who they are. The parts by others and their licences are
in `THIRD_PARTY_NOTICES.md`. The licence texts and the notices of the engine's parts ship in `dist/licenses/`. The
command "liveMd2Tex: Show Licences" shows them in VS Code.

The source code of each release is the tag of its version in this repository: for this version, the tag `v0.4.0`
of https://github.com/haberwooki/liveMd2Tex. Each release's page links its tag.

The engine is built by this repository (`engine/build/`) from TeX Live's source at commit `6a300188` with
Emscripten 6.0.13. Each release that ships the engine carries a copy of its source archives, and each data
package's release (`core-data-ae9dbba-2`, `extra-data-ae9dbba-2`) carries the TeX Live archives of its packages
under the GPL, LGPL or AGPL (for the core data, also of the GPL fonts it packs), the package database they were
checked against, and the package's licence texts. Each copy is attached before the release is published, so the
sources stay available. `THIRD_PARTY_NOTICES.md` ("The engine's source", "The data packages") gives the details.

liveMd2Tex's engine and data packages are built from TeX Live 2026 with changes of our own. The engine's programs
are linked with our own stubs for `system()` and `popen()` and our own stand-in for fontconfig, and without
libpaper. The data packages hold a selection of TeX Live's packages, without their documentation, sources and
scripts, with configuration files and formats that we write, and with most Type 1 fonts of the core data stored
packed. `docs/DEVELOPING.md` describes each change. Please report problems with them to us, not to TeX Live.

Thanks. liveMd2Tex is built on the work of many people:

- Donald E. Knuth, who wrote TeX, and the authors of the engine's programs: pdfTeX (Hàn Thế Thành), XeTeX
  (Jonathan Kew and SIL International), e-TeX's extensions in both (Peter Breitenlohner and the NTS team),
  dvipdfmx (Jin-Hwan Cho, Matthias Franz and Shunsaku Hirata, after Mark A. Wicks's dvipdfm) and bibtex8 (Niel
  Kempson and Alejandro Aguilar-Sierra, after Oren Patashnik's BibTeX).
- TeX Live, developed as a joint effort by all TeX user groups (https://tug.org/texlive/). The engine's programs
  come from its source. Please consider joining a TeX user group: https://tug.org/usergroups.html.
- The authors of the packages on CTAN (https://ctan.org), whose classes, packages and fonts fill the data
  packages.
- BusyTeX, by Vadim Kantorov. Our engine follows its design, TeX's tools in one WebAssembly program, and holds
  a few of its lines. Earlier development versions of liveMd2Tex ran TeXlyre's build of BusyTeX, by Fares
  Abawi.
- Emscripten, which compiles the engine. Its runtime is the engine's glue, `engine.js`, and its C library and
  memory allocator run inside `engine.wasm`.
- fontconfig (Keith Packard and others). The font list that lets XeTeX find fonts by name describes each font as
  fontconfig does, and follows fontconfig's tables of weights, widths and slants.
- PDF.js, Mozilla's PDF library, which shows the PDF.
- markdown-it and its footnote and definition-list plugins, which read Markdown; isomorphic-git, which reads Git
  repositories; and yaml, which reads front matter.
- The libraries inside the engine: kpathsea (Karl Berry and others), HarfBuzz, Graphite2, TECkit, FreeType,
  ICU, libpng, zlib, pplib, xpdf, SyncTeX and libmd5 (L. Peter Deutsch), with musl, dlmalloc (Doug Lea) and
  LLVM's libraries from Emscripten. `THIRD_PARTY_NOTICES.md` lists each one with its version and licence, and
  `dist/licenses/` holds their licence texts and notices.

Portions of this software are copyright © 2025 The FreeType Project (https://freetype.org). All rights reserved.

The files the extension copies into your folders come with no conditions at all: the starting documents of "New
Document from Template" (`templates/`) and the example presets (`examples/presets/`) are dedicated to the public
domain (CC0 1.0), so that a paper, thesis or preset you write from them carries no conditions. Each folder has a
`LICENSE.md` notice, and each file with a comment form the line `SPDX-License-Identifier: CC0-1.0`.

## Developing

How the extension is built and tested, the rules its checks enforce, and notes on each part are in
`docs/DEVELOPING.md`. The design is `docs/DESIGN.md`.
