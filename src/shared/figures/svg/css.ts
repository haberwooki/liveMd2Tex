// A small CSS subset for SVG: `style="..."` declarations and `<style>` sheets whose selectors are `*`, a type, a
// class, an id, or a compound of those (`rect.a#b`), in lists (`a, b`). Rules with other selectors (descendant,
// child, attribute, pseudo-classes) and at-rules (@media, @font-face, @import) are skipped; the caller warns once.
// Cascade: presentation attributes, then sheet rules by specificity and order, then the style attribute, then
// `!important` sheet rules, then `!important` style-attribute declarations.

export interface Declaration {
  name: string;
  value: string;
  important: boolean;
}

interface Selector {
  type?: string;
  id?: string;
  classes: string[];
  /** id count, class count, type count, packed into one number. */
  specificity: number;
}

export interface Rule {
  selector: Selector;
  declarations: Declaration[];
  order: number;
}

export interface StyleSheet {
  rules: Rule[];
  /** Selectors and at-rules that were skipped, for one warning. */
  skipped: string[];
}

/** Removes CSS comments. */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ');
}

/** Parses `name: value; name: value !important`. */
export function parseDeclarations(text: string): Declaration[] {
  const out: Declaration[] = [];
  for (const part of splitTopLevel(stripComments(text), ';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim().toLowerCase();
    let value = part.slice(colon + 1).trim();
    let important = false;
    const imp = /!\s*important\s*$/i.exec(value);
    if (imp) {
      important = true;
      value = value.slice(0, imp.index).trim();
    }
    if (name && value) out.push({ name, value, important });
  }
  return out;
}

/** Splits at a separator outside parentheses and quotes. */
function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\') i++;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

function parseSelector(text: string): Selector | undefined {
  const s = text.trim();
  if (!s) return undefined;
  const m = /^(\*|[A-Za-z_][\w-]*(?::[A-Za-z_][\w-]*)?)?((?:[.#][A-Za-z_-][\w-]*)*)$/.exec(s);
  if (!m) return undefined;
  const sel: Selector = { classes: [], specificity: 0 };
  if (m[1] && m[1] !== '*') {
    // svg|rect or svg:rect is not supported; a plain name is.
    sel.type = m[1].includes(':') ? m[1].slice(m[1].indexOf(':') + 1) : m[1];
    sel.specificity += 1;
  }
  for (const part of m[2].match(/[.#][\w-]+/g) ?? []) {
    if (part[0] === '#') {
      if (sel.id !== undefined && sel.id !== part.slice(1)) return { classes: ['\u0000never'], specificity: 0 };
      sel.id = part.slice(1);
      sel.specificity += 10000;
    } else {
      sel.classes.push(part.slice(1));
      sel.specificity += 100;
    }
  }
  return sel;
}

/** Parses a style sheet. `order` continues across several sheets in one document. */
export function parseStyleSheet(text: string, sheet: StyleSheet = { rules: [], skipped: [] }): StyleSheet {
  const s = stripComments(text).replace(/<!--|-->/g, ' ');
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '@') {
      // An at-rule: to its ';' or its whole block.
      const semi = s.indexOf(';', i);
      const brace = s.indexOf('{', i);
      const name = /^@[\w-]+/.exec(s.slice(i))?.[0] ?? '@';
      sheet.skipped.push(name);
      if (brace < 0 || (semi >= 0 && semi < brace)) {
        i = semi < 0 ? s.length : semi + 1;
      } else {
        i = skipBlock(s, brace);
      }
      continue;
    }
    const brace = s.indexOf('{', i);
    if (brace < 0) break;
    const selectorText = s.slice(i, brace);
    const end = s.indexOf('}', brace);
    const body = s.slice(brace + 1, end < 0 ? s.length : end);
    i = end < 0 ? s.length : end + 1;
    const declarations = parseDeclarations(body);
    for (const one of selectorText.split(',')) {
      const sel = parseSelector(one);
      if (!sel) {
        if (one.trim()) sheet.skipped.push(one.trim());
        continue;
      }
      sheet.rules.push({ selector: sel, declarations, order: sheet.rules.length });
    }
  }
  return sheet;
}

function skipBlock(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return s.length;
}

function matches(sel: Selector, type: string, id: string | undefined, classes: readonly string[]): boolean {
  if (sel.type !== undefined && sel.type !== type) return false;
  if (sel.id !== undefined && sel.id !== id) return false;
  for (const c of sel.classes) if (!classes.includes(c)) return false;
  return true;
}

/**
 * The declarations that apply to an element, lowest priority first: presentation attributes come before this list
 * (the caller applies them first), then the result of this function in order.
 */
export function cascade(sheet: StyleSheet | undefined, type: string, id: string | undefined, classAttr: string | undefined, styleAttr: string | undefined): Declaration[] {
  const classes = classAttr ? classAttr.split(/\s+/).filter(Boolean) : [];
  const matched: Rule[] = [];
  if (sheet) for (const r of sheet.rules) if (matches(r.selector, type, id, classes)) matched.push(r);
  matched.sort((a, b) => a.selector.specificity - b.selector.specificity || a.order - b.order);
  const inline = styleAttr ? parseDeclarations(styleAttr) : [];
  const normal: Declaration[] = [];
  const important: Declaration[] = [];
  for (const r of matched) for (const d of r.declarations) (d.important ? important : normal).push(d);
  for (const d of inline) if (!d.important) normal.push(d);
  for (const d of inline) if (d.important) important.push(d);
  return normal.concat(important);
}
