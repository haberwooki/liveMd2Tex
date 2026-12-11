// What a click on the status bar's compile item does for the preview, with no VS Code calls so a unit test can
// check each case (controller.ts runs the action; docs/DESIGN.md#live-behaviour).

/**
 * The argument of the show-preview command that means "the document this status is about": a non-empty string,
 * the preview key of that document. Anything else (a URI from a menu, a number, nothing) is not ours.
 */
export function statusKeyFromArgument(arg: unknown): string | undefined {
  return typeof arg === 'string' && arg.length > 0 ? arg : undefined;
}

export type PreviewClick =
  /** The preview is open: bring it forward in its own column. */
  | 'reveal'
  /** A compile of the document runs: ask for the preview, and that compile opens it when it ends. */
  | 'ask'
  /** The active editor already belongs to the document: compile and show it from there, as the command does. */
  | 'compile-here'
  /** Show the document first, then compile and show it, as the command does. */
  | 'show-and-compile';

export interface PreviewClickState {
  /** A preview panel of the document is open. */
  panelOpen: boolean;
  /** A compile of the document is running. */
  compiling: boolean;
  /** The active editor's preview key is the document's key. */
  activeEditorIsDocument: boolean;
}

/** The action for a click that names a document. It never starts or stops a compile while one runs. */
export function previewClickAction(s: PreviewClickState): PreviewClick {
  if (s.panelOpen) {
    return 'reveal';
  }
  if (s.compiling) {
    return 'ask';
  }
  return s.activeEditorIsDocument ? 'compile-here' : 'show-and-compile';
}

export interface PreviewOpenState {
  /** A command asked for this document's preview and no panel has been made since. */
  asked: boolean;
  /** The setting that opens the preview when a document compiles is on. */
  openOnCompile: boolean;
  /** The user closed this document's preview and no command has opened it since. */
  closedByUser: boolean;
  /** The document has a preview panel. */
  hasPanel: boolean;
}

/**
 * Whether a compile that made a PDF shows it. A preview that exists is always updated. A preview a command asked
 * for opens whatever the setting says. Otherwise the setting decides, and a preview the user closed stays closed.
 */
export function compileShowsPreview(s: PreviewOpenState): boolean {
  return s.hasPanel || s.asked || (s.openOnCompile && !s.closedByUser);
}

/**
 * The documents whose preview a command asked for and that have no panel yet. A request for a preview that is
 * already open is not kept: nothing is left to open, and a mark kept past that point would open the preview again
 * after the user closed it.
 */
export class PreviewRequests {
  private readonly keys = new Set<string>();

  has(key: string): boolean {
    return this.keys.has(key);
  }

  /** A command asked for the preview of `key`; `panelOpen` says whether it is open already. */
  ask(key: string, panelOpen: boolean): void {
    if (!panelOpen) {
      this.keys.add(key);
    }
  }

  /** The request is over: its panel was made or closed, its compile did not start, or the document is forgotten. */
  done(key: string): void {
    this.keys.delete(key);
  }
}
