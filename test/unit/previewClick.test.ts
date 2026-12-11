// The choice of action for a click on the status bar's compile item (src/extension/compile/previewClick.ts).

import * as assert from 'node:assert/strict';
import { compileShowsPreview, PreviewRequests, previewClickAction, statusKeyFromArgument, type PreviewClickState } from '../../src/extension/compile/previewClick';

const base: PreviewClickState = { panelOpen: false, compiling: false, activeEditorIsDocument: false };

describe('status click: argument', () => {
  it('a non-empty string is a document key', () => {
    assert.equal(statusKeyFromArgument('file:///work/paper.tex'), 'file:///work/paper.tex');
  });

  it('anything else is not ours', () => {
    for (const arg of [undefined, null, '', 3, true, {}, [], { scheme: 'file', path: '/a.tex' }, ['file:///a.tex']]) {
      assert.equal(statusKeyFromArgument(arg), undefined);
    }
  });
});

describe('status click: action', () => {
  it('an open preview is revealed, also while its document compiles', () => {
    assert.equal(previewClickAction({ ...base, panelOpen: true }), 'reveal');
    assert.equal(previewClickAction({ ...base, panelOpen: true, compiling: true }), 'reveal');
  });

  it('a running compile with no preview is left to open it', () => {
    assert.equal(previewClickAction({ ...base, compiling: true }), 'ask');
  });

  it('no preview, no compile, the active editor belongs to the document: compile from there', () => {
    assert.equal(previewClickAction({ ...base, activeEditorIsDocument: true }), 'compile-here');
  });

  it('no preview, no compile, another editor is active: show the document, then compile', () => {
    assert.equal(previewClickAction(base), 'show-and-compile');
  });
});

describe('whether a compile shows its PDF', () => {
  const none = { asked: false, openOnCompile: false, closedByUser: false, hasPanel: false };

  it('the setting opens a preview, but not one the user closed', () => {
    assert.equal(compileShowsPreview({ ...none, openOnCompile: true }), true);
    assert.equal(compileShowsPreview({ ...none, openOnCompile: true, closedByUser: true }), false);
  });

  it('with the setting off nothing opens by itself', () => {
    assert.equal(compileShowsPreview(none), false);
  });

  it('a preview a command asked for opens with the setting off', () => {
    assert.equal(compileShowsPreview({ ...none, asked: true }), true);
  });

  it('a preview that exists is updated', () => {
    assert.equal(compileShowsPreview({ ...none, hasPanel: true }), true);
    assert.equal(compileShowsPreview({ ...none, hasPanel: true, closedByUser: true }), true);
  });
});

describe('requests for a preview', () => {
  const key = 'file:///work/notes.md';

  it('a request is kept until its panel is made', () => {
    const r = new PreviewRequests();
    r.ask(key, false);
    assert.equal(r.has(key), true);
    r.done(key);
    assert.equal(r.has(key), false);
  });

  it('a request for an open preview is not kept, so closing it afterwards leaves it closed', () => {
    const r = new PreviewRequests();
    r.ask(key, true);
    assert.equal(r.has(key), false);
    assert.equal(compileShowsPreview({ asked: r.has(key), openOnCompile: true, closedByUser: true, hasPanel: false }), false);
  });

  it('a request whose compile did not start is dropped', () => {
    const r = new PreviewRequests();
    r.ask(key, false);
    r.done(key);
    assert.equal(compileShowsPreview({ asked: r.has(key), openOnCompile: false, closedByUser: false, hasPanel: false }), false);
  });
});
