// The files "Show Licences" can open (docs/DEVELOPING.md, "Licences, notices and releases"): the package's
// THIRD_PARTY_NOTICES.md, the licence texts and engine notices in dist/licenses/, and, in a package that holds the
// core data, its licence files in dist/data/LICENSES/. This part knows no VS Code API: the caller lists a folder.

/** The notices file at the root of the package. */
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.md';

/** Folders of the package that hold licence files, in the order the list shows them (relative to the package). */
export const LICENCE_FOLDERS = ['dist/licenses', 'dist/data/LICENSES'];

/** The deepest folder level that is listed under a licence folder (dist/licenses/engine/ is one level down). */
const MAX_DEPTH = 3;

/** One entry of a folder: its name, and whether it is a folder. */
export interface FolderEntry {
  name: string;
  folder: boolean;
}

/** Lists a folder of the package (a path with `/`, relative to the package), or undefined when it is not there. */
export type ListFolder = (rel: string) => Promise<FolderEntry[] | undefined>;

export interface LicenceEntry {
  /** The file's path in the package, with `/`. */
  rel: string;
  /** What the picker shows. */
  label: string;
  /** What the picker shows beside the label. */
  description: string;
}

const byName = (a: FolderEntry, b: FolderEntry) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

async function filesUnder(list: ListFolder, rel: string, depth: number): Promise<string[]> {
  const entries = (await list(rel)) ?? [];
  // INDEX first: it says what the other files are.
  entries.sort((a, b) => Number(/^INDEX/.test(b.name)) - Number(/^INDEX/.test(a.name)) || byName(a, b));
  const found: string[] = [];
  for (const entry of entries) {
    const child = `${rel}/${entry.name}`;
    if (!entry.folder) {
      found.push(child);
    } else if (depth < MAX_DEPTH) {
      found.push(...(await filesUnder(list, child, depth + 1)));
    }
  }
  return found;
}

/** The notices file, then every file in the licence folders that this package holds. */
export async function licenceEntries(list: ListFolder): Promise<LicenceEntry[]> {
  const entries: LicenceEntry[] = [
    { rel: NOTICES_FILE, label: 'Third-party notices', description: 'what the package ships, with each licence' },
  ];
  for (const folder of LICENCE_FOLDERS) {
    for (const rel of await filesUnder(list, folder, 1)) {
      entries.push({ rel, label: rel.slice('dist/'.length), description: folder === LICENCE_FOLDERS[0] ? 'licence text or notice' : 'core data licence file' });
    }
  }
  return entries;
}
