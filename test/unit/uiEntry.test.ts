// The ways in to the PDF preview from the editor: the title button, the right-click entries and the
// shortcuts in package.json, and the command's handling of a file passed by a menu.

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { isPreviewablePath, planPreview } from '../../src/extension/languages';
import { root } from '../support/helpers';

interface Entry {
  command: string;
  when?: string;
  group?: string;
  key?: string;
  mac?: string;
}
interface Pkg {
  contributes: { commands: { command: string; icon?: string }[]; menus: Record<string, Entry[]>; keybindings: Entry[] };
}
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as Pkg;
const commands = new Set(pkg.contributes.commands.map((c) => c.command));
const SHOW = 'livemd2tex.showPreview';

describe('the entries to the PDF preview in package.json', () => {
  it('every menu entry names a command the extension contributes and has a when clause', () => {
    for (const [menu, entries] of Object.entries(pkg.contributes.menus)) {
      for (const e of entries) {
        assert.ok(commands.has(e.command), `${menu}: ${e.command} is not a contributed command`);
        if (menu === 'editor/title' || menu === 'editor/context' || menu === 'explorer/context') {
          assert.ok(e.when && e.group, `${menu}: ${e.command} needs a when clause and a group`);
        }
      }
    }
  });

  it('puts a PDF-icon button on the editor title for LaTeX and Markdown files only', () => {
    const entry = pkg.contributes.menus['editor/title'].find((e) => e.command === SHOW);
    assert.ok(entry);
    assert.equal(entry.group, 'navigation@2', "after Markdown's own button");
    assert.match(entry.when ?? '', /editorLangId == latex/);
    assert.match(entry.when ?? '', /editorLangId == markdown/);
    assert.match(entry.when ?? '', /resourceExtname =~ .*tex\|md\|markdown.*\/i/);
    assert.match(entry.when ?? '', /!isInDiffEditor/);
    assert.match(entry.when ?? '', /resourceScheme =~ \/\^\(file\|untitled\|vscode-remote\|vscode-vfs\)\$\//);
    assert.equal(pkg.contributes.commands.find((c) => c.command === SHOW)?.icon, '$(file-pdf)');
  });

  it('lists the preview and the line-sync commands in the editor menu, and the preview in the explorer menu for files only', () => {
    const editor = pkg.contributes.menus['editor/context'].map((e) => e.command);
    assert.deepEqual(editor.sort(), [SHOW, 'livemd2tex.syncToPdf'].sort());
    const explorer = pkg.contributes.menus['explorer/context'];
    assert.deepEqual(explorer.map((e) => e.command), [SHOW]);
    assert.match(explorer[0].when ?? '', /!explorerResourceIsFolder/);
    assert.match(explorer[0].when ?? '', /resourceExtname =~ .*tex\|md\|markdown.*\/i/, 'any letter case');
  });

  it('keeps its own entries below VS Code\'s in the right-click menus', () => {
    for (const menu of ['editor/context', 'explorer/context']) {
      for (const e of pkg.contributes.menus[menu]) {
        assert.match(e.group ?? '', /^z_livemd2tex@\d+$/, `${menu}: ${e.command}`);
      }
    }
  });

  it('binds Ctrl+K V on LaTeX files and, because that is the Markdown preview, Ctrl+K Ctrl+V on Markdown files', () => {
    const keys = pkg.contributes.keybindings.filter((k) => k.command === SHOW);
    const latex = keys.find((k) => /editorLangId == latex/.test(k.when ?? ''));
    const markdown = keys.find((k) => /editorLangId == markdown/.test(k.when ?? ''));
    assert.equal(latex?.key, 'ctrl+k v');
    assert.equal(latex?.mac, 'cmd+k v');
    assert.equal(markdown?.key, 'ctrl+k ctrl+v');
    assert.equal(markdown?.mac, 'cmd+k cmd+v');
    assert.doesNotMatch(latex?.when ?? '', /markdown/);
    assert.doesNotMatch(markdown?.when ?? '', /latex/);
    for (const k of [latex, markdown]) {
      assert.match(k?.when ?? '', /^editorTextFocus && /, 'only with the cursor in the editor');
    }
    assert.match(markdown?.when ?? '', /!notebookEditorFocused/);
  });
});

describe('what the preview command does with the file a menu passes', () => {
  const file = (p: string) => ({ path: p, key: `file://${p}` });
  const open = (entries: [string, boolean][]) => new Map(entries.map(([p, v]) => [`file://${p}`, v]));

  it('uses the active editor when no file is passed or the file is the active one', () => {
    assert.deepEqual(planPreview(undefined, 'file:///a.tex', open([])), { kind: 'active' });
    assert.deepEqual(planPreview(file('/a.tex'), 'file:///a.tex', open([])), { kind: 'active' });
  });

  it('judges an open document by its language, so an untitled buffer or a .ltx file is previewed', () => {
    const docs = new Map([['untitled:Untitled-1', true], ['file:///p.ltx', true], ['file:///x.log', false]]);
    for (const key of ['untitled:Untitled-1', 'file:///p.ltx']) {
      assert.deepEqual(planPreview({ path: key.replace(/^[a-z]+:\/*/, '/'), key }, 'file:///other.md', docs), { kind: 'show-open' }, key);
    }
    assert.deepEqual(planPreview({ path: '/x.log', key: 'file:///x.log' }, 'file:///other.md', docs), { kind: 'refuse' });
  });

  it('opens a closed file by its name, and refuses a closed file with no preview', () => {
    assert.deepEqual(planPreview(file('/a/b.tex'), 'file:///c.md', open([])), { kind: 'open-file' });
    assert.deepEqual(planPreview(file('/a/B.MD'), undefined, open([])), { kind: 'open-file' });
    assert.deepEqual(planPreview(file('/a/b.mkd'), undefined, open([])), { kind: 'refuse' });
    assert.deepEqual(planPreview(file('/a/b.pdf'), undefined, open([])), { kind: 'refuse' });
  });

  it('accepts .tex, .md and .markdown names in any letter case, and nothing else', () => {
    for (const ok of ['/a/b.tex', '/a/B.TEX', '/a/notes.md', '/a/notes.markdown', 'c:/x/y.MD']) {
      assert.equal(isPreviewablePath(ok), true, ok);
    }
    for (const no of ['/a/b.pdf', '/a/b.tex.bak', '/a/b.sty', '/a/texfile', '/a/b.mdx']) {
      assert.equal(isPreviewablePath(no), false, no);
    }
  });
});
