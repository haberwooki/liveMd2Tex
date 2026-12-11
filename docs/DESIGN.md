# liveMd2Tex: design

This note is the design: what the extension promises and how its parts fit together. Code comments cite its sections as
`docs/DESIGN.md#<section>`. Users read `README.md`; contributors read `docs/DEVELOPING.md`.

## Rules

These rules hold for everyone who installs the extension.

1. **One download.** The only download is the extension package (and, if the user wants it, the optional
   Extra Packages add-on, from the same store; during the preview, from its GitHub release). Nothing is downloaded
   after installation.
2. **No network.** The installed extension opens no network connection.
3. **No outside program.** The extension starts no program outside itself. Its only child process is its own
   engine host, started once with `child_process.fork` from one file (`dist/fork.js`), run by VS Code's own
   program in Node mode (`ELECTRON_RUN_AS_NODE=1`). The TeX engines are WebAssembly inside that process.
4. **What only a user can start.** VS Code, not the extension, does these after the user's action: a web or
   e-mail link clicked in the PDF (VS Code's link prompt), a web image in VS Code's own Markdown preview, the
   CTAN page of a missing package and "Report a Missing Package" (VS Code's link prompt), and "Install Extra
   Packages", which opens VS Code's Extensions view on the add-on.
5. **Checked, not promised.** ESLint bans network modules, process modules, code built from text and the VS
   Code APIs that start programs; test stubs block and record every spawn and socket in the extension host and
   the engine host; a scan reads every JavaScript file of each package; a private-marker scan runs before
   every commit and on CI. `docs/DEVELOPING.md` lists the exact rules.
6. **Development tools stay development tools.** Building and testing use Node, npm packages from a committed
   lockfile, and the installed VS Code. Heavier tools (a TeX Live reference, pandoc, other VS Code versions)
   run on CI only.

## Architecture

- **Extension host** (`src/extension/`): the compile loop, the preview panels, diagnostics, the Markdown
  features, SyncTeX, package help. No vscode-free logic depends on it: the scheduler, the project model, the
  pipeline, the converter and the log parser run in plain Node tests too.
- **Engine host** (`src/engine-host/`): one long-lived child process. It compiles the WebAssembly module once, reads
  the TeX image once into a `SharedArrayBuffer`, and runs each compile in a `worker_thread`. Cancel terminates the
  worker; the process, the module and the image stay. Each compile runs in a worker started ahead of time, the
  *standby* worker. A new standby starts when a compile settles. With the experimental early start on (the default for
  pdfLaTeX documents), a live document's quick pass can instead run in a second worker that has already read the
  preamble (Live behaviour). A job starts only after the previous job's worker has exited. A discarded early worker
  may still be ending (Live behaviour).
- **Compile backend** (`src/shared/backend.ts`): what the compile loop needs of an engine (capabilities, a
  check, a warm-up, compile with change sets, a cancel bound to its job, dispose). The engine service is the
  first implementation.
- **Viewer** (`src/webview/`): pdf.js in a webview with a strict content security policy; two slots swap so a
  new PDF appears at the old reading position.
- **Converter** (`src/converter/`): Markdown to LaTeX with a line map, pure functions.
- **Messages** between the processes are typed (`src/shared/engineProtocol.ts`, `engineJobs.ts`). Between the
  extension host and the engine host they are copied (Node's advanced serialization, a structured clone). Inside
  the engine host the workers read the image from the shared buffer without a copy, and a worker's result
  buffers are transferred, not copied.

### Where things are

| Folder | What it holds |
|---|---|
| `src/extension/compile` | The compile loop: targets and roots, events, the scheduler, one compile (runner), outputs, previews; `controller.ts` wires them |
| `src/extension/project` | The project model: collecting files, confinement, roots, the preamble scan, confined writes |
| `src/extension/engine` | The engine service (the forked engine host), data sets and their resolver |
| `src/extension/packages` | The user's package folder, CTAN ZIPs, the package commands |
| `src/extension/sync` | SyncTeX both ways, read in a worker |
| `src/extension/viewer`, `src/webview` | The preview panel and the pdf.js viewer inside it |
| `src/extension/markdown` | The Markdown features: conversion, the generated-LaTeX view, Export LaTeX, problems |
| `src/extension/coexist` | Living beside LaTeX Workshop |
| `src/extension/diagnostics` | The TeX log parser and the plain-words help for TeX errors |
| `src/extension/templates` | "New Document from Template" |
| `src/engine-host` | The engine host process and its workers; `figures/`, the figure converter thread (Figures) |
| `src/converter` | Markdown to LaTeX |
| `src/synctex`, `src/git`, `src/shared` | The SyncTeX reader, a read-only Git reader, types and checks shared by the processes; `shared/figures/`, a figure's drawing and the PDF writer |
| `scripts` | Build, staging, scans, the fresh public history |
| `templates`, `walkthrough` | The starting documents and the walkthrough pages; both ship in the package |

### One compile, step by step

1. An event (a pause in typing, a save, a change on disk, a command) reaches the scheduler, which decides when
   the compile runs (`compile/events.ts`, `scheduler.ts`).
2. The runner collects the project's files and the editors' unsaved text, and the preamble scan lists what is
   missing (`compile/runner.ts`, `pipeline.ts`; for Markdown the converter runs first).
3. The engine service sends only the files that changed since the last compile (the change set) to the engine
   host (`engine/engineService.ts`).
4. The engine host gives the job to a worker, which mounts the TeX image and the data images the job lists, writes
   the job's `.eps` and `.svg` figures as PDF (Figures), and runs LaTeX, bibtex8 and the passes the log asks for
   (`src/engine-host/engine/`).
5. The result comes back: the log's problems go to the Problems panel, the PDF to the preview, its SyncTeX data
   to the SyncTeX worker, and on a save the PDF next to the source (`compile/runner.ts`, `outputs.ts`).

## Engine and data

- **Engine.** Our own build of TeX Live's programs: pdfTeX, XeTeX, xdvipdfmx and bibtex8 on kpathsea (TeX Live
  2026), in one WebAssembly file that `engine/build/` builds from TeX Live's source with Emscripten, driven by our
  own code. It ships in the extension's own package (`dist/engine/`), since data extensions carry no code. The
  JavaScript glue is Emscripten's own; its web-request code is never reached under Node, and the scan lists each
  such line as reviewed. No route out remains: `system()` and `popen()` are our stubs (`engine/build/stubs.c`),
  which start nothing, so `\write18` and `\input|` run nothing; the engine imports nothing for a shell, a socket,
  the network or dynamic loading, which the build and the scan check; `engine/texmf-override.cnf` turns shell
  escape and all `mktex*` font generation off, and every call passes `-no-shell-escape`.
- **Pinned inputs.** Every engine, data and test file is named in `engine/pins.json` with its address, size and
  SHA-256, and checked before use. Each comes from an immutable release of this repository: the engine's files from
  the engine release, the data packages from their data releases, and the CTAN files the tests use from the test
  inputs' release, unpacked from TeX Live's unchanged archives (each checked by its SHA-512) or, for REVTeX, CTAN's
  unchanged zip. `engine/engine-build.json` records how the engine was built. Two builds of the same commit, one on
  GitHub and one on a developer's machine, must give the same bytes before a release.
- **Data sets.** The core data ships with the extension. More packages come from data extensions, today the
  optional Extra Packages add-on. Every data set has `data/manifest.json` (format 1; `DataManifest` in
  `src/extension/engine/dataSets.ts` is the contract): the TeX Live year, the engine build it was made for (the
  SHA-256 of the engine WebAssembly), one image (a `.data` file and its index, in Emscripten's file_packager
  layout), and a package index (each file's package; each package's files and requires). A data set for
  another year or engine build is refused with one plain message. An add-on built from another TeX Live snapshot than
  the core is refused too, once the core names its snapshot, because the core's font maps name the add-on's fonts.
- **Building the data sets.** One builder (`scripts/build-bundle.mjs`), run on CI only, makes core-data and
  extra-data from a dated, signature-checked TeX Live snapshot, with its own readers and the extension's own engine
  host and no other program. Only packages under a free licence ship, each with the licence texts it requires. Each
  package's TeX files are complete and unchanged as TeX reads them; documentation, sources and programs stay out.
  core-data stores its Type 1 fonts packed: the engine host restores each font's exact original bytes when TeX
  opens it, checked by the SHA-256 that the image's index records, and a font that fails the check does not open (the
  compile names the damaged data set, for the user to reinstall). The index and the manifest must list the same packed
  files, or the engine host refuses the image; the extension refuses a data set packed in a way it does not know.
  Only fonts whose own terms allow a change of format are packed, and each packed font under the GPL gets a notice of
  the change (`LICENSES/CHANGES-GPL`). A compile keeps the fonts it opens in memory until it ends: at most the core's
  packed fonts, about 100 MB, which only a test that reads every font reaches. Each data package is a release of
  its own on GitHub, with the sources of what it ships and its licence texts, and the tests take the packages from
  the releases that `engine/pins.json` pins (`core-data-ae9dbba-2` and `extra-data-ae9dbba-2`). core-data also
  holds what the extension itself needs: the packages of its starting documents and presets, and mylatexformat,
  for the format that holds a document's preamble (the preamble format, below). The process, the licence rules and
  the decisions are in docs/DEVELOPING.md, "The data sets".
- **Mounting.** The engine host mounts a data extension's image whole, when a compile needs one of its packages
  (or an earlier "not found", including a Type 1 font pdfTeX could not open or a font XeTeX could not find by name,
  named one of its files), under a tree searched after the user's own packages and before the core. It keeps images
  by id, version and content, forgets images that were removed or updated, and a worker mounts exactly the images its
  job lists. TeX finds the images' files through a file list (kpathsea's ls-R) that the worker writes for what it
  mounted. It never searches the image tree's folders on disk, whether or not an image holds the file. File names in
  the images must match exactly, case included, as in the core. The user's own package folder is still searched on
  disk.
- **Fonts by name.** XeTeX finds OpenType and TrueType fonts by name through a font list instead of fontconfig.
  Each data set's image holds its list (`fonts/xetex-fonts.tsv`: for each face, its file, its names, and its
  weight, width and slant), which the builder writes with the set's `fontOrder` rules for faces that share a name.
  The worker joins the lists of the images it mounts, core first, into the one file that the engine's stand-in for
  fontconfig reads. So an add-on's fonts are found by name once it is mounted.
- **Package help.** Before each compile a preamble scan lists every file the document needs that no installed set has,
  in one message with the fix. It follows the dependencies of the packages it knows, but a dependency list holds every
  file a package may load, conditional loads included, and TeX often never asks for some of them (KOMA-Script lists
  `pdfmetadata.sty`, and ten packages list `luatex85.sty`). So the scan names a file as missing only when the document
  itself asks for it. A file reached only through a dependency list is kept apart as "may be needed". It is never a
  notice, and no offer uses it. If TeX does ask for it, the compile's log reports it. The scan reads the root
  document and the files it includes, without comments, verbatim text (`verbatim`, `lstlisting`, `minted`,
  `comment`, `\verb`) or what follows `\end{document}`. It follows only literal input commands (`\input`,
  `\include`, `\subfile`, the import package, a subfile's main document and the like), in `.tex` files and in the
  project's own classes and packages; a name that does not resolve as written is matched by its base name in
  any folder. A name with a macro parameter, a macro or a loop variable in it (`\input{chapters/#1}`) is not
  expanded: the scan reads the `.tex` files of its literal folder that start with its literal prefix, and, when
  the name ends in a plain part (`\input{chapters/#1/main}`), every file of that name below the literal folder and
  prefix; nothing when there is neither a folder nor a prefix. A name in any other braces (`\texttt{sample.tex}`,
  `\label{intro}`) reads no file, so other `.tex` files in the folder (a package's manual, a second example) are read
  only when an input command names them. Anything else, such as a package name held in a macro or a package that the
  project's own `.sty` loads, the scan does not see. A package in the user's own package folder reaches the compile
  only through the scan, so for such a miss the compile's own "File not found" is the fallback: when the user's folder
  has the file, the runner asks for it and compiles again, once per file and document (as it mounts an add-on image
  for one). A miss costs one compile, never every compile. The scan has a work limit far above any real project
  (`SCAN_BUDGET`), and reads a file of another extension that an input command names only up to 256 KB. A bibliography
  style that the class sets is not in the document: the scan reads it from the previous compile's `.aux` file, so it
  is named from the second compile on. Before that, BibTeX's own "couldn't open style file" error names the data set
  that has the style. The fixes offered are in README.md, "When a package is missing"; font packages and packages that
  need an outside program get their own message.
- **Results.** A PDF that comes back cut short (xdvipdfmx failed, or a program stopped in the middle of the file)
  is no PDF: the compile fails with a plain message in the Problems panel, the preview keeps the last good one, and
  nothing is written next to the source.

### EPS figures under XeLaTeX

Under pdfLaTeX, epstopdf includes `fig-eps-converted-to.pdf` for `\includegraphics{fig.eps}`. Under XeTeX,
epstopdf does nothing, and `xetex.def` hands the `.eps` file to xdvipdfmx. xdvipdfmx then tries to run Ghostscript
through our `system()` stub, which runs nothing, so the figure is lost and xdvipdfmx fails. A XeLaTeX job with a
converted figure therefore loads one graphics rule of ours, which includes the same converted PDF. The code is in
`src/engine-host/engine/xetexEps.ts`. How the converted PDF is made, cached and named is in "Figures" below.

- **When.** The job field `xetexEpsRule` turns it on. The extension sets it for a XeLaTeX job whose files, or whose
  figure requests' outputs, hold a converted figure beside its source, such as `fig-eps-converted-to.pdf` beside
  `fig.eps` (`engineJobs.ts`, `xetexEpsRuleFor`, which `pipeline.ts` calls when it builds the job, before the worker
  writes any figure). So an `.eps` that the figure route converts, or gives a placeholder, turns the rule on.
  pdfLaTeX ignores the field. A figure outside the main file's folder comes in by its own name, and the pipeline
  then collects a user's PDF under the converted name beside it as well (or requests ours), so the field is set for
  it too.
- **What the rule does.** It defines a graphics type of its own for `.eps`, `.EPS`, `.ps`, `.PS`, `.eps.gz` and
  `.ps.gz`, and only when the graphics driver is `xetex.def`. xetex.def has no rule of its own for the two gzipped
  ones: its fallback rule reads the gzipped bytes as EPS, so TeX Live stops with "no BoundingBox" there. The
  converted file has epstopdf's name, `<name>-<extension>-converted-to.pdf` (`fig-eps.gz-converted-to.pdf` for
  `fig.eps.gz`), in the figure's folder. The read measures that PDF, so the figure's size is the PDF's page box. The
  include builds the same name by itself, because graphics.sty skips the read when `bb`, `natwidth` or `viewport`
  gives the size. A figure with no converted PDF beside it is handed to xdvipdfmx as before; its log line then says
  `Graphic file (type epspdf)` where TeX Live says `(type eps)`. graphicx's `type=` key
  (`type=eps,ext=.eps,read=.eps`) uses no rule, so such a figure goes to xdvipdfmx as on TeX Live.
- **How it is loaded.** The rule is no file in the project and no file in the engine's folders. It is part of
  XeTeX's command line: the input argument adds the rule to the hook `package/graphics/after` (label
  `livemd2tex`), then reads the main file with the `\input` primitive. `-jobname` keeps the output names. The hook
  runs right after the graphics package loads `xetex.def`, whether the document loads graphicx or graphics. A
  `\DeclareGraphicsRule{.eps}` in the preamble comes later, so a document's own rule wins.
- **What stays the same.** TeX still opens the main file first. So SyncTeX's file list, the log's file nesting,
  the `./main.tex:12:` error positions and the files read do not change, and a document with no `.eps` figure gives
  the same PDF with the rule as without it. Its log differs in four places: the command line TeX echoes (`**`); the
  two release lines of LaTeX and L3, which go to the terminal only because TeX opens the log at the first `\input`;
  so `(./main.tex` and the class file's `(` share one line; and the memory statistics.
- **Early start and the preamble format.** The field is one of the run's fields (`nextPass.ts`, `runFields`). An
  early run made with the rule serves only a job with the rule, and the early run still waits on the main file's
  `\begin{document}` line. The preamble format is for pdfLaTeX only, so the two never meet.
- **Confinement.** The rule looks only for the converted PDF named after a figure the document names, through
  TeX's usual file search, and starts no program.

## Converter

- A markdown-it parser and our own LaTeX writer, one LaTeX line per Markdown line (the line map), so errors
  and clicks map back to Markdown lines.
- The dialect follows pandoc's Markdown where most people write it, plus common GitHub and Obsidian habits
  (docs/DEVELOPING.md, "Markdown to LaTeX", lists it). Each unsupported construct gives one plain warning.
- The converter never fetches anything: a remote image becomes a placeholder.
- Templates: an article template on pdfTeX by default; a XeTeX notes template when the text needs characters
  outside Latin Modern.
- Tables: long text columns wrap with `tabularx`. REVTeX replaces the array package's internals with older ones
  that do not fit the array package `tabularx` loads, so under REVTeX the long cells are fixed-width boxes in `l`
  columns instead (docs/DEVELOPING.md, "Markdown to LaTeX"). In a two-column document a table too wide for one
  column spans the page as a `table*` float. TeX measures the table in the text's font to decide; a class that
  sets tables in a smaller font (IEEEtran) may span a table that would just fit. A table with long text columns
  spans when each of them would get less than 8em of the column, and then wraps to the text width. acmart's tables
  do not span: its end-of-document column balancing can drop a table that waits behind a spanning one.

## Figures

PostScript (`.eps`, `.ps`, `.eps.gz`, `.ps.gz`) and `.svg` figures are turned into PDF before TeX runs, by the
extension itself, and TeX finds them under the names TeX Live's packages look for. No outside program runs, and TeX
needs no change. `.svg` figures are converted by our own SVG converter, PostScript figures by our own PostScript
interpreter (both below). A figure that cannot be
converted gets a placeholder (below). Where the code is, and how a figure travels through it, is in
docs/DEVELOPING.md, "Figures (PostScript and .svg)".

- **The names.** pdftex.def loads epstopdf, which wants `<name>-eps-converted-to.pdf` in the folder where TeX found
  the `.eps` (with `\graphicspath` too). With shell escape off it cannot make the file; it finds ours up to date, runs
  nothing, and includes it. svg.sty (in the Extra Packages add-on) wants, in the main file's folder whatever folder
  the `.svg` is in, `svg-inkscape/<name>_svg-tex.pdf` and `<name>_svg-tex.pdf_tex` in its default mode
  (`inkscapelatex=true`), and `svg-inkscape/<name>_svg-raw.pdf` with `inkscapelatex=false`. The mode can be set in
  many ways (package options, `\svgsetup`, each `\includesvg`, the keys `inkscapelatex`, `latex`, `tex` and
  `inkscape=raw` among others), so it is not read from the document: all three files are made, and TeX reads only
  those its mode needs. Our `.pdf_tex` sets no font size, so the text takes the document's size or svg.sty's
  `pretex`. Each output is written after its source, so svg.sty sees it as up to date. svg.sty's area is the
  drawing's own box (`inkscapearea=drawing`, its default) for both modes; `inkscapearea=page` is not read and gets
  the drawing's box too. Under XeTeX epstopdf does not load; our own graphics rule ("EPS figures under XeLaTeX",
  above) includes the same `<name>-eps-converted-to.pdf`, so `.eps` figures are requested on both engines.
- **Other PostScript figures.** `.EPS`, `.ps`, `.PS`, `.eps.gz` and `.ps.gz` go through the same converter, under
  epstopdf's names with the whole extension graphics.sty read (`<name>-ps-converted-to.pdf`,
  `<name>-eps.gz-converted-to.pdf`). On XeLaTeX they are always requested, since our rule takes them all. On
  pdfLaTeX one is requested only when the document declares an epstopdf rule for its extension
  (`\epstopdfDeclareGraphicsRule{.ps}{pdf}{.pdf}{...}`, which the project scan reads; a rule to another type, such
  as PNG, does not count): pdftex.def has no rule for them, so without one TeX stops with "Unknown graphics
  extension", on TeX Live as here, and the error's help says what to declare (a command that also works on TeX Live,
  where it needs `-shell-escape`; the preview needs none). With one, epstopdf looks for the same name and, with
  shell escape off, includes ours. A `.ps` file gives its first page, as TeX includes the first page of the PDF
  epstopdf would make; a note says when the file has more (`%%Pages`, also given at the end). graphics.sty reads a
  name ending in a lowercase `.gz` twice, and the second read drops the folder, so `figs/fig.eps.gz` is looked for
  as `fig.eps.gz` in the working folder and the `\graphicspath` folders; the scan does the same. On TeX Live,
  `.eps.gz` works only through dvips (dvips.def reads its size from `fig.eps.bb`); this extension has no DVI route
  and uses the gzipped file's own `%%BoundingBox`.
- **Which figures.** The project scan finds `\includegraphics` and `\includesvg`, follows `\graphicspath` and
  svg.sty's `\svgpath`, and finds the file TeX will pick: for `\includegraphics`, each extension in the driver's
  order (pdftex.def's on pdfLaTeX; xetex.def's on XeLaTeX, where `.ps` comes before `.eps`) in each folder (so a
  `fig.pdf` beside `fig.eps` wins), and for `\includesvg` the `.svg` in `\svgpath`'s folders, then
  `\graphicspath`'s. A file of the user's under an output name wins, unless its source is newer on disk: then ours
  is written over it, with a note. svg.sty's `_svg-tex.pdf` and its `.pdf_tex` win as a pair: a user who has the
  pair from Inkscape gets only the `_svg-raw.pdf` made. The files an SVG's `<image>` elements name are read only
  from inside the project folder (no URL, no absolute path, nothing above the project). A job takes at most 500
  figures, with one note for the rest. Two `.svg` files with the same name share svg.sty's output name, so both
  lines show one figure; a note says so. A quick pass with figures is still a plain quick pass, so the next pass's
  early start and the preamble format stay on, and a figure changes no early run's match.
- **The cache.** The engine host keeps converted figures in memory, for one engine load, at most 128 MB, the entry
  used longest ago leaving first. The key is the SHA-256 of the source, its kind, the converter's version, the
  output names, and for an SVG the SHA-256 of each file its images name. The fonts are core data, and a new engine
  load starts a new cache. The converter's notes are kept with the outputs, so a figure from the cache shows the
  same notes as when it was converted. The worker converts only what the cache lacks. A placeholder is never kept
  as a result. A failure is kept when it depends on the file's bytes alone: the converter cannot convert something
  in it, or the file or its PDF is over a size cap. It is never kept when the time ran out (a failure, or a throw,
  that comes at or past 90% of the figure's time counts as that), or when the converter thread did not start. The
  preamble format's check takes figures from the cache only and converts nothing, so its two passes cannot differ
  because a limit ran out in one. Figures that ran out of their whole time in a quick pass (not a share of it that
  the pass's total cut short) are remembered apart, not as results: later quick passes give them a placeholder at
  once instead of spending their time again, and full passes still convert them.
- **The worker's step.** Before TeX, the worker writes the figures the cache did not have. The converters run in a
  thread of their own, from their own bundle, started only when a figure needs converting, so a compile without one
  never loads them. The worker waits for each answer synchronously (TeX's file reads are synchronous, and an early
  run's wake converts too). An early run reuses its own conversions at the wake when the source's bytes, the bytes
  of the files its images name and the outputs asked for are the same. A source the wake writes again has its
  outputs written again after it, so svg.sty never finds a figure older than its source. The thread reads no file:
  an SVG's image files go with its request, and the converter can ask only for those. Text drawn as outlines (an
  SVG with `inkscapelatex=false`, an SVG image inside an SVG, or an EPS figure's standard PostScript fonts) uses
  fonts from the core data: TeX Gyre's Type 1 fonts for the standard families, and URW's Symbol and Dingbats, which
  have no TeX Gyre twin. For an SVG the thread makes the drawing without its text and the `.pdf_tex`, then the
  drawing with its text as outlines, both within the figure's one time limit; an SVG with no text at all has one
  drawing for both modes. Notes that only the second drawing gives (a font it lacks) start "with
  inkscapelatex=false" and are shown only when TeX read `_svg-raw.pdf`, so a document in the default mode does not
  get notes about a mode it does not use.
- **Limits.** A quick pass gives each figure 300 ms and all of them 2 s; a full pass gives each 10 s and all of
  them 60 s, well inside the compile's 120 s request time. A figure past a limit gets a placeholder; what was
  converted reaches the cache with the result, so each save converts more until all are done. A figure past its own
  time ends the thread (`terminate` stops even a loop), and the next figure starts a new one. Sources over 20 MB
  (SVG) or 50 MB (EPS), outputs over 100 MB and pages over 14,400 points a side are refused. A gzipped figure is
  also refused when it unpacks to more than 50 MB: the reader stops as soon as it passes that, and its buffers and
  time count against the figure's budget. The converter thread's
  heap is capped at 512 MB, and each compile worker's at 1024 MB, so a hostile figure that allocates without end
  ends only the converter thread, also in an early run's worker. A thread that dies that way is noticed when the
  figure's time runs out. A converter's own budget for its data is 320 MB, well below its heap, so a file too large
  for it fails cleanly and the same way each time. An early run converts its figures before TeX starts, so a figure
  not yet converted can make that run slower than usual and be thrown away once. The extension's log says, for
  each compile with figures, how many were converted, came from the cache, or got a placeholder.
- **Placeholders.** A figure that cannot be converted gets a light gray box with a cross, of the figure's own size
  (an EPS file's `%%BoundingBox`, read from the first 64 KB a gzipped one unpacks to, within at most 256 deflate
  blocks, so a crafted file cannot hold up the compile worker; an SVG file's width, height or viewBox), and a
  warning on each line that includes it, saying why and what to do. A time limit is a note, not a warning. TeX
  problems inside a figure's `.pdf_tex` are shown on the line that includes the figure. An SVG's placeholder has the
  SVG's page size, while the converted figure has its drawing's box, so a figure can change size between a quick
  pass that ran out of time and the next save.
- **Watching.** The read files map each output back to its source: TeX opens the `.eps` or `.svg` itself (each package
  checks it exists), and a change to it on disk asks for a full pass, as for any figure. Reading an SVG's outputs
  also counts as reading the files its images name, so a changed image converts the figure again. No generated file
  is watched or fingerprinted.
- **The PDF writer** turns a converter's drawing into a one-page PDF 1.4 with a classic cross-reference table. The
  same drawing gives the same bytes: no date, no `/ID`, numbers written by one rule. The page has no transparency
  group: two such figures on one page would make pdfTeX warn ("multiple pdfs with page group"), and a pass on a
  preamble format throws away any pdfTeX warning the format has not accepted. A page side is at most 14,400 points
  (PDF's limit, below TeX's largest dimension). The writer stops as soon as the file passes the 100 MB cap, and on a
  number that is not finite or too large for a PDF: the figure then gets a placeholder and a warning that says so.
  An empty clip path clips everything after it away, as in SVG.
- **The SVG converter** is written for this extension with no outside program or converter library. It reads the
  SVG with its own XML reader (internal entities without recursion, no external entity or DTD ever read, caps on
  depth, size and expansion) and draws shapes, paths (arcs as Beziers), transforms, viewBox, units (96 px = 72 bp),
  CSS from attributes, `style` and simple `<style>` sheets, colours, strokes and dashes, opacity groups, linear and
  radial gradients, clip paths, `<use>` and `<symbol>`, markers, patterns (as clipped tiles), and images: PNG and
  JPEG (decoded by its own decoders, with its own inflate) and SVG. Text is drawn as outlines from Type 1 or
  OpenType fonts the caller supplies (TeX Gyre), or, for svg.sty's default mode, written to a `.pdf_tex` file that
  LaTeX sets over the drawing; text passed to LaTeX must use only the commands on one allow-list, else it is shown
  as plain text. Filters, masks, blend modes, scripts, `foreignObject`, animation, flowed text and `textPath` are
  left out with a note. A clip path with several children is drawn as their union except where a child's own
  opposite-wound holes overlap another child. Every conversion runs under a time and memory budget; bad input gives
  a failure with a plain message, never an exception, and no number in the result is infinite. In the default mode
  all text sits above the drawing (one page), and text inside a clipped or half-transparent group loses that clip
  or opacity.
- **The EPS converter** is our own PostScript interpreter, written for this extension: the language (all token
  types but binary ones, `save`/`restore` that undoes changes, resources, errors through `errordict` and
  `stopped`), the graphics state, paths, painting and clipping, colour spaces (Device, Indexed, Separation and
  DeviceN through their alternate, CIE approximated), images (`image`, `colorimage`, `imagemask`, ImageTypes 1, 3
  and 4, data from strings, procedures, the current file and filters), the filters a figure reads (ASCIIHex,
  ASCII85, RunLength, LZW, Flate with predictors, SubFile, ReusableStream, DCT), shadings and patterns, and fonts:
  embedded Type 1, Type 3 and Type 42, and the standard 35 fonts drawn from TeX Gyre and URW. Text is drawn as
  outlines. The page box is `%%BoundingBox`, as epstopdf's default and the placeholder's, so a figure keeps the size
  TeX Live gives it. The page starts at 0 0, as epstopdf writes it (the drawing is moved with the box): XeTeX's
  xdvipdfmx would place a page with another origin slightly off. No file but the program itself is read; time and
  memory are counted throughout, and a program that fails names the operator and line. Left out, with a note or a
  failure: binary tokens, Type 0 (CID) and CFF fonts, `strokepath` (the path is kept), blend modes and soft masks
  (drawn as Normal), 12-bit, lossless and arithmetic-coded JPEG, the CCITT fax filter, and file operators other
  than the current file. Drawing ends at the first `showpage` (unless the program redefines it), so a file of many
  pages gives its first. A gzipped program (told by gzip's magic bytes) is unpacked first by our own gzip reader:
  the header's optional fields, joined members, and each member's CRC-32 and length are checked. Both converters
  share our own inflate and JPEG decoder, with a 100 megapixel cap.
- **Confinement.** A converter gets the source's bytes and nothing else, apart from two things: for an SVG, the
  project files its images name, and the core data's fonts (both above). A lint rule forbids file, process and thread
  modules in its folders, and outputs are never written to the user's folder.

## Presets

- A folder config (`.latexpreview.json`) can name a preset: a named config with preamble templates, figure
  and table layout, Unicode overrides and note patterns. The repository ships a generic example preset (CC0,
  see Store and packaging).
- Drafting notes have no built-in pattern: with no preset, no line is a note. A preset names its own inline
  marker (the example preset uses ` TODO:`), its block-quote prefixes and its note sections.
- Paths that a config or preset names are read only inside the project folder, never through a link.
- Preset patterns are untrusted text: they run on a restricted, linear-time matcher with caps on size and work,
  never as JavaScript regular expressions.

## Sync

- SyncTeX both ways: a click in the PDF opens the source line; "Show This Line in PDF Preview" scrolls the
  preview there. For Markdown the line map adds the step back to the Markdown line.
- Each PDF and its SyncTeX data share a tag, so a click is answered from the data of the PDF on screen.
- SyncTeX data is read in a worker of the extension host, off the main thread.

## Multiple documents

- **Roots.** Each `.tex` file with `\documentclass` is its own document with its own preview. A file without one
  belongs to the document its `% !TEX root` comment names (inside the project), else to a document in its
  folder or the folder above that includes it (`src/extension/project/roots.ts`).
- **Following the editor.** Switching to a document brings its preview to the front of the preview's own group,
  never over the editor. A document without a preview yet is typeset when another preview is showing (setting
  `previewFollowsEditor`, on by default).
- **Shared files.** When several documents read the same file (a shared `.bib`, a shared section), a change to
  it compiles only the previewed document. The others' previews add "(out of date)" to their titles, and those
  documents compile when their preview is shown again.

## Confinement and trust

- **The project folder** is the workspace folder that holds the document, or the document's own folder when
  none does. Only the document's folder and below are walked; files the documents name elsewhere in the
  project folder are read by name.
- **Nothing outside it is read.** An absolute path, or `..` that leaves the folder, is refused with a plain
  message on its line. A file is read only when its real path (every link resolved) lies inside; on a remote
  file system no part of the path may be a symbolic link.
- **Nothing outside it is written.** Every write into a project (the PDF on save, a package copied into the
  project, Export LaTeX, a folder config) refuses a link at the target or on its way, and goes through a
  temporary file and a rename.
- **Untrusted text is not repeated.** A folder config or preset that is not valid JSON is reported without
  quoting it, and preset patterns run only on the extension's own matcher (Presets).
- **Text in SVG figures.** In svg.sty's default mode an SVG's text is set by LaTeX. Only common formatting, math
  and symbol commands pass; text with any other command is shown as plain text, because a downloaded SVG would
  otherwise run TeX code with no step from the user (Figures, "The SVG converter").
- **Workspace Trust.** In Restricted Mode nothing compiles by itself; a compile command asks first; the
  workspace cannot switch on the Markdown HTML view.
- **Beside LaTeX Workshop.** One question, once per workspace, offers to turn off its automatic build; no key
  and no PDF editor of ours overlaps with it.
- **Private material** never enters the repository: private test documents live outside it and are found
  through a git-ignored file; private markers are kept outside it too, and the scan fails without them.

## Ways in to the preview

One command, "Show PDF Preview" (`livemd2tex.showPreview`), opens the preview beside the file, for a
`.tex` file and for a Markdown file alike (for Markdown it does what "Open LaTeX Preview" does). It is reachable by:

- a PDF-icon button on the editor's title bar, after Markdown's own button, for LaTeX and Markdown files on disk or
  untitled (not in a diff editor, a notebook cell, a git revision or the generated-LaTeX documents);
- the editor's right-click menu, together with "Show This Line in PDF Preview";
- the Explorer's right-click menu, on `.tex`, `.md` and `.markdown` files; the menu passes the file's URI, and the
  command opens that file first when it is not the active one (an open file is shown in the group that has it;
  a closed one opens as a normal tab). An open document is judged by its language, a closed file by its name;
- Ctrl+K V (Cmd+K V) on LaTeX files, with the cursor in the editor. In Markdown files that chord is VS Code's own
  Markdown preview, so the extension uses Ctrl+K Ctrl+V (Cmd+K Cmd+V) there, a chord VS Code's default keys leave
  free.

The entries are in the `menus` and `keybindings` of package.json; `test/unit/uiEntry.test.ts` checks them.

## Accessibility

- **Keyboard.** Every toolbar action of the preview (previous and next page, zoom, fit width, go to source) is also a
  VS Code command, with a key while the preview has focus (README.md, "The preview", lists the keys; PageDown and
  PageUp scroll). Focusing the preview and the page colours are commands without a key. F6 moves between VS Code's
  parts as usual. Only while the preview has focus do Ctrl+=, Ctrl+- and Ctrl+0 take the place of VS Code's own keys
  (window zoom, and Ctrl+0 for the Side Bar).
- **Title bar.** A preview's tab has three buttons (compile now, go to the source of the view's centre, the compile
  log), and the "..." menu has the live or on-save switch. The page's own toolbar already has the view actions, so the
  title bar does not repeat them. VS Code tests `activeWebviewPanelId` once for each editor group, against that
  group's shown tab, so the buttons are on every preview that is the shown tab of its group, focused or not. A viewer
  for a plain PDF file has its own view type (`livemd2tex.pdfFile`, the document preview's is `livemd2tex.viewer`), so
  the same per-group test hides the document-only entries on it; there is no window-wide context key. The view
  commands' keys and Command Palette entries accept both types. A click on a title-bar button passes the clicked
  editor's resource (a `webview-panel:` URI); the commands use it to find the clicked preview when it is not the
  active editor, and ask for a click when two previews are showing and it does not settle the question. Compile uses
  the active .tex or Markdown editor first, and the active preview only when there is none.
- **Screen readers.** The toolbar is a labelled toolbar; each page is a labelled region, and pdf.js's text layer keeps
  the words readable. A live region says "Preview updated", and how many errors a compile had. The two status bar
  items carry a label that says in words what they show and what activating them does.
- **Colours and motion.** Colours come from VS Code's theme variables only. Under a High Contrast theme a "Theme
  colours" toggle draws the pages in the theme's background and foreground (pdf.js's `pageColors`; off by default,
  since some figures need their true colours). Nothing animates when VS Code or the system asks for less motion.

## Store and packaging

- **The package.** One universal VSIX for every platform: JavaScript and WebAssembly only, no native code, no
  source maps, no `node_modules` (dependencies are bundled). Every file is scanned before release.
- **Data extensions** carry no code. The Extra Packages add-on is never a dependency: the user installs it from the
  same store (during the preview, from its GitHub release) through VS Code's Extensions view. `package.json` does not
  yet list the core data in `extensionDependencies`. A pre-release on GitHub (v0.1.0 to v0.4.0) is one `.vsix` file
  that holds the engine and the core data.
- **Licences.** Our own code is GPL-3.0-or-later, and the engine's parts keep their own terms (README.md,
  "Licence"; `THIRD_PARTY_NOTICES.md` lists the parts by others). Every bundled package's licence text ships in
  `dist/licenses/`, and so does the notice of every part linked into the engine (`dist/licenses/engine/`, pinned in
  `engine/engine-notices.json`). Each release is tagged `v<version>`, README.md and the notices name that tag as the
  source, and the release carries the engine's source archives and the data packages' GPL sources, attached to the
  draft release before it is published and before any package reaches a store
  (`.github/workflows/release-sources.yml`).
- **What is copied into users' folders is CC0.** The starting documents (`templates/`) and the example presets
  (`examples/presets/`) are dedicated to the public domain (CC0 1.0), so a paper, thesis or preset built from
  them carries no conditions. "New Document from Template" writes the files as they are, with no header of the
  extension's. The notices and their check are in docs/DEVELOPING.md, "The CC0 files".
- **Releases** are built on CI from pinned inputs, so anyone can check them.
- **The public history** is made from scanned trees, never from the development history: one commit per sync
  (`scripts/public-sync.mjs`) with a message written for it, after the private-marker scan and a check that no run of
  8 words matches a private text. Either check stops the sync, and the owner pushes.

## Live behaviour

- **When to compile.** A pause in typing (1 s by default) compiles the unsaved text in a quick pass (one TeX
  pass on the carried `.aux` and `.bbl`). A save, a manual compile, or a change on disk to a `.bib` file or a
  figure asks for a full pass (LaTeX, bibtex8 when needed, and the passes the log asks for). A save also writes
  the PDF next to the source, only from saved text.
- **One compile at a time.** A newer change of the same document cancels its running compile, except the
  document's first. Package builds run as tool jobs in the same slot: a build and a compile never cancel each
  other. A watchdog releases a compile that is stuck outside the engine. A compile command answers with the
  compile it asked for, not with an older one still running.
- **Change sets.** Only the files that changed since a project's last compile cross to the engine host. The
  engine host keeps each project's files (the last 8 projects, at most 256 MB together; a document with no preview
  and no editor tab is dropped). After a restart, or after its project was dropped, it asks for the whole project
  once.
- **Files.** Reads go through a cache that the file watcher clears; a file open in an editor is always read from
  disk; full passes check each cached file's size and time.
- **The status bar** has two items. The mode item shows only while a .tex or Markdown file is active. The compile item
  shows there too, and in any other editor (a project's .bib or .sty, the log) or with a preview in focus once
  something has compiled; before any compile, a file of another kind shows neither. The first compile shows it without
  waiting for an editor change. The compile item shows the state of the last compile and names its document in the
  tooltip. A click shows that document's preview, in its own column, when the compile is fine or still running, and
  the log when it failed. A click while the document compiles never starts or stops a compile: it lets the running
  compile open the preview when it ends, also after the user closed the preview. When the preview is closed and no
  compile runs, a click compiles the document, as the command does, and shows it first unless the active editor
  belongs to it (in Restricted Mode that asks first; a Markdown file that is not yet typeset is opted in, as by the
  command). The mode item shows Live or On save; a click switches. Both have a tooltip and a screen reader label that
  say what they show and what a click does (`src/extension/compile/statusView.ts`).
- **A command's compile with no PDF.** A compile the user started by a command ("Compile This Document", "Show PDF
  Preview" from any entry or the status bar, "Open LaTeX Preview") that ends without a PDF gives one notification:
  "no PDF for paper.tex: 11 errors.", with "Show Problems" and "Show Log". With no counted error it says so and offers
  the log only. When the engine returned a failure (a worker that stopped, a PDF cut short), the note quotes the first
  line of its message. There is none when a preview of the document is open, also behind another tab, since it keeps
  the last good PDF and says the compile failed; and none when the "could not compile" pop-up was shown. When a newer
  event replaced the command's compile (an edit, or a compile again with a file that was not found), the next compile
  of the document answers instead, at most three times. Compiles started by typing, a save or a changed file stay
  silent. Nothing waits for a click (`src/extension/compile/noPdfNote.ts`).
- **Asking for the preview.** "Show PDF Preview", from any of its entries or from the status bar, asks for the
  document's preview: the next compile that makes a PDF opens it, also when `openPreviewOnCompile` is off or the user
  closed the preview before. "Open LaTeX Preview" asks in the same way, and so does "Compile This Document" in a
  Markdown editor, where it does the same. In a .tex editor "Compile This Document" does not ask. That setting
  only decides whether a compile opens a preview nobody asked for. A request made while the preview is open is not
  kept, so a preview the user closes afterwards stays closed.
- **The preview** opens on the first compile, follows the active document, keeps the last good PDF, and stays
  closed when the user closes it until a command (the compile command or "Show PDF Preview") opens it again.
  When the user also closes the document, the next compile after it is opened again shows the preview as before.
  A preview the user puts in the editor's own group, as a tab, stays behind the editor: neither typing nor
  clicking the editor's tab brings it to the front.

### The next quick pass started early

Experimental: the setting `livemd2tex.nextPassEarly` (`pdflatex` by default from 0.2.0; it was `off` before).

- **What.** After a quick pass, a second standby worker starts the next quick pass of the same document at once, on
  the text just compiled and the state files the next pass will carry. TeX runs up to the main file's line with
  `\begin{document}` and the main file's read waits there. When the next quick pass comes and nothing TeX has read
  so far differs, the job is handed over and TeX reads its text from that line on. Otherwise the worker is ended and
  the job runs in the standby worker, as without the setting. A preamble that reads the main file again reads through
  the wait and gets the job's text.
- **What is checked.** In the engine host: the job's settings, the data images, the main file up to that line and the
  sorted file lists. In the worker: the bytes of every file TeX looked up and every file it opened for writing.
- **What defeats it.** A preamble that asks for the main file's size or date (`\pdffilesize{\jobname.tex}`,
  `embedfile`'s `\embedfile{\jobname.tex}`, `\pdffilemoddate`) throws the early run away and gets none again.
- **What ends it.** A save, a first compile, another document's compile, an edit of the preamble, a file added,
  removed or renamed, and an early run more than 5 minutes old or from another day. The engine host also ends one
  at that age by itself.
- **When it runs, and its cost.** Only a job that carries `prepareNext.early` starts one. The extension sets it only
  in a trusted workspace, in live mode, for a quick pass, with the setting on (never in Restricted Mode or "On save"
  mode), and not after a compile that hit its request time limit, until the engine host starts again. A quick pass
  shows the date and time of its early start, at most 5 minutes old. While you edit in live mode, the second standby
  worker holds its memory and a copy of the project's files, until the engine's idle stop.

### The preamble format

With the setting `livemd2tex.preambleFormat` on (off by default while it is tested), a quick pass of a pdfLaTeX
document can skip its preamble: it starts from a TeX format that holds the preamble already. Where the code is, and
the mechanics this section leaves out, are in docs/DEVELOPING.md, "The TeX engine" (the preamble format).

- **When.** Only for a quick pass in live mode, in a trusted workspace, with the setting on. So never in Restricted
  Mode, never in "On save" mode, never for a full pass (a first compile, a save, a rerun, a command), never for
  XeLaTeX (XeTeX cannot dump a format that has loaded an OpenType font), and never for a job that forces shell escape
  or runs explicit steps. Never either for a job that also asks for its next pass to start early: that early run reads
  the whole preamble itself, so a format would save it nothing. A main file with text or a comment after
  `\begin{document}` on the same line has no format, because mylatexformat would misread that line. Spaces there are
  fine.
- **How the format is made.** mylatexformat (`mylatexformat.ltx`, version 3.4 of 2011/02/12, by Florent Chervet, under
  the LaTeX Project Public License 1.3 or later) comes from the core data (or from the Extra Packages add-on, when an
  older core data lacks it), never from the extension's own package. It runs the document's preamble in `pdflatex
  -ini` on the standard pdfLaTeX format and dumps a format at `\begin{document}`; a later run on that format skips the
  lines up to `\begin{document}`, so line numbers stay right. Two short files of ours (GPL-3.0-or-later, the
  extension's licence) go around it. The first sets up the check below. The second keeps mylatexformat from preloading
  fonts, makes `\begin` `\protected` again, and runs the check. They and mylatexformat are named by full path, outside
  the project folder, so no project file can take their place. The dump runs on the real clock, with no fixed date, so
  the format holds what a pass on that day would see.
- **The dump-time check.** A format holds TeX's memory, but pdfTeX keeps some state in its own C code, outside that
  memory, and a format loses it. The check refuses the format when the preamble made a colour stack, a form, set the
  random seed, left a read stream open (a format reopens no stream), kept a box in register 32767 (the page below uses
  it), put code in front of `\begin` (etoolbox's `\pretocmd`), or used one of the primitives whose effect a format
  loses (the list is in `preambleFormat.ts`). Objects (`\pdfobj`) and images (`\pdfximage`) made in the preamble are
  kept, so the check counts them without refusing them, and TikZ, pgf and beamer preambles can use a format. An
  object, form or image written `\immediate`ly in the preamble is the exception: it is written into every normal
  pass's PDF, and a pass on the format lacks it, so the check below always sees the difference. Not watched:
  `\pdfglyphtounicode` (its table is in the format), `\pdfnoligatures` (it changes TeX's own font tables, which are
  dumped) and `\pdfmatch` (see the limits). A preamble that reads its own main file (its size, date or checksum
  through `\pdffilesize`, `\pdffilemoddate` or `\pdfmdfivesum`, or its bytes) is refused too: the value would stay as
  it was at the dump while the body changes. A preamble that fails (a missing package, wherever it stands before
  `\begin{document}`) makes no format: its passes fail, so no check starts, and each pass is a normal one with TeX's
  own error. A `filecontents` environment in the preamble refuses the format: during the dump its text reaches the
  page.
- **The page the preamble leaves.** A preamble can leave nodes on TeX's current page: the `\color{black}` at the
  end of `xcolor.sty` leaves a colour push, and the kernel's `\clearpage` an empty `\write`. A normal pass ships
  them at the top of page 1, but a format holds no page (TeX starts every run with an empty one). The second file
  moves the page into a box register the kernel never allocates (32767) and puts it back when each run on the
  format starts, with `\deadcycles` and `\outputpenalty` as the preamble left them. A box, a rule or an insert that
  has reached the page refuses the format; one still waiting to go to the page is carried with it. A `\everyjob`
  set by the preamble itself is set back at that moment too, so it runs in no pass, as in a normal pass.
- **The check before first use.** After two quick passes of a document in a row with the same key, while no compile
  runs, the engine host runs three jobs, each on a worker of its own: the dump on the real clock, then a normal
  quick pass and a quick pass on the new format, both at a fixed date of another day. The format is kept only if
  the two passes give the same PDF bytes and the same state files (`.aux`, `.bbl` and the rest), and the pass on
  the format logs no problem that the normal pass lacks; the problems both show are the ones a later pass may show.
  The other day catches a preamble that stores the date it ran on, when the check's own pass shows that date.
  Any compile cancels the check, and the next try waits for a quiet time as long as the cancelled check had run (at
  least 1 s). The cancelled check's worker is asked to stop, and TeX in it unwinds within milliseconds; the worker is
  then ended after that compile's result, not while the job runs (docs/DEVELOPING.md, "The preamble check's cancel").
  A preamble that is refused is not tried again in this session until a file it read changes. The engine host counts
  the checks it starts, cancels, refuses and stores, and the CPU they use.
- **The key.** A format is used only for its project and main file, on the day it was made, with the same text up
  to `\begin{document}`, the same data sets mounted in the same order, the same lists of project files, of the
  user's package files and of the state files a pass carries (a new file can change what `\IfFileExists` finds),
  and the same bytes in every project, package and state file the preamble read (pdfTeX's `-recorder` list names
  images too). The job's fields and the file lists are read as the early run of the next pass reads them, so the
  two features agree on what is the same run. A format whose
  preamble reads a state file that the passes rewrite is dropped and not tried again. A new engine or a new data
  set means a new store.
- **The store.** In the engine host's memory only, never on disk: at most 64 MB of formats together (a format is
  11 to 16 MB), the one used longest ago leaving first. A project dropped from the engine host loses its formats,
  its refusals and its running check; so does everything when the engine host restarts or stops after its idle
  minutes.
- **A pass on a format** is compared with nothing, so it is watched: a pass with no PDF, or whose log has an error,
  a pdfTeX warning or a colour-stack message that the format has not accepted, is thrown away, and the job runs
  again normally. A problem is its log line with its file and line number, and for an error the source line TeX
  prints after it, so the same error at another place or with another command is another problem. The format is
  then dropped and its key not tried again, unless the normal pass shows each such problem too (an error of the
  user's own) and both passes agree on whether there is a PDF; the format then accepts those problems.
- **What differs by design.** A pass on a format opens fewer files, so its SyncTeX file numbers its files
  differently: the records of the project's own files are the same by path and line. Its log has no preamble: the
  Problems panel adds the preamble's problems from the log of the run that made the format, and the files the
  preamble read join the watched files. Its log also starts with mylatexformat's banner and ends with a file list,
  and `\endofdump` is `\relax` in it. `\begin` is always `\protected`, as the kernel's is.
- **What the check cannot see.** Each of these stays as it was at the dump while the format lives; the check sees
  it only when its own pass shows it:
  - a time of day the preamble stores (`\time`), or a random seed taken from it (pgf sets its seed from `\time`
    and `\year` when pgfmath loads), at most for that day, since a pass on another day finds no format;
  - random numbers the preamble draws (`\pdfuniformdeviate`, `\pdfnormaldeviate`: the check compares only the
    seed), and `\pdflastmatch` after a `\pdfmatch` in the preamble;
  - a copy a package makes of a watched primitive (by `\let`) while the check watches it: the copy keeps our
    wrapper (pdftexcmds' `\pdf@primitive` is set right; no other such copy is known);
  - object numbers taken by `\pdfannot` or `\pdfstartlink` in the preamble, which `\pdflastobj` does not count,
    and `\pdflastannot`, which a format does not keep;
  - a file opened for writing through the kernel's `\tex_openout:D`, which mylatexformat does not reopen;
  - font codes that a preamble sets for a font it also loads (`\lpcode`, `\rpcode`, `\efcode` and the like live
    in pdfTeX's font arrays), which are lost;
  - a value computed from a file's date rather than its bytes, which is not in the key;
  - lost state that shows as the very same error, at the same place, as an error of the user's own that the
    format has accepted.

## Help for new users

- **New Document from Template** (`src/extension/templates/`) makes a new folder with a starting document:
  LaTeX for the standard classes (article, report, beamer) and three journal classes (REVTeX, IEEEtran,
  elsarticle), all in the core data, Markdown for the converter's templates, and a Markdown paper with the
  example preset and its folder config. Nothing is overwritten: the new folder gets a free name, each file is created
  only if it does not exist, and two runs at once take turns (`templates/place.ts`). A Markdown document asks to be
  typeset in its front matter. The starting documents are in `templates/` (CC0, as the example preset).
- **The walkthrough** (`walkthrough/`) has five steps: open a sample, see the preview, try Markdown, a missing
  package, and working beside LaTeX Workshop.
- **Help for TeX errors.** The 21 most common TeX errors, and two font errors (a Type 1 font file pdfTeX cannot
  open, a font XeTeX cannot find by name), get a sentence in plain words after TeX's message in the Problems panel:
  what usually causes the error, and what to try (`src/extension/diagnostics/errorHelp.ts`). On a Markdown line the
  help speaks of Markdown: the front matter, not the preamble or a `% !TEX` line. The list, the special cases and
  the fixtures are in docs/DEVELOPING.md, "New documents, the walkthrough and help for TeX errors".

## Testing

- **Unit tests** run in plain Node with the stubs loaded: the scheduler on a fake clock, the project model,
  the converter, the scans, the manifest checks, the figure PDF writer (read back by a small structural reader, pdf.js
  and pdf-lib) and the figure route with stand-in converters.
- **Engine tests** run the real engine in the engine host with its stubs: a public corpus of sample documents (page
  counts and missing-package lists are compared with a recorded baseline, made with both data images; a baseline made
  with other images fails the test), cancel races, change sets, data images, package builds, fonts by name. They run
  on a core-data package built for the pinned engine, with the Extra Packages add-on mounted for the documents that
  need it, as for a user who installed it. Both come from their pins, so on CI they fail without the engine and the
  data, instead of skipping.
- **VS Code tests** run in the installed VS Code (on CI, in downloaded versions) in a throwaway profile, with
  the stubs in the extension host and the engine host; a separate window runs Restricted Mode. Another window
  has LaTeX Workshop installed: there the stubs also allow its MathJax worker and its PDF viewer's server on the
  loopback address, which it needs to activate. Its builds stay blocked and recorded, so the tests see it build on
  save beside ours.
- **Scans.** The VSIX scan, the private-marker scan (also of encoded forms), the licence check.
- **Coverage** is measured on CI by the method in `docs/coverage-method.md`, on TeX Live's own example and
  template documents of the pinned snapshot and the public corpus, each compiled with core-data alone, with
  extra-data, and with a full TeX Live of the same snapshot. These documents are written to compile, so the shares
  measure package coverage, not papers. An arXiv frame is kept in the code, disabled until arXiv agrees; nothing asks
  arXiv anything.
- **Private tests** are not in the repository. A git-ignored `.private-fixtures.json` can name private documents
  and a private test folder; without it the runners skip them and say nothing (docs/DEVELOPING.md, "Private test
  files").
- **CI** runs Linux x64 and arm64 and Windows x64 on every change to the main branch, and Windows arm64 and
  macOS on release candidates; a plain Node 24 job runs weekly. The search for the oldest VS Code version that
  passes runs by hand and on release candidates.
