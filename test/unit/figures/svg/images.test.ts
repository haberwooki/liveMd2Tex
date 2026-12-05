// The SVG converter's image decoders: PNG (png.ts) against PNG files this test writes, every colour type, bit
// depth, filter and interlacing; JPEG (jpeg.ts) against pdf.js's decoder (pdfjs-dist, a development dependency) on
// small files in test/fixtures/figures/svg/jpeg. Those were made with Pillow 12.2 from a generated 3-colour
// pattern: baseline 4:4:4, 4:2:2 and 4:2:0, progressive 4:2:0 and 4:4:4 (with successive approximation), gray
// baseline and progressive, Adobe CMYK, and restart markers every 2 blocks.

import * as assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Budget, InputError, LimitError } from '../../../../src/shared/figures/svg/budget';
import { decodeJpeg } from '../../../../src/shared/figures/codecs/jpeg';
import { decodePng } from '../../../../src/shared/figures/svg/png';
import { makePng, type PngSpec } from './svgTestKit';

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const JPEG_DIR = path.join(ROOT, 'test', 'fixtures', 'figures', 'svg', 'jpeg');
const budget = (memoryBytes = 1 << 28): Budget => new Budget({ timeMs: 60_000, memoryBytes });

function pattern(w: number, h: number, channels: number, max: number): number[][] {
  const rows: number[][] = [];
  for (let y = 0; y < h; y++) {
    const r: number[] = [];
    for (let x = 0; x < w; x++) for (let c = 0; c < channels; c++) r.push((x * 7 + y * 13 + c * 5) % (max + 1));
    rows.push(r);
  }
  return rows;
}

describe('SVG image decoders', () => {
  describe('PNG', () => {
    it('decodes gray at bit depths 1, 2, 4, 8 and 16 to 8-bit samples', () => {
      for (const depth of [1, 2, 4, 8, 16]) {
        const max = (1 << depth) - 1;
        const samples = pattern(11, 5, 1, max);
        const img = decodePng(makePng({ width: 11, height: 5, colorType: 0, depth, samples }), budget());
        assert.equal(img.space, 'gray');
        assert.equal(img.bitsPerComponent, 8);
        const expect = samples.flat().map((v) => (depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / max)));
        assert.deepEqual([...img.data], expect, `depth ${depth}`);
        assert.equal(img.alpha, undefined);
      }
    });

    it('decodes RGB, gray+alpha and RGBA at 8 and 16 bits, with every row filter', () => {
      for (const [colorType, ch] of [
        [2, 3],
        [4, 2],
        [6, 4],
      ] as const) {
        for (const depth of [8, 16]) {
          for (const filter of [0, 1, 2, 3, 4]) {
            const max = (1 << depth) - 1;
            const samples = pattern(7, 6, ch, max);
            const img = decodePng(makePng({ width: 7, height: 6, colorType, depth, samples, filter }), budget());
            const to8 = (v: number): number => (depth === 16 ? v >> 8 : v);
            const flatS = samples.flat().map(to8);
            const colour = ch === 2 ? 1 : 3;
            const data: number[] = [];
            const alpha: number[] = [];
            for (let i = 0; i < flatS.length; i += ch) {
              data.push(...flatS.slice(i, i + colour));
              if (ch === 2 || ch === 4) alpha.push(flatS[i + ch - 1]);
            }
            assert.deepEqual([...img.data], data, `type ${colorType} depth ${depth} filter ${filter}`);
            if (alpha.length) assert.deepEqual([...(img.alpha ?? [])], alpha);
          }
        }
      }
    });

    it('decodes palettes with tRNS alpha, and tRNS colour keys for gray and RGB', () => {
      const pal = decodePng(
        makePng({ width: 3, height: 1, colorType: 3, depth: 2, samples: [[0, 1, 2]], palette: [255, 0, 0, 0, 255, 0, 0, 0, 255], trns: [255, 128] }),
        budget(),
      );
      assert.equal(pal.space, 'rgb');
      assert.deepEqual([...pal.data], [255, 0, 0, 0, 255, 0, 0, 0, 255]);
      assert.deepEqual([...(pal.alpha ?? [])], [255, 128, 255]);
      const key = decodePng(makePng({ width: 3, height: 1, colorType: 2, depth: 8, samples: [[1, 2, 3, 4, 5, 6, 1, 2, 3]], trns: [0, 1, 0, 2, 0, 3] }), budget());
      assert.deepEqual([...(key.alpha ?? [])], [0, 255, 0]);
      const gray = decodePng(makePng({ width: 2, height: 1, colorType: 0, depth: 8, samples: [[9, 10]], trns: [0, 10] }), budget());
      assert.deepEqual([...(gray.alpha ?? [])], [255, 0]);
    });

    it('decodes Adam7 interlaced images, also smaller than the 8x8 pass grid', () => {
      for (const [w, h] of [
        [13, 9],
        [3, 2],
        [1, 1],
      ]) {
        const samples = pattern(w, h, 3, 255);
        const spec: PngSpec = { width: w, height: h, colorType: 2, depth: 8, samples, interlace: true, filter: 4 };
        const img = decodePng(makePng(spec), budget());
        assert.deepEqual([...img.data], samples.flat(), `${w} x ${h}`);
      }
      const gray = pattern(10, 10, 1, 1);
      assert.deepEqual([...decodePng(makePng({ width: 10, height: 10, colorType: 0, depth: 1, samples: gray, interlace: true }), budget()).data], gray.flat().map((v) => v * 255));
    });

    it('rejects broken files with a message', () => {
      const good = makePng({ width: 2, height: 2, colorType: 0, depth: 8, samples: [[1, 2], [3, 4]] });
      const cases: [Uint8Array, RegExp][] = [
        [good.slice(0, 40), /cut short|no image data/],
        [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), /no header/],
        [makePng({ width: 2, height: 1, colorType: 2, depth: 4, samples: [[1, 2, 3, 4, 5, 6]] }), /colour type 2 with bit depth 4/],
        [makePng({ width: 1, height: 1, colorType: 3, depth: 8, samples: [[0]] }), /no palette/],
        [new Uint8Array([1, 2, 3]), /not a PNG/],
      ];
      for (const [b, re] of cases) assert.throws(() => decodePng(b, budget()), (e: unknown) => e instanceof InputError && re.test(e.message));
    });

    it('caps inflation at the size the header promises (a small file cannot inflate into a large one)', () => {
      // A header for 1 x 1 pixels with a megabyte of zeros behind it.
      const good = makePng({ width: 1, height: 1, colorType: 0, depth: 8, samples: [[0]] });
      const bomb = new Uint8Array(good);
      const idatAt = findChunk(bomb, 'IDAT');
      const zeros = deflateSync(new Uint8Array(1 << 20));
      const patched = replaceChunk(bomb, idatAt, zeros);
      assert.ok(patched.length < 4096, 'the file is small');
      assert.throws(() => decodePng(patched, budget()), (e: unknown) => e instanceof InputError && /larger than its header says/.test(e.message));
    });

    it('refuses images over 100 megapixels before reading them, and counts memory', () => {
      const huge = makePng({ width: 1, height: 1, colorType: 0, depth: 8, samples: [[0]] });
      const dv = new DataView(huge.buffer);
      dv.setUint32(16, 20000);
      dv.setUint32(20, 20000);
      assert.throws(() => decodePng(huge, budget()), (e: unknown) => e instanceof InputError && /100 megapixels/.test(e.message));
      const big = makePng({ width: 200, height: 200, colorType: 6, depth: 8, samples: pattern(200, 200, 4, 255) });
      assert.throws(() => decodePng(big, budget(100_000)), LimitError);
    });
  });

  describe('JPEG', () => {
    let JpegImage: new () => { parse(b: Uint8Array): void; width: number; height: number; getData(o: { width: number; height: number; forceRGB: boolean }): Uint8Array };

    before(async () => {
      const mod = (await import(pathToFileURL(path.join(ROOT, 'node_modules', 'pdfjs-dist', 'image_decoders', 'pdf.image_decoders.mjs')).href)) as { JpegImage: typeof JpegImage };
      JpegImage = mod.JpegImage;
    });

    const files = readdirSync(JPEG_DIR).filter((f) => f.endsWith('.jpg'));

    it('has the fixture files, including the progressive refinement edge cases', () => {
      assert.ok(files.length >= 13, files.join(', '));
      // refine-*.jpg: successive approximation with long end-of-band runs across blocks, runs of 16 zeros (R = 15)
      // in refinement scans, many correction bits, restart markers inside progressive scans, and gray (single
      // component, non-interleaved) refinement. Each is compared with pdf.js by the tests below.
      for (const f of ['refine-q98.jpg', 'refine-q20.jpg', 'refine-restart.jpg', 'refine-gray.jpg']) assert.ok(files.includes(f), f);
    });

    it('refuses progressive scans with a bad spectral band or bit position', () => {
      const b = new Uint8Array(readFileSync(path.join(JPEG_DIR, 'progressive444.jpg')));
      const sos = findMarker(b, 0xda);
      const ns = b[sos + 4];
      const at = sos + 5 + ns * 2; // Ss, then Se, then Ah/Al
      for (const [i, v] of [
        [1, 64],
        [2, 0xee],
      ] as const) {
        const bad = b.slice();
        bad[at + i] = v;
        if (i === 1) bad[at] = 1;
        assert.throws(() => decodeJpeg(bad, budget()), (e: unknown) => e instanceof InputError && /bad spectral band or bit position/.test(e.message));
      }
    });

    for (const f of files) {
      it(`decodes ${f} as pdf.js does, within 3 levels a sample`, () => {
        const b = new Uint8Array(readFileSync(path.join(JPEG_DIR, f)));
        const ours = decodeJpeg(b, budget());
        const ref = new JpegImage();
        ref.parse(b);
        const want = ref.getData({ width: ref.width, height: ref.height, forceRGB: false });
        assert.equal(ours.width, ref.width);
        assert.equal(ours.height, ref.height);
        assert.equal(ours.space, f.includes('gray') ? 'gray' : f.startsWith('cmyk') ? 'cmyk' : 'rgb');
        assert.equal(ours.data.length, want.length);
        let max = 0;
        let sum = 0;
        for (let i = 0; i < want.length; i++) {
          const d = Math.abs(want[i] - ours.data[i]);
          max = Math.max(max, d);
          sum += d;
        }
        assert.ok(max <= 3, `largest difference ${max}`);
        assert.ok(sum / want.length < 0.5, `mean difference ${sum / want.length}`);
      });
    }

    it('rejects 12-bit, lossless and broken files with a message', () => {
      const b = new Uint8Array(readFileSync(path.join(JPEG_DIR, 'baseline444.jpg')));
      const sof = findMarker(b, 0xc0);
      const twelve = b.slice();
      twelve[sof + 4] = 12;
      assert.throws(() => decodeJpeg(twelve, budget()), (e: unknown) => e instanceof InputError && /12-bit/.test(e.message));
      const lossless = b.slice();
      lossless[sof + 1] = 0xc3;
      assert.throws(() => decodeJpeg(lossless, budget()), (e: unknown) => e instanceof InputError && /lossless/.test(e.message));
      assert.throws(() => decodeJpeg(b.slice(0, sof), budget()), (e: unknown) => e instanceof InputError && /no frame header/.test(e.message));
      assert.throws(() => decodeJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 200]), budget()), (e: unknown) => e instanceof InputError && /cut short/.test(e.message));
      // Cut in the middle of the scan data: decodes what is there, no exception.
      const cut = decodeJpeg(b.slice(0, Math.floor(b.length * 0.8)), budget());
      assert.equal(cut.width, 13);
    });

    it('refuses images over 100 megapixels before decoding, and counts memory', () => {
      const b = new Uint8Array(readFileSync(path.join(JPEG_DIR, 'baseline444.jpg')));
      const sof = findMarker(b, 0xc0);
      const huge = b.slice();
      huge[sof + 5] = 0xff;
      huge[sof + 6] = 0xff;
      huge[sof + 7] = 0xff;
      huge[sof + 8] = 0xff;
      assert.throws(() => decodeJpeg(huge, budget()), (e: unknown) => e instanceof InputError && /100 megapixels/.test(e.message));
      const big = b.slice();
      big[sof + 5] = 0x10;
      big[sof + 7] = 0x10;
      assert.throws(() => decodeJpeg(big, budget(1_000_000)), LimitError);
    });
  });
});

function findChunk(b: Uint8Array, type: string): number {
  let pos = 8;
  while (pos < b.length) {
    const len = new DataView(b.buffer, b.byteOffset).getUint32(pos);
    if (String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]) === type) return pos;
    pos += 12 + len;
  }
  return -1;
}

function replaceChunk(b: Uint8Array, at: number, data: Uint8Array): Uint8Array {
  const len = new DataView(b.buffer, b.byteOffset).getUint32(at);
  const out = new Uint8Array(b.length - len + data.length);
  out.set(b.subarray(0, at + 8));
  new DataView(out.buffer).setUint32(at, data.length);
  out.set(data, at + 8);
  out.set(b.subarray(at + 8 + len), at + 8 + data.length);
  return out;
}

function findMarker(b: Uint8Array, marker: number): number {
  for (let i = 2; i + 1 < b.length; i++) if (b[i] === 0xff && b[i + 1] === marker) return i;
  return -1;
}
