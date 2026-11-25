// Focused speed experiments (test/speed/README.md): each isolates one cost inside a TeX pass.
// Same engine service, probe build and measuring lock as the benchmark; results go to <out>/exp-<name>-<time>.json
// (--out, default ../speed_runs/) and a summary to stdout.
//
//   node out/test/speed/experiments.js fmt      startup and format load: a run that ends at once, with and without the format
//   node out/test/speed/experiments.js xefont   XeTeX fonts by file name, by family name, and the default fonts
//   node out/test/speed/experiments.js map      pdfTeX's font map: the image's pdftex.map against a trimmed one (--map FILE)
//   node out/test/speed/experiments.js rerun    how many TeX passes change the PDF, for the documents that rerun
//   node out/test/speed/experiments.js restore  the memory restore after each program, both ways, in this process
//   node out/test/speed/experiments.js earlymem the resident memory an early run of the next quick pass holds while it
//                                               waits (docs/DESIGN.md#live-behaviour): a memory figure, not a timing
// Options: --reps N (default 7), --host-arg FLAG (repeatable), --out DIR. Each starts the staged engine and core data
// (assets.ts: dist/engine, dist/data) with the fixed dates, as the benchmark does.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EngineService } from '../../src/extension/engine/engineService';
import { deflateSync } from 'node:zlib';
import { convertMarkdown } from '../../src/converter/markdownToLatex';
import { prepareMarkdownCompile } from '../../src/extension/compile/pipeline';
import { ENGINE_FORMATS, type CompileJob, type CompileResult, type ProjectFile } from '../../src/shared/engineJobs';
import { nodeFs } from '../support/nodeFs';
import { root } from '../support/helpers';
import { engineAssets } from './assets';
import { defaultOut, median, option, r1, requireProbeBuild, sha, shown, sleep, takeLock } from './common';
import { materializeBenchSet, type BenchDoc } from './docs';

const text = (s: string) => new TextEncoder().encode(s);

let nextId = 1;
function job(partial: Omit<CompileJob, 'id' | 'synctex' | 'bibtex' | 'maxPasses'> & Partial<CompileJob>): CompileJob {
  return { id: nextId++, synctex: true, bibtex: 'never', maxPasses: 1, ...partial };
}

function folderFiles(dir: string, rel = ''): ProjectFile[] {
  const out: ProjectFile[] = [];
  for (const name of readdirSync(path.join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(path.join(dir, r)).isDirectory()) {
      out.push(...folderFiles(dir, r));
    } else {
      out.push({ path: r, data: new Uint8Array(readFileSync(path.join(dir, r))) });
    }
  }
  return out;
}

const stepProbe = (r: CompileResult, i: number) => r.steps[i]?.probe ?? {};
const fileList = (r: CompileResult) => Object.entries(r.probe ?? {}).filter(([k]) => k.startsWith('file:')).map(([k, v]) => [k.slice(5), v] as [string, number]);

async function withService<T>(hostArgs: string[], run: (s: EngineService) => Promise<T>): Promise<T> {
  process.env.LIVEMD2TEX_SPEED_PROBE = '1';
  const assets = engineAssets(null);
  const s = new EngineService({ modulePath: path.join(root, 'dist', 'engine-host.js'), assets: () => assets, idleMinutes: () => 0, log: () => undefined });
  s.execArgv = hostArgs;
  try {
    await s.prepare();
    return await run(s);
  } finally {
    await s.stop();
  }
}

/** Startup and format load. Each job runs its steps in one worker, with the memory restored after each. */
async function fmt(reps: number, hostArgs: string[]) {
  const files = [
    { path: 'fmtonly.tex', data: text('\\csname @@end\\endcsname\n') },
    { path: 'iniend.tex', data: text('\\end\n') },
    { path: 'hello.tex', data: text('\\documentclass{article}\\begin{document}Hello.\\end{document}\n') },
  ];
  const nm = ['-interaction=nonstopmode'];
  const plan: { name: string; argv: string[] }[] = [
    { name: 'pdftex: ini, no format, ends at once', argv: ['pdflatex', '-ini', ...nm, 'iniend.tex'] },
    { name: 'pdftex: format loaded, ends at once', argv: ['pdflatex', ...nm, '-fmt', ENGINE_FORMATS.pdflatex, 'fmtonly.tex'] },
    { name: 'pdflatex: one-line article', argv: ['pdflatex', ...nm, '-fmt', ENGINE_FORMATS.pdflatex, 'hello.tex'] },
    { name: 'xetex: ini, no format, ends at once', argv: ['xelatex', '-ini', '-no-pdf', ...nm, 'iniend.tex'] },
    { name: 'xetex: format loaded, ends at once', argv: ['xelatex', '-no-pdf', ...nm, '-fmt', ENGINE_FORMATS.xelatex, 'fmtonly.tex'] },
    { name: 'xelatex: one-line article (-no-pdf)', argv: ['xelatex', '-no-pdf', ...nm, '-fmt', ENGINE_FORMATS.xelatex, 'hello.tex'] },
  ];
  return withService(hostArgs, async (s) => {
    const rows = new Map<string, Record<string, number>[]>();
    for (let rep = 0; rep < reps; rep++) {
      const r = (await s.compile(job({ main: 'hello.tex', files, engine: 'pdflatex', steps: plan.map((p) => p.argv) }))).result;
      r.steps.forEach((st, i) => rows.set(plan[i].name, [...(rows.get(plan[i].name) ?? []), { ms: st.ms, exit: st.exitCode, ...(st.probe ?? {}) }]));
      await sleep(800);
    }
    const summary = [...rows].map(([name, xs]) => ({
      name,
      n: xs.length,
      msMedian: median(xs.map((x) => x.ms)),
      msMin: Math.min(...xs.map((x) => x.ms)),
      msMax: Math.max(...xs.map((x) => x.ms)),
      lz4MB: r1(median(xs.map((x) => x.lz4Bytes)) / 1e6),
      lz4DecodeMs: median(xs.map((x) => x.lz4DecodeMs)),
      fsMs: median(xs.map((x) => x.fsMs)),
      lookups: median(xs.map((x) => x.lookups)),
      restoreMs: median(xs.map((x) => x.restoreMs)),
      exit: xs[0].exit,
    }));
    return { summary, rows: Object.fromEntries(rows) };
  });
}

const XE = (preamble: string) =>
  `\\documentclass{article}\n\\usepackage{fontspec}\n${preamble}\n\\begin{document}\nThe quick brown fox, \\textbf{bold}, \\textit{italic}, \\textbf{\\textit{both}}.\n\\end{document}\n`;

/** XeTeX: the same text with fonts by file name, by family name, and fontspec's default fonts. */
async function xefont(reps: number, hostArgs: string[]) {
  const plain = (font: string | null) =>
    `\\documentclass{article}\n\\begin{document}\n${font === null ? '' : `\\font\\x="${font}" at 10pt \\x `}The quick brown fox.\n\\end{document}\n`;
  const variants: Record<string, string> = {
    'no fontspec, no OpenType font': plain(null),
    'no fontspec, one font by file name': plain('[lmroman10-regular.otf]'),
    'no fontspec, one font by family name (Latin Modern Roman)': plain('Latin Modern Roman'),
    'no fontspec, one font by family name (TeX Gyre Pagella)': plain('TeX Gyre Pagella'),
    'default fonts (Latin Modern)': XE(''),
    'Pagella by file name': XE('\\setmainfont{texgyrepagella}[Extension=.otf, UprightFont=*-regular, BoldFont=*-bold, ItalicFont=*-italic, BoldItalicFont=*-bolditalic]'),
    'Pagella by family name': XE('\\setmainfont{TeX Gyre Pagella}'),
    'Pagella, Heros, LM Math by family name + unicode-math': XE('\\usepackage{unicode-math}\\setmainfont{TeX Gyre Pagella}\\setsansfont{TeX Gyre Heros}\\setmathfont{Latin Modern Math}'),
  };
  return withService(hostArgs, async (s) => {
    const rows: Record<string, Record<string, unknown>[]> = {};
    // One first XeTeX run per engine host, not counted: the engine's code runs for the first time in that host.
    await s.compile(job({ main: 'a.tex', files: [{ path: 'a.tex', data: text(XE('')) }], engine: 'xelatex' }));
    for (let rep = 0; rep < reps; rep++) {
      for (const [name, src] of Object.entries(variants)) {
        const r = (await s.compile(job({ main: 'a.tex', files: [{ path: 'a.tex', data: text(src) }], engine: 'xelatex' }))).result;
        const files = fileList(r);
        const fonts = files.filter(([p]) => /\.(otf|ttf)$/i.test(p));
        (rows[name] ??= []).push({
          xelatexMs: r.steps[0]?.ms,
          xdvipdfmxMs: r.steps[1]?.ms,
          heapMB: Math.round((r.steps[0]?.heapBytes ?? 0) / 1048576),
          ...stepProbe(r, 0),
          fontFilesRead: fonts.length,
          fontMB: r1(fonts.reduce((n, [, b]) => n + b, 0) / 1e6),
          pdf: r.pdf ? sha(r.pdf) : null,
          errors: r.log.split('\n').filter((l) => l.startsWith('!') || /^[^\s:]+:\d+: /.test(l)).length,
        });
        await sleep(800);
      }
    }
    const summary = Object.entries(rows).map(([name, xs]) => ({
      name,
      xelatexMs: median(xs.map((x) => x.xelatexMs as number)),
      range: `${Math.min(...xs.map((x) => x.xelatexMs as number))}-${Math.max(...xs.map((x) => x.xelatexMs as number))}`,
      xdvipdfmxMs: median(xs.map((x) => x.xdvipdfmxMs as number)),
      heapMB: xs[0].heapMB,
      lz4MB: r1(median(xs.map((x) => x.lz4Bytes as number)) / 1e6),
      fontFilesRead: xs[0].fontFilesRead,
      fontMB: xs[0].fontMB,
      opens: xs[0].opens,
      restoreMs: median(xs.map((x) => x.restoreMs as number)),
      errors: xs[0].errors,
      pdfs: [...new Set(xs.map((x) => x.pdf))].length,
    }));
    return { summary, rows };
  });
}

/** pdfTeX's map file: the image's pdftex.map (read at the first page of every pass) against a trimmed copy. */
async function map(reps: number, hostArgs: string[], docs: BenchDoc[], fullMap: string) {
  const lines = fullMap.split('\n');
  return withService(hostArgs, async (s) => {
    const out: Record<string, unknown> = {};
    for (const doc of docs) {
      const files = folderFiles(doc.folder);
      const base = job({ main: doc.main, files, engine: 'pdflatex', maxPasses: 3 });
      // A first full run gives the .aux and the fonts it reads (.tfm names: the map's first field).
      const first = (await s.compile(base)).result;
      const tfm = new Set(fileList(first).map(([p]) => path.posix.basename(p)).filter((n) => n.endsWith('.tfm')).map((n) => n.slice(0, -4)));
      // fileList keeps the 40 largest reads only; take every map line whose font is any .tfm the log names too.
      for (const m of first.log.matchAll(/([A-Za-z0-9-]+)\.tfm/g)) {
        tfm.add(m[1]);
      }
      const keep = lines.filter((l) => tfm.has(l.split(/\s+/)[0]));
      const trimmed = `${keep.join('\n')}\n`;
      const rows: Record<string, unknown>[] = [];
      for (let rep = 0; rep < reps; rep++) {
        // The order alternates, so neither variant always runs first.
        for (const variant of rep % 2 === 0 ? (['image map', 'trimmed map'] as const) : (['trimmed map', 'image map'] as const)) {
          const extra = variant === 'trimmed map' ? [{ path: 'pdftex.map', data: text(trimmed) }] : [];
          const r = (await s.compile(job({ main: doc.main, files: [...files, ...extra], engine: 'pdflatex', state: first.state }))).result;
          rows.push({ variant, ms: r.steps[0]?.ms, ...stepProbe(r, 0), pdf: r.pdf ? sha(r.pdf) : null, pages: /\((\d+) pages?/.exec(r.log)?.[1] });
          await sleep(800);
        }
      }
      const by = (v: string) => rows.filter((r) => r.variant === v);
      out[doc.id] = {
        mapLines: { image: lines.length, trimmed: keep.length },
        imageMapMs: median(by('image map').map((r) => r.ms as number)),
        trimmedMapMs: median(by('trimmed map').map((r) => r.ms as number)),
        samePdf: new Set(rows.map((r) => r.pdf)).size === 1,
        pdfs: [...new Set(rows.map((r) => `${r.variant}: ${r.pdf}`))],
        rows,
      };
      console.log(doc.id, JSON.stringify({ ...(out[doc.id] as Record<string, unknown>), rows: undefined }));
    }
    return out;
  });
}

/** Passes that change something: k passes from no .aux, k = 1..4, PDF and auxiliary files hashed after each. */
async function rerun(hostArgs: string[], docs: BenchDoc[]) {
  return withService(hostArgs, async (s) => {
    const out: Record<string, unknown> = {};
    for (const doc of docs) {
      const files = folderFiles(doc.folder);
      const base = doc.main.replace(/\.tex$/, '');
      const tex = ['pdflatex', '-no-shell-escape', '-interaction=nonstopmode', '-file-line-error', '-recorder', '-synctex=1', `-jobname=${base}`, '-fmt', ENGINE_FORMATS.pdflatex, doc.main];
      const bib = /\\bibliography\{/.test(readFileSync(path.join(doc.folder, doc.main), 'utf8'));
      const rows = [];
      for (let k = 1; k <= 4; k++) {
        const steps = bib ? [tex, ['bibtex8', '--8bit', `${base}.aux`], ...Array.from({ length: k - 1 }, () => tex)] : Array.from({ length: k }, () => tex);
        const r = (await s.compile(job({ main: doc.main, files, engine: 'pdflatex', steps }))).result;
        rows.push({
          passes: k,
          ms: r.steps.map((x) => x.ms),
          pdf: r.pdf ? sha(r.pdf) : null,
          state: Object.fromEntries(r.state.map((f) => [path.posix.extname(f.path), sha(f.data)])),
          rerunAsked: /Rerun to get|Rerun LaTeX|Please rerun LaTeX|Label\(s\) may have changed/.test(r.log),
        });
        await sleep(800);
      }
      // And what the extension's own loop runs for a first compile (bibtex auto, maxPasses 4).
      const auto = (await s.compile(job({ main: doc.main, files, engine: 'pdflatex', bibtex: 'auto', maxPasses: 4 }))).result;
      out[doc.id] = { rows, extensionLoop: auto.steps.map((x) => `${x.argv[0]} ${x.ms}`), extensionPdf: auto.pdf ? sha(auto.pdf) : null };
      console.log(doc.id, JSON.stringify(out[doc.id]));
    }
    return out;
  });
}

/** The restore after each program, on a WebAssembly memory of the sizes the steps reach. */
function restore(reps: number) {
  const header = new Uint8Array(2 ** 26).fill(7);
  const out: Record<string, unknown> = {};
  for (const mb of [128, 152, 360]) {
    // A plain buffer of the same size (this project's WebAssembly typings declare no Memory).
    const heap = new Uint8Array(new ArrayBuffer(mb * 1048576));
    const t = (f: () => void) => {
      const xs = [];
      for (let i = 0; i < reps; i++) {
        heap.fill(3);
        const t0 = performance.now();
        f();
        xs.push(performance.now() - t0);
      }
      return r1(median(xs));
    };
    out[`${mb} MB`] = {
      'fill(0) all, then set header (today)': t(() => {
        heap.fill(0);
        heap.set(header);
      }),
      'set header, fill(0) above it': t(() => {
        heap.set(header);
        heap.fill(0, header.length);
      }),
      'fill(0) above the header only (header unchanged)': t(() => heap.fill(0, header.length)),
    };
  }
  return out;
}

/**
 * A grey PNG of `side` x `side` pixels of seeded noise, stored without compression (zlib level 0), so its size is about
 * side squared bytes: a large figure that no compression makes small.
 */
function noisePng(side: number, seed: number): Uint8Array {
  let a = seed >>> 0;
  const raw = Buffer.alloc((side + 1) * side);
  for (let y = 0; y < side; y++) {
    raw[y * (side + 1)] = 0;
    for (let x = 1; x <= side; x++) {
      a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
      raw[y * (side + 1) + x] = a >>> 24;
    }
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]));
}

/**
 * The resident memory an early run of the next quick pass holds while it waits (the memory figure of the setting livemd2tex.nextPassEarly): for each
 * project, the engine host's resident set after a quick pass with no early run, and after a quick pass whose early
 * run waits at \begin{document}, each read 3 s after the compile (and its early run) settled, in alternating order;
 * the difference is the early run's worker's memory. Projects: a short pdfLaTeX article, the same with `figures` large
 * figures of about `figureMB` MB each (in the project folder and on its pages), and a XeLaTeX document (the
 * benchmark's Markdown notes). Memory only: no paired timing. In a probe build it also keeps the woken pass's
 * earlyWakeMs, the worker's check and writes at the wake, which should not grow with the figures (only the changed
 * files are written).
 */
async function earlymem(reps: number, hostArgs: string[], docs: BenchDoc[], figures: number, figureMB: number) {
  const side = Math.round(Math.sqrt(figureMB * 1048576));
  const BS = '\\';
  const article = (n: number, words: number) =>
    `${BS}documentclass{article}\n${BS}usepackage{graphicx}\n${BS}begin{document}\n${BS}section{Results}\nThe measured conductivity follows the model${' word'.repeat(words)}.\n` +
    Array.from({ length: n }, (_, i) => `${BS}includegraphics[width=3cm]{fig${i + 1}}\n`).join('') +
    `${BS}end{document}\n`;
  const figureFiles = Array.from({ length: figures }, (_, i) => ({ path: `fig${i + 1}.png`, data: noisePng(side, 7 + i) }));
  const md = docs.find((d) => d.id === 'md');
  const projects: { name: string; job: (words: number) => Promise<CompileJob> }[] = [
    { name: 'article', job: async (w) => job({ main: 'main.tex', files: [{ path: 'main.tex', data: text(article(0, w)) }], engine: 'pdflatex' }) },
    {
      name: `article with ${figures} figures of ${figureMB} MB`,
      job: async (w) => job({ main: 'main.tex', files: [{ path: 'main.tex', data: text(article(figures, w)) }, ...figureFiles], engine: 'pdflatex' }),
    },
    ...(md
      ? [
          {
            name: 'Markdown notes (XeLaTeX)',
            job: async (w: number) => {
              const source = readFileSync(path.join(md.folder, md.main), 'utf8') + ' word'.repeat(w);
              const c = convertMarkdown(source, { sourceName: md.main });
              return (await prepareMarkdownCompile({ fs: nodeFs(md.folder), markdownRel: md.main, latex: c.latex, lineMap: c.lineMap, engine: c.engine, pass: 'quick' })).job;
            },
          },
        ]
      : []),
  ];
  const mb = (bytes: number) => (Number.isFinite(bytes) ? Math.round(bytes / 1048576) : NaN);
  /**
   * On Windows, Node's resident set is the working set, which Windows can trim; the private bytes are the memory the
   * process holds whether in use or not. Read with PowerShell (a measuring tool's, not the extension's), else null.
   */
  const privateBytes = (pid: number | undefined): number | null => {
    if (process.platform !== 'win32' || !pid) {
      return null;
    }
    try {
      const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).PrivateMemorySize64`], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      return Number(out.trim());
    } catch {
      return null;
    }
  };
  const out: Record<string, unknown> = {};
  interface Reading {
    rssMB: number;
    privateMB: number | null;
    /** The highest resident set sampled every 25 ms during the pass and for 1.5 s after it. */
    peakMB: number;
    /** A woken pass only, in a probe build: the worker's check and writes at the wake (earlyWakeMs), else null. */
    wakeMs: number | null;
  }
  for (const project of projects) {
    const rows: { order: string; without: Reading; with: Reading; woken: Reading }[] = [];
    await withService(hostArgs, async (s) => {
      // A first compile gives the state files. Then each round: a quick pass with no early run ("without"), one whose
      // early run then waits ("with"), and one that runs in that early run ("woken", which starts the next one).
      // Change sets under the project's name, as the extension sends them: the figures cross to the engine host once.
      const first = (await s.compile({ ...(await project.job(0)), bibtex: 'auto', maxPasses: 4 }, project.name)).result;
      let state = first.state;
      let words = 1;
      const quickPass = async (kind: 'without' | 'with' | 'woken'): Promise<Reading> => {
        const early = kind !== 'without';
        const j: CompileJob = { ...(await project.job(words++)), state, prepareNext: early ? { early: true } : undefined };
        let peak = 0;
        let sampling = true;
        const sampler = (async () => {
          while (sampling) {
            peak = Math.max(peak, (await s.memory())?.rss ?? 0);
            await sleep(25);
          }
        })();
        const r = (await s.compile(j, project.name)).result;
        state = r.ok ? r.state : state;
        if (kind === 'woken' && r.early?.used !== true) {
          throw new Error(`${project.name}: the woken pass did not run in the early run (${r.early?.reason})`);
        }
        if (early) {
          const t0 = Date.now();
          while ((await s.memory())?.early?.state !== 'waiting') {
            if (Date.now() - t0 > 120000) throw new Error(`${project.name}: the early run did not reach its wait`);
            await sleep(50);
          }
        }
        await sleep(1500);
        sampling = false;
        await sampler;
        await sleep(1500);
        const m = await s.memory();
        if (early !== ((m?.early ?? null) !== null)) throw new Error(`${project.name}: the early run is ${m?.early ? 'there' : 'gone'}`);
        const priv = privateBytes(m?.pid);
        const wake = r.probe?.earlyWakeMs;
        return { rssMB: mb(m?.rss ?? NaN), privateMB: priv === null ? null : mb(priv), peakMB: mb(peak), wakeMs: kind === 'woken' && typeof wake === 'number' ? wake : null };
      };
      for (let rep = 0; rep < reps; rep++) {
        const order: ('without' | 'with' | 'woken')[] = rep % 2 === 0 ? ['without', 'with', 'woken'] : ['with', 'woken', 'without'];
        const got: Partial<Record<'without' | 'with' | 'woken', Reading>> = {};
        for (const o of order) {
          got[o] = await quickPass(o);
        }
        rows.push({ order: order.join(' then '), without: got.without as Reading, with: got.with as Reading, woken: got.woken as Reading });
      }
    });
    const med = (f: (r: (typeof rows)[number]) => number | null) => {
      const xs = rows.map(f).filter((x): x is number => x !== null && Number.isFinite(x));
      return xs.length > 0 ? { median: median(xs), range: `${Math.min(...xs)} to ${Math.max(...xs)}` } : null;
    };
    out[project.name] = {
      // The early run's worker, waiting: the resident set (the working set on Windows) and the private bytes, with and without.
      secondSpareMB: med((r) => r.with.rssMB - r.without.rssMB),
      secondSparePrivateMB: med((r) => (r.with.privateMB !== null && r.without.privateMB !== null ? r.with.privateMB - r.without.privateMB : null)),
      // The peak during a woken pass and the next early run's start, above the state with no early run.
      peakAboveWithoutMB: med((r) => r.woken.peakMB - r.without.rssMB),
      peakMB: med((r) => r.woken.peakMB),
      // The wake's own time (a probe build; a reading on the machine as it was, not a paired timing).
      wakeMs: med((r) => r.woken.wakeMs),
      rows,
    };
    console.log(project.name, JSON.stringify({ ...(out[project.name] as Record<string, unknown>), rows: undefined }));
  }
  return {
    summary: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { secondSpareMB: (v as { secondSpareMB: unknown }).secondSpareMB, secondSparePrivateMB: (v as { secondSparePrivateMB: unknown }).secondSparePrivateMB, peakAboveWithoutMB: (v as { peakAboveWithoutMB: unknown }).peakAboveWithoutMB }])),
    figures: { count: figures, eachMB: Math.round(figureFiles[0]?.data.length / 1048576) },
    projects: out,
  };
}

async function main() {
  const args = process.argv.slice(2);
  // The experiment's name comes first; the options follow (each read by name, so none is taken for another's value).
  const name = args[0];
  if (!name || name.startsWith('--')) {
    console.error('give the experiment first: fmt, xefont, map, rerun, restore or earlymem');
    process.exit(2);
  }
  const reps = option(args, '--reps', 7, true);
  if (!Number.isInteger(reps) || reps < 1) {
    console.error(`--reps needs a whole number of at least 1, not ${reps}`);
    process.exit(2);
  }
  const hostArgs: string[] = [];
  args.forEach((a, i) => {
    if (a === '--host-arg') {
      const v = args[i + 1];
      if (v === undefined) {
        console.error('--host-arg needs a value');
        process.exit(2);
      }
      hostArgs.push(v);
    }
  });
  const out = path.resolve(option(args, '--out', defaultOut));
  const release = name === 'restore' ? () => undefined : takeLock(`experiment ${name}`);
  if (name !== 'restore' && name !== 'earlymem') {
    requireProbeBuild();
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'livemd2tex-speed-exp-'));
  let result: unknown;
  try {
    const docs = await materializeBenchSet(tmp);
    const pick = (ids: string[]) => docs.filter((d) => ids.includes(d.id));
    switch (name) {
      case 'fmt': result = await fmt(reps, hostArgs); break;
      case 'xefont': result = await xefont(reps, hostArgs); break;
      case 'map': {
        const mapFile = option(args, '--map', '');
        if (!mapFile) {
          throw new Error('map needs --map FILE (the trimmed map)');
        }
        result = await map(reps, hostArgs, pick(['article', 'bib', 'long']), readFileSync(mapFile, 'utf8'));
        break;
      }
      case 'rerun': result = await rerun(hostArgs, pick(['bib', 'beamer', 'long'])); break;
      case 'restore': result = restore(reps); break;
      case 'earlymem': result = await earlymem(reps, hostArgs, docs, option(args, '--figures', 6, true), option(args, '--figure-mb', 16, true)); break;
      default: throw new Error(`unknown experiment ${name}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  release();
  mkdirSync(out, { recursive: true });
  const file = path.join(out, `exp-${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, `${JSON.stringify({ name, hostArgs, runtime: process.versions, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('LIVEMD2TEX_SPEED_'))), result }, null, 1)}\n`);
  const r = result as { summary?: unknown };
  console.log(JSON.stringify(r.summary ?? (name === 'restore' ? result : '(see file)'), null, 1));
  console.log(`results: ${shown(file)}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
