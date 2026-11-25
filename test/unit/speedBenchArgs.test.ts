// The benchmark's options and start-load report (test/speed/benchArgs.ts; test/speed/README.md):
// a flag as a value where one is due, and a clear stop on anything missing, wrong or unknown.

import * as assert from 'node:assert/strict';
import { parseBenchArgs, parseStartLoad } from '../speed/benchArgs';
import { cancelAfter, sleep } from '../speed/common';

describe('speed benchmark options (benchArgs.ts)', () => {
  it('takes a flag as the value of --host-arg and --ab-host, repeatedly', () => {
    const a = parseBenchArgs(['--host-arg', '--cpu-prof', '--host-arg', '--cpu-prof-dir=x', '--ab-host', '--no-liftoff']);
    assert.deepEqual(a.hostArgs, ['--cpu-prof', '--cpu-prof-dir=x']);
    assert.deepEqual(a.abHost, ['--no-liftoff']);
    assert.equal(a.abHostGiven, true);
    const none = parseBenchArgs(['--ab-host', 'none']);
    assert.deepEqual(none.abHost, []);
    assert.equal(none.abHostGiven, true);
    assert.equal(parseBenchArgs([]).abHostGiven, false);
  });

  it('keeps PDFs only when --keep-pdfs names a folder', () => {
    assert.equal(parseBenchArgs([]).keepPdfs, null);
    assert.match(parseBenchArgs(['--keep-pdfs', 'x']).keepPdfs ?? '', /x$/);
    assert.throws(() => parseBenchArgs(['--keep-pdfs']), /--keep-pdfs needs a value/);
  });

  it('stops on a missing value, or another option where a plain value is due', () => {
    assert.throws(() => parseBenchArgs(['--host-arg']), /--host-arg needs a value/);
    assert.throws(() => parseBenchArgs(['--label', '--quick', '3']), /--label needs a value/);
    assert.throws(() => parseBenchArgs(['--quick']), /--quick needs a value/);
    assert.throws(() => parseBenchArgs(['--data', '']), /--data needs a value/);
  });

  it('stops on a count that is not a whole number of at least 1, and on numbers out of range', () => {
    assert.throws(() => parseBenchArgs(['--quick', 'abc']), /--quick needs a whole number/);
    assert.throws(() => parseBenchArgs(['--quick', '0']), /--quick needs a whole number from 1/);
    assert.throws(() => parseBenchArgs(['--cold', '-3']), /--cold needs a whole number/);
    assert.throws(() => parseBenchArgs(['--save', '2.5']), /--save needs a whole number/);
    assert.throws(() => parseBenchArgs(['--max-busy', '140']), /--max-busy needs a number from 0 to 100/);
    assert.throws(() => parseBenchArgs(['--retries', '-1']), /--retries needs a whole number/);
    assert.throws(() => parseBenchArgs(['--restart-every', '0']), /--restart-every needs a whole number from 1/);
    const a = parseBenchArgs(['--quick', '16', '--pause', '0', '--retries', '1', '--min-free-mb', '1000', '--restart-every', '4']);
    assert.equal(a.reps.quick, 16);
    assert.equal(a.pauseMs, 0);
    assert.equal(a.retries, 1);
    assert.equal(a.restartEvery, 4);
  });

  it('restarts two hosts every 4 pairs and needs 3,000 MB free at the start by default', () => {
    const d = parseBenchArgs([]);
    assert.equal(d.restartEvery, 4);
    assert.equal(d.minStartFreeMB, 3000);
    assert.equal(parseBenchArgs(['--restart-every', '8', '--min-start-free-mb', '2000']).restartEvery, 8);
    assert.equal(parseBenchArgs(['--min-start-free-mb', '2000']).minStartFreeMB, 2000);
    assert.throws(() => parseBenchArgs(['--min-start-free-mb', 'lots']), /--min-start-free-mb needs a number/);
  });

  it('stops on an unknown mode, an unknown option and a malformed --ab-env', () => {
    assert.throws(() => parseBenchArgs(['--modes', 'quick,fast']), /unknown mode fast/);
    assert.throws(() => parseBenchArgs(['--quik', '3']), /unknown argument --quik/);
    assert.throws(() => parseBenchArgs(['--ab-env', 'LIVEMD2TEX_SPEED_PROBE']), /--ab-env needs KEY=VALUE/);
    assert.deepEqual(parseBenchArgs(['--ab-env', 'A=b=c']).abEnv, { A: 'b=c' });
  });

  it('the follow row (a quick pass right after a cancelled one): its count and the cancel delay', () => {
    const a = parseBenchArgs(['--modes', 'follow', '--follow', '16', '--follow-cancel', '250']);
    assert.deepEqual(a.modes, ['follow']);
    assert.equal(a.reps.follow, 16);
    assert.equal(a.followCancelMs, 250);
    assert.equal(parseBenchArgs([]).followCancelMs, 400);
    assert.throws(() => parseBenchArgs(['--follow', '0']), /--follow needs a whole number from 1/);
    assert.throws(() => parseBenchArgs(['--follow-cancel', '-1']), /--follow-cancel needs a number from 0/);
  });

  it('the next quick pass started early: --prepare-next, and the alternate row with its count', () => {
    assert.equal(parseBenchArgs([]).prepareNext, false);
    const a = parseBenchArgs(['--prepare-next', '--modes', 'quick,alternate', '--alternate', '16', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on']);
    assert.equal(a.prepareNext, true);
    assert.deepEqual(a.modes, ['quick', 'alternate']);
    assert.equal(a.reps.alternate, 16);
    assert.deepEqual(a.abEnv, { LIVEMD2TEX_SPEED_EARLY: 'on' });
    assert.throws(() => parseBenchArgs(['--alternate', '0']), /--alternate needs a whole number from 1/);
    assert.equal(a.idleWait, true);
    assert.equal(parseBenchArgs(['--prepare-next', '--no-idle-wait']).idleWait, false);
    assert.throws(() => parseBenchArgs(['--prepare-next', '--ab', '{}']), /--prepare-next pairs in two hosts only/);
    assert.throws(() => parseBenchArgs(['--no-idle-wait']), /--no-idle-wait goes with --prepare-next/);
  });

  it("the preamble format: --ab '{\"preamble\":\"on\"}' in one host, with an epoch of the run's day and the untimed passes on both sides", () => {
    const a = parseBenchArgs([]);
    assert.equal(a.epoch, 'fixed');
    assert.equal(a.preamble, false);
    assert.equal(a.preamblePasses, false);
    const p = parseBenchArgs(['--ab', '{"preamble":"on"}', '--epoch', 'auto', '--preamble-passes']);
    assert.equal(p.preamble, true);
    assert.equal(p.epoch, 'auto');
    assert.equal(p.preamblePasses, true);
    // The calibration: the same epoch and the same untimed passes, no switch.
    const cal = parseBenchArgs(['--ab', '{}', '--epoch', 'auto', '--preamble-passes']);
    assert.equal(cal.preamble, false);
    assert.equal(cal.epoch, 'auto');
    assert.equal(cal.preamblePasses, true);
    assert.throws(() => parseBenchArgs(['--ab', '{"preamble":"on"}', '--preamble-passes']), /needs --epoch auto/);
    assert.throws(() => parseBenchArgs(['--ab', '{"preamble":"on"}', '--epoch', 'auto']), /needs --preamble-passes/);
    assert.throws(() => parseBenchArgs(['--preamble-passes', '--prepare-next', '--ab-env', 'LIVEMD2TEX_SPEED_EARLY=on']), /goes without --prepare-next/);
    assert.throws(() => parseBenchArgs(['--ab', '{"preamble":"on"}', '--epoch', 'auto', '--preamble-passes', '--ab-env', 'X=1']), /timed in one host/);
    assert.throws(() => parseBenchArgs(['--ab', 'not json']), /--ab needs a JSON object/);
  });
});

describe('speed benchmark start load (parseStartLoad)', () => {
  it('reads the three fields and leaves out a value the script could not read', () => {
    assert.equal(parseStartLoad(undefined), undefined);
    assert.deepEqual(parseStartLoad('{"wslLoad":0.4,"windowsCpuPct":12,"power":"mains"}'), { wslLoad: 0.4, windowsCpuPct: 12, power: 'mains' });
    // A calling script writes null when it could not read WSL's load; compare.js then says it was not reported.
    assert.deepEqual(parseStartLoad('{"wslLoad":null,"windowsCpuPct":12,"power":"mains"}'), { windowsCpuPct: 12, power: 'mains' });
  });

  it('stops on a field of the wrong type, an unknown field, or text that is not a JSON object', () => {
    assert.throws(() => parseStartLoad('{"wslLoad":"1.4"}'), /wslLoad must be a number/);
    assert.throws(() => parseStartLoad('{"windowsCpuPct":-5}'), /windowsCpuPct must be a number/);
    assert.throws(() => parseStartLoad('{"power":1}'), /power must be text/);
    assert.throws(() => parseStartLoad('{"wsl":0.4}'), /unknown field wsl/);
    assert.throws(() => parseStartLoad('[0.4]'), /must be a JSON object/);
    assert.throws(() => parseStartLoad('wsl 0.4'), /is not JSON/);
  });

  it("the follow row's untimed pass: one that ends sooner is not waited out, and only one still running is cancelled", async () => {
    let cancels = 0;
    const cancel = async () => {
      cancels++;
    };
    // Ends after 20 ms, with a 400 ms limit: no cancel, and back long before 400 ms.
    let t0 = Date.now();
    assert.equal(await cancelAfter(sleep(20), 400, cancel), false);
    assert.ok(Date.now() - t0 < 300, `waited ${Date.now() - t0} ms for a pass that ended after 20 ms`);
    assert.equal(cancels, 0);
    // A failed pass counts as ended too.
    assert.equal(await cancelAfter(Promise.reject(new Error('cancelled')), 400, cancel), false);
    assert.equal(cancels, 0);
    // Still running at the limit: cancelled, and waited for until it settles.
    let finish: () => void = () => undefined;
    const running = new Promise<void>((r) => (finish = r));
    let settledAfterCancel = false;
    t0 = Date.now();
    assert.equal(
      await cancelAfter(running, 50, async () => {
        cancels++;
        setTimeout(() => {
          settledAfterCancel = true;
          finish();
        }, 10);
      }),
      true,
    );
    assert.ok(Date.now() - t0 >= 45, 'cancelled before the limit');
    assert.equal(cancels, 1);
    assert.equal(settledAfterCancel, true);
  });
});

describe('the options of a ledger run (benchArgs.ts: --blocks, --journal, --stop-file, --carry, --shard)', () => {
  it('reads a block range, the journal, the stop file, the carry file and the shard', () => {
    const a = parseBenchArgs(['--blocks', '2-3', '--journal', 'j.jsonl', '--stop-file', 'STOP', '--carry', 'c.json', '--shard', 'n-full.cal.g0.x', '--gen', '1', '--cells', 'a,b']);
    assert.deepEqual(a.blocks, [2, 3]);
    assert.match(a.journal ?? '', /j\.jsonl$/);
    assert.match(a.stopFile ?? '', /STOP$/);
    assert.match(a.carry ?? '', /c\.json$/);
    assert.equal(a.shard, 'n-full.cal.g0.x');
    assert.equal(a.gen, 1);
    assert.deepEqual(a.cells, ['a', 'b']);
    assert.equal(parseBenchArgs([]).blocks, null);
  });

  it('stops on a block range that is not FROM-TO, on one with no journal, on the rows that carry no state, and on --carry without --blocks', () => {
    assert.throws(() => parseBenchArgs(['--blocks', '3', '--journal', 'j']), /--blocks needs FROM-TO/);
    assert.throws(() => parseBenchArgs(['--blocks', '3-1', '--journal', 'j']), /--blocks needs FROM-TO/);
    assert.throws(() => parseBenchArgs(['--blocks', '0-1']), /--blocks needs --journal/);
    assert.throws(() => parseBenchArgs(['--blocks', '0-1', '--journal', 'j', '--modes', 'fresh']), /--blocks does not take the fresh row/);
    assert.throws(() => parseBenchArgs(['--blocks', '0-1', '--journal', 'j', '--modes', 'cold,follow']), /does not take the follow row/);
    assert.throws(() => parseBenchArgs(['--carry', 'c.json']), /--carry goes with --blocks/);
    assert.throws(() => parseBenchArgs(['--shard', 'x']), /--shard goes with --journal/);
  });
});
