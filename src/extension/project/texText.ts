// Reading a .tex file's text for the project model (docs/DESIGN.md#architecture, #engine-and-data): the root document, the engine
// for a document, and what a file includes. Pure functions; no file access.

import type { EngineName } from '../../shared/engineJobs';

/**
 * The text with TeX comments removed. A % ends the line's content unless a backslash escapes it: "\%" is a
 * percent sign, but in "\\%" the backslash is escaped and the % starts a comment.
 */
export function stripComments(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\') {
          i++;
        } else if (line[i] === '%') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

/**
 * Environments whose body TeX does not run as commands: it prints it, skips it (comment), or hands it to another
 * language (pythontex's pycode and the like, luacode). The names are matched with and without a star. tcolorbox's
 * tcblisting is not here: with "listing and text" TeX runs its body too.
 */
const VERBATIM_ENVIRONMENTS = new Set([
  'verbatim', 'Verbatim', 'BVerbatim', 'LVerbatim', 'spverbatim', 'lstlisting', 'minted', 'comment',
  'pycode', 'pyblock', 'pyverbatim', 'pyconsole', 'sagesilent', 'sageblock', 'luacode',
]);
/** Environments whose body is the text of a file to write: read as commands, but a document inside starts nothing. */
const FILE_CONTENTS = new Set(['filecontents', 'filecontents*']);

// Every pattern here has bounded parts, so a long line of half-typed commands costs a bounded amount per command.
const BEGIN = /\\begin\s{0,16}\{([^}\n]{0,64})\}/y;
const END_DOCUMENT = /\\end\s{0,16}\{document\}/y;
/** \verb, \lstinline and \mintinline{lang} with a delimiter character, such as \verb|\usepackage{x}|. */
const INLINE_VERBATIM = /\\(?:verb\*?|lstinline(?:\[[^\]\n]{0,256}\])?|mintinline(?:\[[^\]\n]{0,256}\])?\{[^}\n]{0,64}\})(?![A-Za-z])/y;
/** Commands whose first argument is a web address or path, read without comments: \url{a%20b} has no comment. */
const URL_LIKE = /\\(?:url|nolinkurl|path|href)(?![A-Za-z])\s{0,16}/y;
/** The longest inline argument (\verb, \url) looked at: an argument is on one line, and a line can be long. */
const INLINE_LIMIT = 4096;

/**
 * The text that TeX runs as commands, at the same length and on the same lines: comments, the bodies of
 * verbatim environments (verbatim, Verbatim, lstlisting, minted, comment and the like), the argument of \verb and
 * \lstinline, and, with `endAtDocument`, everything after \end{document} become spaces. Line breaks stay, so an
 * index or a line number in the result is the same in the text. It reads the text once, left to right, so a
 * commented-out \begin{verbatim} starts nothing and a % inside verbatim is not a comment.
 *
 * It errs on the side of reading too much, since a name it blanks is a package the scan cannot see:
 * - A verbatim environment counts only outside braces (not inside a \newcommand or \newenvironment) and only
 *   when its \end follows; one still being typed, with no \end yet, blanks nothing.
 * - \end{document} ends the text only outside braces and after \begin{document}, so a macro that holds it in the
 *   preamble does not.
 * - A % in the first argument of \url, \href, \path or \nolinkurl is part of the address, not a comment.
 * Category code changes (\catcode) and \iffalse are not followed. While a brace is still open (a "\title{My
 * paper" being typed), the depth stays above 0 to the end of the text, so \begin{document}, verbatim bodies and
 * \end{document} are not seen until it is closed: the text then reads more, never less.
 * - A whole document written out by filecontents is read, but its \begin{document} and \end{document} count for
 *   nothing.
 */
export function texCode(text: string, endAtDocument = false): string {
  return texCodeOf(text, endAtDocument).code;
}

/** texCode's text, and where the \begin{document} it took stands (-1: none), which ends the preamble. */
export interface TexCode {
  code: string;
  begin: number;
}

/** texCode, with the index of the \begin{document} that counts (outside braces and outside filecontents). */
export function texCodeOf(text: string, endAtDocument = false): TexCode {
  // The text's characters, copied when the first range is blanked: each range is blanked in place (all but line
  // breaks become spaces), so a text of many comments keeps no list of them, and the result is decoded once.
  let chars: Uint16Array | undefined;
  // Whether the text holds a surrogate (a character beyond U+FFFF, or a lone one): then unitsToString keeps each
  // code unit exactly, where a decoder would put U+FFFD for a lone one.
  let surrogates = false;
  const blank = (start: number, end: number) => {
    if (!chars) {
      chars = new Uint16Array(text.length);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        chars[i] = c;
        surrogates ||= c >= 0xd800 && c <= 0xdfff;
      }
    }
    for (let i = start; i < end; i++) {
      if (chars[i] !== 10 && chars[i] !== 13) {
        chars[i] = 32;
      }
    }
  };
  // The characters the inline searches (\verb, \url) may look at in all: a delimiter that never comes back costs
  // a search each, so past four times the text (and 64 KB) no inline argument is recognised. Then a \verb's argument
  // is read as code (more), and a % inside a later \url{a%b} starts a comment (the rest of that line less).
  let looked = 0;
  const allowance = 4 * text.length + 65536;
  let depth = 0;
  let begun = false;
  let beginAt = -1;
  // The end of the filecontents body the reading is in (-1: none).
  let fileEnd = -1;
  // Where each verbatim end was last found (-1: not after that point), so no search runs twice over the text.
  const ends = new Map<string, number>();
  // The end of the current line, found once per line.
  let lineEnd = -1;
  const endOfLine = (from: number) => {
    if (from > lineEnd) {
      const eol = text.indexOf('\n', from);
      lineEnd = eol < 0 ? text.length : eol;
    }
    return lineEnd;
  };
  /** The index of `close` on the same line within INLINE_LIMIT characters after `open`, or -1. */
  const closeOnLine = (open: number, close: string) => {
    if (looked > allowance) {
      return -1;
    }
    const end = Math.min(endOfLine(open), open + 1 + INLINE_LIMIT);
    const at = text.slice(open + 1, end).indexOf(close);
    looked += at < 0 ? end - open : at + 1;
    return at < 0 ? -1 : open + 1 + at;
  };
  // A plain loop over the characters: only \, %, { and } matter. Setting `at` skips ahead (the loop adds one).
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code !== 92 && code !== 37 && code !== 123 && code !== 125) {
      continue;
    }
    const c = text[at];
    const inFile = at < fileEnd;
    if (c === '%') {
      const end = endOfLine(at);
      blank(at, end);
      at = end - 1;
      continue;
    }
    if (c === '{') {
      depth++;
      continue;
    }
    if (c === '}') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    // The letter after the backslash picks the patterns worth trying, so most commands cost one comparison.
    const next = text[at + 1];
    BEGIN.lastIndex = at;
    const begin = next === 'b' ? BEGIN.exec(text) : null;
    if (begin && depth === 0) {
      const name = begin[1].trim();
      if (name === 'document') {
        if (!inFile && !begun) {
          begun = true;
          beginAt = at;
        }
      } else if (FILE_CONTENTS.has(name)) {
        const end = `\\end{${name}}`;
        let endAt = ends.get(end);
        if (endAt === undefined || (endAt >= 0 && endAt < BEGIN.lastIndex)) {
          endAt = text.indexOf(end, BEGIN.lastIndex);
          ends.set(end, endAt);
        }
        if (endAt >= 0) {
          fileEnd = Math.max(fileEnd, endAt);
        }
      } else if (VERBATIM_ENVIRONMENTS.has(name.replace(/\*$/, ''))) {
        const bodyStart = BEGIN.lastIndex;
        const end = `\\end{${name}}`;
        let endAt = ends.get(end);
        if (endAt === undefined || (endAt >= 0 && endAt < bodyStart)) {
          endAt = text.indexOf(end, bodyStart);
          ends.set(end, endAt);
        }
        if (endAt >= 0) {
          blank(bodyStart, endAt);
          at = endAt - 1;
          continue;
        }
      }
    }
    // \string\input is the text "\input", not the command: skip the control word after \string.
    if (next === 's' && text.startsWith('string\\', at + 1)) {
      const word = /^\\(?:[A-Za-z@]{1,64}|.)/.exec(text.slice(at + 7, at + 72));
      if (word) {
        blank(at + 7, at + 7 + word[0].length);
        at = at + 6 + word[0].length;
        continue;
      }
    }
    INLINE_VERBATIM.lastIndex = at;
    if ((next === 'v' || next === 'l' || next === 'm') && INLINE_VERBATIM.exec(text)) {
      const open = INLINE_VERBATIM.lastIndex;
      const delimiter = text[open];
      if (delimiter !== undefined && !/[\s\w]/.test(delimiter)) {
        const close = closeOnLine(open, delimiter === '{' ? '}' : delimiter);
        if (close >= 0) {
          blank(open, close + 1);
          at = close;
          continue;
        }
      }
    }
    URL_LIKE.lastIndex = at;
    if ((next === 'u' || next === 'h' || next === 'p' || next === 'n') && URL_LIKE.exec(text)) {
      const open = URL_LIKE.lastIndex;
      const delimiter = text[open];
      if (delimiter !== undefined && !/[\s\w\\%]/.test(delimiter)) {
        const close = closeOnLine(open, delimiter === '{' ? '}' : delimiter);
        if (close >= 0) {
          // TeX runs this text; it is only skipped, so its % is not taken for a comment.
          at = close;
          continue;
        }
      }
    }
    if (endAtDocument && begun && depth === 0 && next === 'e' && !inFile) {
      END_DOCUMENT.lastIndex = at;
      if (END_DOCUMENT.exec(text)) {
        blank(END_DOCUMENT.lastIndex, text.length);
        break;
      }
    }
    // Any other control sequence: skip the character after the backslash, so "\%", "\\" and "\{" are one unit.
    at++;
  }
  return { code: chars ? unitsToString(chars, surrogates) : text, begin: beginAt };
}

/** The part of a long array of code units turned into a string at a time. */
const PART = 1 << 24;

/**
 * UTF-16 code units back into a string, exactly. A TextDecoder takes at most 2^27 units at a time in Node and puts
 * U+FFFD for a lone surrogate, so the units go through one streaming decoder in parts of `part` (a pair split
 * across two parts is joined), with a first U+FEFF kept (ignoreBOM). When the text holds surrogates (`exact`),
 * String.fromCharCode builds each part instead: slower, but it keeps a lone surrogate as it is.
 */
export function unitsToString(chars: Uint16Array, exact: boolean, part = PART): string {
  if (exact) {
    const step = Math.min(part, 8192);
    const parts: string[] = [];
    for (let i = 0; i < chars.length; i += step) {
      // apply takes the typed array as it is (a spread would copy it into an array first).
      parts.push(String.fromCharCode.apply(null, chars.subarray(i, i + step) as unknown as number[]));
    }
    return parts.join('');
  }
  const decoder = new TextDecoder('utf-16le', { ignoreBOM: true });
  let out = '';
  for (let i = 0; i < chars.length; i += part) {
    out += decoder.decode(chars.subarray(i, i + part), { stream: true });
  }
  return out + decoder.decode();
}

/** The part before \begin{document} (the whole text when there is none). */
export function preamble(text: string): string {
  const clean = stripComments(text);
  const at = clean.indexOf('\\begin{document}');
  return at < 0 ? clean : clean.slice(0, at);
}

/** A magic comment such as "% !TEX root = ../main.tex" in the first 30 lines. */
export function magicComment(text: string, key: 'root' | 'program'): string | null {
  const head = text.split(/\r?\n/).slice(0, 30).join('\n');
  const re = key === 'root' ? /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/im : /^\s*%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(.+?)\s*$/im;
  return re.exec(head)?.[1] ?? null;
}

export function hasDocumentClass(text: string): boolean {
  return /\\documentclass\s*(\[[^\]]*\])?\s*\{/.test(stripComments(text));
}

/** True when the text includes `name` (without extension) through \input, \include, \subfile or \import. */
export function includesFile(text: string, name: string): boolean {
  const bare = name.replace(/\.tex$/i, '');
  const clean = stripComments(text);
  const re = /\\(?:input|include|subfile|includeonly)\s*\{([^}]+)\}|\\(?:sub)?import\*?\s*\{[^}]*\}\s*\{([^}]+)\}/g;
  for (const m of clean.matchAll(re)) {
    for (const target of (m[1] ?? m[2] ?? '').split(',')) {
      const t = target.trim().replace(/\.tex$/i, '');
      if (t === bare || t.endsWith(`/${bare}`)) {
        return true;
      }
    }
  }
  return false;
}

export interface EngineChoice {
  engine: EngineName;
  reason: string;
}

/**
 * Engine per document (docs/DESIGN.md#engine-and-data): a "% !TEX program" comment first, then the preamble (fontspec,
 * unicode-math or polyglossia mean XeTeX), then the user's setting. v1.0 offers no LuaLaTeX (no lualatex
 * format in the bundle), so a LuaLaTeX request runs on XeTeX, which reads the same fontspec preambles.
 */
export function chooseEngine(text: string, setting: 'pdflatex' | 'xelatex'): EngineChoice {
  const program = magicComment(text, 'program')?.toLowerCase();
  if (program) {
    if (/^(pdf)?latex$|^pdftex$/.test(program)) {
      return { engine: 'pdflatex', reason: `magic comment "% !TEX program = ${program}"` };
    }
    if (/^xe(la)?tex$/.test(program)) {
      return { engine: 'xelatex', reason: `magic comment "% !TEX program = ${program}"` };
    }
    if (/^lua(hb)?(la)?tex$/.test(program)) {
      return { engine: 'xelatex', reason: `magic comment asks for ${program}; LuaLaTeX is not offered yet, so XeTeX is used` };
    }
  }
  const pre = preamble(text);
  const packages = [...pre.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)].flatMap((m) =>
    m[1].split(',').map((p) => p.trim()),
  );
  const unicode = packages.find((p) => p === 'fontspec' || p === 'unicode-math' || p === 'polyglossia');
  if (unicode) {
    return { engine: 'xelatex', reason: `the preamble loads ${unicode}` };
  }
  return { engine: setting, reason: `the setting (${setting})` };
}
