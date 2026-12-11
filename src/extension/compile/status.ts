// The status bar: the compile state (a click shows the preview, or the log after a failed compile) and the switch
// between live compiles and on-save only (docs/DESIGN.md#live-behaviour). What each item says is in statusView.ts.

import * as vscode from 'vscode';
import { COMMAND_PREFIX, DISPLAY_NAME } from '../../shared/identity';
import { isMarkdownDocument, isTexDocument } from '../languages';
import { config } from './settings';
import { compileStatusView, modeStatusView, statusVisibility, type CompileOutcome, type CompileState, type StatusSubject } from './statusView';

export type { CompileState } from './statusView';

export class StatusItems implements vscode.Disposable {
  private readonly status = vscode.window.createStatusBarItem(`${COMMAND_PREFIX}.status`, vscode.StatusBarAlignment.Left, 20);
  /** The on-save-only switch (docs/DESIGN.md#live-behaviour). */
  private readonly modeItem = vscode.window.createStatusBarItem(`${COMMAND_PREFIX}.mode`, vscode.StatusBarAlignment.Left, 19);

  constructor() {
    this.status.name = DISPLAY_NAME;
    this.modeItem.name = `${DISPLAY_NAME}: when to compile`;
    this.set('idle');
    this.updateModeItem();
  }

  /**
   * Shows both items for a .tex or Markdown editor. For any other editor, or none (a preview tab has the focus),
   * the compile item shows once anything has compiled, and the mode item hides (see statusVisibility).
   */
  updateVisibility(editor: vscode.TextEditor | undefined, anyCompiled: boolean): void {
    const kind = editor === undefined ? 'none' : isTexDocument(editor.document) || isMarkdownDocument(editor.document) ? 'document' : 'other';
    const shown = statusVisibility(kind, anyCompiled);
    if (shown.status) {
      this.status.show();
    } else {
      this.status.hide();
    }
    if (shown.mode) {
      this.modeItem.show();
    } else {
      this.modeItem.hide();
    }
  }

  updateModeItem(): void {
    const live = config<'pause' | 'save'>('compileOn', 'pause') === 'pause';
    const pause = (Math.max(200, config<number>('pauseMilliseconds', 1000)) / 1000).toFixed(1);
    const view = modeStatusView(live, pause);
    this.modeItem.text = view.text;
    this.modeItem.tooltip = view.tooltip;
    this.modeItem.command = view.command;
    this.modeItem.accessibilityInformation = { label: view.accessibilityLabel, role: 'button' };
  }

  /** The status bar switch: live (after a pause) or on save only. Stored as the user's setting. */
  async toggleLive(): Promise<void> {
    const live = config<'pause' | 'save'>('compileOn', 'pause') === 'pause';
    await vscode.workspace.getConfiguration(COMMAND_PREFIX).update('compileOn', live ? 'save' : 'pause', vscode.ConfigurationTarget.Global);
    this.updateModeItem();
  }

  /** `subject` is the document the state is about; a click then acts on it, whatever editor is active. */
  set(state: CompileState, outcome: CompileOutcome = {}, subject?: StatusSubject): void {
    const view = compileStatusView(state, outcome, subject);
    this.status.text = view.text;
    this.status.tooltip = view.tooltip;
    this.status.command = {
      title: view.tooltip,
      command: view.command,
      ...(view.commandArgument === undefined ? {} : { arguments: [view.commandArgument] }),
    };
    this.status.accessibilityInformation = { label: view.accessibilityLabel, role: 'button' };
  }

  dispose(): void {
    this.status.dispose();
    this.modeItem.dispose();
  }
}
