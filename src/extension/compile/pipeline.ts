// One compile of a root document, without VS Code (so Node tests drive it too): collect the project, choose
// the engine, carry the previous compile's auxiliary files, and turn the logs into diagnostics. A converted
// Markdown file compiles the same way: its generated LaTeX is the root document (an in-memory file named after
// the Markdown file), and the diagnostics on that generated file go back to Markdown lines by the line map.

import { carriedState, imageKey, xetexEpsRuleFor, type CompileJob, type CompileResult, type DataImageRef, type EngineName, type FigureRequest, type ProjectFile } from '../../shared/engineJobs';
import { latexToMarkdownLine } from '../../converter/markdownToLatex';
import { parseBlg, parseTexLog, type TexDiagnostic } from '../diagnostics/logParser';
import { collectProject, collectReferenced, fingerprint, type CollectLimits, type ProjectFs } from '../project/collect';
import { insideProject, scanEpstopdfRules, scanGraphicsPaths, scanReferences, type Reference } from '../project/confine';
import { figureCandidates, figureDiagnostics, onFigureLine, svgImageUses, withUsersOutputs, type FigureSites } from '../project/figures';
import {
  auxStyleRequests,
  makeglossariesLine,
  packageRequests,
  scanDiagnostics,
  scanPackages,
  OTHER_FILE_LIMIT,
  scannedFiles,
  type InstalledSet,
  type KnownSet,
  type PackageRequest,
  type ScanResult,
  type ScanWork,
} from '../project/packageScan';
import type { PackageIndex } from '../../shared/packageIndex';
import { chooseEngine, type EngineChoice, type TexCode } from '../project/texText';

/** What one compile hands to the next compile of the same root document. */
export interface DocumentState {
  aux: ProjectFile[];
  bibFingerprints: Record<string, string>;
  /** A quick pass saw a bibliography change it did not run bibtex8 for; the next full pass must run it. */
  bibtexPending?: boolean;
}

/** The Markdown file behind a generated root document. */
export interface MarkdownOrigin {
  /** The Markdown file, relative to the project folder. */
  source: string;
  /** The converter's line map: lineMap[i] is the Markdown line of generated line i + 1. */
  lineMap: number[];
  /** For SyncTeX: where the body starts, the generated text, and a preset appendix's own line map. */
  bodyStartLine?: number;
  latex?: string;
  appendix?: { file: string; map: number[] };
}

/**
 * Where packages come from (docs/DESIGN.md#store-and-packaging, #engine-and-data): the core data set's index, the installed sets beyond
 * it, and the sets that are known but not installed. A data extension (the Extra Packages add-on) comes as an
 * image the engine host mounts whole; the user's package folder is a small tree whose
 * files are copied into the compile (and cross in its change sets).
 */
export interface PackageContext {
  core: PackageIndex | null;
  installed: ({ set: InstalledSet; image: DataImageRef } | { set: InstalledSet; read(rel: string): Promise<Uint8Array> })[];
  elsewhere: KnownSet[];
}

export interface PreparedCompile {
  job: CompileJob;
  /** The preamble scan: files the document needs that no installed data set has (docs/DESIGN.md#engine-and-data). */
  packageScan?: ScanResult;
  /** The scan stopped at its work budget (scannedFiles): some files were not followed; the retry covers them. */
  scanStopped?: boolean;
  packages?: PackageContext;
  markdown?: MarkdownOrigin;
  engine: EngineChoice;
  bibFingerprints: Record<string, string>;
  collectMs: number;
  bytes: number;
  truncated: boolean;
  /** References the project model refused to read (absolute paths, paths that leave the project folder). */
  confinement: TexDiagnostic[];
  /**
   * The document's .eps and .svg figures (docs/DESIGN.md, "Figures"): the lines that include each, the user's files a
   * newer source replaced, and every figure source the scan resolved, requested or not (a user's own PDF copy may
   * stand in for it).
   */
  figures?: { sites: FigureSites; replaced: FigureRequest[]; found: string[]; notes: TexDiagnostic[] };
}

let nextJobId = 1;

/** The setting livemd2tex.nextPassEarly: start the next quick pass early for no document, pdfLaTeX ones, or all. */
export type NextPassSetting = 'off' | 'pdflatex' | 'all';

/** What decides whether a compile asks the engine host to prepare the next quick pass (prepareNextFor). */
export interface NextPassContext {
  trusted: boolean;
  compileOn: 'pause' | 'save';
  /** The setting livemd2tex.nextPassEarly. */
  setting: NextPassSetting;
  /** The setting livemd2tex.preambleFormat (docs/DESIGN.md, "The preamble format"); off when absent. */
  preambleFormat?: boolean;
}

/**
 * The job field that lets the engine host prepare the document's next quick pass (CompileJob.prepareNext,
 * docs/DESIGN.md#live-behaviour): only in a trusted workspace (never in Restricted Mode, not even for a compile the
 * user allowed there by command), only in live mode (never "On save"), only for a quick pass (never a first compile,
 * a save, a rerun or a command), and each part only when its setting covers the document's engine: "early" by
 * livemd2tex.nextPassEarly, "preamble" for pdfLaTeX with livemd2tex.preambleFormat. The engine host starts an early
 * run after no other job, and makes or uses a preamble format for no other job.
 */
export function prepareNextFor(o: NextPassContext & { pass: 'quick' | 'full'; engine: EngineName }): CompileJob['prepareNext'] {
  if (!o.trusted || o.compileOn !== 'pause' || o.pass !== 'quick') {
    return undefined;
  }
  const early = o.setting === 'all' || (o.setting === 'pdflatex' && o.engine === 'pdflatex');
  const preamble = o.preambleFormat === true && o.engine === 'pdflatex';
  return early || preamble ? { ...(early ? { early: true } : {}), ...(preamble ? { preamble: true } : {}) } : undefined;
}

/**
 * The runner's context for prepareNextFor (runner.ts calls it with VS Code's workspace trust and its settings): the
 * trust is the workspace's own, never a compile's (a compile the user allowed in Restricted Mode stays untrusted).
 */
export function nextPassContext(trusted: boolean, setting: <T>(key: string, fallback: T) => T): NextPassContext {
  return {
    trusted,
    compileOn: setting<'pause' | 'save'>('compileOn', 'pause'),
    setting: setting<NextPassSetting>('nextPassEarly', 'pdflatex'),
    preambleFormat: setting<boolean>('preambleFormat', false),
  };
}

/** The job's prepareNext field, when the context asks for any part. */
function nextPassField(context: NextPassContext | undefined, quick: boolean, engine: EngineName): Pick<CompileJob, 'prepareNext'> {
  const field = context ? prepareNextFor({ ...context, pass: quick ? 'quick' : 'full', engine }) : undefined;
  return field ? { prepareNext: field } : {};
}

export async function prepareCompile(options: {
  fs: ProjectFs;
  mainRel: string;
  engineSetting: 'pdflatex' | 'xelatex';
  overrides?: Map<string, Uint8Array>;
  previous?: DocumentState;
  /** TeX passes in all; 4 allows LaTeX, BibTeX, LaTeX, LaTeX on a first compile. */
  maxPasses?: number;
  /**
   * 'quick': one TeX pass on the carried .aux and .bbl, no bibtex8 (the live preview while typing);
   * 'full' (default): LaTeX, bibtex8 when needed, and the passes the log asks for (docs/DESIGN.md#live-behaviour).
   */
  pass?: 'quick' | 'full';
  /** How much of the project folder to read (DEFAULT_LIMITS; depth 0 for a home folder or a drive's top). */
  limits?: CollectLimits;
  /** The data sets for the preamble scan; without them nothing is scanned. */
  packages?: PackageContext;
  /** Data images to mount even when the scan needs none of their packages (an earlier "not found"). */
  mountSets?: ReadonlySet<string>;
  /**
   * Files an earlier compile's log reported as not found that an installed set which is not an image holds (the
   * user's package folder): asked for as if the document named them (filesForNotFound).
   */
  askFiles?: ReadonlySet<string>;
  /** What the engine host may prepare for the next quick pass (prepareNextFor); without it the job never asks. */
  nextPass?: NextPassContext;
}): Promise<PreparedCompile> {
  if (!insideProject(options.mainRel)) {
    throw new Error(`${options.mainRel} is not inside the project folder.`);
  }
  const t0 = performance.now();
  const project = await collectProject(options.fs, options.mainRel, options.overrides, options.limits);
  // References: refuse what leaves the project folder; collect what lies in it outside the main file's folder.
  const confinement: TexDiagnostic[] = [];
  let scan = project.files.filter((f) => /\.(tex|ltx)$/i.test(f.path));
  const graphicsDirs: string[] = [];
  const svgDirs: string[] = [];
  /** The \includegraphics and \includesvg references, for the figures to convert. */
  const figureRefs: Reference[] = [];
  /** The extensions the document gives an epstopdf rule, for the PostScript figures pdfLaTeX converts. */
  const epstopdfRules = new Set<string>();
  for (let round = 0; round < 4 && scan.length > 0; round++) {
    const wanted: string[][] = [];
    const origins: { candidates: string[]; target: string; file: string; line: number }[] = [];
    const texts = scan.map((file) => ({ file, text: new TextDecoder().decode(file.data) }));
    // \graphicspath (and \svgpath) folders first, from every file of this round, so a figure named in any file finds them.
    for (const { file, text } of texts) {
      const paths = scanGraphicsPaths(text, file.path, options.mainRel);
      confinement.push(...paths.refused);
      graphicsDirs.push(...paths.dirs.filter((d) => !graphicsDirs.includes(d)));
      svgDirs.push(...paths.svgDirs.filter((d) => !svgDirs.includes(d)));
      for (const ext of scanEpstopdfRules(text)) {
        epstopdfRules.add(ext);
      }
    }
    for (const { file, text } of texts) {
      const refs = scanReferences(text, file.path, options.mainRel, graphicsDirs, svgDirs);
      confinement.push(...refs.refused);
      wanted.push(...refs.references.map((r) => r.candidates));
      origins.push(...refs.references);
      figureRefs.push(...refs.references.filter((r) => r.command === 'includegraphics' || r.command === 'includesvg'));
    }
    const before = project.refused?.length ?? 0;
    const added = await collectReferenced(options.fs, project, wanted, options.overrides, options.limits);
    // A named file that a link (symbolic link or junction) takes outside the project folder: refused, said plainly.
    for (const rel of (project.refused ?? []).slice(before)) {
      const origin = origins.find((o) => o.candidates.includes(rel));
      confinement.push({
        file: origin?.file ?? options.mainRel,
        line: origin?.line ?? 0,
        severity: 'error',
        message: `Not read: "${origin?.target ?? rel}" is reached through a link that leads outside the project folder. The preview reads only files inside the open folder.`,
        source: 'liveMd2Tex',
      });
    }
    scan = added.filter((f) => /\.(tex|ltx)$/i.test(f.path));
  }
  const collectMs = Math.round(performance.now() - t0);
  const main = project.files.find((f) => f.path === options.mainRel);
  if (!main) {
    throw new Error(`${options.mainRel} is not in the project folder.`);
  }
  const engine = chooseEngine(new TextDecoder().decode(main.data), options.engineSetting);
  const figures = await figuresFor(options.fs, project, figureRefs, options.mainRel, engine.engine, epstopdfRules, options.overrides, options.limits);
  const bibFingerprints = Object.fromEntries(
    project.files.filter((f) => /\.bib$/i.test(f.path)).map((f) => [f.path, fingerprint(f.data)]),
  );
  const previous = options.previous;
  const bibChanged =
    previous !== undefined &&
    (previous.bibtexPending === true ||
      JSON.stringify(Object.entries(bibFingerprints).sort()) !== JSON.stringify(Object.entries(previous.bibFingerprints).sort()));
  const quick = options.pass === 'quick';
  const job: CompileJob = {
    id: nextJobId++,
    main: options.mainRel,
    files: project.files,
    engine: engine.engine,
    bibtex: quick ? 'never' : 'auto',
    maxPasses: quick ? 1 : (options.maxPasses ?? 4),
    synctex: true,
    state: previous?.aux,
    bibChanged,
    // The rule must be set now (the early run and the run's fields read it), so it counts the figures the worker
    // will write as well as the project's own files.
    ...(xetexEpsRuleFor(engine.engine, [...project.files.map((f) => f.path), ...figures.requests.flatMap((r) => r.outputs)]) ? { xetexEpsRule: true } : {}),
    ...nextPassField(options.nextPass, quick, engine.engine),
    ...(figures.requests.length > 0 ? { figures: { requests: figures.requests } } : {}),
  };
  const prepared: PreparedCompile = {
    job,
    engine,
    bibFingerprints,
    collectMs,
    bytes: project.bytes,
    truncated: project.truncated,
    confinement,
    ...(figures.found.length > 0 ? { figures: { sites: figures.sites, replaced: figures.replaced, found: figures.found, notes: figures.notes } } : {}),
  };
  if (options.packages) {
    await scanAndMount(prepared, options.packages, options.mountSets, options.askFiles);
  }
  return prepared;
}

/**
 * The figures the engine converts for this compile (docs/DESIGN.md, "Figures"; project/figures.ts): the PostScript and .svg
 * files the references resolve to, less those whose outputs the user has (read here, wherever they are in the
 * project), unless the source is newer on disk. The files' times come from the file system when it can tell them.
 */
async function figuresFor(
  fs: ProjectFs,
  project: Awaited<ReturnType<typeof collectProject>>,
  refs: Reference[],
  mainRel: string,
  engine: EngineName,
  rules: ReadonlySet<string>,
  overrides?: Map<string, Uint8Array>,
  limits?: CollectLimits,
): Promise<{ requests: FigureRequest[]; sites: FigureSites; replaced: FigureRequest[]; found: string[]; notes: TexDiagnostic[] }> {
  if (refs.length === 0) {
    return { requests: [], sites: new Map(), replaced: [], found: [], notes: [] };
  }
  const candidates = figureCandidates(refs, new Set(project.files.map((f) => f.path)), mainRel, engine, rules);
  if (candidates.requests.length === 0) {
    return { requests: [], sites: candidates.sites, replaced: [], found: [], notes: candidates.notes };
  }
  // The user's own files under the output names, wherever they are in the project: each is its own reference.
  await collectReferenced(fs, project, candidates.requests.flatMap((r) => r.outputs.map((o) => [o])), overrides, limits);
  const have = new Set(project.files.map((f) => f.path));
  const stat = fs.stat;
  const mtime = async (rel: string) => (stat ? (await stat(rel).catch(() => undefined))?.mtime : undefined);
  const { requests, replaced } = await withUsersOutputs(candidates.requests, have, mtime);
  // The files each SVG's <image> elements name (inside the project only), collected as references; a nested SVG
  // image can name more, so a few rounds.
  for (const request of requests.filter((r) => r.kind === 'svg')) {
    let found = { uses: [] as string[], wanted: [] as string[] };
    // Four rounds of collecting, and a scan after the last, so the files the last round brought are used.
    for (let round = 0; round <= 4; round++) {
      const bytes = new Map(project.files.map((f) => [f.path, f.data]));
      found = svgImageUses(request.source, (p) => bytes.get(p));
      if (found.wanted.length === 0 || round === 4) {
        break;
      }
      const before = project.files.length;
      await collectReferenced(fs, project, found.wanted.map((p) => [p]), overrides, limits);
      if (project.files.length === before) {
        break;
      }
    }
    if (found.uses.length > 0) {
      request.uses = found.uses;
    }
  }
  return { requests, sites: candidates.sites, replaced, found: candidates.requests.map((r) => r.source), notes: candidates.notes };
}

/**
 * The preamble scan before the compile (docs/DESIGN.md#architecture, #engine-and-data), and the files of the packages it needs
 * from installed sets beyond the core, which go into the compile's own texmf tree.
 */
async function scanAndMount(
  prepared: PreparedCompile,
  packages: PackageContext,
  mountSets?: ReadonlySet<string>,
  askFiles?: ReadonlySet<string>,
): Promise<void> {
  const job = prepared.job;
  // Any project file can be read: the walk reads .tex files, the project's own packages, and a file an input
  // command names exactly, whatever its extension.
  const text = new Map(job.files.map((f) => [f.path, f.data]));
  const decode = (rel: string) => {
    const data = text.get(rel);
    // A file of another extension over the walk's limit (a figure written as TeX code) is not decoded at all.
    if (!data || (!/\.(tex|ltx|sty|cls|def|cfg|clo)$/i.test(rel) && data.length > OTHER_FILE_LIMIT)) {
      return undefined;
    }
    return new TextDecoder().decode(data);
  };
  // Only the files TeX reads for this root: other .tex files in the folder (a second example, a manual) are not
  // its input.
  const codes = new Map<string, TexCode>();
  const work: ScanWork = { steps: 0, exhausted: false };
  const files = scannedFiles(job.main, job.files.map((f) => f.path), decode, codes, work);
  const own = files.flatMap((rel) => packageRequests(decode(rel) ?? '', rel, rel === job.main, codes.get(rel)));
  // A bibliography style that a class sets shows only in the previous compile's .aux files.
  const aux = (job.state ?? []).filter((f) => /\.aux$/i.test(f.path)).map((f) => new TextDecoder().decode(f.data));
  // Files an earlier compile's log reported as not found that the user's package folder holds: a package the walk
  // did not see (loaded through a macro it does not know, or by the project's own package). Asked for here, they
  // go into this compile like the document's own.
  // Only names an installed set that is no image still holds: a file since removed from the folder is no notice.
  const stillHeld = (file: string) => packages.installed.some((i) => !('image' in i) && file in i.set.index.files);
  const asked: PackageRequest[] = [...(askFiles ?? [])].filter(stillHeld).map((file) => ({
    command: '\\RequirePackage',
    name: file,
    candidates: [file],
    options: '',
    file: job.main,
    line: 0,
  }));
  const requests = [...own, ...auxStyleRequests(own, aux, job.main), ...asked];
  const scan = scanPackages(requests, {
    projectFiles: job.files.map((f) => f.path),
    mainRel: job.main,
    core: packages.core,
    installed: packages.installed.map((i) => i.set),
    elsewhere: packages.elsewhere,
  });
  const glossaries = makeglossariesLine(decode(job.main) ?? '');
  if (glossaries !== undefined && requests.some((r) => /^glossaries/.test(r.name))) {
    scan.outside.push({
      name: 'glossaries',
      program: 'makeglossaries, a Perl script (for \\makeglossaries)',
      advice: 'use \\makenoidxglossaries and \\printnoidxglossaries instead, which need no program',
      file: job.main,
      line: glossaries,
    });
  }
  const texmf: ProjectFile[] = [];
  const images: DataImageRef[] = [];
  for (const installed of packages.installed) {
    const needed = [...(scan.needed.get(installed.set.id) ?? [])];
    if ('image' in installed) {
      // A data image is mounted whole when the scan needs one of its packages, or when an earlier compile's
      // "not found" named one of its files (mountSets): files its packages load indirectly are then found too.
      if (needed.length > 0 || mountSets?.has(installed.set.id)) {
        images.push(installed.image);
      }
      continue;
    }
    for (const pkg of needed) {
      for (const rel of installed.set.index.packages[pkg]?.files ?? []) {
        texmf.push({ path: rel, data: await installed.read(rel) });
      }
    }
  }
  if (texmf.length > 0) {
    job.texmfFiles = texmf;
    prepared.bytes += texmf.reduce((n, f) => n + f.data.length, 0);
  }
  if (images.length > 0) {
    job.dataImages = images;
  }
  // Every image installed now: the engine host forgets the others (a removed or updated add-on).
  job.knownImages = packages.installed.flatMap((i) => ('image' in i ? [imageKey(i.image)] : []));
  prepared.packageScan = scan;
  if (work.exhausted) {
    prepared.scanStopped = true;
  }
  prepared.packages = packages;
}

/**
 * The ways a log (and BibTeX's .blg) names a file that could not be found, each with the file names it gives, as
 * the engine writes them:
 * - LaTeX's "File `x' not found" (also a missing \usepgfmodule, class option file, inputenc .def or Beamer theme),
 *   fontenc's "Encoding file `x' not found", and biblatex's "File 'x.lbx' not found!";
 * - TeX's own "I can't find file `x'" (a missing \usepgfplotslibrary: pgflibrarypgfplots.x.code.tex, and the
 *   tikzlibrarypgfplots.x.code.tex it looked for first);
 * - TikZ's "I looked for files named x and y, but neither ..." (\usetikzlibrary) and pgf's "I looked for the file
 *   named x, but ..." (\usepgflibrary);
 * - LaTeX's font information "No file x.fd." (a font family with no definition file), by the name as written;
 * - babel's "Unknown option 'x'", whose file would be x.ldf, and biblatex's "Style 'x' not found", whose files
 *   would be x.bbx and x.cbx;
 * - BibTeX's "I couldn't open style file x", and pdfTeX's Type 1 font file it cannot open (kind 'font').
 * A name only counts when an installed set holds it (filesForNotFound, imagesForNotFound).
 */
const NOT_FOUND: { re: RegExp; names: (m: RegExpMatchArray) => string[]; font?: boolean }[] = [
  { re: /(?:File|file) [`']([^'`\n]{1,256})' not found/g, names: (m) => [m[1]] },
  // A pgfplots library x is looked for as tikzlibrarypgfplots.x.code.tex, then as pgflibrarypgfplots.x.code.tex,
  // which alone the message names: both are taken.
  {
    re: /I can't find file `([^'\n]{1,256})'/g,
    names: (m) => [m[1], ...[m[1].replace(/^pgflibrary(pgfplots\..+\.code\.tex)$/, 'tikzlibrary$1')].filter((n) => n !== m[1])],
  },
  { re: /I looked for files named (\S{1,256}) and (\S{1,256}?), but/g, names: (m) => [m[1], m[2]] },
  { re: /I looked for the file named (\S{1,256}?), but/g, names: (m) => [m[1]] },
  // Only the name as LaTeX writes it (T1uag.fd). TeX already has a PDF here, with a substituted font; a lower-case
  // file of the same name can belong to a font the data sets do not hold whole, and mounting it would lose that PDF.
  { re: /No file (\S{1,256}\.fd)\./g, names: (m) => [m[1]] },
  { re: /Package babel Error: Unknown option '([^'\s]{1,64})'/g, names: (m) => [`${m[1]}.ldf`] },
  { re: /Package biblatex Error: Style '([^'\s]{1,64})' not found/g, names: (m) => [`${m[1]}.bbx`, `${m[1]}.cbx`] },
  { re: /I couldn't open style file (\S{1,256})/g, names: (m) => [m[1]] },
  { re: /\(file ([^)\s]{1,256})\): cannot open Type 1 font file/g, names: (m) => [m[1]], font: true },
];

/**
 * The file names (no folder) of the packed fonts the result reports as damaged (CompileResult.damaged): pdfTeX
 * reports each as a font file it "cannot open", which is not a missing file, so no help or add-on is offered for it.
 */
function damagedNames(result: Pick<CompileResult, 'damaged'>): Set<string> {
  return new Set((result.damaged ?? []).map((p) => p.slice(p.lastIndexOf('/') + 1)));
}

/** The files the compile's log and .blg report as not found (a bare name gets ".tex"), damaged fonts left out. */
export function notFoundFiles(result: Pick<CompileResult, 'log' | 'blg' | 'damaged'>): string[] {
  const log = `${result.log}\n${result.blg ?? ''}`;
  const damaged = damagedNames(result);
  const out: string[] = [];
  for (const kind of NOT_FOUND) {
    for (const m of log.matchAll(kind.re)) {
      for (const name of kind.names(m)) {
        if (!(kind.font && damaged.has(name))) {
          out.push(name.includes('.') ? name : `${name}.tex`);
        }
      }
    }
  }
  return out;
}

/**
 * The files this compile's log reports as not found that an installed set which is not an image holds (the
 * user's package folder): the scan did not see the request (docs/DESIGN.md#engine-and-data), so the next compile
 * asks for them (the askFiles option) and their package goes into it. The runner asks for each file once per
 * document, so a file that is still not found does not start another compile.
 */
export function filesForNotFound(result: CompileResult, prepared: PreparedCompile): string[] {
  const packages = prepared.packages;
  if (!packages) {
    return [];
  }
  const held = packages.installed.filter((i) => !('image' in i)).map((i) => i.set.index.files);
  return [...new Set(notFoundFiles(result))].filter((f) => held.some((files) => f in files));
}

/** fontspec's message for a font name XeTeX cannot find ("The font "X" cannot be found"). */
const MISSING_FONT_NAME = /The font "([^"]+)" cannot be\s+found/;

/**
 * The installed data images that hold a file this compile's log reports as not found, and that the compile did
 * not mount: a package loaded one of their files indirectly, or a font's Type 1 file is there. A font
 * that fontspec cannot find by name names no file, so every installed image with OpenType or TrueType fonts that
 * is not mounted yet is offered. The next compile mounts them.
 */
export function imagesForNotFound(result: CompileResult, prepared: PreparedCompile): string[] {
  const packages = prepared.packages;
  if (!packages) {
    return [];
  }
  const mounted = new Set((prepared.job.dataImages ?? []).map((i) => i.id));
  const log = `${result.log}\n${result.blg ?? ''}`;
  const files = notFoundFiles(result);
  const byName = MISSING_FONT_NAME.test(log);
  const out = new Set<string>();
  for (const installed of packages.installed) {
    if (!('image' in installed) || mounted.has(installed.set.id)) {
      continue;
    }
    const held = installed.set.index.files;
    if (files.some((f) => f in held) || (byName && Object.keys(held).some((f) => /\.(otf|ttf)$/i.test(f)))) {
      out.add(installed.set.id);
    }
  }
  return [...out];
}

/**
 * An error that names a file TeX or BibTeX could not find, in any of NOT_FOUND's wordings, names the package and
 * data set that have it (the first of its names that a set holds).
 */
function withPackageHint(d: TexDiagnostic, prepared: PreparedCompile): TexDiagnostic {
  const packages = prepared.packages;
  if (!packages) {
    return d;
  }
  const sets = [
    ...packages.installed.map((i) => ({ label: i.set.label, files: i.set.index.files })),
    ...packages.elsewhere.map((e) => ({ label: e.label, files: e.files })),
  ];
  for (const file of notFoundFiles({ log: d.message, blg: null })) {
    const where = sets.find((s) => file in s.files);
    if (where) {
      return { ...d, message: `${d.message} (${file} is in package ${where.files[file]}, in the ${where.label})` };
    }
  }
  return d;
}

/** The in-memory root document for a Markdown file: "notes.md" -> "notes.tex", in the same folder. */
export function generatedMainFor(markdownRel: string): string {
  return `${markdownRel.replace(/\.(md|markdown|mdown|mkd|mkdn)$/i, '')}.tex`;
}

/**
 * A compile of a converted Markdown file. The generated LaTeX is handed over as an unsaved file, so it never
 * touches the disk and wins over a real file of the same name; the rest of the folder (figures, .bib files) is
 * collected as for a .tex document.
 */
export async function prepareMarkdownCompile(options: {
  fs: ProjectFs;
  markdownRel: string;
  latex: string;
  lineMap: number[];
  engine: 'pdflatex' | 'xelatex';
  overrides?: Map<string, Uint8Array>;
  previous?: DocumentState;
  pass?: 'quick' | 'full';
  limits?: CollectLimits;
  packages?: PackageContext;
  mountSets?: ReadonlySet<string>;
  askFiles?: ReadonlySet<string>;
  nextPass?: NextPassContext;
  /** For SyncTeX, carried in the result's markdown origin. */
  bodyStartLine?: number;
  appendix?: { file: string; map: number[] };
}): Promise<PreparedCompile> {
  const mainRel = generatedMainFor(options.markdownRel);
  const overrides = new Map(options.overrides ?? []);
  overrides.set(mainRel, new TextEncoder().encode(options.latex));
  const prepared = await prepareCompile({
    fs: options.fs,
    mainRel,
    engineSetting: options.engine,
    overrides,
    previous: options.previous,
    pass: options.pass,
    limits: options.limits,
    packages: options.packages,
    mountSets: options.mountSets,
    askFiles: options.askFiles,
    nextPass: options.nextPass,
  });
  return {
    ...prepared,
    markdown: { source: options.markdownRel, lineMap: options.lineMap, bodyStartLine: options.bodyStartLine, latex: options.latex, appendix: options.appendix },
  };
}

export function diagnosticsFor(result: CompileResult, prepared: PreparedCompile): TexDiagnostic[] {
  const all = texAndBibDiagnostics(result, prepared);
  const md = prepared.markdown;
  if (!md) {
    return all;
  }
  return all.map((d) =>
    d.file === prepared.job.main ? { ...d, file: md.source, line: d.line > 0 ? latexToMarkdownLine(md, d.line) : 0 } : d,
  );
}

function texAndBibDiagnostics(result: CompileResult, prepared: PreparedCompile): TexDiagnostic[] {
  // A quick pass on a stored preamble format logs only the body: the preamble's own problems come from the
  // log of the run that made the format, kept with it, and go first, as in a normal pass's log.
  const tex = [...(result.preamble ? parseTexLog(result.preamble.log, prepared.job.main) : []), ...parseTexLog(result.log, prepared.job.main)];
  const bibs = prepared.job.files
    .filter((f) => /\.bib$/i.test(f.path))
    .map((f) => ({ path: f.path, text: new TextDecoder().decode(f.data) }));
  // A style file the scan already lists as missing is not listed again from BibTeX's error.
  const listed = new Set((prepared.packageScan?.missing ?? []).map((m) => m.file));
  const bib = (result.blg && result.bibtexRan ? parseBlg(result.blg, bibs, prepared.job.main) : []).filter(
    (d) => !listed.has(/^I couldn't open style file (\S+)/.exec(d.message)?.[1] ?? ''),
  );
  // Damaged TeX data (t1c): the plain message alone, and none of pdfTeX's "cannot open" errors for the fonts
  // concerned, whose help would say the core lacks a font it has.
  const damaged = damagedNames(result);
  const shown = tex.filter((d) => {
    const m = /\(file ([^)\s]+)\): cannot open Type 1 font file/.exec(d.message);
    return !m || !damaged.has(m[1]);
  });
  if (!result.ok && result.error && result.error !== 'cancelled') {
    const first = result.error.split('\n')[0];
    shown.unshift({ file: prepared.job.main, line: 0, severity: 'error', message: result.damaged ? first : `The engine stopped: ${first}`, source: 'TeX' });
  }
  const scan = prepared.packageScan ? scanDiagnostics(prepared.packageScan, prepared.job.main) : [];
  // The figures' own problems, and TeX's problems in a figure's generated file moved to the line that includes it.
  const sites = prepared.figures?.sites ?? new Map();
  const figures = [...(prepared.figures?.notes ?? []), ...figureDiagnostics(result.figures, sites, prepared.figures?.replaced)];
  const placed = prepared.job.figures ? shown.map((d) => onFigureLine(d, prepared.job.figures?.requests, sites)) : shown;
  return [...prepared.confinement, ...scan, ...figures, ...placed.map((d) => withPackageHint(d, prepared)), ...bib.map((d) => withPackageHint(d, prepared))];
}

/**
 * The project files a compile read, for the watched files: its own -recorder list and, for a quick pass on a stored
 * preamble format, the files that format's preamble read, which this pass did not open.
 */
export function mergedReadFiles(result: CompileResult): string[] {
  return result.preamble ? [...new Set([...(result.readFiles ?? []), ...result.preamble.readFiles])].sort() : (result.readFiles ?? []);
}

export function nextState(result: CompileResult, prepared: PreparedCompile): DocumentState {
  return {
    // The one rule for the carried state files, which the engine host's early run predicts too (engineJobs.ts).
    aux: carriedState(prepared.job.state, result),
    bibFingerprints: prepared.bibFingerprints,
    bibtexPending: !result.bibtexRan && (result.bibtexNeeded === true || prepared.job.bibChanged === true),
  };
}
