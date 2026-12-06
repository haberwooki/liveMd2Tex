// The second window's queue plan (test/speed/queuePlan.ts): every judged run has its calibration before it, a
// calibration and its test share one epoch, the base's own bench options parse, and the two sittings split the list
// without a gap.

import * as assert from 'node:assert/strict';
import { parseBenchArgs } from '../speed/benchArgs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { benchReadsEpoch, windowTwoPlan, windowTwoSteps } from '../speed/queuePlan';

const o = { base: '/w/base', n: '/w/n', p: '/w/p', out: '../speed_runs/window2', epoch: '1793793600' };

describe('the second window\'s queue plan', () => {
  const steps = windowTwoSteps(o);
  const byName = new Map(steps.map((s) => [s.name, s]));

  it('puts the measures first, then N, then P, then the sessions, and the end steps last', () => {
    const order = steps.map((s) => s.name);
    assert.deepEqual(order.slice(0, 4), ['m0', 'm1a', 'm1b', 'm1c']);
    assert.ok(order.indexOf('n-quick') < order.indexOf('p-full'), 'N comes before P: P contains N');
    assert.ok(order.indexOf('p-quick') < order.indexOf('s-off'));
    assert.ok(steps.slice(-6).every((s) => s.kind === 'end'));
  });

  it('gives every judged run a calibration step before it, in the same worktree', () => {
    const judged = steps.filter((s) => s.kind === 'judged');
    assert.deepEqual(judged.map((s) => s.name), ['n-quick', 'n-full', 'p-full', 'p-quick']);
    for (const j of judged) {
      const cal = byName.get(j.calibration ?? '');
      assert.equal(cal?.kind, 'calibration', `${j.name} names no calibration`);
      assert.ok(steps.indexOf(cal as never) < steps.indexOf(j));
      assert.equal(cal?.cwd, j.cwd);
      assert.ok(j.judge?.includes('{cal}'), `${j.name} does not hand compare.js its calibration`);
      assert.equal(j.witness, true, `${j.name} reads the witness before it is judged`);
    }
  });

  it('judges N\'s quick run on its aimed rows, the full runs as guards only, and P\'s quick run with the output rule', () => {
    assert.deepEqual(byName.get('n-quick')?.judge?.slice(0, 2), ['--aim', 'md:quick,article:quick,bib:quick,beamer:quick,xefonts:quick,long:quick']);
    assert.equal(byName.get('n-full')?.judge?.[0], '--guards');
    assert.equal(byName.get('p-full')?.judge?.[0], '--guards');
    assert.ok(byName.get('p-quick')?.judge?.includes('--preamble-outputs'));
  });

  it('gives a calibration and its test one epoch', () => {
    for (const [cal, test] of [['n-cal-quick', 'n-quick'], ['n-cal-full', 'n-full'], ['p-cal-full', 'p-full'], ['p-cal-quick', 'p-quick']]) {
      const epochOf = (name: string) => {
        const cmd = byName.get(name)?.cmd ?? [];
        return cmd[cmd.indexOf('--epoch') + 1];
      };
      assert.equal(epochOf(cal), '1793793600');
      assert.equal(epochOf(cal), epochOf(test));
    }
  });

  it('runs the measures on the old order for A, and the standby start for B', () => {
    for (const name of ['m1a', 'm1b', 'm1c']) {
      assert.equal(byName.get(name)?.env?.LIVEMD2TEX_SPEED_STANDBY, 'settle');
      assert.ok(byName.get(name)?.cmd.includes('LIVEMD2TEX_SPEED_STANDBY=start'));
    }
    assert.ok(byName.get('m0')?.cmd.includes('none'), 'm0 is an A/A');
  });

  it('writes bench options the benchmark reads (the base\'s steps, which the base can parse)', () => {
    for (const name of ['m0', 'm1a']) {
      const cmd = byName.get(name)?.cmd ?? [];
      const args = cmd.slice(cmd.indexOf('--out') + 2);
      const parsed = parseBenchArgs(args);
      assert.equal(parsed.epoch, '1793793600');
      assert.equal(parsed.restartEvery, 4);
      assert.deepEqual(parsed.docs, ['article', 'bib']);
      assert.equal(parsed.reps.quick, 16);
    }
  });

  it('splits into two sittings without a gap or an overlap', () => {
    const one = windowTwoSteps({ ...o, sitting: 1 }).map((s) => s.name);
    const two = windowTwoSteps({ ...o, sitting: 2 }).map((s) => s.name);
    assert.deepEqual([...one, ...two].sort(), steps.map((s) => s.name).sort());
    assert.ok(one.includes('n-full') && !one.includes('p-full'));
    assert.ok(two.includes('s-off') && two.includes('end-unit-p'));
  });

  it('takes pairs from the option, so that a dry run can use one', () => {
    const tiny = windowTwoSteps({ ...o, pairs: 1 });
    const cmd = tiny.find((s) => s.name === 'm0')?.cmd ?? [];
    assert.equal(cmd[cmd.indexOf('--quick') + 1], '1');
  });
});

describe('the second window\'s queue plan: the epoch, the images and the benches', () => {
  it('carries the epoch in the plan, so the queue can refuse another date', () => {
    assert.equal(windowTwoPlan(o).epoch, o.epoch);
  });

  it('pins each worktree\'s data image on its steps, and leaves the end steps unchecked', () => {
    const steps = windowTwoSteps({ ...o, data: { n: 'c3c3', p: 'd4d4' } });
    assert.ok(steps.filter((s) => s.cwd === o.n && s.kind !== 'end').every((s) => s.expectData === 'c3c3'));
    assert.ok(steps.filter((s) => s.cwd === o.p && s.kind !== 'end').every((s) => s.expectData === 'd4d4'));
    assert.ok(steps.filter((s) => s.cwd === o.base).every((s) => s.expectData === undefined));
    assert.ok(steps.filter((s) => s.kind === 'end').every((s) => s.expectData === undefined));
  });

  it('knows whether a worktree\'s built bench reads --epoch (N\'s and P\'s do only after the rebase)', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'plan-bench-'));
    try {
      assert.equal(benchReadsEpoch(dir), false, 'no build');
      mkdirSync(path.join(dir, 'out', 'test', 'speed'), { recursive: true });
      writeFileSync(path.join(dir, 'out', 'test', 'speed', 'benchArgs.js'), "case '--tex-clock': break;");
      assert.equal(benchReadsEpoch(dir), false, 'P before the rebase');
      writeFileSync(path.join(dir, 'out', 'test', 'speed', 'benchArgs.js'), "case '--epoch': break;");
      assert.equal(benchReadsEpoch(dir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
