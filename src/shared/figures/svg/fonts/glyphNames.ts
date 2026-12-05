// Glyph names for Type 1 fonts: the names of the Adobe Glyph List for the characters SVG figures commonly hold
// (ASCII, Latin-1, Latin Extended-A in part, Greek, typographic punctuation), and the PostScript StandardEncoding
// (for fonts that use it and for `seac` accents). Other characters are looked up as uniXXXX and uXXXXX.
// The names and their Unicode values are a subset of the mappings of Adobe's Glyph List
// (github.com/adobe-type-tools/agl-aglfn, BSD-3-Clause, Copyright 2002-2019 Adobe), typed here as a small table;
// its notice is in THIRD_PARTY_NOTICES.md ("Code that follows other projects' code").

const ASCII =
  'space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen ' +
  'period slash zero one two three four five six seven eight nine colon semicolon less equal greater question at ' +
  'A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore grave ' +
  'a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde';

const LATIN1 =
  'space exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot ' +
  'hyphen registered macron degree plusminus twosuperior threesuperior acute mu paragraph periodcentered cedilla ' +
  'onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown Agrave Aacute Acircumflex ' +
  'Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis Eth ' +
  'Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn ' +
  'germandbls agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave ' +
  'iacute icircumflex idieresis eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ' +
  'ucircumflex udieresis yacute thorn ydieresis';

/** Latin Extended-A, U+0100 to U+017F, in order. */
const LATIN_EXT_A =
  'Amacron amacron Abreve abreve Aogonek aogonek Cacute cacute Ccircumflex ccircumflex Cdotaccent cdotaccent Ccaron ' +
  'ccaron Dcaron dcaron Dcroat dcroat Emacron emacron Ebreve ebreve Edotaccent edotaccent Eogonek eogonek Ecaron ecaron ' +
  'Gcircumflex gcircumflex Gbreve gbreve Gdotaccent gdotaccent Gcommaaccent gcommaaccent Hcircumflex hcircumflex Hbar ' +
  'hbar Itilde itilde Imacron imacron Ibreve ibreve Iogonek iogonek Idotaccent dotlessi IJ ij Jcircumflex jcircumflex ' +
  'Kcommaaccent kcommaaccent kgreenlandic Lacute lacute Lcommaaccent lcommaaccent Lcaron lcaron Ldot ldot Lslash lslash ' +
  'Nacute nacute Ncommaaccent ncommaaccent Ncaron ncaron napostrophe Eng eng Omacron omacron Obreve obreve ' +
  'Ohungarumlaut ohungarumlaut OE oe Racute racute Rcommaaccent rcommaaccent Rcaron rcaron Sacute sacute Scircumflex ' +
  'scircumflex Scedilla scedilla Scaron scaron Tcommaaccent tcommaaccent Tcaron tcaron Tbar tbar Utilde utilde Umacron ' +
  'umacron Ubreve ubreve Uring uring Uhungarumlaut uhungarumlaut Uogonek uogonek Wcircumflex wcircumflex Ycircumflex ' +
  'ycircumflex Ydieresis Zacute zacute Zdotaccent zdotaccent Zcaron zcaron longs';

const GREEK_UPPER = 'Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega';
const GREEK_LOWER = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma1 sigma tau upsilon phi chi psi omega';

const OTHERS: [number, string][] = [
  [0x0192, 'florin'],
  [0x02c6, 'circumflex'],
  [0x02c7, 'caron'],
  [0x02d8, 'breve'],
  [0x02d9, 'dotaccent'],
  [0x02da, 'ring'],
  [0x02db, 'ogonek'],
  [0x02dc, 'tilde'],
  [0x02dd, 'hungarumlaut'],
  [0x2013, 'endash'],
  [0x2014, 'emdash'],
  [0x2018, 'quoteleft'],
  [0x2019, 'quoteright'],
  [0x201a, 'quotesinglbase'],
  [0x201c, 'quotedblleft'],
  [0x201d, 'quotedblright'],
  [0x201e, 'quotedblbase'],
  [0x2020, 'dagger'],
  [0x2021, 'daggerdbl'],
  [0x2022, 'bullet'],
  [0x2026, 'ellipsis'],
  [0x2030, 'perthousand'],
  [0x2032, 'minute'],
  [0x2033, 'second'],
  [0x2039, 'guilsinglleft'],
  [0x203a, 'guilsinglright'],
  [0x2044, 'fraction'],
  [0x20ac, 'Euro'],
  [0x2122, 'trademark'],
  [0x2190, 'arrowleft'],
  [0x2191, 'arrowup'],
  [0x2192, 'arrowright'],
  [0x2193, 'arrowdown'],
  [0x2202, 'partialdiff'],
  [0x2206, 'Delta'],
  [0x2211, 'summation'],
  [0x2212, 'minus'],
  [0x221a, 'radical'],
  [0x221e, 'infinity'],
  [0x2248, 'approxequal'],
  [0x2260, 'notequal'],
  [0x2264, 'lessequal'],
  [0x2265, 'greaterequal'],
  [0x00b5, 'mu'],
  [0x03bc, 'mu'],
  [0xfb01, 'fi'],
  [0xfb02, 'fl'],
];

const BY_CODE = new Map<number, string[]>();

function add(cp: number, name: string): void {
  const list = BY_CODE.get(cp);
  if (list) {
    if (!list.includes(name)) list.push(name);
  } else BY_CODE.set(cp, [name]);
}

ASCII.split(' ').forEach((n, i) => add(0x20 + i, n));
LATIN1.split(' ').forEach((n, i) => add(0xa0 + i, n));
LATIN_EXT_A.split(' ').forEach((n, i) => add(0x100 + i, n));
GREEK_UPPER.split(' ').forEach((n, i) => n !== '-' && add(0x391 + i, n));
GREEK_LOWER.split(' ').forEach((n, i) => add(0x3b1 + i, n));
for (const [cp, n] of OTHERS) add(cp, n);
add(0xad, 'uni00AD');
add(0xa0, 'uni00A0');
add(0x2d, 'minus');
add(0x27, 'quoteright');
add(0x60, 'quoteleft');
add(0x3a9, 'Omega');
add(0x2126, 'Omega');

/** Candidate glyph names for a code point, most likely first. */
export function glyphNamesFor(cp: number): string[] {
  const hex = cp.toString(16).toUpperCase();
  const out = [...(BY_CODE.get(cp) ?? [])];
  if (cp <= 0xffff) out.push(`uni${hex.padStart(4, '0')}`);
  out.push(`u${hex.padStart(4, '0')}`);
  return out;
}

/** PostScript StandardEncoding: code to glyph name. */
export const STANDARD_ENCODING: string[] = (() => {
  const t: string[] = new Array(256).fill('.notdef');
  ASCII.split(' ').forEach((n, i) => (t[0x20 + i] = n));
  t[0x27] = 'quoteright';
  t[0x60] = 'quoteleft';
  const high: [number, string][] = [
    [161, 'exclamdown'], [162, 'cent'], [163, 'sterling'], [164, 'fraction'], [165, 'yen'], [166, 'florin'], [167, 'section'],
    [168, 'currency'], [169, 'quotesingle'], [170, 'quotedblleft'], [171, 'guillemotleft'], [172, 'guilsinglleft'],
    [173, 'guilsinglright'], [174, 'fi'], [175, 'fl'], [177, 'endash'], [178, 'dagger'], [179, 'daggerdbl'],
    [180, 'periodcentered'], [182, 'paragraph'], [183, 'bullet'], [184, 'quotesinglbase'], [185, 'quotedblbase'],
    [186, 'quotedblright'], [187, 'guillemotright'], [188, 'ellipsis'], [189, 'perthousand'], [191, 'questiondown'],
    [193, 'grave'], [194, 'acute'], [195, 'circumflex'], [196, 'tilde'], [197, 'macron'], [198, 'breve'], [199, 'dotaccent'],
    [200, 'dieresis'], [202, 'ring'], [203, 'cedilla'], [205, 'hungarumlaut'], [206, 'ogonek'], [207, 'caron'],
    [208, 'emdash'], [225, 'AE'], [227, 'ordfeminine'], [232, 'Lslash'], [233, 'Oslash'], [234, 'OE'], [235, 'ordmasculine'],
    [241, 'ae'], [245, 'dotlessi'], [248, 'lslash'], [249, 'oslash'], [250, 'oe'], [251, 'germandbls'],
  ];
  for (const [c, n] of high) t[c] = n;
  return t;
})();
