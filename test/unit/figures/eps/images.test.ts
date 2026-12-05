// EPS images: image, colorimage, imagemask; dictionary forms; ImageType 3 and 4; data from strings, procedures,
// the current file and filters; JPEG through DCTDecode.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { Image } from '../../../../src/shared/figures/displayList';
import { decodeJpeg } from '../../../../src/shared/figures/codecs/jpeg';
import { eps, figure, opsOf } from './helpers';

const FIX = path.resolve(__dirname, '../../../../../test/fixtures/figures/eps');
const fixture = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(path.join(FIX, name)));

function oneImage(body: string): { image: Image; m: number[] } {
  const f = figure(body);
  const imgs = opsOf(f, 'image');
  assert.equal(imgs.length, 1, 'one image');
  const t = opsOf(f, 'transform');
  return { image: imgs[0].image, m: t[t.length - 1].m };
}

describe('EPS images: operand forms', () => {
  it('image: 8-bit gray from a procedure reading hex from the current file (gnuplot/matplotlib style)', () => {
    const { image, m } = oneImage('/picstr 2 string def 10 20 translate 30 40 scale 2 2 8 [2 0 0 -2 0 2] { currentfile picstr readhexstring pop } image\n00ff\n8040\n');
    assert.equal(image.space, 'gray');
    assert.equal(image.bitsPerComponent, 8);
    assert.deepEqual([...image.data], [0, 255, 128, 64]);
    // [2 0 0 -2 0 2] is the standard top-down matrix: the image fills the unit square of user space.
    assert.deepEqual(m, [30, 0, 0, 40, 10, 20]);
  });

  it('image with a bottom-up matrix flips', () => {
    const { m } = oneImage('2 2 8 [2 0 0 2 0 0] <00ff8040> image');
    assert.deepEqual(m, [1, 0, 0, -1, 0, 1]);
  });

  it('colorimage, one source and separate sources', () => {
    const a = oneImage('1 1 8 [1 0 0 -1 0 1] <ff8000> false 3 colorimage').image;
    assert.equal(a.space, 'rgb');
    assert.deepEqual([...a.data], [255, 128, 0]);
    const b = oneImage('2 1 8 [2 0 0 -1 0 1] <ff00> <8000> <0010> true 3 colorimage').image;
    assert.deepEqual([...b.data], [255, 128, 0, 0, 0, 16]);
    const c = oneImage('1 1 8 [1 0 0 -1 0 1] <00000080> false 4 colorimage').image;
    assert.equal(c.space, 'cmyk');
  });

  it('1, 2 and 4 bit samples pass through; 12 bits become 8', () => {
    assert.equal(oneImage('8 1 1 [8 0 0 -1 0 1] <a5> image').image.bitsPerComponent, 1);
    assert.equal(oneImage('4 1 2 [4 0 0 -1 0 1] <1b> image').image.bitsPerComponent, 2);
    const t = oneImage('2 1 12 [2 0 0 -1 0 1] <fff000> image').image;
    assert.equal(t.bitsPerComponent, 8);
    assert.deepEqual([...t.data], [255, 0]);
  });

  it('imagemask paints the current colour as a stencil', () => {
    const { image } = oneImage('1 0 0 setrgbcolor 8 2 true [8 0 0 -2 0 2] <f00f> imagemask');
    assert.equal(image.bitsPerComponent, 1);
    assert.deepEqual(image.stencil, { color: { space: 'rgb', v: [1, 0, 0] }, invert: true });
    assert.deepEqual([...image.data], [0xf0, 0x0f]);
  });

  it('a string data source is used again when the image needs more', () => {
    assert.deepEqual([...oneImage('4 1 8 [4 0 0 -1 0 1] <0102> image').image.data], [1, 2, 1, 2]);
  });

  it('short data is filled with zeros and warned about', () => {
    const f = figure('2 2 8 [2 0 0 -2 0 2] { () } image');
    assert.deepEqual([...opsOf(f, 'image')[0].image.data], [0, 0, 0, 0]);
    assert.ok(f.warnings.some((w) => /ended early/.test(w.message)));
  });
});

describe('EPS images: dictionary forms', () => {
  it('ImageType 1 with Decode, an Indexed space and a filter on the current file', () => {
    const data = Buffer.from([0, 1, 1, 0]).toString('hex');
    const { image } = oneImage(
      `[/Indexed /DeviceRGB 1 <ff0000 0000ff>] setcolorspace\n<< /ImageType 1 /Width 2 /Height 2 /BitsPerComponent 8 /ImageMatrix [2 0 0 -2 0 2] /Decode [0 255] /DataSource currentfile /ASCIIHexDecode filter >> image\n${data}>\n`,
    );
    assert.equal(image.space, 'rgb');
    assert.deepEqual([...image.data], [255, 0, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0]);
  });

  it('Decode [1 0] inverts gray', () => {
    const { image } = oneImage('/DeviceGray setcolorspace << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /ImageMatrix [2 0 0 -1 0 1] /Decode [1 0] /DataSource <00ff> >> image');
    assert.deepEqual([...image.data], [255, 0]);
  });

  it('Cairo style: ASCII85 and Flate on the current file, RGB', () => {
    const raw = Buffer.from([1, 2, 3, 4, 5, 6]);
    const a85 = ascii85(zlib.deflateSync(raw));
    const { image } = oneImage(
      `/DeviceRGB setcolorspace\n<< /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /Decode [0 1 0 1 0 1] /ImageMatrix [2 0 0 -1 0 1] /DataSource currentfile /ASCII85Decode filter /FlateDecode filter >> image\n${a85}~>\n0 0 1 1 rectfill`,
    );
    assert.deepEqual([...image.data], [1, 2, 3, 4, 5, 6]);
  });

  it('MultipleDataSources', () => {
    const { image } = oneImage('/DeviceRGB setcolorspace << /ImageType 1 /Width 1 /Height 1 /BitsPerComponent 8 /ImageMatrix [1 0 0 -1 0 1] /MultipleDataSources true /DataSource [<10> <20> <30>] >> image');
    assert.deepEqual([...image.data], [16, 32, 48]);
  });

  it('ImageType 3 with a separate mask (InterleaveType 3) gives a soft mask', () => {
    const { image } = oneImage(
      '/DeviceGray setcolorspace << /ImageType 3 /InterleaveType 3 /DataDict << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /ImageMatrix [2 0 0 -1 0 1] /DataSource <1122> >> /MaskDict << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 1 /ImageMatrix [2 0 0 -1 0 1] /DataSource <40> >> >> image',
    );
    assert.deepEqual([...image.data], [0x11, 0x22]);
    assert.deepEqual([...(image.alpha as Uint8Array)], [255, 0]);
  });

  it('ImageType 3 InterleaveType 1 and 2', () => {
    const a = oneImage(
      '/DeviceGray setcolorspace << /ImageType 3 /InterleaveType 1 /DataDict << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /ImageMatrix [2 0 0 -1 0 1] /DataSource <00aaffbb> >> /MaskDict << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /Decode [1 0] >> >> image',
    ).image;
    assert.deepEqual([...a.data], [0xaa, 0xbb]);
    assert.deepEqual([...(a.alpha as Uint8Array)], [0, 255]);
    const b = oneImage(
      '/DeviceGray setcolorspace << /ImageType 3 /InterleaveType 2 /DataDict << /ImageType 1 /Width 2 /Height 2 /BitsPerComponent 8 /ImageMatrix [2 0 0 -2 0 2] /DataSource <80 0102 00 0304> >> /MaskDict << /ImageType 1 /Width 2 /Height 2 /BitsPerComponent 1 >> >> image',
    ).image;
    assert.deepEqual([...b.data], [1, 2, 3, 4]);
    assert.deepEqual([...(b.alpha as Uint8Array)], [0, 255, 255, 255]);
  });

  it('ImageType 4 colour key masking', () => {
    const { image } = oneImage('/DeviceGray setcolorspace << /ImageType 4 /Width 3 /Height 1 /BitsPerComponent 8 /ImageMatrix [3 0 0 -1 0 1] /MaskColor [5 6] /DataSource <050607> >> image');
    assert.deepEqual([...(image.alpha as Uint8Array)], [0, 0, 255]);
  });

  it('a Separation image runs the tint transform per sample value', () => {
    const { image } = oneImage('[/Separation /Spot /DeviceRGB { dup dup }] setcolorspace << /ImageType 1 /Width 2 /Height 1 /BitsPerComponent 8 /ImageMatrix [2 0 0 -1 0 1] /DataSource <00ff> >> image');
    assert.equal(image.space, 'rgb');
    assert.deepEqual([...image.data], [0, 0, 0, 255, 255, 255]);
  });

  it('refuses an image over the size limit', () => {
    const r = eps('100000 100000 8 [1 0 0 1 0 0] <00> image');
    assert.ok('failed' in r);
    assert.match(r.message, /limit/);
  });
});

describe('EPS images: JPEG (DCTDecode)', () => {
  const close = (a: Uint8Array, b: Uint8Array, maxDiff: number, meanDiff: number): void => {
    assert.equal(a.length, b.length);
    let sum = 0;
    let max = 0;
    for (let i = 0; i < a.length; i++) {
      const d = Math.abs(a[i] - b[i]);
      sum += d;
      max = Math.max(max, d);
    }
    assert.ok(max <= maxDiff, `max difference ${max}`);
    assert.ok(sum / a.length <= meanDiff, `mean difference ${sum / a.length}`);
  };

  // The shared decoder (src/shared/figures/codecs/jpeg.ts), as the EPS converter calls it.
  const budget = { tick: () => undefined, charge: () => undefined };

  it('decodes baseline gray and 4:4:4 colour like a reference decoder', () => {
    const g = decodeJpeg(fixture('gray.jpg'), budget, { adobeAsStored: true });
    assert.equal(g.space, 'gray');
    close(g.data, fixture('gray-pixels.data'), 2, 0.6);
    const c = decodeJpeg(fixture('rgb444.jpg'), budget, { adobeAsStored: true });
    assert.equal(c.width, 24);
    close(c.data, fixture('rgb444-pixels.data'), 4, 1.2);
  });

  it('decodes 4:2:0 colour (upsampled by replication, so a looser match)', () => {
    const c = decodeJpeg(fixture('rgb420.jpg'), budget, { adobeAsStored: true });
    close(c.data, fixture('rgb420-pixels.data'), 60, 6);
  });

  it('decodes progressive JPEG too', () => {
    const r = decodeJpeg(fixture('prog.jpg'), budget, { adobeAsStored: true });
    assert.deepEqual([r.width, r.height, r.space], [24, 16, 'rgb']);
  });

  it("leaves Adobe's inverted CMYK as stored, as DCTDecode delivers it, only when asked", () => {
    // The SVG converter's CMYK fixture, which Pillow writes with Adobe's marker.
    const bytes = new Uint8Array(fs.readFileSync(path.join(FIX, '..', 'svg', 'jpeg', 'cmyk.jpg')));
    const stored = decodeJpeg(bytes, budget, { adobeAsStored: true });
    const shown = decodeJpeg(bytes, budget);
    assert.equal(stored.space, 'cmyk');
    assert.ok(stored.data.every((v, i) => v === 255 - shown.data[i]));
  });

  it('an image with DCTDecode data in an EPS', () => {
    const hex = Buffer.from(fixture('gray.jpg')).toString('hex');
    const { image } = oneImage(`/DeviceGray setcolorspace << /ImageType 1 /Width 10 /Height 9 /BitsPerComponent 8 /ImageMatrix [10 0 0 -9 0 9] /DataSource currentfile /ASCIIHexDecode filter /DCTDecode filter >> image\n${hex}>\n`);
    assert.equal(image.width, 10);
    close(image.data, fixture('gray-pixels.data'), 2, 0.6);
  });

  it('binary JPEG data on the current file (Photoshop style): the program goes on after its EOI marker', () => {
    const jpg = Buffer.from(fixture('gray.jpg')).toString('latin1');
    const f = figure(`/DeviceGray setcolorspace << /ImageType 1 /Width 10 /Height 9 /BitsPerComponent 8 /ImageMatrix [10 0 0 -9 0 9] /DataSource currentfile /DCTDecode filter >> image\n${jpg}\nnewpath 0 0 moveto 10 10 lineto stroke\n`);
    assert.equal(opsOf(f, 'image').length, 1);
    assert.equal(opsOf(f, 'stroke').length, 1, 'the stroke after the JPEG is drawn');
    assert.deepEqual(f.warnings, []);
  });

  it('a progressive JPEG in an EPS is drawn; one it cannot decode becomes a gray placeholder with a warning', () => {
    const image = (bytes: Uint8Array) =>
      figure(`/DeviceRGB setcolorspace << /ImageType 1 /Width 24 /Height 16 /BitsPerComponent 8 /ImageMatrix [24 0 0 -16 0 16] /DataSource currentfile /ASCIIHexDecode filter /DCTDecode filter >> image\n${Buffer.from(bytes).toString('hex')}>\n`);
    const prog = image(fixture('prog.jpg'));
    assert.deepEqual(opsOf(prog, 'image').map((o) => [o.image.width, o.image.height]), [[24, 16]]);
    assert.ok(!prog.warnings.some((w) => /JPEG/.test(w.message)), JSON.stringify(prog.warnings));
    const broken = image(fixture('prog.jpg').slice(0, 300));
    assert.equal(opsOf(broken, 'image').length, 1);
    assert.ok(broken.warnings.some((w) => /a JPEG \(DCTDecode\) image could not be decoded/.test(w.message)), JSON.stringify(broken.warnings));
  });
});

function ascii85(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 4) {
    const chunk = [b[i], b[i + 1] ?? 0, b[i + 2] ?? 0, b[i + 3] ?? 0];
    let v = ((chunk[0] << 24) | (chunk[1] << 16) | (chunk[2] << 8) | chunk[3]) >>> 0;
    const n = Math.min(4, b.length - i);
    if (v === 0 && n === 4) {
      out += 'z';
      continue;
    }
    const digits: string[] = [];
    for (let k = 0; k < 5; k++) {
      digits.unshift(String.fromCharCode(33 + (v % 85)));
      v = Math.floor(v / 85);
    }
    out += digits.slice(0, n + 1).join('');
  }
  return out;
}

describe('EPS images: the program goes on after filtered data', () => {
  it('an image that reads a RunLength filter on the current file leaves its end marker behind it (ImageMagick style)', () => {
    // Two bytes repeated (255 - 1 = 254 means 3 copies), then the end-of-data byte 128, then more program.
    const data = String.fromCharCode(254, 7, 128);
    const f = figure(`/DeviceGray setcolorspace << /ImageType 1 /Width 3 /Height 1 /BitsPerComponent 8 /Decode [0 1] /ImageMatrix [3 0 0 -1 0 1] /DataSource currentfile /RunLengthDecode filter >> image\n${data}\n0 0 1 1 rectfill`);
    assert.deepEqual([...opsOf(f, 'image')[0].image.data], [7, 7, 7]);
    assert.equal(opsOf(f, 'fill').length, 1);
  });

  it('the same with ASCII85 and ASCIIHex data', () => {
    const a = figure('2 1 8 [2 0 0 -1 0 1] currentfile /ASCIIHexDecode filter image\n0aff\n>\n0 0 1 1 rectfill');
    assert.equal(opsOf(a, 'fill').length, 1);
    const b = figure('1 1 8 [1 0 0 -1 0 1] currentfile /ASCII85Decode filter image\n"9~>\n0 0 1 1 rectfill');
    assert.equal(opsOf(b, 'fill').length, 1);
  });
});
