// The live preview's exit criteria at Node level (docs/DESIGN.md#testing): a scripted editing session drives the live
// preview's scheduler (src/extension/compile/scheduler.ts) with simulated typing and pauses, and every compile goes
// through the same pipeline and engine service the extension uses, on the unsaved text. It measures the share of pauses
// that produce a fresh PDF (one that holds every keystroke before the pause, before the next keystroke) and the latency
// from the last keystroke to the PDF.
//
// The session model (seeded, so runs compare): bursts of 4 to 30 keystrokes 60 to 220 ms apart, inserted into the
// first paragraph after the first \section (with an occasional backspace); in 15 percent of bursts a 1.0 to 1.8 s
// hesitation mid-burst, which starts a compile that the next keystroke cancels; between bursts a pause of 2 to
// 10 s (a writer stopping to read), and at 10 percent of pauses a save (a full pass). Only the pauses between
// bursts count toward the share; the hesitations are reported apart.
//
// Length: LIVE_SESSION_SECONDS per document (600 for the exit criterion; default 45 for the regular suite). A run
// shorter than 300 s has too few pauses to judge a 90 percent share; its test title says so, and it checks only
// that the loop gives fresh PDFs.
// The viewer is not in this process: the latency is to the PDF bytes, and 100 ms is added for the viewer's swap
// (measured earlier: 90 to 95 ms) before comparing with the limit.
//
// The next quick pass started early (docs/DESIGN.md#live-behaviour): with LIVE_NEXT_PASS=on the quick passes ask for
// early runs, as the extension does with livemd2tex.nextPassEarly on; with LIVE_NEXT_PASS=both each document's session
// runs twice, early runs off and then on, with the same seed. Then two more documents join, written here (CC0 1.0):
// IDX, an article with \makeindex (its .idx is carried and written by the preamble), and MD, Markdown notes whose
// typing pattern adds the first table at the third pause and edits the title at the sixth (both change the
// preamble the converter writes). Each session then reports, beside its latency: the share of quick passes that
// found an early run waiting, the ones that met it still in its preamble and what that added, the early runs thrown
// away by cause, and the engine host's CPU per minute of typing. These are measures, not pass criteria: they run on
// a quiet machine, with the paired timing of the early runs.
//
// The preamble format (docs/DESIGN.md, "The preamble format"): with LIVE_PREAMBLE=1 the quick passes carry what a
// trusted workspace in live mode with livemd2tex.preambleFormat on gives them; the setting is off by default, and so
// is this. Either way each session reports the engine host's checks: started, cancelled, refused and stored, checks
// per minute, the host's CPU while they ran (in all and per minute), and the quick passes that ran on a format or
// were thrown away.
//
// Only the latency limit is a pass criterion: the single pass plus 1 s, a fixed figure for T1 and one for P1
// (S1_T1_SINGLE_PASS_MS and P1_SINGLE_PASS_MS below).

import * as assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bundledEngineAssets, EngineService } from '../../src/extension/engine/engineService';
import { materializeCorpus, type CorpusProject } from '../support/corpusProjects';
import { root } from '../support/helpers';
import { PREAMBLE, session } from '../support/liveSessionModel';
import { docstripWith } from '../support/prepareV0Workspace';
import { record, stagedEngine, writeResults } from './support';

const SESSION_SECONDS = Number(process.env.LIVE_SESSION_SECONDS ?? 45);
const PAINT_MS = 100;
/**
 * The first engine measurement's warm single pass of T1 (docs/DESIGN.md#testing's reference): VS Code's Node 24 and
 * plain Node 22.
 */
const S1_T1_SINGLE_PASS_MS = process.versions.electron ? 1490 : 1790;
/**
 * P1's warm single pass, measured once the way the first engine measurement timed T1 (after a full run: TeX plus the
 * worker's boot, instantiate and mount; median of 9), so the limit does not move with the run it judges. Measured
 * 2026-10-16 on the laptop: 826 and 855 ms under VS Code 1.142's runtime (Electron 43.7.7, Node 24.21.0), 951
 * and 917 ms under Node 22.22.3.
 */
const P1_SINGLE_PASS_MS = process.versions.electron ? 840 : 930;
const FULL_SESSION = SESSION_SECONDS >= 300;
/** Early runs of the next quick pass in the session: off (the default), on, or both (off, then on). */
const NEXT_PASS = (process.env.LIVE_NEXT_PASS ?? 'off') as 'off' | 'on' | 'both';

/** IDX: an article with an index (written for this test; CC0 1.0). */
const IDX_TEX = [
  '% Written for the live-session test of this project; dedicated to the public domain (CC0 1.0).',
  '\\documentclass{article}',
  '\\usepackage{makeidx}',
  '\\makeindex',
  '\\begin{document}',
  '\\section{Heat flow}',
  'The measured conductivity\\index{conductivity} follows the model\\index{model} within the error bars.',
  '\\section{Discussion}',
  'Heat\\index{heat} flows from the hot block to the cold one.',
  '\\end{document}',
  '',
].join('\n');

/** MD: short Markdown notes with a title and no table yet (written for this test; CC0 1.0). */
const MD_NOTES = [
  '---',
  'title: Conductivity notes',
  '---',
  '',
  '<!-- Written for the live-session test of this project; dedicated to the public domain (CC0 1.0). -->',
  '',
  '## Setup',
  '',
  'The sample sits between two copper blocks, and the heater gives a steady power.',
  '',
  '## Results',
  '',
  'The measured conductivity follows the model within the error bars.',
  '',
].join('\n');

describe(`live session (Node): scripted typing and pauses, ${SESSION_SECONDS} s per document`, function () {
  this.timeout((SESSION_SECONDS * 2 + 600) * 1000);
  let engine: EngineService;
  let tmp = '';
  let projects: CorpusProject[] = [];

  before(async function () {
    if (!stagedEngine(this)) {
      return;
    }
    engine = new EngineService({
      modulePath: path.join(root, 'dist', 'engine-host.js'),
      assets: () => bundledEngineAssets(root),
      idleMinutes: () => 0,
      log: () => undefined,
    });
    engine.execArgv = ['--require', path.join(root, 'test', 'stubs', 'register-engine-host.cjs')];
    tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-live-'));
    projects = await materializeCorpus(tmp, docstripWith(engine));
    if (NEXT_PASS !== 'off') {
      for (const [id, main, text] of [['IDX', 'index.tex', IDX_TEX], ['MD', 'notes.md', MD_NOTES]] as const) {
        const folder = path.join(tmp, id);
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, main), text);
        projects.push({ id, folder, main, private: false });
      }
    }
  });

  after(async () => {
    await engine?.stop();
    if (tmp) {
      rmSync(tmp, { recursive: true, force: true });
    }
    console.log(`      results: ${writeResults()}`);
  });

  const sessions: [string, number, boolean][] = [];
  for (const [id, seed] of [['P1', 11], ['T1', 13], ...(NEXT_PASS === 'off' ? [] : ([['IDX', 17], ['MD', 19]] as const))] as const) {
    for (const on of NEXT_PASS === 'both' ? [false, true] : [NEXT_PASS === 'on']) {
      sessions.push([id, seed, on]);
    }
  }
  for (const [id, seed, on] of sessions) {
    const title = FULL_SESSION
      ? `${id}: at least 90 percent of pauses give a fresh PDF; median latency within the single pass plus 1 s`
      : `${id}: a short session gives fresh PDFs at pauses (the 90 percent criterion runs with LIVE_SESSION_SECONDS=600)`;
    it(`${title}${NEXT_PASS === 'off' ? '' : on ? ' (early runs on)' : ' (early runs off)'}`, async function () {
      const project = projects.find((p) => p.id === id);
      if (!project) {
        this.skip();
      }
      const { engineJobs, ...r } = await session(engine, project as CorpusProject, SESSION_SECONDS, seed, on);
      void engineJobs;
      const memory = await engine.memory();
      const reference = id === 'T1' ? S1_T1_SINGLE_PASS_MS : P1_SINGLE_PASS_MS;
      const limit = reference + 1000;
      record(`live-session-${id}${on ? '-early' : ''}`, { ...r, runtime: process.versions.electron ? `Electron ${process.versions.electron}` : `Node ${process.versions.node}`, referenceSinglePassMs: reference, limitMs: limit, paintAllowanceMs: PAINT_MS, engineMaxRssMb: memory ? Math.round(memory.maxRss / 1048576) : null });
      console.log(
        `      ${id}: ${r.seconds} s, ${r.keystrokes} keystrokes, ${r.pauses} pauses (${r.saves} with a save): ` +
          `${r.freshPauses} fresh (${(100 * r.freshShare).toFixed(1)} %); latency to PDF median ${r.latencyMedianMs} ms, p90 ${r.latencyP90Ms} ms ` +
          `(limit ${limit} ms = single pass ${reference} ms + 1 s, with ${PAINT_MS} ms for the viewer); ` +
          `${r.quickPasses} quick + ${r.fullPasses} full passes, quick pass median ${r.quickTotalMedianMs} ms (TeX ${r.quickTexMedianMs} ms, ` +
          `warm worker ${(100 * r.warmShare).toFixed(0)} %); ${r.cancelledByEdit} cancelled in the engine, ${r.supersededBeforeEngine} before it; ` +
          `${r.hesitations} hesitations (${r.hesitationsWithPdf} reached a PDF); engine max RSS ${memory ? Math.round(memory.maxRss / 1048576) : '?'} MB; ` +
          `engine CPU ${r.engineCpuMsPerMinute} ms per minute` +
          (on ? `; early runs: ${(100 * (r.earlyUsedShare ?? 0)).toFixed(0)} % of quick passes used one (${(100 * (r.earlyFoundWaitingShare ?? 0)).toFixed(0)} % found it waiting), ${r.earlyMetInPreamble} met one in its preamble (median ${r.earlyMetInPreambleAddedMsMedian} ms added), thrown away: ${JSON.stringify(r.earlyThrownAway)}` : '') +
          '; ' +
          `preamble format ${r.preamble.on ? 'on' : 'off'}: ${r.preamble.checks.started} checks (${r.preamble.checks.cancelled} cancelled, ` +
          `${r.preamble.checks.refused} refused, ${r.preamble.checks.stored} stored; ${r.preamble.checksPerMinute} a minute, ` +
          `${r.preamble.checkProcessCpuMsPerMinute} ms of host CPU a minute), ${r.preamble.quickPassesOnFormat} quick passes on a format, ${r.preamble.thrownAway} thrown away`,
      );
      if (!PREAMBLE) {
        assert.equal(r.preamble.checks.started, 0, 'a preamble check ran with the setting off');
        assert.equal(r.preamble.quickPassesOnFormat, 0, 'a pass ran on a preamble format with the setting off');
      }
      if (id === 'IDX' || id === 'MD') {
        return; // documents added for the early-run measures: reported, not judged
      }
      if (!FULL_SESSION) {
        // A short run has a handful of pauses, too few to judge a 90 percent share; it checks that the loop works.
        console.log('      (a short run; the exit criterion is judged with LIVE_SESSION_SECONDS=600)');
        assert.ok(r.freshPauses >= 1 && r.quickPasses >= 1, 'no pause gave a fresh PDF');
        return;
      }
      assert.ok(r.freshShare >= 0.9, `only ${(100 * r.freshShare).toFixed(1)} % of pauses gave a fresh PDF`);
      assert.ok(r.latencyMedianMs + PAINT_MS <= limit, `median latency ${r.latencyMedianMs} ms + ${PAINT_MS} ms is over ${limit} ms`);
    });
  }
});
