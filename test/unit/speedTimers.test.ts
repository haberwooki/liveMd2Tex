// The timers table of a result file (test/speed/timers.ts).

import * as assert from 'node:assert/strict';
import type { Run, RunMachine, Sample } from '../speed/samples';
import { timersTable } from '../speed/timers';

describe('the timers table', () => {
  const s = (variant: 'A' | 'B', over: Partial<Sample>): Sample => ({ doc: 'xefonts', mode: 'follow', rep: 0, variant, serviceMs: 900, hiddenWaitMs: 120, ...over }) as Sample;
  const run: Run = {
    label: 't',
    machine: {} as RunMachine,
    hostStarts: [],
    samples: [
      s('A', { standbyEarly: false, hiddenWaitMs: 124, untimed: { startedAt: 1, endedAt: 2, ms: 400, cancelled: true } }),
      s('A', { rep: 1, standbyEarly: false, hiddenWaitMs: 126, untimed: { startedAt: 1, endedAt: 2, ms: 410, cancelled: true } }),
      s('B', { standbyEarly: true, hiddenWaitMs: 30, afterTex: { restoreBeforeMs: 18, startupMs: 10, runMs: 20, runCpuMs: 15, restoreAfterMs: 0, readPdfMs: 2 } }),
      s('B', { rep: 1, standbyEarly: true, hiddenWaitMs: 32, afterTex: { restoreBeforeMs: 20, startupMs: 12, runMs: 20, runCpuMs: 17, restoreAfterMs: 0, readPdfMs: 2 } }),
    ],
  };

  it('prints each row with A / B medians, the early starts of the next standby, and the untimed pass', () => {
    const text = timersTable(run).join('\n');
    assert.match(text, /\| xefonts:follow \| 2 \/ 2 \| 900 \/ 900 \| 125 \/ 31 \| - \/ - \| 0 \/ 2 \|/);
    assert.match(text, /\| xefonts:follow \| A \| 405 \| 2 of 2 \|/);
  });

  it('prints the parts after the last TeX pass with their share of the compile', () => {
    const text = timersTable(run).join('\n');
    assert.match(text, /\| xefonts:follow \| B \| 19 \| 11 \| 20 \| 16 \| 0 \| 2 \| 52 \| 5\.8 % \|/);
    assert.doesNotMatch(text, /\| xefonts:follow \| A \| 1/, 'side A has no parts after the last pass here');
  });

  it('shows a question mark when a sample has no witness', () => {
    const text = timersTable({ ...run, samples: [s('A', {})] }).join('\n');
    assert.match(text, /\| \? \|/);
  });
});

describe('the timers table: peak memory and N\'s early run', () => {
  const s = (variant: 'A' | 'B', over: Partial<Sample>): Sample => ({ doc: 'article', mode: 'quick', rep: 0, variant, serviceMs: 180, ...over }) as Sample;
  const MiB = 1048576;

  it('prints the host\'s peak memory per document and side, and B - A', () => {
    const run: Run = { label: 't', machine: {} as RunMachine, hostStarts: [], samples: [s('A', {}), s('B', {})], memory: { article: { A: { maxRss: 500 * MiB }, B: { maxRss: 652 * MiB } }, bib: { A: { maxRss: 400 * MiB }, B: null } } };
    const text = timersTable(run).join('\n');
    assert.match(text, /\| article \| 500 \| 652 \| 152 \|/);
    assert.match(text, /\| bib \| 400 \| - \| - \|/);
  });

  it('prints N\'s early-run timers, its used share and the reasons, only for a file that has them', () => {
    const run: Run = {
      label: 't',
      machine: {} as RunMachine,
      hostStarts: [],
      samples: [
        s('A', {}),
        s('B', { earlyUsed: true, earlyReachMs: 30, earlyJoinMs: 10, earlyWakeMs: 4 } as Partial<Sample>),
        s('B', { rep: 1, earlyUsed: false, earlyReason: 'text changed', earlyReachMs: 50, earlyJoinMs: 20, earlyWakeMs: 6 } as Partial<Sample>),
      ],
    };
    const text = timersTable(run).join('\n');
    assert.match(text, /\| article:quick \| B \| 2 \| 1 of 2 \(50 %\) \| text changed 1 \| 40 \| 15 \| 5 \|/);
    assert.doesNotMatch(timersTable({ ...run, samples: [s('A', {})] }).join('\n'), /early run/);
  });
});
