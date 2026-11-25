// "liveMd2Tex: Show licences": opens THIRD_PARTY_NOTICES.md and the package's licence files in read-only text
// documents (a virtual document has no file behind it, so it cannot be saved over the package's own copy). It reads
// the package's own files through VS Code's file system, so it needs no network, no workspace and no trust.
// It shows the files. It makes no claim about what any licence requires (docs/DEVELOPING.md, "Licences, notices
// and releases", "Open").

import * as vscode from 'vscode';
import { COMMAND_PREFIX } from '../../shared/identity';
import { licenceEntries, type ListFolder } from './catalog';

export const LICENCE_SCHEME = 'livemd2tex-licence';

const at = (extensionUri: vscode.Uri, rel: string) => vscode.Uri.joinPath(extensionUri, ...rel.split('/'));

/** The virtual document for a file of the package: its path in the query, and a name that is never Markdown. */
export function licenceUri(rel: string): vscode.Uri {
  // A ".txt" is added after ".md" so that the notices open as plain text, not as a Markdown document the
  // extension's own features would look at.
  return vscode.Uri.from({ scheme: LICENCE_SCHEME, path: `/${rel}${rel.endsWith('.md') ? '.txt' : ''}`, query: rel });
}

function folderLister(extensionUri: vscode.Uri): ListFolder {
  return async (rel) => {
    try {
      const entries = await vscode.workspace.fs.readDirectory(at(extensionUri, rel));
      return entries.map(([name, type]) => ({ name, folder: (type & vscode.FileType.Directory) !== 0 }));
    } catch {
      return undefined;
    }
  };
}

export function registerLicences(context: vscode.ExtensionContext): vscode.Disposable[] {
  const list = folderLister(context.extensionUri);
  const provider: vscode.TextDocumentContentProvider = {
    async provideTextDocumentContent(uri) {
      // Only a file the list names is read: the query is never joined to the package's path unchecked.
      const rel = uri.query;
      if (!(await licenceEntries(list)).some((e) => e.rel === rel)) {
        return `${rel}: not a licence file of this package.`;
      }
      return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(at(context.extensionUri, rel)));
    },
  };
  const command = async (rel?: unknown): Promise<vscode.TextDocument | undefined> => {
    const entries = await licenceEntries(list);
    let chosen = typeof rel === 'string' ? entries.find((e) => e.rel === rel) : undefined;
    if (!chosen) {
      const picked = await vscode.window.showQuickPick(
        entries.map((e) => ({ label: e.label, description: e.description, entry: e })),
        { title: 'liveMd2Tex: licences and notices', placeHolder: 'Pick a file to read' },
      );
      chosen = picked?.entry;
    }
    if (!chosen) {
      return undefined;
    }
    const doc = await vscode.workspace.openTextDocument(licenceUri(chosen.rel));
    await vscode.window.showTextDocument(doc, { preview: true });
    return doc;
  };
  return [
    vscode.workspace.registerTextDocumentContentProvider(LICENCE_SCHEME, provider),
    vscode.commands.registerCommand(`${COMMAND_PREFIX}.showLicences`, command),
  ];
}
