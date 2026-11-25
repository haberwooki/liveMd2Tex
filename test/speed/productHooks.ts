// The benchmark's points of contact with product code that only some branches of the speed measurement have: the
// early run of the next quick pass (docs/DESIGN.md#live-behaviour) and the preamble format (docs/DESIGN.md, "The
// preamble format"). bench.ts calls only these functions, so it is the same file on every branch. A branch without
// a feature has a copy of this file whose functions answer "not supported"; bench.js then refuses the switches that
// need it (--prepare-next, --ab '{"preamble":"on"}', --preamble-passes).

import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { mergedReadFiles, prepareNextFor, type NextPassContext } from '../../src/extension/compile/pipeline';
import type { EngineService } from '../../src/extension/engine/engineService';
import type { CompileResult } from '../../src/shared/engineJobs';
import { reachToSubtract } from './hiddenWait';
import { sha } from './common';
import { synctexByPathAndLine, type Sample } from './samples';

/** True on a branch that has the preamble format. */
export const PREAMBLE_SUPPORTED = true;

/** What the host answers about its format checks (null: no host, or none to ask). */
export interface PreambleChecks {
  formats: { document: string; bytes: number }[];
  checks: { document: string; ms: number; cpuMs: number | null; processCpuMs: number; dumpCheck: string | null; outcome: string; reason?: string }[];
  counts: { started: number; cancelled: number; refused: number; stored: number }[];
}

/** The pass context of B's quick passes with the format's switch on (early runs off), as the setting does. */
export const preambleContext = (): NextPassContext => ({ trusted: true, compileOn: 'pause', setting: 'off', preambleFormat: true });

/** Whether a quick pass of a document that the engine `engine` compiles can have a format (never XeLaTeX). */
export const formatApplies = (engine: string): boolean => prepareNextFor({ ...preambleContext(), pass: 'quick', engine: engine as 'pdflatex' })?.preamble === true;

/** The host's checks, formats and counts; waits for a running check to end. */
export async function preambleChecks(service: EngineService): Promise<PreambleChecks | null> {
  return (await service.preambleStatus(true)) as PreambleChecks | null;
}

/**
 * What the preamble format's output rule compares (samples.ts, samePreambleOutputs): every state file by path and
 * bytes, the SyncTeX records of the project's own files by path and line, and the files read after the merge; and
 * whether the pass ran on a format, or why one was thrown away.
 */
export function preambleFields(result: CompileResult, main: string): Partial<Sample> {
  const synctex = result.synctex ? (result.synctex[0] === 0x1f && result.synctex[1] === 0x8b ? gunzipSync(result.synctex) : Buffer.from(result.synctex)).toString('utf8') : null;
  return {
    stateSha: sha(JSON.stringify(result.state.map((f) => [f.path, sha(f.data)]).sort())),
    synctexLinesSha: synctex === null ? null : sha(JSON.stringify(synctexByPathAndLine(synctex, '/project', path.posix.join('/project', path.posix.dirname(main))))),
    readFilesSha: sha(JSON.stringify(mergedReadFiles(result))),
    preambleUsed: result.preamble !== undefined,
    preambleFallback: result.preambleFallback ?? null,
  };
}

export type { NextPassContext };

/** True on a branch that has the early run of the next quick pass (the job's nextPass field, CompileResult.early). */
export const EARLY_SUPPORTED = true;

/** The job-preparation field for a pass context: the field itself where it exists, nothing where it does not. */
export const nextPassArg = (ctx: NextPassContext | undefined): { nextPass: NextPassContext | undefined } => ({ nextPass: ctx });

/** The early run's time to the wait to take out of a pass's TeX time (hiddenWait.ts). */
export const earlyReach = (result: CompileResult): number => reachToSubtract(result.early, result.probe);

/** The state of the engine host's early run ('starting', 'preamble' ...), or undefined when it has none. */
export async function earlyState(service: EngineService): Promise<string | undefined> {
  return (await service.memory())?.early?.state;
}

/** The early run's part of a sample (--prepare-next): what happened to it, its CPU before the wake, its time to the wait. */
export function earlyFields(result: CompileResult): Partial<Sample> {
  const e = result.early;
  const probe = (k: string) => (typeof result.probe?.[k] === 'number' ? result.probe[k] : null);
  return e
    ? {
        earlyUsed: e.used,
        earlyReason: e.reason ?? null,
        earlyJoinMs: e.joinMs ?? null,
        earlyDiscardMs: e.discardMs ?? null,
        earlyCpuMs: probe('earlyCpuMs'),
        earlyReachMs: probe('earlyReachMs'),
        earlyWakeMs: probe('earlyWakeMs'),
        earlyDiscardedTexMs: e.discardedTexMs ?? null,
        earlyDiscardedCpuMs: e.discardedCpuMs ?? null,
      }
    : {};
}
