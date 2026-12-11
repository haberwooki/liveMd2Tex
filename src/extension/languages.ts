// The documents the extension works on, in one place: a LaTeX file by its language or its
// .tex name, a Markdown file by its language or its .md or .markdown name.

import type * as vscode from 'vscode';

export function isTexDocument(doc: vscode.TextDocument): boolean {
  return doc.languageId === 'latex' || /\.tex$/i.test(doc.uri.path);
}

export function isMarkdownDocument(doc: vscode.TextDocument): boolean {
  return doc.languageId === 'markdown' || /\.(md|markdown)$/i.test(doc.uri.path);
}

/** Whether a file by this name has a PDF preview: a .tex file, or a Markdown file named .md or .markdown. */
export function isPreviewablePath(path: string): boolean {
  return /\.(tex|md|markdown)$/i.test(path);
}

/** What the preview command does with the file a menu passed to it. */
export type PreviewPlan =
  | { kind: 'active' } // no file was passed, or it is the active editor: use the active editor
  | { kind: 'show-open' } // the file is open: show it (in the group that shows it, else the active one), then use it
  | { kind: 'open-file' } // the file is closed (the Explorer): open it, then use it
  | { kind: 'refuse' }; // the file has no preview

/**
 * The choice, away from VS Code. `path` and `key` are the passed file's path and full URI text, or undefined when
 * nothing (or something that is not a file) was passed. `activeKey` is the active editor's URI text. `open` lists the
 * open documents by URI text, with whether the extension previews each (isTexDocument or isMarkdownDocument): an open
 * document is judged by its language, a closed file by its name.
 */
export function planPreview(file: { path: string; key: string } | undefined, activeKey: string | undefined, open: ReadonlyMap<string, boolean>): PreviewPlan {
  if (!file || file.key === activeKey) {
    return { kind: 'active' };
  }
  const document = open.get(file.key);
  if (document !== undefined) {
    return document ? { kind: 'show-open' } : { kind: 'refuse' };
  }
  return isPreviewablePath(file.path) ? { kind: 'open-file' } : { kind: 'refuse' };
}
