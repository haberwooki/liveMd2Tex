// The note a compile command gives when its compile made no PDF, with no VS Code calls so a unit test can check
// each case (controller.ts shows it; docs/DESIGN.md#live-behaviour). Compiles that typing, a save or a changed file
// started stay silent: the status bar and the Problems panel show them.

import { DISPLAY_NAME } from '../../shared/identity';

/** The buttons of the note. */
export const SHOW_PROBLEMS = 'Show Problems';
export const SHOW_LOG = 'Show Log';

/** How many later compiles a command follows when newer events keep replacing the one it asked for. */
export const MAX_FOLLOWS = 3;

/** The longest part of the engine's message the note quotes. */
const MAX_REASON = 200;

/** How the command's compile ended, and what the user can already see. */
export interface NoPdfState {
  /** The document's file name. */
  label: string;
  /** A newer change stopped the compile. */
  cancelled: boolean;
  /** A newer event of the document came while it ran: another compile follows. */
  superseded: boolean;
  /** How many later compiles this command has already followed. */
  follows: number;
  /** A PDF came back. */
  pdf: boolean;
  /** The "could not compile" pop-up was shown for this compile: it already answers. */
  errorShown: boolean;
  /** Why the engine stopped, when it returned a failure without a pop-up. */
  engineError?: string;
  /** TeX's errors in the Problems panel. */
  errors: number;
  /** A preview of the document is open: it keeps the last good PDF and says the compile failed. */
  previewOpen: boolean;
}

export interface NoPdfNote {
  text: string;
  buttons: string[];
}

export type NoPdfAction =
  /** The user sees enough without a note. */
  | { kind: 'none' }
  /** A newer compile replaces this one: answer with the next one that ends. */
  | { kind: 'follow' }
  | { kind: 'note'; note: NoPdfNote };

/** What a command does with its compile's record: nothing, wait for the next compile, or show a note. */
export function noPdfAction(s: NoPdfState): NoPdfAction {
  if (s.pdf || s.previewOpen || s.errorShown || s.cancelled) {
    return { kind: 'none' };
  }
  if (s.superseded) {
    return s.follows < MAX_FOLLOWS ? { kind: 'follow' } : { kind: 'none' };
  }
  return { kind: 'note', note: noPdfText(s) };
}

function noPdfText(s: NoPdfState): NoPdfNote {
  const name = `${DISPLAY_NAME}: no PDF for ${s.label}`;
  if (s.engineError !== undefined) {
    // The first line, as the Problems panel shows it, without a final full stop (the note adds one).
    let reason = (s.engineError.split('\n')[0] ?? '').trim().replace(/\.+$/, '');
    if (reason.length > MAX_REASON) {
      reason = `${reason.slice(0, MAX_REASON - 1)}…`;
    }
    return { text: reason ? `${name}. The engine stopped: ${reason}.` : `${name}. The engine stopped.`, buttons: [SHOW_LOG] };
  }
  if (s.errors > 0) {
    return { text: `${name}: ${s.errors} error${s.errors === 1 ? '' : 's'}.`, buttons: [SHOW_PROBLEMS, SHOW_LOG] };
  }
  // TeX stopped without an error it counted (for one, a document with no pages): only the log says more.
  return { text: `${name}, and TeX reported no error. See the log.`, buttons: [SHOW_LOG] };
}
