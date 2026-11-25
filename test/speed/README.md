# Measuring speed

The speed tools of liveMd2Tex, moved here from `docs/DEVELOPING.md`. Most contributors never time anything; the
build, test and release notes are in `docs/DEVELOPING.md`.

A few names used below. A and B are the two sides of a comparison: A is the base build, B the changed one.
*N* is the early start of the next quick pass (the setting `livemd2tex.nextPassEarly`, `pdflatex` by default from 0.2.0, `off` before) and *P* is the preamble
format (`livemd2tex.preambleFormat`); the code and the result files keep the letters (`--data-n`, `--data-p`, the
worktrees `n` and `p`, the judgments `n-quick`, `n-full`, `p-quick` and `p-full`). A *window* is one stretch of quiet
machine time given to one plan of runs.

The speed tools are in `test/speed/`: the benchmark (`bench.ts`, six documents in five modes, `docs.ts`), a script
that runs it on a quiet machine (`measure.sh`), the pass rule (`compare.ts`), the shape of the result files (`samples.ts`), focused experiments (`experiments.ts`), CPU
profiles (`profile.ts`) and a data package unpacker (`unpackData.ts`); `benchArgs.ts` reads the benchmark's options
and its start-load report, and `common.ts` holds the measuring lock and small helpers. `assets.ts` is the only one
that knows the engine's file names (`engine.js`, `engine.wasm` and `texmf-override.cnf` in `dist/engine`, and the
image and index that a core-data manifest names); when they change, it changes with them, and so do the two tools
that start an engine (`bench.ts`, `experiments.ts`). `compare.ts` reads result files only. The tools that start an
engine need a worker built with the speed probe, and the engine and the core data staged:

```sh
node scripts/build.mjs --speed-probe && node scripts/stage-engine.mjs --data && npx tsc -p tsconfig.json
bash test/speed/measure.sh NAME --ab '{"restore":"lazy-upper"}'   # waits for a quiet machine, then runs bench.js
ELECTRON_RUN_AS_NODE=1 "$LOCALAPPDATA/Programs/Microsoft VS Code/Code.exe" out/test/speed/bench.js --label NAME --ab '{"restore":"lazy-upper"}'
node out/test/speed/compare.js --paired ../speed_runs/NAME-<time>.json --aim article:quick --band ../speed_runs/<calibration>.json
node out/test/speed/experiments.js fmt   # or xefont, map --map FILE, rerun, restore
```

`stage-engine.mjs --data` stages the core-data package that `LIVEMD2TEX_CORE_DATA` or `--data-package` names (`docs/DEVELOPING.md`, "The
TeX engine"). The benchmark can also take a package's `data/` folder with `--data` (`unpackData.js` unpacks a
`.vsix` outside the repository). Every speed tool fixes the dates: `assets.ts` gives the engine host
`SOURCE_DATE_EPOCH=1700000000` and `FORCE_SOURCE_DATE=1` through its override of the engine's environment
(`EngineAssetPaths.env`, which wins over every other variable the worker sets), so the same text gives the same PDF
bytes in every run, with the probe on or off.

- The probe (`src/engine-host/engine/speedProbe.ts`) is built into the worker and the engine host only by
  `--speed-probe`, which cannot be combined with `--production`. Every other build bundles `speedProbeOff.ts` in its place, in every bundle and for any import
  path that ends in `speedProbe`; the stand-in does nothing and reads no variable. `test/unit/speedProbe.test.ts`
  fails if any built script in `dist/` holds the probe, and checks the stand-in's values; the VSIX scan refuses a
  package whose scripts hold the text `LIVEMD2TEX_SPEED_`. By hand,
  `node scripts/build.mjs && grep -c LIVEMD2TEX_SPEED dist/engine-worker.js` prints 0. Run `node scripts/build.mjs`
  again before packaging or before the other tests.
- In the measuring build the probe still does nothing unless the engine host's environment sets
  `LIVEMD2TEX_SPEED_PROBE=1` (the benchmark sets it). Its switches (`LIVEMD2TEX_SPEED_RESTORE`, `_SYNCTEX`,
  `_STACKLIMIT`, `_LZ4SLOTS`, `_FILES`, and a job's `.speed.json` file; the engine host's `_STANDBY` and `_EARLY`)
  are read only then, and a value that is not on a switch's list is ignored. `LIVEMD2TEX_SPEED_STANDBY=start` starts
  the next standby worker when a compile takes the current one, the earlier standby start of `44add5f`, so the two
  orders can be paired in two hosts (`settle`, or no value, is the shipped order of `main`; the shipped build cannot
  take `start`). `LIVEMD2TEX_SPEED_EARLY=off` starts no early run whatever the jobs ask: host A of the
  next quick pass's pairs runs with it, host B without. An early run's result has the timers `earlyReachMs` (TeX's
  start to the wait), `earlyWaitedMs`, `earlyWakeToEndMs` and `earlyCpuMs` (the worker thread's CPU before the
  wake) in its `probe` record. It reports the worker's own phases and its thread's CPU time in each step's `probe`
  record. It does not touch the dates (the tools fix them, above).
- Compare in pairs: the benchmark's `--ab` (worker switches, one engine host), `--ab-host`, `--ab-data`, `--ab-env`
  and `--ab-engine` (a second engine host with other flags, another data image, other variables, or another engine
  folder) compile the same text twice, A and B, one after the other, so a busy machine slows both alike. `--engine`
  gives A an engine folder too, and `--host-arg FLAG` (repeatable) gives both hosts a flag. Calibrate first with an
  A/A run of the same rows and the same kind (`--ab '{}'`; `--ab-host none`; or the same engine folder, or a copy, as
  `--engine` and `--ab-engine`), on the same engine, image and host flags as the test's A side, and give that file
  to `compare.js --band`. The result file records each engine by the hash of its files (`engine.js`, `engine.wasm`,
  `texmf-override.cnf`), each image by the hash of its index file, and the variables both hosts set over the
  engine's environment (`engineEnv`: the fixed dates).
- With two engine hosts, both restart every `--restart-every` pairs (4) within a row, the one started first
  alternating, and the file records each restart. Each host keeps its own speed for as long as it runs (within
  about 1 to 3 %), so the pairs between two restarts form one block, and the blocks, not the pairs, are a two-host
  row's independent units: 16 pairs make 4 blocks, 2 in each start order. In one host (A and B differ only in a
  worker switch) the row is one block.
- A pair is set aside and run again (`--retries`, default 3) when the machine's CPU use passed `--max-busy` (40 %)
  during it or its free memory was below `--min-free-mb` (1000) before it; the last try is kept and marked noisy.
  `compare.js` applies 40 % and 1000 MB to every pair itself, whatever the run was told. The result file records
  each try, and the load at the start: the CPU use over two seconds, the free memory, and what a calling script
  reports in `LIVEMD2TEX_SPEED_START_LOAD`, read at that moment (JSON: `wslLoad`, WSL's one-minute load average;
  `windowsCpuPct`; `power`). `test/speed/measure.sh LABEL [options]` does it: it waits up to `WAIT_MINUTES` (40) for
  WSL's load below 1 and Windows' CPU below 30 %, reads the three values, reporting a WSL load of 0 when WSL is not
  running (reading it would start WSL's virtual machine and take memory the run needs), and runs `bench.js` with
  them, its output also in `<out>/LABEL.log`. A field of the wrong type stops the benchmark. It does not start with less than `--min-start-free-mb` free (3,000).
  On Windows its power watcher reads the battery status at the start, about every 30 s and at the end, and the
  result file keeps every reading with its time. The watcher (`power.ts`) ends with the run, also when the run fails, and by its own check ends when the
  `bench.js` process is gone, also when that is killed from outside. `bench.js` and `measure.sh` refuse to start on
  battery (`measure.sh` before it waits for a quiet machine; `LIVEMD2TEX_SPEED_POWER_OVERRIDE` stands in for the
  reading, for the dry run), and `bench.js` stops (exit 3) at the first reading that is not mains. On another system the file says that there is no watcher.
- `compare.js --paired P.json --aim doc:mode,... --band CAL.json` judges a change aimed at a gain. An aimed row
  passes with at least `--min-pairs` pairs (default 8; 16 to 20 for a gain under 10 %), an even number, B faster in a
  clear majority (sign test, p at most 0.05, on the untied pairs: a tie counts as neither), and a median change below
  minus the band, 3 d/√n, where d comes from the calibration's row (10 % for a row it lacks, which the report names).
  With two hosts the band is the larger of that and 3 d_block/√blocks, where d_block is the median of the
  calibration row's absolute block medians and blocks is the number of blocks in the run's row; the report shows
  each block's median. Aim only rows whose expected gain is at least 3 times their band (about 5 % or more at 16
  pairs on the laptop); rows with smaller expected gains go in as guard rows, or the run uses 24 to 32 pairs. Any
  other row (a guard row) fails when its wall median is past the band and its sign test, B slower, is clear after
  Holm's correction over the run's guard rows (0.10 for the family), or when its wall median is past 3 times the
  band; CPU time is reported but is no witness, and `--no-cpu` does not change this. Every pair,
  set-aside tries included, must give the same PDF, `.aux`, problems list and SyncTeX text (`--outputs-may-differ`
  lifts this for an engine or data change, but a pair still fails if either side has no PDF, the page counts differ,
  or B has more errors). Each sample also records `pdfTail`: whether its PDF ends as a whole file does (`%%EOF` last, `startxref`
  in the 1,024 bytes before it). A pair fails if either side's `pdfTail` is false, and `bench.js` prints the count in its pair
  table; a result file made before the field existed has none, which is no finding. `bench.js --keep-pdfs DIR` also writes every
  compile's PDF to DIR (off by default). The files go to DIR with no cap, and each write falls between timed compiles, so a run with the flag is for looking at the bytes, not for timing claims; mind the disk. A pair is noisy above 40 % machine CPU or below 1,000 MB of free memory, whatever the run
  was told. `compare.js` also fails a missing CPU time (unless `--no-cpu`), a row with more than half its pairs
  noisy, a run that started busy, with less than 3,000 MB free, or reported no WSL load (`--no-wsl` on a machine
  without WSL), a run whose power record has a reading that is not mains, fewer than a start and an end reading, a
  gap of more than 90 s (a watcher that stopped), or no readings (`--no-power` on a system without the watcher; it
  is refused for a run made on Windows, where the watcher always runs), a two-host row whose hosts started in one
  order only, and a calibration that is not A/A, pairs the other way, ran under another runtime, engine, image or
  host flags than the run's A side, restarted its two hosts at another interval, fails the same start and power
  checks, is noisy in more than half its pairs, has a row with fewer than 10 pairs (with two hosts, fewer than 4
  restart blocks outside fresh mode), or has a row that leans: its two-sided sign test on the untied pairs is clear
  after Holm's correction for the number of rows the run uses (0.10 for the family). The report gives each guard
  row's band ("unseen below": a slowdown under it passes as "same"), 3 times its band ("caught above", whatever the
  signs) and its Holm limit beside its p (B slower), says over how many guard rows the correction ran, and names
  every check that `--no-cpu`, `--outputs-may-differ`, `--no-wsl` or `--no-power` lifted. The worker's CPU time is reported but is no
  second witness: on a loaded laptop it grows with the load as wall time does. PASS is necessary, not sufficient. A
  change gets one rerun at most. In the whole-step queue it is a full rerun of every row, with a fresh A/A calibration
  made in the same quiet window and judged by the same rules; it passes only if the rerun passes every row; both runs are
  reported. In a ledger (the batches below) it is a rerun of the rows that failed, with fresh blocks and a fresh
  calibration, and a FAIL stands only if a row fails again.
- `compare.js --paired P.json --guards --band CAL.json` judges a run in which no row can gain: the cost run of a
  change (for the earlier standby start, the default-pause run). It refuses `--aim`, `--removes-work` and a run
  without `--band`. Every row is a guard row with every check above, and all of them are one family for Holm's
  correction; no row takes the 10 % default (a row the
  calibration lacks fails); each row needs at least 16 pairs, an even number, and with two hosts at least 4 restart
  blocks (outside fresh mode). It ends with "PASS (guards only: no gain is claimed)": a change never passes on a guard
  run alone, and its aimed run must pass too, with the same switch on B and the same engine and image.
- The modes: `cold`, `quick`, `save`, `fresh`, and `follow` (`--follow N`): a quick pass that comes at once after an
  untimed quick pass of the same document in the same host: at once when that pass ends, or after its cancel at
  `--follow-cancel` ms (400) if it is still running then. It is the row of the earlier standby start: in every pair
  the timed compile's worker was taken a moment ago. Its gain is read from the job's wait for its worker
  (`hiddenWaitMs`), which the benchmark's pair table gives for A and B. Also `alternate` (`--alternate N`): a quick
  pass right after an untimed quick pass of another document (article, or bib for the article).
- The early runs of the next quick pass (`livemd2tex.nextPassEarly`) are paired in two hosts: the calling
  environment sets `LIVEMD2TEX_SPEED_EARLY=off` (host A starts none: the setting off, as before 0.2.0), and host B gets `--ab-env
  LIVEMD2TEX_SPEED_EARLY=on`. `--prepare-next` makes the benchmark's quick passes ask for early runs, as the
  extension does with the setting on (it is refused with `--ab`: an early run reads the expected job's
  `.speed.json`, which the host's match does not cover). Then before each timed compile it waits until neither host
  has an early run still in its preamble; after a row's warm-up and after each restart it runs one untimed quick pass
  in each host, so host B's first timed pass has an early run waiting; before each timed save it runs an untimed
  quick pass of the same document, and before each timed first compile one of another document, so a waiting early
  run is ended in every guarded pair. Each sample records what happened to the early run (`earlyUsed`, the reason,
  the wait for it, the time to end it, and a thrown-away run's TeX and CPU time) and the probe's timers
  (`earlyReachMs`, `earlyWakeMs`, `earlyCpuMs`). `--no-idle-wait` drops the wait before each timed compile, for a row
  that measures how often a job meets an early run still in its preamble and what it adds; such a row is read as a
  measure, not judged. `node out/test/speed/experiments.js earlymem --reps 5 --figures 6 --figure-mb 16` measures the
  memory a waiting early run holds (the engine host's resident set with and without one, the private bytes on
  Windows, and the peak during a pass that runs in an early run), on a short article, the same with large figures,
  and the Markdown notes. It is a memory figure, not a timing; in a probe build it also keeps the wake's own time
  (`earlyWakeMs`), which should not grow with the figures.
- A change that only removes work, one of those named in `compare.ts`'s `REMOVES_WORK_TIMERS` (today the restore
  between programs), is judged with `compare.js --paired P.json --removes-work restoreMs --band CAL.json`, with no
  aimed row. The timer's entry lists every document and mode the change acts on (for `restoreMs`: all six
  documents, quick and cold), and says whether the change moves work past the result. `--rows` may add rows, never
  leave one out. Every row is a guard row (all of them one family), and every other check above applies; each listed
  row needs at least 16
  pairs and a calibration row. The timer must be present on both sides (the benchmark writes a missing one as
  `null`), lower on B in a clear majority of pairs in each listed row, and higher in none; and in each listed row the
  wall median must show the timer's gain: at most minus that gain (as a share of A's wall time) plus the band, or the
  work may have moved out of the timed code. When the entry says work moves past the result, the default-pause run
  is given as `--paired` and a run made with `--pause 0` as `--pause0` (its calibration as `--pause0-band`), and both
  must pass. The gain claimed is the timer's.
- A pass on a preamble format (docs/DESIGN.md, "The preamble format") opens fewer files, so its SyncTeX bytes and
  its log differ by design. `compare.js --preamble-outputs` judges its pairs by that change's own rule instead of
  rule 1's hashes: the PDF, the `.aux` and every other state file the same (`stateSha`), the problems list the
  same after the merge (`problemsSha`, from `diagnosticsFor`, which merges), the SyncTeX records of the project's
  own files the same by path and line (`synctexLinesSha`, from `synctexByPathAndLine` in `samples.ts`), and the
  files read the same after the merge (`readFilesSha`, from `mergedReadFiles`). A value missing on either side is a
  difference. It cannot be combined with `--outputs-may-differ`, and it judges only a run whose B side carries the
  format's switch (`--ab '{"preamble":"on"}'`). With it, every B pass of an aimed row must have run on a format
  (`preambleUsed`) and no A pass may have. When the run records each document's check (`preambleChecks`), the
  report adds, per document, the check's CPU, the row's quick-pass CPU summed on each side with the check added to
  B, and the number of passes after which the format pays (the check's CPU over the median saving per pass).
  The benchmark side: `bench.js --ab '{"preamble":"on"}' --tex-clock real --preamble-passes`, in one host and with
  no `--prepare-next` (where the next pass starts early the format does not act); its calibration takes `--ab '{}'
  --tex-clock real --preamble-passes`, and `compare.js` refuses a calibration with another TeX clock or without the
  same untimed passes (`texClock`, `preamblePasses` in the result files). B's quick passes ask for a format, A's do
  not. `--preamble-passes` makes the same untimed passes in both runs, for each document whose quick pass can have a
  format (its job's own engine: pdfLaTeX, Markdown included, never XeLaTeX): two quick passes before its timed quick
  pairs (with the switch they make the host check and store B's format, recorded in `preambleChecks`; a format that
  is not stored is recorded there too, and the row runs without one), and, for a LaTeX document, two quick passes of
  its text with one more comment line in the preamble before each timed cold and save compile (with the switch they
  leave a check running on B, which the timed compile cancels). Each sample records the fields above and
  `preambleUsed`, `preambleFallback`; the result file also records, per document, the untimed passes made
  (`preamblePassesRun`) and the engine host's checks after its rows (`preambleCounts`: started, cancelled, refused,
  stored). A document whose rows fail no longer ends the run: the result file records it (`failedRows`), and
  `compare.js` fails the run.
- Unpaired mode (`compare.js A.json B.json [--a2 A2.json] [--allow 5] [--aim ...]`) is for a B that cannot run beside
  A. It checks the same outputs, that every row of A and every aimed row is in both files, that no row is slower than
  `--allow` %, and that each aimed row is faster by more than `--allow` and A's own drift. It has no sign test, no
  noisy check and no start-load check, so pairs are better whenever B can run beside A.
- One measurement at a time: the tools take `../speed_runs/.measuring.lock`. Do not measure while a WSL build runs:
  `compare.js` fails a run that started at a WSL load above 1, however its pairs went. Results go to
  `../speed_runs/` (outside the repository) or `--out`; the printed tables hold no absolute path. A table pasted into
  a commit message goes through the marker hook.
- Clock times: each sample records when its compile was sent to the engine service and when its result came back
  (`startedAt`, `endedAt`, ms since the epoch), so a pair can be tied to an event or a power reading. A follow
  sample also holds the untimed pass before it (`untimed`: its clock times, its length, whether it was cancelled).
- The build: each result file records the build it measured (`machine.build`: the commit, whether the tree had
  changes, and the hashes of `dist/engine-host.js` and `dist/engine-worker.js`) and the CPU timer's step
  (`cpuTimerStepMs`, about 15.6 ms on Windows: a job-CPU difference under about two steps is not a measurement).
  `compare.js` refuses a calibration whose build differs from the run's, or that records one when the run does
  not; two older files that record none pass.
- The frozen clock: `--epoch fixed|auto|SECONDS` sets TeX's clock in both hosts (`SOURCE_DATE_EPOCH` with
  `FORCE_SOURCE_DATE=1`). `fixed` (the default) keeps the 2023 dates. `auto` is 12:00 UTC on the run's local date, made
  fresh for the run, so its UTC day is the local date whatever the time zone (an epoch set to a start after 18:00
  at UTC-6 would name tomorrow, and the preamble format's day check would refuse every check). A calibration and its
  test use one epoch: give the test the calibration's (`machine.epoch`); `compare.js` refuses a calibration of
  another epoch. No pair may cross local midnight (a ledger's batches are cut to fit, for the early start as well as the preamble format). The bench prints a warning when the epoch's UTC day is not today.
- A floor on d: a calibration row's d (wall, CPU and d_block) is at least 0.5 % (`D_FLOOR_PCT`), so no band is 0 when
  most of its pairs are exactly tied. Without it, the check at 3 times the band would fail any slower median whatever
  the signs.
- The start of a worker, in parts: each sample keeps `workerBootMs` (the thread's boot, `new Worker()` to the worker's
  first line, about 45 to 65 ms), `prepInstantiateMs`, `prepMountFilesMs` (the image and font-list mount) and
  `prepHeaderCopyMs` (the copy of the engine's first 64 MiB; `prepMountMs` is the last two together). The split
  shows how much of a standby's start a cheaper start could remove.
- After the last TeX pass of an XeLaTeX job, the worker reports five parts (`afterTex` in the sample): the restore
  before xdvipdfmx, its start-up to its first open of the `.xdv` (the probe's file-system wrapper stamps it), its run
  and its CPU, the restore after it (0 with the probe's lazy restore), and the read of the PDF. xdvipdfmx cannot
  start converting before the TeX run has written the whole `.xdv`, so only the first, the second and the last parts
  could be hidden by a second core. It is a timer only.
- A ready standby: the measuring build's worker sends a `prepared` message when its start is done, and the engine
  host's memory answer then reports `standby: none | preparing | ready` and the list of compiles it has seen
  (`compiles`: arrival, end, cancelled, warm, the standby's state at arrival, the order used). Before each timed
  cold, quick or save compile the benchmark waits, outside the timing, until each host's standby is ready (A
  included), at most 5 s (`--standby-wait MS`, `--no-standby-wait`); a pair that hits the limit fails loudly. The
  wait is recorded in the sample (`standbyWaitMs`). Without it, an untimed pass right before a timed one lets the
  host that has a ready standby (the early order's B) save a worker start the other host pays. The follow row never
  waits (it measures that wait), and nor does the fresh row (it starts its host on purpose).
- The witness: every result's `probe` and every sample records `standbyEarly` (whether this compile started the next
  standby early), `standbyOrder` (`start` or `settle`, the host's order) and `standbyAtArrival`. `witnessProblems()`
  in `standby.ts` is the check a queue runs before it judges a run. A missing field, or an early start on side A, is a
  bench fault: the run is void. An early start on side B in a row that does not allow it (`earlyOnB` names the rows
  that do: the follow and flag rows) fails that half, counted per row, and the one rerun that the pass rule allows applies.
- Live sessions: `session.js` runs the scripted typing session of the live-preview exit criterion
  (`test/support/liveSessionModel.ts`, shared with `test/engine/liveSession.test.ts`) on a new engine host in the
  measuring build, with the measuring lock, the build record and the power watcher (it refuses battery, as
  `bench.js` does). The result file holds the latency figures; the host's peak memory before and after (the host is
  new, so the peak is the session's own); and the sequence of every compile: its document, pass kind and trigger,
  arrival and end, the time since the previous end, whether the old order would have made it wait for a worker, whether
  it was followed (the next compile arrived before a worker could start, or while it ran), and whether its
  predecessor of the same arrival kind was followed. `counts` gives how many compiles started within 150 ms of the
  previous end and within one worker start, how many waited for a worker (and for how long), the cancels, the follows,
  and the follows that came after a followed one. `replay.js SESSION.json...` replays three versions of the pattern
  rule on those sequences (as built; keyed by document and pass kind; with half a start of margin) and prints each
  one's flags, hits, misses, wasted flags and net gain per 100 compiles, with W = 86.5 ms and c given by `--c`, which is
  required, with `--c-from` saying where c came from (the measures' reference R, or "m1 shows no cost" for 2 ms); the
  verdict line repeats both. With fewer than 10 flags it cannot decide.
- Far-out pairs: when a calibration is given, `compare.js` lists the pairs whose |B - A| / A is past 5 times their row's
  d, for a person to look at. The list changes no verdict.
- `timers.js RESULT.json` prints the timers table of a result file: per row and side the medians of wall time, the wait
  for a worker, the wait for a ready standby, the parts of the worker's start, the parts after an XeLaTeX job's last TeX
  pass with their share of the compile, the untimed passes before the follow rows, and how many compiles started the
  next standby early. For a file with early runs it adds the used share, the reasons it was not used and the reach,
  join and wake times; for every file the engine host's peak memory after each document, per side. The queue writes
  `RESULT.timers.txt` beside each finished run's result file.
- `readings.js` (`measures m0=FILE m1a=FILE ...` and `flag --paired FILE --band CAL.json`) belongs to one past redesign
  plan; its header says what it prints.
- `compare.js` exit codes: 0 PASS; 1 a judged FAIL of the change; 2 wrong arguments; 3 run again (a busy start, a power
  reading, too many noisy pairs, drift, also in the calibration); 4 a tool fault or a refused calibration (another
  build, epoch, image or engine, a calibration that leans or is short, missing data); 5 open, from `compare.js --ledger`
  only: no failure, but not every planned block is in, so no verdict and never a PASS. A 4 outranks a 3, which outranks a
  1. The floor of 0.5 % is on the wall d only; the CPU d and the block spreads are as measured. `--position-check` adds
  the calibration's position check (the first compile of a pair against the second) to a plain `--paired` judgment.
- `bench.js` refuses to run (exit 4) when `--epoch`'s UTC day is not the run's local date, because the preamble format's
  check would be refused on every job.
- The queue: `queue.js PLAN.json` runs a window's list of runs as one script behind the hold, with the rules learned in
  the first window. Each step has a time limit of twice its estimate; on a timeout the queue ends the step and its
  children (the power watcher and an outside helper too) and records it. A measure or an optional run that times out
  is recorded and the queue goes on; a judged run that times out, or that `compare.js` fails (exit 1), gets one rerun
  with a fresh calibration, by itself, and a second timeout stops the queue. An exit 3 measures again with a fresh
  calibration, at most twice, without using the rerun; an exit 4 (or 2) stops the queue as a tool fault. The witness is
  read before judging: a missing `standbyEarly`, or an early start on side A, voids the run; an early start on side B
  where the row does not allow it fails the half. A calibration that the bench refused at its start (no result file)
  goes back to the hold and starts once more, then the window stops; so does a judged test that the bench refused at its
  start (once, with a fresh calibration, and without using its rerun). A calibration that the hold waited more than two
  minutes behind is run again before its test. A step is not started when the plan's epoch is not today's date (make
  the plan again in the sitting that runs it) or when its worktree stages another data image than the plan names
  (`expectData`, the start of the index file's hash). A step whose limit ends after local midnight, now or once the hold
  has waited, is not started and the queue stops there. The hold (memory of at least 3,200 MiB, mains power, no stray `tail -f`,
  `mocha`, keep-awake, battery watcher or helper, given as case-insensitive patterns, and no other holder of the lock folder
  or of the benchmark's own lock) comes before every step; the queue's own process, its parents and its children are not
  strays. When another session takes the benchmark's lock between the hold and the bench's start, the step waits for the
  hold again and starts again (3 tries; the waits do not count against its time limit). The
  end steps (plain builds, suites and scans) also run after a stop, so that the measuring builds do not stay; the stop keeps its reason. One heartbeat line per step
  gives its start, its end and its outcome in the log file next to the results. `queuePlan.js` writes the plan of the early-start and
  preamble-format runs (`--sitting 1` for the measures and the early start's runs, `--sitting 2` for the preamble
  format's runs, the sessions and the end); it needs `--data-n` and `--data-p` and refuses when the built bench of
  either does not read `--epoch`. For a dry run,
  `LIVEMD2TEX_SPEED_POWER_OVERRIDE=battery` stands in for the battery reading and `LIVEMD2TEX_QUEUE_NOW` (an ISO time)
  sets the queue's clock, to see the stops without waiting for them.
- The cancelled preamble check (docs/DESIGN.md, "The preamble format"). The measuring build adds probe fields to the
  result of the compile that cancelled a check: `checkCancelled`,
  `checkCancelledMs` (cancel to result), `checkStoppedAtResult` (1: the worker had stopped, finished its step or been
  terminated at the bound by the job's result; 0: it was still running TeX), `checkStopAckMs` (the cancel to the
  worker's acknowledgement, from the worker's clock; only when the stop unwound its run), `checkStepEnded` (1: the
  cancelled step finished by itself before the stop reached TeX; 0: the stop unwound it), `checkStopFellBack` (1: the
  bound passed and the worker was terminated at once) and, on the next compile, `prevCheckExitMs` (how long the previous
  check worker took to exit after its release). The samples carry them (`test/speed/sampleFields.ts`, `checkEndOf`).
  A measurement that confirms the fix shows a `checkStopAckMs` of a few ms in the cancelled-check rows (longer, up to
  the worker's start, when the cancel came during it), no `checkStopFellBack`, and no `hiddenWaitMs` or `callMainMs`
  rise on side B.
- The cancelled check's accounting: the check is recorded as cancelled at the cancel, not when its worker answers. The
  worker reports the CPU the cancelled step used with its acknowledgement, and that is added to the record, so the
  check's CPU range (`compare.js`'s pay-back: the lower bound is the workers' CPU, the upper bound the host process's
  CPU measured at the cancel) holds the cancelled step. After a cancel there may briefly be one more live worker: the
  held-back check worker (idle, memory only) stays until the job's result has gone out. A new check for the same key
  never starts at once after a cancel; only another document's check could.
- Live workers with an early run: the job runs on the standby and no new standby starts during it, so there are two
  live workers during the job (the job's and the parked early run's), and three with the measuring switch
  `standby=start`. Just after the job settles there can be four: the job's (ending), the parked one (until its release),
  the new standby and then the new early run (started after the release). `early.discardMs` is the time the job's path
  paid: for a run ended at once, the time to its exit (the result is sent after the exit if the job ended first, so
  the field is always there); for a parked run, the time to the discard in the host (about 0), not the teardown after
  the result.
- A preamble format is made only when the passes see the day its dump ran (docs/DESIGN.md, "The preamble format").
  The benchmark fixes TeX's clock (`test/speed/assets.ts`, `FIXED_DATES`: `FORCE_SOURCE_DATE=1`), so a measuring run
  of the preamble format, and its calibration, use `bench.js --tex-clock real` (`FORCE_SOURCE_DATE=0` in both
  hosts; the PDF's own dates stay fixed); the benchmark refuses the format's switch without it.
- The wait for a worker on a pass woken in an early run (`hiddenWait.ts`): the TeX step of such a pass also counts the
  early run's preamble (`earlyReachMs`). The sample takes the reach out of the step total, and the live-session test
  takes it out of a quick pass's TeX time, so the sessions with early runs on and off can be compared.
- A ready standby in the early-run rows: the alternate row joins the cold, quick and save rows in the wait for a ready
  standby on both hosts (A included), made after the wait for the early run to be idle. The alternate, cold and save rows
  put an untimed pass right before the timed one. The engine host ignores the `prepared` message as an answer, for the
  standby worker and for an early run (otherwise an early run would end at once). A job run in an early run records
  `standbyEarly` false, since the early run starts no standby, and the order the host used.
- The check's CPU includes the dump: the dump's result carries no `probe` record, so `checkCpuMs()` takes its step's
  `callMainCpuMs` when the result has no job CPU. `compare.js` reports the pay-back as a range: after at least X
  passes (the check's worker CPU, with the dump) and at most Y (the engine host's CPU while it ran, which also holds the
  standby worker's start on this order, so Y is loose); with no worker CPU time only Y.
- A ready standby in the preamble format's rows: the guard check's two untimed passes come right before the timed cold
  or save compile; the wait for a ready standby is for the standby, not for the check, because the guard row times a
  compile that cancels a running check. Every listener for a worker's result (the job's worker, a thrown-away pass's
  worker, an early run, a check's three workers) skips the `prepared` message.

## Measuring speed in batches

The whole-step queue above costs hours of quiet time, and a stop or a fault in its
last minutes loses a whole run. A ledger measures the same judgments in blocks that can stop and resume. The pieces:
a *pair* is A then B (or B then A) of one compile; a *block* is the `--restart-every` pairs (4) between two host
restarts, the independent unit of a two-host row and the cut a run stops at; a *cell* is a judgment, a role
(calibration or test), a document and a range of blocks; a *shard* is one `bench.js` process running some cells of one
judgment and role; a *batch* is shards run back to back under one hold, at most 20 minutes of estimated time. The state
is the files in the ledger folder: `plan.json` (made once, before any data: the judgments, the cells, their order, the
digest of what each worktree loads), `events.jsonl` (what the queue did), and one journal per shard
(`shards/ID.blocks.jsonl`), with one line for each finished block, flushed as it ends. Nothing is kept in a status file
that a crash could leave wrong: `reconcile` (`shards.ts`) reads the journals and works out which blocks are in. A torn
last line is dropped; a block counts only if a power reading follows its end within 90 s; a block that a later shard
also wrote is a duplicate, never counted or merged.
- Commands (`node out/test/speed/queue.js ...`): `plan --base DIR --n DIR --p DIR --out LEDGER` (the plan is made once;
  `--pairs` is 16 by default and may be 24, a whole number of blocks of at least 16; `--aimed-pairs` 8; `--cal-fresh`
  the calibration blocks measured first in each batch, the others in the same batch with them and the test; `--pause`, below;
  `--rerun rows|whole`); `run LEDGER [--batch-min 20] [--for MIN | --until HH:MM]`; `status LEDGER [--json]
  [--verify]`; `stop LEDGER` (writes `LEDGER/STOP`); `verify LEDGER`; `close LEDGER`; `pause-check LEDGER --against
  CAL.json...`. The old `queue.js PLAN.json` still runs old plans.
- Stop and resume: a `STOP` file or Ctrl-C makes `run` end the shard's whole process tree within about 2 s (its poll),
  remove the lock folder and the keep-awake, write the stop event and exit, losing the block in progress (0.3 min for
  article, about 1.5 for beamer); a wait for the hold or for midnight ends within a second. The bench itself ends at
  the end of its block with exit 6 when its stop file exists or its parent (`LIVEMD2TEX_SPEED_PARENT_PID`) has gone.
  The shard's output goes to its own log file (`logs/ID.log`), not through a pipe to the queue, and the bench ignores a
  write error on its output: a queue killed alone (not its tree) leaves the bench to finish its block and end with
  exit 6, where a pipe made its next write fail and lost the block.
  `run` again, on any later day, reads the journals and starts each row from the carried state the journal holds for
  its last whole block: the `.aux` files, and the partner document's state in the alternate and first-compile rows. A
  resumed block then starts as an uninterrupted one does (the host restart and the re-warm compile come first), and a
  calibration is sharded the same way as its test. Rows that carry no state (`fresh`, `follow`) do not take `--blocks`.
  No end step runs on a stop: `close` runs the plain builds, the unit tests and the marker scans once, when the window
  is over. A bench left running by a killed queue is ended at its next block by its parent check; the next `run` waits
  30 s for it, then ends its process tree. When the queue ends a shard itself (a stop, a time limit), or a `run` starts
  and finds a measuring lock (`../speed_runs/.measuring.lock`) whose process is dead, the queue removes that lock (a lock file that cannot be read is left alone for 30 s: its owner is writing it).
  A timing lock (`locks/timing`) left by a queue killed from outside is removed by the next `run` when the process in its
  owner file (`queue.json`) is no longer alive, instead of waited on for 10 minutes. The plan stores the lock and measuring-lock
  paths as absolute paths (beside the worktrees), so the queue can start in any folder.
- Build identity: the digest of everything a run loads (every file in `dist/` but the maps, the compiled tools and
  sources in `out/`, `measure.sh`) is in the plan and is checked before every batch and after every shard; this digest
  binds, and the merge compares the host bundles' hashes, not the git commit or the dirty flag (those are records only); a shard
  during which it changed is void and the queue stops. Do not edit, rebuild or run the unit tests in a worktree while a
  ledger is open (the strays rule stops the queue before a test run). `status` shows the queue's last check; `--verify`
  reads the worktrees now, which takes seconds of disk and CPU, so not while a run is timing.
- Order: article first, then bib and long, md and xefonts, beamer last (it is 40 to 50 % of a run and has never decided
  anything for the early runs or the format, but it is the row for a cost that grows with the document). Within a group,
  the calibration of its documents, then their test, in one batch (the packer takes a calibration and its test as one
  unit: a batch that cannot hold both ends before them, and the next one starts with them; the extra calibration cells of a plan with `--cal-fresh` below 4 go in the same bundle as their test); beamer is cut into two halves of two blocks that
  interleave (calibration 0-1, test 0-1, calibration 2-3, test 2-3). Beamer stays at full size (16 pairs): no
  beamer-lite until it has its own rule and figures. xefonts is not a row of the preamble judgments (a format never
  applies to XeLaTeX). The quick rows of n-quick and p-quick, the aimed ones, have 8 pairs in the test (their gains are
  13 % or more against bands under 3.2 %; a gain under 10 % needs 16 to 20) and 16 in the calibration.
- Judging (`compare.js --ledger LEDGER --judgment NAME`, the same rules as ever): a row is judged only when every planned
  block of it is in and its calibration has four usable blocks, also in the judgment after each batch, so no row is
  judged at a size the plan did not set; Holm runs over the planned family, the rows not judged yet at p = 1, so a FAIL
  on the rows measured is also a FAIL of the complete run (Holm only rejects more when a p-value falls); a judgment with
  no failure and not every row in exits 5 ("open"), never 0. The queue stops measuring a judgment once a FAIL stands and
  says "settled FAIL on rows measured k of m"; a PASS is printed only for a complete judgment.
- The calibration pool: the A/A blocks of a judgment (and of its reruns) from the last 24 hours (`--pool-hours`) pool with
  this batch's, row by row, when they have the same build, runtime and flags, ran under the same Windows power plan and
  CPU top clock (both are in each shard's header), and pass a drift check against the batch's own blocks: the fresh
  blocks do not lean, their block medians lie within the older range widened by half of it (at least a point), d is
  within 2.5 times, and A's median time within 20 %. Otherwise the row uses its fresh blocks only. A block is fresh for a
  row only when it ran in the same batch as the row's counted test blocks, so that it saw the machine in the state the
  test did (a calibration that shares a batch with any one of the row's counted test shards is fresh, even if other test
  shards of the row ran in other batches); a later measurement of the row's calibration in another batch (a replacement after a void, say) is old
  like the others, whatever it is called. A rerun's fresh blocks and fresh calibration are its own: the original
  judgment's calibration is older blocks for it, in whatever batch it ran. The blocks are counted as the journals hold
  them (a row's block lines, per shard), so a one-host row (the preamble format's) has its four blocks, though its one-host pairs make a
  single block median. A row whose test is in and that has fewer than four calibration blocks to use (fresh, plus the
  older ones that pass the drift check) is measured again as a bundle: the queue voids the row's old test blocks (the
  event says why), plans four new calibration blocks of the row, numbered after the last block it has in any cell
  (4 to 7, say; the plan's own extra calibration cells of `--cal-fresh` below 4 count as blocks it has), and measures
  them in one batch with the row's new test blocks, the calibration first. A bundle is one row (a document and a mode),
  so a document's modes are never in one bundle, and a bundle is never cut: one that does not fit what is left of the
  batch (before midnight, or before the end of a `--for` or `--until` run) waits for the next batch, or the run ends
  on its time limit; only a bundle longer than a whole batch is cut. The plan's own cells (and a rule re-measure of them,
  below) may be cut at the blocks that fit, but never so that a calibration runs with no test block of its row in the
  batch (it would be fresh for no test): then they wait in the same way. A bundle counts
  as one of the row's 2 replacements; a row that needs a third ends the run in a fault that names it. A row is left
  alone while a block that the plan or an earlier bundle has for it is still missing. The calibration also
  has a standing position check (`compare.js --position-check`; always on in a ledger): the first compile of a pair
  against the second, a two-sided sign test per row with Holm's correction over rows at 0.10, which a spill-over of work
  into the next compile would show; a calibration row that leans or has a position effect, and a test row with more than half its pairs noisy, are
  voided on both sides (calibration and test of that row) and measured again together in one batch, so the new
  calibration is fresh for the new test. This counts as one of the row's 2 replacements, the same cap as a bundle above
  (a rule on the blocks' own data, never on the verdict).
- Void blocks and replacement: a shard that started busy, left mains, ran under another day's epoch (a preamble-format run), whose block has
  no closing power reading, or whose block has more than half its pairs noisy, has those blocks void. A replacement is a
  new shard (a new generation, `g1`) for the same block numbers, and `reconcile` counts only one line for each block.
- Midnight: no batch crosses local midnight, for the early start as well as for the preamble format: early runs end at
  midnight (`nextPass.ts`), so a pair across it would give B an early run it cannot use, and the preamble format's
  epoch is for one day. A batch is cut to fit the time
  left; each shard's own time limit (1.5 times its estimate plus 2 minutes) is also cut to the time left before midnight
  less one minute, so a shard that runs long loses one block at midnight and no pair crosses it; with under 5 minutes
  left the queue waits for the next day. The early start's and the
  base's epoch is fixed (`--epoch fixed`); the preamble format's is made for each batch (`--epoch auto`).
- Reruns: a judgment's first run that fails on some rows gets one rerun, planned from the failed rows: fresh blocks of
  those rows (numbered from 0 again, as the judgment `NAME#r1`), a fresh calibration in the same batch, Holm over the
  original family. A FAIL stands only if a row fails again; a row that passes its rerun is cleared. The plan's
  `rerun: whole` reruns every row instead (the policy of the whole-step queue).
  The ledger reruns only the failed rows. It can miss a slowdown of about 1 % spread over every row, at or below most
  rows' bands (0.5 to 5 %).
- One host (preamble format) after a resume: such a row runs in one engine host, and a run of the whole row keeps that
  host through all its blocks. A shard that resumes a row starts a new host at its first block, so a row measured in shards mixes
  host lifetimes, which a whole run does not, and `compare.js` (one block, one unit) does not model the difference. The
  calibration is split into shards the same way, which limits the harm. Watch the first lean of such a row; if it shows, restart its
  host at every block in whole and sharded runs alike. Rows with two hosts start both hosts again at every block anyway, so a
  resume changes nothing for them.
- Exit codes: `bench.js` 0 done, 1 error, 3 stopped for power, 4 tool fault (the epoch), 6 stopped at a block.
  `compare.js` adds 5 (open). Both queues read them: a 6 is a stop and is not rerun; a 5 is no verdict and stops the
  whole-step queue.
- The pause: the 1000 ms pause after each compile is 29 % of a run's time. A shorter pause is adopted only after a
  validation: one A/A calibration at that pause (`queue.js plan --pause-validation --pause 250`), on article, bib,
  xefonts and beamer, cold and save, with no row that leans, no position effect, and every row's d inside the range of
  the stored 1000 ms calibrations widened by a quarter (two identical 1000 ms calibrations had d up to 2.2 times apart,
  so "d no worse" is no test); `pause-check` writes the result, and a plan at another pause needs it
  (`--pause-validated`). The pause is part of the identity: shards at another pause do not pool.
- Budget: `status` gives the estimate of the time left from the median block times measured so far.
