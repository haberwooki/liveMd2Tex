// Builds small fonts for the EPS font tests, written here from the format specifications so the tests need no
// font files: a Type 1 font program (charstrings encrypted with key 4330, the private part with eexec), and a
// TrueType file with a few glyphs (for Type 42 fonts and supplied TrueType fonts).

const CS_OPS: Record<string, number[]> = {
  hstem: [1],
  vstem: [3],
  vmoveto: [4],
  rlineto: [5],
  hlineto: [6],
  vlineto: [7],
  rrcurveto: [8],
  closepath: [9],
  callsubr: [10],
  return: [11],
  hsbw: [13],
  endchar: [14],
  rmoveto: [21],
  hmoveto: [22],
  vhcurveto: [30],
  hvcurveto: [31],
  dotsection: [12, 0],
  seac: [12, 6],
  sbw: [12, 7],
  div: [12, 12],
  callothersubr: [12, 16],
  pop: [12, 17],
  setcurrentpoint: [12, 33],
};

export type CsProgram = (number | string)[];

/** A charstring program (numbers and operator names) as bytes, not yet encrypted. */
export function csEncode(prog: CsProgram): number[] {
  const out: number[] = [];
  for (const t of prog) {
    if (typeof t === 'string') {
      const op = CS_OPS[t];
      if (!op) throw new Error(`unknown charstring operator ${t}`);
      out.push(...op);
    } else if (t >= -107 && t <= 107) out.push(t + 139);
    else if (t >= 108 && t <= 1131) {
      const v = t - 108;
      out.push((v >> 8) + 247, v & 255);
    } else if (t >= -1131 && t <= -108) {
      const v = -t - 108;
      out.push((v >> 8) + 251, v & 255);
    } else out.push(255, (t >> 24) & 255, (t >> 16) & 255, (t >> 8) & 255, t & 255);
  }
  return out;
}

function encrypt(plain: number[], key: number): number[] {
  let r = key;
  return plain.map((p) => {
    const c = (p ^ (r >> 8)) & 255;
    r = ((c + r) * 52845 + 22719) & 0xffff;
    return c;
  });
}

const latin1 = (b: number[]): string => String.fromCharCode(...b);

/** Standard Subrs 0-3 for flex and hint replacement (Type 1 spec, 8.3 and 8.4). */
export const FLEX_SUBRS: CsProgram[] = [
  [3, 0, 'callothersubr', 'pop', 'pop', 'setcurrentpoint', 'return'],
  [0, 1, 'callothersubr', 'return'],
  [0, 2, 'callothersubr', 'return'],
  ['return'],
];

/** A Type 1 font program (PFA form, eexec part in hex). */
export function makeType1(name: string, glyphs: Record<string, CsProgram>, subrs: CsProgram[] = FLEX_SUBRS, encoding = 'StandardEncoding'): string {
  const cs = (prog: CsProgram): string => {
    const enc = encrypt([0, 0, 0, 0, ...csEncode(prog)], 4330);
    return `${enc.length} RD ${latin1(enc)}`;
  };
  let priv = 'dup /Private 8 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n/lenIV 4 def\n';
  priv += `/Subrs ${subrs.length} array\n`;
  subrs.forEach((s, i) => (priv += `dup ${i} ${cs(s)} NP\n`));
  priv += 'ND\n';
  const names = Object.keys(glyphs);
  priv += `2 index /CharStrings ${names.length + 1} dict dup begin\n`;
  if (!glyphs['.notdef']) priv += `/.notdef ${cs([0, 250, 'hsbw', 'endchar'])} ND\n`;
  for (const n of names) priv += `/${n} ${cs(glyphs[n])} ND\n`;
  priv += 'end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n';
  const plain = [...[0x12, 0x34, 0x56, 0x78], ...Array.from(priv, (c) => c.charCodeAt(0))];
  const hex = Buffer.from(encrypt(plain, 55665))
    .toString('hex')
    .replace(/(.{64})/g, '$1\n');
  const zeros = `${'0'.repeat(64)}\n`.repeat(8);
  return (
    `%!PS-AdobeFont-1.0: ${name}\n12 dict begin\n/FontName /${name} def\n/FontType 1 def\n/PaintType 0 def\n` +
    `/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n/FontBBox {0 -200 1000 900} readonly def\n/Encoding ${encoding} def\n` +
    `currentdict end\ncurrentfile eexec\n${hex}\n${zeros}cleartomark\n`
  );
}

/** The same font as PFB bytes (segments with 0x80 headers). */
export function toPfb(pfa: string): Uint8Array {
  const i = pfa.indexOf('currentfile eexec\n') + 'currentfile eexec\n'.length;
  const z = pfa.indexOf('0'.repeat(64));
  const text = Buffer.from(pfa.slice(0, i), 'latin1');
  const bin = Buffer.from(pfa.slice(i, z).replace(/\s+/g, ''), 'hex');
  const tail = Buffer.from(pfa.slice(z), 'latin1');
  const seg = (type: number, b: Buffer): Buffer => {
    const h = Buffer.alloc(6);
    h[0] = 0x80;
    h[1] = type;
    h.writeUInt32LE(b.length, 2);
    return Buffer.concat([h, b]);
  };
  return new Uint8Array(Buffer.concat([seg(1, text), seg(2, bin), seg(1, tail), Buffer.from([0x80, 3])]));
}

/** A box glyph: width w, a square from (x, 0) of side s. */
export const box = (w: number, x: number, s: number): CsProgram => [0, w, 'hsbw', x, 0, 'rmoveto', s, 0, 'rlineto', 0, s, 'rlineto', -s, 0, 'rlineto', 'closepath', 'endchar'];

// ---- TrueType --------------------------------------------------------------------------------------------------

interface TTGlyph {
  /** Contours of [x, y, onCurve] points; or a composite of one glyph at an offset. */
  contours?: [number, number, boolean][][];
  composite?: { glyph: number; dx: number; dy: number };
  /** A composite of several parts. */
  parts?: { glyph: number; dx: number; dy: number }[];
  advance: number;
}

/** A minimal TrueType file: head, hhea, maxp, hmtx, loca, glyf, post (format 2 with the given names). */
export function makeTrueType(glyphs: TTGlyph[], names: string[], unitsPerEm = 1000): Uint8Array {
  const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
  const i16 = (v: number): number[] => u16(v & 0xffff);
  const u32 = (v: number): number[] => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  const glyf: number[] = [];
  const loca: number[] = [];
  for (const g of glyphs) {
    loca.push(glyf.length);
    if (g.parts) {
      glyf.push(...i16(-1), ...i16(0), ...i16(0), ...i16(0), ...i16(0));
      g.parts.forEach((c, i) => {
        const more = i + 1 < (g.parts as unknown[]).length ? 0x20 : 0;
        glyf.push(...u16(1 | 2 | more), ...u16(c.glyph), ...i16(c.dx), ...i16(c.dy));
      });
    } else if (g.composite) {
      glyf.push(...i16(-1), ...i16(0), ...i16(0), ...i16(0), ...i16(0));
      glyf.push(...u16(1 | 2), ...u16(g.composite.glyph), ...i16(g.composite.dx), ...i16(g.composite.dy));
    } else if (g.contours && g.contours.length) {
      const pts = g.contours.flat();
      glyf.push(...i16(g.contours.length), ...i16(0), ...i16(0), ...i16(0), ...i16(0));
      let end = -1;
      for (const c of g.contours) {
        end += c.length;
        glyf.push(...u16(end));
      }
      glyf.push(...u16(0));
      for (const p of pts) glyf.push(p[2] ? 1 : 0);
      let px = 0;
      for (const p of pts) {
        glyf.push(...i16(p[0] - px));
        px = p[0];
      }
      let py = 0;
      for (const p of pts) {
        glyf.push(...i16(p[1] - py));
        py = p[1];
      }
    }
    while (glyf.length % 4) glyf.push(0);
  }
  loca.push(glyf.length);
  const head = [...u32(0x00010000), ...u32(0x00010000), ...u32(0), ...u32(0x5f0f3cf5), ...u16(0), ...u16(unitsPerEm), ...new Array(16).fill(0), ...i16(0), ...i16(0), ...i16(1000), ...i16(1000), ...u16(0), ...u16(8), ...i16(2), ...i16(1), ...i16(0)];
  const hhea = [...u32(0x00010000), ...i16(800), ...i16(-200), ...i16(0), ...u16(1000), ...new Array(22).fill(0), ...u16(glyphs.length)];
  const maxp = [...u32(0x00005000), ...u16(glyphs.length)];
  const hmtx = glyphs.flatMap((g) => [...u16(g.advance), ...i16(0)]);
  const locaBytes = loca.flatMap((o) => u32(o));
  const post: number[] = [...u32(0x00020000), ...new Array(28).fill(0), ...u16(glyphs.length)];
  const extra: string[] = [];
  for (const n of names) {
    post.push(...u16(258 + extra.length));
    extra.push(n);
  }
  for (const n of extra) post.push(n.length, ...Array.from(n, (c) => c.charCodeAt(0)));
  const tables: [string, number[]][] = [
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', locaBytes],
    ['maxp', maxp],
    ['post', post],
  ];
  const out: number[] = [...u32(0x00010000), ...u16(tables.length), ...u16(0), ...u16(0), ...u16(0)];
  const offset = 12 + 16 * tables.length;
  const bodies: number[] = [];
  for (const [tag, data] of tables) {
    out.push(...Array.from(tag, (c) => c.charCodeAt(0)), ...u32(0), ...u32(offset + bodies.length), ...u32(data.length));
    bodies.push(...data);
    while (bodies.length % 4) bodies.push(0);
  }
  return Uint8Array.from([...out, ...bodies]);
}
