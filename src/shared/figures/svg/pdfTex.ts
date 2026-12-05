// The LaTeX half of svg.sty's `inkscapelatex` mode: a `.pdf_tex` file that places the SVG's text over the drawing
// (the PDF without that text), in the shape svg.sty reads.
//
// svg.sty does not just \input the file. While it reads it, it replaces \picture with a version that sets
// \unitlength from the package's width, height and scale options, and \includegraphics with one that accepts only
// the `page` and `width` keys, ignores the file name, and skips pages above the PDF's page count (svg.sty,
// \svg@patches, the patched \picture and \includegraphics). So this file
//   - opens the picture as `\begin{picture}(1,<height/width>)`, with 1 unit = the drawing's width;
//   - includes the drawing as `\put(0,0){\includegraphics[width=\unitlength,page=1]{<name>}}`;
//   - writes no font size: the text takes the document's size, which users set with \includesvg[pretex=...].
// Without svg.sty (\input of the file, as Inkscape's own files are used), \svgwidth or \svgscale set the size.
// Text is LaTeX, as Inkscape writes it, but only when it passes the allow-list in latexAllow.ts (common formatting,
// math and symbol commands, balanced braces and $); other text is escaped and set as plain text, with one warning.
// Colour (\color), opacity (\transparent), rotation (\rotatebox), text-anchor and line height are kept; font-weight
// bold and font-style italic become \textbf and \textit. Each label ends with a newline before \end{tabular}, so
// nothing in it can comment out the closing braces.

import { checkLatex } from './latexAllow';
import type { LatexText } from './render';

export interface PdfTexOptions {
  /** The PDF's file name as written in \includegraphics (svg.sty ignores it; a plain \input uses it). */
  pdfName: string;
  /** The SVG's name, for the comment line. */
  sourceName?: string;
  /** Receives the file's warnings (labels set as plain text, labels left out). */
  warn?: (message: string, line?: number) => void;
}

/** A label whose anchor is further outside the page than this many page sides is left out. */
const MAX_OUTSIDE = 10;

/** A number for TeX: at most 8 decimals, no exponent, no trailing zeros. */
export function texNumber(v: number): string {
  if (!Number.isFinite(v) || Math.abs(v) >= 1e15) return '0';
  let s = v.toFixed(8);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

type Run = LatexText['runs'][number];

interface Stops {
  first?: { what: string; line: number };
  count: number;
}

function colorOf(r: Run): { color?: string; alpha: number } {
  const st = r.style;
  const alpha = st.fillOpacity * (st.fill.kind === 'color' ? st.fill.color.a : 1);
  if (st.fill.kind !== 'color') return { alpha };
  const c = st.fill.color;
  return { color: `${texNumber(c.r)},${texNumber(c.g)},${texNumber(c.b)}`, alpha };
}

function runText(r: Run, line: number, stops: Stops): string {
  const checked = checkLatex(r.text);
  if (checked.stopped) {
    stops.count++;
    stops.first ??= { what: checked.stopped, line };
  }
  let t = checked.text;
  if (r.style.fontStyle !== 'normal') t = `\\textit{${t}}`;
  if (r.style.fontWeight >= 600) t = `\\textbf{${t}}`;
  return t;
}

/** The text of one chunk: the first run's colour for the whole, later runs with their own colour in a group. */
function chunkText(t: LatexText, stops: Stops): string {
  const first = colorOf(t.runs[0]);
  let s = '';
  for (let i = 0; i < t.runs.length; i++) {
    const r = t.runs[i];
    const c = colorOf(r);
    if (i > 0 && (c.color !== first.color || c.alpha !== first.alpha)) {
      s += '{';
      if (c.color && c.color !== first.color) s += `\\color[rgb]{${c.color}}`;
      if (c.alpha !== first.alpha) s += `\\transparent{${texNumber(c.alpha)}}`;
      s += `${runText(r, t.line, stops)}}`;
    } else s += runText(r, t.line, stops);
  }
  return s;
}

/** A file name on one line (a name may hold a line break on some systems; it would end the line it is on). */
function oneLine(n: string): string {
  return n.replace(/[\r\n]+/g, ' ');
}

/** The .pdf_tex file for a drawing of `width` x `height` points with these texts over it. */
export function writePdfTex(width: number, height: number, texts: LatexText[], options: PdfTexOptions): string {
  const ratio = texNumber(height / width);
  const pdfName = oneLine(options.pdfName);
  const sourceName = options.sourceName ? oneLine(options.sourceName) : '';
  const stops: Stops = { count: 0 };
  let outside = 0;
  const lines: string[] = [];
  lines.push(`%% LaTeX text for the drawing ${pdfName}${sourceName ? `, from ${sourceName}` : ''}.`);
  lines.push('%% Made by the liveMd2Tex SVG converter, in the form svg.sty reads (\\includesvg) and Inkscape writes.');
  lines.push('\\begingroup%');
  lines.push('  \\makeatletter%');
  lines.push('  \\providecommand\\color[2][]{}%');
  lines.push('  \\providecommand\\transparent[1]{}%');
  lines.push('  \\providecommand\\rotatebox[2]{#2}%');
  lines.push('  \\def\\fsize{\\dimexpr\\f@size pt\\relax}%');
  lines.push('  \\def\\lineheight#1{\\fontsize{\\fsize}{#1\\fsize}\\selectfont}%');
  lines.push('  \\ifx\\svgwidth\\undefined%');
  lines.push(`    \\setlength{\\unitlength}{${texNumber(width)}bp}%`);
  lines.push('    \\ifx\\svgscale\\undefined%');
  lines.push('      \\relax%');
  lines.push('    \\else%');
  lines.push('      \\setlength{\\unitlength}{\\svgscale\\unitlength}%');
  lines.push('    \\fi%');
  lines.push('  \\else%');
  lines.push('    \\setlength{\\unitlength}{\\svgwidth}%');
  lines.push('  \\fi%');
  lines.push('  \\global\\let\\svgwidth\\undefined%');
  lines.push('  \\global\\let\\svgscale\\undefined%');
  lines.push('  \\makeatother%');
  lines.push(`  \\begin{picture}(1,${ratio})%`);
  lines.push('    \\lineheight{1}%');
  lines.push('    \\setlength\\tabcolsep{0pt}%');
  lines.push(`    \\put(0,0){\\includegraphics[width=\\unitlength,page=1]{${pdfName}}}%`);
  for (const t of texts) {
    if (!(Math.abs(t.x) <= MAX_OUTSIDE * width && Math.abs(t.y) <= MAX_OUTSIDE * height && Number.isFinite(t.angle))) {
      outside++;
      continue;
    }
    const body = chunkText(t, stops);
    if (!body.trim()) continue;
    const align = t.anchor === 'middle' ? ['t', 'c'] : t.anchor === 'end' ? ['rt', 'r'] : ['lt', 'l'];
    const first = colorOf(t.runs[0]);
    let inner = `\\makebox(0,0)[${align[0]}]{\\lineheight{${texNumber(t.lineHeight)}}\\smash{\\begin{tabular}[t]{${align[1]}}${body}\n\\end{tabular}}}`;
    const angle = Math.abs(t.angle) < 1e-6 ? 0 : t.angle;
    if (angle) inner = `\\rotatebox{${texNumber(angle)}}{${inner}}`;
    let prefix = '';
    if (first.color) prefix += `\\color[rgb]{${first.color}}`;
    if (first.alpha < 1) prefix += `\\transparent{${texNumber(first.alpha)}}`;
    lines.push(`    \\put(${texNumber(t.x / width)},${texNumber(t.y / width)}){${prefix}${inner}}%`);
  }
  lines.push('  \\end{picture}%');
  lines.push('\\endgroup%');
  if (stops.first) {
    const many = stops.count > 1;
    options.warn?.(
      `${many ? `${stops.count} text labels use, for example,` : 'a text label uses'} ${stops.first.what}, which SVG text may not pass to LaTeX, ` +
        `so ${many ? 'they are' : 'it is'} set as plain text (only common formatting, math and symbol commands pass; ` +
        'with \\includesvg[inkscapelatex=false] the text is drawn instead)',
      stops.first.line,
    );
  }
  if (outside) {
    options.warn?.(`${outside} text label${outside === 1 ? ' lies' : 's lie'} far outside the figure and ${outside === 1 ? 'is' : 'are'} left out`);
  }
  return lines.join('\n') + '\n';
}
