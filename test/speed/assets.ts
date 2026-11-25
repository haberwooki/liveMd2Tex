// The engine files the speed tools start an engine host with (test/speed/README.md). This is the
// one speed file that knows the engine's file names: engine.js and engine.wasm (our engine release, staged into
// dist/engine by scripts/stage-engine.mjs), our texmf-override.cnf beside them, and a core-data package's image and
// index as its manifest.json names them (dist/data, or a package's data/ folder). bench.ts and experiments.ts use
// it; compare.ts does not. It also sets the fixed dates every speed tool compiles with, through the engine host's
// environment override (EngineAssetPaths.env, which wins over everything else the worker sets), so the same text
// gives the same PDF bytes in every run.

import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { EngineAssetPaths } from '../../src/shared/engineJobs';
import { root } from '../support/helpers';

/**
 * The fixed dates of every speed compile (SOURCE_DATE_EPOCH, FORCE_SOURCE_DATE: the two of layout.ts's
 * ENV_OVERRIDES that fix TeX's \today, the PDF's dates and its ID), so two runs' outputs compare by hash.
 * 1700000000 is 2023-11-14 22:13:20 UTC; scripts/engine-shakedown.mjs uses the same value.
 */
export const FIXED_DATES: Readonly<Record<string, string>> = Object.freeze({ SOURCE_DATE_EPOCH: '1700000000', FORCE_SOURCE_DATE: '1' });

/**
 * The frozen clock of a run (fix 1c): 12:00 UTC on the local calendar date of `now`, in seconds since the epoch, as
 * text. Its UTC day is the run's local date whatever the time zone, so P's key and day check, which reads the UTC day
 * of SOURCE_DATE_EPOCH under FORCE_SOURCE_DATE=1 and compares it with the dump's local day, never refuses a check
 * because the run started in the evening (west of UTC, at UTC-6 for example, an epoch set to a start after 18:00
 * would otherwise name tomorrow).
 */
export function epochForRun(now: Date = new Date()): string {
  return String(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12) / 1000);
}

/** The UTC day (YYYY-MM-DD) of an epoch given in seconds as text. */
export function epochDay(epoch: string): string {
  return new Date(Number(epoch) * 1000).toISOString().slice(0, 10);
}

/** A local calendar day, YYYY-MM-DD. */
export function localDay(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * Why a run may not use `epoch`, or null: its UTC day must be the run's local date, or the format check of the
 * preamble change is refused on every job. A plan made the day before, or a step that crosses midnight, gets this.
 */
export function epochDayProblem(epoch: string, now: Date = new Date()): string | null {
  const day = epochDay(epoch);
  return day === localDay(now) ? null : `the epoch ${epoch} is for ${day} and the run's local date is ${localDay(now)}: calibrate and test on the epoch's day (use --epoch auto)`;
}

/** The glue and the WebAssembly in an engine folder (engine.js and engine.wasm, the release's names). */
export function engineFiles(dir: string): { glue: string; wasm: string } {
  const glue = path.join(dir, 'engine.js');
  const wasm = path.join(dir, 'engine.wasm');
  if (!existsSync(glue) || !existsSync(wasm)) {
    throw new Error(`${path.basename(dir)}: no engine.js and engine.wasm`);
  }
  return { glue, wasm };
}

/** A core-data package's image and index in its data/ folder, as the folder's manifest.json names them. */
export function imageFiles(dataDir: string): { data: string; index: string } {
  let image: { file?: unknown; index?: unknown } | undefined;
  try {
    image = (JSON.parse(readFileSync(path.join(dataDir, 'manifest.json'), 'utf8')) as { image?: { file?: unknown; index?: unknown } }).image;
  } catch {
    image = undefined;
  }
  if (typeof image?.file !== 'string' || typeof image.index !== 'string') {
    throw new Error(`${path.basename(dataDir)}: no manifest.json naming an image and its index (a core-data package's data/ folder)`);
  }
  // File names only, as the extension takes them (engineService.ts, coreImageNames).
  return { data: path.join(dataDir, path.basename(image.file)), index: path.join(dataDir, path.basename(image.index)) };
}

/**
 * The engine files: the staged engine in dist/engine (or the glue and WebAssembly of `engineDir`, an engine folder
 * such as one build variant's output), our texmf.cnf, the staged core data in dist/data or a data package's data/
 * folder, and the fixed dates (`epoch`: another frozen clock than FIXED_DATES', seconds as text; epochForRun).
 */
export function engineAssets(dataDir: string | null, engineDir: string | null = null, repo = root, epoch: string | null = null): EngineAssetPaths {
  const engine = path.join(repo, 'dist', 'engine');
  const staged = path.join(repo, 'dist', 'data');
  const where = dataDir ?? staged;
  let image: { data: string; index: string };
  try {
    image = imageFiles(where);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}: run node scripts/stage-engine.mjs --data, or give --data`, { cause: err });
  }
  const paths: EngineAssetPaths = {
    glue: path.join(engine, 'engine.js'),
    wasm: path.join(engine, 'engine.wasm'),
    ...(engineDir ? engineFiles(engineDir) : {}),
    cnfOverride: path.join(engine, 'texmf-override.cnf'),
    ...image,
    env: { ...FIXED_DATES, ...(epoch === null ? {} : { SOURCE_DATE_EPOCH: epoch }) },
  };
  const missing = Object.entries(paths).filter(([k, p]) => k !== 'env' && !existsSync(p as string));
  if (missing.length > 0) {
    throw new Error(`engine files missing (${missing.map(([k]) => k).join(', ')}): run node scripts/stage-engine.mjs --data, or give --data`);
  }
  return paths;
}

/** The files that make an engine what it is, for its hash in a result file: the glue, the WebAssembly, our texmf.cnf. */
export function engineHashFiles(paths: EngineAssetPaths): string[] {
  return [paths.glue, paths.wasm, paths.cnfOverride];
}
