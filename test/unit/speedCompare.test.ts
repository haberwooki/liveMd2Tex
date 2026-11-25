// The speed pass rule (test/speed/compare.ts; test/speed/README.md) on small made-up result files:
// a missing value must never pass, a clear gain must pass, and a slower guard row must fail.

import * as assert from 'node:assert/strict';
import { checkCpuMs } from '../../src/engine-host/engine/preamble';
import { calibration, exitCodeOf, GUARDS_MIN_PAIRS, holmGuards, isAA, isNoisy, judgePaired, judgeUnpaired, payBack, REMOVES_WORK_TIMERS, synctexByPathAndLine, type PairedOptions, type RemovesWork, type RemovesWorkTimer } from '../speed/compare';
import { option } from '../speed/common';
import { pdfTailOk, stepTotals, type Mode, type Run, type RunMachine, type Sample } from '../speed/samples';

const machine = (over: Partial<RunMachine> = {}): RunMachine => ({
  runtime: { node: '24.0.0', v8: '1', electron: '43.0.0' },
  hostArgs: [],
  env: {},
  data: 'the staged image (dist/data)',
  dataSha: 'image-1',
  engine: 'the staged engine (dist/engine)',
  engineSha: 'engine-1',
  ab: '{}',
  abHost: null,
  abData: null,
  pauseMs: 1000,
  start: { cpuPct: 5, freeMemMB: 8000, reported: { wslLoad: 0.2, windowsCpuPct: 5, power: 'mains' } },
  power: { readings: [{ at: '2026-11-01T00:00:00Z', status: 2 }, { at: '2026-11-01T00:00:30Z', status: 2 }] },
  ...over,
});

function sample(doc: string, rep: number, variant: 'A' | 'B' | undefined, ms: number, cpu: number | null, over: Partial<Sample> = {}): Sample {
  return {
    doc,
    mode: 'quick',
    rep,
    ...(variant ? { variant } : {}),
    attempt: 0,
    convertMs: null,
    collectMs: 1,
    serviceMs: ms,
    hostTotalMs: ms,
    ipcMs: 0,
    engineStartMs: 0,
    hiddenWaitMs: 0,
    prepInstantiateMs: 0,
    prepMountMs: 0,
    mountProjectMs: 0,
    tools: {},
    callMainMs: ms,
    callMainCpuMs: cpu,
    jobCpuMs: cpu,
    restoreMs: 0,
    lz4DecodeMs: 0,
    lz4ReadMs: 0,
    lz4Bytes: 0,
    lz4Chunks: 0,
    fsMs: 0,
    lookups: 0,
    lookupMisses: 0,
    opens: 0,
    openMisses: 0,
    t1cFiles: 0,
    t1cMs: 0,
    resultMs: 0,
    passes: 1,
    heapMB: 64,
    pdfBytes: 1000,
    pages: 2,
    errors: 0,
    pdfSha: 'pdf',
    auxSha: 'aux',
    problemsSha: 'problems',
    synctexSha: 'synctex',
    cpuBusyPct: 10,
    freeMemMB: 8000,
    ...over,
  };
}

/**
 * A paired run: per row, B's time as a share of A's in each pair (A takes 100 ms, CPU 90 % of wall). `b` changes
 * B's sample in every pair (a missing CPU time, no PDF).
 */
function pairedRun(rows: Record<string, number[]>, over: Partial<RunMachine> = {}, b: Partial<Sample> = {}): Run {
  const samples: Sample[] = [];
  for (const [doc, ratios] of Object.entries(rows)) {
    ratios.forEach((r, rep) => {
      samples.push(sample(doc, rep, 'A', 100, 90));
      samples.push(sample(doc, rep, 'B', Math.round(100 * r), Math.round(90 * r), b));
    });
  }
  return { label: 'run', machine: machine(over), samples, hostStarts: [] };
}

/** An A/A calibration: each pair's B differs from A by 4 or 6 %, either way. */
const aa = (docs: string[], over: Partial<RunMachine> = {}): Run =>
  pairedRun(Object.fromEntries(docs.map((d) => [d, [1.04, 0.96, 1.06, 0.94, 1.04, 0.96, 1.06, 0.94, 1.04, 0.96]])), over);

const ten = (r: number) => Array.from({ length: 10 }, () => r);
const opts = (over: Partial<PairedOptions> = {}): PairedOptions => ({ aim: ['article:quick'], band: aa(['article', 'bib']), minPairs: 8, useCpu: true, outputsMayDiffer: false, ...over });
const failsWith = (v: { pass: boolean; failures: string[] }, re: RegExp) => {
  assert.equal(v.pass, false, 'expected FAIL');
  assert.ok(v.failures.some((f) => re.test(f)), `no failure matching ${re}: ${v.failures.join(' | ')}`);
};

describe('speed pass rule (compare.ts)', () => {
  it('passes a clear gain with the same outputs, and keeps the other rows as guards', () => {
    const v = judgePaired(pairedRun({ article: ten(0.8), bib: [1.02, 0.98, 1.02, 0.98, 1.02, 0.98, 1.02, 0.98, 1.02, 0.98] }), opts());
    assert.equal(v.pass, true, v.failures.join(' | '));
    assert.ok(v.lines.some((l) => l.startsWith('| article:quick | yes |') && l.endsWith('| faster |')));
    assert.ok(v.lines.some((l) => l.startsWith('| bib:quick |') && l.endsWith('| same |')));
  });

  it('fails a missing CPU time on side B, which once read as -100 %', () => {
    // The shape a host without the probe writes: jobCpuMs and callMainCpuMs null in the file.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { jobCpuMs: null, callMainCpuMs: null }), opts()), /CPU time missing in 10 of 10/);
    // --no-cpu lifts only that check.
    assert.equal(judgePaired(pairedRun({ article: ten(0.8) }, {}, { jobCpuMs: null }), opts({ useCpu: false })).pass, true);
  });

  it('fails a calibration without CPU times (a band that is not a number)', () => {
    const band = aa(['article']);
    for (const s of band.samples) {
      s.jobCpuMs = null;
    }
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band })), /no CPU times/);
  });

  it('fails a B without a PDF, with another page count or with more errors, even when outputs may differ', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.3) }, {}, { pdfSha: null, pages: null, errors: 3 }), opts({ outputsMayDiffer: true })), /no PDF on side B/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pages: 3, pdfSha: 'other' }), opts({ outputsMayDiffer: true })), /pages 2 -> 3/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { errors: 1 }), opts({ outputsMayDiffer: true })), /errors 0 -> 1/);
    // Other bytes with the same pages and errors pass only with the flag.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pdfSha: 'other' }), opts()), /outputs differ/);
    assert.equal(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pdfSha: 'other' }), opts({ outputsMayDiffer: true })).pass, true);
  });

  it('fails a pair whose PDF has no proper end, and takes a sample without the field', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pdfTail: false }), opts({ outputsMayDiffer: true })), /no %%EOF or startxref at its end on side B/);
    assert.equal(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pdfTail: true }), opts({ outputsMayDiffer: true })).pass, true);
    // Side A false, and both sides false, under the default rule: the hashes agree, so only the tail fails the pair.
    const sideA = pairedRun({ article: ten(0.8) });
    sideA.samples.filter((s) => s.variant === 'A').forEach((s) => (s.pdfTail = false));
    failsWith(judgePaired(sideA, opts()), /a side broken in 10 of 10 pairs \(the PDF has no %%EOF or startxref at its end on side A\)/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { pdfTail: false }), opts()), /a side broken/);
    const both = pairedRun({ article: ten(0.8) }, {}, { pdfTail: false });
    both.samples.forEach((s) => (s.pdfTail = false));
    failsWith(judgePaired(both, opts()), /on side A and B/);
    // Result files made before the check have no field: no finding.
    assert.equal(judgePaired(pairedRun({ article: ten(0.8) }), opts()).pass, true);
  });

  it('refuses a paired run without --aim, and a --min-pairs that is not a number', () => {
    assert.match(judgePaired(pairedRun({ article: ten(0.8) }), opts({ aim: [] })).error ?? '', /needs --aim/);
    assert.match(judgePaired(pairedRun({ article: ten(0.8) }), opts({ minPairs: NaN })).error ?? '', /--min-pairs/);
  });

  it('fails an aimed row that the run does not have', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ aim: ['article:quick', 'nosuchdoc:quick'] })), /nosuchdoc:quick: aimed, but the run has no pairs/);
  });

  it('fails an aimed row with too few pairs, an odd number, or no clear majority', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8).slice(0, 6) }), opts()), /6 pairs: at least 8/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8).slice(0, 9) }), opts()), /9 pairs: at least 8, an even number/);
    failsWith(judgePaired(pairedRun({ article: [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 1.1, 1.1, 1.1] }), opts()), /B faster in 7 of 10/);
  });

  it('fails a guard row past 3 times its band, whatever its sign test', () => {
    // B slower by 40 % in 7 of 10 pairs: the sign test alone (p 0.17) would let it through, but 40 % is past 3 times
    // its 3.8 % band.
    const v = judgePaired(pairedRun({ article: ten(0.8), bib: [1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 0.95, 0.95, 0.95] }), opts());
    failsWith(v, /bib:quick: slower: wall \+40 % past 3\.8 % .*past 3 times its band, 11\.4 %/);
  });

  it('fails a run that started busy, and a row with more than half its pairs noisy', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { start: { cpuPct: 70, freeMemMB: 8000 } }), opts()), /started busy or cannot show its start \(machine CPU 70 %/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { start: { cpuPct: 5, freeMemMB: 8000, reported: { wslLoad: 1.4 } } }), opts()), /WSL load 1.4/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { noisy: true }), opts()), /10 of 10 pairs noisy/);
  });

  it('refuses a calibration that does not fit the run', () => {
    // Not A/A: B had a switch.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { ab: '{"restore":"upper"}' }) })), /not an A\/A run/);
    // One host for a run of two hosts.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { ab: null, abHost: ['--jitless'] }), opts({ band: aa(['article']) })), /pairs in one host, the run in two hosts/);
    // Another runtime.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { runtime: { node: '22.0.0', v8: '1', electron: null } }) })), /another runtime/);
    // More than half its pairs noisy.
    const noisy = aa(['article']);
    for (const s of noisy.samples) {
      s.noisy = true;
    }
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: noisy })), /more than half its pairs noisy/);
  });

  it('names a row that falls back to d = 10 %', () => {
    const v = judgePaired(pairedRun({ article: ten(0.8), bib: ten(1) }), opts({ band: aa(['article']) }));
    assert.ok(v.lines.includes('note: bib:quick has no row in the calibration; d = 10 %'));
  });

  it('compares the outputs of set-aside tries too', () => {
    const run = pairedRun({ article: ten(0.8) });
    run.samples.push(sample('article', 0, 'A', 300, 270, { discarded: true, attempt: 0 }), sample('article', 0, 'B', 240, 216, { discarded: true, attempt: 0, synctexSha: 'other' }));
    for (const s of run.samples.filter((x) => x.rep === 0 && !x.discarded)) {
      s.attempt = 1;
    }
    failsWith(judgePaired(run, opts()), /try 0 of pair 0 \(set aside\): outputs differ/);
  });

  it('treats two engine folders with the same WebAssembly as A/A, and other WebAssembly as not', () => {
    const two = { ab: null, abHost: null, engine: 'oz-1', engineSha: 'aaa', abEngine: 'oz-2' };
    assert.equal(isAA(aa(['article'], { ...two, abEngineSha: 'aaa' })), true);
    assert.equal(isAA(aa(['article'], { ...two, abEngineSha: 'bbb' })), false);
    assert.equal(isAA(aa(['article'], { ab: null, abHost: [] })), true);
  });

  it('gives d per row from a calibration, and no CPU d when CPU times are missing', () => {
    // |B - A| / A is 4 % in six pairs and 6 % in four: the median is 4 %.
    const c = calibration(aa(['article']));
    assert.equal(c.get('article:quick')?.wall, 4);
    assert.equal(c.get('article:quick')?.n, 10);
    const band = aa(['article']);
    band.samples[1].jobCpuMs = null;
    assert.ok(Number.isNaN(calibration(band).get('article:quick')?.cpu));
  });

  it('refuses a calibration that started busy, has fewer than 10 pairs in a row, or leans', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { start: { cpuPct: 90, freeMemMB: 8000, reported: { wslLoad: 5 } } }) })), /calibration run started busy.*WSL load 5/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: pairedRun({ article: [1.02, 0.98] }) })), /row article:quick has 2 pairs, fewer than 10/);
    // An A/A row whose B is slower in 10 of 10 pairs: a host or order effect, which |B - A| alone would hide.
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: pairedRun({ article: ten(1.03) }) })), /row article:quick leans: B slower in 10 of 10/);
  });

  it('refuses a calibration made on another image, engine or host flags than the run, or without their hashes', () => {
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { dataSha: 'image-2' }) })), /another image than the run's A side/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { engineSha: 'engine-2' }) })), /another engine than the run's A side/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { hostArgs: ['--no-liftoff'] }) })), /other host flags \(--no-liftoff\)/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { engineSha: undefined }) })), /does not record its engine and image hashes/);
  });

  it('treats two image folders as one image only when their index files have the same hash', () => {
    const two = { ab: null, abHost: null, data: 'oz', dataSha: 'image-1', abData: 'o2' };
    assert.equal(isAA(aa(['article'], { ...two, abDataSha: 'image-1' })), true);
    assert.equal(isAA(aa(['article'], { ...two, abDataSha: 'image-2' })), false);
    // The same folder name is not enough.
    assert.equal(isAA(aa(['article'], { ...two, abData: 'oz', abDataSha: undefined })), false);
  });

  it('fails a run with no WSL load reported, unless --no-wsl says the machine has none', () => {
    const run = pairedRun({ article: ten(0.8) }, { start: { cpuPct: 5, freeMemMB: 8000, reported: { windowsCpuPct: 5 } } });
    const band = aa(['article', 'bib'], { start: { cpuPct: 5, freeMemMB: 8000 } });
    failsWith(judgePaired(run, opts({ band })), /WSL load not reported/);
    assert.equal(judgePaired(run, opts({ band, noWsl: true })).pass, true);
  });

  it('marks a pair noisy by its own CPU and free memory, whatever thresholds bench was given', () => {
    const run = pairedRun({ article: ten(0.8) }, {}, { cpuBusyPct: 60 });
    assert.equal(isNoisy({ doc: 'article', mode: 'quick', rep: 0, a: run.samples[0], b: run.samples[1] }), true);
    failsWith(judgePaired(run, opts()), /10 of 10 pairs noisy/);
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, {}, { freeMemMB: 400 }), opts()), /10 of 10 pairs noisy/);
  });

  it('fails a two-host row whose hosts started in one order only', () => {
    const two = { ab: null, abHost: ['--no-liftoff'] };
    const restart = (beforeRep: number, first: 'A' | 'B') => ({ doc: 'article', mode: 'quick', beforeRep, order: first === 'A' ? (['A', 'B'] as const).slice() : (['B', 'A'] as const).slice(), ms: [300, 300] });
    // A two-host calibration needs 4 restart blocks in a row.
    const band = { ...aa(['article'], { ab: null, abHost: [] }), hostRestarts: [restart(0, 'A'), restart(3, 'B'), restart(5, 'A'), restart(8, 'B')] };
    const oneOrder = { ...pairedRun({ article: ten(0.8) }, two), hostRestarts: [restart(0, 'A'), restart(2, 'A')] };
    failsWith(judgePaired(oneOrder, opts({ band })), /article:quick: the hosts started in one order only/);
    const both = { ...pairedRun({ article: ten(0.8) }, two), hostRestarts: [restart(0, 'A'), restart(2, 'B')] };
    assert.equal(judgePaired(both, opts({ band })).pass, true, judgePaired(both, opts({ band })).failures.join(' | '));
    failsWith(judgePaired(pairedRun({ article: ten(0.8) }, two), opts({ band })), /does not record the hosts' start order/);
  });

  describe('blocks, ties, the lean over many rows, start memory and power', () => {
    const sixteen = (r: number) => Array.from({ length: 16 }, () => r);
    const restartsOf = (doc: string, every: number, n: number) =>
      Array.from({ length: n / every }, (_, i) => ({ doc, mode: 'quick', beforeRep: i * every, order: (i % 2 === 0 ? ['A', 'B'] : ['B', 'A']) as ('A' | 'B')[], ms: [300, 300] }));
    const twoHosts = { ab: null, abHost: [] as string[] };

    it('counts a tie as neither faster nor slower: 8 faster, 1 tie and 1 slower is a clear majority', () => {
      // The old count took the tie as "not faster": 8 of 10, p 0.055, which failed.
      const v = judgePaired(pairedRun({ article: [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 1, 1.1] }), opts());
      assert.equal(v.pass, true, v.failures.join(' | '));
      assert.ok(v.lines.some((l) => l.startsWith('| article:quick | yes | 10 (0) | 8 of 9 (1 tied) |')), v.lines.join('\n'));
      failsWith(judgePaired(pairedRun({ article: [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 1, 1.1, 1.1] }), opts()), /B faster in 7 of 9 untied pairs, 1 tie/);
    });

    it('does not count a calibration\'s ties as a lean: 4 faster, 11 slower and 1 tie is not one', () => {
      const ratios = [0.96, 0.96, 0.96, 0.96, 1, ...Array.from({ length: 11 }, () => 1.04)];
      const band = pairedRun({ article: ratios });
      assert.equal(calibration(band).get('article:quick')?.ties, 1);
      assert.equal(judgePaired(pairedRun({ article: sixteen(0.8) }), opts({ band })).pass, true);
      // 13 of 16 with no tie leans for a single row (two-sided p 0.021).
      failsWith(judgePaired(pairedRun({ article: sixteen(0.8) }), opts({ band: pairedRun({ article: [0.96, 0.96, 0.96, ...Array.from({ length: 13 }, () => 1.04)] }) })), /row article:quick leans: B slower in 13 of 16 untied pairs/);
    });

    it('corrects the lean check for the number of rows (Holm): 13 of 16 in one row of ten is not a lean, 16 of 16 is', () => {
      const docs = ['article', 'bib', 'beamer', 'long', 'md', 'xefonts', 'd7', 'd8', 'd9', 'd10'];
      const even = [1.04, 0.96, 1.04, 0.96, 1.04, 0.96, 1.04, 0.96, 1.04, 0.96, 1.04, 0.96, 1.04, 0.96, 1.04, 0.96];
      const band = (lean: number[]) => pairedRun(Object.fromEntries(docs.map((d) => [d, d === 'bib' ? lean : even])));
      const run = pairedRun(Object.fromEntries(docs.map((d) => [d, d === 'article' ? sixteen(0.8) : sixteen(1)])));
      const v = judgePaired(run, opts({ band: band([0.96, 0.96, 0.96, ...Array.from({ length: 13 }, () => 1.04)]) }));
      assert.ok(!v.failures.some((f) => /leans/.test(f)), v.failures.join(' | '));
      failsWith(judgePaired(run, opts({ band: band(sixteen(1.04)) })), /row bib:quick leans: B slower in 16 of 16 untied pairs .*Holm's limit 0\.0100 over 10 rows/);
    });

    it('shows each restart block and widens a two-host band to cover the calibration\'s block spread', () => {
      // Calibration blocks of +3, -3, +2 and -2 %: d = 2.5 % gives 3 x 2.5 / 4 = 1.9 % for the pairs, and d_block =
      // 2.5 % gives 3 x 2.5 / 2 = 3.8 % for the 4 blocks; the wider one is the band.
      const calRatios = [...[1.03, 1.03, 1.03, 1.03], ...[0.97, 0.97, 0.97, 0.97], ...[1.02, 1.02, 1.02, 1.02], ...[0.98, 0.98, 0.98, 0.98]];
      const band = { ...pairedRun({ article: calRatios }, twoHosts), hostRestarts: restartsOf('article', 4, 16) };
      const c = calibration(band).get('article:quick');
      assert.deepEqual(c?.blocks, [3, -3, 2, -2]);
      assert.equal(c?.blockWall, 2.5);
      const run = { ...pairedRun({ article: sixteen(0.97) }, { ab: null, abHost: ['--no-liftoff'] }), hostRestarts: restartsOf('article', 4, 16) };
      const v = judgePaired(run, opts({ band }));
      failsWith(v, /article:quick: wall -3 % is not below -3\.8 %/);
      assert.ok(v.lines.some((l) => l.includes('| 4: -3, -3, -3, -3 % |')), v.lines.join('\n'));
      // The CPU band takes the block term too. The helper rounds CPU times (90 x 1.03 = 93), so the CPU blocks are
      // +3.3, -3.3, +2.2 and -2.2 %: d_block 2.8 %, a band of 3 x 2.78 / 2 = 4.2 %.
      assert.equal(c?.blockCpu, 2.8);
      assert.ok(v.lines.some((l) => l.startsWith('| article:quick |') && l.includes('| 3.8 % / 4.2 % |')), v.lines.join('\n'));
      // A one-host run keeps the pair band.
      const oneHost = judgePaired(pairedRun({ article: sixteen(0.97) }), opts({ band: pairedRun({ article: calRatios }) }));
      assert.equal(oneHost.pass, true, oneHost.failures.join(' | '));
    });

    it('refuses a two-host calibration row with fewer than 4 restart blocks, and counts each fresh pair as a block', () => {
      const band = { ...aa(['article'], twoHosts), hostRestarts: restartsOf('article', 8, 16).slice(0, 2) };
      const run = { ...pairedRun({ article: ten(0.8) }, { ab: null, abHost: ['--no-liftoff'] }), hostRestarts: [...restartsOf('article', 5, 10)] };
      failsWith(judgePaired(run, opts({ band })), /row article:quick has 2 restart blocks, fewer than 4/);
      const fresh = pairedRun({ article: ten(1) }, twoHosts);
      for (const s of fresh.samples) {
        s.mode = 'fresh';
      }
      assert.equal(calibration(fresh).get('article:fresh')?.blocks.length, 10);
    });

    it('fails a run or a calibration that started with less than 3,000 MB free', () => {
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { start: { cpuPct: 5, freeMemMB: 1300, reported: { wslLoad: 0, windowsCpuPct: 5 } } }), opts()), /1300 MB free at the start, under 3000/);
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { start: { cpuPct: 5, freeMemMB: 2000, reported: { wslLoad: 0 } } }) })), /calibration run started busy .*2000 MB free/);
    });

    it('reads the power record: a reading off mains or no record fails, --no-power accepts none, no battery passes', () => {
      const at = (s: number, status: number | null) => ({ at: `2026-11-01T00:00:${String(s).padStart(2, '0')}Z`, status });
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { power: { readings: [at(0, 2), at(30, 1), at(40, 2)] } }), opts()), /the run: it left mains: 1 of 3 power readings/);
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { power: { readings: [at(0, 2)] } }), opts()), /1 power reading, not one at the start and one at the end/);
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { power: undefined }), opts()), /records no power readings/);
      assert.equal(judgePaired(pairedRun({ article: ten(0.8) }, { power: undefined }), opts({ noPower: true, band: aa(['article', 'bib'], { power: undefined }) })).pass, true);
      assert.equal(judgePaired(pairedRun({ article: ten(0.8) }, { power: { readings: [at(0, null), at(30, null)] } }), opts()).pass, true);
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { start: { cpuPct: 5, freeMemMB: 8000, reported: { wslLoad: 0, power: 'battery' } } }), opts()), /reported power "battery" at the start/);
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }), opts({ band: aa(['article'], { power: { readings: [at(0, 2), at(30, 1)] } }) })), /the calibration run: it left mains/);
    });

    it('fails a power record with a gap of more than 90 s: a watcher that died in the middle', () => {
      const at = (s: number) => ({ at: new Date(Date.UTC(2026, 10, 1, 0, 0, s)).toISOString(), status: 2 });
      const timed = (readings: { at: string; status: number }[]) => ({
        ...pairedRun({ article: ten(0.8) }, { power: { readings } }),
        started: new Date(Date.UTC(2026, 10, 1, 0, 0, 0)).toISOString(),
        finished: new Date(Date.UTC(2026, 10, 1, 0, 3, 0)).toISOString(),
      });
      // Readings at 0, 30 and 180 s: 150 s with none.
      failsWith(judgePaired(timed([at(0), at(30), at(180)]), opts()), /power readings have a gap of 150 s/);
      // Every 30 s through to the end passes.
      const steady = timed([0, 30, 60, 90, 120, 150, 180].map((s) => at(s)));
      assert.equal(judgePaired(steady, opts()).pass, true, judgePaired(steady, opts()).failures.join(' | '));
    });

    it('refuses --no-power for a run made on Windows, and names every lifted check in the report', () => {
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, { power: undefined, platform: 'win32 10.0.26300' }), opts({ noPower: true })), /--no-power is for a system without the power watcher, and this run ran on Windows/);
      const linux = { power: { readings: [], noWatcher: 'no power watcher on linux' }, platform: 'linux 6.1' };
      failsWith(judgePaired(pairedRun({ article: ten(0.8) }, linux), opts({ band: aa(['article', 'bib'], linux) })), /records no power readings \(no power watcher on linux/);
      const v = judgePaired(pairedRun({ article: ten(0.8) }, linux), opts({ band: aa(['article', 'bib'], linux), noPower: true, noWsl: true, useCpu: false, outputsMayDiffer: true }));
      assert.equal(v.pass, true, v.failures.join(' | '));
      for (const flag of ['--no-power', '--no-wsl', '--no-cpu', '--outputs-may-differ']) {
        assert.ok(v.lines.some((l) => l.startsWith(`lifted: ${flag}:`)), `no line names ${flag}`);
      }
      assert.ok(!judgePaired(pairedRun({ article: ten(0.8) }), opts()).lines.some((l) => l.startsWith('lifted:')));
    });

    it('refuses a two-host calibration that restarted its hosts at another interval than the run', () => {
      const band = { ...pairedRun({ article: sixteen(1.02).map((r, i) => (i % 2 ? r : 0.98)) }, { ...twoHosts, restartEvery: 8 }), hostRestarts: restartsOf('article', 4, 16) };
      const run = { ...pairedRun({ article: sixteen(0.8) }, { ab: null, abHost: ['--no-liftoff'], restartEvery: 4 }), hostRestarts: restartsOf('article', 4, 16) };
      failsWith(judgePaired(run, opts({ band })), /restarted its hosts every 8 pairs and the run every 4/);
    });

    it('applies Holm step by step: after the first row, the next is held to 0.10 / 9, and the walk stops at the first row that is not clear', () => {
      const docs = ['article', 'bib', 'beamer', 'long', 'md', 'xefonts', 'd7', 'd8', 'd9', 'd10'];
      const even = Array.from({ length: 16 }, (_, i) => (i % 2 ? 1.04 : 0.96));
      // bib: 16 of 16 slower (p 0.00003); long: 15 of 16 (p 0.0005 < 0.0111); beamer: 13 of 16 (p 0.021 > 0.0125).
      const lean: Record<string, number[]> = {
        bib: sixteen(1.04),
        long: [0.96, ...Array.from({ length: 15 }, () => 1.04)],
        beamer: [0.96, 0.96, 0.96, ...Array.from({ length: 13 }, () => 1.04)],
      };
      const band = pairedRun(Object.fromEntries(docs.map((d) => [d, lean[d] ?? even])));
      const run = pairedRun(Object.fromEntries(docs.map((d) => [d, d === 'article' ? sixteen(0.8) : sixteen(1)])));
      const v = judgePaired(run, opts({ band }));
      failsWith(v, /row bib:quick leans/);
      failsWith(v, /row long:quick leans: .*Holm's limit 0\.0111 over 10 rows/);
      assert.ok(!v.failures.some((f) => /row beamer:quick leans/.test(f)), v.failures.join(' | '));
    });
  });

  it('reports each guard row\'s band as the slowdown that would pass unseen, and 3 times its band', () => {
    const v = judgePaired(pairedRun({ article: ten(0.8), bib: ten(1) }), opts());
    // d = 4 % in the calibration, 10 pairs: 3 x 4 / sqrt(10) = 3.8 %, and 3 times that 11.4 %.
    assert.ok(v.lines.some((l) => l.startsWith('| bib:quick |') && l.includes('| 3.8 % / 11.4 % |')), v.lines.join('\n'));
  });

  describe('guard rows judged as one family (Holm, and 3 times the band)', () => {
    const sixteen = (r: number) => Array.from({ length: 16 }, () => r);
    const aaSixteen = Array.from({ length: 16 }, (_, i) => [1.04, 0.96, 1.06, 0.94][i % 4]);
    /** B slower in `k` of 16 pairs by 5 % (past the 3.75 % band of d = 5 %, not past 3 times it), faster by 3 % in the rest. */
    const slowerIn = (k: number) => [...Array.from({ length: 16 - k }, () => 0.97), ...Array.from({ length: k }, () => 1.05)];
    const guardDocs = Array.from({ length: 12 }, (_, i) => `g${i + 1}`);
    const band = pairedRun(Object.fromEntries(['article', ...guardDocs].map((d) => [d, aaSixteen])));
    const run = (guardRows: Record<string, number[]>) => pairedRun({ article: sixteen(0.8), ...Object.fromEntries(guardDocs.map((d) => [d, guardRows[d] ?? sixteen(1)])) });

    it('passes 12 guard rows that are each a little past their band with B slower in 12 of 16 pairs (p 0.038): no longer 12 failures', () => {
      const v = judgePaired(run(Object.fromEntries(guardDocs.map((d) => [d, slowerIn(12)]))), opts({ band }));
      assert.equal(v.pass, true, v.failures.join(' | '));
      assert.ok(v.lines.some((l) => l.startsWith('| g1:quick |') && l.includes('| 0.038 (') && l.includes('| 5 % |')), v.lines.join('\n'));
    });

    it('fails one row of 12 with B slower in 16 of 16 and past its band (p 0.00002 against 0.0083)', () => {
      const v = judgePaired(run({ ...Object.fromEntries(guardDocs.map((d) => [d, slowerIn(12)])), g5: sixteen(1.05) }), opts({ band }));
      failsWith(v, /g5:quick: slower: wall \+5 % past 3\.8 % \(B slower in 16 of 16 untied pairs, p 0\.0000, Holm's limit 0\.0083 over 12 guard rows\)/);
      assert.equal(v.failures.length, 1, v.failures.join(' | '));
    });

    it("walks Holm's steps: 16 of 16 and 15 of 16 fail (the second against 0.10 / 11), 13 of 16 does not, and the walk stops there", () => {
      // g1: 16 of 16 (p 0.00002) against 0.10 / 12; g2: 15 of 16 (p 0.0003) against 0.10 / 11; g3: 13 of 16 (p 0.0106)
      // against 0.10 / 10. The other nine rows are all ties (p 1).
      const w = judgePaired(run({ g1: sixteen(1.05), g2: slowerIn(15), g3: slowerIn(13) }), opts({ band }));
      failsWith(w, /g1:quick: slower: .*Holm's limit 0\.0083 over 12/);
      failsWith(w, /g2:quick: slower: .*Holm's limit 0\.0091 over 12/);
      // 13 of 16: p 0.0106 against 0.10 / 10 = 0.0100, not clear: the walk stops, and the row passes inside 3 bands.
      assert.ok(!w.failures.some((f) => f.startsWith('g3:quick')), w.failures.join(' | '));
      assert.equal(w.failures.length, 2, w.failures.join(' | '));
    });

    it('passes a row past its band whose sign test is not clear, even with its CPU past its band: CPU time is no witness', () => {
      // 9 of 16 slower by 6 %, 7 faster by 1 %: the wall median is +6 % (past 3.75 %, not past 11.25 %), and so is CPU.
      const mixed = [...Array.from({ length: 7 }, () => 0.99), ...Array.from({ length: 9 }, () => 1.06)];
      const v = judgePaired(run({ g1: mixed }), opts({ band }));
      assert.equal(v.pass, true, v.failures.join(' | '));
      assert.ok(v.lines.some((l) => l.startsWith('| g1:quick |') && l.includes('| 6 % | 5.6 % |') && l.endsWith('| same |')), v.lines.join('\n'));
    });

    it('--no-cpu no longer changes rule 4: the same row passes with it (it once failed on the wall median alone)', () => {
      const mixed = [...Array.from({ length: 7 }, () => 0.99), ...Array.from({ length: 9 }, () => 1.06)];
      const v = judgePaired(run({ g1: mixed }), opts({ band, useCpu: false }));
      assert.equal(v.pass, true, v.failures.join(' | '));
    });

    it('puts every row of a --guards run in the family, and keeps aimed rows out of it', () => {
      const guardsRun = pairedRun(Object.fromEntries(guardDocs.slice(0, 3).map((d) => [d, sixteen(1)])));
      const g = judgePaired(guardsRun, opts({ aim: [], band, guards: true }));
      assert.equal(g.pass, true, g.failures.join(' | '));
      assert.ok(g.lines.some((l) => l.startsWith("Guard rows: Holm's correction over 3 rows at 0.10 for the family")), g.lines.join('\n'));
      // An aimed run: the aimed row's p takes no Holm rank and its cell shows no limit; the 12 guard rows make the family.
      const a = judgePaired(run({}), opts({ band }));
      assert.ok(a.lines.some((l) => l.startsWith("Guard rows: Holm's correction over 12 rows")), a.lines.join('\n'));
      const aimedLine = a.lines.find((l) => l.startsWith('| article:quick | yes |')) ?? '';
      assert.ok(aimedLine.includes('| 0.000 | 1.000 | -20 % |'), aimedLine);
    });

    it("prints the family line with its number of rows, and each guard row's Holm limit in its p (B slower) cell", () => {
      const v = judgePaired(pairedRun({ article: sixteen(0.8), g1: sixteen(1), g2: sixteen(1) }), opts({ band }));
      assert.ok(v.lines.includes("Guard rows: Holm's correction over 2 rows at 0.10 for the family; a guard row also fails past 3 times its band. CPU time is reported, not a witness."), v.lines.join('\n'));
      // Both p are 1 (all ties): sorted in their order, held to 0.10 / 2 and 0.10 / 1.
      assert.ok(v.lines.some((l) => l.startsWith('| g1:quick |') && l.includes('| 1.000 (0.0500) |') && l.includes('| 3.8 % / 11.3 % |')), v.lines.join('\n'));
      assert.ok(v.lines.some((l) => l.startsWith('| g2:quick |') && l.includes('| 1.000 (0.1000) |')), v.lines.join('\n'));
    });

    it('holmGuards on its own: no rows, one row, ties of p, and a p that is not a number', () => {
      assert.equal(holmGuards(new Map()).size, 0);
      assert.deepEqual(holmGuards(new Map([['a', 0.1]])).get('a'), { limit: 0.1, clear: true });
      assert.deepEqual(holmGuards(new Map([['a', 0.11]])).get('a'), { limit: 0.1, clear: false });
      // Two tied at 0.04: 0.04 against 0.05, then against 0.10: both clear. Three tied at 0.04: the first is held to
      // 0.0333 and the walk stops at once.
      const two = holmGuards(new Map([['a', 0.04], ['b', 0.04]]));
      assert.deepEqual([two.get('a'), two.get('b')], [{ limit: 0.05, clear: true }, { limit: 0.1, clear: true }]);
      const three = holmGuards(new Map([['a', 0.04], ['b', 0.04], ['c', 0.04]]));
      assert.deepEqual([...three.values()].map((h) => h.clear), [false, false, false]);
      // A p that is not a number is never clear, and every row after it is not either.
      const nan = holmGuards(new Map([['a', 0.001], ['b', NaN]]));
      assert.deepEqual([nan.get('a')?.clear, nan.get('b')?.clear], [true, false]);
    });
  });

  describe('guard rows only (--guards)', () => {
    const sixteen = (r: number) => Array.from({ length: 16 }, () => r);
    const aaSixteen = Array.from({ length: 16 }, (_, i) => [1.04, 0.96, 1.06, 0.94][i % 4]);
    const band = pairedRun({ article: aaSixteen, bib: aaSixteen });
    const guards = (over: Partial<PairedOptions> = {}): PairedOptions => opts({ aim: [], band, guards: true, ...over });
    const restartsOf = (doc: string, every: number, n: number) =>
      Array.from({ length: n / every }, (_, i) => ({ doc, mode: 'quick', beforeRep: i * every, order: (i % 2 === 0 ? ['A', 'B'] : ['B', 'A']) as ('A' | 'B')[], ms: [300, 300] }));

    it('passes rows that are not slower, and a faster row as a guard, and claims no gain', () => {
      const v = judgePaired(pairedRun({ article: sixteen(0.8), bib: sixteen(1) }), guards());
      assert.equal(v.pass, true, v.failures.join(' | '));
      assert.equal(v.lines[v.lines.length - 1], 'PASS (guards only: no gain is claimed)');
      assert.ok(v.lines.some((l) => l.includes('guard rows only')));
      // Every row prints its "unseen below" and "caught above" bands; none is aimed. d = 5 % over 16 pairs: 3 x 5 / 4
      // = 3.8 %, and 3 times that 11.3 %.
      assert.ok(v.lines.some((l) => l.startsWith('| article:quick |  |') && l.endsWith('| same |')), v.lines.join('\n'));
      assert.ok(v.lines.some((l) => l.startsWith('| bib:quick |  |') && l.includes('| 3.8 % / 11.3 % |')), v.lines.join('\n'));
    });

    it('fails a slower row', () => {
      failsWith(judgePaired(pairedRun({ article: sixteen(1.2), bib: sixteen(1) }), guards()), /article:quick: slower: wall \+20 % past 3\.8 %/);
    });

    it('refuses --aim, --removes-work and a run without --band beside --guards', () => {
      const run = pairedRun({ article: sixteen(1) });
      assert.match(judgePaired(run, guards({ aim: ['article:quick'] })).error ?? '', /--guards has no aimed row/);
      assert.match(judgePaired(run, guards({ removesWork: { timer: 'restoreMs', rows: [] } })).error ?? '', /two routes/);
      assert.match(judgePaired(run, guards({ band: null })).error ?? '', /--guards needs a calibration/);
    });

    it('gives no row the 10 % default: a row the calibration lacks fails', () => {
      const v = judgePaired(pairedRun({ article: sixteen(1), long: sixteen(1) }), guards());
      failsWith(v, /long:quick: the calibration has no row for it \(--guards takes no default band\)/);
      assert.ok(!v.lines.some((l) => /d = 10 %/.test(l)));
    });

    it(`holds every row to ${GUARDS_MIN_PAIRS} pairs, an even number, whatever --min-pairs says`, () => {
      const short = Array.from({ length: 10 }, () => 1);
      failsWith(judgePaired(pairedRun({ article: short }), guards({ minPairs: 8 })), /article:quick: 10 pairs: at least 16, an even number/);
      failsWith(judgePaired(pairedRun({ article: [...sixteen(1), 1] }), guards()), /17 pairs: at least 16, an even number/);
    });

    it('holds a two-host row to 4 restart blocks', () => {
      const twoHosts = { ab: null, abHost: [] as string[] };
      const cal = { ...pairedRun({ article: aaSixteen }, twoHosts), hostRestarts: restartsOf('article', 4, 16) };
      const ok = { ...pairedRun({ article: sixteen(1) }, { ab: null, abHost: ['--no-liftoff'] }), hostRestarts: restartsOf('article', 4, 16) };
      assert.equal(judgePaired(ok, guards({ band: cal })).pass, true, judgePaired(ok, guards({ band: cal })).failures.join(' | '));
      const fewBlocks = { ...ok, hostRestarts: restartsOf('article', 8, 16) };
      failsWith(judgePaired(fewBlocks, guards({ band: cal })), /article:quick: 2 restart blocks: a guard row of two hosts needs at least 4/);
    });

    it('keeps the other checks: outputs, CPU, a busy start', () => {
      failsWith(judgePaired(pairedRun({ article: sixteen(1) }, {}, { pdfSha: 'other' }), guards()), /outputs differ in 16 of 16 pairs/);
      failsWith(judgePaired(pairedRun({ article: sixteen(1) }, {}, { jobCpuMs: null }), guards()), /CPU time missing in 16 of 16 pairs/);
      failsWith(judgePaired(pairedRun({ article: sixteen(1) }, { start: { cpuPct: 60, freeMemMB: 8000, reported: { wslLoad: 0, windowsCpuPct: 5 } } }), guards()), /started busy/);
    });
  });

  describe('a change that only removes work (--removes-work)', () => {
    const sixteen = (r: number) => Array.from({ length: 16 }, () => r);
    const aaSixteen = Array.from({ length: 16 }, (_, i) => [1.04, 0.96, 1.06, 0.94][i % 4]);
    /** Rows by doc:mode; B's time as a share of A's (100 ms) per pair; each side's restore timer (A 3 ms, B 0). */
    const rowRun = (rows: Record<string, { ratios: number[]; restoreA?: number | null; restoreB?: number | null }>, over: Partial<RunMachine> = {}): Run => {
      const samples: Sample[] = [];
      for (const [key, r] of Object.entries(rows)) {
        const [doc, mode] = key.split(':');
        r.ratios.forEach((ratio, rep) => {
          samples.push(sample(doc, rep, 'A', 100, 90, { mode: mode as Mode, restoreMs: r.restoreA === undefined ? 3 : r.restoreA }));
          samples.push(sample(doc, rep, 'B', Math.round(100 * ratio), Math.round(90 * ratio), { mode: mode as Mode, restoreMs: r.restoreB === undefined ? 0 : r.restoreB }));
        });
      }
      return { label: 'run', machine: machine(over), samples, hostStarts: [] };
    };
    const rows = ['article:quick', 'article:cold'];
    /** A timer table for the tests: two rows, and whether work moves past the result. */
    const timers = (afterResult = false): Record<string, RemovesWorkTimer> => ({ restoreMs: { what: 'test', rows, afterResult } });
    const aaRows = (keys: string[], over: Partial<RunMachine> = {}) => rowRun(Object.fromEntries(keys.map((k) => [k, { ratios: aaSixteen, restoreB: 3 }])), over);
    const band = aaRows(rows);
    const removes = (over: Partial<PairedOptions> = {}): PairedOptions => opts({ aim: [], band, removesWork: { timer: 'restoreMs', rows: [] }, timers: timers(), ...over });
    /** The timer drops by 3 ms (3 % of A's time) and the wall time by 3 %. */
    const good = (over: Partial<RunMachine> = {}) => rowRun({ 'article:quick': { ratios: sixteen(0.97) }, 'article:cold': { ratios: sixteen(0.97) } }, over);

    it('passes when the timer shows the work gone in every row it acts on and no row is slower', () => {
      const v = judgePaired(good(), removes());
      assert.equal(v.pass, true, v.failures.join(' | '));
      assert.ok(v.lines.some((l) => l.startsWith('| article:quick | yes |') && l.includes('3 / 0 ms (16 of 16; gain 3 ms)')), v.lines.join('\n'));
    });

    it('refuses an unnamed timer, an aimed row, no calibration, --no-cpu and --outputs-may-differ', () => {
      const err = (o: Partial<PairedOptions>) => judgePaired(good(), removes(o)).error ?? '';
      assert.match(err({ removesWork: { timer: 'fsMs', rows: [] } }), /REMOVES_WORK_TIMERS/);
      assert.match(err({ aim: ['article:quick'] }), /no aimed row/);
      assert.match(err({ band: null }), /needs a calibration/);
      assert.match(err({ useCpu: false }), /keeps the CPU check/);
      assert.match(err({ outputsMayDiffer: true }), /keeps the outputs/);
    });

    it('fails a missing timer (bench writes a missing restore time as null), a timer not lower where the change acts, and a timer higher in any row', () => {
      const run = good();
      run.samples[1].restoreMs = null;
      failsWith(judgePaired(run, removes()), /restoreMs missing in 1 of 16/);
      failsWith(judgePaired(rowRun({ 'article:quick': { ratios: sixteen(0.97), restoreB: 3 }, 'article:cold': { ratios: sixteen(0.97) } }), removes()), /article:quick: .*restoreMs lower on B in only 0 of 16/);
      // Work moved into the timed code of a row the change was not meant to touch shows as a higher timer there.
      const moved = rowRun({ 'article:quick': { ratios: sixteen(0.97) }, 'article:cold': { ratios: sixteen(0.97) }, 'bib:quick': { ratios: sixteen(1), restoreA: 20, restoreB: 40 } });
      failsWith(judgePaired(moved, removes()), /bib:quick: .*restoreMs higher on B/);
    });

    it('fails when the wall time does not show the timer\'s gain: the work may have moved out of the timed code', () => {
      // The timer drops by 5 ms (5 % of A's time), but the wall time stays flat; the band is 3.75 %.
      const flat = rowRun({ 'article:quick': { ratios: sixteen(1), restoreA: 5 }, 'article:cold': { ratios: sixteen(1), restoreA: 5 } });
      failsWith(judgePaired(flat, removes()), /article:quick: .*wall 0 % does not show the timer's gain of 5 % of A's time/);
      // Slower everywhere by 1.5 %, inside the guard band: still caught by the timer's gain.
      const slower = rowRun({ 'article:quick': { ratios: sixteen(1.015), restoreA: 5 }, 'article:cold': { ratios: sixteen(1.015), restoreA: 5 } });
      failsWith(judgePaired(slower, removes()), /does not show the timer's gain/);
      // The same timer drop with the wall time 5 % lower passes.
      assert.equal(judgePaired(rowRun({ 'article:quick': { ratios: sixteen(0.95), restoreA: 5 }, 'article:cold': { ratios: sixteen(0.95), restoreA: 5 } }), removes()).pass, true);
    });

    it('needs every row of the timer\'s own list: restoreMs lists all six documents, quick and cold', () => {
      assert.deepEqual(REMOVES_WORK_TIMERS.restoreMs.rows, ['md', 'article', 'bib', 'beamer', 'xefonts', 'long'].flatMap((d) => [`${d}:quick`, `${d}:cold`]));
      assert.equal(REMOVES_WORK_TIMERS.restoreMs.afterResult, false);
      // A run of two rows, judged by the real table: the ten rows it lacks fail, with or without a narrow --rows.
      const narrow = judgePaired(good(), removes({ timers: undefined }));
      failsWith(narrow, /md:quick: the change acts on this row, but the run has no pairs/);
      failsWith(narrow, /long:cold: the calibration has no row for it/);
      failsWith(judgePaired(good(), removes({ timers: undefined, removesWork: { timer: 'restoreMs', rows: ['article:quick'] } })), /--rows leaves out rows the change acts on \(md:quick, md:cold, article:cold, bib:quick/);
    });

    it('lets --rows add a row, which must then be in the run and the calibration with 16 pairs', () => {
      const plus = removes({ removesWork: { timer: 'restoreMs', rows: [...rows, 'bib:quick'] } });
      failsWith(judgePaired(good(), plus), /bib:quick: the change acts on this row, but the run has no pairs/);
      failsWith(judgePaired(good(), plus), /bib:quick: the calibration has no row for it/);
      const short = rowRun({ 'article:quick': { ratios: sixteen(0.97).slice(0, 10) }, 'article:cold': { ratios: sixteen(0.97) } });
      failsWith(judgePaired(short, removes()), /article:quick: 10 pairs: at least 16/);
    });

    it('fails a slower guard row: the timer does not excuse a slowdown elsewhere', () => {
      failsWith(judgePaired(rowRun({ 'article:quick': { ratios: sixteen(0.97) }, 'article:cold': { ratios: sixteen(1.2) } }), removes()), /article:cold: slower/);
    });

    it('puts the rows it acts on in the guard family with the others', () => {
      const v = judgePaired(rowRun({ 'article:quick': { ratios: sixteen(0.97) }, 'article:cold': { ratios: sixteen(0.97) }, 'bib:quick': { ratios: sixteen(1), restoreA: 0, restoreB: 0 } }), removes({ band: aaRows([...rows, 'bib:quick']) }));
      assert.ok(v.lines.some((l) => l.startsWith("Guard rows: Holm's correction over 3 rows")), v.lines.join('\n'));
      assert.ok(v.lines.some((l) => l.startsWith('| article:quick | yes |') && / \(0\.\d{4}\) \|/.test(l)), v.lines.join('\n'));
    });

    it('judges both runs when the timer\'s change moves work past the result, and refuses the --pause 0 run alone', () => {
      const after = (rw: Partial<RemovesWork>) => removes({ timers: timers(true), removesWork: { timer: 'restoreMs', rows: [], ...rw } });
      const pause0 = good({ pauseMs: 0 });
      const pause0Band = aaRows(rows, { pauseMs: 0 });
      // The default-pause run alone.
      failsWith(judgePaired(good(), after({})), /give its run made with --pause 0 as well/);
      // The --pause 0 run alone, given as the main run.
      failsWith(judgePaired(pause0, after({})), /this is a --pause 0 run/);
      // Both: passes; and a --pause0 file that was not made with --pause 0 fails.
      const both = judgePaired(good(), after({ pause0, pause0Band }));
      assert.equal(both.pass, true, both.failures.join(' | '));
      assert.ok(both.lines.includes('The --pause 0 run:'));
      failsWith(judgePaired(good(), after({ pause0: good(), pause0Band })), /the --pause 0 run: the --pause 0 run was made with a pause of 1000 ms/);
      // A slowdown in the --pause 0 run alone fails the change.
      const slow0 = rowRun({ 'article:quick': { ratios: sixteen(0.97) }, 'article:cold': { ratios: sixteen(1.2) } }, { pauseMs: 0 });
      failsWith(judgePaired(good(), after({ pause0: slow0, pause0Band })), /the --pause 0 run: article:cold: slower/);
    });
  });

  describe('step totals (stepTotals, which bench.ts uses)', () => {
    it('adds up the programs and keeps a missing CPU or restore time as null, never 0', () => {
      const t = stepTotals([
        { argv: ['pdflatex'], ms: 300, probe: { callMainMs: 290, callMainCpuMs: 280, restoreMs: 17, opens: 302 } },
        { argv: ['bibtex8'], ms: 15, probe: { callMainMs: 14, callMainCpuMs: 13, restoreMs: 16, opens: 10 } },
      ]);
      assert.deepEqual(t.tools, { pdflatex: { ms: 300, runs: 1 }, bibtex8: { ms: 15, runs: 1 } });
      assert.equal(t.callMainCpuMs, 293);
      assert.equal(t.restoreMs, 33);
      assert.equal(t.sums.opens, 312);
      // A worker without the probe reports no record: both times stay null, so compare.js says "missing".
      const none = stepTotals([{ argv: ['pdflatex'], ms: 300 }]);
      assert.equal(none.callMainCpuMs, null);
      assert.equal(none.restoreMs, null);
      assert.equal(stepTotals([{ argv: ['pdflatex'], ms: 300, probe: { callMainCpuMs: 280 } }]).restoreMs, null);
      assert.equal(stepTotals([]).restoreMs, null);
    });
  });

  describe('unpaired', () => {
    const plain = (rows: Record<string, number>, label: string): Run => ({
      label,
      machine: machine({ ab: null }),
      samples: Object.entries(rows).flatMap(([doc, ms]) => [0, 1, 2].map((rep) => sample(doc, rep, undefined, ms, ms))),
      hostStarts: [],
    });

    it('fails an aimed row that neither file has', () => {
      const a = plain({ article: 100 }, 'A');
      failsWith(judgeUnpaired(a, a, null, 5, ['nosuchdoc:quick']), /nosuchdoc:quick: aimed, but A has no such row/);
    });

    it('fails an unpaired run with a PDF that has no proper end', () => {
      const a = plain({ article: 100 }, 'A');
      const b = plain({ article: 100 }, 'B');
      b.samples[1].pdfTail = false;
      failsWith(judgeUnpaired(a, b, null, 5, []), /B: 1 PDFs have no %%EOF or startxref/);
    });

    it('fails a row of A that B lacks', () => {
      failsWith(judgeUnpaired(plain({ article: 100, bib: 200 }, 'A'), plain({ article: 100 }, 'B'), null, 5, []), /bib:quick: in A but not in B/);
    });

    it('fails a slower row, passes a faster aimed one, and refuses an --allow that is not a number', () => {
      failsWith(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 110 }, 'B'), null, 5, []), /slower/);
      assert.equal(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 80 }, 'B'), plain({ article: 101 }, 'A2'), 5, ['article:quick']).pass, true);
      assert.match(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 80 }, 'B'), null, NaN, []).error ?? '', /--allow/);
    });
  });
});

describe('speed tools: option()', () => {
  const run = (argv: string[], name: string, fallback: number) => {
    const exit = process.exit;
    const error = console.error;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      code = c;
      throw new Error('exit');
    }) as typeof process.exit;
    console.error = () => undefined;
    try {
      return { value: option(argv, name, fallback, true), code };
    } catch {
      return { value: undefined, code };
    } finally {
      process.exit = exit;
      console.error = error;
    }
  };

  it('keeps the default when the option is absent, whatever comes first (experiments.js map once ran 0 times)', () => {
    assert.deepEqual(run(['map'], '--reps', 7), { value: 7, code: undefined });
    assert.deepEqual(run(['map', '--reps', '3'], '--reps', 7), { value: 3, code: undefined });
  });

  it('stops with exit code 2 on a missing value, another option in its place, or a value that is not a number', () => {
    assert.equal(run(['map', '--reps'], '--reps', 7).code, 2);
    assert.equal(run(['--reps', '--out', 'x'], '--reps', 7).code, 2);
    assert.equal(run(['--reps', 'abc'], '--reps', 7).code, 2);
    // An empty value once read as 0.
    assert.equal(run(['--reps', ''], '--reps', 7).code, 2);
  });
});

describe('compare.js exit codes: 1 judged FAIL, 3 run again, 4 tool fault', () => {
  const code = (run: Run, over: Partial<PairedOptions> = {}) => exitCodeOf(judgePaired(run, opts(over)));

  it('a clear gain exits 0 and a slower guard row exits 1: the judged verdicts', () => {
    assert.equal(code(pairedRun({ article: ten(0.8), bib: [1.02, 0.98, 1.02, 0.98, 1.02, 0.98, 1.02, 0.98, 1.02, 0.98] })), 0);
    assert.equal(code(pairedRun({ article: ten(0.8), bib: [1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 1.4, 0.95, 0.95, 0.95] })), 1);
    assert.equal(code(pairedRun({ article: ten(1.0) })), 1, 'not faster by more than the band');
    assert.equal(code(pairedRun({ article: ten(0.8) }, {}, { pdfSha: 'other' })), 1, 'outputs differ');
  });

  it('a busy start, a power reading, noisy pairs and a busy or noisy calibration exit 3: run again', () => {
    assert.equal(code(pairedRun({ article: ten(0.8) }, { start: { cpuPct: 70, freeMemMB: 8000 } })), 3);
    assert.equal(code(pairedRun({ article: ten(0.8) }, { power: { readings: [{ at: '2026-11-01T00:00:00Z', status: 1 }, { at: '2026-11-01T00:00:30Z', status: 1 }] } })), 3);
    assert.equal(code(pairedRun({ article: ten(0.8) }, {}, { noisy: true })), 3);
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: aa(['article'], { start: { cpuPct: 90, freeMemMB: 8000, reported: { wslLoad: 5 } } }) }), 3);
    const noisyCal = aa(['article']);
    for (const s of noisyCal.samples) {
      s.noisy = true;
    }
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: noisyCal }), 3);
  });

  it('a calibration of another image, engine or build, one that leans, a short one and a missing CPU time exit 4: a tool fault', () => {
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: aa(['article'], { dataSha: 'image-2' }) }), 4);
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: aa(['article'], { engineSha: 'engine-2' }) }), 4);
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: pairedRun({ article: ten(1.03) }) }), 4, 'leans');
    assert.equal(code(pairedRun({ article: ten(0.8) }), { band: pairedRun({ article: [1.02, 0.98] }) }), 4, 'fewer than 10 pairs');
    assert.equal(code(pairedRun({ article: ten(0.8) }, {}, { jobCpuMs: null, callMainCpuMs: null })), 4);
    assert.equal(code(pairedRun({ article: ten(0.8).slice(0, 6) })), 4, 'too few pairs for an aimed row');
    assert.equal(code(pairedRun({ article: ten(0.8) }), { aim: ['article:quick', 'nosuchdoc:quick'] }), 4);
  });

  it('a fault outranks run-again, which outranks a judged FAIL', () => {
    const busyAndSlow = pairedRun({ article: ten(1.0) }, { start: { cpuPct: 70, freeMemMB: 8000 } });
    assert.equal(code(busyAndSlow), 3, 'a busy start makes the run void, not a verdict on the change');
    assert.equal(code(busyAndSlow, { band: aa(['article'], { dataSha: 'image-2' }) }), 4);
  });

  it('an unpaired run: drift exits 3, a missing aimed row 4, a slower row 1', () => {
    const plain = (rows: Record<string, number>, label: string): Run => ({
      label,
      machine: machine({ ab: null }),
      samples: Object.entries(rows).flatMap(([doc, ms]) => [0, 1, 2].map((rep) => sample(doc, rep, undefined, ms, ms))),
      hostStarts: [],
    });
    assert.equal(exitCodeOf(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 80 }, 'B'), plain({ article: 120 }, 'A2'), 5, ['article:quick'])), 3);
    assert.equal(exitCodeOf(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 80 }, 'B'), null, 5, ['nosuchdoc:quick'])), 4);
    assert.equal(exitCodeOf(judgeUnpaired(plain({ article: 100 }, 'A'), plain({ article: 110 }, 'B'), null, 5, [])), 1);
  });

  it('exits 0 only for a pass, and lists no kind for it', () => {
    assert.equal(exitCodeOf({ pass: true, kinds: {} }), 0);
    assert.equal(exitCodeOf({ pass: false }), 1);
    assert.equal(exitCodeOf({ pass: false, kinds: { a: 'again', b: 'fault' } }), 4);
  });
});

describe("the preamble format's output rule (compare.ts --preamble-outputs)", () => {
  const p = (over: Partial<Sample> = {}): Partial<Sample> => ({ stateSha: 'state', synctexLinesSha: 'lines', readFilesSha: 'read', preambleUsed: true, ...over });
  /** A run whose B side carries the preamble format's switch; B's samples get `b`, A's the same outputs, on no format. */
  const pRun = (b: Partial<Sample>, over: Partial<RunMachine> = {}) => {
    const run = pairedRun({ article: ten(0.8) }, { ab: '{"preamble":"on"}', ...over }, b);
    for (const s of run.samples) {
      if (s.variant === 'A') {
        Object.assign(s, p({ preambleUsed: false }));
      }
    }
    return run;
  };

  it('passes a pass whose SyncTeX bytes differ when its records match by path and line, and its other outputs match', () => {
    const v = judgePaired(pRun(p({ synctexSha: 'other bytes' })), opts({ preambleOutputs: true }));
    assert.equal(v.pass, true, v.failures.join(' | '));
    assert.ok(v.lines.some((l) => l.startsWith('lifted: --preamble-outputs')));
  });

  it('fails a difference in the PDF, a state file, the merged problems, the records or the files read', () => {
    for (const diff of [{ pdfSha: 'x' }, { stateSha: 'x' }, { problemsSha: 'x' }, { synctexLinesSha: 'x' }, { readFilesSha: 'x' }, { auxSha: 'x' }]) {
      failsWith(judgePaired(pRun(p(diff)), opts({ preambleOutputs: true })), /outputs differ/);
    }
  });

  it('fails a missing value on either side, never matching two missing ones', () => {
    failsWith(judgePaired(pRun({ stateSha: undefined, synctexLinesSha: 'lines', readFilesSha: 'read', preambleUsed: true }), opts({ preambleOutputs: true })), /outputs differ/);
    const run = pairedRun({ article: ten(0.8) }, { ab: '{"preamble":"on"}' }, { preambleUsed: true });
    failsWith(judgePaired(run, opts({ preambleOutputs: true })), /outputs differ/);
  });

  it('refuses --preamble-outputs with --outputs-may-differ, and for a run whose B side has no preamble switch', () => {
    assert.match(judgePaired(pRun(p()), opts({ preambleOutputs: true, outputsMayDiffer: true })).error ?? '', /exclude each other/);
    for (const ab of ['{}', '{"preamble":"off"}', null, 'not json']) {
      assert.match(judgePaired(pRun(p(), { ab }), opts({ preambleOutputs: true })).error ?? '', /judges only a run whose B side uses the preamble format/, String(ab));
    }
    assert.equal(judgePaired(pRun(p()), opts({ preambleOutputs: true })).error, undefined);
  });

  it("a guards-only run of the format (its cold and save rows): rule 4's family, no format needed on B, never on A", () => {
    const guardRun = () => {
      const run = pairedRun({ article: Array.from({ length: 16 }, () => 1) }, { ab: '{"preamble":"on"}' }, p({ preambleUsed: false }));
      run.samples.filter((s) => s.variant === 'A').forEach((s) => Object.assign(s, p({ preambleUsed: false })));
      return run;
    };
    const v = judgePaired(guardRun(), opts({ aim: [], guards: true, preambleOutputs: true }));
    assert.equal(v.pass, true, v.failures.join(' | '));
    assert.equal(v.lines.at(-1), 'PASS (guards only: no gain is claimed)');
    const aUsed = guardRun();
    aUsed.samples.filter((s) => s.variant === 'A').forEach((s) => (s.preambleUsed = true));
    failsWith(judgePaired(aUsed, opts({ aim: [], guards: true, preambleOutputs: true })), /A ran on a preamble format in 16 of 16 pairs/);
  });

  it('a row line counts the pairs with the same outputs ("16/16"), by the rule in force', () => {
    const run = pRun(p());
    run.samples = run.samples.concat(pRun(p()).samples.map((s) => ({ ...s, rep: s.rep + 10 })));
    const row = (v: { lines: string[] }) => v.lines.find((l) => l.startsWith('| article:quick |')) ?? '';
    // Twenty pairs here (pRun has ten): the column says how many of them have the same outputs.
    const line = row(judgePaired(run, opts({ preambleOutputs: true })));
    assert.match(line, /\| 20\/20 \|/, line);
    assert.doesNotMatch(line, /=>|function/, 'the column holds a count, not the comparison itself');
    const sixteen = pairedRun({ article: Array.from({ length: 16 }, () => 0.8) });
    assert.match(row(judgePaired(sixteen, opts())), /\| 16\/16 \|/);
  });

  it('refuses a calibration that records a document it could not run, instead of a 10 % default for its rows', () => {
    const band = aa(['article', 'bib']);
    band.failedRows = [{ doc: 'bib', error: 'engine host exited' }];
    failsWith(judgePaired(pRun(p()), opts({ preambleOutputs: true, band })), /records a document it could not run \(bib: engine host exited\): calibrate again/);
  });

  it("refuses a calibration made on another epoch or with other untimed passes than the run's", () => {
    const run = pRun(p());
    run.machine.engineEnv = { SOURCE_DATE_EPOCH: '1731672000', FORCE_SOURCE_DATE: '1' };
    run.machine.preamblePasses = true;
    const band = aa(['article', 'bib'], { engineEnv: { SOURCE_DATE_EPOCH: '1731672000', FORCE_SOURCE_DATE: '1' }, preamblePasses: true });
    assert.equal(judgePaired(run, opts({ preambleOutputs: true, band })).pass, true);
    failsWith(judgePaired(run, opts({ preambleOutputs: true, band: aa(['article', 'bib'], { preamblePasses: true }) })), /froze TeX's clock at no epoch, the run at 1731672000/);
    failsWith(judgePaired(run, opts({ preambleOutputs: true, band: aa(['article', 'bib'], { engineEnv: { SOURCE_DATE_EPOCH: '1731672000', FORCE_SOURCE_DATE: '1' } }) })), /did not make the preamble format's untimed passes and the run did/);
  });

  it("fails a run whose file records a document the benchmark could not run, and says so in the break-even lines' place", () => {
    const run = pRun(p());
    run.failedRows = [{ doc: 'xefonts', error: 'no preamble format was stored' }];
    failsWith(judgePaired(run, opts({ preambleOutputs: true })), /xefonts: the benchmark could not run this document's rows \(no preamble format was stored\)/);
    const refused = pRun(p());
    refused.preambleChecks = { article: { ms: 300, cpuMs: 200, processCpuMs: 250, stored: false, reason: 'refused: page box' } };
    assert.ok(judgePaired(refused, opts({ preambleOutputs: true })).lines.includes('article: no format was stored (refused: page box): no saving to set the check against'));
  });

  it('fails an aimed row where a B pass did not run on a format, and any row where an A pass did', () => {
    failsWith(judgePaired(pRun(p({ preambleUsed: false, preambleFallback: 'its log shows a problem' })), opts({ preambleOutputs: true })), /B did not run on a preamble format in 10 of 10 pairs \(its log shows a problem\)/);
    failsWith(judgePaired(pRun(p({ preambleUsed: undefined })), opts({ preambleOutputs: true })), /B did not run on a preamble format in 10 of 10 pairs \(no format, or not recorded\)/);
    const aUsed = pRun(p());
    aUsed.samples.filter((s) => s.variant === 'A').forEach((s) => (s.preambleUsed = true));
    failsWith(judgePaired(aUsed, opts({ preambleOutputs: true })), /A ran on a preamble format in 10 of 10 pairs/);
  });

  it('reports the check against the saving: the row sums with the check, and the passes after which it pays', () => {
    const run = pRun(p());
    run.preambleChecks = { article: { ms: 900, cpuMs: 450, processCpuMs: 500 }, beamer: { ms: 1, cpuMs: null, processCpuMs: 30 } };
    const v = judgePaired(run, opts({ preambleOutputs: true }));
    assert.equal(v.pass, true, v.failures.join(' | '));
    // A's CPU 90 ms a pass, B's 72 ms: 18 ms saved a pass, so a 450 ms check (500 ms of host CPU) pays after at least 25 and at most 28 passes.
    assert.ok(v.lines.includes('The preamble format, cost and saving (report only):'), v.lines.join('\n'));
    assert.ok(v.lines.some((l) => l === "article: the check took 450 ms of CPU; over the row's 10 quick passes A used 900 ms and B 1170 ms with the check; B saves 18 ms per pass (median), so it pays after at least 25 and at most 28 passes (the check's worker CPU, and the host's CPU while it ran, which also holds the standby worker's start, so the upper bound is loose)"), v.lines.join('\n'));
    assert.ok(v.lines.some((l) => l === 'beamer: the check took 30 ms of CPU; no quick pair with CPU times to set it against'));
    const slower = pairedRun({ article: ten(1.1) }, { ab: '{"preamble":"on"}' }, p());
    slower.samples.filter((s) => s.variant === 'A').forEach((s) => Object.assign(s, p({ preambleUsed: false })));
    slower.preambleChecks = { article: { ms: 900, cpuMs: 450, processCpuMs: 500 } };
    assert.ok(judgePaired(slower, opts({ preambleOutputs: true })).lines.some((l) => l.endsWith('B saves no CPU per pass, so it never pays')));
  });

  it('keys SyncTeX records by path and line: numbering and dropped package files do not count, a moved line does', () => {
    // A normal pass opens the class and a package before the main file's body; a pass on a format opens neither.
    const normal = [
      'SyncTeX Version:1',
      'Input:1:/project/main.tex',
      'Input:2:/texlive/texmf-dist/tex/latex/base/article.cls',
      'Input:3:./main.aux',
      'Input:4:/project/chapter.tex',
      'Output:pdf',
      'Content:',
      '!123',
      '{1',
      '[1,12:0,0:100,200,0',
      'h1,13:5,5:10,10,0',
      'x2,40:1,1',
      'h4,3:5,5:10,10,0',
      ']',
      '}1',
      'Postamble:',
      'Count:42',
      '!999',
    ].join('\n');
    const cached = [
      'SyncTeX Version:1',
      'Input:1:/project/main.tex',
      'Input:2:./main.aux',
      'Input:3:/project/chapter.tex',
      'Output:pdf',
      'Content:',
      '!77',
      '{1',
      '[1,12:0,0:100,200,0',
      'h1,13:5,5:10,10,0',
      'h3,3:5,5:10,10,0',
      ']',
      '}1',
      'Postamble:',
      'Count:40',
      '!900',
    ].join('\n');
    assert.deepEqual(synctexByPathAndLine(normal), synctexByPathAndLine(cached));
    assert.ok(synctexByPathAndLine(normal).includes('h1,13:5,5:10,10,0'.replace(/^h1/, 'hmain.tex')));
    assert.notDeepEqual(synctexByPathAndLine(normal), synctexByPathAndLine(cached.replace('h1,13:', 'h1,14:')));
    // Two files with one name in two folders stay apart (the measurement's check matched by base name).
    const a = 'Input:1:/project/a/x.tex\nInput:2:/project/b/x.tex\nh1,1:0,0:0,0,0\nh2,1:0,0:0,0,0';
    assert.deepEqual(synctexByPathAndLine(a), ['ha/x.tex,1:0,0:0,0,0', 'hb/x.tex,1:0,0:0,0,0']);
  });
});

describe('fix 1f: the check\'s CPU and the pay-back range', () => {
  it('counts the dump\'s step CPU when its result has no probe record, and the job CPU when it has one', () => {
    const step = (cpu: number | undefined) => ({ argv: ['pdflatex'], exitCode: 0, ms: 300, heapBytes: 0, ...(cpu === undefined ? {} : { probe: { callMainCpuMs: cpu } }) });
    assert.equal(checkCpuMs({ probe: undefined, steps: [step(312.5)] }), 312.5, 'the dump: no probe record, the step has its CPU');
    assert.equal(checkCpuMs({ probe: { jobCpuMs: 340 }, steps: [step(312.5)] }), 340, 'a pass: the job CPU, not the step\'s');
    assert.equal(checkCpuMs({ probe: undefined, steps: [step(100), step(50)] }), 150);
    assert.equal(checkCpuMs({ probe: undefined, steps: [step(undefined)] }), 0, 'a worker without the probe: 0, never a made-up number');
    assert.equal(checkCpuMs({ probe: { jobCpuMs: NaN }, steps: [step(80)] }), 80);
  });

  it('gives the pay-back as at least and at most, and says the upper bound is loose', () => {
    const text = payBack({ cpuMs: 450, processCpuMs: 500 }, 18);
    assert.match(text, /^it pays after at least 25 and at most 28 passes /);
    assert.match(text, /also holds the standby worker's start, so the upper bound is loose/);
    assert.match(payBack({ cpuMs: null, processCpuMs: 500 }, 18), /^it pays after at most 28 passes .*no worker CPU time was recorded for a lower bound/);
    assert.match(payBack({ cpuMs: 600, processCpuMs: 500 }, 20), /at least 30 and at most 30 passes/, 'the upper bound is never under the lower');
  });

  describe('pdfTailOk', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    it('accepts a PDF that ends with startxref and %%EOF, with trailing white space', () => {
      assert.equal(pdfTailOk(bytes('%PDF-1.5\n1 0 obj<<>>endobj\nstartxref\n123\n%%EOF\n')), true);
      assert.equal(pdfTailOk(bytes('%PDF-1.5\nstartxref\n9\n%%EOF')), true);
      assert.equal(pdfTailOk(bytes('%PDF-1.5\nstartxref\n9\n%%EOF\n\f')), true);
      assert.equal(pdfTailOk(bytes('%PDF-1.5\nstartxref\n9\n%%EOF\r\n\n')), true);
    });
    it('refuses a cut file, a missing startxref, one too far from the end and an empty one', () => {
      assert.equal(pdfTailOk(bytes('%PDF-1.5\nstartxref\n9\n%%EO')), false);
      assert.equal(pdfTailOk(bytes('%PDF-1.5\n1 0 obj<<>>endobj\n%%EOF\n')), false);
      assert.equal(pdfTailOk(bytes(`%PDF-1.5\nstartxref\n9\n${'x'.repeat(2000)}%%EOF\n`)), false);
      assert.equal(pdfTailOk(bytes('%%EOF extra')), false);
      assert.equal(pdfTailOk(new Uint8Array(0)), false);
    });
  });
});
