// The live-session runner of the speed tools (test/speed/README.md): the scripted typing session of
// the live-preview exit criterion (test/support/liveSessionModel.ts) on a new engine host, with what the window needs
// beside the latency figures: the sequence of every compile (arrival, end, whether it was followed, whether its
// predecessor of the same kind was followed), the follow counts, the standby's state, the host's peak memory before
// and after (the host is new, so the peak is the session's own), the build, the power record, and the measuring lock.
// It refuses to start on battery and stops at the first reading that is not mains, as bench.js does.
//
//   node out/test/speed/session.js [--label NAME] [--doc P1] [--seconds 600] [--seed 11] [--out DIR] [--host-arg FLAG]...
//        [--epoch fixed|auto|SECONDS] [--next-pass on|off] [--preamble on|off]
//
// --next-pass on asks for early runs of the next quick pass, --preamble on for the preamble format (both off by default;
// give both for the session of the two together). The result file records which were on.
//
// Needs the measuring build (node scripts/build.mjs --speed-probe, stage-engine.mjs --data, tsc) and the corpus the
// engine tests use. The result file is `<out>/<label>-<time>.json`; the figures print to stdout.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EngineService } from '../../src/extension/engine/engineService';
import type { HostCompileRecord } from '../../src/shared/engineJobs';
import { materializeCorpus } from '../support/corpusProjects';
import { root } from '../support/helpers';
import { session } from '../support/liveSessionModel';
import { docstripWith } from '../support/prepareV0Workspace';
import { engineAssets, epochForRun } from './assets';
import { buildRecord, cpuTimerStepMs, defaultOut, median, option, requireProbeBuild, shown, takeLock } from './common';
import { startPowerWatcher } from './power';
import { countsOf, sequenceOf, type SessionCompile } from './sequence';

/** Merges the engine host's list of compiles with the session's own (document, pass kind, trigger, start of the worker) by job id. */
export function mergeCompiles(
  doc: string,
  host: HostCompileRecord[],
  jobs: { jobId: number; kind: string; trigger: string; startMs: number }[],
): SessionCompile[] {
  const byId = new Map(jobs.map((j) => [j.jobId, j]));
  return host.map((h) => {
    const j = byId.get(h.jobId);
    return { ...h, doc, kind: j?.kind ?? 'unknown', trigger: j?.trigger ?? 'unknown', startMs: j ? j.startMs : null };
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const label = option(argv, '--label', 'session');
  const doc = option(argv, '--doc', 'P1');
  const seconds = option(argv, '--seconds', 600, true);
  const seed = option(argv, '--seed', 11, true);
  const out = path.resolve(option(argv, '--out', defaultOut));
  const epochArg = option(argv, '--epoch', 'fixed');
  const onOff = (name: string): boolean => {
    const v = option(argv, name, 'off');
    if (v !== 'on' && v !== 'off') {
      throw new Error(`${name} takes on or off, not ${v}`);
    }
    return v === 'on';
  };
  const nextPass = onOff('--next-pass');
  const preamble = onOff('--preamble');
  const hostArgs = argv.flatMap((a, i) => (a === '--host-arg' && argv[i + 1] ? [argv[i + 1]] : []));
  const release = takeLock(label);
  requireProbeBuild();
  process.env.LIVEMD2TEX_SPEED_PROBE = '1';
  const power = startPowerWatcher((problem) => {
    console.error(`stopping: ${problem}`);
    process.exit(3);
  });
  const epoch = epochArg === 'fixed' ? null : epochArg === 'auto' ? epochForRun() : epochArg;
  const assets = engineAssets(null, null, root, epoch);
  const started = new Date();
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-session-'));
  const engine = new EngineService({ modulePath: path.join(root, 'dist', 'engine-host.js'), assets: () => assets, idleMinutes: () => 0, log: () => undefined });
  engine.execArgv = hostArgs;
  try {
    const projects = await materializeCorpus(tmp, docstripWith(engine));
    const project = projects.find((p) => p.id === doc);
    if (!project) {
      throw new Error(`no project ${doc} in the corpus (${projects.map((p) => p.id).join(', ')})`);
    }
    // A new host for the session, so that its peak memory is the session's own.
    await engine.stop();
    await engine.prepare();
    const before = await engine.memory();
    const r = await session(engine, project, seconds, seed, nextPass, preamble);
    const memory = await engine.memory();
    const { engineJobs, ...figures } = r;
    const records = sequenceOf(mergeCompiles(doc, memory?.compiles ?? [], engineJobs));
    const counts = countsOf(records);
    const result = {
      label,
      doc,
      seed,
      seconds,
      nextPass,
      preamble,
      started: started.toISOString(),
      finished: new Date().toISOString(),
      machine: {
        platform: `${os.platform()} ${os.release()}`,
        runtime: { node: process.versions.node, v8: process.versions.v8, electron: process.versions.electron ?? null },
        hostArgs,
        build: buildRecord(),
        cpuTimerStepMs: cpuTimerStepMs(),
        engineEnv: assets.env ?? {},
        epoch: epoch ?? assets.env?.SOURCE_DATE_EPOCH ?? null,
        power: power ? power.stop() : { readings: [], noWatcher: `no power watcher on ${os.platform()}` },
      },
      figures,
      memory: {
        maxRssBeforeMb: before ? Math.round(before.maxRss / 1048576) : null,
        maxRssAfterMb: memory ? Math.round(memory.maxRss / 1048576) : null,
        standbyAtEnd: memory?.standby ?? null,
      },
      counts: { ...counts, waitsMedianMs: Math.round(median(counts.waitsMs)) },
      sequence: records,
    };
    mkdirSync(out, { recursive: true });
    const file = path.join(out, `${label}-${started.toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(file, `${JSON.stringify(result, null, 1)}\n`);
    console.log(`${doc}: ${figures.seconds} s, ${figures.keystrokes} keystrokes, ${figures.freshPauses}/${figures.pauses} fresh pauses, latency median ${figures.latencyMedianMs} ms (p90 ${figures.latencyP90Ms}), ${counts.compiles} compiles, ${counts.cancelled} cancelled`);
    console.log(`follows: ${counts.followed} followed (${counts.followedAfterFollowed} after a followed one), ${counts.within150ms} within 150 ms of the previous end, ${counts.withinStart} within one worker start, ${counts.waitedForWorker} waited for a worker`);
    console.log(`peak memory of the new host: ${result.memory.maxRssBeforeMb} -> ${result.memory.maxRssAfterMb} MiB`);
    console.log(`results: ${shown(file)}`);
  } finally {
    await engine.stop();
    rmSync(tmp, { recursive: true, force: true });
    release();
  }
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
