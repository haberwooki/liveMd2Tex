// The viewer's commands (docs/DESIGN.md#accessibility): every toolbar button is also a VS Code command, so the
// keyboard reaches all of them (keybindings while the preview has focus, and the Command Palette): next and
// previous page, zoom in and out, fit the width, the High Contrast page colours, and focus the preview. Jump to
// source is the sync service's command (Shift+Alt+J in the preview). F6 moves between VS Code's parts as usual.

import * as vscode from 'vscode';
import { COMMAND_PREFIX } from '../../shared/identity';
import type { ViewerCommand, ViewerState } from '../../shared/viewerProtocol';
import type { PreviewPanel } from './previewPanel';
import { titleBarClick, type TitleBarClick } from './viewerTarget';

export const VIEWER_COMMANDS: ViewerCommand[] = ['nextPage', 'previousPage', 'zoomIn', 'zoomOut', 'fitWidth', 'toggleThemeColours', 'focus'];

/**
 * Registers `${prefix}.viewer.<name>` for each command; `preview` picks the panel they act on. A title-bar click
 * passes the clicked editor's resource, which `preview` gets as `click`; it answers 'ambiguous' when it cannot tell
 * which one.
 */
export function registerViewerCommands(preview: (click?: TitleBarClick) => PreviewPanel | 'ambiguous' | undefined): vscode.Disposable[] {
  const run = async (name: ViewerCommand, titleBarArg?: unknown): Promise<ViewerState | undefined> => {
    const panel = preview(titleBarClick(titleBarArg));
    if (panel === 'ambiguous') {
      void vscode.window.showInformationMessage('Several PDF previews are showing. Click the one you want, then try again.');
      return undefined;
    }
    if (!panel || panel.isDisposed) {
      void vscode.window.showInformationMessage('No PDF preview is open.');
      return undefined;
    }
    if (name === 'focus' || !panel.panel.visible) {
      panel.panel.reveal(undefined, name !== 'focus');
    }
    return panel.command(name);
  };
  return VIEWER_COMMANDS.map((name) => vscode.commands.registerCommand(`${COMMAND_PREFIX}.viewer.${name}`, (titleBarArg?: unknown) => run(name, titleBarArg)));
}
