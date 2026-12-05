// Tiny fonts for the SVG converter's font tests, built byte by byte: a Type 1 font (as .pfb and .pfa, with eexec
// and charstring encryption, Subrs, flex, hint replacement and seac), a TrueType font (simple, all-off-curve and
// composite glyphs) and a CFF OpenType font (Type 2 charstrings with subroutines, hint masks and flex).

// ---- Type 1 ----------------------------------------------------------------------------------------------------

const T1_OPS: Record<string, number[]> = {
  hstem: [1], vstem: [3], vmoveto: [4], rlineto: [5], hlineto: [6], vlineto: [7], rrcurveto: [8], closepath: [9],
  callsubr: [10], return: [11], hsbw: [13], endchar: [14], rmoveto: [21], hmoveto: [22], vhcurveto: [30], hvcurveto: [31],
  dotsection: [12, 0], seac: [12, 6], sbw: [12, 7], div: [12, 12], callothersubr: [12, 16], pop: [12, 17], setcurrentpoint: [12, 33],
};

function t1num(v: number): number[] {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 255];
  if (v <= -108 && v >= -1131) return [((-v - 108) >> 8) + 251, (-v - 108) & 255];
  return [255, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}

/** A Type 1 charstring from numbers and operator names. */
export function t1cs(...items: (number | string)[]): number[] {
  const out: number[] = [];
  for (const it of items) {
    if (typeof it === 'number') out.push(...t1num(it));
    else out.push(...T1_OPS[it]);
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

function ascii(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

export interface Type1Spec {
  family: string;
  fontName: string;
  weight: string;
  italicAngle?: number;
  subrs: number[][];
  glyphs: Record<string, number[]>;
  /** An encoding of its own (code -> name); StandardEncoding when absent. */
  encoding?: Record<number, string>;
}

function type1Parts(spec: Type1Spec): { clear: number[]; encrypted: number[]; trailer: number[] } {
  const enc = spec.encoding
    ? `/Encoding 256 array\n0 1 255 {1 index exch /.notdef put} for\n${Object.entries(spec.encoding)
        .map(([c, n]) => `dup ${c} /${n} put`)
        .join('\n')}\nreadonly def\n`
    : '/Encoding StandardEncoding def\n';
  const clear = ascii(
    `%!PS-AdobeFont-1.0: ${spec.fontName} 001.000\n11 dict begin\n/FontInfo 8 dict dup begin\n/FullName (${spec.family} ${spec.weight}) readonly def\n` +
      `/FamilyName (${spec.family}) readonly def\n/Weight (${spec.weight}) readonly def\n/ItalicAngle ${spec.italicAngle ?? 0} def\nend readonly def\n` +
      `/FontName /${spec.fontName} def\n${enc}/PaintType 0 def\n/FontType 1 def\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n` +
      `/FontBBox {0 0 1000 1000} readonly def\ncurrentdict end\ncurrentfile eexec\n`,
  );
  const priv: number[] = [];
  const csEnc = (cs: number[]): number[] => encrypt([0, 0, 0, 0, ...cs], 4330);
  priv.push(...ascii(`dup /Private 8 dict dup begin\n/RD{string currentfile exch readstring pop}executeonly def\n/ND{noaccess def}executeonly def\n/NP{noaccess put}executeonly def\n/lenIV 4 def\n/Subrs ${spec.subrs.length} array\n`));
  spec.subrs.forEach((s, i) => {
    const e = csEnc(s);
    priv.push(...ascii(`dup ${i} ${e.length} RD `), ...e, ...ascii(' NP\n'));
  });
  priv.push(...ascii(`ND\n2 index /CharStrings ${Object.keys(spec.glyphs).length} dict dup begin\n`));
  for (const [name, cs] of Object.entries(spec.glyphs)) {
    const e = csEnc(cs);
    priv.push(...ascii(`/${name} ${e.length} RD `), ...e, ...ascii(' ND\n'));
  }
  priv.push(...ascii('end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n'));
  const encrypted = encrypt([1, 2, 3, 4, ...priv], 55665);
  const trailer = ascii(`${'0'.repeat(64)}\n`.repeat(8) + 'cleartomark\n');
  return { clear, encrypted, trailer };
}

export function makePfb(spec: Type1Spec): Uint8Array {
  const { clear, encrypted, trailer } = type1Parts(spec);
  const seg = (type: number, data: number[]): number[] => [0x80, type, data.length & 255, (data.length >> 8) & 255, (data.length >> 16) & 255, (data.length >>> 24) & 255, ...data];
  return new Uint8Array([...seg(1, clear), ...seg(2, encrypted), ...seg(1, trailer), 0x80, 3]);
}

export function makePfa(spec: Type1Spec): Uint8Array {
  const { clear, encrypted, trailer } = type1Parts(spec);
  let hex = '';
  encrypted.forEach((b, i) => {
    hex += b.toString(16).padStart(2, '0');
    if (i % 32 === 31) hex += '\n';
  });
  return new Uint8Array([...clear, ...ascii(hex + '\n'), ...trailer]);
}

// ---- sfnt containers -------------------------------------------------------------------------------------------

class Bytes {
  readonly a: number[] = [];
  u8(v: number): this {
    this.a.push(v & 255);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  u32(v: number): this {
    return this.u16((v >>> 16) & 0xffff).u16(v & 0xffff);
  }
  bytes(b: number[]): this {
    this.a.push(...b);
    return this;
  }
  pad(n: number): this {
    while (this.a.length < n) this.a.push(0);
    return this;
  }
}

function sfnt(tag: number, tables: Record<string, number[]>): Uint8Array {
  const names = Object.keys(tables).sort();
  const head = new Bytes().u32(tag).u16(names.length).u16(0).u16(0).u16(0);
  let offset = 12 + names.length * 16;
  const body: number[] = [];
  for (const n of names) {
    const t = tables[n];
    head.bytes(ascii(n.padEnd(4, ' '))).u32(0).u32(offset).u32(t.length);
    body.push(...t);
    while (body.length % 4) body.push(0);
    offset = 12 + names.length * 16 + body.length;
  }
  return new Uint8Array([...head.a, ...body]);
}

function headTable(unitsPerEm: number, locFormat: number, macStyle = 0): number[] {
  const b = new Bytes().u32(0x10000).u32(0x10000).u32(0).u32(0x5f0f3cf5).u16(0).u16(unitsPerEm).pad(36);
  b.i16(0).i16(0).i16(1000).i16(1000).u16(macStyle).u16(8).i16(2).i16(locFormat).i16(0);
  return b.a;
}

function nameTable(family: string, sub: string): number[] {
  const strs = [family, sub, `${family} ${sub}`, family.replace(/\s/g, '') + '-' + sub];
  const ids = [1, 2, 4, 6];
  const data: number[] = [];
  const b = new Bytes().u16(0).u16(strs.length).u16(6 + strs.length * 12);
  strs.forEach((s, i) => {
    const enc = [...s].flatMap((c) => [0, c.charCodeAt(0)]);
    b.u16(3).u16(1).u16(0x409).u16(ids[i]).u16(enc.length).u16(data.length);
    data.push(...enc);
  });
  return [...b.a, ...data];
}

function os2Table(weight: number, italic: boolean): number[] {
  const b = new Bytes().u16(1).i16(500).u16(weight).pad(62);
  b.u16(italic ? 1 : 0x40).pad(78);
  return b.a;
}

function cmap4(map: [number, number][]): number[] {
  const segs = [...map].sort((a, b) => a[0] - b[0]).map(([c, g]) => ({ start: c, end: c, delta: (g - c) & 0xffff }));
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 });
  const n = segs.length;
  const sub = new Bytes().u16(4).u16(16 + n * 8).u16(0).u16(n * 2).u16(0).u16(0).u16(0);
  for (const s of segs) sub.u16(s.end);
  sub.u16(0);
  for (const s of segs) sub.u16(s.start);
  for (const s of segs) sub.u16(s.delta);
  for (let i = 0; i < n; i++) sub.u16(0);
  return [...new Bytes().u16(0).u16(1).u16(3).u16(1).u32(12).a, ...sub.a];
}

function hmtx(advances: number[]): number[] {
  const b = new Bytes();
  for (const a of advances) b.u16(a).i16(0);
  return b.a;
}

function common(family: string, sub: string, weight: number, italic: boolean, unitsPerEm: number, advances: number[], cmap: [number, number][], locFormat: number): Record<string, number[]> {
  return {
    head: headTable(unitsPerEm, locFormat, italic ? 2 : 0),
    hhea: new Bytes().u32(0x10000).pad(34).u16(advances.length).a,
    maxp: new Bytes().u32(0x5000).u16(advances.length).a,
    hmtx: hmtx(advances),
    cmap: cmap4(cmap),
    name: nameTable(family, sub),
    'OS/2': os2Table(weight, italic),
  };
}

// ---- TrueType --------------------------------------------------------------------------------------------------

/** A simple glyph: contours of [x, y, onCurve] points. */
function simpleGlyph(contours: [number, number, boolean][][]): number[] {
  const pts = contours.flat();
  const b = new Bytes().i16(contours.length).i16(0).i16(0).i16(1000).i16(1000);
  let end = -1;
  for (const c of contours) b.u16((end += c.length));
  b.u16(0); // no instructions
  for (const [, , on] of pts) b.u8(on ? 1 : 0); // x and y as int16 deltas
  let px = 0;
  for (const [x] of pts) {
    b.i16(x - px);
    px = x;
  }
  let py = 0;
  for (const [, y] of pts) {
    b.i16(y - py);
    py = y;
  }
  return b.a;
}

/** The TrueType test font: A (a square, on-curve points), O (four off-curve points: a rounded diamond) and C (a composite of A and O at half size, moved). */
export function makeTtf(): Uint8Array {
  const glyphs: number[][] = [
    [],
    simpleGlyph([
      [
        [100, 0, true],
        [900, 0, true],
        [900, 800, true],
        [100, 800, true],
      ],
    ]),
    simpleGlyph([
      [
        [500, 0, false],
        [1000, 500, false],
        [500, 1000, false],
        [0, 500, false],
      ],
    ]),
    new Bytes()
      .i16(-1)
      .i16(0)
      .i16(0)
      .i16(1000)
      .i16(1000)
      .u16(0x20 | 0x2 | 0x1)
      .u16(1)
      .i16(0)
      .i16(0)
      .u16(0x2 | 0x1 | 0x8)
      .u16(2)
      .i16(1000)
      .i16(100)
      .i16(0x2000).a,
  ];
  const glyf: number[] = [];
  const loca = new Bytes();
  for (const g of glyphs) {
    loca.u16(glyf.length / 2);
    glyf.push(...g);
    if (glyf.length % 2) glyf.push(0);
  }
  loca.u16(glyf.length / 2);
  const t = common('Test Sans', 'Regular', 400, false, 1000, [500, 1000, 1000, 1500], [[65, 1], [79, 2], [67, 3]], 0);
  return sfnt(0x10000, { ...t, glyf, loca: loca.a });
}

// ---- CFF -------------------------------------------------------------------------------------------------------

const T2_OPS: Record<string, number[]> = {
  hstemhm: [18], vstemhm: [23], hintmask: [19], rmoveto: [21], hmoveto: [22], vmoveto: [4], rlineto: [5], hlineto: [6],
  vlineto: [7], rrcurveto: [8], callsubr: [10], callgsubr: [29], return: [11], endchar: [14], hvcurveto: [31],
  vhcurveto: [30], hhcurveto: [27], vvcurveto: [26], rcurveline: [24], rlinecurve: [25], flex: [12, 35], hflex: [12, 34],
  hflex1: [12, 36], flex1: [12, 37], hstem: [1], vstem: [3],
};

function t2num(v: number): number[] {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 255];
  if (v <= -108 && v >= -1131) return [((-v - 108) >> 8) + 251, (-v - 108) & 255];
  return [28, (v >> 8) & 255, v & 255];
}

export function t2cs(...items: (number | string | number[])[]): number[] {
  const out: number[] = [];
  for (const it of items) {
    if (typeof it === 'number') out.push(...t2num(it));
    else if (Array.isArray(it)) out.push(...it);
    else out.push(...T2_OPS[it]);
  }
  return out;
}

function index(items: number[][]): number[] {
  if (!items.length) return [0, 0];
  const b = new Bytes().u16(items.length).u8(4);
  let off = 1;
  b.u32(off);
  for (const it of items) b.u32((off += it.length));
  for (const it of items) b.bytes(it);
  return b.a;
}

function dictInt(v: number): number[] {
  return [29, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}

export function makeCffOtf(glyphs: number[][], gsubrs: number[][], lsubrs: number[][], advances: number[], cmap: [number, number][]): Uint8Array {
  const header = [1, 0, 4, 4];
  const nameIdx = index([ascii('TestCFF')]);
  const strIdx = index([]);
  const gsubrIdx = index(gsubrs);
  const charStrings = index(glyphs);
  const lsubrIdx = index(lsubrs);
  // Private DICT: Subrs right after it (offset = the dict's own size).
  const privSize = 5 + 1;
  const priv = [...dictInt(privSize), 19];
  // Top DICT with fixed-size offsets, so its size is known before the offsets are.
  const topSize = (5 + 1) + (5 + 5 + 1);
  const topIdxSize = index([new Array(topSize).fill(0)]).length;
  const csOff = header.length + nameIdx.length + topIdxSize + strIdx.length + gsubrIdx.length;
  const privOff = csOff + charStrings.length;
  const top = [...dictInt(csOff), 17, ...dictInt(privSize), ...dictInt(privOff), 18];
  const cff = [...header, ...nameIdx, ...index([top]), ...strIdx, ...gsubrIdx, ...charStrings, ...priv, ...lsubrIdx];
  const t = common('Test CFF', 'Bold Italic', 700, true, 1000, advances, cmap, 0);
  return sfnt(0x4f54544f, { ...t, 'CFF ': cff });
}

/** A TrueType font whose glyph for "A" is a composite of 100 copies of a composite of 100 copies ... 8 levels
 * deep: 100^8 outlines if the parts were not counted. */
export function makeFanoutTtf(): Uint8Array {
  const glyphs: number[][] = [[], simpleGlyph([[[0, 0, true], [10, 0, true], [10, 10, true]]])];
  for (let level = 2; level <= 9; level++) {
    const b = new Bytes().i16(-1).i16(0).i16(0).i16(10).i16(10);
    for (let k = 0; k < 100; k++) b.u16((k < 99 ? 0x20 : 0) | 0x2 | 0x1).u16(level - 1).i16(0).i16(0);
    glyphs.push(b.a);
  }
  const glyf: number[] = [];
  const loca = new Bytes();
  for (const g of glyphs) {
    loca.u32(glyf.length);
    glyf.push(...g);
  }
  loca.u32(glyf.length);
  const t = common('Fan Out', 'Regular', 400, false, 1000, glyphs.map(() => 500), [[65, 9]], 1);
  return sfnt(0x10000, { ...t, glyf, loca: loca.a });
}
