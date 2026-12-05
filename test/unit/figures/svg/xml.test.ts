// The SVG converter's XML reader (src/shared/figures/svg/xml.ts): names and namespaces, references and entities,
// line numbers, well-formedness errors, and its caps on hostile input.

import * as assert from 'node:assert/strict';
import { Budget, InputError, LimitError } from '../../../../src/shared/figures/svg/budget';
import { decodeXmlBytes, parseXml, textContent, type XmlElement } from '../../../../src/shared/figures/svg/xml';

const budget = (): Budget => new Budget({ timeMs: 10_000, memoryBytes: 1 << 28 });

function parse(src: string, warnings: string[] = []): XmlElement {
  return parseXml(src, budget(), (m) => warnings.push(m));
}

function child(el: XmlElement, i = 0): XmlElement {
  const els = el.children.filter((c) => c.kind === 'element') as XmlElement[];
  return els[i];
}

describe('SVG XML reader', () => {
  it('reads elements, attributes, text and CDATA, and skips comments and processing instructions', () => {
    const root = parse('<?xml version="1.0"?>\n<!-- c --><svg a="1" b=\'2\'><g><?pi x?><text>hi <![CDATA[<b>&]]></text></g><!-- d --></svg>');
    assert.equal(root.name, 'svg');
    assert.equal(root.attrs.get('a'), '1');
    assert.equal(root.attrs.get('b'), '2');
    const text = child(child(root));
    assert.equal(text.name, 'text');
    assert.equal(textContent(text), 'hi <b>&');
  });

  it('resolves namespaces: SVG elements by local name, xlink and xml attributes by prefix, others by URI', () => {
    const root = parse(
      '<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:l="http://www.w3.org/1999/xlink" xmlns:i="http://www.inkscape.org/namespaces/inkscape" xmlns:o="urn:other">' +
        '<svg:use l:href="#a" xml:space="preserve" i:label="L" o:x="1"/><o:thing/></svg:svg>',
    );
    assert.equal(root.name, 'svg');
    const use = child(root);
    assert.equal(use.name, 'use');
    assert.equal(use.attrs.get('xlink:href'), '#a');
    assert.equal(use.attrs.get('xml:space'), 'preserve');
    assert.equal(use.attrs.get('inkscape:label'), 'L');
    assert.equal(use.attrs.get('{urn:other}x'), '1');
    assert.equal(child(root, 1).name, '{urn:other}thing');
  });

  it('expands character references and the five predefined entities; attribute newlines become spaces', () => {
    const root = parse('<svg t="a&#10;b&#x41;&lt;&gt;&amp;&quot;&apos;" u="x\ny">&#169;</svg>');
    assert.equal(root.attrs.get('t'), 'a bA<>&"\'');
    assert.equal(root.attrs.get('u'), 'x y');
    assert.equal(textContent(root), '©');
  });

  it('expands internal DOCTYPE entities (as Illustrator writes them) and never reads external ones', () => {
    const warnings: string[] = [];
    const root = parse(
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n' +
        '<!ENTITY ns_svg "http://www.w3.org/2000/svg">\n<!ENTITY ext SYSTEM "file:///etc/passwd">\n<!ENTITY % pe "x">\n<!ELEMENT svg ANY>\n]>\n' +
        '<svg xmlns="&ns_svg;" a="&ext;" b="&undeclared;"><g/></svg>',
      warnings,
    );
    assert.equal(root.name, 'svg');
    assert.equal(child(root).name, 'g', 'the default namespace came from the entity');
    assert.equal(root.attrs.get('a'), '');
    assert.equal(root.attrs.get('b'), '');
    assert.ok(warnings.some((w) => /external entity "&ext;" is not read/.test(w)), warnings.join('; '));
    assert.ok(warnings.some((w) => /"&undeclared;" is not declared/.test(w)));
  });

  it('does not expand entities recursively, so "billion laughs" stays small', () => {
    let dtd = '<!ENTITY lol0 "lol">';
    for (let i = 1; i <= 9; i++) dtd += `<!ENTITY lol${i} "${`&lol${i - 1};`.repeat(10)}">`;
    const root = parse(`<!DOCTYPE svg [${dtd}]><svg><text>&lol9;</text></svg>`);
    assert.equal(textContent(root), '&lol8;'.repeat(10));
  });

  it('caps the bytes entities may insert in all', () => {
    const big = 'x'.repeat(10_000);
    const refs = '&e;'.repeat(200);
    assert.throws(() => parse(`<!DOCTYPE svg [<!ENTITY e "${big}">]><svg><text>${refs}</text></svg>`), (e: unknown) => {
      return e instanceof LimitError && /entities expand to more than/.test(e.message);
    });
  });

  it('caps the nesting depth at 64', () => {
    const ok = '<g>'.repeat(63) + '</g>'.repeat(63);
    assert.equal(parse(`<svg>${ok}</svg>`).name, 'svg');
    const deep = '<g>'.repeat(64) + '</g>'.repeat(64);
    assert.throws(() => parse(`<svg>${deep}</svg>`), (e: unknown) => e instanceof LimitError && /nests elements more than 64 deep/.test(e.message));
    // A million levels do not overflow the stack: the cap stops them first.
    const huge = '<g>'.repeat(1_000_000);
    assert.throws(() => parse(`<svg>${huge}`), LimitError);
  });

  it('reports well-formedness errors with their line', () => {
    const cases: [string, RegExp, number][] = [
      ['<svg>\n<g>\n</svg>', /<\/svg> closes <g>/, 3],
      ['<svg>\n<g a="1" a2></g></svg>', /attribute "a2" has no value/, 2],
      ['<svg>\n\n<g a="1></g></svg>', /quoted value is not closed|"<" in the value/, 3],
      ['<svg/>\n<svg/>', /second root element/, 2],
      ['hello', /text outside the root element/, 1],
      ['<svg>\n<g>', /<g> is not closed/, 2],
      ['<svg>&#xD800;</svg>', /bad character reference/, 1],
      ['<svg>a & b</svg>', /does not start a reference/, 1],
      ['', /no root element/, 1],
    ];
    for (const [src, re, line] of cases) {
      assert.throws(
        () => parse(src),
        (e: unknown) => {
          assert.ok(e instanceof InputError, `${src}: ${String(e)}`);
          assert.match(e.message, re, src);
          assert.equal(e.line, line, `${src}: line`);
          return true;
        },
      );
    }
  });

  it('gives each element its start line', () => {
    const root = parse('<svg>\n  <g>\n\n    <rect\n      x="1"/>\n  </g>\n</svg>');
    assert.equal(root.line, 1);
    assert.equal(child(root).line, 2);
    assert.equal(child(child(root)).line, 4);
  });

  it('decodes UTF-8 (with or without a BOM), UTF-16 and a declared Latin-1', () => {
    const utf8 = new TextEncoder().encode('<svg>é</svg>');
    assert.equal(decodeXmlBytes(utf8), '<svg>é</svg>');
    assert.equal(decodeXmlBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8])), '<svg>é</svg>');
    const le = new Uint8Array([0xff, 0xfe, ...[...'<svg/>'].flatMap((c) => [c.charCodeAt(0), 0])]);
    assert.equal(decodeXmlBytes(le), '<svg/>');
    const latin = new Uint8Array([...new TextEncoder().encode('<?xml version="1.0" encoding="ISO-8859-1"?><svg>'), 0xe9, ...new TextEncoder().encode('</svg>')]);
    assert.ok(decodeXmlBytes(latin).includes('é'));
  });

  it('caps the number of elements and the bytes of text', () => {
    assert.throws(
      () => parseXml('<svg>' + '<g/>'.repeat(20) + '</svg>', budget(), () => undefined, { maxDepth: 64, maxElements: 10, maxTextBytes: 1e6, maxEntityBytes: 1e6 }),
      (e: unknown) => e instanceof LimitError && /more than 10 elements/.test(e.message),
    );
    assert.throws(
      () => parseXml('<svg>' + 'x'.repeat(2000) + '</svg>', budget(), () => undefined, { maxDepth: 64, maxElements: 10, maxTextBytes: 1000, maxEntityBytes: 1e6 }),
      (e: unknown) => e instanceof LimitError && /bytes of text/.test(e.message),
    );
  });
});
