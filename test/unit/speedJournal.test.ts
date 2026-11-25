// The pieces of the journal and the power reading that need no engine (test/speed/journal.ts, power.ts).

import * as assert from 'node:assert/strict';
import { deserializeState, serializeState } from '../speed/journal';
import { parsePowerMode, readPowerMode } from '../speed/power';

describe('the journal\'s carried state and the power mode', () => {
  it('a document\'s carried state goes through the journal unchanged, bytes included', () => {
    const state = { aux: [{ path: 'main.aux', data: new Uint8Array([0, 1, 2, 250, 255]) }], bibFingerprints: { 'a.bib': 'abc' }, bibtexPending: true };
    const back = deserializeState(JSON.parse(JSON.stringify(serializeState(state))));
    assert.deepEqual(back, state);
    assert.equal(serializeState(undefined), null);
    assert.equal(deserializeState(null), undefined);
  });

  it('reads the power plan and the CPU clock from what the script prints, and gives nulls where it cannot', () => {
    const m = parsePowerMode('2000 2000\r\nPower Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\r\n');
    assert.deepEqual(m, { plan: 'Balanced', currentMHz: 2000, maxMHz: 2000 });
    assert.deepEqual(parsePowerMode(''), { plan: null, currentMHz: null, maxMHz: null });
    assert.deepEqual(readPowerMode('linux'), { plan: null, currentMHz: null, maxMHz: null });
    assert.deepEqual(readPowerMode('win32', () => { throw new Error('no powershell'); }), { plan: null, currentMHz: null, maxMHz: null });
    assert.equal(readPowerMode('win32', () => '1800 3200\nPower Scheme GUID: x  (High performance)\n').maxMHz, 3200);
  });
});
