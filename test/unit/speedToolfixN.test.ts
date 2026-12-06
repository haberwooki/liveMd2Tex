// Measuring-tool fixes that belong to the next-pass-early branch (test/speed/README.md): the
// wait for a worker and the TeX time of a pass woken in an early run, and, in N's rows, a ready standby before a
// timed alternate, cold or save compile, beside the wait for the early run to be idle.

import * as assert from 'node:assert/strict';
import { parseBenchArgs } from '../speed/benchArgs';
import { hiddenWaitMs, reachToSubtract, texMsOf } from '../speed/hiddenWait';
import { waitForStandby, witnessOf, witnessProblems, type WaitHost } from '../speed/standby';
import type { Run, RunMachine, Sample } from '../speed/samples';

describe('the wait for a worker on a pass woken in an early run', () => {
  it('takes the early run\'s reach out of the TeX time only when the pass was woken in it', () => {
    assert.equal(reachToSubtract({ used: true }, { earlyReachMs: 310.5 }), 310.5);
    assert.equal(reachToSubtract({ used: false }, { earlyReachMs: 310.5 }), 0, 'a pass that ran in the standby has no preamble run in its steps');
    assert.equal(reachToSubtract(undefined, { earlyReachMs: 310.5 }), 0);
    assert.equal(reachToSubtract({ used: true }, {}), 0);
    assert.equal(reachToSubtract({ used: true }, { earlyReachMs: NaN }), 0);
  });

  it('gives a wait of a few ms for a woken pass, not minus the reach', () => {
    // A woken pass: the step counts the 310 ms preamble run and the 150 ms of TeX after the wake. Total 465 ms.
    const input = { totalMs: 465, steps: [{ ms: 460, restoreMs: 4 }], mountProjectMs: 1, resultMs: 2 };
    assert.equal(hiddenWaitMs({ ...input, reachMs: 0 }), -2, 'before the fix: the step total is too long');
    assert.equal(hiddenWaitMs({ ...input, reachMs: 310 }), 308, 'the preamble run is taken out of the TeX time (the rest is the wait for the hand-over)');
  });

  it('is unchanged for a pass that ran in a worker', () => {
    assert.equal(hiddenWaitMs({ totalMs: 200, steps: [{ ms: 150, restoreMs: 10 }, { ms: 20 }], mountProjectMs: 5, resultMs: 3, reachMs: 0 }), 12);
  });

  it('gives a quick pass\'s TeX time without the early run\'s preamble', () => {
    assert.equal(texMsOf([{ ms: 100 }, { ms: 360 }], 310), 150);
    assert.equal(texMsOf([{ ms: 100 }], 0), 100);
  });
});

describe('a ready standby before each timed alternate, cold or save compile, in the next-pass rows', () => {
  const host = (name: string, clock: { t: number }, readyAfter: number): WaitHost => ({ name, memory: async () => ({ standby: clock.t >= readyAfter ? 'ready' : 'preparing' }) });

  it('waits for both hosts\' standbys, outside the timing, and fails loudly at the limit', async () => {
    const clock = { t: 0 };
    const waited = await waitForStandby([host('A', clock, 30), host('B', clock, 120)], 5000, 10, async (ms) => void (clock.t += ms), () => clock.t);
    assert.equal(waited, 120);
    const stuck = { t: 0 };
    await assert.rejects(waitForStandby([host('A', stuck, 1e9)], 100, 10, async (ms) => void (stuck.t += ms), () => stuck.t), /no ready standby after 100 ms \(A preparing\)/);
  });

  it('is on by default for 5 s, and the options change it', () => {
    assert.equal(parseBenchArgs([]).standbyWaitMs, 5000);
    assert.equal(parseBenchArgs(['--no-standby-wait']).standbyWaitMs, 0);
    assert.equal(parseBenchArgs(['--standby-wait', '800']).standbyWaitMs, 800);
    assert.equal(parseBenchArgs(['--prepare-next']).idleWait, true, 'the wait for the early run to be idle stays');
  });

  it('reads the witness, and a compile run in an early run is a clean "no early standby"', () => {
    assert.deepEqual(witnessOf({ standbyEarly: 0, standbyOrder: 1, standbyAtArrival: 2 }), { standbyEarly: false, standbyOrder: 'start', standbyAtArrival: 'ready' });
    const run: Run = { label: 'x', machine: {} as RunMachine, hostStarts: [], samples: [{ doc: 'article', mode: 'quick', rep: 0, variant: 'B', standbyEarly: false } as Sample] };
    assert.deepEqual(witnessProblems(run), { faults: [], failures: [] });
    assert.match(witnessProblems({ ...run, samples: [{ ...run.samples[0], standbyEarly: undefined }] }).faults[0], /no standbyEarly field/);
  });
});
