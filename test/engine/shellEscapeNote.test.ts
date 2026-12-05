// epstopdf's "Shell escape feature is not enabled" note (docs/DESIGN.md#help-for-new-users): every pdfLaTeX
// document that loads graphicx with hyperref gets it, because the extension never runs outside programs. It matters
// only to an .eps figure, so it is left out when the project has no .eps file. An .eps figure the scan finds goes
// through the figure step instead (docs/DESIGN.md, "Figures"): epstopdf finds our converted PDF under its own name,
// so nothing is missing and the note is left out too. Without that list the note keeps its own help.
// The two fixtures in test/fixtures/shell-escape/ (CC0) go through the extension's own compile route: the
// pipeline, the engine service with its stubs, and the runner's withErrorHelp.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { withErrorHelp } from '../../src/extension/diagnostics/errorHelp';
import { diagnosticsFor, prepareCompile } from '../../src/extension/compile/pipeline';
import type { EngineService } from '../../src/extension/engine/engineService';
import { root } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';
import { markdownEngineService } from './markdownRoute';

describe("epstopdf's shell-escape note, on the engine", function () {
  this.timeout(600000);
  let service: EngineService;

  before(function () {
    const s = markdownEngineService();
    if (!s) {
      this.skip(); // needs node scripts/stage-engine.mjs --data after the build
    }
    service = s as EngineService;
  });

  after(async () => {
    await service?.stop();
  });

  /** The fixture's problems as TeX gives them, and as the Problems panel shows them. */
  async function problems(name: string) {
    const folder = path.join(root, 'test', 'fixtures', 'shell-escape', name);
    const prepared = await prepareCompile({ fs: nodeFs(folder), mainRel: 'main.tex', engineSetting: 'pdflatex' });
    const { result } = await service.compile(prepared.job);
    const raw = diagnosticsFor(result, prepared);
    return { raw, shown: withErrorHelp(raw, prepared.job.files.map((f) => f.path), prepared.figures?.found), result };
  }
  const note = (d: { message: string }) => /Shell escape feature is not enabled/.test(d.message);

  it('is left out for a document with no .eps file', async () => {
    const { raw, shown } = await problems('no-eps');
    assert.ok(raw.some(note), 'TeX no longer writes the note; this test proves nothing');
    assert.deepEqual(shown.filter(note), []);
  });

  it('with an .eps figure, the figure step converts it; the note is left out', async () => {
    const { raw, shown, result } = await problems('with-eps');
    assert.ok(raw.some(note), 'TeX no longer writes the note; this test proves nothing');
    assert.deepEqual(result.figures?.map((f) => [f.source, f.status]), [['figure.eps', 'converted']]);
    assert.match(result.log, /<figure-eps-converted-to\.pdf, id=\d+, 10\.0375pt x 10\.0375pt>/);
    assert.ok(!shown.some((d) => d.severity === 'error' || (d.severity === 'warning' && d.source === 'liveMd2Tex')), shown.map((d) => d.message).join(' | '));
    assert.deepEqual(shown.filter(note), []);
    // Without the list of figures the compile handles, the note keeps its own help.
    for (const d of withErrorHelp(raw, ['main.tex', 'figure.eps']).filter(note)) {
      assert.equal(d.help?.id, 'eps-needs-pdf-copy');
    }
  });
});
