// "liveMd2Tex: Show Licences" (src/extension/licences/): the list of files it offers, and that the package holds
// what it opens. The command itself runs in test/integration/licences.test.ts.

import * as assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { licenceEntries, NOTICES_FILE, type FolderEntry, type ListFolder } from '../../src/extension/licences/catalog';
import { root } from '../support/helpers';

/** A package as a map from folder to its entries; a folder not in the map is not there. */
function fakePackage(folders: Record<string, FolderEntry[]>): ListFolder {
  return async (rel) => folders[rel];
}
const file = (name: string): FolderEntry => ({ name, folder: false });
const folder = (name: string): FolderEntry => ({ name, folder: true });

describe('Show Licences: the files it offers', () => {
  it('lists the notices first, then dist/licenses (INDEX first, the engine folder too), then the core data licences', async () => {
    const list = fakePackage({
      'dist/licenses': [file('MIT.txt'), folder('engine'), file('INDEX.txt'), file('GPL-3.0.txt')],
      'dist/licenses/engine': [file('zlib-LICENSE.txt'), file('FreeType-FTL.txt')],
      'dist/data/LICENSES': [file('INDEX'), file('GPL-2.0.txt')],
    });
    const entries = await licenceEntries(list);
    assert.deepEqual(entries.map((e) => e.rel), [
      'THIRD_PARTY_NOTICES.md',
      'dist/licenses/INDEX.txt',
      'dist/licenses/GPL-3.0.txt',
      'dist/licenses/MIT.txt',
      'dist/licenses/engine/FreeType-FTL.txt',
      'dist/licenses/engine/zlib-LICENSE.txt',
      'dist/data/LICENSES/INDEX',
      'dist/data/LICENSES/GPL-2.0.txt',
    ]);
    assert.equal(entries[0].rel, NOTICES_FILE);
    assert.equal(new Set(entries.map((e) => e.label)).size, entries.length, 'two entries share a label');
  });

  it('offers the notices and dist/licenses alone when the package has no core data (no dist/data/LICENSES)', async () => {
    const entries = await licenceEntries(fakePackage({ 'dist/licenses': [file('GPL-3.0.txt')] }));
    assert.deepEqual(entries.map((e) => e.rel), ['THIRD_PARTY_NOTICES.md', 'dist/licenses/GPL-3.0.txt']);
  });

  it('offers the notices even when no licence folder is there, and never goes below three folders', async () => {
    assert.deepEqual((await licenceEntries(fakePackage({}))).map((e) => e.rel), ['THIRD_PARTY_NOTICES.md']);
    const deep = await licenceEntries(
      fakePackage({
        'dist/licenses': [folder('a')],
        'dist/licenses/a': [folder('b'), file('y.txt')],
        'dist/licenses/a/b': [folder('c'), file('z.txt')],
        'dist/licenses/a/b/c': [file('x.txt')],
      }),
    );
    assert.deepEqual(deep.map((e) => e.rel), ['THIRD_PARTY_NOTICES.md', 'dist/licenses/a/b/z.txt', 'dist/licenses/a/y.txt'], 'a file below three folders is not listed');
  });
});

describe('Show Licences: the package', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    contributes: { commands: { command: string; title: string; category: string }[] };
  };

  it('contributes the command with the display name as its category', () => {
    const c = pkg.contributes.commands.find((x) => x.command === 'livemd2tex.showLicences');
    assert.ok(c, 'livemd2tex.showLicences is not contributed');
    assert.equal(c.title, 'Show Licences');
    assert.equal(c.category, 'liveMd2Tex');
  });

  it('the notices file exists, ships in the .vsix (.vscodeignore) and is a file the package scan requires', () => {
    assert.ok(existsSync(path.join(root, NOTICES_FILE)));
    assert.match(readFileSync(path.join(root, '.vscodeignore'), 'utf8'), /^!THIRD_PARTY_NOTICES\.md$/m);
    assert.match(readFileSync(path.join(root, 'scripts', 'vsix-scan.mjs'), 'utf8'), /'extension\/THIRD_PARTY_NOTICES\.md'/);
  });

  it('reads only the package, through VS Code\'s file system: no network and no process', () => {
    const source = readFileSync(path.join(root, 'src', 'extension', 'licences', 'show.ts'), 'utf8');
    assert.doesNotMatch(source, /child_process|https?\.request|fetch\(|openExternal/);
    assert.match(source, /vscode\.workspace\.fs\.readFile/);
  });
});
