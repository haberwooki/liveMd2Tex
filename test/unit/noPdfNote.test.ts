// The note a compile command gives when its compile made no PDF (src/extension/compile/noPdfNote.ts).

import * as assert from 'node:assert/strict';
import { MAX_FOLLOWS, noPdfAction, SHOW_LOG, SHOW_PROBLEMS, type NoPdfAction, type NoPdfState } from '../../src/extension/compile/noPdfNote';

const failed: NoPdfState = {
  label: 'paper.tex',
  cancelled: false,
  superseded: false,
  follows: 0,
  pdf: false,
  errorShown: false,
  errors: 11,
  previewOpen: false,
};

const none: NoPdfAction = { kind: 'none' };

function text(s: NoPdfState): string | undefined {
  const a = noPdfAction(s);
  return a.kind === 'note' ? a.note.text : undefined;
}

describe('no-PDF note', () => {
  it('errors and no preview: the count, with both buttons', () => {
    assert.deepEqual(noPdfAction(failed), {
      kind: 'note',
      note: { text: 'liveMd2Tex: no PDF for paper.tex: 11 errors.', buttons: [SHOW_PROBLEMS, SHOW_LOG] },
    });
  });

  it('one error is singular', () => {
    assert.equal(text({ ...failed, errors: 1 }), 'liveMd2Tex: no PDF for paper.tex: 1 error.');
  });

  it('no counted error: says so and offers only the log', () => {
    assert.deepEqual(noPdfAction({ ...failed, errors: 0 }), {
      kind: 'note',
      note: { text: 'liveMd2Tex: no PDF for paper.tex, and TeX reported no error. See the log.', buttons: [SHOW_LOG] },
    });
  });

  it('a Markdown file is named as it is', () => {
    assert.equal(text({ ...failed, label: 'notes.md', errors: 2 }), 'liveMd2Tex: no PDF for notes.md: 2 errors.');
  });

  it('a PDF, with or without errors: no note', () => {
    assert.deepEqual(noPdfAction({ ...failed, pdf: true }), none);
    assert.deepEqual(noPdfAction({ ...failed, pdf: true, errors: 0 }), none);
  });

  it('a cancelled compile: no note', () => {
    assert.deepEqual(noPdfAction({ ...failed, cancelled: true }), none);
  });

  it('the "could not compile" pop-up was shown: no note', () => {
    assert.deepEqual(noPdfAction({ ...failed, errorShown: true }), none);
    assert.deepEqual(noPdfAction({ ...failed, errorShown: true, errors: 0 }), none);
  });

  it('a failure the engine returned, with no pop-up: the note gives its first line, with the log', () => {
    assert.deepEqual(noPdfAction({ ...failed, errors: 1, engineError: 'The engine ran out of memory.\nmore detail' }), {
      kind: 'note',
      note: { text: 'liveMd2Tex: no PDF for paper.tex. The engine stopped: The engine ran out of memory.', buttons: [SHOW_LOG] },
    });
    assert.equal(text({ ...failed, engineError: 'worker exited with code 1' }), 'liveMd2Tex: no PDF for paper.tex. The engine stopped: worker exited with code 1.');
    assert.equal(text({ ...failed, engineError: '' }), 'liveMd2Tex: no PDF for paper.tex. The engine stopped.');
  });

  it('a long engine message is cut short', () => {
    const t = text({ ...failed, engineError: 'x'.repeat(500) }) ?? '';
    assert.ok(t.length < 260, t);
    assert.ok(t.endsWith('….'), t);
  });

  it('an open preview keeps the last good PDF and says the compile failed: no note', () => {
    assert.deepEqual(noPdfAction({ ...failed, previewOpen: true }), none);
    assert.deepEqual(noPdfAction({ ...failed, previewOpen: true, errors: 0 }), none);
    assert.deepEqual(noPdfAction({ ...failed, previewOpen: true, superseded: true }), none);
  });

  it('a superseded compile with no PDF: the next compile answers, a bounded number of times', () => {
    assert.deepEqual(noPdfAction({ ...failed, superseded: true }), { kind: 'follow' });
    assert.deepEqual(noPdfAction({ ...failed, superseded: true, follows: MAX_FOLLOWS - 1 }), { kind: 'follow' });
    assert.deepEqual(noPdfAction({ ...failed, superseded: true, follows: MAX_FOLLOWS }), none);
  });

  it('a superseded compile that made a PDF, or whose pop-up was shown: nothing to follow', () => {
    assert.deepEqual(noPdfAction({ ...failed, superseded: true, pdf: true }), none);
    assert.deepEqual(noPdfAction({ ...failed, superseded: true, errorShown: true }), none);
  });

  it('a followed compile that is not superseded gives the note', () => {
    assert.equal(text({ ...failed, follows: 2 }), 'liveMd2Tex: no PDF for paper.tex: 11 errors.');
  });
});
