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
| `src/engine-host` | The engine host process and its workers |
| `src/converter` | Markdown to LaTeX |
| `src/synctex`, `src/git`, `src/shared` | The SyncTeX reader, a read-only Git reader, types and checks shared by the processes |
| `scripts` | Build, staging, scans, the fresh public history |
| `templates`, `walkthrough` | The starting documents and the walkthrough pages; both ship in the package |

### One compile, step by step

1. An event (a pause in typing, a save, a change on disk, a command) reaches the scheduler, which decides when
   the compile runs (`compile/events.ts`, `scheduler.ts`).
2. The runner collects the project's files and the editors' unsaved text, and the preamble scan lists what is
   missing (`compile/runner.ts`, `pipeline.ts`; for Markdown the converter runs first).
3. The engine service sends only the files that changed since the last compile (the change set) to the engine
   host (`engine/engineService.ts`).
4. The engine host gives the job to a worker, which mounts the TeX image and the data images the job lists, and
   runs LaTeX, bibtex8 and the passes the log asks for (`src/engine-host/engine/`).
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
  does not yet list the core data in `extensionDependencies`. A pre-release on GitHub (v0.1.0, v0.2.0) is one `.vsix` file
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
  the converter, the scans, the manifest checks.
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
