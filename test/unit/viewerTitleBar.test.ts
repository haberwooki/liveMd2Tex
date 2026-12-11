// The preview's own title bar: the entries in package.json (VS Code tests `activeWebviewPanelId` once per editor group,
// so each group shows what its own active editor allows), the two view types, and the choice of which viewer or
// document a command acts on.

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PlainViewers } from '../../src/extension/viewer/plainViewers';
import { DOCUMENT_VIEW_TYPE, PDF_FILE_VIEW_TYPE, decideCompile, pickViewer, titleBarClick, type Candidate } from '../../src/extension/viewer/viewerTarget';
import { root } from '../support/helpers';

interface MenuEntry {
  command: string;
  when?: string;
  group?: string;
}
interface Manifest {
  contributes: {
    commands: { command: string; icon?: string }[];
    menus: Record<string, MenuEntry[]>;
    keybindings: { command: string; when?: string }[];
  };
}
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Manifest;
const DOC = `activeWebviewPanelId == '${DOCUMENT_VIEW_TYPE}'`;
const BOTH = `${DOC} || activeWebviewPanelId == '${PDF_FILE_VIEW_TYPE}'`;
const titleBar = pkg.contributes.menus['editor/title'].filter((m) => m.when?.includes('activeWebviewPanelId'));
const documentOnly = ['livemd2tex.compile', 'livemd2tex.showLog', 'livemd2tex.syncFromPdfCentre', 'livemd2tex.toggleLive'];

/** VS Code's evaluation of one group: its own active editor's view type, and nothing else. */
function shownInGroup(activeViewType: string | undefined, when: string): boolean {
  return when.split('||').some((alt) => alt.trim() === `activeWebviewPanelId == '${activeViewType}'`);
}

describe('the preview title bar entries', () => {
  const buttons = titleBar.filter((m) => m.group?.startsWith('navigation'));

  it('has at most four buttons, each with an explicit order and a codicon icon on an existing command', () => {
    assert.ok(buttons.length >= 1 && buttons.length <= 4);
    const commands = new Map(pkg.contributes.commands.map((c) => [c.command, c]));
    for (const b of buttons) {
      assert.match(b.group ?? '', /^navigation@\d+$/, b.command);
      assert.match(commands.get(b.command)?.icon ?? '', /^\$\([a-z-]+\)$/, b.command);
    }
    assert.equal(new Set(buttons.map((b) => b.group)).size, buttons.length, 'orders differ');
    for (const entry of titleBar) {
      assert.ok(commands.has(entry.command), `${entry.command} is a contributed command`);
    }
  });

  it('shows the document actions only in a group whose active editor is a document preview, never a plain PDF', () => {
    for (const entry of titleBar) {
      assert.ok(documentOnly.includes(entry.command), `${entry.command} is a document action`);
      assert.equal(entry.when, DOC, entry.command);
      // One value per group: a plain PDF in one group does not change what a document preview in another shows.
      assert.equal(shownInGroup(DOCUMENT_VIEW_TYPE, entry.when ?? ''), true);
      assert.equal(shownInGroup(PDF_FILE_VIEW_TYPE, entry.when ?? ''), false);
      assert.equal(shownInGroup(undefined, entry.when ?? ''), false);
    }
    for (const c of ['livemd2tex.compile', 'livemd2tex.showLog', 'livemd2tex.syncFromPdfCentre']) {
      assert.ok(buttons.some((b) => b.command === c), `${c} is a button`);
    }
  });

  it('keeps the less common action out of the navigation group, and repeats nothing the page toolbar has', () => {
    const rest = titleBar.filter((m) => !m.group?.startsWith('navigation'));
    assert.deepEqual(rest.map((m) => m.command), ['livemd2tex.toggleLive']);
    assert.match(rest[0].group ?? '', /^\d+_[a-z]+@\d+$/);
  });

  it('lets the view commands work in both kinds of viewer, in the palette and on the keys', () => {
    const viewCommands = (c: string) => c.startsWith('livemd2tex.viewer.') && c !== 'livemd2tex.viewer.focus';
    const palette = pkg.contributes.menus.commandPalette.filter((m) => viewCommands(m.command));
    const keys = pkg.contributes.keybindings.filter((k) => viewCommands(k.command));
    assert.ok(palette.length >= 6 && keys.length >= 5);
    for (const e of [...palette, ...keys]) {
      assert.equal(e.when, BOTH, e.command);
    }
    // Go to source has no meaning for a PDF file: its key stays on the document preview.
    const source = pkg.contributes.keybindings.find((k) => k.command === 'livemd2tex.syncFromPdfCentre');
    assert.equal(source?.when, DOC);
  });

  it('names no window-wide context key', () => {
    assert.ok(!readFileSync(path.join(root, 'package.json'), 'utf8').includes('plainPdfViewerActive'));
  });
});

describe('the view types', () => {
  it('differ, and the document id is not a part of the file id', () => {
    assert.notEqual(DOCUMENT_VIEW_TYPE, PDF_FILE_VIEW_TYPE);
    assert.ok(!PDF_FILE_VIEW_TYPE.includes(DOCUMENT_VIEW_TYPE));
  });
});

describe('the argument of a title-bar click', () => {
  it('is read only for a webview editor, with its kind when the path names the view type', () => {
    assert.deepEqual(titleBarClick({ scheme: 'webview-panel', path: `/webview-panel/webview-mainThreadWebview-${DOCUMENT_VIEW_TYPE}-3` }), { kind: 'document' });
    assert.deepEqual(titleBarClick({ scheme: 'webview-panel', path: `/webview-panel/webview-mainThreadWebview-${PDF_FILE_VIEW_TYPE}-4` }), { kind: 'pdfFile' });
    assert.deepEqual(titleBarClick({ scheme: 'webview-panel', path: '/webview-panel/webview-other' }), { kind: undefined });
  });

  it('ignores anything else: a file Uri, a string, nothing', () => {
    assert.equal(titleBarClick({ scheme: 'file', path: '/a/b.tex' }), undefined);
    assert.equal(titleBarClick('doc-key'), undefined);
    assert.equal(titleBarClick(undefined), undefined);
    assert.equal(titleBarClick(null), undefined);
  });
});

describe('choosing the viewer a command acts on', () => {
  const c = (item: string, kind: 'document' | 'pdfFile', active: boolean, visible: boolean): Candidate<string> => ({ item, kind, active, visible });

  it('takes the active viewer first', () => {
    assert.deepEqual(pickViewer([c('a', 'document', false, true), c('b', 'pdfFile', true, true)]), { item: 'b' });
    assert.deepEqual(pickViewer([c('a', 'document', false, true), c('b', 'pdfFile', true, true)], { kind: 'document' }), { item: 'a' });
  });

  it('without a click, takes the first visible one, else none', () => {
    assert.deepEqual(pickViewer([c('a', 'document', false, false), c('b', 'document', false, true)]), { item: 'b' });
    assert.equal(pickViewer([c('a', 'document', false, false)]), undefined);
  });

  it('with a click on an unfocused viewer, takes the one visible viewer of that kind', () => {
    const all = [c('doc', 'document', false, true), c('pdf', 'pdfFile', false, true)];
    assert.deepEqual(pickViewer(all, { kind: 'pdfFile' }), { item: 'pdf' });
    assert.deepEqual(pickViewer(all, { kind: 'document' }), { item: 'doc' });
  });

  it('with a click that cannot be told apart, says so instead of guessing', () => {
    assert.equal(pickViewer([c('a', 'document', false, true), c('b', 'document', false, true)], { kind: 'document' }), 'ambiguous');
    assert.equal(pickViewer([c('a', 'document', false, true), c('b', 'pdfFile', false, true)], { kind: undefined }), 'ambiguous');
  });
});

describe('choosing the document "compile" takes', () => {
  const key = { key: 'k' };

  it('puts the active .tex or Markdown editor first, even when a preview is active', () => {
    assert.deepEqual(decideCompile({ textKind: 'tex', preview: key, previewHasTarget: true }), { kind: 'text', doc: 'tex' });
    assert.deepEqual(decideCompile({ textKind: 'markdown', preview: key, previewHasTarget: true }), { kind: 'text', doc: 'markdown' });
  });

  it('uses the active preview only with no .tex or Markdown editor', () => {
    assert.deepEqual(decideCompile({ textKind: undefined, preview: key, previewHasTarget: true }), { kind: 'preview', key: 'k' });
    assert.deepEqual(decideCompile({ textKind: 'other', preview: key, previewHasTarget: true }), { kind: 'preview', key: 'k' });
  });

  it('warns when nothing fits, or the preview\'s document is forgotten', () => {
    assert.deepEqual(decideCompile({ textKind: undefined, preview: undefined, previewHasTarget: false }), { kind: 'none' });
    assert.deepEqual(decideCompile({ textKind: 'other', preview: key, previewHasTarget: false }), { kind: 'none' });
  });

  it('lets a click on a preview name that preview over an open text editor', () => {
    assert.deepEqual(decideCompile({ click: { kind: 'document' }, textKind: 'tex', preview: key, previewHasTarget: true }), { kind: 'preview', key: 'k' });
    assert.deepEqual(decideCompile({ click: { kind: 'document' }, textKind: 'other', preview: 'ambiguous', previewHasTarget: false }), { kind: 'ambiguous' });
    assert.deepEqual(decideCompile({ click: { kind: 'document' }, textKind: 'tex', preview: undefined, previewHasTarget: false }), { kind: 'none' });
  });
});

describe('the plain-PDF viewer list', () => {
  const fake = () => {
    let dispose = () => undefined as unknown;
    return {
      panel: { active: false, visible: true, onDidDispose: (l: () => unknown) => ((dispose = l), { dispose: () => undefined }) },
      isDisposed: false,
      close: () => dispose(),
    };
  };

  it('lists open viewers as plain-PDF candidates and drops a closed one', () => {
    const list = new PlainViewers<ReturnType<typeof fake>>();
    const a = fake();
    const b = fake();
    list.add(a);
    list.add(b);
    b.panel.active = true;
    assert.deepEqual(list.candidates().map((x) => [x.kind, x.active, x.visible]), [['pdfFile', false, true], ['pdfFile', true, true]]);
    a.close();
    assert.equal(list.candidates().length, 1);
    assert.equal(list.candidates()[0].item, b);
  });
});
