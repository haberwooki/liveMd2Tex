// The Command Palette entries of package.json: every command has the shared category and a short title, and the
// palette's `when` rules name only commands that exist.

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { COMMAND_PREFIX, DISPLAY_NAME } from '../../src/shared/identity';
import { root } from '../support/helpers';

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  contributes: {
    commands: { command: string; title?: string; category?: string }[];
    menus: { commandPalette: { command: string; when?: string }[] };
  };
};
const commands = pkg.contributes.commands;
const palette = pkg.contributes.menus.commandPalette;

describe('Command Palette: titles and categories', () => {
  it('has every command in the display name\'s category, so typing the name lists them together', () => {
    assert.ok(commands.length > 0);
    for (const c of commands) {
      assert.equal(c.category, DISPLAY_NAME, `${c.command} has no "${DISPLAY_NAME}" category`);
    }
  });

  it('gives every command an id with the prefix and a short title that does not repeat the category', () => {
    const ids = new Set<string>();
    for (const c of commands) {
      assert.ok(c.command.startsWith(`${COMMAND_PREFIX}.`), `${c.command} does not start with ${COMMAND_PREFIX}.`);
      assert.ok(!ids.has(c.command), `${c.command} is contributed twice`);
      ids.add(c.command);
      const title = c.title ?? '';
      assert.ok(title.trim().length > 0, `${c.command} has no title`);
      assert.ok(title.length <= 50, `${c.command}: the title "${title}" is longer than 50 characters`);
      assert.ok(!title.startsWith(`${DISPLAY_NAME}:`), `${c.command}: the title repeats the category`);
      assert.ok(/^[A-Z]/.test(title), `${c.command}: the title "${title}" does not start with a capital letter`);
    }
  });

  it('has no two commands with the same title', () => {
    const titles = commands.map((c) => c.title);
    assert.equal(new Set(titles).size, titles.length);
  });
});

describe('Command Palette: the hiding rules', () => {
  it('name only contributed commands, each with a `when`, and no command twice', () => {
    const ids = new Set(commands.map((c) => c.command));
    const seen = new Set<string>();
    for (const entry of palette) {
      assert.ok(ids.has(entry.command), `the palette rule names ${entry.command}, which is not a contributed command`);
      assert.ok(typeof entry.when === 'string' && entry.when.trim().length > 0, `${entry.command} has no when clause`);
      assert.ok(!seen.has(entry.command), `${entry.command} has two palette rules`);
      seen.add(entry.command);
    }
  });

  it('leave every command that can be the way out of a stuck state with no rule, so it is always listed', () => {
    const ruled = new Set(palette.map((p) => p.command));
    for (const id of ['compile', 'showPreview', 'showLog', 'toggleLive', 'openPdfInViewer', 'installExtraPackages', 'addPackageFromFile', 'reportMissingPackage', 'showLicences', 'newDocument', 'syncFromPdfCentre']) {
      assert.ok(!ruled.has(`${COMMAND_PREFIX}.${id}`), `${id} has a palette rule`);
    }
  });

  it('hide the engine host check outside a development host and nothing else for good', () => {
    const check = palette.find((p) => p.command === `${COMMAND_PREFIX}.engineHostCheck`);
    assert.equal(check?.when, 'isDevelopment');
    assert.deepEqual(palette.filter((p) => /^(false|0)$/.test(p.when ?? '')), []);
  });
});
