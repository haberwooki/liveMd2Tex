// The sample fields that come straight from a result's probe record (test/speed/README.md), apart
// from bench.ts so that a test can read them from a made-up result. The probe's names are the engine host's and the
// worker's (speedProbe.ts); a field the probe did not report stays absent, never a number that looks like a measurement.

import type { AfterTex, Sample } from './samples';

type Probe = Record<string, number> | undefined;
const num = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The start's parts of the job's worker (fix 1i): the thread's boot, the mount, the header copy. */
export function startParts(workerBootMs: number | undefined, probe: Probe): Pick<Sample, 'workerBootMs' | 'prepMountFilesMs' | 'prepHeaderCopyMs'> {
  return {
    ...(num(workerBootMs) ? { workerBootMs } : {}),
    ...(num(probe?.mountFilesMs) ? { prepMountFilesMs: probe.mountFilesMs } : {}),
    ...(num(probe?.headerCopyMs) ? { prepHeaderCopyMs: probe.headerCopyMs } : {}),
  };
}

/** The five parts after an XeLaTeX job's last TeX pass (fix 1l), or nothing when the worker did not report them. */
export function afterTexOf(probe: Probe): { afterTex?: AfterTex } {
  const k = ['xdvRestoreBeforeMs', 'xdvStartupMs', 'xdvRunMs', 'xdvRunCpuMs', 'xdvRestoreAfterMs', 'xdvReadPdfMs'] as const;
  if (!probe || !k.every((name) => num(probe[name]))) {
    return {};
  }
  return {
    afterTex: {
      restoreBeforeMs: probe.xdvRestoreBeforeMs,
      startupMs: probe.xdvStartupMs,
      runMs: probe.xdvRunMs,
      runCpuMs: probe.xdvRunCpuMs,
      restoreAfterMs: probe.xdvRestoreAfterMs,
      readPdfMs: probe.xdvReadPdfMs,
    },
  };
}

/**
 * The cancelled preamble check's worker (core.ts, deferCheckEnd): whether this compile cancelled one, how long ago by the
 * result, whether the worker had stopped by the result (it said so, finished its step, or was terminated at the bound),
 * how long the stop took after the cancel (only when the stop unwound its run), whether its step had ended by itself
 * before the stop reached TeX, whether the bound passed so that it was terminated at once, and how long the previous
 * cancelled check's worker took to exit after its release. A field the host did not report stays absent.
 */
export function checkEndOf(probe: Probe): Pick<Sample, 'checkCancelled' | 'checkCancelledMs' | 'checkStoppedAtResult' | 'checkStopAckMs' | 'checkStepEnded' | 'checkStopFellBack' | 'prevCheckExitMs'> {
  const flag = (v: unknown): boolean | undefined => (v === 0 || v === 1 ? v === 1 : undefined);
  const stopped = flag(probe?.checkStoppedAtResult);
  const stepEnded = flag(probe?.checkStepEnded);
  return {
    ...(probe?.checkCancelled === 1 ? { checkCancelled: true } : {}),
    ...(num(probe?.checkCancelledMs) ? { checkCancelledMs: probe.checkCancelledMs } : {}),
    ...(stopped !== undefined ? { checkStoppedAtResult: stopped } : {}),
    ...(num(probe?.checkStopAckMs) ? { checkStopAckMs: probe.checkStopAckMs } : {}),
    ...(stepEnded !== undefined ? { checkStepEnded: stepEnded } : {}),
    ...(probe?.checkStopFellBack === 1 ? { checkStopFellBack: true } : {}),
    ...(num(probe?.prevCheckExitMs) ? { prevCheckExitMs: probe.prevCheckExitMs } : {}),
  };
}
