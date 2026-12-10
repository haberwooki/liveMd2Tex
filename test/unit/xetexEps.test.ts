// .eps figures under XeLaTeX: the plumbing (src/engine-host/engine/xetexEps.ts; docs/DESIGN.md, "EPS figures under
// XeLaTeX"). The rule's command line, which jobs carry the field, and the early run's match. The rule itself runs in
// test/engine/xetexEps.test.ts.
// The jobs that carry the field include those whose figures the worker writes.

import * as assert from 'node:assert/strict';
import { prepareCompile } from '../../src/extension/compile/pipeline';
import type { ProjectFs } from '../../src/extension/project/collect';
import { earlyKey, matchProblem, runFields } from '../../src/engine-host/engine/nextPass';
import { EPS_RULE, EPS_RULE_LABEL, epsRuleLine, xetexEpsInput } from '../../src/engine-host/engine/xetexEps';
import { hasConvertedEps, xetexEpsRuleFor, type CompileJob } from '../../src/shared/engineJobs';

const enc = (s: string) => new TextEncoder().encode(s);

function memoryFs(files: Record<string, string>): ProjectFs {
  return {
    async readDirectory(rel) {
      const prefix = rel ? `${rel}/` : '';
      const seen = new Map<string, 'file' | 'dir'>();
      for (const p of Object.keys(files)) {
        if (p.startsWith(prefix)) {
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf('/');
          seen.set(slash < 0 ? rest : rest.slice(0, slash), slash < 0 ? 'file' : 'dir');
        }
      }
      return [...seen];
    },
    async readFile(rel) {
      if (!(rel in files)) {
        throw new Error(`no such file: ${rel}`);
      }
      return enc(files[rel]);
    },
  };
}

describe('.eps figures under XeLaTeX (xetexEps.ts)', () => {
  describe("the rule on TeX's command line", () => {
    it('is one line with no comment character and no parenthesis (the log parser follows "(" as a file)', () => {
      const line = epsRuleLine();
      assert.doesNotMatch(line, /[\r\n%()]/);
      assert.ok(line.startsWith(`\\AddToHook{package/graphics/after}[${EPS_RULE_LABEL}]{`));
      assert.ok(line.endsWith('\\fi}'));
      // The source has no % but at its line ends.
      assert.ok(EPS_RULE.split('\n').every((l) => !l.slice(0, -1).includes('%')));
    });

    it('braces balance, and only under the xetex.def driver', () => {
      const line = epsRuleLine();
      let depth = 0;
      for (const c of line) {
        depth += c === '{' ? 1 : c === '}' ? -1 : 0;
        assert.ok(depth >= 0);
      }
      assert.equal(depth, 0);
      assert.match(line, /\\def\\Gin@epspdf@driver\{xetex\.def\}\\ifx\\Gin@driver\\Gin@epspdf@driver /);
    });

    it('defines the read and the include of type epspdf, each naming the converted file from \\Gin@base and \\Gin@ext', () => {
      const line = epsRuleLine();
      assert.match(line, /\\def\\Gin@epspdf@name\{\\Gin@base-\\expandafter\\@gobble\\Gin@ext-converted-to\.pdf\}/);
      // The read sets \Gin@base and \Gin@ext for xetex.def's \Gread@pdf, which measures those, and puts both back.
      assert.match(line, /\\def\\Gread@epspdf#1\{\\IfFileExists\{\\Gin@epspdf@name\}\{\\let\\Gin@epspdf@base\\Gin@base \\let\\Gin@epspdf@ext\\Gin@ext \\edef\\Gin@base\{\\Gin@base-\\expandafter\\@gobble\\Gin@ext-converted-to\}\\def\\Gin@ext\{\.pdf\}\\Gread@pdf\{\\Gin@base\\Gin@ext\}\\let\\Gin@base\\Gin@epspdf@base \\let\\Gin@ext\\Gin@epspdf@ext\}\{\\Gread@eps\{#1\}\}\}/);
      // The include builds the name itself, so it does not rest on the read (skipped with bb, natwidth, viewport).
      assert.match(line, /\\def\\Ginclude@epspdf#1\{\\IfFileExists\{\\Gin@epspdf@name\}\{\\edef\\Gin@epspdf@file\{\\Gin@epspdf@name\}\\expandafter\\Ginclude@pdf\\expandafter\{\\Gin@epspdf@file\}\}\{\\Ginclude@eps\{#1\}\}\}/);
      // The four extensions xetex.def sends to Ghostscript, each reading the file xetex.def reads for it, and the two
      // gzipped ones its fallback rule reads as they are.
      for (const [ext, read] of [['.eps', '.eps'], ['.EPS', '.eps'], ['.ps', '.ps'], ['.PS', '.ps'], ['.eps.gz', '.eps.gz'], ['.ps.gz', '.ps.gz']]) {
        assert.ok(line.includes(`\\@namedef{Gin@rule@${ext}}#1{{epspdf}{${read}}{#1}}`), ext);
      }
    });

    it("makes @ a letter, then other again, and inputs the main file by the primitive, its name quoted", () => {
      const input = xetexEpsInput('main.tex');
      assert.ok(input.startsWith('\\catcode`\\@=11\\relax\\AddToHook{'));
      assert.ok(input.endsWith('\\catcode`\\@=12\\relax\\csname @@input\\endcsname"main.tex"'));
      assert.ok(input.includes(epsRuleLine()));
      assert.ok(xetexEpsInput('my paper.tex').endsWith('"my paper.tex"'));
      assert.doesNotMatch(input, /[\r\n]/);
    });
  });

  describe('which jobs carry it', () => {
    it('a converted .eps or .ps figure beside its source', () => {
      assert.equal(hasConvertedEps(['main.tex', 'fig.eps', 'fig-eps-converted-to.pdf']), true);
      assert.equal(hasConvertedEps(['figs/a.EPS', 'figs/a-EPS-converted-to.pdf']), true);
      assert.equal(hasConvertedEps(['a.eps.gz', 'a-eps.gz-converted-to.pdf']), true);
      assert.equal(hasConvertedEps(['a.ps.gz', 'a-ps.gz-converted-to.pdf']), true);
      assert.equal(hasConvertedEps(['a.ps.gz', 'a-eps.gz-converted-to.pdf']), false);
      assert.equal(hasConvertedEps(['p.ps', 'p-ps-converted-to.pdf']), true);
      assert.equal(hasConvertedEps(['main.tex', 'fig.eps']), false, 'no converted file');
      assert.equal(hasConvertedEps(['fig-eps-converted-to.pdf']), false, 'no source');
      assert.equal(hasConvertedEps(['fig.eps', 'other/fig-eps-converted-to.pdf']), false, 'another folder');
      assert.equal(hasConvertedEps(['fig.EPS', 'fig-eps-converted-to.pdf']), false, "the extension's case is part of the name");
      assert.equal(hasConvertedEps(['fig.svg', 'fig-svg-converted-to.pdf']), false);
      assert.equal(hasConvertedEps(['my fig é.eps', 'my fig é-eps-converted-to.pdf']), true);
    });

    it('only for XeLaTeX (xetexEpsRuleFor, the one place that decides)', () => {
      const pair = ['fig.eps', 'fig-eps-converted-to.pdf'];
      assert.equal(xetexEpsRuleFor('xelatex', pair), true);
      assert.equal(xetexEpsRuleFor('pdflatex', pair), false);
      assert.equal(xetexEpsRuleFor('xelatex', ['fig.eps']), false);
    });

    const project = {
      'main.tex': '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\includegraphics{fig.eps}\n\\end{document}\n',
      'fig.eps': '%!PS',
      'fig-eps-converted-to.pdf': '%PDF',
    };

    it('the pipeline sets it for a XeLaTeX job with a converted figure, never for pdfLaTeX or without one', async () => {
      const xe = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'xelatex' });
      assert.equal(xe.job.engine, 'xelatex');
      assert.equal(xe.job.xetexEpsRule, true);
      const pdf = await prepareCompile({ fs: memoryFs(project), mainRel: 'main.tex', engineSetting: 'pdflatex' });
      assert.equal(pdf.job.xetexEpsRule, undefined);
      const noEps = await prepareCompile({ fs: memoryFs({ 'main.tex': project['main.tex'].replace('fig.eps', 'fig.png'), 'fig.png': 'png' }), mainRel: 'main.tex', engineSetting: 'xelatex' });
      assert.equal(noEps.job.xetexEpsRule, undefined);
    });

    it("the pipeline also counts the figures the worker will write: an .eps with no PDF beside it is requested, and the rule set", async () => {
      const { 'fig-eps-converted-to.pdf': _gone, ...without } = project;
      void _gone;
      const xe = await prepareCompile({ fs: memoryFs(without), mainRel: 'main.tex', engineSetting: 'xelatex' });
      assert.deepEqual(xe.job.figures?.requests.map((r) => [r.source, r.outputs]), [['fig.eps', ['fig-eps-converted-to.pdf']]]);
      assert.equal(xe.job.xetexEpsRule, true);
      assert.equal(xe.job.files.some((f) => f.path === 'fig-eps-converted-to.pdf'), false, 'the output is no project file');
      const upper = await prepareCompile({ fs: memoryFs({ 'main.tex': project['main.tex'].replace('fig.eps', 'up.EPS'), 'up.EPS': '%!PS' }), mainRel: 'main.tex', engineSetting: 'xelatex' });
      assert.deepEqual(upper.job.figures?.requests.map((r) => r.outputs), [['up-EPS-converted-to.pdf']]);
      assert.equal(upper.job.xetexEpsRule, true);
      const ps = await prepareCompile({ fs: memoryFs({ 'main.tex': project['main.tex'].replace('fig.eps', 'pg.ps'), 'pg.ps': '%!PS' }), mainRel: 'main.tex', engineSetting: 'xelatex' });
      assert.deepEqual(ps.job.figures?.requests.map((r) => r.outputs), [['pg-ps-converted-to.pdf']], 'a .ps page is converted too');
      assert.equal(ps.job.xetexEpsRule, true);
      const psOnPdf = await prepareCompile({ fs: memoryFs({ 'main.tex': project['main.tex'].replace('fig.eps', 'pg.ps'), 'pg.ps': '%!PS' }), mainRel: 'main.tex', engineSetting: 'pdflatex' });
      assert.equal(psOnPdf.job.figures, undefined, 'on pdfLaTeX a .ps without an epstopdf rule is left to TeX');
      const pdf = await prepareCompile({ fs: memoryFs(without), mainRel: 'main.tex', engineSetting: 'pdflatex' });
      assert.equal(pdf.job.figures?.requests.length, 1);
      assert.equal(pdf.job.xetexEpsRule, undefined);
    });

    it("is one of the run's fields: an early run made with it serves no job without it, and the other way round", () => {
      const job: CompileJob = { id: 1, main: 'main.tex', files: [{ path: 'main.tex', data: enc(project['main.tex']) }], engine: 'xelatex', bibtex: 'never', maxPasses: 1, synctex: true, prepareNext: { early: true } };
      const withRule = { ...job, xetexEpsRule: true };
      assert.notEqual(runFields(withRule, undefined, 0), runFields(job, undefined, 0));
      assert.equal(runFields({ ...job, xetexEpsRule: false }, undefined, 0), runFields(job, undefined, 0));
      const key = earlyKey(withRule, 0, undefined, 0);
      assert.equal(matchProblem(key, withRule, undefined, 0), null);
      assert.match(matchProblem(key, job, undefined, 0) ?? '', /another engine/);
    });
  });
});
