// The next quick pass started early (src/engine-host/engine/nextPass.ts): the parts the worker and the engine host
// share, on a fake module and fake file systems, and a pin of the shape of the Emscripten glue's in-memory file system
// that the main file's read relies on (stream_ops.read, contents, usedBytes, lookupPath), so that an Emscripten
// update that changes it fails here, loudly.

import * as assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { nextPassContext, prepareNextFor, prepareCompile, type NextPassContext } from '../../src/extension/compile/pipeline';
import {
  blockLine,
  CONTROL,
  docKey,
  earlyBudgetMs,
  earlyKey,
  EarlyStop,
  FileRecord,
  installBlockingRead,
  installRecord,
  jobFileMap,
  matchProblem,
  notEligible,
  pathList,
  reachLimitMs,
  STATE,
  tooOld,
  ageLimitMs,
  waitForHandOver,
  wakeProblem,
  type MemNode,
  type RecordedFS,
} from '../../src/engine-host/engine/nextPass';
import type { CompileJob } from '../../src/shared/engineJobs';
import { root, tempFolder } from '../support/helpers';
import { nodeFs } from '../support/nodeFs';

const BS = '\\';
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const MAIN = `${BS}documentclass{article}\n${BS}usepackage{amsmath}\n${BS}begin{document}\nHello.\n${BS}end{document}\n`;

describe('the next quick pass started early (nextPass.ts)', () => {
  describe('where the early run waits', () => {
    it('at the start of the line that holds \\begin{document}', () => {
      const at = blockLine(enc(MAIN));
      assert.equal(MAIN.slice(at ?? 0, (at ?? 0) + 16), `${BS}begin{document}`);
      assert.equal(blockLine(enc(`${BS}begin{document}x`)), 0);
      assert.equal(blockLine(enc(`a\r\nb ${BS}begin{document}`)), 3, 'the line start, after a CRLF');
      assert.equal(blockLine(enc(`${BS}documentclass{article}\n${BS}input{body}\n`)), null);
      // A \begin{document} in a comment above the real one only makes the run wait sooner.
      assert.equal(blockLine(enc(`x\n% ${BS}begin{document}\n${BS}begin{document}\n`)), 2);
    });
  });

  describe("the main file's read, on a fake node with the glue's MEMFS read", () => {
    /** The glue's MEMFS read (engine.js, MEMFS.stream_ops.read), and FS.read's loop over a stream's position. */
    function memNode(text: string): MemNode {
      const contents = enc(text);
      return {
        contents,
        usedBytes: contents.length,
        // MEMFS's getattr gives the size from usedBytes (engine.js, MEMFS.node_ops.getattr).
        node_ops: { getattr: (n: unknown) => ({ size: (n as MemNode).usedBytes }) },
        stream_ops: {
          read(stream: unknown, buffer: Uint8Array, offset: number, length: number, position: number): number {
            const node = (stream as { node: MemNode }).node;
            if (position >= node.usedBytes) return 0;
            const size = Math.min(node.usedBytes - position, length);
            buffer.set(node.contents.subarray(position, position + size), offset);
            return size;
          },
        },
      };
    }
    function readAll(node: MemNode, chunk: number): { text: string; reads: number[] } {
      // FS.open copies the node's stream operations into the stream (engine.js: `stream_ops: node.stream_ops`).
      const stream = { node, stream_ops: node.stream_ops, position: 0 };
      const out: number[] = [];
      const reads: number[] = [];
      const buf = new Uint8Array(chunk);
      for (;;) {
        const n = stream.stream_ops.read(stream, buf, 0, chunk, stream.position);
        reads.push(n);
        if (n === 0) break;
        out.push(...buf.subarray(0, n));
        stream.position += n;
      }
      return { text: dec(new Uint8Array(out)), reads };
    }

    it('stops at the line with \\begin{document}, waits once, and serves the job\'s text from there on', () => {
      const node = memNode(MAIN);
      const at = blockLine(node.contents) as number;
      const next = MAIN.replace('Hello.', 'Hello, a longer body now.');
      let wakes = 0;
      const read = installBlockingRead(node, at, () => {
        wakes++;
        return enc(next);
      });
      assert.equal(read.woken(), false);
      const { text, reads } = readAll(node, 16);
      assert.equal(text, next);
      assert.equal(wakes, 1);
      assert.equal(read.woken(), true);
      assert.equal(node.usedBytes, enc(next).length);
      // No read before the wake crossed the line: the reads up to it were cut there.
      let pos = 0;
      for (const n of reads) {
        if (pos < at) {
          assert.ok(pos + n <= at, `a read crossed the wait (${pos}+${n} > ${at})`);
        }
        pos += n;
      }
    });

    it("watches the main file's size and date: a stat that an open follows is a lookup; one that none follows is marked", () => {
      const stat = (node: MemNode) => (node.node_ops.getattr(node) as { size: number }).size;
      const open = (node: MemNode) => (node.stream_ops.open as (s: unknown) => void)({ node });
      const node = memNode(MAIN);
      const at = blockLine(node.contents) as number;
      const read = installBlockingRead(node, at, () => enc(MAIN.replace('Hello.', 'Hello again.')));
      // What every run does: web2c looks the file up and opens it to read its first line, then TeX does the same.
      for (let i = 0; i < 2; i++) {
        stat(node);
        open(node);
        node.stream_ops.read({ node, stream_ops: node.stream_ops }, new Uint8Array(8), 0, 8, 0);
      }
      assert.equal(read.statBeforeWake(), false);
      // \pdffilesize: kpathsea's lookup, then a stat of its own, and no open: marked (two stats in a row).
      assert.equal(stat(node), enc(MAIN).length, 'the early run\'s size, not the job\'s');
      stat(node);
      assert.equal(read.statBeforeWake(), true);
      // A single stat with no open before the wake counts too.
      const lone = memNode(MAIN);
      const loneRead = installBlockingRead(lone, at, () => enc(MAIN));
      stat(lone);
      assert.equal(loneRead.statBeforeWake(), true);
      // The node got operations of its own: the glue's shared table is untouched.
      const other = memNode(MAIN);
      const shared = other.node_ops;
      installBlockingRead(other, at, () => enc(MAIN));
      assert.notEqual(other.node_ops, shared);
      assert.equal(Object.keys(shared).join(), 'getattr');
    });

    it('a stat after the wake is not marked: it sees the job\'s text', () => {
      const node = memNode(MAIN);
      const next = MAIN.replace('Hello.', 'Hello again.');
      const read = installBlockingRead(node, blockLine(node.contents) as number, () => enc(next));
      readAll(node, 16);
      assert.equal((node.node_ops.getattr(node) as { size: number }).size, enc(next).length);
      assert.equal(read.statBeforeWake(), false);
    });

    it('refuses a job whose main file differs before that line, before serving a byte of it', () => {
      const node = memNode(MAIN);
      const at = blockLine(node.contents) as number;
      installBlockingRead(node, at, () => enc(MAIN.replace('amsmath', 'amssymb')));
      assert.throws(() => readAll(node, 4096), /differs before the line/);
    });

    it('a cancel at the wait (the wake throws) ends the read with that error', () => {
      const node = memNode(MAIN);
      installBlockingRead(node, blockLine(node.contents) as number, () => {
        throw new EarlyStop('cancelled at the wait');
      });
      assert.throws(() => readAll(node, 4096), /cancelled at the wait/);
    });
  });

  describe('the wait: the control word, the claim and the hand-over', () => {
    const shared = () => {
      const sab = new SharedArrayBuffer(8);
      return new Int32Array(sab, 0, 2);
    };
    it('GO: the run claims it (TAKEN), takes the job from the port and marks itself woken', () => {
      const words = shared();
      Atomics.store(words, 0, CONTROL.GO);
      let told = 0;
      const got = waitForHandOver(words, () => ({ message: { job: { id: 7 } } }), () => told++);
      assert.equal((got.job as { id: number }).id, 7);
      assert.equal(told, 1, 'the host is told the run waits');
      assert.equal(Atomics.load(words, 0), CONTROL.TAKEN);
      assert.equal(Atomics.load(words, 1), STATE.WOKE);
    });
    it('CANCEL (the cancel word), or a GO the host took back: EarlyStop', () => {
      const words = shared();
      Atomics.store(words, 0, CONTROL.CANCEL);
      assert.throws(() => waitForHandOver(words, () => undefined, () => undefined), EarlyStop);
      assert.equal(Atomics.load(words, 1), STATE.WAITING);
    });
    it('the host takes a GO back only while the run has not claimed it', () => {
      const words = shared();
      Atomics.store(words, 0, CONTROL.GO);
      assert.equal(Atomics.compareExchange(words, 0, CONTROL.GO, CONTROL.CANCEL), CONTROL.GO, 'taken back');
      Atomics.store(words, 0, CONTROL.TAKEN);
      assert.equal(Atomics.compareExchange(words, 0, CONTROL.GO, CONTROL.CANCEL), CONTROL.TAKEN, 'the run had it: not taken back');
    });
    it('a GO with no job on the port ends the run (it never runs another job than the host gave)', () => {
      const words = shared();
      Atomics.store(words, 0, CONTROL.GO);
      assert.throws(() => waitForHandOver(words, () => undefined, () => undefined), /hand-over did not come/);
    });
  });

  describe('the record of what TeX looked up and opened before the wake', () => {
    /** A file system with lookupPath and open as the glue has them: a missing path throws, or answers no node with noent_okay. */
    function fakeFs(files: Set<string>, cwd = '/project'): RecordedFS & { opened: string[] } {
      const fs = {
        opened: [] as string[],
        cwd: () => cwd,
        lookupPath(p: string, opts: Record<string, unknown> = {}) {
          const full = p.startsWith('/') ? p : `${cwd}/${p}`;
          if (opts.parent) return { path: path.posix.dirname(full), node: {} };
          if (files.has(full) || [...files].some((f) => f.startsWith(`${full}/`))) return { path: full, node: {} };
          if (opts.noent_okay) return { path: full };
          throw Object.assign(new Error('ENOENT'), { errno: 44 });
        },
        open(p: string | object) {
          fs.opened.push(String(p));
          return {};
        },
      };
      return fs;
    }

    it('records lookups (found or not) and opens under the project and package folders, only while active', () => {
      const record = new FileRecord(['/project', '/texmf-home']);
      const fs = fakeFs(new Set(['/project/main.tex', '/project/macros.tex', '/texmf-home/tex/latex/a/a.sty']));
      installRecord(fs, record);
      fs.lookupPath('macros.tex');
      record.active = true;
      fs.lookupPath('macros.tex');
      assert.throws(() => fs.lookupPath('missing.tex'));
      fs.lookupPath('noent.tex', { noent_okay: true });
      fs.lookupPath('/texlive/texmf-dist/tex/latex/base/article.cls', { noent_okay: true });
      fs.lookupPath('/texmf-home/tex/latex/a/a.sty');
      fs.lookupPath('/project/x', { parent: true });
      fs.open('main.idx', 577); // O_WRONLY|O_CREAT|O_TRUNC
      fs.open('main.toc', 0);
      fs.open('main.toc', 'w');
      fs.open('main.aux', 'r');
      assert.deepEqual(
        [...record.lookedUp],
        [
          ['/project/macros.tex', true],
          ['/project/missing.tex', false],
          ['/project/noent.tex', false],
          ['/texmf-home/tex/latex/a/a.sty', true],
        ],
      );
      assert.deepEqual([...record.writeOpened], [
        ['/project/main.idx', false],
        ['/project/main.toc', true],
      ]);
      assert.deepEqual([...record.readOpened], ['/project/main.toc', '/project/main.aux']);
      assert.equal(fs.opened.length, 4, 'every open still reaches the file system');
      record.active = false;
      fs.lookupPath('chapter.tex', { noent_okay: true });
      assert.equal(record.lookedUp.has('/project/chapter.tex'), false);
    });
  });

  describe("the worker's check at the wake", () => {
    const job = (files: Record<string, string>, state: Record<string, string> = {}, texmf: Record<string, string> = {}) =>
      jobFileMap(
        {
          files: Object.entries(files).map(([p, d]) => ({ path: p, data: enc(d) })),
          state: Object.entries(state).map(([p, d]) => ({ path: p, data: enc(d) })),
          texmfFiles: Object.entries(texmf).map(([p, d]) => ({ path: p, data: enc(d) })),
        },
        '/project',
        '/texmf-home',
      );
    const now = (files: Record<string, string>) => ({ bytes: (p: string) => (p in files ? enc(files[p]) : null) });
    const recordOf = (lookups: [string, boolean][], writes: [string, boolean][] = []) => {
      const r = new FileRecord(['/project', '/texmf-home']);
      for (const [p, f] of lookups) r.lookedUp.set(p, f);
      for (const [p, read] of writes) r.writeOpened.set(p, read);
      return r;
    };

    it('passes when every file looked up holds the job\'s bytes, and leaves out the main file and folders', () => {
      const r = recordOf([['/project/main.tex', true], ['/project/macros.tex', true], ['/project', true], ['/project/x.sty', false]]);
      const check = wakeProblem(r, '/project/main.tex', now({ '/project/macros.tex': 'm', '/project/main.tex': 'old' }), job({ 'main.tex': 'new', 'macros.tex': 'm' }));
      assert.ok('keep' in check);
    });
    it('a file looked up before the wake that changed, appeared or went: thrown away, a cause that need not repeat', () => {
      const j = job({ 'main.tex': 'x', 'macros.tex': 'm2' });
      const changed = wakeProblem(recordOf([['/project/macros.tex', true]]), '/project/main.tex', now({ '/project/macros.tex': 'm1' }), j);
      assert.deepEqual(changed, { problem: 'macros.tex changed', repeats: false });
      const appeared = wakeProblem(recordOf([['/project/macros.tex', false]]), '/project/main.tex', now({}), j);
      assert.deepEqual(appeared, { problem: 'macros.tex is there now', repeats: false });
      const folder = wakeProblem(recordOf([['/project/sub', false]]), '/project/main.tex', now({}), job({ 'main.tex': 'x', 'sub/a.tex': 'a' }));
      assert.equal('problem' in folder && folder.problem, 'sub is there now');
      const gone = wakeProblem(recordOf([['/project/old.tex', true]]), '/project/main.tex', now({ '/project/old.tex': 'o' }), j);
      assert.deepEqual(gone, { problem: 'old.tex is gone', repeats: false });
      const pkg = wakeProblem(recordOf([['/texmf-home/tex/latex/a/a.sty', true]]), '/project/main.tex', now({ '/texmf-home/tex/latex/a/a.sty': 'v1' }), job({ 'main.tex': 'x' }, {}, { 'tex/latex/a/a.sty': 'v2' }));
      assert.equal('problem' in pkg && pkg.problem, 'tex/latex/a/a.sty changed');
    });
    it('\\makeindex: a carried state file opened for writing without reading it first is left as the run made it', () => {
      const check = wakeProblem(recordOf([['/project/main.idx', true]], [['/project/main.idx', false]]), '/project/main.tex', now({ '/project/main.idx': '' }), job({ 'main.tex': 'x' }, { 'main.idx': 'old entries' }));
      assert.ok('keep' in check);
      assert.deepEqual([...check.keep], ['/project/main.idx']);
    });
    it('a carried state file written after reading it, or any carried project file written: thrown away, a cause that repeats', () => {
      const read = wakeProblem(recordOf([], [['/project/main.toc', true]]), '/project/main.tex', now({}), job({ 'main.tex': 'x' }, { 'main.toc': 't' }));
      assert.deepEqual(read, { problem: 'the preamble wrote main.toc, which the job carries (after reading it)', repeats: true });
      const project = wakeProblem(recordOf([], [['/project/data.csv', false]]), '/project/main.tex', now({}), job({ 'main.tex': 'x', 'data.csv': '1,2' }));
      assert.deepEqual(project, { problem: 'the preamble wrote data.csv, which the job carries', repeats: true });
    });
    it('a file the run made itself (not carried: the .log, filecontents data) is no difference', () => {
      const check = wakeProblem(recordOf([['/project/main.log', false], ['/project/data.txt', false]], [['/project/main.log', false], ['/project/data.txt', false]]), '/project/main.tex', now({ '/project/main.log': 'log' }), job({ 'main.tex': 'x' }));
      assert.ok('keep' in check);
    });
  });

  describe('the match in the host', () => {
    const base = (): CompileJob => ({
      id: 1,
      main: 'main.tex',
      files: [
        { path: 'main.tex', data: enc(MAIN) },
        { path: 'chapter.tex', data: enc('c') },
      ],
      state: [{ path: 'main.aux', data: enc('\\relax\n') }],
      texmfFiles: [{ path: 'tex/latex/a/a.sty', data: enc('a') }],
      project: { key: 'K', base: null, version: 1, removed: [] },
      engine: 'pdflatex',
      bibtex: 'never',
      maxPasses: 1,
      synctex: true,
      prepareNext: { early: true },
      dataImages: [{ id: 'extra', version: '1', sha256: 'abc', data: 'd', index: 'i' }],
      knownImages: ['extra@1#abc', 'other@2#def'],
    });
    const env = { SOURCE_DATE_EPOCH: '1700000000', FORCE_SOURCE_DATE: '1' };
    const key = earlyKey(base(), blockLine(enc(MAIN)) as number, env, 1);
    const problem = (change: (j: CompileJob) => CompileJob, e: Record<string, string> = env, gen = 1) => matchProblem(key, change(base()), e, gen);

    it('the same job with another body, another job id, other bytes of files the host does not check: a match', () => {
      assert.equal(problem((j) => ({ ...j, id: 99, files: [{ path: 'main.tex', data: enc(MAIN.replace('Hello.', 'Hello again.')) }, { path: 'chapter.tex', data: enc('changed') }] })), null);
      assert.equal(problem((j) => ({ ...j, state: [{ path: 'main.aux', data: enc('other bytes') }], knownImages: ['other@2#def', 'extra@1#abc'] })), null);
      assert.equal(problem((j) => ({ ...j, bibChanged: true })), null);
    });
    const parts: [string, (j: CompileJob) => CompileJob, RegExp][] = [
      ['no prepareNext', (j) => ({ ...j, prepareNext: undefined }), /does not ask/],
      ['prepareNext without early (the preamble format only)', (j) => ({ ...j, prepareNext: { preamble: true } }), /does not ask/],
      ['a full pass', (j) => ({ ...j, maxPasses: 4 }), /not a quick pass/],
      ['bibtex auto', (j) => ({ ...j, bibtex: 'auto' }), /not a quick pass/],
      ['shell escape forced', (j) => ({ ...j, forceShellEscape: true }), /fixture-only/],
      ['explicit steps', (j) => ({ ...j, steps: [] }), /fixture-only/],
      ['read-back files', (j) => ({ ...j, readBack: ['a'] }), /fixture-only/],
      ['new files returned', (j) => ({ ...j, returnNewFiles: true }), /fixture-only/],
      ['another project', (j) => ({ ...j, project: { key: 'L', base: null, version: 1, removed: [] } }), /another document/],
      ['another main file', (j) => ({ ...j, main: 'chapter.tex' }), /another document/],
      ['the engine', (j) => ({ ...j, engine: 'xelatex' }), /another engine/],
      ['SyncTeX', (j) => ({ ...j, synctex: false }), /another engine/],
      ['the images in another order or another image', (j) => ({ ...j, dataImages: [] }), /data image/],
      ['the installed images', (j) => ({ ...j, knownImages: ['extra@1#abc'] }), /data image/],
      ['the preamble', (j) => ({ ...j, files: [{ path: 'main.tex', data: enc(MAIN.replace('amsmath', 'amssymb')) }, j.files[1]] }), /the preamble changed/],
      ['a main file shorter than the preamble', (j) => ({ ...j, files: [{ path: 'main.tex', data: enc('x') }, j.files[1]] }), /the preamble changed/],
      ['a project file added', (j) => ({ ...j, files: [...j.files, { path: 'fig.png', data: enc('') }] }), /added, removed or renamed/],
      ['a project file renamed', (j) => ({ ...j, files: [j.files[0], { path: 'chapter2.tex', data: enc('c') }] }), /added, removed or renamed/],
      ['a carried state file removed', (j) => ({ ...j, state: [] }), /added, removed or renamed/],
      ['a package folder file added', (j) => ({ ...j, texmfFiles: [...(j.texmfFiles ?? []), { path: 'tex/latex/b/b.sty', data: enc('') }] }), /added, removed or renamed/],
    ];
    for (const [what, change, reason] of parts) {
      it(`throws the early run away: ${what}`, () => {
        assert.match(problem(change) ?? 'matched', reason);
      });
    }
    it('throws it away for another environment override or another engine load', () => {
      assert.match(problem((j) => j, { SOURCE_DATE_EPOCH: '1' }) ?? 'matched', /engine load/);
      assert.match(problem((j) => j, env, 2) ?? 'matched', /engine load/);
    });
    it('the document key and the path lists', () => {
      assert.equal(docKey(base()), 'K\nmain.tex');
      assert.equal(docKey({ main: 'main.tex' }), '\nmain.tex');
      assert.equal(pathList({ files: [{ path: 'b', data: enc('') }, { path: 'a', data: enc('') }], state: [{ path: 'a.aux', data: enc('') }] }), 'a\na.aux\nb\n\u0000\n');
      assert.equal(notEligible(base()), null);
    });
  });

  describe('the time limits', () => {
    it('the budget to reach the wait: 3 times the last TeX time, at least 2 s', () => {
      assert.equal(earlyBudgetMs(100), 2000);
      assert.equal(earlyBudgetMs(1000), 3000);
      assert.equal(earlyBudgetMs(4000), 12000);
    });
    it('a job handed to a run in its preamble: 1.5 times the last time to the wait (or the last TeX time and worker start)', () => {
      assert.equal(reachLimitMs(300, 1000, 200), 450);
      assert.equal(reachLimitMs(undefined, 1000, 200), 1800);
    });
    it('the age limit: more than 5 minutes, or another day', () => {
      const t = new Date(2026, 10, 2, 12, 0, 0);
      assert.equal(tooOld(t, new Date(t.getTime() + 5 * 60 * 1000)), false);
      assert.equal(tooOld(t, new Date(t.getTime() + 5 * 60 * 1000 + 1)), true);
      const late = new Date(2026, 10, 2, 23, 59, 0);
      assert.equal(tooOld(late, new Date(late.getTime() + 2 * 60 * 1000)), true, 'past midnight');
      assert.equal(tooOld(t, new Date(t.getTime() + 400), 300), true, 'a shorter limit (a test)');
    });
    it('the timer that ends an early run at its age: 5 minutes, or midnight when that comes first', () => {
      assert.equal(ageLimitMs(new Date(2026, 10, 2, 12, 0, 0)), 5 * 60 * 1000);
      assert.equal(ageLimitMs(new Date(2026, 10, 2, 23, 58, 0)), 2 * 60 * 1000);
      assert.equal(ageLimitMs(new Date(2026, 10, 2, 12, 0, 0), 300), 300);
    });
  });

  describe('when a job asks for an early run (pipeline.ts, prepareNextFor, nextPassContext)', () => {
    it("the runner's context: an untrusted workspace never asks, whatever the setting, the mode or the pass", async () => {
      const dir = tempFolder('livemd2tex-nextpass-trust-');
      writeFileSync(path.join(dir, 'main.tex'), MAIN);
      const fs = nodeFs(dir);
      for (const setting of ['off', 'pdflatex', 'all']) {
        for (const compileOn of ['pause', 'save']) {
          const read = <T>(key: string, fallback: T): T => ((key === 'nextPassEarly' ? setting : key === 'compileOn' ? compileOn : fallback) as T);
          const context = nextPassContext(false, read);
          assert.equal(context.trusted, false);
          for (const pass of ['quick', 'full'] as const) {
            const p = await prepareCompile({ fs, mainRel: 'main.tex', engineSetting: 'pdflatex', pass, nextPass: context });
            assert.equal(p.job.prepareNext, undefined, `${setting}, ${compileOn}, ${pass}`);
          }
        }
      }
      // Trusted, live, the setting on: a quick pass asks.
      const on = nextPassContext(true, <T>(key: string, fallback: T): T => ((key === 'nextPassEarly' ? 'all' : key === 'compileOn' ? 'pause' : fallback) as T));
      assert.deepEqual((await prepareCompile({ fs, mainRel: 'main.tex', engineSetting: 'pdflatex', pass: 'quick', nextPass: on })).job.prepareNext, { early: true });
    });
    it('the default is pdflatex: package.json, the pipeline and the docs agree, and preambleFormat stays off', () => {
      const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
        contributes: { configuration: { properties: Record<string, { default: unknown; enum?: string[] }> } };
      };
      const props = pkg.contributes.configuration.properties;
      assert.equal(props['livemd2tex.nextPassEarly'].default, 'pdflatex');
      assert.ok(props['livemd2tex.nextPassEarly'].enum?.includes('off'), 'off is still a choice');
      assert.equal(props['livemd2tex.preambleFormat'].default, false);
      // With no value set, the runner's context is the package's default: a pdfLaTeX quick pass asks, a XeLaTeX one does not.
      const unset = nextPassContext(true, <T>(_key: string, fallback: T): T => fallback);
      assert.equal(unset.setting, props['livemd2tex.nextPassEarly'].default);
      assert.equal(unset.preambleFormat, false);
      assert.deepEqual(prepareNextFor({ ...unset, pass: 'quick', engine: 'pdflatex' }), { early: true });
      assert.equal(prepareNextFor({ ...unset, pass: 'quick', engine: 'xelatex' }), undefined);
    });
    it('the runner gives nextPassContext the workspace\'s own trust and its settings, at each compile', () => {
      const runner = readFileSync(path.join(root, 'src', 'extension', 'compile', 'runner.ts'), 'utf8');
      assert.match(runner, /return nextPassContext\(vscode\.workspace\.isTrusted, config\);/);
      assert.equal((runner.match(/nextPass: this\.nextPass\(\)/g) ?? []).length, 2, 'both prepare calls (LaTeX and Markdown) pass it');
    });
    const on: NextPassContext = { trusted: true, compileOn: 'pause', setting: 'all' };
    it('only trusted, live, quick, and with the setting covering the engine', () => {
      assert.deepEqual(prepareNextFor({ ...on, pass: 'quick', engine: 'pdflatex' }), { early: true });
      assert.deepEqual(prepareNextFor({ ...on, pass: 'quick', engine: 'xelatex' }), { early: true });
      assert.equal(prepareNextFor({ ...on, trusted: false, pass: 'quick', engine: 'pdflatex' }), undefined, 'Restricted Mode');
      assert.equal(prepareNextFor({ ...on, compileOn: 'save', pass: 'quick', engine: 'pdflatex' }), undefined, '"On save" mode');
      assert.equal(prepareNextFor({ ...on, pass: 'full', engine: 'pdflatex' }), undefined, 'a full pass');
      assert.equal(prepareNextFor({ ...on, setting: 'off', pass: 'quick', engine: 'pdflatex' }), undefined, 'the setting off');
      assert.deepEqual(prepareNextFor({ ...on, setting: 'pdflatex', pass: 'quick', engine: 'pdflatex' }), { early: true });
      assert.equal(prepareNextFor({ ...on, setting: 'pdflatex', pass: 'quick', engine: 'xelatex' }), undefined, 'pdfLaTeX only');
    });
    it('"On save" mode: no job asks, quick or full', async () => {
      const dir = tempFolder('livemd2tex-nextpass-');
      writeFileSync(path.join(dir, 'main.tex'), MAIN);
      const fs = nodeFs(dir);
      for (const pass of ['quick', 'full'] as const) {
        const p = await prepareCompile({ fs, mainRel: 'main.tex', engineSetting: 'pdflatex', pass, nextPass: { ...on, compileOn: 'save' } });
        assert.equal(p.job.prepareNext, undefined);
      }
      const live = await prepareCompile({ fs, mainRel: 'main.tex', engineSetting: 'pdflatex', pass: 'quick', nextPass: on });
      assert.deepEqual(live.job.prepareNext, { early: true });
      const none = await prepareCompile({ fs, mainRel: 'main.tex', engineSetting: 'pdflatex', pass: 'quick' });
      assert.equal(none.job.prepareNext, undefined, 'a caller that says nothing never asks');
    });
  });

  describe("the glue's in-memory file system, as the pinned engine.js has it", () => {
    /** The pinned glue in ../engine_assets (scripts/engine-assets.mjs); the test skips without it. */
    function glue(ctx: Mocha.Context): string {
      const pins = JSON.parse(readFileSync(path.join(root, 'engine', 'pins.json'), 'utf8')) as { sources: { id: string; folder: string }[] };
      const folder = pins.sources.find((s) => s.id === 'livemd2tex-engine')?.folder ?? '';
      const file = path.join(root, '..', 'engine_assets', folder, 'engine.js');
      if (!existsSync(file)) {
        ctx.skip();
      }
      return readFileSync(file, 'utf8');
    }
    it('a file node holds its bytes in contents, up to usedBytes, and MEMFS reads them from there', function () {
      const js = glue(this);
      assert.match(js, /node\.usedBytes = 0;/);
      assert.match(js, /node\.contents = MEMFS\.emptyFileContents \?\?= new Uint8Array\(0\);/);
      assert.match(js, /read\(stream, buffer, offset, length, position\) \{\s*var contents = stream\.node\.contents;\s*if \(position >= stream\.node\.usedBytes\) return 0;\s*var size = Math\.min\(stream\.node\.usedBytes - position, length\);\s*buffer\.set\(contents\.subarray\(position, position \+ size\), offset\);/);
    });
    it('FS.open copies the node\'s stream operations into the stream, and FS.read calls the stream\'s read', function () {
      const js = glue(this);
      assert.match(js, /stream_ops: node\.stream_ops,/);
      assert.match(js, /var bytesRead = stream\.stream_ops\.read\(stream, buffer, offset, length, position\);/);
    });
    it('FS.lookupPath resolves a relative path against FS.cwd(), and FS.open looks up with noent_okay', function () {
      const js = glue(this);
      assert.match(js, /if \(!PATH\.isAbs\(path\)\) \{\s*path = FS\.cwd\(\) \+ "\/" \+ path;/);
      assert.match(js, /var lookup = FS\.lookupPath\(path, \{\s*follow: !\(flags & 131072\),\s*noent_okay: true\s*\}\);/);
      assert.match(js, /cwd: \(\) => FS\.currentPath,/);
    });
    it("FS.stat asks the node's getattr, which gives a file's size from usedBytes; FS.open calls the stream's open, which MEMFS files lack", function () {
      const js = glue(this);
      assert.match(js, /stat\(path, dontFollow = false\) \{\s*var lookup = FS\.lookupPath\(path, \{\s*follow: !dontFollow\s*\}\);\s*var node = lookup\.node;\s*var getattr = FS\.checkOpExists\(node\.node_ops\.getattr, 63\);\s*return getattr\(node\);/);
      assert.match(js, /\} else if \(FS\.isFile\(node\.mode\)\) \{\s*attr\.size = node\.usedBytes;/);
      assert.match(js, /if \(stream\.stream_ops\.open\) \{\s*stream\.stream_ops\.open\(stream\);\s*\}/);
      assert.match(js, /file: \{\s*node: \{\s*getattr: MEMFS\.node_ops\.getattr,\s*setattr: MEMFS\.node_ops\.setattr\s*\},\s*stream: \{\s*llseek: MEMFS\.stream_ops\.llseek,\s*read: MEMFS\.stream_ops\.read,\s*write: MEMFS\.stream_ops\.write,\s*mmap: MEMFS\.stream_ops\.mmap,\s*msync: MEMFS\.stream_ops\.msync\s*\}/);
    });
  });
});
