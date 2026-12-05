// A small XML reader for SVG files. It builds an element tree with resolved namespaces and line numbers, and is
// safe on hostile input:
//   - no external entity or DTD is ever read; external entities expand to nothing, with a warning;
//   - internal entities (Illustrator declares some in the DOCTYPE) expand to their literal text, never recursively,
//     within a total byte budget, so "billion laughs" files cannot grow;
//   - the nesting depth, the number of elements and the bytes of text and attributes are capped.
// Well-formedness errors stop the figure with a message and a line number.

import { Budget, InputError, LimitError } from './budget';

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
/** Namespaces given a short prefix in names; others keep their URI as `{uri}local`. */
const KNOWN_PREFIX = new Map<string, string>([
  [XLINK_NS, 'xlink:'],
  [XML_NS, 'xml:'],
  ['http://www.inkscape.org/namespaces/inkscape', 'inkscape:'],
  ['http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd', 'sodipodi:'],
]);

export interface XmlElement {
  kind: 'element';
  /** Local name for SVG elements (and elements in no namespace); `prefix:local` or `{uri}local` for others. */
  name: string;
  /** Attributes by name: local for unprefixed ones, `xlink:href`, `xml:space`, `inkscape:label`, `{uri}local`. */
  attrs: Map<string, string>;
  children: XmlChild[];
  line: number;
}

export interface XmlText {
  kind: 'text';
  text: string;
}

export type XmlChild = XmlElement | XmlText;

export interface XmlLimits {
  maxDepth: number;
  maxElements: number;
  /** Bytes of text and attribute values in all. */
  maxTextBytes: number;
  /** Bytes all entity references may insert in all. */
  maxEntityBytes: number;
}

export const DEFAULT_XML_LIMITS: XmlLimits = {
  maxDepth: 64,
  maxElements: 1_000_000,
  maxTextBytes: 64 * 1024 * 1024,
  maxEntityBytes: 1024 * 1024,
};

interface Entity {
  value?: string;
  external?: boolean;
}

type Warn = (message: string, line?: number) => void;

/** Decodes the bytes of an XML file: a BOM or the declared encoding, else UTF-8. */
export function decodeXmlBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  // The declaration is ASCII: look for encoding="..." in its first bytes.
  const head = String.fromCharCode(...bytes.subarray(0, Math.min(bytes.length, 200)));
  const m = /^<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head);
  const enc = m ? m[1].toLowerCase() : 'utf-8';
  if (enc === 'iso-8859-1' || enc === 'latin1' || enc === 'us-ascii' || enc === 'ascii') {
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return s;
  }
  if (enc === 'windows-1252' || enc === 'cp1252') {
    try {
      return new TextDecoder('windows-1252').decode(bytes);
    } catch {
      /* fall through to UTF-8 */
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

class Parser {
  private pos = 0;
  private line = 1;
  /** Position up to which `line` counts newlines. */
  private linePos = 0;
  private elements = 0;
  private textBytes = 0;
  private entityBytes = 0;
  private readonly entities = new Map<string, Entity>();
  private readonly warnedEntities = new Set<string>();

  constructor(
    private readonly src: string,
    private readonly budget: Budget,
    private readonly limits: XmlLimits,
    private readonly warn: Warn,
  ) {}

  private lineAt(pos: number): number {
    const s = this.src;
    if (pos < this.linePos) {
      this.line = 1;
      this.linePos = 0;
    }
    for (let i = this.linePos; i < pos; i++) if (s.charCodeAt(i) === 10) this.line++;
    this.linePos = pos;
    return this.line;
  }

  private fail(message: string, pos = this.pos): never {
    throw new InputError(`the SVG file is not well-formed XML: ${message}`, this.lineAt(pos));
  }

  private countText(n: number): void {
    this.textBytes += n;
    if (this.textBytes > this.limits.maxTextBytes) {
      throw new LimitError(`the SVG file holds more than ${this.limits.maxTextBytes} bytes of text and attributes`, this.lineAt(this.pos));
    }
    this.budget.charge(n * 2);
  }

  private startsWith(t: string): boolean {
    return this.src.startsWith(t, this.pos);
  }

  private skipSpace(): void {
    const s = this.src;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.pos++;
      else break;
    }
  }

  private readName(): string {
    const s = this.src;
    const start = this.pos;
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 47 /* / */ || c === 62 /* > */ || c === 61 /* = */ ||
        c === 60 || c === 34 || c === 39 || c === 59 /* ; */ || c === 91 /* [ */ || c === 93 || c === 37 /* % */) break;
      this.pos++;
    }
    if (this.pos === start) this.fail('a name was expected');
    return s.slice(start, this.pos);
  }

  private readQuoted(): string {
    const q = this.src[this.pos];
    if (q !== '"' && q !== "'") this.fail('a quoted value was expected');
    const end = this.src.indexOf(q, this.pos + 1);
    if (end < 0) this.fail('a quoted value is not closed');
    const v = this.src.slice(this.pos + 1, end);
    this.pos = end + 1;
    return v;
  }

  /** Replaces character and entity references in text or an attribute value. */
  private expand(raw: string, pos: number, attribute: boolean): string {
    if (raw.indexOf('&') < 0) return attribute ? normalizeAttrSpace(raw) : raw;
    let out = '';
    let i = 0;
    while (i < raw.length) {
      const amp = raw.indexOf('&', i);
      if (amp < 0) {
        out += raw.slice(i);
        break;
      }
      out += raw.slice(i, amp);
      const semi = raw.indexOf(';', amp);
      if (semi < 0 || semi - amp > 64) this.fail('an "&" that does not start a reference', pos);
      const name = raw.slice(amp + 1, semi);
      out += this.reference(name, pos);
      i = semi + 1;
      this.budget.tick();
    }
    return attribute ? normalizeAttrSpace(out) : out;
  }

  private reference(name: string, pos: number): string {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        this.fail(`a bad character reference "&${name};"`, pos);
      }
      return String.fromCodePoint(code);
    }
    switch (name) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
    }
    const e = this.entities.get(name);
    if (!e || e.external) {
      if (!this.warnedEntities.has(name)) {
        this.warnedEntities.add(name);
        this.warn(
          e ? `the external entity "&${name};" is not read (no file or URL is ever fetched); it is left out` : `the entity "&${name};" is not declared; it is left out`,
          this.lineAt(pos),
        );
      }
      return '';
    }
    const v = e.value ?? '';
    this.entityBytes += v.length;
    if (this.entityBytes > this.limits.maxEntityBytes) {
      throw new LimitError(`the SVG file's entities expand to more than ${this.limits.maxEntityBytes} bytes`, this.lineAt(pos));
    }
    this.countText(v.length);
    return v;
  }

  parse(): XmlElement {
    const s = this.src;
    let root: XmlElement | undefined;
    // Prolog: declaration, comments, PIs, DOCTYPE.
    while (this.pos < s.length) {
      this.skipSpace();
      if (this.pos >= s.length) break;
      if (this.startsWith('<?')) this.skipPI();
      else if (this.startsWith('<!--')) this.skipComment();
      else if (this.startsWith('<!DOCTYPE')) this.readDoctype();
      else if (s[this.pos] === '<') {
        if (root) this.fail('a second root element');
        root = this.readElement();
      } else this.fail('text outside the root element');
    }
    if (!root) this.fail('no root element');
    return root;
  }

  private skipPI(): void {
    const end = this.src.indexOf('?>', this.pos + 2);
    if (end < 0) this.fail('a processing instruction is not closed');
    this.pos = end + 2;
  }

  private skipComment(): void {
    const end = this.src.indexOf('-->', this.pos + 4);
    if (end < 0) this.fail('a comment is not closed');
    this.pos = end + 3;
  }

  private readDoctype(): void {
    this.pos += 9;
    this.skipSpace();
    this.readName();
    this.skipSpace();
    if (this.startsWith('PUBLIC')) {
      this.pos += 6;
      this.skipSpace();
      this.readQuoted();
      this.skipSpace();
      if (this.src[this.pos] === '"' || this.src[this.pos] === "'") this.readQuoted();
    } else if (this.startsWith('SYSTEM')) {
      this.pos += 6;
      this.skipSpace();
      this.readQuoted();
    }
    this.skipSpace();
    if (this.src[this.pos] === '[') {
      this.pos++;
      this.readInternalSubset();
    }
    this.skipSpace();
    if (this.src[this.pos] !== '>') this.fail('the DOCTYPE is not closed');
    this.pos++;
  }

  private readInternalSubset(): void {
    const s = this.src;
    for (;;) {
      this.budget.tick();
      this.skipSpace();
      if (this.pos >= s.length) this.fail('the DOCTYPE is not closed');
      if (s[this.pos] === ']') {
        this.pos++;
        return;
      }
      if (this.startsWith('<!--')) this.skipComment();
      else if (this.startsWith('<?')) this.skipPI();
      else if (this.startsWith('<!ENTITY')) this.readEntityDecl();
      else if (this.startsWith('<!')) this.skipDecl();
      else if (s[this.pos] === '%') {
        // A parameter-entity reference: external DTD parts are never read.
        const semi = s.indexOf(';', this.pos);
        if (semi < 0) this.fail('a bad parameter-entity reference');
        this.pos = semi + 1;
      } else this.fail('unexpected text in the DOCTYPE');
    }
  }

  private skipDecl(): void {
    const s = this.src;
    this.pos += 2;
    while (this.pos < s.length && s[this.pos] !== '>') {
      if (s[this.pos] === '"' || s[this.pos] === "'") this.readQuoted();
      else this.pos++;
    }
    if (this.pos >= s.length) this.fail('a declaration in the DOCTYPE is not closed');
    this.pos++;
  }

  private readEntityDecl(): void {
    const start = this.pos;
    this.pos += 8;
    this.skipSpace();
    let parameter = false;
    if (this.src[this.pos] === '%') {
      parameter = true;
      this.pos++;
      this.skipSpace();
    }
    const name = this.readName();
    this.skipSpace();
    let entity: Entity;
    if (this.src[this.pos] === '"' || this.src[this.pos] === "'") {
      const raw = this.readQuoted();
      this.countText(raw.length);
      // Character references in an entity value are expanded now; entity references inside it are left as text
      // (no recursion: an entity's value is inserted as it was declared).
      entity = { value: raw.replace(/&#(x[0-9A-Fa-f]+|[0-9]+);/g, (_m, c: string) => this.reference(`#${c}`, start)) };
    } else {
      entity = { external: true };
    }
    this.skipDecl0();
    if (!parameter && !this.entities.has(name)) this.entities.set(name, entity);
  }

  /** Skips to the end of the current declaration (after its main parts were read). */
  private skipDecl0(): void {
    const s = this.src;
    while (this.pos < s.length && s[this.pos] !== '>') {
      if (s[this.pos] === '"' || s[this.pos] === "'") this.readQuoted();
      else this.pos++;
    }
    if (this.pos >= s.length) this.fail('a declaration in the DOCTYPE is not closed');
    this.pos++;
  }

  private readElement(): XmlElement {
    // An explicit stack instead of recursion, so the depth cap is the only limit.
    const s = this.src;
    const stack: { el: XmlElement; qname: string; ns: Map<string, string> }[] = [];
    let nsScope = new Map<string, string>([['xml', XML_NS]]);
    for (;;) {
      this.budget.tick();
      if (this.pos >= s.length) this.fail(stack.length ? `the element <${stack[stack.length - 1].qname}> is not closed` : 'unexpected end');
      if (s.charCodeAt(this.pos) === 60 /* < */) {
        if (this.startsWith('</')) {
          const at = this.pos;
          this.pos += 2;
          const qname = this.readName();
          this.skipSpace();
          if (s[this.pos] !== '>') this.fail(`the end tag </${qname}> is not closed`);
          this.pos++;
          const top = stack.pop();
          if (!top || top.qname !== qname) this.fail(top ? `</${qname}> closes <${top.qname}>` : `</${qname}> has no start tag`, at);
          if (!stack.length) return top.el;
          nsScope = stack[stack.length - 1].ns;
          continue;
        }
        if (this.startsWith('<!--')) {
          this.skipComment();
          continue;
        }
        if (this.startsWith('<![CDATA[')) {
          const end = s.indexOf(']]>', this.pos + 9);
          if (end < 0) this.fail('a CDATA section is not closed');
          const text = s.slice(this.pos + 9, end);
          this.pos = end + 3;
          if (!stack.length) this.fail('text outside the root element');
          this.countText(text.length);
          appendText(stack[stack.length - 1].el, text);
          continue;
        }
        if (this.startsWith('<?')) {
          this.skipPI();
          continue;
        }
        if (this.startsWith('<!')) this.fail('a declaration inside the content');
        // A start tag.
        const at = this.pos;
        this.pos++;
        const qname = this.readName();
        const rawAttrs: [string, string][] = [];
        let selfClosing = false;
        for (;;) {
          this.skipSpace();
          const c = s[this.pos];
          if (c === '>') {
            this.pos++;
            break;
          }
          if (c === '/' && s[this.pos + 1] === '>') {
            this.pos += 2;
            selfClosing = true;
            break;
          }
          if (this.pos >= s.length) this.fail(`the start tag <${qname}> is not closed`, at);
          const aname = this.readName();
          this.skipSpace();
          if (s[this.pos] !== '=') this.fail(`the attribute "${aname}" has no value`);
          this.pos++;
          this.skipSpace();
          const vpos = this.pos;
          const raw = this.readQuoted();
          if (raw.indexOf('<') >= 0) this.fail(`a "<" in the value of "${aname}"`, vpos);
          this.countText(raw.length + aname.length);
          rawAttrs.push([aname, this.expand(raw, vpos, true)]);
          if (rawAttrs.length > 10000) this.fail(`more than 10000 attributes on <${qname}>`, at);
        }
        if (++this.elements > this.limits.maxElements) {
          throw new LimitError(`the SVG file has more than ${this.limits.maxElements} elements`, this.lineAt(at));
        }
        if (stack.length + 1 > this.limits.maxDepth) {
          throw new LimitError(`the SVG file nests elements more than ${this.limits.maxDepth} deep`, this.lineAt(at));
        }
        // Namespace declarations first, then names.
        let scope = nsScope;
        for (const [n, v] of rawAttrs) {
          if (n === 'xmlns' || n.startsWith('xmlns:')) {
            if (scope === nsScope) scope = new Map(nsScope);
            scope.set(n === 'xmlns' ? '' : n.slice(6), v);
          }
        }
        const el: XmlElement = { kind: 'element', name: elementName(qname, scope), attrs: new Map(), children: [], line: this.lineAt(at) };
        for (const [n, v] of rawAttrs) {
          if (n === 'xmlns' || n.startsWith('xmlns:')) continue;
          const key = attributeName(n, scope);
          if (!el.attrs.has(key)) el.attrs.set(key, v);
        }
        this.budget.charge(96 + el.attrs.size * 32);
        if (stack.length) stack[stack.length - 1].el.children.push(el);
        if (selfClosing) {
          if (!stack.length) return el;
        } else {
          stack.push({ el, qname, ns: scope });
          nsScope = scope;
        }
        continue;
      }
      // Text.
      const lt = s.indexOf('<', this.pos);
      const end = lt < 0 ? s.length : lt;
      const raw = s.slice(this.pos, end);
      const tpos = this.pos;
      this.pos = end;
      if (!stack.length) this.fail('text outside the root element', tpos);
      this.countText(raw.length);
      appendText(stack[stack.length - 1].el, this.expand(raw, tpos, false));
    }
  }
}

function appendText(el: XmlElement, text: string): void {
  if (!text) return;
  const last = el.children[el.children.length - 1];
  if (last && last.kind === 'text') last.text += text;
  else el.children.push({ kind: 'text', text });
}

function normalizeAttrSpace(v: string): string {
  return v.replace(/[\t\n\r]/g, ' ');
}

function elementName(qname: string, scope: Map<string, string>): string {
  const colon = qname.indexOf(':');
  const prefix = colon < 0 ? '' : qname.slice(0, colon);
  const local = colon < 0 ? qname : qname.slice(colon + 1);
  const uri = scope.get(prefix);
  if (uri === undefined) return prefix ? qname : local; // undeclared: no namespace (lenient)
  if (uri === SVG_NS || uri === '') return local;
  const known = KNOWN_PREFIX.get(uri);
  return known ? known + local : `{${uri}}${local}`;
}

function attributeName(qname: string, scope: Map<string, string>): string {
  const colon = qname.indexOf(':');
  if (colon < 0) return qname;
  const prefix = qname.slice(0, colon);
  const local = qname.slice(colon + 1);
  if (prefix === 'xml') return `xml:${local}`;
  const uri = scope.get(prefix);
  if (uri === undefined) return qname;
  if (uri === SVG_NS) return local;
  if (uri === XMLNS_NS) return qname;
  const known = KNOWN_PREFIX.get(uri);
  return known ? known + local : `{${uri}}${local}`;
}

/** Parses an XML document into its root element. Throws InputError or LimitError. */
export function parseXml(src: string, budget: Budget, warn: Warn, limits: XmlLimits = DEFAULT_XML_LIMITS): XmlElement {
  return new Parser(src, budget, limits, warn).parse();
}

/** The text content of an element and its descendants. */
export function textContent(el: XmlElement): string {
  let out = '';
  for (const c of el.children) out += c.kind === 'text' ? c.text : textContent(c);
  return out;
}
