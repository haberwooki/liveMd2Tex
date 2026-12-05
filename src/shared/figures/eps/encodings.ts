// The two encoding vectors every PostScript interpreter has (PLRM appendix E.6 and E.7): StandardEncoding and
// ISOLatin1Encoding, as glyph names by character code.

function build(entries: Record<number, string>): string[] {
  const out = new Array<string>(256).fill('.notdef');
  for (const [code, name] of Object.entries(entries)) out[Number(code)] = name;
  return out;
}

const ASCII: Record<number, string> = {};
const asciiNames = [
  'space', 'exclam', 'quotedbl', 'numbersign', 'dollar', 'percent', 'ampersand', 'quoteright', 'parenleft', 'parenright',
  'asterisk', 'plus', 'comma', 'hyphen', 'period', 'slash', 'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven',
  'eight', 'nine', 'colon', 'semicolon', 'less', 'equal', 'greater', 'question', 'at',
];
asciiNames.forEach((n, i) => (ASCII[32 + i] = n));
for (let i = 0; i < 26; i++) {
  ASCII[65 + i] = String.fromCharCode(65 + i);
  ASCII[97 + i] = String.fromCharCode(97 + i);
}
Object.assign(ASCII, {
  91: 'bracketleft',
  92: 'backslash',
  93: 'bracketright',
  94: 'asciicircum',
  95: 'underscore',
  96: 'quoteleft',
  123: 'braceleft',
  124: 'bar',
  125: 'braceright',
  126: 'asciitilde',
});

export const STANDARD_ENCODING: string[] = build({
  ...ASCII,
  161: 'exclamdown', 162: 'cent', 163: 'sterling', 164: 'fraction', 165: 'yen', 166: 'florin', 167: 'section',
  168: 'currency', 169: 'quotesingle', 170: 'quotedblleft', 171: 'guillemotleft', 172: 'guilsinglleft',
  173: 'guilsinglright', 174: 'fi', 175: 'fl', 177: 'endash', 178: 'dagger', 179: 'daggerdbl', 180: 'periodcentered',
  182: 'paragraph', 183: 'bullet', 184: 'quotesinglbase', 185: 'quotedblbase', 186: 'quotedblright',
  187: 'guillemotright', 188: 'ellipsis', 189: 'perthousand', 191: 'questiondown', 193: 'grave', 194: 'acute',
  195: 'circumflex', 196: 'tilde', 197: 'macron', 198: 'breve', 199: 'dotaccent', 200: 'dieresis', 202: 'ring',
  203: 'cedilla', 205: 'hungarumlaut', 206: 'ogonek', 207: 'caron', 208: 'emdash', 225: 'AE', 227: 'ordfeminine',
  232: 'Lslash', 233: 'Oslash', 234: 'OE', 235: 'ordmasculine', 241: 'ae', 245: 'dotlessi', 248: 'lslash',
  249: 'oslash', 250: 'oe', 251: 'germandbls',
});

const LATIN1_HIGH = [
  'space', 'exclamdown', 'cent', 'sterling', 'currency', 'yen', 'brokenbar', 'section', 'dieresis', 'copyright',
  'ordfeminine', 'guillemotleft', 'logicalnot', 'hyphen', 'registered', 'macron', 'degree', 'plusminus', 'twosuperior',
  'threesuperior', 'acute', 'mu', 'paragraph', 'periodcentered', 'cedilla', 'onesuperior', 'ordmasculine',
  'guillemotright', 'onequarter', 'onehalf', 'threequarters', 'questiondown', 'Agrave', 'Aacute', 'Acircumflex',
  'Atilde', 'Adieresis', 'Aring', 'AE', 'Ccedilla', 'Egrave', 'Eacute', 'Ecircumflex', 'Edieresis', 'Igrave', 'Iacute',
  'Icircumflex', 'Idieresis', 'Eth', 'Ntilde', 'Ograve', 'Oacute', 'Ocircumflex', 'Otilde', 'Odieresis', 'multiply',
  'Oslash', 'Ugrave', 'Uacute', 'Ucircumflex', 'Udieresis', 'Yacute', 'Thorn', 'germandbls', 'agrave', 'aacute',
  'acircumflex', 'atilde', 'adieresis', 'aring', 'ae', 'ccedilla', 'egrave', 'eacute', 'ecircumflex', 'edieresis',
  'igrave', 'iacute', 'icircumflex', 'idieresis', 'eth', 'ntilde', 'ograve', 'oacute', 'ocircumflex', 'otilde',
  'odieresis', 'divide', 'oslash', 'ugrave', 'uacute', 'ucircumflex', 'udieresis', 'yacute', 'thorn', 'ydieresis',
];

const latin1Entries: Record<number, string> = {
  ...ASCII,
  45: 'minus',
  144: 'dotlessi', 145: 'grave', 146: 'acute', 147: 'circumflex', 148: 'tilde', 149: 'macron', 150: 'breve',
  151: 'dotaccent', 152: 'dieresis', 154: 'ring', 155: 'cedilla', 157: 'hungarumlaut', 158: 'ogonek', 159: 'caron',
};
LATIN1_HIGH.forEach((n, i) => (latin1Entries[160 + i] = n));

export const ISO_LATIN1_ENCODING: string[] = build(latin1Entries);
