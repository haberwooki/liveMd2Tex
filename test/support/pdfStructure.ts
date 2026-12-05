// A small structural reader for the PDFs our figure writer makes (src/shared/figures/pdfWriter.ts), for the tests:
// a classic cross-reference table, every entry pointing at its "N 0 obj", every stream's /Length matching its
// bytes, a trailer with /Size and /Root, and startxref pointing at "xref". It returns each object's text and its
// stream (inflated when it is Flate), so a test can read the content stream and the dictionaries. Not a general PDF
// parser: it reads only what the writer writes, and throws on anything else.

import { inflateSync } from 'node:zlib';

export interface PdfObjectRead {
  /** The object's dictionary (or other body), as text. */
  body: string;
  /** Its stream's bytes as stored, and inflated when the object has /Filter /FlateDecode. */
  raw?: Uint8Array;
  data?: Uint8Array;
}

export interface PdfRead {
  version: string;
  objects: Map<number, PdfObjectRead>;
  root: number;
  size: number;
}

const text = (b: Uint8Array, start = 0, end = b.length): string => Buffer.from(b.buffer, b.byteOffset + start, end - start).toString('latin1');

export function readPdf(pdf: Uint8Array): PdfRead {
  const all = text(pdf);
  const header = /^%PDF-(\d\.\d)\n/.exec(all);
  if (!header) {
    throw new Error('no %PDF- header on the first line');
  }
  const tail = /startxref\n(\d+)\n%%EOF\n$/.exec(all);
  if (!tail) {
    throw new Error('the file does not end with startxref and %%EOF');
  }
  const xrefAt = Number(tail[1]);
  if (all.slice(xrefAt, xrefAt + 5) !== 'xref\n') {
    throw new Error(`startxref ${xrefAt} does not point at "xref"`);
  }
  const section = /^xref\n0 (\d+)\n/.exec(all.slice(xrefAt));
  if (!section) {
    throw new Error('the cross-reference section has no "0 N" subsection');
  }
  const count = Number(section[1]);
  let at = xrefAt + section[0].length;
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const entry = all.slice(at, at + 20);
    if (!/^\d{10} \d{5} [nf] \n$/.test(entry)) {
      throw new Error(`cross-reference entry ${i} is not 20 bytes in the classic form: ${JSON.stringify(entry)}`);
    }
    if (i === 0 && entry !== '0000000000 65535 f \n') {
      throw new Error('entry 0 is not the free head');
    }
    if (i > 0) {
      offsets.push(Number(entry.slice(0, 10)));
    }
    at += 20;
  }
  const trailer = /^trailer\n<< \/Size (\d+) \/Root (\d+) 0 R >>\nstartxref\n/.exec(all.slice(at));
  if (!trailer) {
    throw new Error(`no trailer after the table: ${JSON.stringify(all.slice(at, at + 80))}`);
  }
  const size = Number(trailer[1]);
  if (size !== count) {
    throw new Error(`/Size ${size} but the table has ${count} entries`);
  }
  const objects = new Map<number, PdfObjectRead>();
  offsets.forEach((offset, i) => {
    const n = i + 1;
    const start = `${n} 0 obj\n`;
    if (all.slice(offset, offset + start.length) !== start) {
      throw new Error(`entry ${n} points at ${JSON.stringify(all.slice(offset, offset + 12))}, not "${n} 0 obj"`);
    }
    let p = offset + start.length;
    const bodyEnd = all.indexOf('\n', p);
    // A body is one line: the writer puts no line break inside a dictionary.
    const body = all.slice(p, bodyEnd);
    p = bodyEnd + 1;
    let read: PdfObjectRead = { body };
    if (all.startsWith('stream\n', p)) {
      const length = /\/Length (\d+)>>$/.exec(body);
      if (!length) {
        throw new Error(`object ${n} has a stream but no /Length at the end of its dictionary`);
      }
      const from = p + 'stream\n'.length;
      const to = from + Number(length[1]);
      if (all.slice(to, to + '\nendstream\n'.length) !== '\nendstream\n') {
        throw new Error(`object ${n}: /Length ${length[1]} does not end at "endstream"`);
      }
      const raw = pdf.slice(from, to);
      const data = /\/Filter \/FlateDecode/.test(body) ? new Uint8Array(inflateSync(raw)) : raw;
      read = { body, raw, data };
      p = to + '\nendstream\n'.length;
    }
    if (all.slice(p, p + 'endobj\n'.length) !== 'endobj\n') {
      throw new Error(`object ${n} does not end with endobj`);
    }
    objects.set(n, read);
  });
  const root = Number(trailer[2]);
  if (!/\/Type \/Catalog/.test(objects.get(root)?.body ?? '')) {
    throw new Error('/Root is not a catalog');
  }
  // Every reference names an object that is there.
  for (const [n, o] of objects) {
    for (const m of o.body.matchAll(/(\d+) 0 R/g)) {
      if (!objects.has(Number(m[1]))) {
        throw new Error(`object ${n} refers to object ${m[1]}, which is not in the file`);
      }
    }
  }
  return { version: header[1], objects, root, size };
}

/** The page object, its MediaBox and its content stream as text. */
export function pageOf(read: PdfRead): { body: string; mediaBox: number[]; content: string } {
  const page = [...read.objects.values()].find((o) => /\/Type \/Page\b/.test(o.body) && !/\/Type \/Pages/.test(o.body));
  if (!page) {
    throw new Error('no page object');
  }
  const box = /\/MediaBox \[([^\]]*)\]/.exec(page.body);
  const contents = /\/Contents (\d+) 0 R/.exec(page.body);
  const stream = contents ? read.objects.get(Number(contents[1]))?.data : undefined;
  if (!box || !stream) {
    throw new Error('the page has no MediaBox or no content stream');
  }
  return { body: page.body, mediaBox: box[1].split(' ').map(Number), content: text(stream) };
}
