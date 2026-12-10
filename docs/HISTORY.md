# liveMd2Tex: history

What was measured, decided or changed, and when, newest first. The rules these records led to are stated in
`docs/DESIGN.md`, `docs/DEVELOPING.md` and `docs/coverage-method.md`; this file keeps the record behind them.

## The engine, the data and the releases

- **2026-11-24, the VS Code floor.** Before the `floor` workflow's run, a run on a Windows 11 laptop found:
  1.105.0 passed 49 tests, failed 22 and had 10 pending; 1.107.0 and 1.108.0 failed the viewer tests. All failed
  with `this[#listeners].getOrInsertComputed is not a function` in pdf.js. Builds from 1.109.0 up were refused
  while the laptop's own VS Code had an update waiting ("Code is currently being updated"). The first measurement
  set the download variables on the laptop, once, and each downloaded build took about 1 GB and filled the disk.
- **2026-11-15, the first extension release's sources.** `release-sources.yml` found the v0.1.0 draft by its tag
  with `gh release download` and `gh release upload`, though GitHub's own look-up by tag does not return drafts.
  The release carries the three tar files and `sources.json` it attached.
- **2026-11-04, the first engine comparison** (`scripts/engine-diff.mjs`). Side A was `48d823e` (the last release
  on TeXlyre's engine, with its worker patched in two lines to take fixed dates) on core and add-on data built for
  it (TeX Live 2026/10/15); side B was engine `6a30018-4` (`ASSERTIONS=0`) and data `ae9dbba-2`. Of 47 public
  documents none differed in page counts, package scans, log errors, exit codes, `.aux`, `.bbl`, `.xdv`, SyncTeX,
  the normalised PDF or per-page structure. Of 10 private runs, 7 matched; the other three differ only in one file
  path, because a package moved from the add-on to the core data (side A needs the add-on mounted to compile them).
  The format dumps match, except the pool's total string length: 9 characters, the banner-add part. The one
  allowed program difference is xdvipdfmx, 20260317 versus 20260113 (TeX Live 2026.1's quoting fix). Peak host
  memory stayed under the 1.5 GB line (1073 MB on side B, 1101 MB on side A). On an idle machine, B/A timing was
  0.805 to 0.992 on six rows, and the largest `heapBytes` of the 57 documents was within +10 % of side A.
- **2026-11-03, the "Latest" mark.** Publishing the two data drafts with "Set as the latest release" unticked
  (`gh release edit --draft=false --latest=false`) still made `extra-data-ae9dbba-2` "Latest", and
  `gh release edit engine-6a30018-4 --latest` gave the mark back to the engine release.
- **2026-11-03, the test-inputs pins.** When the ten `ctan-*` sources were pinned to `test-inputs-20261015-1`,
  acmart's four `samples/*` files and llncs's `llncsdoc.tex`, which no test read, were dropped from the pins and
  from `scripts/lib/test-inputs.mjs` together.
- **2026-11-02, the add-on's first closure test on GitHub** found what its packages load; each named package was
  then tried on a local build. PSTricks figures were tried on XeLaTeX and pdfLaTeX and gave no drawing.
- **2026-11-01, the engine's level.** The maintainer took `-O3` for its gain per edit in a running session (about
  0.25 s for a 31-slide deck, about 75 ms for a Markdown note, and 3 to 18 ms for a paper), as a recorded exception
  to the pass rule fixed before the timing: on that rule's guard row, a short paper's first compile after each host
  start (which follows 10 idle minutes by default), `-O3` was slower in 30 of 30 pairs in three runs, by 21 to 29
  ms. The cost accepted: those 21 to 29 ms and an engine about 1.6 MB larger. The engine releases
  `engine-6a30018-1` and `-2` were `-Oz` drafts, and `-3` an `-O3` draft with a false notice line; none was
  published.
- **2026-11-01, mylatexformat in core-data** (`forOwnDocuments`), for the preamble format.
- **2026-10-31, the engine's notices** were written again for our own engine.
- **2026-10-30 and 2026-10-31, engine decisions** (the maintainer's, on the plan for this engine): fonts by name
  through our stand-in, the `-g1` glue, no MakeIndex, one file for the four programs, ICU's data compiled whole,
  Emscripten pinned, no code from TeXlyre's build, the engine in an immutable release of this repository, and the
  comparison with the earlier engine before the first extension release that ships it. Dated 2026-10-31: CI builds
  on `ubuntu-26.04`, LuaTeX is left out, immutable releases are on, Emscripten's source archives are attached, and
  the 25 % and 10 % limits of that comparison. Dated 2026-10-30: pplib is recorded under LuaTeX's terms, and no
  question goes upstream. The rules are in docs/DEVELOPING.md, "The TeX engine: our own build".
- **2026-10-26, the licence review** checked every part by others that a package ships. The GPL fonts stay packed,
  with a notice per file (`LICENSES/CHANGES-GPL`). The same day, texlive.info's bot check was checked: a browser
  and Node's fetch get a challenge page, and curl gets the file.
- **2026-10-22, the data sets** (the maintainer's decisions): core-data keeps its fonts whole, with one add-on and
  a core of about 150 to 180 MB accepted; core-data's Type 1 fonts are packed with t1c; publisher classes follow
  the same free-licence rule as the other packages (until then they had to be LPPL, GPL or CC BY).

## Measurements without a recorded date

- SyncTeX: in `test/engine/synctex.test.ts`, every click in the contents list and the bibliography reached its
  heading or `.bib` entry: 88 of 88, over the five documents.

## The coverage method's changes

The method (`docs/coverage-method.md`) was first committed in 845b14b (2026-10-26). These changes came after that
commit, newest first. The changes of 2026-12-03, 2026-12-05 and 2026-12-08 came after the first run on CI; all the
others were made before it.

| Date | Change | Effect on the shares |
|---|---|---|
| 2026-12-08 | Rule 1 also reads BibTeX's `.blg` on both sides, so a style file BibTeX cannot open is a missing file. From the next run. The whole entry is in docs/coverage-method.md, "Changes since the method was first written down". | On the extension's side it can only lower the shares; on TeX Live's side it can leave a document out |
| 2026-12-08 | Rule 4 applies on every engine: a document fails when its last log has more TeX errors than TeX Live's log, also on the same engine. The run of 2026-12-04 was scored again from its shard records, not run again. Package examples: core alone 16 to 14 of 334 (4.8 % to 4.2 %), with the add-on 175 to 167 (52.4 % to 50.0 %). Templates: core alone 2 of 106 (1.9 %, no change), with the add-on 84 to 77 (79.2 % to 72.6 %). Beamer packages: core alone 3 of 27 (11.1 %, no change), with the add-on 18 to 16 (66.7 % to 59.3 %). The report keeps the earlier rule's shares as the looser count. The whole entry is in docs/coverage-method.md, "Changes since the method was first written down". | Can only lower the shares |
| 2026-12-05 | Text that moves no number: the plan for a run moved to docs/DEVELOPING.md, this table to docs/HISTORY.md, and the disabled arXiv frame was cut to what holds while it is disabled. | Moves no number |
| 2026-12-03 | Rule 1 counts only the files TeX reports as not found (the log), no longer the files the preamble scan lists. The whole entry, with the re-run of 2026-12-04, is in docs/coverage-method.md, "Changes since the method was first written down". | Can only raise the shares |
| 2026-10-27 | Rule 4's loose ends. A document rule 4 cannot judge (an error count missing on one side) now counts in the bound on "not measured", as every other cause does; it had been left out of the count. The reference writes its log with the extension's line lengths, so an error's `file:line:` is never broken across lines on one side only. The method says what the shard check can and cannot catch. | None of these can raise a share |
| 2026-10-27 | The tlpdb is fetched in the same three rounds as an archive, and an earlier run's sample is removed before the stage can stop. | Moves no number |
| 2026-10-27 | A failed start or load is tried once more for the document, on a fresh service, before the document is "not measured". | Can turn a "not measured" into a measurement, either way |
| 2026-10-27 | Rule 4: on another engine, no more TeX errors than the reference. Decided before the first run. A LuaLaTeX request runs on XeTeX and the DVI route on pdfTeX, and rule 2 ignores errors TeX recovers from, so an example whose package does not work on the other engine could count as compiling with its function missing. Both sides now record TeX's error count, and the report gives how many documents ran on another engine and how many of them compile. A document without both counts is not measured. | Can only lower the shares |
| 2026-10-27 | Text that moves no number. For an example that asks for LuaLaTeX only by its documentation tree, the XeLaTeX setting is said to be the measurement's choice; the 2026-10-26 entry had called it the extension's own rule for every request. The canaries' note says that none exercises a font fallback, and why none is needed here. | Moves no number |
| 2026-10-27 | The README gives each share's worst and best case beside it. | Reporting only |
| 2026-10-27 | What TeX Live leaves out is bounded in full. Broken as submitted gets its own 20 % bound, and each shard's left-out documents are checked against the other shards'. When a bound fails, the run does not count and the reference is examined first. | Can only stop a run, never change a share |
| 2026-10-27 | A fresh engine that cannot start right after a death makes the document fail, with its own reason, where it had been "not measured". | Can only lower the shares |
| 2026-10-27 | The in-flight mark holds the extension's engine. It had held the engine the document asks for, else pdfLaTeX. So for a fontspec document the measuring process stopped on, TeX Live ran pdfLaTeX, failed, and the document was left out with the extension's crash. Such a document now counts as the extension's failure. | Can only lower the shares |
| 2026-10-26 | Text and files that move no number: the note on where the compile rules live, "151 packages of its 358", the storage paragraph (the archives' own cache), and, in `engine/coverage-frame.json`, the arXiv frame's `harvest.enabled: false` with its `waitsFor`. The XeLaTeX corpus document lost its two Greek letters, which Latin Modern does not have, so its log has no "Missing character" warning. | Moves no number |
| 2026-10-26 | TeX Live runs the canaries too, in every shard, and a check bounds what fails on TeX Live at 20 % of a part. Beside each share, the report gives the worst and the best case of what is not measured, and splits "not measured" by cause. | Can only stop a run; the rest is reporting |
| 2026-10-26 | A rejected compile with the add-on keeps the core result; only the add-on side is not measured, with its own count in the bound. Before, the whole document became "not measured", which threw away a core failure. | Not stated |
| 2026-10-26 | An engine host that dies on a document is retried once, and a second death is the document's failure; only an engine that cannot start or load stays "not measured". A reference process that stops during a document makes it "not measured" (inside the bound) instead of left out. The skips name the 1 GiB limit on an archive, and "the sample depends on the snapshot and the seed only" is said exactly. | Not stated |
| 2026-10-26 | A LuaLaTeX request runs as the extension runs it, on XeTeX, judged against TeX Live's LuaLaTeX compile, where the first text counted it as failing without trying it. For a `% !TEX program` line this is the extension's own rule; for a request by the documentation tree it is the measurement's setting (2026-10-27). | Not stated |
| 2026-10-26 | Ten failed downloads in a row stop the measurement. A new rule, not in the first text: ten packages in a row whose downloads fail (after three rounds each) end the run with an error, an incomplete sample and a report that gives no share, instead of a finished run with those packages as "not measured". | Can only stop a run, never change a share |
| 2026-10-26 | curl's own User-Agent for the snapshot's host, whose bot check decides by the User-Agent and answered the project's with its HTML page. The measurement now checks the host first (the tlpdb's signed checksum) and waits out a 429 or 503. The project's User-Agent stays for the arXiv frame. | Not stated |
| 2026-10-26 | What lands in the README is each part's share on its own and, for each part, how many documents were left out and why (failing on TeX Live too, broken as submitted, not measured). The first text named the package examples' share and "how many documents were left out". | Reporting only |
| 2026-10-26 | The frame is held by the SHA-256 of its members as well as its counts. The report gives each part's accounting and the share stratified by the frame's stratum sizes. The corpus gains a XeLaTeX document. | Not stated |
| 2026-10-26 | `doc/luatex/` asks for LuaLaTeX too (five packages keep their examples there), and the two `doc/platex/` packages are said to be left out when pdfLaTeX fails. | Not stated |
| 2026-10-26 | A compile the engine rejects is not measured, and every shard runs a canary. A shard whose engine stopped working had counted its documents against the extension, with every check passing. | Not stated |
| 2026-10-26 | The downloads are curl's, and every failed download counts as one. The snapshot's host answers Node's fetch with an HTML page. A wrong SHA-512 is now a failed download too (kept as not measured), where it had been a skip. The pins' second mirror is the same server; the method says so. | No reply of the host can change which packages are drawn |
| 2026-10-26 | Two more biases stated: an example that needs the DVI route without asking for it, and the Beamer part's helper packages. | Text only |
| 2026-10-26 | The folder rule: the code skips the package, as the first text said, when its document's folder cannot be used (it had tried the package's next example file). "Cannot be one folder" was added to the size rule, and the path in the file order was made explicit (texmf-relative). | Not stated |
| 2026-10-26 | A document in flight counts: a document during which a side's process stops counts as failing on that side, not as not measured. | Not stated |
| 2026-10-26 | An archive that cannot be fetched is kept as "not measured" after three rounds, instead of being replaced by the next package, so the sample does not depend on the network. | Not stated |
| 2026-10-26 | `% !TEX program = latex` runs the DVI route on the reference. The first text already said "the reference runs that engine"; the code had ignored `latex`. | Can only raise the shares |
| 2026-10-26 | The "measured" check covers the corpus and the probes, where the first text said every document. Each part is bounded instead: more than 5 % not measured fails a check. | Can only stop a run |
| 2026-10-26 | The corpus must also compile on the extension, with core-data alone, so a broken engine or data set fails a check instead of showing as failing documents. | Can only stop a run |
| 2026-10-26 | The documentation tree names the engine: an example under `doc/lualatex/` or `doc/xelatex/` asks for that engine. It came after an offline trial on 32 real documents, where such an example would otherwise have run pdfLaTeX on both sides and been left out. | Can only lower the shares |
