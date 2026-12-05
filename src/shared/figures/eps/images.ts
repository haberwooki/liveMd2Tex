// Sampled images (PLRM 4.10): image, colorimage and imagemask in their Level 1 operand forms and the Level 2
// dictionary form; ImageType 1, 3 (a separate or interleaved mask) and 4 (colour-key masking). Data comes from a
// string, a procedure (`{currentfile picstr readhexstring pop}`) or a file (the current file or a filter on it).
//
// An image goes into the display list in the device colour space of its colour space, 8 bits per component unless
// the samples can be passed on as they are (device space, default Decode, 1/2/4/8 bits). It is drawn in the unit
// square under `[w 0 0 -h 0 h] x inverse(ImageMatrix) x CTM`, which is PDF's image placement.

import type { Color, Image, Matrix } from '../displayList';
import { BufferFile, Decoder, LazyFile } from './filters';
import { type ColorSpace, GRAY, type Graphics, RGB, CMYK, components } from './graphics';
import { CAPS, type Interp } from './interpreter';
import { invert, mul } from './matrix';
import { PSError, type PSDict, type PSFile, type PSObject, strBytes, typeName } from './objects';
import { dnum, numbers } from './ops-core';
import { procChunk } from './ops-file';
import { gfx } from './ops-graphics';
import { decodeJpeg } from '../codecs/jpeg';
import { InputError } from '../codecs/errors';

type Ops = Record<string, (ip: Interp) => void>;

/** Reads exactly the bytes asked for from a data source; zeros (and one warning) when it runs dry. */
class SourceReader {
  private file: PSFile | null = null;
  private str: Uint8Array | null = null;
  private strPos = 0;
  private chunk: Uint8Array = new Uint8Array(0);
  private chunkPos = 0;
  private ended = false;
  short = false;

  constructor(
    private readonly ip: Interp,
    private readonly src: PSObject,
  ) {
    if (src.t === 'file') {
      this.file = src.f;
      const target = src.f instanceof LazyFile ? null : src.f;
      if (target instanceof BufferFile && target.reusable) target.reset();
    } else if (src.t === 'string') this.str = strBytes(src);
    else if (!(src.t === 'array' && src.exec)) throw new PSError('typecheck', `an image data source cannot be ${typeName(src)}`);
  }

  read(n: number): Uint8Array {
    this.ip.alloc(n);
    const out = new Uint8Array(n);
    let i = 0;
    if (this.str) {
      const s = this.str;
      if (s.length === 0) return this.dry(out);
      // A string source is used again from its start when it runs out (as a procedure returning it would).
      while (i < n) {
        const take = Math.min(n - i, s.length - this.strPos);
        out.set(s.subarray(this.strPos, this.strPos + take), i);
        i += take;
        this.strPos = (this.strPos + take) % s.length;
      }
      return out;
    }
    if (this.file) {
      const f = this.file;
      while (i < n) {
        const c = f.read();
        if (c < 0) return this.dry(out);
        out[i++] = c;
      }
      return out;
    }
    while (i < n) {
      if (this.chunkPos >= this.chunk.length) {
        if (this.ended) return this.dry(out);
        this.ip.tick();
        const c = procChunk(this.ip, this.src);
        if (!c || c.length === 0) {
          this.ended = true;
          return this.dry(out);
        }
        this.chunk = c;
        this.chunkPos = 0;
      }
      const take = Math.min(n - i, this.chunk.length - this.chunkPos);
      out.set(this.chunk.subarray(this.chunkPos, this.chunkPos + take), i);
      i += take;
      this.chunkPos += take;
    }
    return out;
  }

  /** The image has its data: let a filter source consume its end-of-data marker if it comes next. */
  finish(): void {
    if (this.file instanceof Decoder) this.file.finish();
  }

  private dry(out: Uint8Array): Uint8Array {
    this.short = true;
    return out;
  }
}

interface ImageSpec {
  width: number;
  height: number;
  bpc: number;
  matrix: Matrix;
  sources: PSObject[];
  multi: boolean;
  cs: ColorSpace;
  decode: number[];
  interpolate: boolean;
}

function checkSize(_ip: Interp, w: number, h: number, _ncomp: number): void {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) throw new PSError('rangecheck', 'image size');
  if (w * h > CAPS.imagePixels) throw new PSError('limitcheck', `an image of ${w} x ${h} samples is over the converter's limit`);
  // Only the size is checked here: each buffer is charged as it is made (SourceReader.read, toDevice, masks).
}

function defaultDecode(cs: ColorSpace, bpc: number): number[] {
  if (cs.fam === 'Indexed') return [0, (1 << bpc) - 1];
  const n = components(cs);
  const d: number[] = [];
  for (let i = 0; i < n; i++) d.push(0, 1);
  return d;
}

/** Device space of a colour space, for the image's samples. */
function deviceSpaceOf(cs: ColorSpace): 'gray' | 'rgb' | 'cmyk' {
  switch (cs.fam) {
    case 'DeviceGray':
      return 'gray';
    case 'DeviceRGB':
      return 'rgb';
    case 'DeviceCMYK':
      return 'cmyk';
    case 'Indexed':
      return deviceSpaceOf(cs.base);
    case 'Separation':
    case 'DeviceN':
      return deviceSpaceOf(cs.alt);
    case 'CIE':
      return deviceSpaceOf(cs.approx);
    case 'Pattern':
      return 'gray';
  }
}

const spaceComps = { gray: 1, rgb: 3, cmyk: 4 } as const;

/** Read all samples of an image as one interleaved, row-padded byte array (bpc bits per sample). */
function readSamples(ip: Interp, spec: ImageSpec, ncomp: number): { data: Uint8Array; short: boolean } {
  const { width: w, height: h, bpc } = spec;
  if (!spec.multi) {
    const rowBytes = Math.ceil((w * ncomp * bpc) / 8);
    const r = new SourceReader(ip, spec.sources[0]);
    const data = r.read(rowBytes * h);
    r.finish();
    return { data, short: r.short };
  }
  // Separate sources, one per component: read row by row and interleave.
  const compRow = Math.ceil((w * bpc) / 8);
  const readers = spec.sources.map((s) => new SourceReader(ip, s));
  const rowBytes = Math.ceil((w * ncomp * bpc) / 8);
  ip.alloc(rowBytes * h);
  const out = new Uint8Array(rowBytes * h);
  for (let y = 0; y < h; y++) {
    ip.tick();
    const rows = readers.map((r) => r.read(compRow));
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < ncomp; c++) {
        putSample(out, y * rowBytes, x * ncomp + c, bpc, getSample(rows[c], 0, x, bpc));
      }
    }
  }
  for (const r of readers) r.finish();
  return { data: out, short: readers.some((r) => r.short) };
}

export function getSample(data: Uint8Array, rowStart: number, i: number, bpc: number): number {
  switch (bpc) {
    case 8:
      return data[rowStart + i];
    case 1:
      return (data[rowStart + (i >> 3)] >> (7 - (i & 7))) & 1;
    case 2:
      return (data[rowStart + (i >> 2)] >> (6 - 2 * (i & 3))) & 3;
    case 4:
      return (data[rowStart + (i >> 1)] >> (i & 1 ? 0 : 4)) & 15;
    case 16:
      return (data[rowStart + 2 * i] << 8) | data[rowStart + 2 * i + 1];
    case 12: {
      const bit = i * 12;
      const b = rowStart + (bit >> 3);
      return bit & 7 ? ((data[b] & 15) << 8) | data[b + 1] : (data[b] << 4) | (data[b + 1] >> 4);
    }
    default:
      throw new PSError('rangecheck', `${bpc} bits per sample`);
  }
}

function putSample(data: Uint8Array, rowStart: number, i: number, bpc: number, v: number): void {
  switch (bpc) {
    case 8:
      data[rowStart + i] = v;
      return;
    case 16:
      data[rowStart + 2 * i] = v >> 8;
      data[rowStart + 2 * i + 1] = v & 255;
      return;
    default: {
      const bit = i * bpc;
      for (let k = 0; k < bpc; k++) {
        const b = bit + k;
        const on = (v >> (bpc - 1 - k)) & 1;
        if (on) data[rowStart + (b >> 3)] |= 0x80 >> (b & 7);
      }
    }
  }
}

/** Turn raw samples into display-list image data in a device space. */
function toDevice(g: Graphics, spec: ImageSpec, raw: Uint8Array): { data: Uint8Array; bpc: Image['bitsPerComponent']; space: Image['space'] } {
  const { cs, bpc, width: w, height: h, decode } = spec;
  const ncomp = components(cs);
  const space = deviceSpaceOf(cs);
  const isDevice = cs.fam === 'DeviceGray' || cs.fam === 'DeviceRGB' || cs.fam === 'DeviceCMYK' || cs.fam === 'CIE';
  const dflt = defaultDecode(cs, bpc);
  const plainDecode = decode.every((v, i) => v === dflt[i]);
  if (isDevice && plainDecode && (bpc === 1 || bpc === 2 || bpc === 4 || bpc === 8)) {
    return { data: raw, bpc: bpc as Image['bitsPerComponent'], space };
  }
  const max = (1 << bpc) - 1;
  const rowBytes = Math.ceil((w * ncomp * bpc) / 8);
  const outN = spaceComps[space];
  g.ip.alloc(w * h * outN);
  const out = new Uint8Array(w * h * outN);
  const cache = new Map<string, Color>();
  const comps = new Array<number>(ncomp);
  for (let y = 0; y < h; y++) {
    g.ip.tick();
    for (let x = 0; x < w; x++) {
      let key = '';
      for (let c = 0; c < ncomp; c++) {
        const s = getSample(raw, y * rowBytes, x * ncomp + c, bpc);
        const dmin = decode[2 * c] ?? 0;
        const dmax = decode[2 * c + 1] ?? 1;
        comps[c] = dmin + (s * (dmax - dmin)) / max;
        if (!isDevice) key += `${s},`;
      }
      const o = (y * w + x) * outN;
      if (isDevice) {
        for (let c = 0; c < outN; c++) out[o + c] = Math.round(Math.max(0, Math.min(1, comps[c] ?? 0)) * 255);
        continue;
      }
      let col = cache.get(key);
      if (!col) {
        col = g.deviceColor(cs, comps);
        if (cache.size < 70000) cache.set(key, col);
      }
      for (let c = 0; c < outN; c++) out[o + c] = Math.round((col.v[c] ?? 0) * 255);
    }
  }
  return { data: out, bpc: 8, space };
}

/** The matrix that places the unit square image (PDF's convention) for this ImageMatrix under the CTM. */
function placement(spec: { width: number; height: number; matrix: Matrix }, ctm: Matrix): Matrix | null {
  const inv = invert(spec.matrix);
  if (!inv) return null;
  return mul(mul([spec.width, 0, 0, -spec.height, 0, spec.height], inv), ctm);
}

function emitImage(ip: Interp, spec: ImageSpec, image: Image): void {
  const g = gfx(ip);
  const m = placement(spec, g.gs.ctm);
  if (!m) return;
  const op: { op: 'image'; image: Image; alpha?: number } = { op: 'image', image };
  if (g.gs.alpha < 1) op.alpha = g.gs.alpha;
  g.emitAll([{ op: 'save' }, { op: 'transform', m }, op, { op: 'restore' }]);
}

/** A grey stand-in for data this converter cannot decode. */
function placeholder(ip: Interp, spec: ImageSpec, why: string): void {
  ip.warn(why);
  const image: Image = { width: 1, height: 1, bitsPerComponent: 8, space: 'gray', data: Uint8Array.of(192) };
  emitImage(ip, spec, image);
}

function drawImage(ip: Interp, spec: ImageSpec, alpha?: Uint8Array): void {
  const g = gfx(ip);
  const ncomp = components(spec.cs);
  checkSize(ip, spec.width, spec.height, ncomp);
  if (spec.sources.length === 1) {
    const jpeg = jpegOf(ip, spec.sources[0]);
    if (jpeg) {
      // The shared JPEG decoder (also the SVG converter's), with samples as DCTDecode delivers them: Adobe's
      // inverted CMYK left as stored, for the program's Decode array to undo.
      let decoded: Image;
      try {
        decoded = decodeJpeg(jpeg, { charge: (b) => ip.alloc(b), tick: () => ip.tick() }, { adobeAsStored: true });
      } catch (e) {
        if (!(e instanceof InputError)) throw e;
        placeholder(ip, spec, `a JPEG (DCTDecode) image could not be decoded: ${e.message}`);
        return;
      }
      const decodedComponents = decoded.space === 'gray' ? 1 : decoded.space === 'rgb' ? 3 : 4;
      if (decodedComponents !== components(spec.cs)) {
        placeholder(ip, spec, `a JPEG image has ${decodedComponents} components where its colour space has ${components(spec.cs)}`);
        return;
      }
      if (decoded.width !== spec.width || decoded.height !== spec.height) {
        ip.warn(`a JPEG image is ${decoded.width} x ${decoded.height} where its image dictionary says ${spec.width} x ${spec.height}; the JPEG's size was used`);
      }
      // The decoded samples are what DCTDecode delivers: 8-bit, then the image's Decode and colour space apply.
      const jspec: ImageSpec = { ...spec, width: decoded.width, height: decoded.height, bpc: 8 };
      if (g.nullDepth > 0) return;
      const dev = toDevice(g, jspec, decoded.data);
      const img: Image = { width: jspec.width, height: jspec.height, bitsPerComponent: dev.bpc, space: dev.space, data: dev.data };
      if (spec.interpolate) img.interpolate = true;
      if (alpha) img.alpha = alpha;
      emitImage(ip, spec, img);
      return;
    }
  }
  const { data: raw, short } = readSamples(ip, spec, ncomp);
  if (short) ip.warn('image data ended early; the rest of the image was filled with zeros');
  if (g.nullDepth > 0) return;
  const dev = toDevice(g, spec, raw);
  const image: Image = { width: spec.width, height: spec.height, bitsPerComponent: dev.bpc, space: dev.space, data: dev.data };
  if (spec.interpolate) image.interpolate = true;
  if (alpha) image.alpha = alpha;
  emitImage(ip, spec, image);
}

function jpegOf(_ip: Interp, src: PSObject): Uint8Array | null {
  if (src.t !== 'file') return null;
  const f = src.f;
  if (f instanceof LazyFile && f.name === 'DCTDecode') {
    const t = f.target;
    if (t instanceof BufferFile) return t.data;
  }
  return null;
}

function sourcesOf(ip: Interp, d: PSDict, n: number): { sources: PSObject[]; multi: boolean } {
  const src = ip.dictGet(d, 'DataSource');
  if (!src) throw new PSError('undefined', 'the image dictionary has no /DataSource');
  const multiObj = ip.dictGet(d, 'MultipleDataSources');
  const multi = multiObj?.t === 'bool' && multiObj.v;
  if (multi) {
    if (src.t !== 'array' || src.len < n) throw new PSError('typecheck', 'MultipleDataSources needs an array of sources');
    const list: PSObject[] = [];
    for (let i = 0; i < n; i++) list.push(src.a.items[src.off + i]);
    return { sources: list, multi: true };
  }
  return { sources: [src], multi: false };
}

function specFromDict(ip: Interp, d: PSDict, cs: ColorSpace): ImageSpec {
  const width = dnum(ip, d, 'Width');
  const height = dnum(ip, d, 'Height');
  const bpc = dnum(ip, d, 'BitsPerComponent');
  const mObj = ip.dictGet(d, 'ImageMatrix');
  if (!mObj) throw new PSError('undefined', 'the image dictionary has no /ImageMatrix');
  const matrix = numbers(mObj, 6) as Matrix;
  const decObj = ip.dictGet(d, 'Decode');
  const decode = decObj ? numbers(decObj) : defaultDecode(cs, bpc);
  const interp = ip.dictGet(d, 'Interpolate');
  const n = components(cs);
  const { sources, multi } = sourcesOf(ip, d, n);
  return { width, height, bpc, matrix, sources, multi, cs, decode, interpolate: interp?.t === 'bool' && interp.v };
}

/** Read a 1-bit-or-more mask into an alpha plane of the image's size (painted where the decoded sample is 0). */
function maskToAlpha(ip: Interp, mask: Uint8Array, mw: number, mh: number, mbpc: number, invertBits: boolean, w: number, h: number): Uint8Array {
  const rowBytes = Math.ceil((mw * mbpc) / 8);
  ip.alloc(w * h);
  const alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    ip.tick();
    const my = Math.min(mh - 1, Math.floor((y * mh) / h));
    for (let x = 0; x < w; x++) {
      const mx = Math.min(mw - 1, Math.floor((x * mw) / w));
      let s = getSample(mask, my * rowBytes, mx, mbpc) ? 1 : 0;
      if (invertBits) s = 1 - s;
      alpha[y * w + x] = s === 0 ? 255 : 0;
    }
  }
  return alpha;
}

function imageType3(ip: Interp, d: PSDict): void {
  const dataDict = ip.dictGet(d, 'DataDict');
  const maskDict = ip.dictGet(d, 'MaskDict');
  if (dataDict?.t !== 'dict' || maskDict?.t !== 'dict') throw new PSError('typecheck', 'ImageType 3 needs /DataDict and /MaskDict');
  const it = dnum(ip, d, 'InterleaveType');
  const cs = gfx(ip).gs.cs;
  const width = dnum(ip, dataDict, 'Width');
  const height = dnum(ip, dataDict, 'Height');
  const bpc = dnum(ip, dataDict, 'BitsPerComponent');
  const matrix = numbers(ip.dictGet(dataDict, 'ImageMatrix') ?? ip.newArray(0), 6) as Matrix;
  const decObj = ip.dictGet(dataDict, 'Decode');
  const decode = decObj ? numbers(decObj) : defaultDecode(cs, bpc);
  const mw = dnum(ip, maskDict, 'Width');
  const mh = dnum(ip, maskDict, 'Height');
  const mbpc = dnum(ip, maskDict, 'BitsPerComponent', 1);
  const mdecObj = ip.dictGet(maskDict, 'Decode');
  const mdec = mdecObj ? numbers(mdecObj) : [0, 1];
  const invertBits = mdec[0] > mdec[1];
  const ncomp = components(cs);
  checkSize(ip, width, height, ncomp + 1);
  checkSize(ip, mw, mh, 1);
  const interp = ip.dictGet(dataDict, 'Interpolate');
  const base: ImageSpec = { width, height, bpc, matrix, sources: [], multi: false, cs, decode, interpolate: interp?.t === 'bool' && interp.v };
  if (it === 3) {
    const msrc = ip.dictGet(maskDict, 'DataSource');
    if (!msrc) throw new PSError('undefined', 'the mask has no /DataSource');
    const mr = new SourceReader(ip, msrc);
    const mask = mr.read(Math.ceil((mw * mbpc) / 8) * mh);
    mr.finish();
    const alpha = maskToAlpha(ip, mask, mw, mh, mbpc, invertBits, width, height);
    const { sources, multi } = sourcesOf(ip, dataDict, ncomp);
    drawImage(ip, { ...base, sources, multi }, alpha);
    return;
  }
  const src = ip.dictGet(dataDict, 'DataSource');
  if (!src) throw new PSError('undefined', 'the image has no /DataSource');
  const reader = new SourceReader(ip, src);
  const g = gfx(ip);
  if (it === 1) {
    // Each pixel: the mask sample, then the colour samples, all with the image's bits per component.
    const per = ncomp + 1;
    const rowBytes = Math.ceil((width * per * bpc) / 8);
    const raw = reader.read(rowBytes * height);
    reader.finish();
    const outRow = Math.ceil((width * ncomp * bpc) / 8);
    ip.alloc(outRow * height + width * height);
    const colour = new Uint8Array(outRow * height);
    const alpha = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      ip.tick();
      for (let x = 0; x < width; x++) {
        let m = getSample(raw, y * rowBytes, x * per, bpc) ? 1 : 0;
        if (invertBits) m = 1 - m;
        alpha[y * width + x] = m === 0 ? 255 : 0;
        for (let c = 0; c < ncomp; c++) putSample(colour, y * outRow, x * ncomp + c, bpc, getSample(raw, y * rowBytes, x * per + 1 + c, bpc));
      }
    }
    if (g.nullDepth > 0) return;
    const dev = toDevice(g, base, colour);
    emitImage(ip, base, { width, height, bitsPerComponent: dev.bpc, space: dev.space, data: dev.data, alpha });
    return;
  }
  if (it === 2) {
    // Blocks of rows: one mask row, then height/maskHeight image rows.
    const per = Math.max(1, Math.round(height / mh));
    const mRow = Math.ceil((mw * mbpc) / 8);
    const iRow = Math.ceil((width * ncomp * bpc) / 8);
    ip.alloc(mRow * mh + iRow * height);
    const mask = new Uint8Array(mRow * mh);
    const colour = new Uint8Array(iRow * height);
    let y = 0;
    for (let my = 0; my < mh; my++) {
      ip.tick();
      mask.set(reader.read(mRow), my * mRow);
      for (let k = 0; k < per && y < height; k++, y++) colour.set(reader.read(iRow), y * iRow);
    }
    reader.finish();
    const alpha = maskToAlpha(ip, mask, mw, mh, mbpc, invertBits, width, height);
    if (g.nullDepth > 0) return;
    const dev = toDevice(g, base, colour);
    emitImage(ip, base, { width, height, bitsPerComponent: dev.bpc, space: dev.space, data: dev.data, alpha });
    return;
  }
  throw new PSError('rangecheck', `InterleaveType ${it}`);
}

function imageType4(ip: Interp, d: PSDict, cs: ColorSpace): void {
  const spec = specFromDict(ip, d, cs);
  const mc = ip.dictGet(d, 'MaskColor');
  const ncomp = components(cs);
  checkSize(ip, spec.width, spec.height, ncomp);
  const { data: raw } = readSamples(ip, spec, ncomp);
  const g = gfx(ip);
  let alpha: Uint8Array | undefined;
  if (mc && mc.t === 'array') {
    const vals = numbers(mc);
    const ranges = vals.length === 2 * ncomp;
    ip.alloc(spec.width * spec.height);
    alpha = new Uint8Array(spec.width * spec.height);
    const rowBytes = Math.ceil((spec.width * ncomp * spec.bpc) / 8);
    for (let y = 0; y < spec.height; y++) {
      ip.tick();
      for (let x = 0; x < spec.width; x++) {
        let masked = true;
        for (let c = 0; c < ncomp && masked; c++) {
          const s = getSample(raw, y * rowBytes, x * ncomp + c, spec.bpc);
          masked = ranges ? s >= vals[2 * c] && s <= vals[2 * c + 1] : s === vals[c];
        }
        alpha[y * spec.width + x] = masked ? 0 : 255;
      }
    }
  }
  if (g.nullDepth > 0) return;
  const dev = toDevice(g, spec, raw);
  const image: Image = { width: spec.width, height: spec.height, bitsPerComponent: dev.bpc, space: dev.space, data: dev.data };
  if (alpha) image.alpha = alpha;
  if (spec.interpolate) image.interpolate = true;
  emitImage(ip, spec, image);
}

function imageDict(ip: Interp, d: PSDict): void {
  const type = dnum(ip, d, 'ImageType', 1);
  const cs = gfx(ip).gs.cs;
  if (cs.fam === 'Pattern') throw new PSError('undefined', 'an image in a Pattern colour space');
  if (type === 1) drawImage(ip, specFromDict(ip, d, cs));
  else if (type === 3) imageType3(ip, d);
  else if (type === 4) imageType4(ip, d, cs);
  else throw new PSError('unsupported', `ImageType ${type}`);
}

function imagemask(ip: Interp, spec: { width: number; height: number; matrix: Matrix; source: PSObject; polarity: boolean; interpolate: boolean }): void {
  const g = gfx(ip);
  checkSize(ip, spec.width, spec.height, 1);
  const rowBytes = Math.ceil(spec.width / 8);
  const r = new SourceReader(ip, spec.source);
  const data = r.read(rowBytes * spec.height);
  r.finish();
  if (r.short) ip.warn('image mask data ended early');
  if (g.nullDepth > 0) return;
  const paint = g.currentPaint(null, 'nonzero', false);
  if (!paint) return;
  let color: Color;
  if (paint.kind === 'color') color = paint.color;
  else {
    ip.warn('an image mask painted with a pattern was drawn with the pattern\'s first colour');
    color = paint.stops[0]?.color ?? { space: 'gray', v: [0] };
  }
  const image: Image = {
    width: spec.width,
    height: spec.height,
    bitsPerComponent: 1,
    space: 'gray',
    data,
    stencil: { color, invert: spec.polarity },
  };
  if (spec.interpolate) image.interpolate = true;
  emitImage(ip, { width: spec.width, height: spec.height, matrix: spec.matrix, sources: [], multi: false, bpc: 1, cs: GRAY, decode: [0, 1], interpolate: false }, image);
}

export function imageOperators(): Ops {
  return {
    image: (ip) => {
      if (ip.peek().t === 'dict') {
        imageDict(ip, ip.popDict());
        return;
      }
      const src = ip.pop();
      const matrix = numbers(ip.pop(), 6) as Matrix;
      const [width, height, bpc] = ip.popNums(3);
      drawImage(ip, { width, height, bpc, matrix, sources: [src], multi: false, cs: GRAY, decode: [0, 1], interpolate: false });
    },
    colorimage: (ip) => {
      const ncomp = ip.popInt();
      const multi = ip.popBool();
      if (ncomp !== 1 && ncomp !== 3 && ncomp !== 4) throw new PSError('rangecheck', 'colorimage takes 1, 3 or 4 components');
      const sources: PSObject[] = [];
      for (let i = 0; i < (multi ? ncomp : 1); i++) sources.unshift(ip.pop());
      const matrix = numbers(ip.pop(), 6) as Matrix;
      const [width, height, bpc] = ip.popNums(3);
      const cs = ncomp === 1 ? GRAY : ncomp === 3 ? RGB : CMYK;
      drawImage(ip, { width, height, bpc, matrix, sources, multi, cs, decode: defaultDecode(cs, bpc), interpolate: false });
    },
    imagemask: (ip) => {
      if (ip.peek().t === 'dict') {
        const d = ip.popDict();
        const decObj = ip.dictGet(d, 'Decode');
        const dec = decObj ? numbers(decObj) : [0, 1];
        const src = ip.dictGet(d, 'DataSource');
        if (!src) throw new PSError('undefined', 'the image mask has no /DataSource');
        const interp = ip.dictGet(d, 'Interpolate');
        imagemask(ip, {
          width: dnum(ip, d, 'Width'),
          height: dnum(ip, d, 'Height'),
          matrix: numbers(ip.dictGet(d, 'ImageMatrix') ?? ip.newArray(0), 6) as Matrix,
          source: src,
          polarity: dec[0] > dec[1],
          interpolate: interp?.t === 'bool' && interp.v,
        });
        return;
      }
      const src = ip.pop();
      const matrix = numbers(ip.pop(), 6) as Matrix;
      const polarity = ip.popBool();
      const [width, height] = ip.popNums(2);
      imagemask(ip, { width, height, matrix, source: src, polarity, interpolate: false });
    },
  };
}

export function installImages(ip: Interp): void {
  ip.defineOps(imageOperators());
}
