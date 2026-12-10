// A figure that could not be converted gets a placeholder (docs/DESIGN.md, "Figures"): a gray box of the figure's
// own size with a cross, so the page keeps its layout, and a warning on the line that includes it. The size comes
// from the figure's header: an EPS file's %%BoundingBox, an SVG file's width, height or viewBox. This file also
// writes the small LaTeX file svg.sty reads beside an SVG figure's PDF (the ".pdf_tex"), for placeholders and
// converted figures alike. It runs in the engine worker, which starts for every compile, so it writes the
// placeholder's few PDF objects itself instead of loading the PDF writer, which comes only with the converters.

import type { FigureKind } from '../../shared/engineJobs';
import { MAX_PAGE_SIDE, MIN_PAGE_SIDE } from '../../shared/figureFiles';
import { gunzipHead, isGzip } from '../../shared/figures/codecs/gzip';

/** A figure's size in PDF points (1/72 in), and its box when the header gives one. */
export interface FigureSize {
  width: number;
  height: number;
}

/** The size used when the header gives none: 100 × 100 points. */
export const DEFAULT_SIZE: FigureSize = { width: 100, height: 100 };

/** Only this much of a file is read for its size. */
const HEAD_BYTES = 64 * 1024;

const latin1 = (b: Uint8Array, start = 0, end = b.length): string => Buffer.from(b.buffer, b.byteOffset + start, Math.max(0, Math.min(b.length, end) - start)).toString('latin1');

/**
 * The PostScript part of an EPS file: after a DOS binary header (C5 D0 D3 C6), the section it points to. Of a gzipped
 * file (.eps.gz, .ps.gz), only its first HEAD_BYTES inflated (our own inflate, stopped there), so a box given
 * "(atend)" is not found and the placeholder gets the default size.
 */
function postScriptPart(file: Uint8Array): Uint8Array {
  const bytes = isGzip(file) ? (gunzipHead(file, HEAD_BYTES) ?? new Uint8Array(0)) : file;
  if (bytes.length >= 30 && bytes[0] === 0xc5 && bytes[1] === 0xd0 && bytes[2] === 0xd3 && bytes[3] === 0xc6) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const start = view.getUint32(4, true);
    const length = view.getUint32(8, true);
    if (start < bytes.length) {
      return bytes.subarray(start, Math.min(bytes.length, start + length));
    }
  }
  return bytes;
}

/** An EPS file's %%BoundingBox (the first one with numbers; "(atend)" sends the search to the file's end). */
export function epsBoundingBox(bytes: Uint8Array): [number, number, number, number] | null {
  const ps = postScriptPart(bytes);
  const find = (text: string): [number, number, number, number] | null => {
    for (const m of text.matchAll(/^%%BoundingBox:[ \t]*([^\r\n]*)/gm)) {
      const v = m[1].trim().split(/\s+/).map(Number);
      if (v.length === 4 && v.every(Number.isFinite) && v[2] > v[0] && v[3] > v[1]) {
        return [v[0], v[1], v[2], v[3]];
      }
    }
    return null;
  };
  return find(latin1(ps, 0, HEAD_BYTES)) ?? (ps.length > HEAD_BYTES ? find(latin1(ps, ps.length - HEAD_BYTES)) : null);
}

/** Points per unit of an SVG length (CSS: 96 px = 1 in = 72 points). Relative units are not lengths here. */
const SVG_UNITS: Record<string, number> = { '': 0.75, px: 0.75, pt: 1, pc: 12, in: 72, cm: 72 / 2.54, mm: 72 / 25.4, q: 72 / 101.6 };

/** An SVG length in points, or null (a percentage, an em, or no number). */
function svgLength(value: string | undefined): number | null {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)\s*$/.exec(value ?? '');
  if (!m) {
    return null;
  }
  const unit = SVG_UNITS[m[2].toLowerCase()];
  const v = Number(m[1]) * (unit ?? Number.NaN);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** An SVG file's size from its root element: width and height, else the viewBox in px. Null when neither is there. */
export function svgSize(bytes: Uint8Array): FigureSize | null {
  const head = latin1(bytes, 0, HEAD_BYTES);
  const tag = /<svg\b([^>]*)>/i.exec(head.replace(/<!--[\s\S]*?-->/g, ''));
  if (!tag) {
    return null;
  }
  const attr = (name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(tag[1])?.slice(2, 4).find((v) => v !== undefined);
  const box = (attr('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
  const view = box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0 ? { width: box[2] * 0.75, height: box[3] * 0.75 } : null;
  let width = svgLength(attr('width'));
  let height = svgLength(attr('height'));
  if (width === null && height === null) {
    return view;
  }
  // One length given: the other follows the viewBox's proportions, or equals it.
  if (width === null) {
    width = view ? (height as number) * (view.width / view.height) : height;
  } else if (height === null) {
    height = view ? width * (view.height / view.width) : width;
  }
  return { width: width as number, height: height as number };
}

/** The size of a figure from its header, or the default size. Never throws. */
export function figureSize(kind: FigureKind, bytes: Uint8Array | null): FigureSize {
  if (!bytes) {
    return DEFAULT_SIZE;
  }
  try {
    const b = kind === 'eps' ? epsBoundingBox(bytes) : null;
    const s = kind === 'eps' ? (b ? { width: b[2] - b[0], height: b[3] - b[1] } : null) : svgSize(bytes);
    // A size TeX or a PDF page cannot take (or a unit typo) becomes the default.
    const fits = (v: number) => v >= MIN_PAGE_SIDE && v <= MAX_PAGE_SIDE;
    return s && fits(s.width) && fits(s.height) ? s : DEFAULT_SIZE;
  } catch {
    return DEFAULT_SIZE;
  }
}

/** A number as PDF text, as the PDF writer writes it (src/shared/figures/pdfWriter.ts, num): at most 6 decimals. */
export function num(n: number): string {
  let s = (Number.isFinite(n) ? n : 0).toFixed(6);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

/** The placeholder's drawing as PDF content: a light gray box, a gray border and its two diagonals. */
export function placeholderContent(size: FigureSize): string {
  const w = num(size.width);
  const h = num(size.height);
  const line = Math.min(2, Math.max(0.4, Math.min(size.width, size.height) / 100));
  const i = num(line / 2);
  const wi = num(size.width - line / 2);
  const hi = num(size.height - line / 2);
  return [
    `q 0.93 g 0 0 ${w} ${h} re f Q`,
    `q 0.6 G ${num(line)} w ${i} ${i} m ${wi} ${i} l ${wi} ${hi} l ${i} ${hi} l h S Q`,
    `q 0.75 G ${num(line)} w ${i} ${i} m ${wi} ${hi} l ${i} ${hi} m ${wi} ${i} l S Q`,
  ].join('\n');
}

/**
 * A placeholder PDF for a figure of this size: PDF 1.4, four objects, a classic cross-reference table, no page group,
 * no date or /ID, so the same size always gives the same bytes.
 */
export function placeholderPdf(size: FigureSize): Uint8Array {
  const content = placeholderContent(size);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(size.width)} ${num(size.height)}] /Resources << >> /Contents 4 0 R >>`,
    `<< /Length ${content.length}>>\nstream\n${content}\nendstream`,
  ];
  // The second line's bytes above 127 mark the file as binary.
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  objects.forEach((body, n) => {
    offsets.push(out.length);
    out += `${n + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}

/**
 * The LaTeX file svg.sty reads for an SVG figure (its default inkscapelatex=true), in the form svg.sty's patches
 * expect while it reads it: a picture of width 1 and height h/w, with the PDF placed by \includegraphics with only
 * the `width` and `page` keys. svg.sty sets \unitlength itself from its width, height and scale options. No font
 * size is written, so text takes the document's size (or svg.sty's `pretex`). `pdfName` is the PDF's file name;
 * svg.sty uses its own name for it, so the name is for a reader of the file.
 */
export function svgPdfTex(pdfName: string, size: FigureSize, source: string): string {
  const ratio = size.height / size.width;
  return [
    `%% Made by liveMd2Tex from ${source.slice(source.lastIndexOf('/') + 1).replace(/[\r\n%]/g, '_')}; svg.sty reads it.`,
    '\\begingroup%',
    '  \\makeatletter%',
    `  \\setlength{\\unitlength}{${num(size.width)}bp}%`,
    '  \\makeatother%',
    `  \\begin{picture}(1,${num(ratio)})%`,
    `    \\put(0,0){\\includegraphics[width=\\unitlength,page=1]{${pdfName.replace(/[{}\\%#\r\n]/g, '_')}}}%`,
    '  \\end{picture}%',
    '\\endgroup%',
    '',
  ].join('\n');
}
