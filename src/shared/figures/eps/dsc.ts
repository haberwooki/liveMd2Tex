// The EPS file's framing: the DOS binary header some producers put in front (a TIFF or WMF preview beside the
// PostScript; "Encapsulated PostScript File Format Specification" 3.0, section "Windows metafile or TIFF"), and the
// Document Structuring Conventions header comments that give the figure's size (%%BoundingBox and
// %%HiResBoundingBox, with "(atend)" pointing at the trailer), and %%Pages for a PostScript page file (.ps).

import { latin1 } from './objects';

export interface EpsHeader {
  /** The PostScript section (the whole input when there is no binary header). */
  ps: Uint8Array;
  /** %%BoundingBox, in PostScript points. */
  box?: [number, number, number, number];
  hiResBox?: [number, number, number, number];
  creator?: string;
  /** %%Pages, when the header (or, for "(atend)", the trailer) gives a number. */
  pages?: number;
  /** Notes for the user. */
  notes: string[];
}

/** Cut the DOS binary header off, keeping only the PostScript section. Null when the header is broken. */
export function stripBinaryHeader(input: Uint8Array): { ps: Uint8Array; preview: boolean } | null {
  if (input.length >= 4 && input[0] === 0xc5 && input[1] === 0xd0 && input[2] === 0xd3 && input[3] === 0xc6) {
    if (input.length < 30) return null;
    const u32 = (o: number): number => (input[o] | (input[o + 1] << 8) | (input[o + 2] << 16) | (input[o + 3] << 24)) >>> 0;
    const start = u32(4);
    const length = u32(8);
    if (start < 30 || start > input.length) return null;
    const end = Math.min(input.length, start + length);
    const preview = u32(16) > 0 || u32(24) > 0; // WMF or TIFF section present
    return { ps: input.subarray(start, end), preview };
  }
  return { ps: input, preview: false };
}

function parseBox(text: string): [number, number, number, number] | undefined | 'atend' {
  const t = text.trim();
  if (t.startsWith('(atend)')) return 'atend';
  const parts = t.split(/\s+/).map(Number);
  if (parts.length < 4 || parts.slice(0, 4).some((v) => !Number.isFinite(v))) return undefined;
  return [parts[0], parts[1], parts[2], parts[3]];
}

/** A %%Pages comment's count, "atend" for "(atend)", or undefined. */
function pageCount(line: string): number | 'atend' | undefined {
  const t = line.slice(8).trim();
  if (t.startsWith('(atend)')) return 'atend';
  const n = Number(t.split(/\s+/)[0]);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** The lines of a region of the file (lines end at LF, CR or CR LF). */
function linesOf(bytes: Uint8Array, start: number, end: number): string[] {
  return latin1(bytes, start, end).split(/\r\n|\r|\n/);
}

/** Read the header comments (and the trailer when a box is "(atend)"). */
export function readHeader(input: Uint8Array): EpsHeader | { error: string } {
  const stripped = stripBinaryHeader(input);
  if (!stripped) return { error: 'the DOS EPS binary header is broken' };
  const ps = stripped.ps;
  const notes: string[] = [];
  const head: EpsHeader = { ps, notes };
  // Header comments: from the start to %%EndComments or the first line that is not a comment. Read at most 64 KB.
  const lines = linesOf(ps, 0, Math.min(ps.length, 65536));
  let boxAtEnd = false;
  let hiAtEnd = false;
  let pagesAtEnd = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === lines.length - 1 && ps.length > 65536) break; // a cut line
    if (i > 0 && !line.startsWith('%') && line.trim() !== '') break;
    if (line.startsWith('%%EndComments')) break;
    if (line.startsWith('%%BoundingBox:') && head.box === undefined && !boxAtEnd) {
      const b = parseBox(line.slice(14));
      if (b === 'atend') boxAtEnd = true;
      else if (b) head.box = b;
    } else if (line.startsWith('%%HiResBoundingBox:') && head.hiResBox === undefined && !hiAtEnd) {
      const b = parseBox(line.slice(19));
      if (b === 'atend') hiAtEnd = true;
      else if (b) head.hiResBox = b;
    } else if (line.startsWith('%%Pages:') && head.pages === undefined && !pagesAtEnd) {
      const n = pageCount(line);
      if (n === 'atend') pagesAtEnd = true;
      else if (n !== undefined) head.pages = n;
    } else if (line.startsWith('%%Creator:') && head.creator === undefined) {
      head.creator = line.slice(10).trim();
    }
  }
  if (boxAtEnd || hiAtEnd || pagesAtEnd) {
    // The trailer: the last such comment in the file wins (DSC 3.0, "(atend)").
    const from = Math.max(0, ps.length - 65536);
    const tail = linesOf(ps, from, ps.length);
    for (let i = tail.length - 1; i >= 0; i--) {
      const line = tail[i];
      if (boxAtEnd && head.box === undefined && line.startsWith('%%BoundingBox:')) {
        const b = parseBox(line.slice(14));
        if (b && b !== 'atend') head.box = b;
      }
      if (hiAtEnd && head.hiResBox === undefined && line.startsWith('%%HiResBoundingBox:')) {
        const b = parseBox(line.slice(19));
        if (b && b !== 'atend') head.hiResBox = b;
      }
      if (pagesAtEnd && head.pages === undefined && line.startsWith('%%Pages:')) {
        const n = pageCount(line);
        if (n !== 'atend' && n !== undefined) head.pages = n;
      }
    }
  }
  return head;
}

/** The figure's page box: %%BoundingBox by default (as epstopdf), %%HiResBoundingBox when asked and present. */
export function pageBox(head: EpsHeader, hiRes = false): [number, number, number, number] | undefined {
  const b = hiRes && head.hiResBox ? head.hiResBox : head.box;
  if (!b) return undefined;
  const [x0, y0, x1, y1] = b;
  if (!(x1 > x0 && y1 > y0)) return undefined;
  return [x0, y0, x1, y1];
}
