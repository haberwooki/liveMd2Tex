// Which viewer a command acts on, and which document "compile" takes. No VS Code types here, so the rules are
// tested alone. A title-bar button shows on every preview that is the tab shown in its group, so it can be clicked
// on a preview that is not the active editor. VS Code then passes the clicked editor's resource as the first
// argument: for a webview it has the scheme `webview-panel`, and its path holds the view type. Only that argument is
// read here; any other argument (a file, a string) is not ours and is ignored.

/** The view type of a document's compiled preview. */
export const DOCUMENT_VIEW_TYPE = 'livemd2tex.viewer';
/** The view type of a viewer that shows a plain PDF file. */
export const PDF_FILE_VIEW_TYPE = 'livemd2tex.pdfFile';

export type ViewerKind = 'document' | 'pdfFile';

/** What a title-bar click on a webview editor says: the kind of viewer, when the resource names it. */
export interface TitleBarClick {
  kind?: ViewerKind;
}

/** The click an editor-title command argument stands for, or undefined when the argument is not a webview editor's. */
export function titleBarClick(arg: unknown): TitleBarClick | undefined {
  if (typeof arg !== 'object' || arg === null) {
    return undefined;
  }
  const { scheme, path } = arg as { scheme?: unknown; path?: unknown };
  if (scheme !== 'webview-panel') {
    return undefined;
  }
  const text = typeof path === 'string' ? path : '';
  // The pdfFile id does not contain the document id as a part, so the two tests cannot both hold.
  return { kind: text.includes(PDF_FILE_VIEW_TYPE) ? 'pdfFile' : text.includes(DOCUMENT_VIEW_TYPE) ? 'document' : undefined };
}

export interface Candidate<T> {
  item: T;
  kind: ViewerKind;
  active: boolean;
  visible: boolean;
}

/**
 * The viewer a command acts on. The active one wins. Without it, a title-bar click means the one visible viewer of
 * the clicked kind ('ambiguous' when there are several, since the click's own group is not known). With no click, the
 * first visible viewer (the caller may fall back further).
 */
export function pickViewer<T>(candidates: Candidate<T>[], click?: TitleBarClick): { item: T } | 'ambiguous' | undefined {
  const pool = click?.kind ? candidates.filter((c) => c.kind === click.kind) : candidates;
  const active = pool.find((c) => c.active);
  if (active) {
    return { item: active.item };
  }
  const visible = pool.filter((c) => c.visible);
  if (click && visible.length > 1) {
    return 'ambiguous';
  }
  return visible[0] ? { item: visible[0].item } : undefined;
}

export type CompileChoice =
  | { kind: 'text'; doc: 'tex' | 'markdown' }
  | { kind: 'preview'; key: string }
  | { kind: 'ambiguous' }
  | { kind: 'none' };

/**
 * What "compile" takes. A click on a preview's title bar names that preview, even with a text editor open. Otherwise
 * the active text editor comes first, exactly as before, and the active preview is used only when there is no .tex or
 * Markdown editor. `textKind` is the active text editor's document: 'other' for any other language, undefined for no
 * editor. `preview` is the pickViewer result over the document previews, and `previewHasTarget` says whether the
 * chosen preview's document is still known.
 */
export function decideCompile(input: {
  click?: TitleBarClick;
  textKind: 'tex' | 'markdown' | 'other' | undefined;
  preview: { key: string } | 'ambiguous' | undefined;
  previewHasTarget: boolean;
}): CompileChoice {
  const { click, textKind, preview, previewHasTarget } = input;
  const fromPreview = (): CompileChoice => {
    if (preview === 'ambiguous') {
      return { kind: 'ambiguous' };
    }
    return preview && previewHasTarget ? { kind: 'preview', key: preview.key } : { kind: 'none' };
  };
  if (click) {
    return fromPreview();
  }
  if (textKind === 'tex' || textKind === 'markdown') {
    return { kind: 'text', doc: textKind };
  }
  return fromPreview();
}
