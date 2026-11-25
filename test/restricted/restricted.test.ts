// Workspace Trust in VS Code (docs/DESIGN.md#confinement-and-trust). scripts/run-integration.mjs runs this file
// in a window of its own with Workspace Trust on and a workspace nobody trusted, so the window is in Restricted
// Mode (test-cli always passes --disable-workspace-trust, so this window is started without it). In the trusted
// windows of the other runs the file skips. The three cases that compile need the staged engine and core data: without
// them they skip, on CI with one notice until the data packages are pinned and as a failure after
// (test/support/missingData.ts). The other two need no engine and always run.
//
//   - Nothing compiles by itself: not on typing, not on save, not for a Markdown file whose front matter asks.
//   - The compile command asks first. A dismissal compiles nothing and the next command asks again; a yes
//     compiles and holds for the session, and typing still compiles nothing.
//   - No preamble format is made or checked (docs/DESIGN.md, "The preamble format"), even with its setting on and
//     after compiles the user allowed: a format job needs a trusted workspace.
//   - The workspace cannot switch on the Markdown HTML view: neither its folder config nor its settings.json
//     (livemd2tex.markdown.htmlViewPlugin is a restricted configuration).
//   - No early run of the next quick pass starts (docs/DESIGN.md#live-behaviour), even with livemd2tex.nextPassEarly
//     on and after a compile the user allowed: no compile record asks for one, and the engine host has none. This
//     checks the outcome: in Restricted Mode no quick pass runs at all (typing compiles nothing, and the command's
//     compile is a full pass), so the trust check itself is shown by the unit tests (nextPassContext,
//     prepareNextFor).

import * as assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension/extension';
import { COMMAND_PREFIX } from '../../src/shared/identity';
import { activateExtension, engineStubArgs } from '../integration/support';
import { missingInput } from '../support/missingData';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const BS = '\\';

describe('Restricted Mode (Workspace Trust) in VS Code', function () {
  this.timeout(180000);
  let api: TestApi;
  let ws = '';

  before(async function () {
    api = await activateExtension();
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (vscode.workspace.isTrusted || !folder) {
      this.skip(); // a trusted window: the other runs
    }
    ws = folder as string;
    api.setEngineExecArgv(engineStubArgs);
  });

  after(() => {
    api?.setRestrictedAnswer(null);
  });

  /** A case that compiles needs the staged engine and core data (the rule of test/support/missingData.ts). */
  function needEngine(ctx: Mocha.Context): void {
    if (!api.engineAvailable()) {
      missingInput('the staged engine and core data (node scripts/stage-engine.mjs --data)');
      ctx.skip();
    }
  }

  async function open(name: string, text: string): Promise<vscode.TextEditor> {
    const file = path.join(ws, name);
    writeFileSync(file, text);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    return vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false });
  }

  async function type(editor: vscode.TextEditor, text: string) {
    for (const ch of text) {
      const doc = editor.document;
      await editor.edit((b) => b.insert(doc.lineAt(doc.lineCount - 1).range.end, ch));
      await sleep(40);
    }
  }

  it('is a window in Restricted Mode, with the extension active and the engine staged', function () {
    assert.equal(vscode.workspace.isTrusted, false);
    needEngine(this);
  });

  it('compiles nothing by itself: typing, saving, a Markdown file that asks for typesetting', async () => {
    const before = api.compileRecords().length;
    const tex = await open('paper.tex', `${BS}documentclass{article}\n${BS}begin{document}\nRestricted text.\n${BS}end{document}\n`);
    await type(tex, '\n% typed');
    await tex.document.save();
    const md = await open('notes.md', '---\ntitle: Notes\nlatex-preview: true\n---\n\nSome notes.\n');
    await type(md, '\nMore.');
    await md.document.save();
    await sleep(3000); // longer than the pause (1 s) and the save delay
    assert.equal(api.compileRecords().length, before, 'something compiled in Restricted Mode');
  });

  it('asks before a compile command: a dismissal compiles nothing, a yes compiles and holds', async function () {
    needEngine(this);
    const editor = await open('asked.tex', `${BS}documentclass{article}\n${BS}begin{document}\nAsked first.\n${BS}end{document}\n`);
    const before = api.compileRecords().length;

    api.setRestrictedAnswer(undefined); // the user closes the question
    assert.equal(await vscode.commands.executeCommand(`${COMMAND_PREFIX}.compile`), undefined);
    await sleep(1500);
    assert.equal(api.compileRecords().length, before, 'a dismissed question still compiled');

    api.setRestrictedAnswer('Compile');
    const record = (await vscode.commands.executeCommand(`${COMMAND_PREFIX}.compile`)) as { ok: boolean; error?: string; pdfBytes: number } | undefined;
    assert.ok(record, 'the compile command did not compile after a yes');
    assert.equal(record.ok, true, record.error);
    assert.ok(record.pdfBytes > 0);

    // The yes holds for the session: no question this time (a dismissal would stop it if asked).
    api.setRestrictedAnswer(undefined);
    const again = (await vscode.commands.executeCommand(`${COMMAND_PREFIX}.compile`)) as { ok: boolean } | undefined;
    assert.ok(again?.ok, 'the second command asked again or failed');

    // Typing still compiles nothing by itself.
    const count = api.compileRecords().length;
    await type(editor, '\n% more');
    await sleep(2500);
    assert.equal(api.compileRecords().length, count, 'typing compiled in Restricted Mode');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  it('starts no early run of the next quick pass, even with the setting on and after a compile the user allowed', async function () {
    needEngine(this);
    const config = vscode.workspace.getConfiguration(COMMAND_PREFIX);
    await config.update('nextPassEarly', 'all', vscode.ConfigurationTarget.Global);
    try {
      const editor = await open('early.tex', `${BS}documentclass{article}\n${BS}begin{document}\nEarly runs stay off here.\n${BS}end{document}\n`);
      api.setRestrictedAnswer('Compile');
      const record = (await vscode.commands.executeCommand(`${COMMAND_PREFIX}.compile`)) as { ok: boolean; error?: string; prepareNext?: { early?: boolean } } | undefined;
      assert.ok(record?.ok, record?.error ?? 'the compile command did not compile after a yes');
      assert.notEqual(record.prepareNext?.early, true, 'a compile in Restricted Mode asked for an early run');
      await type(editor, '\n% typed');
      await sleep(2500); // longer than the pause: nothing compiles by itself, and no early run starts
      assert.deepEqual(
        api.compileRecords().filter((r) => r.prepareNext?.early === true).map((r) => r.main),
        [],
        'a compile in Restricted Mode asked for an early run',
      );
      const status = await api.engineStatus();
      assert.equal(status?.early ?? null, null, `the engine host has an early run: ${JSON.stringify(status?.early)}`);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } finally {
      await config.update('nextPassEarly', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('with the preamble format on: the compiles the user allows by command are full passes, typing compiles nothing, and no check or format follows', async function () {
    needEngine(this);
    // What this window shows: in Restricted Mode no job can carry the field, because the command asks for full passes
    // and typing compiles nothing. That the runner never sets it in an untrusted workspace, whatever the pass, is the
    // unit test's to show (test/unit/preambleFormat.test.ts, "the runner's context").
    // The setting on, as a user would set it; the window's other runs leave it off.
    await vscode.workspace.getConfiguration(COMMAND_PREFIX).update('preambleFormat', true, vscode.ConfigurationTarget.Global);
    try {
      const editor = await open('format.tex', `${BS}documentclass{article}\n${BS}usepackage{xcolor}\n${BS}begin{document}\nNo format here.\n${BS}end{document}\n`);
      api.setRestrictedAnswer('Compile');
      for (let k = 0; k < 3; k++) {
        const record = (await vscode.commands.executeCommand(`${COMMAND_PREFIX}.compile`)) as { ok: boolean; pass: string; preambleFormat?: string | null } | undefined;
        assert.ok(record?.ok, 'the allowed compile command did not compile');
        assert.equal(record.pass, 'full');
        assert.ok(!record.preambleFormat, 'a compile in Restricted Mode ran on a preamble format');
      }
      await type(editor, '\n% typed');
      await sleep(2500);
      const status = await api.preambleStatus(true);
      assert.ok(status, 'the engine host is not running');
      assert.deepEqual(status.checks, [], 'a preamble check ran in Restricted Mode');
      assert.deepEqual(status.formats, [], 'a preamble format was stored in Restricted Mode');
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    } finally {
      api.setRestrictedAnswer(null);
      await vscode.workspace.getConfiguration(COMMAND_PREFIX).update('preambleFormat', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it('opens the licences in Restricted Mode: the command reads only the package folder', async () => {
    const doc = await vscode.commands.executeCommand<vscode.TextDocument | undefined>(`${COMMAND_PREFIX}.showLicences`, 'THIRD_PARTY_NOTICES.md');
    assert.ok(doc, 'the command opened nothing');
    assert.equal(doc.uri.scheme, 'livemd2tex-licence');
    assert.ok(doc.getText().startsWith('# Third-party notices'), 'the command did not open the notices');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  it('lets the workspace switch on the Markdown HTML view neither by folder config nor by its settings', async () => {
    const folder = path.join(ws, 'html');
    mkdirSync(path.join(ws, '.vscode'), { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, '.latexpreview.json'), JSON.stringify({ markdown: { htmlView: true } }));
    writeFileSync(path.join(ws, '.vscode', 'settings.json'), JSON.stringify({ 'livemd2tex.markdown.htmlViewPlugin': true }));
    const md = path.join(folder, 'page.md');
    writeFileSync(md, '# Page\n\n<div align="center">Centred</div>\n');
    await sleep(1500); // the settings file and the folder config are read
    const uri = vscode.Uri.file(md);
    for (let k = 0; k < 3; k++) {
      assert.equal(api.markdown.htmlViewEnabled(uri), false);
      await sleep(300);
    }
    assert.equal(vscode.workspace.getConfiguration(COMMAND_PREFIX, uri).get<boolean>('markdown.htmlViewPlugin'), false);
  });
});
