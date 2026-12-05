// The SVG converter on hostile input: entity bombs, deep nesting, huge sizes, <use> explosions, reference cycles,
// the time and memory limits, and random damage to the fixtures. Each must end in a Figure or a ConvertFailure
// with a plain message, quickly, and never in an exception.

import * as assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import type { ConvertLimits } from '../../../../src/shared/figures/displayList';
import { convertSvg, convertSvgForLatex } from '../../../../src/shared/figures/svg/index';
import type { Figure } from '../../../../src/shared/figures/displayList';
import { LIMITS, bytes, convert, fail, isFailure, ofKind, svg } from './svgTestKit';

/** Every number anywhere in the Figure (ops, box, images' sizes) is finite. */
function allFinite(fig: Figure): boolean {
  let ok = true;
  const walk = (v: unknown): void => {
    if (!ok) return;
    if (typeof v === 'number') ok = Number.isFinite(v);
    else if (v instanceof Uint8Array) return;
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  walk(fig.box);
  walk(fig.ops);
  return ok;
}

const DIR = path.resolve(__dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'figures', 'svg');

function timed<T>(f: () => T, maxMs: number, what: string): T {
  const t = Date.now();
  const r = f();
  const ms = Date.now() - t;
  assert.ok(ms < maxMs, `${what} took ${ms} ms`);
  return r;
}

describe('SVG converter on hostile input', () => {
  it('billion laughs: nested entities are not expanded recursively', () => {
    let dtd = '<!ENTITY lol "lol">';
    let prev = 'lol';
    for (let i = 1; i <= 12; i++) {
      dtd += `<!ENTITY lol${i} "${`&${prev};`.repeat(10)}">`;
      prev = `lol${i}`;
    }
    const src = `<?xml version="1.0"?><!DOCTYPE svg [${dtd}]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc>&lol12;</desc><rect width="1" height="1"/></svg>`;
    const fig = timed(() => convert(src), 1000, 'billion laughs');
    assert.equal(fig.ops.length, 2);
  });

  it('quadratic blow-up: one large entity used many times stops at the entity budget', () => {
    const big = 'a'.repeat(50_000);
    const src = `<!DOCTYPE svg [<!ENTITY a "${big}">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc>${'&a;'.repeat(1000)}</desc></svg>`;
    const r = timed(() => fail(src), 2000, 'quadratic blow-up');
    assert.match(r.message, /entities expand to more than/);
  });

  it('external entities and DTDs are never fetched', () => {
    const src = '<!DOCTYPE svg SYSTEM "http://example.invalid/x.dtd" [<!ENTITY x SYSTEM "file:///etc/passwd"><!ENTITY % p SYSTEM "http://example.invalid/p">%p;]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&x;</text><rect width="1" height="1"/></svg>';
    const fig = convert(src);
    assert.ok(fig.warnings.some((w) => /external entity/.test(w.message)));
  });

  it('deep nesting fails at depth 64 with a line number, at any depth', () => {
    for (const n of [65, 10_000, 500_000]) {
      const src = svg('<g>'.repeat(n) + '</g>'.repeat(n));
      const r = timed(() => fail(src), 3000, `nesting ${n}`);
      assert.match(r.message, /nests elements more than 64 deep/);
      assert.equal(r.line, 1);
    }
  });

  it('huge, infinite and negative sizes fail cleanly or are ignored', () => {
    assert.match(fail(svg('<rect width="1" height="1"/>', 'width="1e9" height="10"')).message, /larger than PDF's limit of 14400 pt/);
    // 1e400 reads as Infinity: not a length, so the drawing's box is the page.
    const inf = convert(svg('<rect width="4" height="4"/>', 'width="1e400" height="10"'));
    assert.ok(allFinite(inf));
    // Negative or zero sizes are not sizes either.
    const neg = convert(svg('<rect width="4" height="4"/>', 'width="-5" height="0"'));
    assert.deepEqual(neg.box, [0, 0, 3, 3]);
    assert.match(fail(svg('', 'width="-5" height="0"')).message, /draws nothing/);
  });

  it('puts no Infinity or NaN in any number of the Figure: overflowing coordinates, transforms and widths are left out', () => {
    const cases = [
      '<rect x="-1e300" y="0" width="1e300" height="5"/><path d="M 1e308 1e308 L-1e308 0"/><rect width="5" height="5"/>',
      '<g transform="scale(1e300)"><g transform="scale(1e300)"><rect width="5" height="5"/></g></g><rect width="5" height="5"/>',
      '<rect width="5" height="5" stroke="black" stroke-width="1e400"/><rect width="5" height="5" stroke-dasharray="1e400 1"/>',
      '<rect width="1e400" height="5"/><circle r="1e400"/><rect width="5" height="5" opacity="1e400"/>',
      '<linearGradient id="g" x2="1e400" gradientTransform="scale(1e300) scale(1e300)"><stop/><stop offset="1"/></linearGradient><rect width="5" height="5" fill="url(#g)"/>',
      '<svg width="10" height="10" viewBox="0 0 1e-300 1e-300"><rect width="5" height="5"/></svg><rect width="5" height="5"/>',
      '<text x="1e400" y="5" font-size="1e300">x</text><rect width="5" height="5"/>',
    ];
    for (const body of cases) {
      for (const area of ['page', 'drawing'] as const) {
        const r = convertSvg(bytes(svg(body)), LIMITS, { area });
        if (isFailure(r)) continue;
        assert.ok(allFinite(r), `${area}: ${body}`);
        assert.ok(r.ops.length > 0, body);
      }
      const l = convertSvgForLatex(bytes(svg(body)), LIMITS, { pdfName: 'x.pdf' });
      if (!isFailure(l)) {
        assert.ok(allFinite(l.figure), body);
        assert.doesNotMatch(l.pdfTex, /Infinity|NaN|e\+/, body);
      }
    }
    const warned = convert(svg('<rect x="-1e300" width="1e300" height="5"/><rect width="5" height="5"/>'));
    assert.ok(warned.warnings.some((w) => /too large to draw/.test(w.message) && w.line === 1));
  });

  it('converts 500,000 flat shapes and a clipped group of 70,000 <use> markers (no argument-list overflow)', () => {
    const big: ConvertLimits = { timeMs: 120_000, memoryBytes: 1 << 30 };
    const rects = '<rect width="1" height="1"/>'.repeat(500_000);
    const flatFig = convertSvg(bytes(svg(rects)), big);
    assert.ok(!isFailure(flatFig), isFailure(flatFig) ? flatFig.message : '');
    assert.equal(flatFig.ops.length, 500_001);
    const uses = '<defs><circle id="m" r="1"/></defs><clipPath id="c"><rect width="100" height="100"/></clipPath><g clip-path="url(#c)">' + '<use href="#m" x="5" y="5"/>'.repeat(70_000) + '</g>';
    const scatter = convertSvg(bytes(svg(uses)), big);
    assert.ok(!isFailure(scatter), isFailure(scatter) ? scatter.message : '');
    let d = 'M 0 0';
    for (let i = 0; i < 200_000; i++) d += ` L${i % 100} ${(i * 7) % 100}`;
    const clipped = convertSvg(bytes(svg(`<clipPath id="c"><path d="${d}"/></clipPath><rect width="50" height="50" clip-path="url(#c)"/><clipPath id="c2"><path d="${d}"/><rect width="1" height="1"/></clipPath><rect width="50" height="50" clip-path="url(#c2)"/>`)), big);
    assert.ok(!isFailure(clipped), isFailure(clipped) ? clipped.message : '');
  });

  it('charges text characters: a <text> of millions of characters stops with a plain message', () => {
    const long = 'x'.repeat(15_000_000);
    const r = timed(() => fail(svg(`<text x="0" y="10">${long}</text>`), { text: 'latex' }), 5000, '15 M characters');
    assert.match(r.message, /holds more than 100000 characters/);
    const l = convertSvgForLatex(bytes(svg(`<text x="0" y="10">${long}</text>`)), LIMITS, { pdfName: 'x.pdf' });
    assert.ok(isFailure(l));
    // Under the cap, the characters count against the memory budget.
    const m = fail(svg(`<text x="0" y="10">${'x'.repeat(90_000)}</text>`), {}, { timeMs: 10_000, memoryBytes: 3_000_000 });
    assert.match(m.message, /memory limit/);
  });

  it('charges a pattern tile by everything in it, so shared tile content cannot stand for millions of operations', () => {
    const tile = `<g opacity=".5">${'<rect width="0.5" height="0.5"/>'.repeat(10_000)}</g>`;
    const src = svg(`<pattern id="p" patternUnits="userSpaceOnUse" width="1" height="1">${tile}</pattern><rect width="100" height="100" fill="url(#p) red"/>`);
    const fig = timed(() => convert(src, {}, { timeMs: 10_000, memoryBytes: 1 << 28 }), 3000, 'pattern of 100 M operations');
    assert.ok(fig.warnings.some((w) => /more than 2000000 operations/.test(w.message)));
    assert.deepEqual(ofKind(fig, 'fill')[0].paint, { kind: 'color', color: { space: 'rgb', v: [1, 0, 0] } });
    const small = svg(`<pattern id="p" patternUnits="userSpaceOnUse" width="10" height="10">${'<rect width="1" height="1"/>'.repeat(2000)}</pattern><rect width="100" height="100" fill="url(#p)"/>`);
    assert.match(fail(small, {}, { timeMs: 10_000, memoryBytes: 2_000_000 }).message, /memory limit/);
  });

  it('charges SVG images to the memory budget', () => {
    const inner = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">${'<rect width="1" height="1"/>'.repeat(3000)}</svg>`;
    const src = svg(`<image width="10" height="10" href="data:image/svg+xml,${encodeURIComponent(inner)}"/>`.repeat(5));
    assert.match(fail(src, {}, { timeMs: 10_000, memoryBytes: 2_000_000 }).message, /memory limit/);
  });

  it('a <use> explosion stops at the expansion budget', () => {
    let defs = '<rect id="l0" width="1" height="1"/>';
    for (let i = 1; i <= 9; i++) defs += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(10)}</g>`;
    const src = svg(`<defs>${defs}</defs><use href="#l9"/>`);
    const r = timed(() => fail(src), 5000, 'use explosion');
    assert.match(r.message, /<use> elements expand to more than 200000 elements/);
  });

  it('a chain of <use> more than 32 deep fails, and cycles of any length are refused', () => {
    let defs = '<rect id="u0" width="1" height="1"/>';
    for (let i = 1; i <= 40; i++) defs += `<use id="u${i}" href="#u${i - 1}"/>`;
    const r = fail(svg(`<defs>${defs}</defs><use href="#u40"/>`));
    assert.match(r.message, /nests <use> more than 32 deep/);
    const cycle = convert(svg('<defs><use id="a" href="#b"/><use id="b" href="#c"/><use id="c" href="#a"/></defs><use href="#a"/>'));
    assert.ok(cycle.warnings.some((w) => /refers to itself/.test(w.message)));
  });

  it('marker, clip-path and gradient cycles end', () => {
    const fig = timed(
      () =>
        convert(
          svg(
            '<marker id="m" overflow="visible"><path d="M 0 0L1 1" stroke="black" marker-end="url(#m)"/></marker><path d="M 0 0L10 10" stroke="black" marker-end="url(#m)"/>' +
              '<clipPath id="c1" clip-path="url(#c2)"><rect width="5" height="5"/></clipPath><clipPath id="c2" clip-path="url(#c1)"><rect width="5" height="5"/></clipPath><rect width="9" height="9" clip-path="url(#c1)"/>' +
              '<linearGradient id="g1" href="#g2"><stop/></linearGradient><linearGradient id="g2" href="#g1"/><rect width="1" height="1" fill="url(#g2)"/>',
          ),
        ),
      2000,
      'cycles',
    );
    assert.ok(fig.ops.length > 0);
    assert.ok(fig.warnings.some((w) => /clip paths nest more than 8 deep/.test(w.message)));
  });

  it('stops at the time limit', () => {
    // A clock that moves 5 ms each time it is read (the converter reads it every 512 units of work).
    let now = 0;
    const clock = (): number => (now += 5);
    const src = svg('<rect width="1" height="1"/>'.repeat(5000));
    const r = convertSvg(bytes(src), { timeMs: 50, memoryBytes: 1 << 28 }, { clock });
    assert.ok(isFailure(r));
    assert.match(r.message, /longer than its time limit of 50 ms/);
    const l = convertSvgForLatex(bytes(src), { timeMs: 50, memoryBytes: 1 << 28 }, { pdfName: 'x.pdf', clock: () => (now += 5) });
    assert.ok(isFailure(l));
  });

  it('stops at the memory limit', () => {
    const limits: ConvertLimits = { timeMs: 10_000, memoryBytes: 200_000 };
    const r = fail(svg(`<path d="${'M 0 0L1 1'.repeat(5000)}"/>`), {}, limits);
    assert.match(r.message, /memory limit of 195 KB/);
    // The file alone over the budget fails before parsing.
    assert.match(fail(svg('<desc>' + 'x'.repeat(150_000) + '</desc>'), {}, limits).message, /memory limit/);
  });

  it('refuses files over 20 MB', () => {
    const b = new Uint8Array(20 * 1024 * 1024 + 1).fill(32);
    assert.match(fail(b, {}, { timeMs: 10_000, memoryBytes: 1 << 30 }).message, /larger than 20 MB/);
  });

  it('survives random damage to every fixture without an exception', () => {
    let seed = 12345;
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const files = readdirSync(DIR).filter((f) => f.endsWith('.svg'));
    let failures = 0;
    let figures = 0;
    for (const f of files) {
      const original = new Uint8Array(readFileSync(path.join(DIR, f)));
      for (let k = 0; k < 60; k++) {
        const b = original.slice();
        const edits = 1 + rand(8);
        for (let e = 0; e < edits; e++) {
          const at = rand(b.length);
          const kind = rand(4);
          if (kind === 0) b[at] = rand(256);
          else if (kind === 1) b[at] = '<>"&/=;#()0123456789.-'.charCodeAt(rand(22));
          else if (kind === 2) b.copyWithin(at, rand(b.length));
          else b[at] = 0x20;
        }
        const cut = rand(3) === 0 ? b.subarray(0, rand(b.length)) : b;
        for (const run of [() => convertSvg(cut, LIMITS), () => convertSvgForLatex(cut, LIMITS, { pdfName: 'x.pdf' })]) {
          let r: unknown;
          assert.doesNotThrow(() => {
            r = run();
          }, `${f} #${k}`);
          if (isFailure(r)) {
            failures++;
            assert.ok(r.message.length > 0 && !/internal error/.test(r.message), `${f} #${k}: ${r.message}`);
          } else figures++;
        }
      }
    }
    assert.ok(failures > 0 && figures > 0, `${failures} failures, ${figures} figures`);
  });

  it('never reaches the file reader for URLs, absolute paths or parent folders it was not given', () => {
    const asked: string[] = [];
    convert(
      svg('<image width="1" height="1" href="https://example.invalid/a.png"/><image width="1" height="1" href="//host/share/a.png"/><image width="1" height="1" href="\\\\host\\a.png"/><image width="1" height="1" href="file:a.png"/>'),
      { resolveFile: (h) => (asked.push(h), undefined) },
    );
    assert.deepEqual(asked, []);
  });
});

