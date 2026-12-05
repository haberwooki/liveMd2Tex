// SVG and CSS colour values: the named colours of CSS Color 3, #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() and
// hsl()/hsla() in both the comma and the space syntax, `transparent` and `currentColor`.

/** An sRGB colour with components 0..1 and an alpha 0..1. */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_SOURCE =
  'aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc bisque:ffe4c4 black:000000 ' +
  'blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 ' +
  'chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b ' +
  'darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b ' +
  'darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a ' +
  'darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 ' +
  'darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff ' +
  'firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 ' +
  'goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 ' +
  'indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 lawngreen:7cfc00 ' +
  'lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff lightgoldenrodyellow:fafad2 lightgray:d3d3d3 ' +
  'lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa ' +
  'lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32 ' +
  'linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 ' +
  'mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc ' +
  'mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead ' +
  'navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 ' +
  'palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 ' +
  'peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 ' +
  'rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 ' +
  'seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 ' +
  'snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 tomato:ff6347 ' +
  'turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32';

const NAMED = new Map<string, string>(NAMED_SOURCE.split(' ').map((p) => p.split(':') as [string, string]));

/** The result of reading a colour: a colour, `currentColor`, or undefined when the text is not a colour. */
export type ColorValue = Rgba | 'currentColor';

function hex2(s: string): number {
  return parseInt(s, 16) / 255;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : Number.isFinite(v) ? v : 0;
}

/** Reads a CSS colour. Undefined for anything else (including `none` and `url(...)`). */
export function parseColor(text: string): ColorValue | undefined {
  const s = text.trim().toLowerCase();
  if (!s) return undefined;
  if (s === 'currentcolor') return 'currentColor';
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (s[0] === '#') {
    const h = s.slice(1);
    if (!/^[0-9a-f]+$/.test(h)) return undefined;
    if (h.length === 3 || h.length === 4) {
      return { r: hex2(h[0] + h[0]), g: hex2(h[1] + h[1]), b: hex2(h[2] + h[2]), a: h.length === 4 ? hex2(h[3] + h[3]) : 1 };
    }
    if (h.length === 6 || h.length === 8) {
      return { r: hex2(h.slice(0, 2)), g: hex2(h.slice(2, 4)), b: hex2(h.slice(4, 6)), a: h.length === 8 ? hex2(h.slice(6, 8)) : 1 };
    }
    return undefined;
  }
  const named = NAMED.get(s);
  if (named) return { r: hex2(named.slice(0, 2)), g: hex2(named.slice(2, 4)), b: hex2(named.slice(4, 6)), a: 1 };
  const fn = /^(rgba?|hsla?)\(\s*([^)]*)\)$/.exec(s);
  if (!fn) return undefined;
  const parts = splitArgs(fn[2]);
  if (!parts || parts.length < 3 || parts.length > 4) return undefined;
  const alpha = parts.length === 4 ? readAlpha(parts[3]) : 1;
  if (alpha === undefined) return undefined;
  if (fn[1].startsWith('rgb')) {
    const c = parts.slice(0, 3).map(readRgbComponent);
    if (c.some((v) => v === undefined)) return undefined;
    return { r: c[0]!, g: c[1]!, b: c[2]!, a: alpha };
  }
  const h = readNumber(parts[0].replace(/deg$/, ''));
  const sat = readPercent(parts[1]);
  const lig = readPercent(parts[2]);
  if (h === undefined || sat === undefined || lig === undefined) return undefined;
  const [r, g, b] = hslToRgb((((h % 360) + 360) % 360) / 360, clamp01(sat), clamp01(lig));
  return { r, g, b, a: alpha };
}

/** Splits `a, b, c` or `a b c / d` into parts. */
function splitArgs(s: string): string[] | undefined {
  if (s.includes(',')) return s.split(',').map((p) => p.trim());
  const slash = s.split('/');
  if (slash.length > 2) return undefined;
  const parts = slash[0].trim().split(/\s+/);
  if (slash.length === 2) parts.push(slash[1].trim());
  return parts;
}

function readNumber(s: string): number | undefined {
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(s)) return undefined;
  return parseFloat(s);
}

function readPercent(s: string): number | undefined {
  if (!s.endsWith('%')) {
    const n = readNumber(s);
    return n === undefined ? undefined : n / 100;
  }
  const n = readNumber(s.slice(0, -1));
  return n === undefined ? undefined : n / 100;
}

function readRgbComponent(s: string): number | undefined {
  if (s.endsWith('%')) {
    const n = readNumber(s.slice(0, -1));
    return n === undefined ? undefined : clamp01(n / 100);
  }
  const n = readNumber(s);
  return n === undefined ? undefined : clamp01(n / 255);
}

function readAlpha(s: string): number | undefined {
  if (s.endsWith('%')) {
    const n = readNumber(s.slice(0, -1));
    return n === undefined ? undefined : clamp01(n / 100);
  }
  const n = readNumber(s);
  return n === undefined ? undefined : clamp01(n);
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const m2 = l <= 0.5 ? l * (s + 1) : l + s - l * s;
  const m1 = l * 2 - m2;
  const hue = (t: number): number => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t * 6 < 1) return m1 + (m2 - m1) * t * 6;
    if (t * 2 < 1) return m2;
    if (t * 3 < 2) return m1 + (m2 - m1) * (2 / 3 - t) * 6;
    return m1;
  };
  return [clamp01(hue(h + 1 / 3)), clamp01(hue(h)), clamp01(hue(h - 1 / 3))];
}
