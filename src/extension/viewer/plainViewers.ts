// The viewers that show a plain PDF file (the "Open PDF in Viewer" command) rather than a document's compiled
// preview. They have their own view type (viewerTarget.ts), so VS Code's per-group key tells the two kinds apart in
// every group. This registry only lets the viewer commands reach them.

import type { Candidate } from './viewerTarget';

/** What the registry needs of a viewer (the parts of PreviewPanel it reads). */
export interface TrackedViewer {
  readonly panel: {
    readonly active: boolean;
    readonly visible: boolean;
    onDidDispose(listener: () => unknown): { dispose(): unknown };
  };
  readonly isDisposed: boolean;
}

export class PlainViewers<V extends TrackedViewer> {
  private readonly viewers = new Set<V>();

  /** Starts tracking a viewer that shows a plain PDF; it leaves the list when it closes. */
  add(viewer: V): void {
    this.viewers.add(viewer);
    const sub = viewer.panel.onDidDispose(() => {
      this.viewers.delete(viewer);
      sub.dispose();
    });
  }

  /** The open plain-PDF viewers, as candidates for the choice of a command's target. */
  candidates(): Candidate<V>[] {
    return [...this.viewers]
      .filter((v) => !v.isDisposed)
      .map((v) => ({ item: v, kind: 'pdfFile' as const, active: v.panel.active, visible: v.panel.visible }));
  }
}
