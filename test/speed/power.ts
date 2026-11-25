// The power watcher of the speed tools (test/speed/README.md): Windows' battery status once at the
// start, about every 30 s from one PowerShell process, and once at the end. A run on battery is refused at its start
// and stops at the first reading that is not mains (fix 1g); the watcher ends with its parent, also when the parent
// is killed from outside. bench.ts and the live-session test use it.

import { execFileSync, spawn } from 'node:child_process';
import type { PowerMode, PowerReading } from './samples';

/** Win32_Battery's BatteryStatus, or "none" on a machine without a battery. */
export const POWER_QUERY = '$b = Get-CimInstance Win32_Battery; if ($b) { $b.BatteryStatus } else { "none" }';

/** A reading's status: a number, null (the machine reports no battery), or -1 (it could not be read: not mains). */
export function parsePowerReading(text: string): number | null {
  const s = text.trim();
  return s === 'none' ? null : /^\d+$/.test(s) ? Number(s) : -1;
}

/** Mains is status 2; a machine without a battery (null) is on mains power. */
export const isMains = (status: number | null): boolean => status === null || status === 2;

/**
 * The watcher's PowerShell loop. It reads the status every 30 s and ends when the process `parentPid` is gone: on
 * Windows a child does not end with its parent, and a parent killed from outside never reaches its own exit handler
 * (14 orphaned watchers piled up in the first window).
 */
export function watcherScript(parentPid: number): string {
  return `while (Get-Process -Id ${Math.trunc(parentPid)} -ErrorAction SilentlyContinue) { ${POWER_QUERY}; Start-Sleep -Seconds 30 }`;
}

/** Why a run may not start on the power it sees, or null. */
export function startProblem(first: number | null): string | null {
  return isMains(first) ? null : `the machine is on battery (status ${first}): plug it in and start again`;
}

/** Why a run must stop, given a reading taken during it, or null. */
export function stopProblem(status: number | null): string | null {
  return isMains(status) ? null : `the machine went off mains power (status ${status}) during the run`;
}

export interface PowerWatcher {
  first(): number | null;
  /** A reading taken now (kept with the others; a reading that is not mains stops the run, as a watcher's does). */
  reading(): PowerReading;
  /** Every reading so far, in order (a copy). */
  readings(): PowerReading[];
  stop(): { readings: PowerReading[] };
}

/**
 * The active Windows power plan and the CPU's current and top clock (null for what cannot be read, and off Windows):
 * a calibration is pooled with another only when the plan and the top clock match (shards.ts). One PowerShell call.
 */
export function readPowerMode(platform: string = process.platform, run: (script: string) => string = (script) => execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 30000, windowsHide: true })): PowerMode {
  if (platform !== 'win32') {
    return { plan: null, currentMHz: null, maxMHz: null };
  }
  try {
    const out = run('$p = Get-CimInstance Win32_Processor | Select-Object -First 1; "$($p.CurrentClockSpeed) $($p.MaxClockSpeed)"; (powercfg /getactivescheme)');
    return parsePowerMode(out);
  } catch {
    return { plan: null, currentMHz: null, maxMHz: null };
  }
}

/** The text readPowerMode's script prints: "CURRENT MAX" on the first line, powercfg's active-scheme line after it. */
export function parsePowerMode(text: string): PowerMode {
  const [clock = '', ...rest] = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const nums = /^(\d+)\s+(\d+)$/.exec(clock);
  const [cur, max] = nums ? [Number(nums[1]), Number(nums[2])] : [NaN, NaN];
  const scheme = /\(([^)]+)\)\s*$/.exec(rest.join(' '));
  return { plan: scheme ? scheme[1] : null, currentMHz: Number.isFinite(cur) ? cur : null, maxMHz: Number.isFinite(max) ? max : null };
}

/**
 * The watcher, on Windows. `onNotMains` is called with the problem at the first reading that is not mains (the
 * caller stops the run); a start on battery throws. Elsewhere there is no watcher and this returns null.
 */
export function startPowerWatcher(onNotMains: (problem: string) => void, platform: string = process.platform): PowerWatcher | null {
  if (platform !== 'win32') {
    return null;
  }
  const once = (): PowerReading => {
    let out: string;
    try {
      out = execFileSync('powershell', ['-NoProfile', '-Command', POWER_QUERY], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    } catch {
      // A reading that cannot be taken counts as not mains (-1).
      out = '';
    }
    return { at: new Date().toISOString(), status: parsePowerReading(out) };
  };
  const readings: PowerReading[] = [once()];
  const refused = startProblem(readings[0].status);
  if (refused) {
    throw new Error(refused);
  }
  let stopped = false;
  const watch = (status: number | null) => {
    const problem = stopProblem(status);
    if (problem && !stopped) {
      stopped = true;
      onNotMains(problem);
    }
  };
  const watcher = spawn('powershell', ['-NoProfile', '-Command', watcherScript(process.pid)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  let buffered = '';
  // The watcher also ends with this process whatever ends it (a run that throws never reaches stop()), and, by its
  // own check of the parent, when this process is killed.
  process.on('exit', () => watcher.kill());
  watcher.stdout.setEncoding('utf8');
  watcher.stdout.on('data', (d: string) => {
    buffered += d;
    for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
      const line = buffered.slice(0, i);
      buffered = buffered.slice(i + 1);
      if (line.trim() !== '') {
        const status = parsePowerReading(line);
        readings.push({ at: new Date().toISOString(), status });
        watch(status);
      }
    }
  });
  return {
    first: () => readings[0].status,
    reading: () => {
      const r = once();
      readings.push(r);
      watch(r.status);
      return r;
    },
    readings: () => [...readings],
    stop: () => {
      watcher.kill();
      readings.push(once());
      return { readings };
    },
  };
}
