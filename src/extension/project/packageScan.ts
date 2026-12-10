// The preamble scan of docs/DESIGN.md#architecture, #engine-and-data: before a compile, every file the document's packages need
// that is not in the installed data sets, dependencies included, in one list with plain words, and what to do
// about each. Dependencies a package only may load are kept apart (mayNeed) and never named as missing.
// It reads \documentclass, \usepackage and \RequirePackage (options and lists), \usetikzlibrary,
// \usepgfplotslibrary, Beamer's \usetheme and \usecolortheme (and the font, inner and outer themes),
// \bibliographystyle, and the \input and \include files that do not come from the project. It reads only the text
// TeX runs: the root document and the project files it reaches by \input, \include and the like (scannedFiles),
// without comments, verbatim text, or what follows \end{document} (texCode). A bibliography style that a class
// sets is read from the \bibstyle line of the previous compile's .aux file (auxStyleRequests). Pure: the caller
// passes the project's files and the data sets' package indexes.

import { posix } from 'node:path';
import { DISPLAY_NAME } from '../../shared/identity';
import type { PackageIndex } from '../../shared/packageIndex';
import type { TexDiagnostic } from '../diagnostics/logParser';
import { stripComments, texCodeOf, type TexCode } from './texText';

export interface PackageRequest {
  /** What asked: "\usepackage", "\documentclass", ... */
  command: string;
  /** The name as written ("hyperref", "calc", "Darmstadt"). */
  name: string;
  /** The file names TeX would look for, in order ("hyperref.sty"; "tikzlibrarycalc.code.tex", ...). */
  candidates: string[];
  /** The options, for the few checks that read them (biblatex's backend, glossaries-extra's record). */
  options: string;
  /** Where: project-relative file and 1-based line. */
  file: string;
  line: number;
}

const LIST_COMMANDS: Record<string, (name: string) => string[]> = {
  documentclass: (n) => [`${n}.cls`],
  usepackage: (n) => [`${n}.sty`],
  RequirePackage: (n) => [`${n}.sty`],
  RequirePackageWithOptions: (n) => [`${n}.sty`],
  usetikzlibrary: (n) => [`tikzlibrary${n}.code.tex`, `pgflibrary${n}.code.tex`],
  usepgfplotslibrary: (n) => [`pgfplotslibrary${n}.code.tex`],
  usetheme: (n) => [`beamertheme${n}.sty`],
  usecolortheme: (n) => [`beamercolortheme${n}.sty`],
  usefonttheme: (n) => [`beamerfonttheme${n}.sty`],
  useinnertheme: (n) => [`beamerinnertheme${n}.sty`],
  useoutertheme: (n) => [`beameroutertheme${n}.sty`],
  bibliographystyle: (n) => [`${n}.bst`],
};

// The patterns of this file have bounded parts: the scan runs before every compile, also on text in the middle
// of being typed, and an unbounded part would cost the rest of the line or file once per half-typed command.
// Options and package lists may span lines; an option list holds no "[" and a name list no "{", so a run of
// half-typed commands stops at the next one.
const COMMAND =
  /\\(documentclass|usepackage|RequirePackage|RequirePackageWithOptions|usetikzlibrary|usepgfplotslibrary|usetheme|usecolortheme|usefonttheme|useinnertheme|useoutertheme|bibliographystyle|input|include)\*?\s{0,32}(\[[^[\]]{0,8192}\])?\s{0,32}\{([^{}]{0,2048})\}/g;

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

/** Line numbers for indexes that only grow, counting each part of the text once (the scan runs while typing). */
function lineCounter(text: string): (index: number) => number {
  let at = 0;
  let line = 1;
  return (index) => {
    for (; at < index; at++) {
      if (text.charCodeAt(at) === 10) {
        line++;
      }
    }
    return line;
  };
}

/**
 * The requests in one project .tex file. In the root document, package commands count only in the preamble;
 * \input, \include and \bibliographystyle (which usually stands beside \bibliography, near the end) count
 * anywhere before \end{document}. Comments and verbatim text are not read: `texCode` is the file's texCode,
 * which scannedFiles has already made.
 */
export function packageRequests(text: string, file: string, isRoot: boolean, texCode: TexCode = texCodeOf(text, isRoot)): PackageRequest[] {
  const code = texCode.code;
  // The \begin{document} texCode took: outside braces and outside filecontents. In another file all of it counts.
  const preambleEnd = isRoot && texCode.begin >= 0 ? texCode.begin : code.length;
  const lineOf = lineCounter(code);
  const out: PackageRequest[] = [];
  for (const m of code.matchAll(COMMAND)) {
    const command = m[1];
    const index = m.index ?? 0;
    if (command !== 'input' && command !== 'include' && command !== 'bibliographystyle' && index >= preambleEnd) {
      continue;
    }
    const options = (m[2] ?? '').slice(1, -1);
    const names = command === 'input' || command === 'include' ? [m[3]] : m[3].split(',');
    for (const raw of names) {
      const name = raw.trim();
      // A name with a macro in it cannot be resolved here, and one with no letter or digit ("...") is a placeholder.
      if (!name || /[\\#]/.test(name) || !/[A-Za-z0-9]/.test(name)) {
        continue;
      }
      const candidates =
        command === 'input' || command === 'include' ? (/\.[A-Za-z]+$/.test(name) ? [name] : [name, `${name}.tex`]) : LIST_COMMANDS[command](name);
      out.push({ command: `\\${command}`, name, candidates, options, file, line: lineOf(index) });
    }
  }
  return out;
}

/**
 * A file name argument: spaces, line breaks and a blanked comment may stand around the name ("\input{%" on one
 * line, the name on the next). The name may hold spaces; the caller trims it.
 */
const NAME_ARG = String.raw`\{\s{0,512}([^{}\s][^{}]{0,255})?\}`;

/** The commands that read a file as part of the document, with one name argument. */
const INPUT_COMMANDS = [
  'input', '@@input', '@input', 'include', 'subfile', 'subfileinclude', 'InputIfFileExists', 'includestandalone',
  'loadglsentries', 'inputminutes', 'loadallproblems',
];

/**
 * The input commands, each with the name it reads (group 1): \input (and the primitive \@@input), LaTeX's \@input,
 * \include, \subfile, \InputIfFileExists, standalone's \includestandalone, and packages' own input commands
 * (glossaries' \loadglsentries, minutes' \inputminutes, probsoln's \loadallproblems).
 */
const INPUT_BRACED = new RegExp(
  String.raw`\\(?:${INPUT_COMMANDS.join('|')})(?![A-Za-z@])\*?\s{0,16}(?:\[[^\]]{0,256}\]\s{0,16})?${NAME_ARG}`,
  'g',
);
/** An input command called by name: \csname input\endcsname{a}. */
const INPUT_CSNAME = new RegExp(String.raw`\\csname\s{0,16}(?:input|include|subfile|InputIfFileExists)\s{0,16}\\endcsname\s{0,16}${NAME_ARG}`, 'g');
/** expl3's \file_input:n{name}, and catchfile's \CatchFileDef{\cmd}{name}{setup}, whose text is then run. */
const INPUT_OTHER = new RegExp(String.raw`\\(?:file_input:n|CatchFileDef\s{0,16}\{?\s{0,16}\\[A-Za-z@]+\s{0,16}\}?)\s{0,16}${NAME_ARG}`, 'g');
/** \input and \@@input without braces: the name ends at a space. */
const INPUT_BARE = /\\(?:@@)?input[ \t]+([^\s{}\\%]{1,256})/g;
/** probsoln's \loadrandomproblems[dataset]{n}{file}. */
const INPUT_PROBLEMS = new RegExp(String.raw`\\loadrandomproblems\s{0,16}(?:\[[^\]]{0,256}\]\s{0,16})?\{[^{}]{0,64}\}\s{0,16}${NAME_ARG}`, 'g');
/** The import package's commands: a folder (group 2), then a name (group 3). */
const IMPORT = new RegExp(String.raw`\\(import|subimport|inputfrom|includefrom|subinputfrom|subincludefrom)\*?\s{0,16}${NAME_ARG}\s{0,16}${NAME_ARG}`, 'g');
/** A subfile's class names its main document, whose preamble subfiles.cls reads: \documentclass[../main]{subfiles}. */
const SUBFILES = /\\documentclass\s{0,32}\[([^[\]{}]{1,256})\]\s{0,32}\{\s{0,16}subfiles\s{0,16}\}/g;

/** The import package's commands whose folder is relative to the file that uses them, not to the main document. */
const RELATIVE_IMPORT = new Set(['subimport', 'subinputfrom', 'subincludefrom']);

/** The commands that load a class or package, for following the project's own .cls and .sty files. */
const LOADS =
  /\\(documentclass|usepackage|RequirePackage|RequirePackageWithOptions|LoadClass|LoadClassWithOptions)\*?\s{0,32}(?:\[[^[\]]{0,8192}\]\s{0,32})?\{([^{}]{0,2048})\}/g;

/** The files the walk reads besides .tex: a class, a package, or a file of definitions that an input names. */
const OWN_EXTENSIONS = /\.(sty|cls|def|cfg|clo)$/i;
/** The longest name followed: TeX finds no file by a longer one. */
const MAX_NAME = 256;
/**
 * The largest file of another extension (not .tex, .sty, .cls and the like) that the walk reads because an input
 * command names it exactly (\input{preamble.inc}). A bigger one is most likely a figure (\input{plot.pgf}), which
 * loads no package; were it to, the compile's "not found" and the retry cover it.
 */
export const OTHER_FILE_LIMIT = 256 * 1024;

/**
 * A guard on the work of one walk, in steps: each file read costs 1 step and 1 more per 64 KB, each new name
 * followed 1, and each project file a rule finds for a name (by base name, or by folder and prefix, see
 * scannedFiles) 1. Every loop of the walk is linear in the bytes read and in the files looked at, so the guard only
 * stops a project far beyond the project cap: one of 3,000 files of 25 KB, each included by name, costs about 6,000
 * steps, a bank of 5,000 problems read through an include macro about 10,000, the cap of 300 MB about 5,000. A step
 * costs at most a few microseconds, so 100,000 of them, the most a file of nothing but distinct input names can
 * spend, take well under half a second. When it runs out, the walk returns the files it has read; a package in a
 * file it did not read is found by the compile's "not found" and the retry.
 */
export const SCAN_BUDGET = 100_000;

/** What a walk spent, for the caller and the tests. */
export interface ScanWork {
  steps: number;
  /** The budget ran out, so some files may not have been followed. */
  exhausted: boolean;
}

const folderOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const bareName = (name: string) => posix.basename(name).replace(/\.(tex|ltx)$/i, '');

/** An input command found in a text: the name as written, and the folders to look in. */
interface InputName {
  at: number;
  name: string;
  /** 'main' (from the main document's folder, then the file's own) or 'here' (the file's own only). */
  from: 'main' | 'here';
}

/**
 * The input commands of a text, in text order, each name once. Every pattern is one linear pass, and runs only
 * when the text holds its command's word (a fast search), so a chapter of prose costs about one pass.
 */
function inputNames(code: string, max = Infinity): InputName[] {
  const out: InputName[] = [];
  // Each name once, counted before the cut at `max`: a name repeated many times takes one place.
  const seen = new Set<string>();
  const add = (x: InputName) => {
    const key = `${x.from}\n${x.name}`;
    if (x.name !== '' && x.name !== '/' && !seen.has(key)) {
      seen.add(key);
      out.push(x);
    }
  };
  let families = 0;
  const each = (re: RegExp, word: string | string[], name: (m: RegExpMatchArray) => InputName) => {
    if (!(Array.isArray(word) ? word : [word]).some((w) => code.includes(w))) {
      return;
    }
    const before = out.length;
    for (const m of code.matchAll(re)) {
      // Past `max` names the walk could not follow them anyway (each costs a step of its budget).
      if (out.length >= max) {
        break;
      }
      add(name(m));
    }
    families += out.length > before ? 1 : 0;
  };
  const named = (m: RegExpMatchArray): InputName => ({ at: m.index ?? 0, name: (m[1] ?? '').trim(), from: 'main' });
  each(INPUT_BRACED, ['input', 'Input', 'include', 'subfile', 'loadglsentries', 'loadallproblems'], named);
  each(INPUT_CSNAME, 'csname', named);
  each(INPUT_OTHER, ['file_input', 'CatchFileDef'], named);
  each(INPUT_PROBLEMS, 'loadrandomproblems', named);
  each(INPUT_BARE, 'input', (m) => ({ at: m.index ?? 0, name: m[1], from: 'main' }));
  each(IMPORT, ['import', 'from'], (m) => ({
    at: m.index ?? 0,
    name: `${(m[2] ?? '').trim()}/${(m[3] ?? '').trim()}`,
    from: RELATIVE_IMPORT.has(m[1]) ? 'here' : 'main',
  }));
  if (families > 1) {
    out.sort((a, b) => a.at - b.at);
  }
  return out;
}

/** What one file holds for the walk: its texCode, input names, own class and package loads, and subfiles' mains. */
interface FileFacts {
  code: TexCode;
  inputs: InputName[];
  loads: string[];
  subfiles: string[];
}

/**
 * The project's files that TeX reads for this root, in the order found: the root itself and every file it reaches,
 * directly or through other files. Other .tex files in the folder (a second example, a manual, an old copy) are
 * not read unless a rule below names them. Each file is read once, through texCode, so comments, verbatim text and
 * what follows \end{document} name nothing. The rules:
 * 1. Literal input commands (INPUT_COMMANDS, \csname input\endcsname, \file_input:n, \CatchFileDef,
 *    \loadrandomproblems, the import package, and a subfile's \documentclass[main]{subfiles}) are followed. A name
 *    is looked up from the root's folder (TeX's working folder) and from the folder of the file that names it, with
 *    and without ".tex"; \subimport and its kin only from the latter. A quoted name loses its quotes. The project's
 *    own classes and packages that a read file loads are read for the same commands, not for their requests; a
 *    file of another extension that an input command names exactly is read as part of the document, up to
 *    OTHER_FILE_LIMIT.
 * 2. A name that does not resolve as written is matched by its base name against the project's .tex files in any
 *    folder (this covers \input@path folders, and may read a same-named file elsewhere); each base name once.
 * 3. A name that holds a macro parameter, a macro or a loop variable (\input{chapters/#1}, \input{pre\n}) is not
 *    expanded. Its literal part before the first "#" or backslash gives a folder (up to its last "/") and a
 *    prefix (the rest); the walk reads the .tex files of that folder, not of its subfolders, whose name starts
 *    with the prefix, and, when the name ends in a plain part (\input{chapters/#1/main}), the files under the
 *    folder whose base name is that part. With neither a folder nor a prefix (\input{#1}, \input{\pre}) it reads
 *    nothing.
 * Nothing else is followed: a package loaded from a file the walk did not reach is found by the compile's own
 * "not found", and the runner compiles again with it (filesForNotFound in pipeline.ts): one compile more.
 * `codes`, when given, receives each returned file's texCode, for packageRequests; `work` the steps spent.
 */
export function scannedFiles(
  mainRel: string,
  files: readonly string[],
  read: (rel: string) => string | undefined,
  codes?: Map<string, TexCode>,
  work: ScanWork = { steps: 0, exhausted: false },
  budget = SCAN_BUDGET,
): string[] {
  /** Spend `n` steps; false once the budget is spent (then nothing more is read or followed). */
  const charge = (n = 1) => {
    work.steps += n;
    if (work.steps > budget) {
      work.exhausted = true;
    }
    return !work.exhausted;
  };
  const tex = new Set(files.filter((f) => /\.(tex|ltx)$/i.test(f)));
  const own = new Set(files.filter((f) => OWN_EXTENSIONS.test(f)));
  const all = new Set(files);
  // Files of another extension that an input command names exactly: read like a .tex file.
  const other = new Set<string>();
  const byName = new Map<string, string[]>();
  const byFolder = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, key: string, f: string) => {
    const list = map.get(key);
    if (list) {
      list.push(f);
    } else {
      map.set(key, [f]);
    }
  };
  for (const f of tex) {
    push(byName, bareName(f), f);
    push(byFolder, folderOf(f), f);
  }
  // Each folder's files sorted by name, so the files that start with a prefix are found by a binary search.
  for (const list of byFolder.values()) {
    list.sort((a, b) => (posix.basename(a) < posix.basename(b) ? -1 : posix.basename(a) > posix.basename(b) ? 1 : 0));
  }
  // Each base name's files sorted by path, so the files below a folder are found by a binary search too.
  for (const list of byName.values()) {
    list.sort();
  }
  /** The first index of a sorted list whose key (`key` of an entry) is not below `value`. */
  const firstAtLeast = (list: string[], value: string, key: (f: string) => string) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (key(list[mid]) < value) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  };
  // For each list, the next entry not yet added at or after an index (a union-find with path compression), so a
  // file that one prefix or folder has added is skipped by every later one: each file is looked at once in all.
  const open = new Map<string[], Int32Array>();
  const nextOpen = (list: string[], i: number) => {
    let next = open.get(list);
    if (!next) {
      next = new Int32Array(list.length + 1);
      for (let k = 0; k <= list.length; k++) {
        next[k] = k;
      }
      open.set(list, next);
    }
    let root = i;
    while (next[root] !== root) {
      root = next[root];
    }
    while (next[i] !== root) {
      const after = next[i];
      next[i] = root;
      i = after;
    }
    return root;
  };
  /**
   * Add the files of a sorted list from index `from` while `fits` holds, skipping those added before, one step
   * each; false when the budget ran out.
   */
  const addRange = (list: string[], from: number, fits: (f: string) => boolean) => {
    if (list.length === 0) {
      return true;
    }
    for (let i = nextOpen(list, from); i < list.length && fits(list[i]); i = nextOpen(list, i + 1)) {
      if (!charge()) {
        return false;
      }
      add(list[i]);
      (open.get(list) as Int32Array)[i] = i + 1;
    }
    return true;
  };
  // Base names and sub-folder base names whose files were added already: each is added once.
  const namesDone = new Set<string>();
  const mainDir = folderOf(mainRel);
  const order: string[] = [mainRel];
  const seen = new Set(order);
  const add = (rel: string) => {
    if (!seen.has(rel)) {
      seen.add(rel);
      order.push(rel);
    }
  };
  const resolve = (name: string, bases: string[]) => {
    for (const base of bases) {
      const rel = posix.normalize(base ? `${base}/${name}` : name);
      let hit = [rel, `${rel}.tex`, `${rel}.ltx`].find((c) => tex.has(c));
      // Any other file an input command names exactly, a .sty or .cfg included, is part of the document; a class
      // or package reached by \usepackage or \documentclass is not (see `loads` below).
      if (!hit && all.has(rel) && /\.[A-Za-z0-9]{1,8}$/.test(rel)) {
        other.add(rel);
        hit = rel;
      }
      if (hit) {
        return hit;
      }
    }
    return undefined;
  };
  // Each name, and each folder and prefix of rule 3, is followed once.
  const followed = new Set<string>();
  /**
   * Rule 3: the .tex files of the name's literal folder whose name starts with its literal prefix (a binary search
   * in the folder's sorted list, one step per file found). When the name ends in a plain part after its macro or
   * parameter (\input{chapters/#1/main}), also the files under the literal folder, at any depth, whose base name is
   * that part.
   */
  const followFolder = (name: string, bases: string[]) => {
    const special = name.search(/[\\#]/);
    const literal = name.slice(0, special);
    const cut = literal.lastIndexOf('/');
    const folder = cut < 0 ? '' : literal.slice(0, cut);
    const prefix = literal.slice(cut + 1);
    if (!folder && !prefix) {
      return;
    }
    const lastSlash = name.lastIndexOf('/');
    const tail = lastSlash > special ? bareName(name.slice(lastSlash + 1)) : '';
    for (let b = 0; b < bases.length; b++) {
      const base = bases[b];
      if (b > 0 && base === bases[0]) {
        continue;
      }
      const joined = base ? (folder ? `${base}/${folder}` : base) : folder;
      const dir = /(^|\/)\.\.?(\/|$)|\/\/|\/$/.test(joined) ? posix.normalize(joined).replace(/^\.$|\/$/g, '') : joined;
      const list = byFolder.get(dir);
      // A folder with no .tex file, and no plain last part to look for below it: nothing to do.
      if (!list && !tail) {
        continue;
      }
      const key = `\n${dir}\n${prefix}`;
      if (list && !followed.has(key)) {
        followed.add(key);
        if (!addRange(list, firstAtLeast(list, prefix, posix.basename), (f) => posix.basename(f).startsWith(prefix))) {
          return;
        }
      }
      // Below the literal folder and its literal prefix: \input{ch#1/main} looks in the folders that start with "ch".
      const below = `${dir ? `${dir}/` : ''}${prefix}`;
      const under = `\n${below}\n${tail}`;
      if (tail && !/[\\#\s]/.test(tail) && !namesDone.has(under)) {
        namesDone.add(under);
        const named = byName.get(tail) ?? [];
        if (!addRange(named, firstAtLeast(named, below, (f) => f), (f) => f.startsWith(below))) {
          return;
        }
      }
    }
  };
  /** Rules 1 to 3 for one name. */
  const follow = (raw: string, bases: string[]) => {
    const trimmed = raw.trim();
    const name = trimmed.startsWith('"') ? trimmed.replace(/^"(.*)"$/, '$1').trim() : trimmed;
    const key = `${bases.join('\n')}\n${name}`;
    if (!name || name.length > MAX_NAME || followed.has(key) || !charge()) {
      return;
    }
    followed.add(key);
    if (/[\\#]/.test(name)) {
      followFolder(name, bases);
      return;
    }
    const hit = resolve(name, bases);
    if (hit) {
      add(hit);
      return;
    }
    // Each base name's files are added once, however many names end in it.
    const base = bareName(name);
    if (namesDone.has(base)) {
      return;
    }
    namesDone.add(base);
    addRange(byName.get(base) ?? [], 0, () => true);
  };

  const facts = new Map<string, FileFacts>();
  // The project's own classes and packages that were reached only by \usepackage or \documentclass.
  const loadedOnly = new Set<string>();
  const factsOf = (file: string): FileFacts | undefined => {
    const text = read(file);
    // A file of another extension over the limit is not read (a figure, most likely); undefined means not readable.
    if (text === undefined || (other.has(file) && text.length > OTHER_FILE_LIMIT) || !charge(1 + Math.floor(text.length / 65536))) {
      other.delete(file);
      return undefined;
    }
    // A class or package reached by \usepackage or \documentclass is read only for its input commands, so it is
    // taken as it stands (dense with commands, texCode costs most there): a commented-out input in it can at most
    // read one more project file.
    const code = loadedOnly.has(file) && !other.has(file) ? { code: text, begin: -1 } : texCodeOf(text, file === mainRel);
    const c = code.code;
    // Each class or package once, however often the file loads it.
    const loaded = new Set<string>();
    for (const m of /Package|documentclass|LoadClass/.test(c) ? c.matchAll(LOADS) : []) {
      const ext = /Class|documentclass/.test(m[1]) ? 'cls' : 'sty';
      for (const raw of m[2].split(',')) {
        const name = raw.trim();
        if (name && !/[\\#]/.test(name)) {
          loaded.add(`${name}.${ext}`);
        }
      }
    }
    const f: FileFacts = {
      code,
      inputs: inputNames(c, budget - work.steps + 1),
      loads: [...loaded].map((name) => posix.normalize(mainDir ? `${mainDir}/${name}` : name)),
      subfiles: c.includes('subfiles') ? [...c.matchAll(SUBFILES)].map((m) => m[1].trim()) : [],
    };
    facts.set(file, f);
    return f;
  };

  // One pass over the files in the order found; a file found later is read when the pass reaches it.
  for (let i = 0; i < order.length && !work.exhausted; i++) {
    const file = order[i];
    const f = factsOf(file);
    if (!f) {
      continue;
    }
    const here = folderOf(file);
    for (const x of f.inputs) {
      follow(x.name, x.from === 'here' ? [here] : [mainDir, here]);
    }
    for (const name of f.subfiles) {
      follow(name, [here]);
    }
    for (const rel of f.loads) {
      if (own.has(rel) && !seen.has(rel)) {
        loadedOnly.add(rel);
        add(rel);
      }
    }
  }
  // Only files that were read: a file found after the budget ran out, or not readable, is left to the retry.
  const out = order.filter((f) => facts.has(f) && (f === mainRel || tex.has(f) || other.has(f)));
  for (const f of out) {
    codes?.set(f, (facts.get(f) as FileFacts).code);
  }
  return out;
}

/**
 * Requests for the bibliography styles that the previous compile's .aux files name (\bibstyle{name}), when the
 * document's own files name none. A class or package can set the style itself (iacrj.cls sets alphaurl, for one),
 * and the scan does not read classes; the .aux file holds what TeX actually wrote. Each request points at the root
 * document as a whole (line 0). When the document does name a style, the .aux files are left alone: an .aux written
 * before an edit can still hold the old name.
 *
 * Two cases are left to BibTeX's own error, which still shows: a class that sets its style and then makes
 * \bibliographystyle do nothing (iacrj.cls does), when the document also names a style; and, after the class is
 * changed, an old style kept in the carried .aux files until a compile succeeds and writes new ones.
 */
export function auxStyleRequests(requests: readonly PackageRequest[], auxTexts: readonly string[], mainRel: string): PackageRequest[] {
  if (requests.some((r) => r.command === '\\bibliographystyle')) {
    return [];
  }
  const names = new Set<string>();
  for (const aux of auxTexts) {
    for (const m of aux.matchAll(/^\\bibstyle\{([^}\\#]*)\}/gm)) {
      const name = m[1].trim();
      if (/[A-Za-z0-9]/.test(name)) {
        names.add(name);
      }
    }
  }
  return [...names].map((name) => ({ command: '\\bibliographystyle', name, candidates: [`${name}.bst`], options: '', file: mainRel, line: 0 }));
}

/** An installed data set other than the core: the Extra Packages add-on, or the user's own package folder. */
export interface InstalledSet {
  id: string;
  label: string;
  index: PackageIndex;
}

/** A data set that is not installed but whose file list is known (the core manifest names the add-on's files). */
export interface KnownSet {
  id: string;
  label: string;
  files: Record<string, string>;
  /** Each package's own requires (files), when the manifest gives them. */
  requires?: Record<string, string[]>;
}

export interface ScanInput {
  /** Project files, project-relative. */
  projectFiles: string[];
  /** The main file, project-relative (TeX's working folder is its folder). */
  mainRel: string;
  /** The core data set's index (the bundle); null when it has none (then nothing is reported missing). */
  core: PackageIndex | null;
  installed: InstalledSet[];
  elsewhere: KnownSet[];
}

export interface MissingFile {
  file: string;
  /** The package it belongs to, when an index knows it (else the file's own name). */
  package: string;
  /** The document line that asked for it, or the package that loads it. */
  via: { file: string; line: number } | { package: string };
  /** The data set that has it, when one is known but not installed. */
  offer?: { id: string; label: string };
  font: boolean;
  command: string;
}

export interface OutsideProgram {
  name: string;
  program: string;
  file: string;
  line: number;
  advice: string;
}

export interface ScanResult {
  requests: number;
  /** Files the document itself names: TeX asks for these, so each one is a notice. */
  missing: MissingFile[];
  /**
   * Files reached only by walking a package's `requires` list, which holds every file the package may load
   * (conditional loads too). TeX may never ask for them, so they are never a "missing" notice. No notice or offer
   * reads them; the coverage run records them.
   */
  mayNeed: MissingFile[];
  outside: OutsideProgram[];
  /** Packages of installed non-core sets the compile needs, by set id (their files go into the compile). */
  needed: Map<string, Set<string>>;
}

/**
 * Packages that need a program outside TeX (docs/DESIGN.md#engine-and-data): named with the reason, never run.
 * makeindex is not here: it is part of the engine build. svg and epstopdf are not here either: their figures are
 * converted before TeX runs (docs/DESIGN.md, "Figures"), so they need no Inkscape and no Ghostscript.
 */
const OUTSIDE: Record<string, { program: string; advice: string }> = {
  minted: { program: 'Pygments, a Python program', advice: 'use the listings package for code instead' },
  gnuplottex: { program: 'gnuplot', advice: 'include the plots as PDF files made beforehand' },
  pythontex: { program: 'Python', advice: 'run the code beforehand and include its output' },
  sagetex: { program: 'SageMath', advice: 'run the code beforehand and include its output' },
  'auto-pst-pdf': { program: 'Ghostscript and a shell (for PSTricks)', advice: 'include the PSTricks figures as PDF files made beforehand' },
  pstool: { program: 'Ghostscript and a shell (for PSTricks)', advice: 'include the figures as PDF files made beforehand' },
  bashful: { program: 'a shell', advice: 'run the commands beforehand and include their output' },
};

/** Font packages: a .sty alone does not work; they need font files and map entries (docs/DESIGN.md#engine-and-data). */
const FONT_PACKAGES = new Set([
  'newtxtext', 'newtxmath', 'newtx', 'newpxtext', 'newpxmath', 'newpx', 'libertine', 'libertinus', 'libertinust1math',
  'inconsolata', 'zi4', 'stix', 'stix2', 'fira', 'FiraSans', 'FiraMono', 'sourcecodepro', 'sourcesanspro', 'sourceserifpro',
  'roboto', 'lato', 'opensans', 'noto', 'notomath', 'baskervillef', 'ebgaramond', 'garamondx', 'cochineal', 'mathpazo',
  'mathptmx', 'tgtermes', 'tgpagella', 'tgheros', 'tgcursor', 'mtpro2', 'MnSymbol', 'fourier', 'kpfonts', 'charter',
  'XCharter', 'utopia', 'erewhon', 'cabin', 'raleway', 'montserrat', 'merriweather', 'plex-sans', 'plex-serif', 'plex-mono',
]);

const nameOf = (file: string) => file.replace(/\.(sty|cls|bst|code\.tex|tex)$/i, '');

export function scanPackages(requests: PackageRequest[], input: ScanInput): ScanResult {
  const result: ScanResult = { requests: requests.length, missing: [], mayNeed: [], outside: [], needed: new Map() };
  if (!input.core) {
    return result;
  }
  const mainDir = input.mainRel.includes('/') ? input.mainRel.slice(0, input.mainRel.lastIndexOf('/')) : '';
  const project = new Set(input.projectFiles);
  // TeX looks in its working folder (the main file's folder) by name, and follows relative paths from there.
  const inProject = (file: string) => {
    const rel = posix.normalize(mainDir ? `${mainDir}/${file}` : file);
    return project.has(rel) ? rel : undefined;
  };
  const seen = new Set<string>();
  const missingSeen = new Set<string>();
  type Item = { candidates: string[]; via: MissingFile['via']; command: string };
  const queue: Item[] = requests.map((r) => ({ candidates: r.candidates, via: { file: r.file, line: r.line }, command: r.command }));

  // Read by index (shift() would make a long list of requests cost its length squared).
  for (let next = 0; next < queue.length; next++) {
    const item = queue[next];
    const key = item.candidates.join('|');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    // 1. The project (read into the compile ahead of the bundle). A project class or package often loads some
    //    packages only for some options (IEEEtran.cls and mtpro2, for one), so its loads are not walked: the
    //    log names any that is really missing, with the package that has it.
    if (item.candidates.some((c) => inProject(c) !== undefined)) {
      continue;
    }
    // 2. The core bundle: its own dependencies are the bundle builder's closure test's job, so they are not walked here.
    if (item.candidates.some((c) => c in (input.core as PackageIndex).files)) {
      continue;
    }
    // 3. An installed add-on or the user's package folder: its package's files go into the compile.
    let found = false;
    for (const set of input.installed) {
      const file = item.candidates.find((c) => c in set.index.files);
      if (file) {
        const pkg = set.index.files[file];
        const needed = result.needed.get(set.id) ?? new Set<string>();
        if (!needed.has(pkg)) {
          needed.add(pkg);
          result.needed.set(set.id, needed);
          for (const req of set.index.packages[pkg]?.requires ?? []) {
            queue.push({ candidates: [req], via: { package: pkg }, command: req.endsWith('.cls') ? '\\LoadClass' : '\\RequirePackage' });
          }
        }
        found = true;
        break;
      }
    }
    if (found) {
      continue;
    }
    // 4. Missing: say where it is, if anywhere.
    const file = item.candidates[0];
    if (missingSeen.has(file)) {
      continue;
    }
    missingSeen.add(file);
    let offer: MissingFile['offer'];
    let pkg = nameOf(file);
    for (const set of input.elsewhere) {
      const hit = item.candidates.find((c) => c in set.files);
      if (hit) {
        offer = { id: set.id, label: set.label };
        pkg = set.files[hit];
        // Its dependencies too, so a file that no set has is known now, not after the add-on is installed. They are
        // only "may be needed" (see ScanResult.mayNeed).
        for (const req of set.requires?.[pkg] ?? []) {
          if (!(req in set.files)) {
            queue.push({ candidates: [req], via: { package: pkg }, command: req.endsWith('.cls') ? '\\LoadClass' : '\\RequirePackage' });
          }
        }
        break;
      }
    }
    // An \input or \include that is in no data set is most likely the project's own (a typo, a file made by the
    // compile, or a path the confinement already refused): TeX's own message covers it, so only a file a known
    // data set has is listed here.
    if ((item.command === '\\input' || item.command === '\\include') && !offer) {
      continue;
    }
    const entry: MissingFile = { file, package: pkg, via: item.via, offer, font: FONT_PACKAGES.has(nameOf(file)) || FONT_PACKAGES.has(pkg), command: item.command };
    // A file reached only through a package's requires list is "may be needed": the log names it if TeX asks.
    (('package' in item.via) ? result.mayNeed : result.missing).push(entry);
  }

  for (const r of requests) {
    const outside = r.command === '\\usepackage' || r.command === '\\RequirePackage' ? OUTSIDE[r.name] : undefined;
    if (outside) {
      result.outside.push({ name: r.name, program: outside.program, advice: outside.advice, file: r.file, line: r.line });
    }
    if (r.command === '\\usepackage' && r.name === 'biblatex' && !/backend\s*=\s*bibtex/.test(r.options)) {
      result.outside.push({ name: 'biblatex', program: 'Biber (its default backend)', advice: 'load it with \\usepackage[backend=bibtex]{biblatex}', file: r.file, line: r.line });
    }
    if (r.command === '\\usepackage' && r.name === 'glossaries-extra' && /\brecord\b/.test(r.options)) {
      result.outside.push({ name: 'glossaries-extra', program: 'bib2gls, a Java program (the record option)', advice: 'leave out the record option', file: r.file, line: r.line });
    }
  }
  return result;
}

/** Whether the document calls \makeglossaries (which needs the makeglossaries Perl script). */
export function makeglossariesLine(text: string): number | undefined {
  const clean = stripComments(text);
  const at = clean.search(/\\makeglossaries\b/);
  return at < 0 ? undefined : lineAt(clean, at);
}

const what = (m: MissingFile) =>
  m.file.endsWith('.cls') ? `class ${m.package}` : m.file.endsWith('.bst') ? `bibliography style ${nameOf(m.file)}` : `package ${m.package}`;

/** The plain-words message for one missing file (docs/DESIGN.md#engine-and-data). */
export function missingMessage(m: MissingFile): string {
  // Only a file reached through a package's list has `via.package`; no notice is made for such a file now.
  const head = 'package' in m.via ? `"${m.file}", which ${m.via.package} loads,` : `"${m.file}" (${what(m)})`;
  if (m.font) {
    return (
      `${head} is not inside the installed packages. It is part of a font package: font packages need their font ` +
      'files and map entries as well as the .sty, so a copy of the .sty is not enough. ' +
      (m.offer ? `The ${m.offer.label} has it.` : 'It is not in any data package yet.')
    );
  }
  if (m.offer) {
    return `${head} is not inside the installed packages. The ${m.offer.label} has it: run "${DISPLAY_NAME}: Install Extra Packages".`;
  }
  return (
    `${head} is not inside the installed packages. Add it with "${DISPLAY_NAME}: Add a package from a file" ` +
    `(download it from CTAN: https://ctan.org/pkg/${encodeURIComponent(m.package)}), or put a copy in the project folder.`
  );
}

/** Problems-panel entries for the scan: one per missing file and per package that needs an outside program. */
export function scanDiagnostics(result: ScanResult, mainRel: string): TexDiagnostic[] {
  const out: TexDiagnostic[] = [];
  for (const m of result.missing) {
    const at = 'file' in m.via ? m.via : { file: mainRel, line: 0 };
    out.push({ file: at.file, line: at.line, severity: 'warning', message: missingMessage(m), source: DISPLAY_NAME });
  }
  for (const o of result.outside) {
    out.push({
      file: o.file,
      line: o.line,
      severity: 'warning',
      message: `${o.name} needs ${o.program}, which ${DISPLAY_NAME} cannot run: ${o.advice}.`,
      source: DISPLAY_NAME,
    });
  }
  return out;
}
