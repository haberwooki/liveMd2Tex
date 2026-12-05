// svg.sty's inkscapelatex mode (src/shared/figures/svg/pdfTex.ts and convertSvgForLatex): the drawing without
// its text, and a .pdf_tex file in the shape svg.sty's \svg@patches reads: \begin{picture}(1,h) with
// \put(0,0){\includegraphics[width=\unitlength,page=1]{...}}, only the page and width keys, no font size.

import * as assert from 'node:assert/strict';
import { texNumber } from '../../../../src/shared/figures/svg/pdfTex';
import { convertLatex, ofKind, svg } from './svgTestKit';

/** The \put lines that place text. */
function textPuts(pdfTex: string): string[] {
  // Each label ends with a newline before \end{tabular}: join the two lines back.
  return pdfTex
    .replace(/\n\\end\{tabular\}/g, '\\end{tabular}')
    .split('\n')
    .filter((l) => l.trim().startsWith('\\put(') && !l.includes('\\includegraphics'));
}

/** The coordinates of a \put line. */
function putAt(line: string): [number, number] {
  const m = /\\put\(([-\d.]+),([-\d.]+)\)/.exec(line);
  assert.ok(m, line);
  return [Number(m[1]), Number(m[2])];
}

describe('SVG text for LaTeX (svg.sty inkscapelatex)', () => {
  it('writes the picture, the drawing include and the text in the form svg.sty patches', () => {
    const { figure, pdfTex } = convertLatex(svg('<rect width="200" height="100" fill="#eee"/><text x="20" y="50">Hello $x^2$</text>', 'width="200" height="100"'), {
      area: 'page',
      sourceName: 'fig.svg',
    });
    assert.deepEqual(figure.box, [0, 0, 150, 75]);
    assert.match(pdfTex, /\\begin\{picture\}\(1,0\.5\)%\n/);
    assert.match(pdfTex, /\\put\(0,0\)\{\\includegraphics\[width=\\unitlength,page=1\]\{fig_svg-tex\.pdf\}\}%\n/);
    assert.match(pdfTex, /\\setlength\{\\unitlength\}\{150bp\}%/);
    assert.match(pdfTex, /\\end\{picture\}%\n\\endgroup%\n$/);
    assert.match(pdfTex, /^%% LaTeX text for the drawing fig_svg-tex\.pdf, from fig\.svg\./);
    // Only the page and width keys appear in \includegraphics (svg.sty's patched version accepts no others).
    for (const m of pdfTex.matchAll(/\\includegraphics\[([^\]]*)\]/g)) assert.equal(m[1], 'width=\\unitlength,page=1');
    // No font size anywhere: the text takes the document's size.
    assert.doesNotMatch(pdfTex, /\\fontsize\{\d|\\(tiny|small|large|Large|huge)\b/);
    const [put] = textPuts(pdfTex);
    assert.equal(put.trim(), '\\put(0.1,0.25){\\color[rgb]{0,0,0}\\makebox(0,0)[lt]{\\lineheight{1.25}\\smash{\\begin{tabular}[t]{l}Hello $x^2$\\end{tabular}}}}%');
    // The drawing has no text: only the rectangle.
    assert.equal(ofKind(figure, 'fill').length, 1);
  });

  it('crops to the drawing by default (svg.sty\'s inkscapearea=drawing) and places text relative to that box', () => {
    const { figure, pdfTex } = convertLatex(svg('<rect x="100" y="100" width="40" height="20"/><text x="100" y="140">a</text>', 'width="400" height="400"'));
    const [, , w, h] = figure.box;
    // The text's estimated box (0.75 em above, 0.25 em below the baseline, 16 px font) extends the drawing.
    assert.ok(w >= 30 && h > 15, `${w} x ${h}`);
    const [x, y] = putAt(textPuts(pdfTex)[0]);
    near(x, 0);
    assert.ok(y > 0 && y < h / w, `${y}`);
  });

  it('turns text-anchor into the makebox and tabular alignment', () => {
    const { pdfTex } = convertLatex(svg('<text x="50" y="50" text-anchor="middle">m</text><text x="50" y="60" style="text-anchor:end">e</text>'), { area: 'page' });
    const [m, e] = textPuts(pdfTex);
    assert.match(m, /\\makebox\(0,0\)\[t\]\{.*\\begin\{tabular\}\[t\]\{c\}m/);
    assert.match(e, /\\makebox\(0,0\)\[rt\]\{.*\\begin\{tabular\}\[t\]\{r\}e/);
  });

  it('rotates with \\rotatebox (counterclockwise in PDF space) and maps the anchor through every transform', () => {
    const { pdfTex } = convertLatex(svg('<g transform="translate(50 50)"><text transform="rotate(-90)">up</text></g>'), { area: 'page' });
    const [put] = textPuts(pdfTex);
    assert.match(put, /\\rotatebox\{90\}\{\\makebox/);
    const [x, y] = putAt(put);
    near(x, 0.5);
    near(y, 0.5);
  });

  it('keeps colour, opacity, bold and italic; colour changes inside a line get their own group', () => {
    const { pdfTex } = convertLatex(
      svg('<text x="0" y="10" fill="red" fill-opacity="0.5" font-weight="bold">A<tspan fill="blue" font-style="italic">B</tspan></text>'),
      { area: 'page' },
    );
    const [put] = textPuts(pdfTex);
    assert.match(put, /\{\\color\[rgb\]\{1,0,0\}\\transparent\{0\.5\}\\makebox/);
    assert.match(put, /\\textbf\{A\}\{\\color\[rgb\]\{0,0,1\}\\textbf\{\\textit\{B\}\}\}/);
  });

  it('starts a new placement at each absolutely positioned tspan (Inkscape\'s lines)', () => {
    const { pdfTex } = convertLatex(
      svg('<text x="10" y="20" xml:space="preserve"><tspan x="10" y="20">line one</tspan><tspan x="10" y="40">line  two</tspan></text>'),
      { area: 'page' },
    );
    const puts = textPuts(pdfTex);
    assert.equal(puts.length, 2);
    assert.match(puts[0], /line one/);
    assert.match(puts[1], /line {2}two/, 'xml:space=preserve keeps both spaces');
    assert.ok(putAt(puts[1])[1] < putAt(puts[0])[1], 'the second line is lower');
  });

  it('collapses white space and passes allowed LaTeX through unescaped', () => {
    const { figure, pdfTex } = convertLatex(svg('<text x="0" y="10">\n   a   \\textbf{b} \\&amp; 50\\%  $\\alpha_1^{2}$\n </text>'), { area: 'page' });
    assert.match(textPuts(pdfTex)[0], /\{l\}a \\textbf\{b\} \\& 50\\% \$\\alpha_1\^\{2\}\$\\end\{tabular\}/);
    assert.equal(figure.warnings.length, 0);
  });

  it('ends each label with a newline before \\end{tabular}, so nothing in it can comment out the closing braces', () => {
    const { pdfTex } = convertLatex(svg('<text x="0" y="10">x</text>'), { area: 'page' });
    assert.match(pdfTex, /\{l\}x\n\\end\{tabular\}\}\}\}%\n/);
  });

  it('sets text with a command off the allow-list, unbalanced braces or bare specials as plain text, one warning a figure', () => {
    const cases: [string, string][] = [
      ['\\input{secret.tex}', '\\textbackslash{}input\\{secret.tex\\}'],
      ['\\immediate\\write18{rm}', '\\textbackslash{}immediate\\textbackslash{}write18\\{rm\\}'],
      ['\\csname x\\endcsname', '\\textbackslash{}csname x\\textbackslash{}endcsname'],
      ['} \\endgroup \\def\\x{\\x}\\x', '\\} \\textbackslash{}endgroup'],
      ['^^5cinput', '\\textasciicircum{}\\textasciicircum{}5cinput'],
      ['50% of R&amp;D_x #1', '50\\% of R\\&D\\_x \\#1'],
      ['$x', '\\$x'],
      ['{x', '\\{x'],
    ];
    for (const [text, want] of cases) {
      const { figure, pdfTex } = convertLatex(svg(`<text x="0" y="10">${text}</text>`), { area: 'page' });
      const put = textPuts(pdfTex)[0];
      assert.ok(put.includes(want), `${text}: ${put}`);
      assert.equal(figure.warnings.filter((w) => /set as plain text/.test(w.message)).length, 1, text);
    }
    const two = convertLatex(svg('<text x="0" y="10">\\input{a}</text><text x="0" y="20">100%</text>'), { area: 'page' });
    const w = two.figure.warnings.filter((x) => /plain text/.test(x.message));
    assert.equal(w.length, 1);
    assert.match(w[0].message, /2 text labels use, for example, \\input.*inkscapelatex=false/);
    // Control characters become spaces (^^L would be \par).
    const ctl = convertLatex(svg('<text x="0" y="10">a&#x7f;b</text>'), { area: 'page' });
    assert.match(textPuts(ctl.pdfTex)[0], /\{l\}a b\\end/);
  });

  it('leaves out text that is invisible: opacity 0, clipped away, outside the clip, or with no paint', () => {
    const { pdfTex } = convertLatex(
      svg(
        '<clipPath id="c"><rect width="50" height="50"/></clipPath><clipPath id="none"/>' +
          '<g opacity="0"><text x="1" y="10">gone1</text></g><g clip-path="url(#none)"><text x="1" y="10">gone2</text></g>' +
          '<g clip-path="url(#c)"><text x="60" y="80">gone3</text><text x="5" y="10">kept1</text></g>' +
          '<text x="1" y="30" fill="none">gone4</text><text x="1" y="40" fill="none" stroke="red">kept2</text>',
      ),
      { area: 'page' },
    );
    const puts = textPuts(pdfTex).join('\n');
    assert.doesNotMatch(puts, /gone/);
    assert.match(puts, /kept1/);
    assert.match(puts, /kept2/);
  });

  it('leaves out labels far outside the page and keeps file names on one line', () => {
    const r = convertLatex(svg('<text x="1e7" y="10">far</text><text x="1" y="10">near</text>'), { area: 'page', pdfName: 'a\nb.pdf', sourceName: 'x\ry.svg' });
    assert.doesNotMatch(r.pdfTex, /far/);
    assert.match(r.pdfTex, /\{a b\.pdf\}/);
    assert.match(r.pdfTex, /^%% .*from x y\.svg\.\n/);
    assert.ok(r.figure.warnings.some((w) => /far outside the figure/.test(w.message)));
  });

  it('leaves out hidden text and empty text', () => {
    const { pdfTex } = convertLatex(svg('<text x="0" y="10" visibility="hidden">no</text><text x="0" y="10"> </text><g display="none"><text>no</text></g><rect width="1" height="1"/>'), { area: 'page' });
    assert.equal(textPuts(pdfTex).length, 0);
  });

  it('writes the file even when the SVG has no text, so svg.sty finds it', () => {
    const { pdfTex } = convertLatex(svg('<rect width="10" height="10"/>'));
    assert.match(pdfTex, /\\includegraphics\[width=\\unitlength,page=1\]/);
    assert.equal(textPuts(pdfTex).length, 0);
  });

  it('reads line-height for \\lineheight, and warns about stretched and mirrored text', () => {
    const r = convertLatex(svg('<text x="0" y="10" style="line-height:1.5" transform="scale(2 1)">a</text><text x="0" y="20" transform="scale(-1 1)">b</text>'), { area: 'page' });
    assert.match(textPuts(r.pdfTex)[0], /\\lineheight\{1\.5\}/);
    assert.ok(r.figure.warnings.some((w) => /stretched or skewed/.test(w.message)));
    assert.ok(r.figure.warnings.some((w) => /mirrored/.test(w.message)));
  });

  it('formats numbers for TeX without exponents', () => {
    assert.equal(texNumber(1e-12), '0');
    assert.equal(texNumber(0.5), '0.5');
    assert.equal(texNumber(-0.000000001), '0');
    assert.equal(texNumber(1234.5678912345), '1234.56789123');
    assert.equal(texNumber(NaN), '0');
    assert.equal(texNumber(1e21), '0');
    assert.equal(texNumber(-Infinity), '0');
  });
});

function near(a: number, b: number, tol = 1e-6): void {
  assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);
}
