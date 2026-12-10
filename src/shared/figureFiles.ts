// The files a converted figure becomes, and the limits on converting one (docs/DESIGN.md, "Figures"). Shared by the
// extension (which names the figures a job needs), the engine host (its cache) and the worker (which writes them).
//
// The names are the ones TeX Live's packages look for, so TeX needs no change:
// - epstopdf (loaded by pdftex.def for pdfLaTeX) wants "<name>-eps-converted-to.pdf" in the folder where TeX found
//   the .eps (epstopdf-base.sty, its default suffix and no output folder). With shell escape off it cannot make the
//   file, logs that it did not run, and includes the file anyway, whatever its date. A rule the document declares
//   with \epstopdfDeclareGraphicsRule (for .ps or .eps.gz, say) gets the same kind of name: "<name>-ps-converted-to.pdf",
//   "<name>-eps.gz-converted-to.pdf". Our XeLaTeX rule (xetexEps.ts) uses the same names.
// - svg.sty (in the Extra Packages add-on) wants "svg-inkscape/<name>_svg-tex.pdf" and "<...>.pdf_tex" in its
//   default mode (inkscapelatex=true), and "svg-inkscape/<name>_svg-raw.pdf" with inkscapelatex=false, in TeX's
//   working folder (the main file's folder), whatever folder the .svg is in (its default inkscapepath=basesubdir).
//   The mode can be set in many ways (package options, \svgsetup, each \includesvg, the keys inkscapelatex, latex,
//   tex and inkscape=raw...), so it is not read from the document: all three files are made, and the one TeX does
//   not ask for is never read. If the .svg is newer than these files svg.sty warns once, so they are written after it.

import type { CompileJob, FigureKind, FigureRequest } from './engineJobs';
import { isGzip } from './figures/codecs/gzip';

/**
 * The PostScript figures the EPS converter takes, by extension: EPS, PostScript pages, and both gzipped. graphics.sty
 * reads a final lowercase ".gz" together with the extension before it, so "fig.eps.gz" has the extension ".eps.gz".
 */
export const POSTSCRIPT_EXTENSIONS: readonly string[] = ['.eps.gz', '.ps.gz', '.eps', '.EPS', '.ps', '.PS'];

/** A path's extension as graphics.sty reads it (".eps.gz" for "fig.eps.gz") when it is a PostScript figure's, else null. */
export function postScriptExtension(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return POSTSCRIPT_EXTENSIONS.find((e) => name.length > e.length && name.endsWith(e)) ?? null;
}

/**
 * epstopdf's output for a PostScript figure found at `source` (project-relative): its suffix is
 * "-<extension without the dot>-converted-to", so "fig.eps" gives "fig-eps-converted-to.pdf" and "fig.eps.gz" gives
 * "fig-eps.gz-converted-to.pdf" (epstopdf-base.sty, \SourceExt; our XeLaTeX rule builds the same name).
 */
export function epsOutput(source: string): string {
  const ext = postScriptExtension(source);
  return ext === null ? source : `${source.slice(0, -ext.length)}-${ext.slice(1)}-converted-to.pdf`;
}

/**
 * svg.sty's outputs for an .svg, in the main file's folder: for its default mode the PDF and the LaTeX file that
 * places it (with the text), and for inkscapelatex=false the PDF with the text drawn in it.
 */
export function svgOutputs(source: string, mainRel: string): [string, string, string] {
  const slash = mainRel.lastIndexOf('/');
  const dir = slash < 0 ? '' : `${mainRel.slice(0, slash)}/`;
  const name = source.slice(source.lastIndexOf('/') + 1).replace(/\.svg$/i, '');
  const pdf = `${dir}svg-inkscape/${name}_svg-tex.pdf`;
  return [pdf, `${pdf}_tex`, `${dir}svg-inkscape/${name}_svg-raw.pdf`];
}

/** The outputs a figure of `kind` at `source` becomes. */
export function figureOutputs(kind: FigureKind, source: string, mainRel: string): string[] {
  return kind === 'eps' ? [epsOutput(source)] : svgOutputs(source, mainRel);
}

/**
 * What an output file is: `pdf` (epstopdf's PDF, or svg.sty's PDF for its default mode, drawn without the text),
 * `pdfTex` (the LaTeX file that places that PDF and sets the text) or `raw` (svg.sty's PDF for inkscapelatex=false,
 * with the text drawn as outlines).
 */
export type OutputRole = 'pdf' | 'pdfTex' | 'raw';

/** The role of an output path, by its name. */
export function outputRole(path: string): OutputRole {
  return /\.pdf_tex$/.test(path) ? 'pdfTex' : /_svg-raw\.pdf$/.test(path) ? 'raw' : 'pdf';
}

/**
 * The outputs that belong together: a user's own files win (and are not made) a group at a time. svg.sty's default
 * mode needs its PDF and its .pdf_tex together; the other files stand alone.
 */
export function outputGroups(outputs: readonly string[]): string[][] {
  const pair = outputs.filter((o) => /_svg-tex\.pdf(_tex)?$/.test(o));
  const rest = outputs.filter((o) => !pair.includes(o));
  return [...(pair.length > 0 ? [pair] : []), ...rest.map((o) => [o])];
}

/** `path` with "." and ".." resolved and "\" read as "/"; null when it leaves its root or is absolute. */
function confinedPath(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * The project file an SVG `<image>` names (an href relative to the SVG, as the SVG converter passes it), or null
 * when it is not a relative path inside the project: a URL, an absolute path, or one that climbs out of the project
 * folder. Both the extension (which sends the file) and the converter thread (which looks it up) use this.
 */
export function svgImagePath(source: string, href: string): string | null {
  if (href === '' || /^[a-z][a-z0-9+.-]*:/i.test(href) || /^[\\/]/.test(href)) {
    return null;
  }
  const slash = source.lastIndexOf('/');
  return confinedPath(`${slash < 0 ? '' : source.slice(0, slash + 1)}${href}`);
}

/**
 * Whether an SVG file may hold text, by a byte search: the word "text" anywhere (an element, an entity, a style), or a
 * zero byte (UTF-16, which the search cannot read). False only for a file that certainly has none, so the fonts are
 * not read and sent for plots and icons without text.
 */
export function mayHoldText(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) {
      return true;
    }
    if ((b === 0x74 || b === 0x54) && i + 3 < bytes.length && (bytes[i + 1] | 0x20) === 0x65 && (bytes[i + 2] | 0x20) === 0x78 && (bytes[i + 3] | 0x20) === 0x74) {
      return true;
    }
  }
  return false;
}

/** Whether `bytes` hold the ASCII word `word` (lower case), in any case. */
function holdsWord(bytes: Uint8Array, word: string): boolean {
  const w = [...word].map((c) => c.charCodeAt(0));
  outer: for (let i = 0; i + w.length <= bytes.length; i++) {
    for (let k = 0; k < w.length; k++) {
      if ((bytes[i + k] | 0x20) !== w[k]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * Whether a figure may need the fonts (FIGURE_FONT_FILES): an SVG that may hold text (mayHoldText), or a PostScript
 * program that names a font (the word "font", as in findfont, selectfont or a font's own dictionary) or may run
 * encoded code, where a font's name is not readable (the words "filter" and "exec"). A program's binary data is
 * not read as UTF-16 here, so zero bytes do not count for EPS. A gzipped program always may.
 */
export function mayNeedFonts(kind: FigureKind, bytes: Uint8Array): boolean {
  if (kind === 'svg') {
    return mayHoldText(bytes);
  }
  if (isGzip(bytes)) {
    return true; // gzipped: its words cannot be read without inflating it
  }
  return holdsWord(bytes, 'font') || (holdsWord(bytes, 'filter') && holdsWord(bytes, 'exec'));
}

/** The most files one SVG's `<image>` elements bring in, and their bytes together. */
export const SVG_IMAGE_FILES = 64;
export const SVG_IMAGE_BYTES = 64 * 1024 * 1024;

const HREF = /\b(?:xlink:)?href\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const XML_ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * The relative file names an SVG's `href` attributes give, as the SVG converter will ask for them (character
 * references and URL escapes decoded, any "?query" or "#fragment" cut off). A quick text scan, not the converter's
 * XML reader: a name it misses is only a missing image, which the converter reports.
 */
export function svgImageHrefs(bytes: Uint8Array): string[] {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const out = new Set<string>();
  for (const m of text.matchAll(HREF)) {
    const raw = (m[1] ?? m[2] ?? '').trim();
    if (raw === '' || raw.startsWith('#') || /^data:/i.test(raw)) {
      continue;
    }
    const value = raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      return XML_ENTITY[name.toLowerCase()] ?? all;
    });
    const path = value.split(/[?#]/)[0];
    let decoded = path;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      // kept as written, as the converter does
    }
    if (decoded !== '') {
      out.add(decoded);
    }
  }
  return [...out];
}

/**
 * The fonts the converters draw text with, as paths in the core data: the SVG converter for svg.sty's
 * inkscapelatex=false (and SVG images inside an SVG), the EPS converter for the standard 35 PostScript fonts a
 * program names without embedding them. TeX Gyre's Type 1 fonts (GUST Font License) for the standard families, and
 * URW's Symbol and Dingbats (GPL, no TeX Gyre twin). The engine worker reads them from its own file system and gives
 * them to the converter thread with the first figure that may need them (mayNeedFonts); a font that is not there is
 * left out. The order matters: when two fonts match a family equally well, the first wins, so Heros comes before
 * Heros Condensed.
 */
export const FIGURE_FONT_FILES: readonly string[] = [
  ...['qtm', 'qhv', 'qhvc', 'qcr', 'qpl', 'qbk', 'qcs', 'qag'].flatMap((f) => ['r', 'b', 'ri', 'bi'].map((s) => `/texlive/texmf-dist/fonts/type1/public/tex-gyre/${f}${s}.pfb`)),
  '/texlive/texmf-dist/fonts/type1/public/tex-gyre/qzcmi.pfb',
  '/texlive/texmf-dist/fonts/type1/urw/symbol/usyr.pfb',
  '/texlive/texmf-dist/fonts/type1/urw/zapfding/uzdr.pfb',
];

/** The kind of figure a path is, by its extension, or null. */
export function figureKind(path: string): FigureKind | null {
  return postScriptExtension(path) !== null ? 'eps' : /\.svg$/i.test(path) ? 'svg' : null;
}

/** Every output path of a job's figures, as they are in the engine's file system whether converted or not. */
export function figureOutputPaths(job: Pick<CompileJob, 'figures'>): string[] {
  return (job.figures?.requests ?? []).flatMap((r) => r.outputs);
}

/** Each output path of a job's figures, to the source it was made from (the read files name the source). */
export function figureSources(requests: readonly FigureRequest[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of requests ?? []) {
    for (const o of r.outputs) {
      out.set(o, r.source);
    }
  }
  return out;
}

/** Limits on one figure and on all of a pass's figures (docs/DESIGN.md, "Figures"). */
export interface FigureLimits {
  /** Wall-clock time for one figure, ms. */
  perFigureMs: number;
  /** Wall-clock time for all the figures one pass converts, ms (Infinity: no total). */
  totalMs: number;
}

/** A quick pass converts what it can in 300 ms per figure and 2 s in all; the rest get a placeholder until the next full pass. */
export const QUICK_LIMITS: FigureLimits = { perFigureMs: 300, totalMs: 2000 };
/**
 * A full pass gives each figure 10 s and all of them 60 s, well inside the compile's request time (120 s). Figures past
 * the total get a placeholder; what was converted reaches the cache with the result, so each save converts more.
 */
export const FULL_LIMITS: FigureLimits = { perFigureMs: 10000, totalMs: 60000 };

/** The most figures one job converts or places; the rest are left to TeX, with one note. */
export const MAX_FIGURE_REQUESTS = 500;

/** The limits for a job: a quick pass (one TeX pass, no BibTeX) gets the quick ones. */
export function figureLimits(job: Pick<CompileJob, 'maxPasses' | 'bibtex'>): FigureLimits {
  return job.maxPasses === 1 && job.bibtex === 'never' ? QUICK_LIMITS : FULL_LIMITS;
}

/**
 * The largest source of each kind the converter reads, bytes. For a gzipped PostScript figure the cap holds for the
 * file and again for what it inflates to.
 */
export const SOURCE_CAP_BYTES: Record<FigureKind, number> = { svg: 20 * 1024 * 1024, eps: 50 * 1024 * 1024 };
/** The largest output the converter may write for one figure, bytes. */
export const OUTPUT_CAP_BYTES = 100 * 1024 * 1024;
/**
 * The memory budget a converter keeps for its own data (stacks, strings, decoded images), bytes: well below the
 * converter thread's heap (512 MB, figureThread.ts), which also holds the source, the drawing and the PDF, so a
 * large file fails cleanly, and the same way each time, before the thread runs out of memory.
 */
export const CONVERTER_MEMORY_BYTES = 320 * 1024 * 1024;

/** The largest page side of a figure, in points: PDF's page-size limit, and below TeX's largest dimension. */
export const MAX_PAGE_SIDE = 14400;
/** The smallest page side of a figure, in points. */
export const MIN_PAGE_SIDE = 0.5;

/**
 * Each converter's version, part of every cache key: a new converter makes new outputs. Raise a kind's number with
 * any change to its converter, and both with a change to the PDF writer that changes their bytes.
 */
export const CONVERTER_VERSION: Record<FigureKind, number> = {
  eps: 4,
  svg: 2,
};
