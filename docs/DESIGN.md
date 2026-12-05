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
   CTAN page of a missing package and "Report a missing package" (VS Code's link prompt), and "Install Extra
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
- **Engine host** (`src/engine-host/`): one long-lived child process. It compiles the WebAssembly module once,
  reads the TeX image once into a `SharedArrayBuffer`, and runs each compile in a `worker_thread`. Cancel
  terminates the worker; the process, the module and the image stay. Each compile runs in a worker started ahead
  of time, the *standby* worker. A new standby starts when a compile settles. With the experimental early start on (the default for pdfLaTeX documents),
  a live document's quick pass can instead run in a second worker that has already read the preamble (Live
  behaviour). A job starts only after the previous job's worker has exited. A discarded early worker may still be
  ending (Live behaviour).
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
| `src/extension/templates` | "New document from template" |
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
  such line as reviewed. No route out remains: `system()` and `popen()` are our stubs, which start nothing; the
  engine imports nothing for a shell, a socket, the network or dynamic loading, which the build and the scan check;
  shell escape and font generation are off.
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
  host and no other program. Only packages under a free licence ship. The data extensions list every package's licence
  and CTAN page, and ship the licence texts each package requires in `LICENSES/`, with an INDEX that names each
  package's files. Each package's TeX files are complete and unchanged as TeX reads them. Documentation, sources and
  programs stay out, and the build fails if a program file (a .jar, a Python wheel, a script, a binary) would ship.
  core-data stores its Type 1 fonts packed: the engine host restores each font's exact original bytes when TeX
  opens it, checked by the SHA-256 that the image's index records, and a font that fails the check does not open (the
  compile names the damaged data set, for the user to reinstall). The index and the manifest must list the same packed
  files, or the engine host refuses the image. Only fonts whose own terms allow a change of format are packed
  (docs/DEVELOPING.md lists the terms), and each packed font under the GPL gets a notice of the change
  (`LICENSES/CHANGES-GPL`). A compile keeps the fonts it opens in memory until it ends: at most the core's packed
  fonts, about 100 MB, which only a test that reads every font reaches. A last job, by input on `main` and only after
  the run's checks passed, makes each data package a draft release of its own, with the sources of what it ships and
  its licence texts; the owner publishes each one after its check. The repository's tests take the packages from those
  releases, which `engine/pins.json` pins (`core-data-ae9dbba-2` and `extra-data-ae9dbba-2`). core-data also holds what
  the extension itself needs: the packages of its starting documents and presets, and mylatexformat, for the format
  that holds a document's preamble (the preamble format, below). The process and the decisions are in
  docs/DEVELOPING.md, "The data sets".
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
- **Package help.** Before each compile a preamble scan lists every file the document needs that no installed
  set has, in one message with the fix. It follows the dependencies of the packages it knows, but a dependency list
  holds every file a package may load, conditional loads included, and TeX often never asks for some of them (KOMA-Script
  lists `pdfmetadata.sty`, and ten packages list `luatex85.sty`). So the scan names a file as missing only when the
  document itself asks for it. A file reached only through a dependency list is kept apart as "may be needed". It is
  never a notice, and no offer uses it. If TeX does ask for it, the compile's log reports it. The fix: install the
  add-on, add a package from a file (a `.sty`, `.cls`, `.dtx` with `.ins` built on the bundled engine, or a CTAN
  ZIP), or put a copy in the project. Font packages and packages that need an outside program get their own
  message.
- **Results.** A PDF that comes back cut short is no PDF: the compile fails, and the preview keeps the last
  good one.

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
- **What the rule does.** It defines a graphics type of its own for `.eps`, `.EPS`, `.ps` and `.PS`, and only when
  the graphics driver is `xetex.def`. The converted file has epstopdf's name, `<name>-<extension>-converted-to.pdf`,
  in the figure's folder. The read measures that PDF, so the figure's size is the PDF's page box. The include
  builds the same name by itself, because graphics.sty skips the read when `bb`, `natwidth` or `viewport` gives
  the size. A figure with no converted PDF beside it is handed to xdvipdfmx as before; its log line then says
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
- The dialect follows pandoc's Markdown where most people write it: CommonMark and GFM tables, math passed
  through, pandoc citations, front matter, raw LaTeX, figures and tables with captions and labels,
  cross-references, footnotes, fenced divs, and common GitHub and Obsidian habits. Each unsupported construct
  gives one plain warning.
- The converter never fetches anything: a remote image becomes a placeholder.
- Templates: an article template on pdfTeX by default; a XeTeX notes template when the text needs characters
  outside Latin Modern.

## Figures

`.eps` and `.svg` figures are turned into PDF before TeX runs, by the extension itself, and TeX finds them under the
names TeX Live's packages look for. No outside program runs, and TeX needs no change. `.svg` figures are converted
by our own SVG converter, `.eps` figures by our own PostScript interpreter (both below). A figure that cannot be
converted gets a placeholder (below). The code is in `src/extension/project/figures.ts` (which figures),
`src/engine-host/engine/` `figureCache.ts`, `figureStep.ts`, `figureThread.ts` and `figurePlaceholder.ts`,
`src/engine-host/figures/` (the converter thread and its registry), `src/shared/figures/` (the drawing a converter
makes, the PDF writer, the SVG converter in `svg/`, the EPS converter in `eps/` and the decoders they share in
`codecs/`) and `src/shared/figureFiles.ts` (names and limits).

- **The names.** pdftex.def loads epstopdf, which wants `<name>-eps-converted-to.pdf` in the folder where TeX found
  the `.eps` (with `\graphicspath` too). With shell escape off it cannot make the file; it finds ours up to date, runs
  nothing, and includes it. svg.sty (in the Extra Packages add-on) wants, in the main file's folder whatever folder
  the `.svg` is in, `svg-inkscape/<name>_svg-tex.pdf` and `<name>_svg-tex.pdf_tex` in its default mode
  (`inkscapelatex=true`), and `svg-inkscape/<name>_svg-raw.pdf` with `inkscapelatex=false`. The mode can be set in
  many ways (package options, `\svgsetup`, each `\includesvg`, the keys `inkscapelatex`, `latex`, `tex` and
  `inkscape=raw` among others), so it is not read from the document: all three files are made, and TeX reads only
  those its mode needs. Our `.pdf_tex` is a picture of width 1 with the PDF placed by
  `\includegraphics[width=\unitlength,page=1]`, the form svg.sty's own patches read, and a `\put` for each piece of
  the SVG's text; it sets no font size, so the text takes the document's size or svg.sty's `pretex`. Each output is
  written after its source, so svg.sty sees it as up to date. svg.sty's area is the drawing's own box
  (`inkscapearea=drawing`, its default) for both modes; `inkscapearea=page` is not read and gets the drawing's box
  too. Under XeTeX epstopdf does not load; our own graphics rule (see "EPS
  figures under XeLaTeX" above) includes the same `<name>-eps-converted-to.pdf`, so `.eps` figures are requested
  on both engines. An uppercase `.EPS` is requested on XeLaTeX only, as `<name>-EPS-converted-to.pdf`, which the
  rule takes; on pdfLaTeX it is left to TeX, since pdftex.def has no rule for it. The rule also takes `.ps` and
  `.PS`, but no `.ps` is requested: it is a PostScript page, not an encapsulated figure, so it gets no conversion and
  no placeholder, and only a user's own `fig-ps-converted-to.pdf` reaches the rule.
- **Which figures.** The project scan (`confine.ts`) finds `\includegraphics` and `\includesvg`, follows
  `\graphicspath` and svg.sty's `\svgpath`, and `figures.ts` finds the file TeX will pick: for `\includegraphics`,
  each extension in the driver's order (pdftex.def's on pdfLaTeX; xetex.def's on XeLaTeX, where `.ps` comes before
  `.eps`) in each folder (so a `fig.pdf` beside `fig.eps` wins), and for
  `\includesvg` the `.svg` in `\svgpath`'s folders, then `\graphicspath`'s. A file of the user's under an output
  name wins, unless its source is newer on disk: then ours is written over it, with a note. svg.sty's
  `_svg-tex.pdf` and its `.pdf_tex` win as a pair (`figureFiles.ts`, `outputGroups`): a user who has the pair from
  Inkscape gets only the `_svg-raw.pdf` made. The files an SVG's `<image>` elements name are found by a quick scan
  of its `href` attributes (also inside SVG images it names, three levels deep), read only from inside the project
  folder (`svgImagePath`: no URL, no absolute path, nothing above the project), collected like other references,
  and listed in the request (`FigureRequest.uses`). A job takes at most 500
  figures, with one note for the rest. Two `.svg` files with the same name share svg.sty's output name, so both
  lines show one figure; a note says so.
- **The job field.** A job names its figures in its own field (`CompileJob.figures`), not in `steps` or
  `returnNewFiles`, which are fixture fields: a quick pass with figures stays a plain quick pass, so the next pass's
  early start and the preamble format stay on. The outputs are in the path list both use (`nextPass.ts`,
  `pathList`) whether they come from the cache or the worker, so a figure changes no match. The graphics rule for
  `.eps` under XeTeX is a job field of its own, in `runFields`, not part of this one and not a job file.
- **The cache.** The engine host keeps converted figures in memory, for one engine load, at most 128 MB, the entry
  used longest ago leaving first. The key is the SHA-256 of the source, its kind, the converter's version, the
  output names, and for an SVG the SHA-256 of each file its images name. The fonts are core data, and a new engine
  load starts a new cache. The converter's notes are kept with the outputs and handed to the job
  (`figures.notes`), so a figure from the cache shows the same notes as when it was converted. Each job gets the
  outputs the cache holds (`figures.ready`), written into the project folder after the job's own files; the worker converts only the rest and returns them, and the host keeps them and takes their bytes
  off the result. A placeholder is never kept as a result. A failure is kept when it depends on the file's bytes
  alone: the converter cannot convert something in it, or the file or its PDF is over a size cap. It is never kept
  when the time ran out (a failure, or a throw, that comes at or past 90% of the figure's time counts as that), or
  when the converter thread did not start. The preamble format's check takes figures from the cache only and
  converts nothing, so its two passes cannot differ because a limit ran out in one. Figures that ran out of their
  whole time in a quick pass (not a share of it that the pass's total cut short) are remembered apart, not as
  results: later quick passes give them a placeholder at once instead of spending their time again, and full passes
  still convert them.
- **The worker's step.** Before TeX, the worker writes the figures the cache did not have. The converters run in a
  thread of their own, from their own bundle (`dist/engine-figures.js`), started only when a figure needs converting,
  so a compile without one never loads them. The worker waits for each answer synchronously (TeX's file reads are
  synchronous, and an early run's wake converts too). An early run reuses its own conversions at the wake when the
  source's bytes, the bytes of the files its images name and the outputs asked for are the same. A source the wake
  writes again has its outputs written again after it, so svg.sty never finds a figure older than its source. The
  thread reads no file: an SVG's image files go with its request, by project path, and the converter can ask only
  for those. For text drawn as outlines (an SVG with `inkscapelatex=false`, an SVG image inside an SVG, or an EPS
  figure's standard PostScript fonts) the worker reads the fonts from the core data in its own file system
  (`figureFiles.ts`, `FIGURE_FONT_FILES`: TeX Gyre's Type 1 fonts for the standard families, URW's Symbol and
  Dingbats, which have no TeX Gyre twin). It sends them once per thread, with the first figure that may need them
  (`mayNeedFonts`: an SVG, or an SVG image it names, with the bytes "text" or a zero byte; an EPS with the bytes
  "font", or with "filter" and "exec", since encoded code can name a font); the SVG converter reads each font once
  per thread, the EPS converter once per figure. For an SVG the thread makes the drawing without its text and the
  `.pdf_tex`, then the drawing with its text as outlines, both within the figure's one time limit; an SVG with no text at all has one drawing for both modes.
  Notes that only the second drawing gives (a font it lacks) start "with inkscapelatex=false" and are shown only
  when TeX read `_svg-raw.pdf` (the worker marks the figure from TeX's list of files read), so a document in the
  default mode does not get notes about a mode it does not use.
- **Limits.** A quick pass gives each figure 300 ms and all of them 2 s; a full pass gives each 10 s and all of
  them 60 s, well inside the compile's 120 s request time. A figure past a limit gets a placeholder; what was
  converted reaches the cache with the result, so each save converts more until all are done. A figure past its own
  time ends the thread (`terminate` stops even a loop), and the next figure starts a new one. Sources over 20 MB
  (SVG) or 50 MB (EPS), outputs over 100 MB and pages over 14,400 points a side are refused. The converter thread's
  heap is capped at 512 MB, and each compile worker's at 1024 MB, so a hostile figure that allocates without end
  ends only the converter thread, also in an early run's worker. A thread that dies that way is noticed when the
  figure's time runs out. A converter's own budget for its data is 320 MB, well below its heap, so a file too large
  for it fails cleanly and the same way each time. An early run converts its figures before TeX starts, so a figure
  not yet converted can make that run slower than usual and be thrown away once. The extension's log says, for
  each compile with figures, how many were converted, came from the cache, or got a placeholder.
- **Placeholders.** A figure that cannot be converted gets a light gray box with a cross, of the figure's own size
  (an EPS file's `%%BoundingBox`, an SVG file's width, height or viewBox), and a warning on each line that includes
  it, saying why and what to do. A time limit is a note, not a warning. TeX problems inside a figure's `.pdf_tex` are
  shown on the line that includes the figure. The worker writes the placeholder's few PDF objects itself, so the
  worker bundle does not carry the PDF writer. An SVG's placeholder has the SVG's page size, while the converted
  figure has its drawing's box, so a figure can change size between a quick pass that ran out of time and the next
  save.
- **Watching.** The read files map each output back to its source: TeX opens the `.eps` or `.svg` itself (each package
  checks it exists), and a change to it on disk asks for a full pass, as for any figure. Reading an SVG's outputs
  also counts as reading the files its images name, so a changed image converts the figure again. No generated file
  is watched or fingerprinted.
- **The PDF writer** (`src/shared/figures/pdfWriter.ts`) turns a converter's drawing into a one-page PDF 1.4 with a
  classic cross-reference table. The same drawing gives the same bytes: no date, no `/ID`, numbers written by one
  rule. The page has no transparency group: two such figures on one page would make pdfTeX warn ("multiple pdfs with
  page group"), and a pass on a preamble format throws away any pdfTeX warning the format has not accepted. Alpha is
  an ExtGState, a gradient is a shading pattern (with a luminosity soft mask for stops with alpha), images carry soft
  masks or stencils, and group opacity is a form XObject with an isolated transparency group of its own. A page
  side is at most 14,400 points (PDF's limit, below TeX's largest dimension). The caller gives the
  Flate function (Node's zlib in the converter thread), so the writer needs no Node module. The writer counts the
  file's size as it goes and stops as soon as it passes the 100 MB cap. A number that is not finite, or too large
  for a PDF, stops it too: the figure gets a placeholder and a warning that says so. An empty clip path clips
  everything after it away, as in SVG.
- **The SVG converter.** `src/shared/figures/svg/` is the SVG converter, written for this extension with no outside
  program or converter library. It reads the SVG with its own XML reader (internal entities without recursion, no
  external entity or DTD ever read, caps on depth, size and expansion) and draws it into the Figure display list:
  shapes, paths (arcs as Beziers), transforms, viewBox, units (96 px = 72 bp), CSS from attributes, `style` and
  simple `<style>` sheets, colours, strokes and dashes, opacity groups, linear and radial gradients, clip paths,
  `<use>` and `<symbol>`, markers, patterns (as clipped tiles), and images: PNG and JPEG (decoded by its own
  decoders, with its own inflate) and SVG. Text is drawn as outlines from Type 1 or OpenType fonts the caller
  supplies (TeX Gyre), or, for svg.sty's default mode, written to a `.pdf_tex` file that LaTeX sets over the
  drawing; text passed to LaTeX must use only the commands on one allow-list (`latexAllow.ts`), else it is shown as
  plain text. Filters, masks, blend modes, scripts, `foreignObject`, animation, flowed text and `textPath` are left
  out with a warning. A clip path with several children is drawn as their union except where a child's own
  opposite-wound holes overlap another child. Every conversion runs under a time and memory budget; bad input gives
  a failure with a plain message, never an exception, and no number in the result is infinite. In the default mode
  all text sits above the drawing (one page), and text inside a clipped or half-transparent group loses that clip
  or opacity. Tests: `test/unit/figures/svg/` (fixtures in `test/fixtures/figures/svg/`, JPEG fixtures made by
  `make-fixtures.py` there).
- **The EPS converter.** `src/shared/figures/eps/` is our own PostScript interpreter, written for this extension:
  the language (all token types but binary ones, `save`/`restore` that undoes changes, resources, errors through
  `errordict` and `stopped`), the graphics state, paths, painting and clipping, colour spaces (Device, Indexed,
  Separation and DeviceN through their alternate, CIE approximated), images (`image`, `colorimage`, `imagemask`,
  ImageTypes 1, 3 and 4, data from strings, procedures, the current file and filters), the filters a figure reads
  (ASCIIHex, ASCII85, RunLength, LZW, Flate with predictors, SubFile, ReusableStream, DCT), shadings and patterns,
  and fonts: embedded Type 1, Type 3 and Type 42, and the standard 35 fonts drawn from TeX Gyre and URW
  (`FIGURE_FONT_FILES`). Text is drawn as outlines. The page box is `%%BoundingBox`, as epstopdf's default and the
  placeholder's; `%%HiResBoundingBox` is an option of `convertEps` that the route does not use, so a figure keeps
  the size TeX Live gives it. The page starts at 0 0, as epstopdf writes it (the drawing is moved with the box):
  XeTeX's xdvipdfmx would place a page with another origin slightly off. No file but the program itself is read; time and memory are counted throughout, and a
  program that fails names the operator and line. Left out, with a note or a failure: binary tokens, Type 0 (CID)
  and CFF fonts, `strokepath` (the path is kept), blend modes and soft masks (drawn as Normal), 12-bit, lossless and
  arithmetic-coded JPEG, the CCITT fax filter, and file operators other than the current file. Tests:
  `test/unit/figures/eps/` (fixtures in `test/fixtures/figures/eps/`, all our own programs).
- **Shared decoders.** `src/shared/figures/codecs/` holds what both converters decode: `inflate.ts` (our own
  inflate; `inflateUsed` also says how many input bytes a stream took, so a FlateDecode filter on the program leaves
  the program after its data; a `charge` hook counts each output buffer before it is made; and base64), `jpeg.ts`
  (our own JPEG decoder, baseline and progressive; `adobeAsStored` leaves Adobe's inverted CMYK as PostScript's
  DCTDecode delivers it, and `jpegEnd` finds a JPEG's end, so DCTDecode on the program file goes on after binary
  JPEG data) and `errors.ts` (their `InputError`, the `CodecBudget` they tick and charge, and the 100 megapixel
  cap). Tests: `test/unit/figures/codecs/`.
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

- SyncTeX both ways: a click in the PDF opens the source line; "Show this line in the PDF" scrolls the
  preview there. For Markdown the line map adds the step back to the Markdown line.
- Each PDF and its SyncTeX data share a tag, so a click is answered from the data of the PDF on screen.
- SyncTeX data is read in a worker of the extension host, off the main thread.

## Multiple documents

- **Roots.** Each `.tex` file with `\documentclass` is its own document with its own preview. A file without one
  belongs to the document its `% !TEX root` comment names (inside the project), else to a document in its
  folder or the folder above that includes it (`src/extension/project/roots.ts`).
- **Following the editor.** Switching to a document brings its preview to the front of the preview's own group,
  never over the editor. A document without a preview yet is typeset when another preview is showing (setting
  `previewFollowsEditor`).
- **Shared files.** When several documents read the same file (a shared `.bib`, a shared section), a change to
  it compiles only the previewed document; the others catch up when their preview is shown again.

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

## Accessibility

- **Keyboard.** Every toolbar action of the preview is also a VS Code command, with a key while the preview has
  focus; F6 moves between VS Code's parts as usual. Only while the preview has focus do Ctrl+=, Ctrl+- and
  Ctrl+0 take the place of VS Code's own keys (window zoom, and Ctrl+0 for the Side Bar).
- **Screen readers.** The toolbar is a labelled toolbar; each page is a labelled region, and pdf.js's text layer
  keeps the words readable. A live region says "Preview updated", and how many errors a compile had.
- **Colours and motion.** Colours come from VS Code's theme. Under a High Contrast theme a toggle draws the pages
  in the theme's colours. Nothing animates when VS Code or the system asks for less motion.

## Store and packaging

- **The package.** One universal VSIX for every platform: JavaScript and WebAssembly only, no native code, no
  source maps, no `node_modules` (dependencies are bundled). Every file is scanned before release.
- **Data extensions** carry no code. The Extra Packages add-on is never a dependency: the user installs it from
  the same store (during the preview, from its GitHub release) through VS Code's Extensions view. `package.json`
  does not yet list the core data in `extensionDependencies`. A pre-release on GitHub (v0.1.0 to v0.3.0) is one `.vsix` file
  that holds the engine and the core data.
- **Licences.** Our own code is GPL-3.0-or-later. The engine as a whole can be passed on under GPL-3.0, and its
  parts keep their own terms. No program code under the AGPL ships, but some TeX packages in the add-on stay
  under the AGPL. Every bundled package's licence text ships in
  `dist/licenses/`, and so does the notice of every part linked into the engine (`dist/licenses/engine/`,
  pinned in `engine/engine-notices.json`). `THIRD_PARTY_NOTICES.md` lists the parts by others. Each release
  is tagged `v<version>`, README.md and the notices name that tag as the source, and the release carries
  the engine's source archives and the data packages' GPL sources, attached to the draft release before it is
  published and before any package reaches a store (`.github/workflows/release-sources.yml`).
- **What is copied into users' folders is CC0.** The starting documents (`templates/`) and the example presets
  (`examples/presets/`) are dedicated to the public domain (CC0 1.0), so a paper, thesis or preset built from
  them carries no conditions. Each folder has a `LICENSE.md` notice, each file with a comment form an SPDX
  `CC0-1.0` line, and the CC0 legal text ships in `dist/licenses/`. "New document from template" writes the files
  as they are, with no header of the extension's. `package.json`'s expression is `GPL-3.0-or-later`, our own
  code's terms; the VSIX scan checks the notices, the legal text and the SPDX lines.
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
- **Change sets.** Only the files that changed since a project's last compile cross to the engine host; the
  engine host keeps each project's files, within a byte limit.
- **Files.** Reads go through a cache that the file watcher clears; a file open in an editor is always read from
  disk; full passes check each cached file's size and time.
- **The preview** opens on the first compile, follows the active document, keeps the last good PDF, and stays
  closed when the user closes it until a command opens it again. A preview the user puts in the editor's own
  group stays behind the editor; it is never brought over it.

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
document can skip its preamble: it starts from a TeX format that holds the preamble already. The code is in
`src/engine-host/engine/preamble.ts` (the store, the key, the check), `preambleFormat.ts` (our two wrapper files
and the rules) and `worker.ts` (the dump and the pass on a format).

- **When.** Only for a quick pass in live mode, in a trusted workspace, with the setting on: the extension then
  sets `prepareNext.preamble` on the job (`pipeline.ts`, `prepareNextFor`). So never in Restricted Mode, never in
  "On save" mode, never for a full pass (a first compile, a save, a rerun, a command), never for XeLaTeX (XeTeX
  cannot dump a format that has loaded an OpenType font), and never for a job that forces shell escape or runs
  explicit steps. Never either for a job that also asks for its next pass to start early (`prepareNext.early`):
  that early run reads the whole preamble itself, so a format would save it nothing. A main file with text or a
  comment after `\begin{document}` on the same line has no format, because mylatexformat would misread that line.
  Spaces there are fine.
- **How the format is made.** mylatexformat (`mylatexformat.ltx`, version 3.4 of 2011/02/12, by Florent Chervet,
  under the LaTeX Project Public License 1.3 or later) comes from the core data (or from the Extra Packages add-on,
  when an older core data lacks it), never from the extension's own package. It runs the document's preamble in
  `pdflatex -ini` on the standard pdfLaTeX format and dumps a format at `\begin{document}`; a later run on that format
  skips the lines up to `\begin{document}`, so line numbers stay right. Two short files of ours (GPL-3.0-or-later,
  the extension's licence) go around it. The first sets up the check below. The second keeps mylatexformat from
  preloading fonts, makes `\begin` `\protected` again, and runs the check. The worker writes both files to
  `/engine/preamble/`, outside the project folder, and names them, mylatexformat and the standard format by full
  path, so no project file can take their place. The format comes back gunzipped (Node's own zlib), and the dump's
  `.fmt`, `.log` and `.fls` leave the working folder at once. The dump runs on the real clock, with no fixed date, so
  the format holds what a pass on that day would see. How the two files work, and what in pdfTeX's sources each
  rule rests on, is in the header of `src/engine-host/engine/preambleFormat.ts`.
- **The dump-time check.** A format holds TeX's memory, but pdfTeX keeps some state in its own C code, outside
  that memory, and a format loses it. The check refuses the format when the preamble made a colour stack, a form, set
  the random seed, left a read stream open (a format reopens no stream), kept a box in register 32767 (the page below
  uses it), put code in front of `\begin` (etoolbox's `\pretocmd`), or used one of the primitives whose effect a
  format loses (the list is in `preambleFormat.ts`). The probes use copies of the primitives taken before any package
  runs. Objects (`\pdfobj`) and images (`\pdfximage`) made in the preamble are kept, so the check counts them without
  refusing them, and TikZ, pgf and beamer preambles can use a format. An object, form or image written
  `\immediate`ly in the preamble is the exception: it is written into every normal pass's PDF, and a pass on the
  format lacks it, so the check below always sees the difference. Not watched: `\pdfglyphtounicode` (its table is in
  the format), `\pdfnoligatures` (it changes TeX's own font tables, which are dumped) and `\pdfmatch` (see the
  limits). A preamble that reads its own main file (its size, date or checksum through `\pdffilesize`,
  `\pdffilemoddate` or `\pdfmdfivesum`, or its bytes) is refused too: the value would stay as it was at the dump
  while the body changes. pdfTeX's `-recorder` list shows such a read as a second entry for the main file. A preamble
  that fails (a missing package, wherever it stands before `\begin{document}`) makes no format: its passes fail, so no
  check starts, and each pass is a normal one with TeX's own error. A `filecontents` environment in the preamble
  refuses the format: during the dump its text reaches the page.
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
  images too). The job's own fields and the file lists are read as the early run of the next pass reads them
  (`nextPass.ts`, `runFields` and `pathList`), so the two features agree on what is the same run. A format whose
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

- **New document from template** (`src/extension/templates/`) makes a new folder with a starting document:
  LaTeX for the standard classes (article, report, beamer) and three journal classes (REVTeX, IEEEtran,
  elsarticle), all in the core data, Markdown for the converter's templates, and a Markdown paper with the
  example preset and its folder config. Nothing is overwritten: the new folder gets a free name, each file is created
  only if it does not exist, and two runs at once take turns (`templates/place.ts`). A Markdown document asks to be
  typeset in its front matter. The starting documents are in `templates/` (CC0, as the example preset).
- **The walkthrough** (`walkthrough/`) has five steps: open a sample, see the preview, try Markdown, a missing
  package, and working beside LaTeX Workshop.
- **Help for TeX errors.** The 20 most common TeX errors, and two font errors (a Type 1 font file pdfTeX cannot
  open, a font XeTeX cannot find by name), get a sentence in plain words after TeX's message in the Problems panel, on
  a line of its own, with the error's id as the problem's code: what usually causes the error, and what to try, naming
  the command, file or environment (`src/extension/diagnostics/errorHelp.ts`). On a Markdown line the help speaks of
  Markdown: the front matter, not the preamble or a `% !TEX` line. Each error has a fixture that makes it happen on
  the engine (`test/fixtures/tex-errors/`, with harder cases in `variants/`). The undefined-command and epstopdf cases
  are in docs/DEVELOPING.md.

## Testing

- **Unit tests** run in plain Node with the stubs loaded: the scheduler on a fake clock, the project model,
  the converter, the scans, the manifest checks, the figure PDF writer (read back by a small structural reader, pdf.js
  and pdf-lib) and the figure route with stand-in converters.
- **Engine tests** run the real engine in the engine host with its stubs: a public corpus of sample documents
  (page counts and missing-package lists are compared with a recorded baseline, made with both data images; a baseline made with other images fails the test), cancel races, change sets,
  data images, package builds, fonts by name. They run on a core-data package built for the pinned engine, with
  the Extra Packages add-on mounted for the documents that need it, as for a user who installed it. Both come from
  their pins, so on CI they fail without the engine and the data, instead of skipping.
- **VS Code tests** run in the installed VS Code (on CI, in downloaded versions) in a throwaway profile, with
  the stubs in the extension host and the engine host; a separate window runs Restricted Mode. Another window
  has LaTeX Workshop installed: there the stubs also allow its MathJax worker and its PDF viewer's server on the
  loopback address, which it needs to activate. Its builds stay blocked and recorded, so the tests see it build on
  save beside ours.
- **Scans.** The VSIX scan, the private-marker scan (also of encoded forms), the licence check.
- **Coverage** is to be measured on CI by the method in `docs/coverage-method.md`, on TeX Live's own example and
  template documents of the pinned snapshot and the public corpus, each compiled with core-data alone, with
  extra-data, and with a full TeX Live of the same snapshot. These documents are written to compile, so the shares
  measure package coverage, not papers. An arXiv frame is kept in the code, disabled until arXiv agrees; nothing asks
  arXiv anything.
- **Private tests** are not in the repository. A git-ignored `.private-fixtures.json` can point to private
  documents and to a private test folder. `scripts/private-tests.mjs` compiles that folder against the
  repository, and each test runner adds its tests when it is named. Otherwise they are skipped, and the runners
  say nothing.
- **CI** runs Linux x64 and arm64 and Windows x64 on every change to the main branch, and Windows arm64 and
  macOS on release candidates; a plain Node 24 job runs weekly. The search for the oldest VS Code version that
  passes runs by hand and on release candidates.
