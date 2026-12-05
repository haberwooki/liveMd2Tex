# Speed compared with other TeX tools

This page compares liveMd2Tex with three other ways to compile TeX: TeX Live (through latexmk), Tectonic, and the
BusyTeX WebAssembly build from TeXlyre. It gives every number we measured, the cells where another tool is
faster, and what each tool needed to compile the five documents.

The results hold for these five documents on one laptop. Other documents and other machines will differ. Each time is
the time to a finished PDF. None includes showing the PDF.

## Machine and versions

- Machine: AMD Ryzen 7 5825U, 16 logical CPUs, 15.7 GB RAM, Windows 11 (10.0.26300), on mains power, Windows Defender
  on for every tool.
- liveMd2Tex: the code released as 0.2.0, measured with both new settings (`nextPassEarly` and `preambleFormat`) off.
  Later changes to the code were comments, the new default for `nextPassEarly` (see "Experimental: the early start")
  the Licences command and, in 0.3.0, the figure step, which converts nothing for these five documents. v0.1.0 itself was not measured. It was built as the
  measuring build (`node scripts/build.mjs --speed-probe`, see `test/speed/README.md`). The speed
  probe was on, so our times may carry a little extra cost. Core data 2026.10.15 (release `core-data-ae9dbba-2`), engine release
  `engine-6a30018-4`. It ran in VS Code's own Node (Node 24.22.1, Electron 43.8.6).
- TeX Live 2026, run through latexmk 4.89 with the recipe of LaTeX Workshop 10.20.0.
- Tectonic 0.17.0.
- BusyTeX: TeXlyre's WebAssembly build, version 46ebb62, run in the same Node as ours (see "BusyTeX" below).

## The five documents

- `article`: an IEEEtran journal article (pdfLaTeX), 1 page.
- `bib`: a two-column article with natbib and a BibTeX bibliography (pdfLaTeX and bibtex8), 1 page.
- `beamer`: a Beamer conference talk with the Darmstadt theme (pdfLaTeX), 31 pages.
- `xefonts`: a short XeLaTeX document that names its fonts with fontspec and unicode-math, 1 page.
- `long`: a long article with 30 sections, a table of contents, tables and cross references, 40 pages.

`test/speed/docs.ts` builds the benchmark set. `xefonts` and `long` are written there (CC0 1.0), and `bib` is
`test/corpus/P1`. `article` is the sample `bare_jrnl.tex` of the CTAN IEEEtran package, and `beamer` is the
conference-talk example of the CTAN beamer package. Those two CTAN files are pinned by `engine/pins.json` but are not
in this repository. The exact copies used for this comparison, with the edited copies for Tectonic, are not
published yet, so this page does not link them.

## What is timed

- TeX Live: the wall time of `latexmk -pdf` (with `-xelatex` for `xefonts`), from process start to exit.
- Tectonic: the wall time of `tectonic -X compile --synctex --keep-logs --print`, the options of LaTeX Workshop's
  Tectonic recipe.
- BusyTeX: the time of one `compile()` call in a process kept running. Files are read before the timer and the PDF is
  written after it, a few ms each.
- liveMd2Tex: the time from handing the job to the engine until the result comes back, plus the time to read the
  folder. It leaves out the scan of the preamble for packages, writing the PDF next to the source, and showing the
  preview.

Two cases are timed for each tool.

1. First compile, in a fresh folder with no auxiliary files. For liveMd2Tex we give two numbers. "Engine running" is
   the compile with the engine already started and used for one untimed compile of the same document. "Engine
   starting" is the compile with the engine stopped first, so the time includes its start (a median of 176 ms,
   156 to 191 ms, over 336 starts). TeX Live and Tectonic start a new process for every compile, as their editor
   extensions do, so "engine starting" is the closer match to them. BusyTeX is timed with its engine already loaded.
2. Rebuild after a one-line edit and save. The edit is the same for every tool: one word added to the first plain
   text line after the first `\section`. latexmk and liveMd2Tex rebuild from the auxiliary files of the first compile.
   Tectonic and the BusyTeX pipeline recompile from the sources.

The live preview's own pass while you type starts after a 1 s pause. With the early start off it does the same work
as our rebuild for this edit, so it takes the same time. The default typing pass in 0.2.0 has the early start on;
see "Experimental: the early start". We do not show it as a speed-up over the other tools.

## Method

- A block is one document, one repetition and all four tools. The tool order follows a balanced design: each tool
  follows each other tool the same number of times (15 times each over the 60 blocks).
- Each cell was repeated 12 times. The tables give the median and the range (minimum to maximum). All 696 timed
  cells finished.
- The paired tables divide a tool's time by ours in the same block. A ratio above 1 means ours is faster. We call a
  tool faster only when a sign test gives p < 0.01, which here means at least 11 of 12 blocks agree. Otherwise we write
  "about the same".
- The laptop stayed quiet. The highest machine CPU in any timed run was 29 % (the limit was 40 %). The least free
  memory was 3542 MB. A run with more than 40 % CPU would have been set aside and repeated. None was.
- Every compile had to pass these checks: a PDF written after the run began; for the other tools, a PDF that ends with
  `%%EOF`; the page count read from the PDF; no unresolved references in the final log; and no unexpected missing
  characters (the two subscript digits U+2081 and U+2082 are missing from the Pagella font in `xefonts`, for every
  tool, and are expected). A compile that failed a check would count as an error, not as a time. Page counts agree
  for all four tools: 1, 1, 31, 1 and 40.
- Our PDFs' page counts and hashes were checked, but the PDFs themselves were not kept.
- Two groups of slow cells explain the wide ranges, and neither changes a verdict. In `xefonts`, our first compile
  took 948 to 1105 ms in 4 of the 12 blocks, compared with about 850 ms in the rest, while machine CPU was 13 to
  16 % compared with 9 to 11 %. In `long`, repetition 7 was slow for every tool (for example TeX Live first compile
  2309 ms versus a median of 2172, our rebuild 745 ms versus a median of 428), with machine CPU up to 29 %.

## Main table

These are the settings as measured: both new settings are off (the defaults before 0.2.0).
All times are in ms; "range" is minimum to maximum.
For the case "first compile", liveMd2Tex has two rows: engine running and engine starting.
Rows marked "edited" or "hand-chosen" are explained in "What each tool needed".

### article (1 page)

| tool | first compile, median (range) | rebuild, median (range) |
|---|---|---|
| liveMd2Tex, engine running | 295 (293-304) | 187 (182-190) |
| liveMd2Tex, engine starting | 627 (622-636) | not timed |
| TeX Live | 851 (844-867) | 557 (552-569) |
| Tectonic | 556 (550-562) | 552 (549-560) |
| BusyTeX | 713 (703-735) | 691 (685-712) |

### bib (1 page)

| tool | first compile, median (range) | rebuild, median (range) |
|---|---|---|
| liveMd2Tex, engine running | 1246 (1222-1327) | 443 (437-454) |
| liveMd2Tex, engine starting | 1544 (1530-1562) | not timed |
| TeX Live | 2796 (2776-2819) | 1068 (1061-1074) |
| Tectonic | 1526 (1518-1540) | 1522 (1509-1525) |
| BusyTeX | 2080 (2061-2145) | 2041 (2015-2116) |

### beamer (31 pages)

| tool | first compile, median (range) | rebuild, median (range) |
|---|---|---|
| liveMd2Tex, engine running | 6096 (6023-6146) | 3821 (3778-3916) |
| liveMd2Tex, engine starting | 6474 (6426-6617) | not timed |
| TeX Live | 6855 (6800-6972) | 4155 (4134-4228) |
| Tectonic (edited) | 5091 (5052-5585) | 5081 (5049-5115) |
| BusyTeX | 14646 (14426-14914) | 14490 (14369-14976) |

### xefonts (1 page)

| tool | first compile, median (range) | rebuild, median (range) |
|---|---|---|
| liveMd2Tex, engine running | 852 (829-1105) | 797 (789-817) |
| liveMd2Tex, engine starting | 1144 (1137-1179) | not timed |
| TeX Live (xelatexmk recipe, hand-chosen) | 2208 (2192-2227) | 1292 (1280-1319) |
| Tectonic (edited) | 1402 (1395-1433) | 1398 (1392-1411) |
| BusyTeX (XeTeX driver, hand-chosen) | 4232 (4182-4282) | 4176 (4145-4222) |

### long (40 pages)

| tool | first compile, median (range) | rebuild, median (range) |
|---|---|---|
| liveMd2Tex, engine running | 1209 (1194-1490) | 428 (421-745) |
| liveMd2Tex, engine starting | 1523 (1500-1583) | not timed |
| TeX Live | 2172 (2159-2309) | 902 (896-940) |
| Tectonic | 1501 (1490-1563) | 1500 (1491-1602) |
| BusyTeX | 1970 (1942-2026) | 1961 (1934-2067) |

## Paired verdicts

Each ratio is the other tool's time divided by ours, in the same block, as a median with its range over 12 blocks.
Above 1, ours is faster. "Ours faster in" counts the blocks where ours was faster. Our side is "engine running" or
"engine starting" for a first compile, and "both off" for a rebuild.

### article

| case | tool | ours | ratio, median (range) | ours faster in | verdict |
|---|---|---|---|---|---|
| first compile | TeX Live | engine running | 2.87 (2.80-2.93) | 12 of 12 | ours faster |
| first compile | TeX Live | engine starting | 1.35 (1.33-1.39) | 12 of 12 | ours faster |
| rebuild | TeX Live | both off | 3.00 (2.92-3.05) | 12 of 12 | ours faster |
| first compile | BusyTeX | engine running | 2.41 (2.38-2.47) | 12 of 12 | ours faster |
| rebuild | BusyTeX | both off | 3.71 (3.64-3.81) | 12 of 12 | ours faster |
| first compile | Tectonic | engine running | 1.88 (1.83-1.91) | 12 of 12 | ours faster |
| first compile | Tectonic | engine starting | 0.88 (0.87-0.89) | 0 of 12 | Tectonic faster |
| rebuild | Tectonic | both off | 2.97 (2.92-3.02) | 12 of 12 | ours faster |

### bib

| case | tool | ours | ratio, median (range) | ours faster in | verdict |
|---|---|---|---|---|---|
| first compile | TeX Live | engine running | 2.24 (2.12-2.28) | 12 of 12 | ours faster |
| first compile | TeX Live | engine starting | 1.81 (1.78-1.83) | 12 of 12 | ours faster |
| rebuild | TeX Live | both off | 2.40 (2.37-2.45) | 12 of 12 | ours faster |
| first compile | BusyTeX | engine running | 1.67 (1.57-1.72) | 12 of 12 | ours faster |
| rebuild | BusyTeX | both off | 4.60 (4.46-4.74) | 12 of 12 | ours faster |
| first compile | Tectonic | engine running | 1.23 (1.16-1.24) | 12 of 12 | ours faster |
| first compile | Tectonic | engine starting | 0.99 (0.98-1.00) | 0 of 12 | Tectonic faster (by 18 ms, about 1 %) |
| rebuild | Tectonic | both off | 3.44 (3.35-3.48) | 12 of 12 | ours faster |

### beamer

| case | tool | ours | ratio, median (range) | ours faster in | verdict |
|---|---|---|---|---|---|
| first compile | TeX Live | engine running | 1.13 (1.11-1.15) | 12 of 12 | ours faster |
| first compile | TeX Live | engine starting | 1.06 (1.03-1.08) | 12 of 12 | ours faster |
| rebuild | TeX Live | both off | 1.09 (1.06-1.11) | 12 of 12 | ours faster (a small gap: 334 ms of about 4 s) |
| first compile | BusyTeX | engine running | 2.40 (2.36-2.47) | 12 of 12 | ours faster |
| rebuild | BusyTeX | both off | 3.82 (3.69-3.92) | 12 of 12 | ours faster |
| first compile | Tectonic (edited) | engine running | 0.84 (0.83-0.91) | 0 of 12 | Tectonic faster |
| first compile | Tectonic (edited) | engine starting | 0.78 (0.78-0.87) | 0 of 12 | Tectonic faster |
| rebuild | Tectonic (edited) | both off | 1.33 (1.30-1.35) | 12 of 12 | ours faster |

### xefonts

| case | tool | ours | ratio, median (range) | ours faster in | verdict |
|---|---|---|---|---|---|
| first compile | Tectonic (edited) | engine running | 1.64 (1.27-1.69) | 12 of 12 | ours faster |
| first compile | Tectonic (edited) | engine starting | 1.23 (1.19-1.25) | 12 of 12 | ours faster |
| rebuild | Tectonic (edited) | both off | 1.76 (1.71-1.77) | 12 of 12 | ours faster |
| first compile | BusyTeX (XeTeX driver, hand-chosen) | engine running | 4.96 (3.88-5.09) | 12 of 12 | ours faster |
| rebuild | BusyTeX (XeTeX driver, hand-chosen) | both off | 5.25 (5.16-5.32) | 12 of 12 | ours faster |
| first compile | TeX Live (xelatexmk recipe, hand-chosen) | engine running | 2.59 (2.00-2.66) | 12 of 12 | ours faster |
| first compile | TeX Live (xelatexmk recipe, hand-chosen) | engine starting | 1.93 (1.87-1.95) | 12 of 12 | ours faster |
| rebuild | TeX Live (xelatexmk recipe, hand-chosen) | both off | 1.63 (1.57-1.67) | 12 of 12 | ours faster |

### long

| case | tool | ours | ratio, median (range) | ours faster in | verdict |
|---|---|---|---|---|---|
| first compile | TeX Live | engine running | 1.80 (1.55-1.86) | 12 of 12 | ours faster |
| first compile | TeX Live | engine starting | 1.43 (1.37-1.48) | 12 of 12 | ours faster |
| rebuild | TeX Live | both off | 2.11 (1.26-2.14) | 12 of 12 | ours faster |
| first compile | BusyTeX | engine running | 1.63 (1.33-1.68) | 12 of 12 | ours faster |
| rebuild | BusyTeX | both off | 4.59 (2.77-4.75) | 12 of 12 | ours faster |
| first compile | Tectonic | engine running | 1.24 (1.05-1.28) | 12 of 12 | ours faster |
| first compile | Tectonic | engine starting | 0.98 (0.97-1.01) | 2 of 12 | about the same |
| rebuild | Tectonic | both off | 3.51 (2.15-3.56) | 12 of 12 | ours faster |

We give no single speed-up that averages over documents or tools. The ratios differ too much from one document to
the next.

## Where another tool is faster

- Tectonic is faster on `beamer`, first compile, in both of our cases (ratios 0.84 with our engine running and 0.78
  with it starting, 12 of 12 blocks each).
- With our engine starting, Tectonic is also faster on `article`, first compile (ratio 0.88, 12 of 12 blocks).
- With our engine starting, Tectonic is slightly faster on `bib`, first compile (ratio 0.99, 12 of 12 blocks). The
  gap is 18 ms, about 1 %, but it held in every block.
- On `long`, first compile with our engine starting, Tectonic and ours are about the same (ratio 0.98). Ours was
  faster in only 2 of 12 blocks.
- On `beamer`, our rebuild is 1.09 times faster than TeX Live's. That gap is small: 334 ms of about 4 s.

Tectonic's rebuild is as slow as its first compile, because it recompiles from the sources each time. Ours and
latexmk reuse the files of the previous run.

## What each tool needed

This is about the files and the engines, not about faults of a tool.

| tool | compiles as written | needed a choice or an edit |
|---|---|---|
| liveMd2Tex | all five | none (it picks XeTeX itself when the preamble loads fontspec) |
| TeX Live | `article`, `bib`, `beamer`, `long` with LaTeX Workshop's default recipe (`latexmk -pdf`) | `xefonts`: the default recipe stops with "The fontspec package requires either XeTeX or LuaTeX". The timed runs use the `xelatexmk` recipe (`-xelatex`), chosen by hand |
| Tectonic | `article`, `bib`, `long` | `beamer` and `xefonts`, see below |
| BusyTeX | `article`, `bib`, `beamer`, `long` with the pdfTeX driver | `xefonts`: the XeTeX driver (`xetex_bibtex8_dvipdfmx`), chosen by hand |

Tectonic does not compile two of the documents as written.

- `beamer`: the file is Latin-1, which XeTeX does not read, and Tectonic always uses XeTeX. Tectonic stops with
  "Package inputenc Error: inputenc is not designed for xetex or luatex". The timed copy is converted to UTF-8 with the
  `inputenc` line removed. It is marked "edited".
- `xefonts`: Tectonic finds a font by its family name only among the fonts installed in Windows, and TeX Gyre is not
  installed there. Tectonic stops with "The font "TeX Gyre Pagella" cannot be found". The timed copy loads
  `texgyrepagella` and `texgyreheros` by file name (`Extension=.otf`, `UprightFont=*-regular` and so on), and
  `latinmodern-math.otf`. It is marked "edited".

## BusyTeX

The BusyTeX rows are not a measure of TeXlyre's app. They are TeXlyre's BusyTeX WebAssembly build (version 46ebb62)
with its stock pipeline and default options (3 to 5 commands per compile), run by our own small driver in a Node
process under the same VS Code program that runs our benchmark. We have not checked how TeXlyre's app calls the
pipeline.
The process start of this driver (Node and engine load) was 1309 to 1335 ms in the five batches, and is not in the
timed cells.

## One-time costs

These are not in the timed cells.

- liveMd2Tex: the preview `.vsix` is about 147 MB, and it holds the core data (131.7 MB as a separate package). The
  optional Extra Packages add-on is 239.9 MB. The engine start is a median 176 ms, as above.
- TeX Live: the install, scheme-small with siunitx added, is 748 MB.
- Tectonic: the program is 51 MB. Its first downloads are 49 MB. With an empty cache, the first compile of `article`
  took 50 s; the next documents took 18 s down to 2.5 s, as the cache filled.
- BusyTeX: 32.5 MB of WebAssembly and 341.6 MB of data, and the process start given above.

## Experimental: the early start

The setting `livemd2tex.nextPassEarly = pdflatex` is experimental. It was off by default before 0.2.0 and off for the main
table. Version 0.2.0 turns the early start on by default for pdfLaTeX, so the "early start
on" group is what 0.2.0 users get for the typing pass.
This group is for pdfLaTeX documents only (`xefonts` is not covered). Turning `livemd2tex.preambleFormat` on as
well changes nothing here, because the format is not used for a pass that asks for the early run.

The typing pass is the live preview's pass after the 1 s pause. The early run was used in 12 of 12 blocks, and the
timed pass waited 0 to 1 ms for it.

| document | typing pass, early start off (ms) | typing pass, early start on (ms) | ratio, early start on / off | early start faster in |
|---|---|---|---|---|
| article | 182 (176-208) | 88 (85-99) | 0.48 (0.47-0.50) | 12 of 12 |
| bib | 443 (437-472) | 167 (162-173) | 0.38 (0.35-0.39) | 12 of 12 |
| beamer | 3828 (3764-3872) | 3288 (3261-3447) | 0.86 (0.85-0.89) | 12 of 12 |
| long | 430 (426-559) | 235 (231-326) | 0.55 (0.51-0.58) | 12 of 12 |

Rebuild after a save, with the early start on, is about the same as with the early start off for every one of these
documents: article 177 ms (175-236), bib 443 (435-490), beamer 3819 (3784-4185), long 429 (420-522).

These numbers are for our own typing pass only. They are not a speed-up over the other tools' rebuild, which has
no typing pass to compare with.

## Rerun it

The harness for the other three tools is not published, so no command reruns the whole comparison. Our side is the
benchmark in `test/speed/` (see `test/speed/README.md`). To repeat the comparison, time each tool
on the same documents with the cases and checks described above.
