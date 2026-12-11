// What the two status bar items say and do in each state, with no VS Code calls so a unit test can check it.
// status.ts puts these values on the real items (docs/DESIGN.md#live-behaviour).

import { COMMAND_PREFIX, DISPLAY_NAME } from '../../shared/identity';

export type CompileState = 'idle' | 'compiling' | 'done' | 'failed';

/** How the last compile ended: the error count, and the time it took, as text such as "1.2". */
export interface CompileOutcome {
  errors?: number;
  seconds?: string;
}

/** The document the status is about: its preview key (the root document's URI) and the name shown to the user. */
export interface StatusSubject {
  key: string;
  label: string;
}

export interface StatusView {
  text: string;
  tooltip: string;
  /** The command a click runs. */
  command: string;
  /** Its argument: the preview key of the document the status is about, when there is one. */
  commandArgument?: string;
  /** What a screen reader says in place of the text, which holds icons. */
  accessibilityLabel: string;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * The compile item for a state. A click shows the preview when the last compile is fine, and the log when it
 * failed. While a compile runs it shows the preview too: the open preview comes forward, and when none is open
 * yet the running compile opens it, so the click never starts or stops a compile.
 */
export function compileStatusView(state: CompileState, outcome: CompileOutcome = {}, subject?: StatusSubject): StatusView {
  const name = subject ? subject.label : 'this document';
  const showPreview = `${COMMAND_PREFIX}.showPreview`;
  const showLog = `${COMMAND_PREFIX}.showLog`;
  const argument = subject?.key;
  const seconds = outcome.seconds ?? '';
  const errors = outcome.errors ?? 0;
  switch (state) {
    case 'idle':
      return {
        text: '$(file-pdf) TeX',
        tooltip: `${DISPLAY_NAME}: nothing is compiled yet. Click to open the PDF preview of the open document.`,
        command: showPreview,
        accessibilityLabel: `${DISPLAY_NAME}: nothing compiled yet. Activate to open the PDF preview.`,
      };
    case 'compiling':
      return {
        text: '$(sync~spin) TeX',
        tooltip: `${DISPLAY_NAME}: compiling ${name}. Click to show its PDF preview.`,
        command: showPreview,
        commandArgument: argument,
        accessibilityLabel: `${DISPLAY_NAME}: compiling ${name}. Activate to show the PDF preview.`,
      };
    case 'done':
      return {
        text: `$(check) TeX ${seconds} s`,
        tooltip: `${DISPLAY_NAME}: ${name} compiled in ${seconds} s. Click to show its PDF preview.`,
        command: showPreview,
        commandArgument: argument,
        accessibilityLabel: `${DISPLAY_NAME}: ${name} compiled in ${seconds} seconds. Activate to show the PDF preview.`,
      };
    case 'failed': {
      const problem = errors > 0 ? `has ${plural(errors, 'error')}` : 'made no PDF';
      return {
        text: errors > 0 ? `$(error) TeX ${errors}` : `$(error) TeX ${seconds} s`,
        tooltip: `${DISPLAY_NAME}: ${name} ${problem}. Click to show the compile log${errors > 0 ? ' (the Problems panel lists the errors)' : ''}.`,
        command: showLog,
        accessibilityLabel: `${DISPLAY_NAME}: ${name} ${problem}. Activate to show the compile log.`,
      };
    }
  }
}

export interface ModeView {
  text: string;
  tooltip: string;
  command: string;
  accessibilityLabel: string;
}

/** The mode item: live compiles after a pause in typing, or compiles on save only. A click switches. */
export function modeStatusView(live: boolean, pauseSeconds: string): ModeView {
  const command = `${COMMAND_PREFIX}.toggleLive`;
  return live
    ? {
        text: '$(zap) Live',
        tooltip: `${DISPLAY_NAME} compiles ${pauseSeconds} s after you stop typing, and on save. Click to compile only on save.`,
        command,
        accessibilityLabel: `${DISPLAY_NAME} compiles after you stop typing, and on save. Activate to compile only on save.`,
      }
    : {
        text: '$(save) On save',
        tooltip: `${DISPLAY_NAME} compiles only when you save. Click to compile after each pause in typing as well.`,
        command,
        accessibilityLabel: `${DISPLAY_NAME} compiles only on save. Activate to compile after each pause in typing as well.`,
      };
}

/**
 * Which items show. `editor` is what the active editor holds: a .tex or Markdown document, another kind of file
 * (a .bib or .sty of the project, the log), or no text editor at all (a preview tab has the focus).
 * The compile item shows for a document, and for anything else once something has compiled: a project file such
 * as a .bib starts compiles that can fail, and a click from the log or the preview must still find it. Before
 * any compile, a file of another kind shows nothing. The mode item shows for a document only.
 */
export function statusVisibility(editor: 'document' | 'other' | 'none', anyCompiled: boolean): { status: boolean; mode: boolean } {
  return { status: editor === 'document' || anyCompiled, mode: editor === 'document' };
}
