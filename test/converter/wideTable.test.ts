// Tables in two-column documents (docs/DESIGN.md#converter): which documents count as two-column, and how a table
// too wide for a column spans the page (table*), while every one-column document keeps its tables as they were.

import * as assert from 'node:assert/strict';
import { twoColumnBody } from '../../src/converter/classes';
import { convertMarkdown } from '../../src/converter/markdownToLatex';
import { resolveMode } from '../../src/converter/preset/load';
import { examplePreset, lineMapProblems } from './support';

function body(md: string): string {
  const r = convertMarkdown(md);
  const lines = r.latex.split('\n').slice(r.bodyStartLine - 1);
  return lines.slice(0, lines.lastIndexOf('\\end{document}')).join('\n').trim();
}

const front = (cls: string, options?: string) => `---\ndocumentclass: ${cls}\n${options ? `classoption: ${options}\n` : ''}title: Weather notes\n---\n\n`;

/** Ten short columns: about 330pt wide, more than a 246pt column. */
const MANY = [
  'Table: Weather by day {#tbl:weather}',
  '',
  '| Day | Max | Min | Rain | Wind | Sun | Cloud | Damp | Gust | Fog |',
  '|:--|--:|--:|--:|--:|--:|--:|--:|--:|:--|',
  '| Monday[^m] | 12.5 | 4.1 | 0.0 | 13 | 5.5 | 40 | 81 | 22 | no |',
  '| Tuesday | 14.0 | 6.3 | 2.5 | 9 | 3.0 | 75 | 88 | 17 | yes |',
  '',
  '[^m]: A mild day.',
].join('\n');

const LONG = 'A long note on the wind and the rain over the hills, which keeps going well past the end of the line';
const WRAPPING = ['| Place | Note |', '|:--|:--|', `| Hill | ${LONG} |`, '| Field | Short |'].join('\n');
const NARROW = '| Tool | Use |\n|:--|:--|\n| Rake | Leaves |';

describe('tables in two-column documents', () => {
  it('finds two-column documents from the class and its options, and says no when unsure', () => {
    const two: [string, string[]][] = [
      ['article', ['twocolumn']],
      ['article', ['11pt', 'twocolumn']],
      ['scrartcl', ['twocolumn']],
      ['revtex4-2', []], // the template's defaults: reprint, aps
      ['revtex4-2', ['reprint', 'aps', 'prb']],
      ['revtex4-2', ['twocolumn']],
      ['revtex4-1', ['reprint']],
      ['revtex4-2', ['reprint, aps']], // one string, as the template writes it: two options
      ['revtex4-2', ['reprint', 'preprint']], // preprint sets the style, not the columns
      ['revtex4-2', ['onecolumn', 'reprint']], // the last column option wins
      ['IEEEtran', []],
      ['IEEEtran', ['conference']],
      ['elsarticle', ['5p']],
      ['elsarticle', ['3p', 'twocolumn']],
      ['llncs', ['twocolumn']],
    ];
    for (const [cls, options] of two) {
      assert.equal(twoColumnBody(cls, options), true, `${cls} [${options.join(',')}]`);
    }
    const one: [string, string[]][] = [
      ['article', []],
      ['report', []],
      ['article', ['twocolumn', 'onecolumn']],
      ['beamer', ['twocolumn']],
      ['revtex4-2', ['preprint']],
      ['revtex4-2', ['aps']], // REVTeX's own default is one column
      ['revtex4-2', ['reprint', 'onecolumn']],
      ['revtex4-2', ['preprint, aps']],
      ['revtex4-2', ['twocolumn', 'galley']],
      ['revtex4-2', ['reprint', 'aip', 'jcp']],
      ['RevTeX4-2', ['reprint']], // not the class (wrong case): only "twocolumn" counts
      ['IEEEtran', ['onecolumn']],
      ['IEEEtran', ['peerreview']],
      // acmart is left out: its end-of-document column balancing can drop a table waiting behind a table*.
      ['acmart', []],
      ['acmart', ['sigconf']],
      ['acmart', ['sigplan', 'twocolumn']],
      ['elsarticle', []], // preprint
      ['elsarticle', ['1p', 'twocolumn']],
      ['elsarticle', ['1p', '5p']], // 1p turns two columns off at \begin{document}
      ['article', ['11pt, onecolumn']],
      ['llncs', []],
    ];
    for (const [cls, options] of one) {
      assert.equal(twoColumnBody(cls, options), false, `${cls} [${options.join(',')}]`);
    }
  });

  it('a table without wrapping columns is measured by TeX, then is a table* or stays a table', () => {
    const md = front('revtex4-2', '[reprint, aps]') + MANY;
    const r = convertMarkdown(md);
    assert.deepEqual(lineMapProblems(r.latex, r.lineMap, md), []);
    assert.match(r.latex, /^\\newif\\ifmdwide$/m);
    assert.match(r.latex, /^\\newcommand\\mdifwide\{\\ifmdwide\\expandafter\\mdwidefirst\\else\\expandafter\\mdwidesecond\\fi\}$/m);
    // The measuring macros are defined once, here without the wrapping-cell ones.
    assert.equal(r.latex.split('\\newcommand\\mdkeepcolumn').length - 1, 1);
    assert.doesNotMatch(r.latex, /mdcolwidth|mdwrapcell|tabularx/);
    const b = body(md);
    assert.match(
      b,
      /^\\mdkeepcolumn\{\\mdcell\{Day\}\\mdcell\{Monday\\footnote\{A mild day\.\}\}\\mdcell\{Tuesday\}\}%\n(\\mdkeepcolumn\{[^\n]*\}%\n){9}\\mdsetwide\{18\\tabcolsep\}%\n\\mdifwide\{\\begin\{table\*\}\[tp\]\}\{\\begin\{table\}\[htbp\]\}\n {2}\\centering\n {2}\\caption\{Weather by day\}\\label\{tbl:weather\}\n {2}\\begin\{tabular\}\{@\{\}lrrrrrrrrl@\{\}\}/,
    );
    assert.match(b, /\n {2}\\end\{tabular\}\n\\mdifwide\{\\end\{table\*\}\}\{\\end\{table\}\}$/);
    // The measuring lines map to the table's first line, the caption and rows to their own lines.
    const lines = r.latex.split('\n');
    const at = (start: string) => r.lineMap[lines.findIndex((l) => l.startsWith(start))];
    assert.equal(at('\\mdkeepcolumn{'), 9);
    assert.equal(at('\\mdsetwide{'), 9);
    assert.equal(at('  \\caption{'), 7);
    assert.equal(at('\\mdifwide{\\begin'), 7);
    assert.equal(at('  Tuesday &'), 12);
    assert.equal(at('\\mdifwide{\\end'), 12);
  });

  it('without a caption, a measured table is a table* when wide, else the centred block it was', () => {
    const b = body(front('IEEEtran') + NARROW);
    assert.equal(
      b,
      [
        '\\mdkeepcolumn{\\mdcell{Tool}\\mdcell{Rake}}%',
        '\\mdkeepcolumn{\\mdcell{Use}\\mdcell{Leaves}}%',
        '\\mdsetwide{2\\tabcolsep}%',
        '\\mdifwide{\\begin{table*}[tp]}{\\begin{center}}',
        '  \\centering',
        '  \\begin{tabular}{@{}ll@{}}',
        '  \\toprule',
        '  Tool & Use \\\\',
        '  \\midrule',
        '  Rake & Leaves \\\\',
        '  \\bottomrule',
        '  \\end{tabular}',
        '\\mdifwide{\\end{table*}}{\\end{center}}',
      ].join('\n'),
    );
  });

  it('a table with wrapping columns spans only when each would get less than 8em, then wraps to the text width', () => {
    // tabularx (here IEEEtran): the narrow columns are measured; \linewidth inside table* is \textwidth.
    const ieee = convertMarkdown(front('IEEEtran') + WRAPPING);
    assert.match(ieee.latex, /^\\newcommand\*\\mdsetwrapwide\[2\]\{\\ifdim\\dimexpr\(\\linewidth-\(#1\)-\\mdcolkept\)\/#2\\relax<8em\\relax\\mdwidetrue\\else\\mdwidefalse\\fi$/m);
    const b = body(front('IEEEtran') + WRAPPING);
    assert.match(
      b,
      /^\\mdkeepcolumn\{\\mdcell\{Place\}\\mdcell\{Hill\}\\mdcell\{Field\}\}%\n\\mdsetwrapwide\{2\\tabcolsep\}\{1\}%\n\\mdifwide\{\\begin\{table\*\}\[tp\]\}\{\\begin\{center\}\}\n {2}\\centering\n {2}\\begin\{tabularx\}\{\\linewidth\}\{@\{\}lL@\{\}\}/,
    );
    assert.match(b, /\\end\{tabularx\}\n\\mdifwide\{\\end\{table\*\}\}\{\\end\{center\}\}$/);
    // REVTeX: measured before the table to decide, then again inside it for the boxes' width.
    const rev = body(front('revtex4-2') + `Table: Places {#tbl:places}\n\n${WRAPPING}`);
    assert.match(
      rev,
      /^\\mdkeepcolumn\{\\mdcell\{Place\}\\mdcell\{Hill\}\\mdcell\{Field\}\}%\n\\mdsetwrapwide\{2\\tabcolsep\}\{1\}%\n\\mdifwide\{\\begin\{table\*\}\[tp\]\}\{\\begin\{table\}\[htbp\]\}\n {2}\\centering\n {2}\\caption\{Places\}\\label\{tbl:places\}\n {2}\\mdkeepcolumn\{\\mdcell\{Place\}\\mdcell\{Hill\}\\mdcell\{Field\}\}\n {2}\\mdsetcolwidth\{2\\tabcolsep\}\{1\}\n {2}\\begin\{tabular\}\{@\{\}ll@\{\}\}/,
    );
    assert.doesNotMatch(convertMarkdown(front('revtex4-2') + WRAPPING).latex, /tabularx/);
  });

  it('a table after a line of text or in a list item: the measuring lines end with %, the line map holds', () => {
    const md = `${front('article', '[twocolumn]')}Some text\n${NARROW}\n\n- an item\n\n  ${NARROW.split('\n').join('\n  ')}\n`;
    const r = convertMarkdown(md);
    assert.deepEqual(lineMapProblems(r.latex, r.lineMap, md), []);
    const measuring = r.latex.split('\n').filter((l) => /\\md(keepcolumn|setwide)\{/.test(l));
    assert.equal(measuring.length, 6);
    assert.ok(measuring.every((l) => l.endsWith('%')), measuring.join('\n'));
  });

  it("the abstract's tables are left as in one column", () => {
    const md = `---\ndocumentclass: revtex4-2\nabstract: |\n  Text.\n\n  ${MANY.split('\n').slice(2, 6).join('\n  ')}\n---\n\nBody.\n`;
    const r = convertMarkdown(md);
    assert.doesNotMatch(r.latex, /mdifwide|mdsetwide|table\*/);
    assert.match(r.latex, /\\begin\{abstract\}[\s\S]*\\begin\{center\}[\s\S]*\\end\{abstract\}/);
  });

  it('a table inside a callout or a footnote is left as it was (a float cannot go there)', () => {
    const callout = `> [!NOTE]\n> ${MANY.split('\n').slice(2, 5).join('\n> ')}`;
    const one = body(front('article') + callout);
    assert.equal(body(front('article', '[twocolumn]') + callout), one);
    assert.doesNotMatch(one, /mdifwide|table\*/);
    const div = `::: warning\n${WRAPPING}\n:::`;
    assert.equal(body(front('article', '[twocolumn]') + div), body(front('article') + div));
  });

  it('one-column documents are unchanged, and presets set their own tables', () => {
    for (const [cls, options] of [['article', undefined], ['revtex4-2', '[preprint]'], ['IEEEtran', '[onecolumn]'], ['acmart', '[acmsmall]'], ['acmart', undefined], ['elsarticle', undefined]]) {
      const b = body(front(cls as string, options) + `${MANY}\n\n${WRAPPING}\n\n${NARROW}`);
      assert.doesNotMatch(b, /mdifwide|mdsetwide|table\*/, `${cls} ${options ?? ''}`);
    }
    const { preset, files } = examplePreset();
    // The paper mode's preamble is two-column; its general table style goes through the default table code.
    const paper = resolveMode(preset, 'paper', files).mode;
    const mode = { ...paper, tables: { ...paper.tables, style: 'general' as const } };
    const r = convertMarkdown(`${MANY}\n\n${WRAPPING}`, { preset: mode });
    assert.match(r.latex, /\\documentclass\[twocolumn,10pt\]\{article\}/);
    assert.match(r.latex, /\\begin\{tabular\}/);
    assert.doesNotMatch(r.latex, /mdifwide|mdsetwide|ifmdwide|table\*/);
  });
});
