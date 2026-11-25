// The cooperative stop of a preamble check's worker (src/engine-host/engine/checkStop.ts): the hooks look at the
// shared word, throw a CheckStop when it is set, and otherwise change nothing about the file system's calls.

import * as assert from 'node:assert/strict';
import { CheckStop, installStopHooks, stopIfAsked, STOP } from '../../src/engine-host/engine/checkStop';

describe('check worker stop hooks', () => {
  const make = () => {
    const calls: string[] = [];
    const fs = {
      read: (...a: unknown[]) => {
        calls.push(`read ${a.join(',')}`);
        return 3;
      },
      write: (...a: unknown[]) => {
        calls.push(`write ${a.join(',')}`);
        return 5;
      },
    };
    return { fs, calls };
  };

  it('passes the calls through while the word is clear', () => {
    const word = new Int32Array(new SharedArrayBuffer(4));
    const { fs, calls } = make();
    installStopHooks(fs, word);
    assert.equal(fs.read(1, 2), 3);
    assert.equal(fs.write(4), 5);
    assert.deepEqual(calls, ['read 1,2', 'write 4']);
  });

  it('throws a plain Error from a read or a write once the word is set, and does not make the call', () => {
    const word = new Int32Array(new SharedArrayBuffer(4));
    const { fs, calls } = make();
    installStopHooks(fs, word);
    Atomics.store(word, 0, STOP.STOP);
    assert.throws(() => fs.read(1), (e: unknown) => e instanceof CheckStop && e instanceof Error && e.name === 'CheckStop');
    assert.throws(() => fs.write(1), CheckStop);
    assert.deepEqual(calls, []);
  });

  it('stopIfAsked ignores a worker with no word (every other worker)', () => {
    assert.doesNotThrow(() => stopIfAsked(null));
    const word = new Int32Array(new SharedArrayBuffer(4));
    assert.doesNotThrow(() => stopIfAsked(word));
    Atomics.store(word, 0, STOP.STOP);
    assert.throws(() => stopIfAsked(word), CheckStop);
  });
});
