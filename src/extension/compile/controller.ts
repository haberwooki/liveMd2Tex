// The compile loop in VS Code (docs/DESIGN.md#live-behaviour, #engine-and-data, #testing): the wiring of its parts
// and the commands that start a compile. Each part has its own file:
//   - targets.ts: which document a change belongs to (targets, roots, Markdown opt-in, read sets, watchers);
//   - events.ts: typing, saves, changes on disk, closed editors, and the preview following the editor;
//   - scheduler.ts: when to compile (one at a time, pauses, cancels, tool jobs, the watchdog);
//   - runner.ts: one compile, from the unsaved text to its record;
//   - outputs.ts: the PDF next to the source, the Problems panel, the missing-package notices;
//   - previews.ts: the preview panels and the one rule for bringing one to the front;
//   - records.ts, status.ts, trust.ts, settings.ts: the records, the status bar, Restricted Mode, the settings;
//   - noPdfNote.ts: the note a compile command gives when its compile made no PDF;
//   - ../packages/commands.ts: Install Extra Packages, Add a Package from a File, Report a Missing Package.
//
// A preview the user closed stays closed while its document stays open, until a command opens it;
// the compile records keep the last 200, and a target with no preview and no editor tab is forgotten
// everywhere.

import * as vscode from 'vscode';
import { COMMAND_PREFIX, DISPLAY_NAME } from '../../shared/identity';
import { DataResolver } from '../engine/dataResolver';
import type { EngineService } from '../engine/engineService';
import { isMarkdownDocument, isTexDocument, planPreview } from '../languages';
import { ConversionService } from '../markdown/conversion';
import { PackageCommands } from '../packages/commands';
import { SyncService } from '../sync/syncService';
import type { PreviewPanel } from '../viewer/previewPanel';
import { DocumentEvents } from './events';
import { noPdfAction, SHOW_LOG, SHOW_PROBLEMS } from './noPdfNote';
import { MissingNotices, ProblemsPanel } from './outputs';
import { previewClickAction, statusKeyFromArgument } from './previewClick';
import { Previews } from './previews';
import { CompileRecords, type CompileRecord } from './records';
import { CompileRunner } from './runner';
import { CompileScheduler } from './scheduler';
import { config } from './settings';
import { StatusItems } from './status';
import { Targets } from './targets';
import { Trust } from './trust';
import { decideCompile, pickViewer, titleBarClick, type Candidate } from '../viewer/viewerTarget';

export { MAX_RECORDS, type CompileRecord } from './records';
export { setRestrictedAnswerForTests } from './trust';

export class TexCompiler implements vscode.Disposable {
  /** SyncTeX both ways for the preview panels. */
  readonly sync: SyncService;
  /** The data sets packages come from (docs/DESIGN.md#store-and-packaging, #engine-and-data). */
  readonly data: DataResolver;
  private readonly recordBook = new CompileRecords();
  readonly onCompiled = this.recordBook.onCompiled;
  private readonly status = new StatusItems();
  private readonly problems = new ProblemsPanel();
  private readonly trust: Trust;
  private readonly targets: Targets;
  private readonly previews: Previews;
  private readonly packages: PackageCommands;
  private readonly missing: MissingNotices;
  private readonly runner: CompileRunner;
  private readonly scheduler: CompileScheduler;
  private readonly events: DocumentEvents;
  private readonly disposables: vscode.Disposable[] = [];
  /** Per document, a compile command's wait for the compile that replaced its own (answer). */
  private readonly follows = new Map<string, vscode.Disposable>();
  private disposing = false;

  constructor(
    context: vscode.ExtensionContext,
    private readonly engine: EngineService,
    private readonly log: vscode.LogOutputChannel,
    /** Shared with the Markdown features: one conversion per document version. */
    private readonly conversions: ConversionService = new ConversionService(),
  ) {
    this.data = new DataResolver(context.extensionPath, context.globalStorageUri, log);
    this.trust = new Trust(log);
    this.targets = new Targets({
      log,
      onDiskChange: (uri) => this.events.onDiskChange(uri),
      onlyPreviewed: (found, ownRoot) => this.previews.onlyPreviewed(found, ownRoot),
    });
    this.scheduler = new CompileScheduler({
      pauseMs: () => Math.max(200, config<number>('pauseMilliseconds', 1000)),
      mode: () => config<'pause' | 'save'>('compileOn', 'pause'),
      hasState: (key) => this.runner.hasState(key),
      run: (request) => this.runner.execute(request),
      cancelRunning: () => void this.engine.cancel(),
      onWatchdog: (key, ms) => {
        const label = this.targets.get(key)?.label ?? key;
        const text = `${DISPLAY_NAME}: the compile of ${label} did not finish in ${Math.round(ms / 60000)} minutes and was stopped (see the log)`;
        this.log.warn(text);
        vscode.window.setStatusBarMessage(text, 15000);
      },
      log: (line) => this.log.debug(line),
    });
    this.sync = new SyncService(context.extensionPath, (doc) => this.previewKeyFor(doc), log);
    this.previews = new Previews({
      extensionUri: context.extensionUri,
      sync: this.sync,
      log,
      labelOf: (key) => this.targets.get(key)?.label ?? key,
      onUserClosed: (key) => this.maybeForget(key),
      // A document left out when a shared file changed catches up when its preview shows again.
      onOutdatedShown: (key, kind) => {
        if (this.trust.trusted()) {
          this.scheduler.fileChanged(key, kind);
        }
      },
    });
    this.packages = new PackageCommands({ data: this.data, engine, scheduler: this.scheduler, log });
    this.missing = new MissingNotices({
      extraInstalled: () => this.data.extraInstalled(),
      installExtraPackages: () => this.installExtraPackages(),
      addPackageFromFile: () => this.addPackageFromFile(),
    });
    this.runner = new CompileRunner({
      extensionPath: context.extensionPath,
      engine,
      log,
      conversions,
      data: this.data,
      targets: this.targets,
      previews: this.previews,
      sync: this.sync,
      status: this.status,
      problems: this.problems,
      missing: this.missing,
      records: this.recordBook,
      scheduler: () => this.scheduler,
    });
    this.events = new DocumentEvents({
      targets: this.targets,
      previews: this.previews,
      scheduler: this.scheduler,
      trust: this.trust,
      log,
      hasState: (key) => this.runner.hasState(key),
      maybeForget: (key) => this.maybeForget(key),
    });
    this.disposables.push(
      this.sync,
      this.data,
      // The add-on installed or a package added: compile the documents that miss something again.
      this.data.onDidChange(() => {
        for (const key of this.missing.keys()) {
          this.scheduler.request(key);
        }
      }),
      this.problems,
      this.status,
      this.recordBook,
      { dispose: () => this.scheduler.dispose() },
      vscode.workspace.onDidChangeTextDocument((e) => this.events.onChanged(e)),
      vscode.workspace.onDidSaveTextDocument((doc) => this.events.onSaved(doc)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.events.onClosed(doc)),
      vscode.window.tabGroups.onDidChangeTabs((e) => this.events.onTabsClosed(e.closed)),
      vscode.window.onDidChangeActiveTextEditor((e) => {
        this.status.updateVisibility(e, this.records.length > 0);
        void this.events.followEditor(e).catch((err: unknown) => this.log.debug(`follow: ${String(err)}`));
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(`${COMMAND_PREFIX}.compileOn`) || e.affectsConfiguration(`${COMMAND_PREFIX}.pauseMilliseconds`)) {
          this.status.updateModeItem();
          if (config<'pause' | 'save'>('compileOn', 'pause') === 'save') {
            this.scheduler.dropPendingEdits();
          }
        }
      }),
    );
    this.status.updateVisibility(vscode.window.activeTextEditor, this.records.length > 0);
  }

  /** The last compile records (the last 200). */
  get records(): CompileRecord[] {
    return this.recordBook.list;
  }

  /** Tests only: holds back each file watcher event this long, as a slow or remote file system would. */
  get diskEventDelayMs(): number {
    return this.targets.diskEventDelayMs;
  }

  set diskEventDelayMs(ms: number) {
    this.targets.diskEventDelayMs = ms;
  }

  /** The root document whose compile is running now, if any (for the tests). */
  get runningKey(): string | undefined {
    return this.scheduler.runningKey;
  }

  /** The newest event generation of the root document with key `key` (for the tests). */
  generationOf(key: string): number {
    return this.scheduler.generation(key);
  }

  /** The status bar switch: live (after a pause) or on save only. Stored as the user's setting. */
  toggleLive(): Promise<void> {
    return this.status.toggleLive();
  }

  /**
   * A target with no preview panel and no editor tab is forgotten: the scheduler, the SyncTeX worker, the
   * compile state and the read set let go of it, and a folder no target uses loses its watcher and read cache.
   * Opening the document again starts afresh, and its preview opens again on compile.
   */
  private maybeForget(key: string): void {
    const target = this.targets.get(key);
    if (!target || this.disposing || this.previews.has(key) || this.scheduler.runningKey === key || this.targets.shownInTabs(key)) {
      return;
    }
    this.stopFollow(key);
    this.previews.forget(key);
    this.scheduler.forget(key);
    this.sync.forget(key);
    this.engine.forget(key);
    this.runner.forget(key);
    this.missing.forget(key);
    this.targets.forget(key);
    if (target.source === 'markdown') {
      this.conversions.forget(target.uri);
    }
    this.log.debug(`${target.label}: no preview and no editor; forgotten`);
  }

  // ---- Commands --------------------------------------------------------------------------------------

  /**
   * The command: a full compile of the active document now, with its PDF written (Markdown: open its preview).
   * The active text editor comes first. With no .tex or Markdown editor, the active preview's document is compiled
   * (no text editor is active while a preview has focus). A click on a preview's title bar passes that editor's
   * resource: it names the preview, even when a text editor is open (viewerTarget.ts).
   */
  async compileActive(titleBarArg?: unknown): Promise<CompileRecord | undefined> {
    const click = titleBarClick(titleBarArg);
    const doc = vscode.window.activeTextEditor?.document;
    const candidates = this.previews.candidates();
    // Without a click only the active preview counts; with one, a lone visible preview is the one clicked.
    const picked = pickViewer(
      candidates.map((c) => (click ? c : { ...c, visible: false })),
      click,
    );
    const target = picked && picked !== 'ambiguous' ? this.targets.get(picked.item.key) : undefined;
    const choice = decideCompile({
      click,
      textKind: !doc ? undefined : isMarkdownDocument(doc) ? 'markdown' : isTexDocument(doc) ? 'tex' : 'other',
      preview: picked === 'ambiguous' ? picked : picked ? { key: picked.item.key } : undefined,
      previewHasTarget: target !== undefined,
    });
    if (choice.kind === 'preview' && target) {
      return target.source === 'markdown' ? this.compileMarkdown(target.uri) : this.compileTex(async () => target.uri);
    }
    if (choice.kind === 'ambiguous') {
      void vscode.window.showInformationMessage('Several previews are showing. Click the one to compile, then try again.');
      return undefined;
    }
    if (choice.kind === 'text' && doc) {
      return choice.doc === 'markdown' ? this.openMarkdownPreview() : this.compileTex(() => this.targets.resolveRoot(doc), doc);
    }
    void vscode.window.showWarningMessage('Open a .tex file to compile it.');
    return undefined;
  }

  /** A full compile of the .tex root `root` now; `doc` is the editor's document that named it, if any. */
  private async compileTex(findRoot: () => Promise<vscode.Uri>, doc?: vscode.TextDocument): Promise<CompileRecord | undefined> {
    if (!(await this.trust.allowedManually())) {
      return undefined;
    }
    const target = this.targets.texTarget(await findRoot());
    const key = target.key;
    // The command is the user's way to start over: a fresh read of the folder, and a new try at the engine.
    this.targets.cacheFor(target)?.clear();
    this.engine.retry();
    this.previews.reopen(key);
    if (doc) {
      this.targets.rootOf.set(doc.uri.toString(), key);
    }
    this.stopFollow(key);
    this.scheduler.request(key, true);
    return this.answer(await this.recordBook.nextFinished(key, this.scheduler.generation(key)));
  }

  /**
   * A compile command's record, after the note for a compile that made no PDF (noPdfNote.ts). When a newer event
   * replaced the compile, the note waits for the next compile of the document instead; the command does not. The
   * note is not awaited either: neither the command nor the compile queue waits for a click.
   */
  private answer(record: CompileRecord, follows = 0): CompileRecord {
    const key = record.root;
    const action = noPdfAction({
      label: record.main,
      cancelled: record.cancelled,
      superseded: this.scheduler.generation(key) > record.generation,
      follows,
      pdf: record.pdfBytes > 0,
      errorShown: record.errorShown === true,
      engineError: record.errorShown ? undefined : record.error,
      errors: record.errors,
      previewOpen: this.previews.isOpen(key),
    });
    if (action.kind === 'follow') {
      // One wait per document: it ends with that compile, a newer command, or the document being forgotten.
      this.follows.get(key)?.dispose();
      this.follows.set(
        key,
        this.recordBook.onNextFinished(key, record.generation + 1, (next) => {
          this.follows.delete(key);
          this.answer(next, follows + 1);
        }),
      );
    } else if (action.kind === 'note') {
      void vscode.window.showWarningMessage(action.note.text, ...action.note.buttons).then((choice) => {
        if (choice === SHOW_PROBLEMS) {
          // Opens the Problems view; the "View: Show Problems" command would close it if it had the focus.
          void vscode.commands.executeCommand('workbench.panel.markers.view.focus');
        } else if (choice === SHOW_LOG) {
          void vscode.commands.executeCommand(`${COMMAND_PREFIX}.showLog`);
        }
      });
    }
    return record;
  }

  /** A newer command, or a forgotten document, ends the wait an earlier command left for its note. */
  private stopFollow(key: string): void {
    this.follows.get(key)?.dispose();
    this.follows.delete(key);
  }

  /**
   * The "Open LaTeX Preview" command for a Markdown file: convert, typeset and show it now, and again after
   * each pause and save for the rest of the session.
   */
  async openMarkdownPreview(): Promise<CompileRecord | undefined> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || !isMarkdownDocument(doc)) {
      void vscode.window.showWarningMessage('Open a Markdown file to see its LaTeX preview.');
      return undefined;
    }
    this.previews.ask(doc.uri.toString());
    const record = await this.compileMarkdown(doc.uri);
    if (record === undefined) {
      this.previews.unask(doc.uri.toString());
    }
    return record;
  }

  private async compileMarkdown(uri: vscode.Uri): Promise<CompileRecord | undefined> {
    if (!(await this.trust.allowedManually())) {
      return undefined;
    }
    this.targets.markdownOptIn.add(uri.toString());
    const target = this.targets.markdownTarget(uri);
    const key = target.key;
    // As for .tex (compileTex): the command starts over, with a fresh read and a new try at the engine
    // and a fresh conversion.
    this.targets.cacheFor(target)?.clear();
    this.engine.retry();
    this.conversions.forget(uri);
    this.previews.reopen(key);
    this.stopFollow(key);
    this.scheduler.request(key, true);
    return this.answer(await this.recordBook.nextFinished(key, this.scheduler.generation(key)));
  }

  /**
   * The command, for a .tex or a Markdown file: bring the preview of the active document forward, or make it. A
   * menu passes the file's URI (the Explorer has not necessarily opened it): the file is shown in the editor
   * first, then it is the active document. The status bar passes the
   * preview key of the document its state is about (`statusKey`, see previewClick.ts): that preview comes
   * forward in its own column whatever editor is active. While that document compiles, a click starts and
   * stops nothing: it lets the running compile open the preview. Without a preview the document is shown
   * (unless the active editor belongs to it) and compiled, as the command does for it. The command asks for
   * the preview (previews.ts, ask), so the compile opens it even when `openPreviewOnCompile` is off.
   */
  async showPreview(arg?: unknown): Promise<void> {
    const statusKey = statusKeyFromArgument(arg);
    if (statusKey !== undefined) {
      const open = this.previews.get(statusKey);
      const activeDoc = vscode.window.activeTextEditor?.document;
      const action = previewClickAction({
        panelOpen: open !== undefined && !open.isDisposed,
        compiling: this.scheduler.runningKey === statusKey,
        activeEditorIsDocument: activeDoc !== undefined && (await this.previewKeyFor(activeDoc)) === statusKey,
      });
      if (action === 'reveal' && open) {
        open.panel.reveal(undefined, true);
        return;
      }
      if (action === 'ask') {
        this.previews.ask(statusKey);
        return;
      }
      if (action === 'show-and-compile') {
        try {
          await vscode.window.showTextDocument(vscode.Uri.parse(statusKey));
        } catch (err) {
          this.log.debug(`show preview: ${String(err)}`);
          void vscode.window.showWarningMessage('The document of this preview could not be opened.');
          return;
        }
      }
    } else {
      // Only a real vscode.Uri is a file from a menu.
      const uri = arg instanceof vscode.Uri ? arg : undefined;
      const open = new Map(vscode.workspace.textDocuments.map((d) => [d.uri.toString(), isTexDocument(d) || isMarkdownDocument(d)] as const));
      const plan = planPreview(uri && { path: uri.path, key: uri.toString() }, vscode.window.activeTextEditor?.document.uri.toString(), open);
      if (plan.kind === 'refuse') {
        void vscode.window.showWarningMessage('Open a .tex or Markdown file to see its preview.');
        return;
      }
      if (uri && plan.kind !== 'active') {
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          // A file already shown in a group is revealed there, not opened a second time. It opens as a normal tab,
          // not an italic one, because the user chose to work on it and the next click should not replace it.
          const shown = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
          await vscode.window.showTextDocument(doc, { viewColumn: shown?.viewColumn, preview: false });
        } catch {
          void vscode.window.showWarningMessage('This file could not be opened.');
          return;
        }
      }
    }
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || (!isTexDocument(doc) && !isMarkdownDocument(doc))) {
      void vscode.window.showWarningMessage('Open a .tex or Markdown file to see its preview.');
      return;
    }
    const key = isTexDocument(doc) ? (await this.resolveRoot(doc)).toString() : doc.uri.toString();
    const panel = this.previews.get(key);
    if (panel && !panel.isDisposed) {
      panel.panel.reveal(undefined, true);
    } else {
      this.previews.ask(key);
      if ((await this.compileActive()) === undefined) {
        // No compile started (for one, the user said no in Restricted Mode): nothing is waiting for the preview.
        this.previews.unask(key);
      }
    }
  }

  /** The root document: "% !TEX root", the file itself when it has \documentclass, or a file that includes it. */
  resolveRoot(doc: vscode.TextDocument): Promise<vscode.Uri> {
    return this.targets.resolveRoot(doc);
  }

  /** The preview key of a document: its root document's URI for .tex, its own for Markdown; else undefined. */
  previewKeyFor(doc: vscode.TextDocument): Promise<string | undefined> {
    return this.targets.previewKeyFor(doc);
  }

  installExtraPackages(): Promise<void> {
    return this.packages.installExtraPackages();
  }

  addPackageFromFile(): Promise<void> {
    return this.packages.addPackageFromFile();
  }

  addPackageFiles(files: vscode.Uri[], projectFolder?: vscode.Uri): Promise<{ packages: string[]; built: string[] }> {
    return this.packages.addPackageFiles(files, projectFolder);
  }

  reportMissingPackage(): Promise<void> {
    return this.packages.reportMissingPackage();
  }

  // ---- Previews ---------------------------------------------------------------------------------------

  /** The open document previews, as candidates for the choice of a command's target. */
  previewCandidates(): Candidate<PreviewPanel>[] {
    return this.previews.candidates().map((c) => ({ ...c, item: c.item.panel }));
  }

  /** The preview the viewer commands act on: the active one, else a visible one, else the most recently shown. */
  currentPreview(): PreviewPanel | undefined {
    return this.previews.current();
  }

  /** Whether `key`'s preview panel is open (the tests ask). */
  hasPreview(key: string): boolean {
    return this.previews.isOpen(key);
  }

  /** The title, column and visibility of `key`'s open preview (the tests ask). */
  previewState(key: string): { title: string; viewColumn: vscode.ViewColumn | undefined; visible: boolean } | undefined {
    const panel = this.previews.get(key);
    return panel && !panel.isDisposed ? { title: panel.panel.title, viewColumn: panel.panel.viewColumn, visible: panel.panel.visible } : undefined;
  }

  /** Closes `key`'s preview as the user would (the tests use it). */
  closePreview(key: string): void {
    this.previews.close(key);
  }

  dispose(): void {
    this.disposing = true;
    for (const key of [...this.follows.keys()]) {
      this.stopFollow(key);
    }
    this.previews.dispose();
    this.targets.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
