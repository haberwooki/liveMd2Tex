// The rerun-policy simulation (test/speed/simulate.ts) on synthetic A/A files: it finds nothing in a correct change and
// everything in a large slowdown, gives the same numbers for the same seed, and the failed-rows rerun never reverts
// where the whole rerun would not (its second look is a subset of the first).

import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { judgmentPlans } from '../speed/ledgerPlan';
import { recover } from '../speed/journal';
import { journalPath, shardId } from '../speed/shards';
import { blocksByRow, SCENARIOS, simulate } from '../speed/simulate';
import { writeFakeShard } from './ledgerFixture';

describe('the rerun simulation (simulate.ts)', () => {
  it('reads the blocks of stored A/A runs by row, draws a test and a calibration, and counts the reverts of both policies', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sim-'));
    try {
      const j = judgmentPlans({})['n-full'];
      const runs = [1, 2].map((seed) => {
        const id = shardId('n-full', 'cal', seed, new Date(Date.UTC(2026, 10, 15, 9, seed)));
        writeFakeShard({ ledger: dir, id, judgment: 'n-full', j, role: 'cal', docs: ['article', 'bib', 'md'], modes: ['cold', 'save'], blocks: [0, 3], start: Date.UTC(2026, 10, 15, 9, seed), seed, noise: 0.01 });
        return recover(journalPath(dir, id))!;
      });
      const pool = blocksByRow(runs);
      const rows = [...pool.keys()];
      assert.equal(rows.length, 6);
      assert.ok([...pool.values()].every((b) => b.length === 8));
      const sc = SCENARIOS(rows);
      const none = simulate(runs[0], pool, rows, sc[0], 40, 7);
      assert.ok(none.rows <= 0.1 && none.whole <= 0.1, JSON.stringify(none));
      const big = simulate(runs[0], pool, rows, { name: '20 %', slow: (row) => (row === 'article:save' ? 0.2 : 0) }, 20, 7);
      assert.equal(big.firstFail, 1);
      assert.equal(big.whole, 1);
      assert.equal(big.rows, 1);
      const again = simulate(runs[0], pool, rows, sc[0], 40, 7);
      assert.deepEqual(again, none, 'the same seed gives the same numbers');
      // an in-between slowdown: the second look of the failed-rows policy is a subset of the first, so it never reverts more than the first run failed
      const mid = simulate(runs[0], pool, rows, { name: '2 %', slow: () => 0.02 }, 40, 3);
      assert.ok(mid.rows <= mid.firstFail && mid.whole <= mid.firstFail);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
