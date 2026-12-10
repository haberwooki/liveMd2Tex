// Which of a document's figures the engine converts before TeX runs (docs/DESIGN.md, "Figures"), and how the
// outcome is shown. Pure functions: the pipeline gives the references the scan found (confine.ts), the project's
// files, and the files' times when it can read them.
//
// - \includegraphics: the file TeX will pick, by graphics' own order (each extension in the driver's list, in each
//   search folder), is a PostScript figure: it becomes "<name>-<extension>-converted-to.pdf" beside it. On pdfLaTeX
//   epstopdf includes it: an .eps always, and any other (.ps, .eps.gz...) only when the document declares an
//   epstopdf rule for its extension, since pdftex.def has none (TeX stops with "Unknown graphics extension"). On
//   XeLaTeX our own graphics rule includes it (src/engine-host/engine/xetexEps.ts), for .eps, .EPS, .ps, .PS,
//   .eps.gz and .ps.gz.
// - \includesvg on either engine: the .svg svg.sty finds (in \svgpath's folders, then \graphicspath's) becomes
//   "svg-inkscape/<name>_svg-tex.pdf" and its ".pdf_tex" in the main file's folder.
// - A file of the user's under those names wins, unless the source is newer on disk: then ours replaces it, with a note.

import { posix } from 'node:path';
import type { EngineName, FigureOutcome, FigureRequest } from '../../shared/engineJobs';
import { figureOutputs, MAX_FIGURE_REQUESTS, outputGroups, postScriptExtension, SVG_IMAGE_BYTES, SVG_IMAGE_FILES, svgImageHrefs, svgImagePath } from '../../shared/figureFiles';
import type { TexDiagnostic } from '../diagnostics/logParser';
import type { Reference } from './confine';

/** pdftex.def's graphics extensions, in the order \includegraphics tries them for a name without one. */
export const PDFTEX_GRAPHICS = ['.pdf', '.png', '.jpg', '.mps', '.jpeg', '.jbig2', '.jb2', '.PDF', '.PNG', '.JPG', '.JPEG', '.JBIG2', '.JB2', '.eps'];

/**
 * xetex.def's graphics extensions, in the order \includegraphics tries them for a name without one (PostScript
 * before .eps, unlike pdftex.def).
 */
export const XETEX_GRAPHICS = ['.pdf', '.PDF', '.ai', '.AI', '.png', '.PNG', '.jpg', '.JPG', '.jpeg', '.JPEG', '.jp2', '.JP2', '.jpf', '.JPF', '.bmp', '.BMP', '.ps', '.PS', '.eps', '.EPS', '.mps', '.MPS'];

/** The graphics extensions an engine's driver tries, in its order. */
function graphicsExtensions(engine: EngineName): string[] {
  return engine === 'xelatex' ? XETEX_GRAPHICS : PDFTEX_GRAPHICS;
}

/** The gzipped PostScript extensions our XeLaTeX rule adds to xetex.def's. */
const XETEX_GZIP = ['.eps.gz', '.ps.gz'];

/**
 * The PostScript figures an engine's route converts: on pdfLaTeX ".eps" (epstopdf's own rule) and each extension the
 * document gives an epstopdf rule (`rules`); on XeLaTeX every PostScript extension, all of which our rule takes.
 */
function isEpsFor(engine: EngineName, path: string, rules: ReadonlySet<string>): boolean {
  const ext = postScriptExtension(path);
  return ext !== null && (engine === 'xelatex' || ext === '.eps' || rules.has(ext));
}

/** A name's extension as graphics.sty reads it: the last one, or with a final lowercase ".gz" the last two. */
function graphicsExtension(name: string): string | undefined {
  const base = name.slice(name.lastIndexOf('/') + 1);
  return /\.[^./]+\.gz$/.exec(base)?.[0] ?? /\.[^./]+$/.exec(base)?.[0];
}

/** Where a figure is included: each line that names it. */
export type FigureSites = Map<string, { file: string; line: number }[]>;

/** The file a figure reference resolves to, as TeX would find it on `engine`, or null. */
export function resolveFigure(ref: Reference, has: (path: string) => boolean, engine: EngineName = 'pdflatex', rules: ReadonlySet<string> = new Set()): string | null {
  const bases = ref.bases ?? [];
  if (ref.command === 'includesvg') {
    for (const b of bases) {
      const p = /\.svg$/i.test(b) ? b : `${b}.svg`;
      if (has(p)) {
        return p;
      }
    }
    return null;
  }
  if (ref.command !== 'includegraphics') {
    return null;
  }
  const extensions = graphicsExtensions(engine);
  // A name whose extension has a rule is taken as it is: the driver's list, the document's epstopdf rules on
  // pdfLaTeX, our gzip rules on XeLaTeX.
  const ext = graphicsExtension(ref.target);
  const ruled = [...extensions, ...(engine === 'xelatex' ? XETEX_GZIP : rules)];
  if (ext !== undefined && ruled.some((e) => e.toLowerCase() === ext.toLowerCase())) {
    return bases.find(has) ?? null;
  }
  for (const e of extensions) {
    for (const b of bases) {
      if (has(`${b}${e}`)) {
        return `${b}${e}`;
      }
    }
  }
  return null;
}

/**
 * The figures to request for these references: one request per source, with the lines that include it. PostScript
 * figures on both engines (epstopdf on pdfLaTeX, our graphics rule on XeLaTeX), SVG on both. On pdfLaTeX only ".eps"
 * and the extensions in `rules` (the document's \epstopdfDeclareGraphicsRule): pdftex.def has no rule for the
 * others (".EPS", ".ps", ".eps.gz"...), so they are left to TeX. On XeLaTeX every PostScript extension. At
 * most MAX_FIGURE_REQUESTS figures; the rest are left to TeX, with one note. Two .svg files with the same name share
 * svg.sty's output name: the later one's PDF is the one both lines show, with a note.
 */
export function figureCandidates(
  references: readonly Reference[],
  files: ReadonlySet<string>,
  mainRel: string,
  engine: EngineName,
  rules: ReadonlySet<string> = new Set(),
): { requests: FigureRequest[]; sites: FigureSites; notes: TexDiagnostic[] } {
  const requests = new Map<string, FigureRequest>();
  const sites: FigureSites = new Map();
  const notes: TexDiagnostic[] = [];
  const byOutput = new Map<string, string>();
  const has = (p: string) => files.has(posix.normalize(p));
  let over = 0;
  for (const ref of references) {
    const found = resolveFigure(ref, has, engine, rules);
    if (found === null) {
      continue;
    }
    const kind = ref.command === 'includesvg' ? 'svg' : isEpsFor(engine, found, rules) ? 'eps' : null;
    if (kind === null) {
      continue;
    }
    const source = posix.normalize(found);
    if (!requests.has(source)) {
      if (requests.size >= MAX_FIGURE_REQUESTS) {
        if (over++ === 0) {
          notes.push({ file: ref.file, line: ref.line, severity: 'info', message: `This document has more than ${MAX_FIGURE_REQUESTS} .eps and .svg figures; the preview converts the first ${MAX_FIGURE_REQUESTS} and leaves the rest to TeX.`, source: 'liveMd2Tex' });
        }
        continue;
      }
      const outputs = figureOutputs(kind, source, mainRel);
      const other = byOutput.get(outputs[0]);
      if (other !== undefined) {
        notes.push({ file: ref.file, line: ref.line, severity: 'info', message: `${posix.basename(source)} and ${other} have the same name, so svg.sty reads one PDF for both: this line and the other show the same figure.`, source: 'liveMd2Tex' });
      }
      byOutput.set(outputs[0], source);
      requests.set(source, { source, kind, outputs });
    }
    sites.set(source, [...(sites.get(source) ?? []), { file: ref.file, line: ref.line }]);
  }
  return { requests: [...requests.values()], sites, notes };
}

/**
 * The project files an SVG's `<image>` elements name (figureFiles.ts, svgImageHrefs and svgImagePath), including
 * those of SVG images inside it, three levels deep as the converter goes; a nested SVG's names are read from the
 * outer SVG's folder, as the converter reads them. `uses`: the files the project holds (at most SVG_IMAGE_FILES,
 * SVG_IMAGE_BYTES together); `wanted`: names the project does not hold yet, for the pipeline to collect (with
 * `uses`, at most SVG_IMAGE_FILES names).
 */
export function svgImageUses(source: string, bytesOf: (path: string) => Uint8Array | undefined): { uses: string[]; wanted: string[] } {
  const uses: string[] = [];
  const wanted: string[] = [];
  const seen = new Set<string>([source]);
  let bytes = 0;
  let level: Uint8Array[] = [];
  const top = bytesOf(source);
  if (top) {
    level.push(top);
  }
  for (let depth = 0; depth <= 3 && level.length > 0; depth++) {
    const next: Uint8Array[] = [];
    for (const svg of level) {
      for (const href of svgImageHrefs(svg)) {
        const path = svgImagePath(source, href);
        if (path === null || seen.has(path)) {
          continue;
        }
        seen.add(path);
        const data = bytesOf(path);
        if (!data) {
          // At most SVG_IMAGE_FILES names in all, so a file naming thousands of images cannot make each compile
          // look for thousands of files.
          if (uses.length + wanted.length < SVG_IMAGE_FILES) {
            wanted.push(path);
          }
          continue;
        }
        if (uses.length >= SVG_IMAGE_FILES || bytes + data.length > SVG_IMAGE_BYTES) {
          continue;
        }
        uses.push(path);
        bytes += data.length;
        if (/\.svg$/i.test(path) && depth < 3) {
          next.push(data);
        }
      }
    }
    level = next;
  }
  return { uses, wanted };
}

/** A file's time on disk, ms, or undefined when the file system cannot tell. */
export type StatTime = (path: string) => Promise<number | undefined>;

/**
 * The requests to send, given the user's own files, a group of outputs at a time (outputGroups: svg.sty's PDF and
 * .pdf_tex together): a group the user has is left out of the request (their files win), unless the source is newer
 * than one of them on disk; then ours replace them, and the note says so. A request with no group left is dropped.
 */
export async function withUsersOutputs(requests: FigureRequest[], files: ReadonlySet<string>, mtime: StatTime): Promise<{ requests: FigureRequest[]; replaced: FigureRequest[] }> {
  const out: FigureRequest[] = [];
  const replaced: FigureRequest[] = [];
  for (const r of requests) {
    const keep: string[] = [];
    const stale: string[] = [];
    for (const group of outputGroups(r.outputs)) {
      if (!group.every((o) => files.has(o))) {
        keep.push(...group);
        continue;
      }
      const source = await mtime(r.source);
      const outputs = await Promise.all(group.map(mtime));
      if (source !== undefined && outputs.some((t) => t !== undefined && t < source)) {
        keep.push(...group);
        stale.push(...group);
      }
    }
    if (keep.length === 0) {
      continue;
    }
    // In the order figureOutputs gives.
    const outputs = r.outputs.filter((o) => keep.includes(o));
    const request = { ...r, outputs, ...(stale.length > 0 ? { replace: true } : {}) };
    out.push(request);
    if (stale.length > 0) {
      replaced.push({ ...request, outputs: r.outputs.filter((o) => stale.includes(o)) });
    }
  }
  return { requests: out, replaced };
}

/** A converter's note that a figure's text was left out (the EPS and SVG converters' wordings, when no font draws it). */
const MISSING_TEXT = /its text was not drawn|text is not drawn/;

/** What to do about a figure that got a placeholder: plain advice for its kind. */
function advice(outcome: FigureOutcome): string {
  if (outcome.failure?.limit) {
    return 'A placeholder box stands in for it until the next full compile (a save) converts it.';
  }
  return outcome.kind === 'eps'
    ? 'A placeholder box stands in for it. Put a PDF copy beside it, with the same name, and include the figure without its extension.'
    : 'A placeholder box stands in for it. Save a PDF copy of the figure and include that with \\includegraphics.';
}

/**
 * The Problems for a job's figures: a warning on each line that includes a figure that got a placeholder (or an
 * information note, when only a time limit ran out), the converter's own notes on the figure's file, and a note for
 * each user's file that a newer source replaced.
 */
export function figureDiagnostics(outcomes: readonly FigureOutcome[] | undefined, sites: FigureSites, replaced: readonly FigureRequest[] = []): TexDiagnostic[] {
  const out: TexDiagnostic[] = [];
  for (const o of outcomes ?? []) {
    const where = sites.get(o.source) ?? [];
    const name = posix.basename(o.source);
    if (o.status === 'placeholder' && o.failure) {
      const at = o.failure.line !== undefined ? ` (line ${o.failure.line})` : '';
      const message = `${name}: ${o.failure.message}${at}. ${advice(o)}`;
      for (const s of where.length > 0 ? where : [{ file: o.source, line: 0 }]) {
        out.push({ file: s.file, line: s.line, severity: o.failure.limit ? 'info' : 'warning', message, source: 'liveMd2Tex' });
      }
    }
    for (const w of o.warnings ?? []) {
      // Text left out of a figure is worth a warning where the figure is included; other notes go on the figure.
      if (MISSING_TEXT.test(w.message)) {
        for (const s of where.length > 0 ? where : [{ file: o.source, line: w.line ?? 0 }]) {
          out.push({ file: s.file, line: s.line, severity: 'warning', message: `${name}: ${w.message}`, source: 'liveMd2Tex' });
        }
        continue;
      }
      out.push({ file: o.source, line: w.line ?? 0, severity: 'info', message: `${name}: ${w.message}`, source: 'liveMd2Tex' });
    }
  }
  for (const r of replaced) {
    for (const s of sites.get(r.source) ?? [{ file: r.source, line: 0 }]) {
      out.push({
        file: s.file,
        line: s.line,
        severity: 'info',
        message: `${posix.basename(r.source)} is newer than ${r.outputs.map((o) => posix.basename(o)).join(' and ')} in the project, so the preview converts it again and uses its own copy.`,
        source: 'liveMd2Tex',
      });
    }
  }
  return out;
}

/**
 * A TeX problem reported in a figure's generated file (the .pdf_tex svg.sty reads, which is not on disk): shown on
 * the line that includes the figure instead, naming the file.
 */
export function onFigureLine(d: TexDiagnostic, requests: readonly FigureRequest[] | undefined, sites: FigureSites): TexDiagnostic {
  const request = (requests ?? []).find((r) => r.outputs.some((o) => posix.normalize(o) === posix.normalize(d.file)));
  if (!request) {
    return d;
  }
  const site = sites.get(request.source)?.[0];
  return { ...d, file: site?.file ?? request.source, line: site?.line ?? 0, message: `${d.message} (in the text of ${posix.basename(request.source)})` };
}
