// Level 2 resources (PLRM 3.9): findresource, defineresource, undefineresource, resourcestatus, resourceforall,
// with one dictionary of instances per category. Font resources are the font directory (fonts.ts installs the
// hooks); Encoding holds StandardEncoding and ISOLatin1Encoding.

import { ISO_LATIN1_ENCODING, STANDARD_ENCODING } from './encodings';
import type { Interp } from './interpreter';
import { FALSE, PSError, TRUE, type PSDict, type PSObject, dictKey, int, litName } from './objects';
import { cvsText } from './ops-core';

type Ops = Record<string, (ip: Interp) => void>;

export interface FontHooks {
  find(ip: Interp, key: PSObject): PSDict | null;
  define(ip: Interp, key: PSObject, font: PSDict): PSDict;
  undefine(ip: Interp, key: PSObject): void;
  names(ip: Interp): PSObject[];
}

const CATEGORIES = ['Category', 'Generic', 'ProcSet', 'Encoding', 'ColorSpace', 'ColorSpaceFamily', 'Pattern', 'Form', 'Halftone', 'Filter', 'FontType', 'Shading', 'Font', 'CIDFont', 'CMap', 'ColorRendering', 'IdiomSet', 'FunctionType', 'PatternType', 'ShadingType', 'ImageType', 'HalftoneType', 'ColorRenderingType'];

function categories(ip: Interp): Map<string, PSDict> {
  let m = ip.ext.resources as Map<string, PSDict> | undefined;
  if (!m) {
    m = new Map();
    ip.ext.resources = m;
  }
  return m;
}

function category(ip: Interp, name: string, create = false): PSDict | null {
  const m = categories(ip);
  let d = m.get(name);
  if (!d && create) {
    d = ip.newDict(16, true);
    m.set(name, d);
  }
  return d ?? null;
}

/** A category as an instance of Category: a dictionary with the category's own operations (stubs). */
function categoryInstance(ip: Interp, name: string): PSDict {
  const d = ip.newDict(8, true);
  ip.dictPut(d, 'Category', litName(name));
  ip.dictPut(d, 'InstanceType', litName('dicttype'));
  return d;
}

function fontHooks(ip: Interp): FontHooks | null {
  return (ip.ext.fontHooks as FontHooks | undefined) ?? null;
}

/** Simple wildcard match for resourceforall: `*` any run, `?` one character, `\` escapes. */
function wildcard(pattern: string, s: string): boolean {
  const memo = new Map<string, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = `${i},${j}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (i === pattern.length) r = j === s.length;
    else if (pattern[i] === '*') r = go(i + 1, j) || (j < s.length && go(i, j + 1));
    else if (pattern[i] === '?') r = j < s.length && go(i + 1, j + 1);
    else if (pattern[i] === '\\' && i + 1 < pattern.length) r = j < s.length && s[j] === pattern[i + 1] && go(i + 2, j + 1);
    else r = j < s.length && s[j] === pattern[i] && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return pattern.length * s.length < 1_000_000 && go(0, 0);
}

export function installResources(ip: Interp): void {
  for (const c of CATEGORIES) category(ip, c, true);
  // The Category category holds each category as an instance (PLRM 3.9.2): `/Generic /Category findresource`.
  const cat = category(ip, 'Category', true) as PSDict;
  for (const c of CATEGORIES) ip.dictPut(cat, c, categoryInstance(ip, c));
  const enc = category(ip, 'Encoding', true) as PSDict;
  const std = ip.newArray(STANDARD_ENCODING.map((n) => litName(n)));
  const lat = ip.newArray(ISO_LATIN1_ENCODING.map((n) => litName(n)));
  std.readonly = true;
  lat.readonly = true;
  ip.dictPut(enc, 'StandardEncoding', std);
  ip.dictPut(enc, 'ISOLatin1Encoding', lat);
  ip.defineSystem('StandardEncoding', std);
  ip.defineSystem('ISOLatin1Encoding', lat);
  const ft = category(ip, 'FontType', true) as PSDict;
  for (const t of [0, 1, 3, 42]) ip.dictPut(ft, int(t), int(t));
  const filters = category(ip, 'Filter', true) as PSDict;
  for (const f of ['ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'LZWDecode', 'FlateDecode', 'SubFileDecode', 'ReusableStreamDecode', 'DCTDecode']) {
    ip.dictPut(filters, f, litName(f));
  }
  const fam = category(ip, 'ColorSpaceFamily', true) as PSDict;
  for (const f of ['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'Indexed', 'Separation', 'DeviceN', 'Pattern', 'CIEBasedA', 'CIEBasedABC', 'CIEBasedDEF', 'CIEBasedDEFG']) {
    ip.dictPut(fam, f, litName(f));
  }
  for (const [cat, vals] of [
    ['PatternType', [1, 2]],
    ['ShadingType', [1, 2, 3, 4, 5, 6, 7]],
    ['FunctionType', [0, 2, 3]],
    ['ImageType', [1, 3, 4]],
  ] as const) {
    const d = category(ip, cat, true) as PSDict;
    for (const v of vals) ip.dictPut(d, int(v), int(v));
  }
  ip.defineOps(resourceOperators());
}

export function resourceOperators(): Ops {
  return {
    findresource: (ip) => {
      const cat = ip.popName();
      const key = ip.pop();
      if (cat === 'Font') {
        const h = fontHooks(ip);
        const f = h ? h.find(ip, key) : null;
        if (!f) throw new PSError('undefinedresource', `font ${cvsText(key)}`);
        ip.push(f);
        return;
      }
      const d = category(ip, cat);
      if (!d) throw new PSError('undefinedresource', `category ${cat}`);
      const v = ip.dictGet(d, key);
      if (v === undefined) throw new PSError('undefinedresource', `${cat} ${cvsText(key)}`);
      ip.push(v);
    },
    defineresource: (ip) => {
      const cat = ip.popName();
      const inst = ip.pop();
      const key = ip.pop();
      if (cat === 'Font') {
        const h = fontHooks(ip);
        if (inst.t !== 'dict') throw new PSError('typecheck', 'a font resource must be a dictionary');
        ip.push(h ? h.define(ip, key, inst) : inst);
        return;
      }
      if (cat === 'Category' && inst.t === 'dict' && !categories(ip).has(cvsText(key))) {
        categories(ip).set(cvsText(key), ip.newDict(16, true));
      }
      const d = category(ip, cat, true) as PSDict;
      ip.dictPut(d, key, inst);
      ip.push(inst);
    },
    undefineresource: (ip) => {
      const cat = ip.popName();
      const key = ip.pop();
      if (cat === 'Font') {
        fontHooks(ip)?.undefine(ip, key);
        return;
      }
      const d = category(ip, cat);
      if (d) ip.dictUndef(d, key);
    },
    resourcestatus: (ip) => {
      const cat = ip.popName();
      const key = ip.pop();
      let found: boolean;
      if (cat === 'Font') found = (fontHooks(ip)?.find(ip, key) ?? null) !== null;
      else {
        const d = category(ip, cat);
        found = d !== null && d.d.map.has(dictKey(key));
      }
      if (found) {
        ip.push(int(1));
        ip.push(int(0));
        ip.push(TRUE);
      } else ip.push(FALSE);
    },
    resourceforall: (ip) => {
      const cat = ip.popName();
      const scratch = ip.popString();
      const proc = ip.pop();
      const template = ip.pop();
      const pattern = template.t === 'string' ? cvsText(template) : template.t === 'name' ? template.v : '*';
      let keys: PSObject[];
      if (cat === 'Font') keys = fontHooks(ip)?.names(ip) ?? [];
      else keys = [...(category(ip, cat)?.d.map.values() ?? [])].map((e) => e.k);
      const matched = keys.filter((k) => wildcard(pattern, cvsText(k)));
      let i = 0;
      ip.pushLoop('resourceforall', (ip2) => {
        if (i >= matched.length) return false;
        const text = cvsText(matched[i++]);
        const n = Math.min(text.length, scratch.len);
        ip2.touchString(scratch.s);
        for (let k = 0; k < n; k++) scratch.s.data[scratch.off + k] = text.charCodeAt(k) & 0xff;
        ip2.push({ ...scratch, len: n });
        ip2.execObj(proc);
        return true;
      });
    },
    findencoding: (ip) => {
      const key = ip.pop();
      const d = category(ip, 'Encoding') as PSDict;
      const v = ip.dictGet(d, key);
      if (v === undefined) throw new PSError('undefinedresource', `encoding ${cvsText(key)}`);
      ip.push(v);
    },
  };
}
