// "liveMd2Tex: Show Licences" in VS Code: the command opens the package's THIRD_PARTY_NOTICES.md and a licence
// text in read-only virtual documents, with the bytes of the package's own files. It reads from the extension's
// folder, so it needs no workspace.

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { LICENCE_SCHEME } from '../../src/extension/licences/show';
import { COMMAND_PREFIX } from '../../src/shared/identity';
import { activateExtension, root } from './support';

describe('Show Licences', function () {
  this.timeout(60000);

  before(async () => {
    await activateExtension();
  });

  after(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  for (const rel of ['THIRD_PARTY_NOTICES.md', 'dist/licenses/GPL-3.0.txt']) {
    it(`opens ${rel} as a read-only document with the file's own text`, async () => {
      const doc = await vscode.commands.executeCommand<vscode.TextDocument | undefined>(`${COMMAND_PREFIX}.showLicences`, rel);
      assert.ok(doc, 'the command opened nothing');
      assert.equal(doc.uri.scheme, LICENCE_SCHEME);
      assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), doc.uri.toString());
      assert.equal(doc.getText(), readFileSync(path.join(root, ...rel.split('/')), 'utf8'));
      // A virtual document has no file behind it: nothing can be saved over the package's copy.
      assert.equal(doc.isUntitled, false);
      assert.notEqual(doc.languageId, 'markdown', 'the notices must not open as a Markdown document the extension would handle');
    });
  }
});
