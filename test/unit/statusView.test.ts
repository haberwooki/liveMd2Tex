// The status bar items (src/extension/compile/statusView.ts): what each state shows, what a click runs, and
// when the items show. The values are plain data, so no VS Code is needed.

import * as assert from 'node:assert/strict';
import { compileStatusView, modeStatusView, statusVisibility } from '../../src/extension/compile/statusView';

const subject = { key: 'file:///work/paper.tex', label: 'paper.tex' };

describe('compile status item', () => {
  it('idle: opens the preview of the open document', () => {
    const v = compileStatusView('idle');
    assert.equal(v.command, 'livemd2tex.showPreview');
    assert.equal(v.commandArgument, undefined);
    assert.match(v.tooltip, /Click to open the PDF preview/);
  });

  it('compiling: shows the preview of the document being compiled', () => {
    const v = compileStatusView('compiling', {}, subject);
    assert.equal(v.command, 'livemd2tex.showPreview');
    assert.equal(v.commandArgument, subject.key);
    assert.match(v.tooltip, /compiling paper\.tex/);
    assert.match(v.text, /sync~spin/);
  });

  it('done: shows the preview, and says how long the compile took', () => {
    const v = compileStatusView('done', { errors: 0, seconds: '1.2' }, subject);
    assert.equal(v.command, 'livemd2tex.showPreview');
    assert.equal(v.commandArgument, subject.key);
    assert.equal(v.text, '$(check) TeX 1.2 s');
    assert.match(v.tooltip, /paper\.tex compiled in 1\.2 s\. Click to show its PDF preview/);
  });

  it('failed with errors: shows the log, and points to the Problems panel', () => {
    const v = compileStatusView('failed', { errors: 3, seconds: '1.2' }, subject);
    assert.equal(v.command, 'livemd2tex.showLog');
    assert.equal(v.text, '$(error) TeX 3');
    assert.match(v.tooltip, /paper\.tex has 3 errors\. Click to show the compile log \(the Problems panel lists the errors\)\./);
  });

  it('failed with one error: says "error" in the singular', () => {
    assert.match(compileStatusView('failed', { errors: 1, seconds: '0.4' }, subject).tooltip, /has 1 error\. /);
  });

  it('failed with no PDF and no error count: shows the log', () => {
    const v = compileStatusView('failed', { errors: 0, seconds: '2.0' }, subject);
    assert.equal(v.command, 'livemd2tex.showLog');
    assert.equal(v.text, '$(error) TeX 2.0 s');
    assert.match(v.tooltip, /paper\.tex made no PDF\. Click to show the compile log/);
  });

  it('every state has a tooltip and a screen reader label that holds no icon text', () => {
    for (const state of ['idle', 'compiling', 'done', 'failed'] as const) {
      const v = compileStatusView(state, { errors: 2, seconds: '1.0' }, subject);
      assert.ok(v.tooltip.length > 0);
      assert.ok(v.accessibilityLabel.startsWith('liveMd2Tex'));
      assert.doesNotMatch(v.accessibilityLabel, /\$\(/);
      assert.doesNotMatch(v.tooltip, /\$\(/);
    }
  });

  it('the screen reader label says seconds in words and says what activating does', () => {
    assert.match(compileStatusView('done', { seconds: '1.2' }, subject).accessibilityLabel, /compiled in 1\.2 seconds\. Activate to show the PDF preview/);
    assert.match(compileStatusView('failed', { errors: 2 }, subject).accessibilityLabel, /has 2 errors\. Activate to show the compile log/);
  });
});

describe('mode status item', () => {
  it('live: says the pause, and a click switches to on save', () => {
    const v = modeStatusView(true, '1.0');
    assert.equal(v.command, 'livemd2tex.toggleLive');
    assert.equal(v.text, '$(zap) Live');
    assert.match(v.tooltip, /1\.0 s after you stop typing.*Click to compile only on save/);
    assert.match(v.accessibilityLabel, /Activate to compile only on save/);
  });

  it('on save: a click switches back to live', () => {
    const v = modeStatusView(false, '1.0');
    assert.equal(v.command, 'livemd2tex.toggleLive');
    assert.equal(v.text, '$(save) On save');
    assert.match(v.tooltip, /only when you save\. Click to compile after each pause/);
    assert.doesNotMatch(v.accessibilityLabel, /\$\(/);
  });
});

describe('status item visibility', () => {
  it('a .tex or Markdown editor shows both items', () => {
    assert.deepEqual(statusVisibility('document', false), { status: true, mode: true });
    assert.deepEqual(statusVisibility('document', true), { status: true, mode: true });
  });

  it('a file of another kind shows nothing before a compile, and only the compile item after one', () => {
    assert.deepEqual(statusVisibility('other', false), { status: false, mode: false });
    assert.deepEqual(statusVisibility('other', true), { status: true, mode: false });
  });

  it('no text editor (a preview or the log has the focus): the compile item stays once something compiled', () => {
    assert.deepEqual(statusVisibility('none', true), { status: true, mode: false });
    assert.deepEqual(statusVisibility('none', false), { status: false, mode: false });
  });
});
