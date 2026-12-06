// The GitHub Actions workflows (.github/workflows), which run on GitHub: each one parses,
// and the matrix is the one docs/DESIGN.md#store-and-packaging sets for the private phase (Linux x64 and arm64 and Windows x64 on
// every push; Windows arm64 and Apple Silicon on release candidates), with the floor test on VS Code 1.123 and
// the marker scan over the whole history.
// Also: each workflow's jobs and their order, the data release job's steps, the test-inputs job, and the coverage
// workflow's rules: the arXiv jobs never run and no choice names them; no document in an artifact; no token in a
// checkout; no cache saved by the compile job; sudo in two lines only, the reference's without network.

import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { parse } from 'yaml';
import { importScript, root } from '../support/helpers';

type Workflow = { on: Record<string, unknown>; jobs: Record<string, Record<string, unknown>> };
const folder = path.join(root, '.github', 'workflows');
const load = (name: string) => parse(readFileSync(path.join(folder, name), 'utf8')) as Workflow;

describe('GitHub Actions workflows', () => {
  it('every workflow parses and asks only for read access to the repository, but the release job', () => {
    const files = readdirSync(folder).filter((f) => f.endsWith('.yml'));
    assert.deepEqual(files.sort(), ['bundle.yml', 'ci.yml', 'coverage.yml', 'engine.yml', 'floor.yml', 'references.yml', 'release-package.yml', 'release-sources.yml', 'test-inputs.yml', 'test-runner.yml']);
    for (const f of files) {
      const w = load(f) as Workflow & { permissions?: Record<string, string> };
      // The coverage measurement also reads another run's artifacts (the bundle's data packages); the release job
      // attaches files to a release, which needs write access to the contents.
      const want = f === 'coverage.yml' ? { contents: 'read', actions: 'read' } : f === 'release-sources.yml' ? { contents: 'write' } : { contents: 'read' };
      assert.deepEqual(w.permissions, want, f);
      assert.doesNotMatch(readFileSync(path.join(folder, f), 'utf8'), /git push|git remote add|vsce publish|ovsx publish/, f);
    }
  });

  it('the private-phase matrix: three runners on main and pull requests, Linux x64 weekly, two more on release candidates', () => {
    const ci = load('ci.yml') as Workflow & { on: { push: { branches: string[] }; pull_request: { branches: string[] } } };
    const runners = (job: string) => (ci.jobs[job].strategy as { matrix: { runner: string[] | string } }).matrix.runner;
    const everyPush = String(runners('every-push'));
    assert.ok(everyPush.includes(`github.event_name == 'schedule' && '["ubuntu-latest"]'`), everyPush);
    assert.ok(everyPush.includes(`'["ubuntu-latest", "ubuntu-24.04-arm", "windows-latest"]'`), everyPush);
    assert.deepEqual(runners('release-candidates'), ['windows-11-arm', 'macos-latest']);
    // A branch push is not run twice: pushes run on main (and tags), branches through their pull request.
    assert.deepEqual(ci.on.push.branches, ['main']);
    assert.deepEqual(ci.on.pull_request.branches, ['main']);
    assert.match(String(ci.jobs['release-candidates'].if), /-rc/);
    const markers = JSON.stringify(ci.jobs.markers);
    assert.match(markers, /marker-scan\.mjs --tree/);
    assert.match(markers, /marker-scan\.mjs --history/);
    assert.match(markers, /"fetch-depth":0/);
    // The markers come from a secret; a fork's pull request skips the scan with a notice.
    assert.ok(markers.includes('secrets.LIVEMD2TEX_PRIVATE_MARKERS'));
    assert.match(markers, /::notice::/);
    for (const job of ['every-push', 'release-candidates', 'node-24']) {
      assert.equal(ci.jobs[job].secrets, 'inherit', job);
    }
    assert.equal((ci.jobs['node-24'].with as { 'node-version': string })['node-version'], '24');
  });

  it('the runner job downloads VS Code only with the CI switch, runs Linux under xvfb, and caches the engine inputs by their pins', () => {
    const text = readFileSync(path.join(folder, 'test-runner.yml'), 'utf8');
    assert.match(text, /LIVEMD2TEX_ALLOW_VSCODE_DOWNLOAD: '1'/);
    assert.match(text, /xvfb-run -a npm run test:integration/);
    assert.match(text, /key: engine-assets-\$\{\{ hashFiles\('engine\/pins\.json'\) \}\}/);
    assert.match(text, /npm ci --omit=optional/);
    // The test copy, which holds the core data, is never uploaded.
    assert.ok(text.includes('!out/vsix/*-testcopy.vsix'));
    assert.ok(text.includes('libnss3 libgbm1'));
    assert.ok(text.includes('npm pkg set "engines.vscode=^$VSCODE_VERSION"'));
    // No workflow input inside a run line, and the marker secret only on the scan step.
    assert.doesNotMatch(text, /run: [^\n]*\$\{\{ inputs\./);
    const job = (load('test-runner.yml').jobs.check as { env: Record<string, string>; steps: { name?: string; env?: Record<string, string> }[] });
    assert.equal(job.env.LIVEMD2TEX_PRIVATE_MARKERS, undefined);
    assert.deepEqual(job.steps.filter((s) => s.env?.LIVEMD2TEX_PRIVATE_MARKERS).map((s) => s.name), ['VSIX scans (plain package and test copy)']);
  });

  it('the floor test starts at VS Code 1.123 and lists the version below it', () => {
    const floor = load('floor.yml') as Workflow & { on: { workflow_dispatch: { inputs: { versions: { default: string } } } } };
    const versions = JSON.parse(floor.on.workflow_dispatch.inputs.versions.default) as string[];
    assert.equal(versions[0], '1.123.0');
    assert.ok(versions.length > 1);
    // Each run accepts the version it tests, so an older VS Code fails on an API, not on the engines field.
    assert.equal((floor.jobs.floor.with as { floor: boolean }).floor, true);
  });
  it('the bundle builds by hand only, in jobs that each keep their report; TeX Live is installed only as the reference', () => {
    type Step = { name?: string; run?: string; uses?: string; if?: string; with?: Record<string, unknown> };
    const text = readFileSync(path.join(folder, 'bundle.yml'), 'utf8');
    const bundle = load('bundle.yml');
    const jobs = bundle.jobs as Record<string, { needs?: string; if?: string; 'timeout-minutes'?: number; steps: Step[]; strategy?: { matrix: { shard: string } } }>;
    assert.deepEqual(Object.keys(bundle.on), ['workflow_dispatch']);
    // No workflow input inside a run script: inputs reach scripts through env.
    for (const [name, job] of Object.entries(jobs)) {
      for (const s of job.steps) {
        assert.doesNotMatch(s.run ?? '', /\$\{\{\s*inputs\./, `${name}: ${s.name ?? s.run}`);
      }
    }
    // Split, each with its own time limit; the header gives the minutes.
    assert.deepEqual(Object.keys(jobs), ['pin', 'fetch', 'build', 'closure', 'corpus', 'reference', 'release']);
    for (const [name, job] of Object.entries(jobs)) {
      assert.ok((job['timeout-minutes'] ?? 0) > 0 && (job['timeout-minutes'] ?? 0) <= 150, name);
    }
    assert.match(text, /^# The minutes on 2-vCPU runners, measured on the first run/m);
    assert.deepEqual([jobs.build.needs, jobs.closure.needs, jobs.corpus.needs, jobs.reference.needs], ['fetch', 'build', 'build', 'corpus']);
    const at = (job: string, re: RegExp) => jobs[job].steps.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));
    const run = (job: string) => jobs[job].steps.map((s) => s.run ?? '').join('\n');
    // The pin: gpg verifies TeX Live's signature with the key whose fingerprint the repository pins, and the builder
    // checks the signer against that pin.
    const pins = JSON.parse(readFileSync(path.join(root, 'engine', 'bundle-pins.json'), 'utf8'));
    assert.equal(pins.signingKey.fingerprint, 'C78B82D8C79512F79CC0D7C80D5E5D9106BAB6BC');
    assert.ok(at('pin', /gpg --batch --status-file .* --verify .*texlive\.tlpdb\.sha512\.asc/) >= 0);
    assert.ok(at('pin', /--stage pin --local "\$RUNNER_TEMP\/pin\/tlnet" --signed-sha512 .* --signed-by "\$SIGNED_BY"/) > at('pin', /--verify/));
    assert.match(run('pin'), /require\('\.\/engine\/bundle-pins\.json'\)\.signingKey\.fingerprint/);
    assert.doesNotMatch(text, /C78B82D8/, 'the fingerprint lives in engine/bundle-pins.json only');
    // The archives' cache is restored before the fetch and saved after it even when it fails.
    const restore = at('fetch', /actions\/cache\/restore@/);
    const save = at('fetch', /actions\/cache\/save@/);
    assert.ok(restore >= 0 && restore < at('fetch', /--stage fetch/) && save > at('fetch', /--stage fetch/));
    assert.equal(jobs.fetch.steps[save].if, 'always()');
    assert.equal(jobs.build.steps[at('build', /actions\/cache\/restore@/)].with?.['fail-on-cache-miss'], true);
    // curl downloads (texlive.info's bot check gives Node's fetch a challenge page, and curl the file); the builder
    // only reads the downloaded copy.
    assert.match(run('fetch'), /--curl-config "\$RUNNER_TEMP\/to-fetch\.curl"[\s\S]*curl --parallel [^\n]*-K "\$RUNNER_TEMP\/to-fetch\.curl"[\s\S]*--stage fetch --local "\$CACHE" --out/);
    for (const [name, job] of Object.entries(jobs)) {
      for (const line of job.steps.flatMap((s) => (s.run ?? '').split('\n')).filter((l) => /build-bundle\.mjs --stage (pin|fetch|build)/.test(l))) {
        assert.match(line, /--local /, `${name}: ${line}`);
      }
    }
    // Every job keeps its report, also on a failure; the packages are kept 3 days, the rest 7.
    for (const [name, job] of Object.entries(jobs)) {
      const uploads = job.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@'));
      assert.ok(uploads.some((s) => s.if === 'always()'), `${name} keeps its report`);
      for (const u of uploads) {
        assert.ok(Number(u.with?.['retention-days']) <= 7, `${name}: ${u.with?.name}`);
      }
    }
    assert.equal(jobs.build.steps.find((s) => s.with?.name === 'bundle-packages')?.with?.['retention-days'], 3);
    // Our engine needs no patch, and the builder needs no engine image: the build job stages no data, and no
    // workflow runs the earlier engine's glue patch.
    assert.doesNotMatch(run('build'), /stage-engine\.mjs --data/);
    for (const f of readdirSync(folder).filter((x) => x.endsWith('.yml'))) {
      assert.doesNotMatch(readFileSync(path.join(folder, f), 'utf8'), /engine-patch/, f);
    }
    // The packages' SHA-256 goes into the job summary in the build job, before any other job runs.
    assert.match(run('build'), /sha256sum \.\/\*\.vsix[\s\S]*GITHUB_STEP_SUMMARY/);
    // The closure test: core first, sharded over a matrix, on the packages as they ship.
    assert.equal((bundle.on.workflow_dispatch as { inputs: { closure: { default: string } } }).inputs.closure.default, 'core');
    assert.match(String(jobs.closure.strategy?.matrix.shard), /\[0, 1, 2, 3\]/);
    assert.match(run('closure'), /--stage closure --closure "\$SCOPE" --shard "\$SHARD\/\$SHARDS"/);
    assert.match(run('closure'), /unzip -q .*livemd2tex-\$set-\*\.vsix 'extension\/data\/\*'/);
    // Perl only in the reference job, without root, after its installer was verified; the reference downloads the
    // corpus and the selection, not the packages.
    for (const [name, job] of Object.entries(jobs)) {
      const perl = job.steps.filter((s) => /\bperl\b/.test(s.run ?? ''));
      assert.equal(perl.length, name === 'reference' ? 1 : 0, name);
    }
    assert.doesNotMatch(text, /\bsudo\b/);
    assert.ok(at('reference', /install-tl-unx\.tar\.gz\.sha512\.asc/) < at('reference', /perl \.\/install-tl/));
    assert.match(run('reference'), /sha512sum -c install-tl-unx\.tar\.gz\.sha512/);
    assert.match(run('reference'), /bundle-reference\.mjs --profile "\$TL"/);
    assert.match(run('reference'), /tlmgr" install \$\(node .*bundle-reference\.mjs" --packages /);
    assert.ok(at('reference', /bundle-reference\.mjs --out/) > at('reference', /perl \.\/install-tl/));
    assert.deepEqual(
      jobs.reference.steps.filter((s) => s.uses?.startsWith('actions/download-artifact@')).map((s) => s.with?.name),
      ['bundle-corpus', 'bundle-build'],
    );
    assert.doesNotMatch(text, /scheme-full/);
  });

  it("the data releases: the bundle's release job makes the two data packages' drafts, on main only, by input, after the run's checks, with checked sources", () => {
    type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; if?: string };
    type Job = { needs?: string[]; if?: string; permissions?: Record<string, string>; env?: Record<string, string>; concurrency?: { 'cancel-in-progress': boolean }; 'timeout-minutes': number; steps: Step[] };
    const w = load('bundle.yml') as Workflow & { permissions: Record<string, string> };
    const inputs = (w.on.workflow_dispatch as { inputs: Record<string, { type: string; default: unknown }> }).inputs;
    assert.deepEqual([inputs.release.type, inputs.release.default, inputs.candidate.default], ['boolean', false, '1']);
    // The workflow reads; the release job alone writes, by input, on main, after every check of the run.
    assert.deepEqual(w.permissions, { contents: 'read' });
    const jobs = w.jobs as unknown as Record<string, Job>;
    for (const [name, job] of Object.entries(jobs)) {
      if (name !== 'release') assert.equal(job.permissions, undefined, name);
    }
    const job = jobs.release;
    assert.deepEqual(job.permissions, { contents: 'write' });
    assert.deepEqual(job.needs, ['build', 'closure', 'corpus', 'reference']);
    assert.equal(job.if, "${{ !cancelled() && inputs.job == 'build' && inputs.release && github.ref == 'refs/heads/main' }}");
    assert.equal(job.concurrency?.['cancel-in-progress'], false);
    assert.deepEqual(job.env, { CANDIDATE: '${{ inputs.candidate }}' });
    const rs = job.steps;
    for (const st of rs) {
      assert.doesNotMatch(st.run ?? '', /\$\{\{/, `${st.name}: no expression inside a run script`);
      if (st.uses) assert.match(st.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${st.uses}: pinned by commit`);
    }
    assert.equal(rs.find((st) => /actions\/checkout@/.test(st.uses ?? ''))?.with?.['persist-credentials'], false);
    // First, before anything is fetched: the candidate's form, the branch, and every check of the run passed, with
    // the closure test on both sets.
    assert.match(rs[0].run ?? '', /case "\$CANDIDATE" in/);
    assert.match(rs[0].run ?? '', /\[ "\$GITHUB_REF" = refs\/heads\/main \]/);
    assert.deepEqual(rs[0].env, {
      BUILD: '${{ needs.build.result }}',
      CLOSURE: '${{ needs.closure.result }}',
      CLOSURE_SET: '${{ inputs.closure }}',
      CORPUS: '${{ needs.corpus.result }}',
      REFERENCE: '${{ needs.reference.result }}',
    });
    assert.match(rs[0].run ?? '', /\[ "\$BUILD \$CLOSURE \$CORPUS \$REFERENCE \$CLOSURE_SET" = 'success success success success all' \] \|\| \{\n[^\n]*>&2\n\s+exit 1\n\s*\}/);
    const at = (re: RegExp) => rs.findIndex((st) => re.test(`${st.name ?? ''} ${st.run ?? ''} ${st.uses ?? ''} ${String(st.with?.name ?? '')}`));
    // The order: the build's packages; the plan (the pinned engine, one build); each package's sources listed,
    // downloaded and checked; the files and notes (with the list's completeness); and only then the drafts.
    const order = [
      /download-artifact@[^ ]* bundle-packages/,
      /data-release\.mjs plan --packages "\$RUNNER_TEMP\/packages" --candidate "\$CANDIDATE"/,
      /release-sources\.mjs list --out "\$RUNNER_TEMP\/release\/\$set" --tag "\$tag" "\$vsix"/,
      /curl --fail [^\n]*-K "\$RUNNER_TEMP\/release\/\$set\/sources\.curl"/,
      /release-sources\.mjs check --out "\$RUNNER_TEMP\/release\/\$set"/,
      /data-release\.mjs notes --set "\$set" --tag "\$tag"/,
      /gh release create "\$tag" [^\n]*--draft/,
    ].map(at);
    assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i >= order[k - 1])), order.join(' '));
    const run = rs.map((st) => st.run ?? '').join('\n');
    // Every loop reads its list on descriptor 3, so no command inside can take a line from it.
    const loops = run.match(/while [^\n]*; do/g) ?? [];
    assert.equal(loops.length, 5);
    for (const l of loops) assert.match(l, /^while IFS="\$\(printf '\\t'\)" read -r -u 3 set tag vsix; do$/, l);
    assert.equal((run.match(/\n\s*done 3< "[^"\n]+"/g) ?? []).length, 5);
    assert.doesNotMatch(run, /done < /);
    // Each draft: the package, its sources' tar, sources.json, the pinned tlpdb and its LICENSES/, every file of it:
    // '**' crosses "/" in every unzip build, and the count is compared with the package's before the tar is made.
    assert.match(run, /tar -cf "\$d\/assets\/\$tag-sources\.tar" -C "\$d\/files\/\$set" \./);
    const files = rs.find((st) => st.name === "Each release's files and notes")?.run ?? '';
    const unzipAt = files.indexOf(`unzip -q "$vsix" 'extension/LICENSES/**' -d "$d/licences"`);
    const wantAt = files.indexOf(`want="$(unzip -Z1 "$vsix" | grep -c '^extension/LICENSES/.*[^/]$')"`);
    const gotAt = files.indexOf('got="$(find "$d/licences/extension/LICENSES" -type f | wc -l)"');
    const compareAt = files.indexOf('[ "$got" = "$want" ] || {');
    const tarAt = files.indexOf('tar -cf "$d/assets/$tag-LICENSES.tar" -C "$d/licences/extension" LICENSES');
    assert.ok(unzipAt >= 0 && unzipAt < wantAt && wantAt < gotAt && gotAt < compareAt && compareAt < tarAt, [unzipAt, wantAt, gotAt, compareAt, tarAt].join(' '));
    assert.doesNotMatch(files, /'extension\/LICENSES\/\*'/);
    assert.match(run, /cp "\$vsix" "\$d\/sources\.json" "\$d\/meta\/texlive\.tlpdb\.xz" "\$d\/assets\/"/);
    // The drafts: both tags free before either draft (git ls-remote's 0 is taken, 2 is free, anything else fails),
    // then each draft, which must hold every file by name and size, and exactly two of them.
    const draft = rs.find((st) => st.name === 'The draft releases')?.run ?? '';
    assert.match(draft, /\[ "\$\(wc -l < "\$list"\)" -eq 2 \]/);
    const free = draft.indexOf('git ls-remote --exit-code --tags');
    const taken = draft.indexOf('select(.tag_name ==');
    const firstLoopEnd = draft.indexOf('done 3< "$list"');
    const create = draft.indexOf('gh release create');
    assert.ok(free >= 0 && free < taken && taken < firstLoopEnd && firstLoopEnd < create, [free, taken, firstLoopEnd, create].join(' '));
    assert.match(draft, /s=0\n\s+git ls-remote --exit-code --tags [^\n]* >\/dev\/null \|\| s=\$\?\n\s+case "\$s" in\n\s+0\) [^\n]*exit 1 ;;\n\s+2\) ;;\n\s+\*\) [^\n]*exit 1 ;;\n\s+esac/);
    const view = draft.indexOf(`gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json assets --jq '.assets[] | "\\(.name) \\(.size)"' | sort`);
    const compare = draft.indexOf('[ "$got" = "$want" ] || {');
    assert.ok(create < view && view < compare, [create, view, compare].join(' '));
    assert.match(draft, /want="\$\(cd "\$d\/assets" && for f in \*; do printf '%s %s\\n' "\$f" "\$\(stat -c %s "\$f"\)"; done \| sort\)"/);
    assert.match(draft, /made=\$\(\(made \+ 1\)\)[\s\S]*\[ "\$made" -eq 2 \] \|\| \{/);
    assert.deepEqual(rs.filter((st) => st.env?.GH_TOKEN).map((st) => st.name), ['The draft releases']);
    assert.equal((run.match(/gh release create/g) ?? []).length, 1);
    assert.doesNotMatch(readFileSync(path.join(folder, 'bundle.yml'), 'utf8'), /git push|git tag |gh release (edit|upload|delete)|--latest|--draft=false/);
    // The summary names the release on every line; the report is kept, also when the job fails.
    const summary = rs.find((st) => /in the job summary/.test(st.name ?? ''));
    assert.equal(summary?.if, 'always()');
    assert.match(summary?.run ?? '', /awk -v tag="\$tag" '\{ print \$1 " {2}" tag "\/" \$2 \}' "\$RUNNER_TEMP\/release\/\$set\/assets\.sha256"/);
    assert.match(summary?.run ?? '', /echo "\$tag: not assembled"/);
    assert.equal(rs.find((st) => st.with?.name === 'bundle-release')?.if, 'always()');
  });

  it('the reference installs the collections the bundle draws from and the build\'s packages, all under one folder', async () => {
    const ref = await importScript<{
      referenceProfile(sets: unknown, dir: string): string;
      referencePackages(selection: { core?: string[]; extra?: string[] }): string[];
    }>('scripts/bundle-reference.mjs');
    const sets = JSON.parse(readFileSync(path.join(root, 'engine', 'bundle-sets.json'), 'utf8'));
    const profile = ref.referenceProfile(sets, '/tmp/tl/');
    assert.match(profile, /^selected_scheme scheme-custom\nTEXDIR \/tmp\/tl\n/);
    for (const c of ['collection-basic', 'collection-latex', 'collection-latexextra', 'collection-publishers', 'collection-xetex']) {
      assert.match(profile, new RegExp(`^${c} 1$`, 'm'), c);
    }
    for (const line of profile.split('\n').filter((l) => /^TEXMF/.test(l))) {
      assert.match(line, /^TEXMF[A-Z]* \/tmp\/tl\//, line);
    }
    assert.match(profile, /^tlpdbopt_install_docfiles 0$/m);
    assert.deepEqual(ref.referencePackages({ core: ['latex', 'amsmath'], extra: ['revtex', 'latex', '$(rm -rf /)'] }), ['amsmath', 'latex', 'revtex']);
  });
  it('the coverage measurement runs by hand, asks arXiv nothing, and never keeps a document in an artifact', () => {
    type Step = { name?: string; run?: string; uses?: string; if?: string; id?: string; with?: Record<string, unknown> };
    type Job = { needs?: string | string[]; if?: string | boolean; 'timeout-minutes'?: number; steps: Step[]; concurrency?: { group: string; 'cancel-in-progress': boolean } };
    const text = readFileSync(path.join(folder, 'coverage.yml'), 'utf8');
    const coverage = load('coverage.yml') as Workflow & { permissions: Record<string, string> };
    const jobs = coverage.jobs as Record<string, Job>;
    assert.deepEqual(Object.keys(coverage.on), ['workflow_dispatch']);
    // Read access only; actions: read to take the data packages from a bundle run.
    assert.deepEqual(coverage.permissions, { contents: 'read', actions: 'read' });
    assert.deepEqual(Object.keys(jobs), ['pin', 'sources', 'local', 'texlive', 'compile', 'report']);
    assert.match(text, /^# The minutes, estimated/m);
    for (const [name, job] of Object.entries(jobs)) {
      // GitHub's hosted runners stop a job at 360 minutes.
      assert.ok((job['timeout-minutes'] ?? 0) > 0 && (job['timeout-minutes'] ?? 0) <= 360, name);
      for (const s of job.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) {
        assert.equal(s.with?.['persist-credentials'], false, `${name}: the checkout keeps no token in .git/config`);
      }
      for (const s of job.steps) {
        assert.doesNotMatch(s.run ?? '', /\$\{\{\s*inputs\./, `${name}: ${s.name ?? s.run}`);
      }
    }
    const run = (job: string) => jobs[job].steps.map((s) => s.run ?? '').join('\n');
    const at = (job: string, re: RegExp) => jobs[job].steps.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));

    // The choices: the rehearsal (the default) and the frame without arXiv. The arXiv frame waits for arXiv's
    // permission: its jobs never run (if: false), no choice names it, and every step that would serve it asks for a
    // job that is not a choice.
    const job = (coverage.on as { workflow_dispatch: { inputs: { job: { options: string[]; default: string } } } }).workflow_dispatch.inputs.job;
    assert.deepEqual([job.options, job.default], [['rehearse', 'measure-local'], 'rehearse']);
    assert.equal(jobs.sources.if, false);
    assert.equal(jobs.pin.if, false);
    for (const [name, j] of Object.entries(jobs)) {
      for (const s of j.steps.filter((x) => /inputs\.job == 'measure'(?!-)/.test(String(x.if ?? '')))) {
        assert.ok(/arXiv frame/.test(s.name ?? ''), `${name}: ${s.name} serves the arXiv frame`);
      }
    }
    // Only the sources job, which never runs, holds the arXiv stages; no run line names arXiv's addresses.
    for (const [name] of Object.entries(jobs)) {
      assert.equal(/--stage (sample|fetch)\b/.test(run(name)), name === 'sources', name);
    }
    assert.deepEqual(jobs.sources.concurrency, { group: 'coverage-arxiv', 'cancel-in-progress': false });
    assert.doesNotMatch(Object.keys(jobs).map(run).join('\n'), /arxiv\.org/i, 'the addresses live in engine/coverage-frame.json');

    // The frame without arXiv: the local job draws it from the pinned snapshot and keeps it in the cache, saved also
    // on a failure under a key of its own per attempt; the compile jobs restore this run's newest entry.
    assert.equal(jobs.local.if, "inputs.job == 'measure-local'");
    const localKey = "coverage-local-${{ hashFiles('engine/coverage-local-frame.json', 'engine/bundle-pins.json') }}-${{ github.run_id }}-${{ github.run_attempt }}";
    const localStage = at('local', /--stage local/);
    const localSave = at('local', /Keep the sample/);
    assert.ok(at('local', /The sample of earlier runs/) < localStage && localStage < localSave);
    assert.equal(jobs.local.steps[localSave].if, 'always()');
    assert.equal(jobs.local.steps[localSave].with?.key, localKey);
    // The documentation archives have a cache of their own, which only the local job reads and writes.
    // Its key shares no prefix with the sample's, so deleting "coverage-local-*" leaves the archives alone.
    const archivesKey = "coverage-docarchives-${{ hashFiles('engine/bundle-pins.json') }}-${{ github.run_id }}-${{ github.run_attempt }}";
    const archivesSave = jobs.local.steps[at('local', /Keep the documentation archives/)];
    assert.deepEqual([archivesSave.if, archivesSave.with?.key, archivesSave.with?.path], ['always()', archivesKey, '${{ runner.temp }}/archives']);
    assert.ok(!archivesKey.startsWith('coverage-local-'));
    assert.match(run('local'), /--stage local --dir "\$RUNNER_TEMP\/coverage" --archives "\$RUNNER_TEMP\/archives"/);
    assert.ok(!jobs.compile.steps.some((s) => /coverage-docarchives/.test(String(s.with?.key ?? ''))), 'the compile jobs never restore the archives');
    // The local job's first step asks the snapshot's host for the tlpdb's signed checksum, before any other work.
    const firstRun = jobs.local.steps.findIndex((s) => s.run);
    assert.equal(jobs.local.steps[firstRun].run, 'node scripts/coverage.mjs --stage mirror-check');
    // Every step that runs a coverage stage or coverageRun installs the lockfile first, except the stages known to
    // import no package (profile, mirror-check, and the arXiv frame's templates, sample and fetch): a stage that
    // starts importing one later is caught by default.
    for (const [name, j] of Object.entries(jobs)) {
      const install = j.steps.findIndex((s) => /npm ci --omit=optional/.test(s.run ?? ''));
      for (const [i, s] of j.steps.entries()) {
        const stage = /scripts\/coverage\.mjs --stage ([\w-]+)/.exec(s.run ?? '')?.[1];
        if ((stage && !['profile', 'mirror-check', 'templates', 'sample', 'fetch'].includes(stage)) || /coverageRun\.js/.test(s.run ?? '')) {
          assert.ok(install >= 0 && install < i, `${name}: ${s.name} runs before npm ci`);
        }
      }
    }
    // The bundle run is required: every compile job needs its data packages.
    const inputs = (coverage.on as { workflow_dispatch: { inputs: Record<string, { required?: boolean; default?: string }> } }).workflow_dispatch.inputs;
    assert.equal(inputs.bundle_run.required, true);
    assert.equal(inputs.bundle_run.default, undefined);
    const t0 = (jobs.local.steps[localStage] as Step & { 'timeout-minutes'?: number })['timeout-minutes'] ?? 0;
    assert.ok(t0 > 0 && t0 < (jobs.local['timeout-minutes'] ?? 0), 'the local stage stops before its job, so the save runs');
    const restored = jobs.compile.steps[at('compile', /The frame without arXiv's documents/)];
    assert.equal(restored.if, "inputs.job == 'measure-local'");
    assert.equal(restored.with?.key, localKey);
    assert.equal(restored.with?.['restore-keys'], "coverage-local-${{ hashFiles('engine/coverage-local-frame.json', 'engine/bundle-pins.json') }}-${{ github.run_id }}-");
    assert.equal(restored.with?.['fail-on-cache-miss'], true);
    // The job that reads untrusted documents saves no cache.
    assert.ok(!jobs.compile.steps.some((s) => /^actions\/cache(\/save)?@/.test(s.uses ?? '')), 'compile saves a cache');
    // The arXiv frame's harvest and fetch would stop before their job does (kept as they were).
    for (const re of [/--stage sample/, /--stage fetch/]) {
      const t = (jobs.sources.steps[at('sources', re)] as Step & { 'timeout-minutes'?: number })['timeout-minutes'] ?? 0;
      assert.ok(t > 0 && t < (jobs.sources['timeout-minutes'] ?? 0), String(re));
    }
    // Nothing but names, counts and outcomes is uploaded; every job but texlive keeps its report.
    for (const [name, j] of Object.entries(jobs)) {
      for (const u of j.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@'))) {
        assert.doesNotMatch(String(u.with?.path), /sources|archive|work\/docs|\/coverage\s*$/, `${name} uploads documents`);
        assert.ok(Number(u.with?.['retention-days']) <= 7, `${name}: ${u.with?.name}`);
      }
      if (name !== 'texlive') {
        assert.ok(j.steps.some((s) => s.uses?.startsWith('actions/upload-artifact@') && s.if === 'always()'), `${name} keeps its report`);
      }
    }

    // The reference: scheme-full, its installer verified with gpg and the pinned key, installed without root.
    // install-tl (TeX Live's Perl installer) runs in the texlive job only; TeX Live's own Perl tools (repstopdf,
    // biber) run inside the reference step's sandbox below.
    for (const [name, j] of Object.entries(jobs)) {
      assert.equal(j.steps.filter((s) => /\bperl\b/.test(s.run ?? '')).length, name === 'texlive' ? 1 : 0, name);
    }
    // Root in two lines only, both in the compile job: Ghostscript from Ubuntu's archive, and the reference's
    // network namespace, which drops back to the runner's user before anything runs in it.
    const sudo = text.split('\n').filter((l) => /\bsudo\b/.test(l) && !/^\s*#/.test(l)).map((l) => l.trim());
    assert.deepEqual(sudo, [
      'sudo apt-get update -q && sudo apt-get install -y -q --no-install-recommends ghostscript',
      'sudo unshare --net --setuid "$(id -u)" --setgid "$(id -g)" -- env -i PATH="$TLBIN:/usr/bin:/bin" HOME="$RUNNER_TEMP/reference-home" CI=true LANG=C.UTF-8 "$(command -v node)" scripts/coverage.mjs --stage reference --work "$RUNNER_TEMP/work" --minutes 60',
    ]);
    assert.ok(at('compile', /install .*ghostscript/) < at('compile', /--stage reference/));
    assert.match(run('compile'), /df -h/);
    assert.ok(at('texlive', /install-tl-unx\.tar\.gz\.sha512\.asc/) < at('texlive', /perl \.\/install-tl/));
    assert.match(run('texlive'), /require\('\.\/engine\/bundle-pins\.json'\)\.signingKey\.fingerprint/);
    assert.match(run('texlive'), /--stage profile --texdir "\$TL"/);
    assert.equal(jobs.texlive.if, "inputs.job == 'measure-local' || inputs.job == 'rehearse'");
    // The compile jobs: the extension's route with the stubs loaded, then the reference, each with its budget.
    assert.match(run('compile'), /node --require \.\/test\/stubs\/register-unit\.cjs out\/test\/engine\/coverageRun\.js .*--minutes 150/);
    assert.ok(at('compile', /--stage reference/) > at('compile', /coverageRun\.js/));
    assert.match(jobs.compile.steps[at('compile', /--stage reference/)].run ?? '', /sudo unshare --net --setuid/);
    assert.equal(jobs.compile.steps.find((s) => s.with?.name === 'bundle-packages')?.with?.['run-id'], '${{ inputs.bundle_run }}');
    assert.deepEqual(jobs.compile.needs, ['sources', 'local', 'texlive']);
    assert.match(String(jobs.compile.if), /needs\.local\.result == 'success' \|\| inputs\.job == 'rehearse'/);
    // The rehearsal: the compile job builds its documents from the repository; the report knows the shard count.
    assert.equal(jobs.report.if, "always() && (inputs.job == 'measure-local' || inputs.job == 'rehearse')");
    for (const name of ['compile', 'report']) {
      assert.equal(jobs[name].steps[at(name, /--stage rehearse/)]?.if, "inputs.job == 'rehearse'", name);
    }
    assert.ok(at('compile', /--stage rehearse/) < at('compile', /--stage prepare/));
    assert.ok(at('compile', /The frame without arXiv's documents/) < at('compile', /--stage prepare/));
    assert.ok(at('report', /--stage rehearse/) < at('report', /--stage report/));
    assert.match(run('report'), /--stage report .*--shards "\$SHARDS"/);
  });

  it('the release job attaches the sources to a draft release before it is published, each checked', () => {
    type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
    const w = load('release-sources.yml') as Workflow & { concurrency: { group: string; 'cancel-in-progress': boolean } };
    // By hand, on a draft: no trigger fires after the release is public.
    assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
    assert.deepEqual(w.concurrency, { group: 'release-sources-${{ inputs.tag }}', 'cancel-in-progress': false });
    const job = w.jobs.sources as { env: Record<string, string>; steps: Step[] };
    const steps = job.steps;
    const at = (re: RegExp) => steps.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));
    assert.equal(steps[at(/actions\/checkout@/)].with?.['persist-credentials'], false);
    assert.equal(steps[at(/actions\/checkout@/)].with?.ref, 'refs/tags/${{ inputs.tag }}');
    for (const s of steps) {
      assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${s.name}: no expression inside a run script`);
      if (s.uses) {
        assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${s.uses}: pinned by commit`);
      }
    }
    // The token only where gh runs.
    assert.equal(job.env.GH_TOKEN, undefined);
    assert.deepEqual(steps.filter((s) => s.env?.GH_TOKEN).map((s) => /\bgh release (download|upload)\b/.test(s.run ?? '')), [true, true]);
    assert.ok(steps.filter((s) => /\bgh release\b/.test(s.run ?? '')).every((s) => s.env?.GH_TOKEN), 'every gh step has the token');
    // List, download, the commits' trees, check everything, and only then attach.
    const list = at(/release-sources\.mjs list --out "\$RUNNER_TEMP\/sources" --tag "\$TAG"/);
    const curl = at(/curl --fail [^\n]*-K "\$RUNNER_TEMP\/sources\/sources\.curl"/);
    const trees = at(/git -C [^\n]* ls-tree -r --full-tree "\$commit" > "\$RUNNER_TEMP\/sources\/trees\/\$name\.ls-tree"/);
    // Only the trees come down, not every file a second time.
    assert.match(steps[trees].run ?? '', /fetch -q --depth 1 --filter=blob:none "\$repository" "\$commit"/);
    const check = at(/release-sources\.mjs check --out "\$RUNNER_TEMP\/sources"/);
    const upload = at(/gh release upload "\$TAG"/);
    assert.ok(list >= 0 && list < curl && curl < trees && trees < check && check < upload, [list, curl, trees, check, upload].join(' '));
    assert.doesNotMatch(readFileSync(path.join(folder, 'release-sources.yml'), 'utf8'), /git push|git tag |vsce publish|ovsx publish|gh release (create|edit)/);
  });

  it('the package job makes a draft pre-release from a pushed tag, scanned first, and publishes nothing', () => {
    type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
    const w = load('release-package.yml') as Workflow & { permissions: Record<string, string> };
    assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
    assert.deepEqual(w.permissions, { contents: 'read' });
    const job = w.jobs.package as { permissions: Record<string, string>; env: Record<string, string>; steps: Step[] };
    assert.deepEqual(job.permissions, { contents: 'write' });
    const steps = job.steps;
    const at = (re: RegExp) => steps.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));
    assert.equal(steps[at(/actions\/checkout@/)].with?.['persist-credentials'], false);
    for (const s of steps) {
      assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${s.name}: no expression inside a run script`);
      if (s.uses) {
        assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${s.uses}: pinned by commit`);
      }
    }
    // The token only where gh runs; the check of the tag and the release, then the assets, the scan, and only then the draft.
    assert.equal(job.env.GH_TOKEN, undefined);
    assert.ok(steps.filter((s) => /\bgh release\b/.test(s.run ?? '')).every((s) => s.env?.GH_TOKEN), 'every gh step has the token');
    const free = at(/gh release list/);
    const assets = at(/engine-assets\.mjs/);
    const scan = at(/vsix-scan\.mjs --preview/);
    const create = at(/gh release create "\$TAG"/);
    assert.ok(free >= 0 && free < assets && assets < scan && scan < create, [free, assets, scan, create].join(' '));
    assert.match(steps[create].run ?? '', /--verify-tag --draft --prerelease /);
    // The private markers reach the scan step alone, and the checkout takes the tag, never a branch of its name.
    assert.equal(job.env.LIVEMD2TEX_PRIVATE_MARKERS, undefined);
    assert.deepEqual(steps.filter((s) => s.env?.LIVEMD2TEX_PRIVATE_MARKERS).map((s) => s.run), ['node scripts/vsix-scan.mjs --preview']);
    assert.equal(steps[at(/actions\/checkout@/)].with?.ref, 'refs/tags/${{ inputs.tag }}');
    assert.doesNotMatch(readFileSync(path.join(folder, 'release-package.yml'), 'utf8'), /git push|git tag |vsce publish|ovsx publish|gh release (edit|upload)/);
  });

  it("the test inputs' release: by hand, on main, every file checked before a draft, and the tag free first", () => {
    type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
    const w = load('test-inputs.yml') as Workflow & { permissions: Record<string, string>; concurrency: { 'cancel-in-progress': boolean } };
    assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
    assert.deepEqual(w.permissions, { contents: 'read' });
    assert.equal(w.concurrency['cancel-in-progress'], false);
    const job = w.jobs.release as { permissions: Record<string, string>; env: Record<string, string>; steps: Step[] };
    assert.deepEqual(job.permissions, { contents: 'write' });
    const steps = job.steps;
    const at = (re: RegExp) => steps.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));
    assert.equal(steps[at(/actions\/checkout@/)].with?.['persist-credentials'], false);
    for (const s of steps) {
      assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${s.name}: no expression inside a run script`);
      if (s.uses) {
        assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${s.uses}: pinned by commit`);
      }
    }
    // On main, with a candidate number, before anything else.
    assert.equal(at(/case "\$CANDIDATE" in ''\|\*\[!0-9\]\*\|0\*\)/), 0);
    assert.match(steps[0].run ?? '', /\[ "\$GITHUB_REF" = refs\/heads\/main \]/);
    // The token only where gh runs.
    assert.equal(job.env.GH_TOKEN, undefined);
    assert.ok(steps.filter((s) => /\bgh (release|api)\b/.test(s.run ?? '')).every((s) => s.env?.GH_TOKEN), 'every gh step has the token');
    // Fetch and check everything, then the tag must be free, then the draft, then its files by name and size.
    const check = at(/test-inputs\.mjs check --out "\$d" --candidate "\$CANDIDATE"/);
    const draft = at(/gh release create "\$tag" [^\n]*--draft/);
    assert.ok(check >= 0 && check < draft, `${check} ${draft}`);
    const run = steps[draft].run ?? '';
    assert.ok(run.indexOf('git ls-remote --exit-code --tags') < run.indexOf('gh release create'));
    assert.match(run, /\*\) echo "git ls-remote failed/);
    assert.ok(run.indexOf('gh release create') < run.indexOf('gh release view "$tag"'));
    assert.doesNotMatch(readFileSync(path.join(folder, 'test-inputs.yml'), 'utf8'), /git push|git tag |gh release (edit|upload|delete)|--latest|--draft=false/);
  });

  it('the engine build runs on ubuntu-26.04 read-only, and only its release job may write, to make a draft', () => {
    type Step = { name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; if?: string };
    type Job = { 'runs-on': string; 'timeout-minutes': number; permissions: Record<string, string>; needs?: string; if?: string; env?: Record<string, string>; steps: Step[] };
    const w = load('engine.yml') as Workflow & { permissions: Record<string, string>; concurrency: { 'cancel-in-progress': boolean } };
    assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
    assert.deepEqual(w.permissions, { contents: 'read' });
    assert.equal(w.concurrency['cancel-in-progress'], false);
    const jobs = w.jobs as unknown as Record<string, Job>;
    assert.deepEqual(Object.keys(jobs), ['build', 'release']);
    for (const [name, job] of Object.entries(jobs)) {
      // The exact label of the WSL build's Ubuntu, never -latest; a limit on every job.
      assert.equal(job['runs-on'], 'ubuntu-26.04', name);
      assert.ok(job['timeout-minutes'] > 0 && job['timeout-minutes'] <= 120, name);
      assert.equal(job.steps.find((s) => /actions\/checkout@/.test(s.uses ?? ''))?.with?.['persist-credentials'], false, name);
      for (const s of job.steps) {
        assert.doesNotMatch(s.run ?? '', /\$\{\{/, `${name}/${s.name}: no expression inside a run script`);
        if (s.uses) assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${s.uses}: pinned by commit`);
      }
    }
    // GitHub sets permissions per job: the build reads, the release alone writes, and only after the build.
    assert.deepEqual(jobs.build.permissions, { contents: 'read' });
    assert.deepEqual(jobs.release.permissions, { contents: 'write' });
    assert.equal(jobs.release.needs, 'build');
    assert.equal(jobs.release.if, "inputs.release && github.ref == 'refs/heads/main'");
    const run = (job: Job) => job.steps.map((s) => s.run ?? '').join('\n');
    // The host tools installed from the pins' list, which must hold gawk; the build run with the pins; artifacts kept
    // 7 days.
    assert.match(run(jobs.build), /hostTools\.build\.join/);
    assert.match(run(jobs.build), /case "\$tools" in \*gawk\*/);
    assert.match(run(jobs.build), /apt-get install [^\n]*\$tools/);
    const pins = JSON.parse(readFileSync(path.join(root, 'engine', 'engine-build-pins.json'), 'utf8')) as { hostTools: { build: string[] } };
    assert.ok(pins.hostTools.build.includes('gawk'), 'engine-build-pins.json lists gawk');
    assert.match(run(jobs.build), /set -o pipefail[^]*bash engine\/build\/build\.sh --fetch --root "\$RUNNER_TEMP\/engine-build" --out "\$RUNNER_TEMP\/engine-out"/);
    assert.equal(jobs.build.env?.BUILD_SCRIPTS_COMMIT, '${{ github.sha }}');
    const uploads = jobs.build.steps.filter((s) => /upload-artifact/.test(s.uses ?? ''));
    assert.deepEqual(uploads.map((s) => [s.with?.name, s.with?.['retention-days']]), [['engine-build', 7], ['engine-generated-sources', 7]]);
    // The release: list, download, the trees, check and assemble, and only then the draft, which gh makes with
    // the token of that one step; nothing is published, pushed or tagged by hand.
    const rs = jobs.release.steps;
    const at = (re: RegExp) => rs.findIndex((s) => re.test(`${s.name ?? ''} ${s.run ?? ''} ${s.uses ?? ''}`));
    // First, before anything is fetched: the run is on main, at the commit whose build was compared.
    assert.match(rs[0].run ?? '', /\[ "\$GITHUB_REF" = refs\/heads\/main \]/);
    assert.match(rs[0].run ?? '', /\[ "\$GITHUB_SHA" = "\$EXPECTED_COMMIT" \]/);
    assert.match(rs[0].run ?? '', /case "\$CANDIDATE" in/);
    assert.deepEqual(jobs.release.env, { CANDIDATE: '${{ inputs.candidate }}', EXPECTED_COMMIT: '${{ inputs.expected_commit }}', EXPECTED_WASM: '${{ inputs.expected_wasm_sha256 }}', EXPECTED_GLUE: '${{ inputs.expected_glue_sha256 }}' });
    const order = [/download-artifact@/, /engine-release\.mjs list --dir "\$RUNNER_TEMP\/release"/, /curl --fail [^\n]*-K "\$RUNNER_TEMP\/release\/sources\.curl"/, /fetch -q --depth 1 --filter=blob:none "\$repository" "\$commit"/, /engine-release\.mjs assemble --dir "\$RUNNER_TEMP\/release" [^\n]*--expect-wasm "\$EXPECTED_WASM" --expect-glue "\$EXPECTED_GLUE" --scripts-archive /, /gh release create "\$TAG" [^\n]*--draft/].map(at);
    // Our scripts at this commit, archived before the assembly checks them.
    assert.ok(at(/git archive [^\n]*"\$GITHUB_SHA" engine\/build engine\/engine-build-pins\.json LICENSE/) < order[4]);
    // In the draft step: the tag is free before the draft, and the draft holds every file after it.
    const draft = rs.find((x) => x.name === 'The draft release')?.run ?? '';
    const free = draft.indexOf('git ls-remote --exit-code --tags');
    const create = draft.indexOf('gh release create');
    const count = draft.indexOf("--json assets --jq '.assets | length'");
    assert.ok(free >= 0 && free < create && draft.indexOf('select(.tag_name ==') < create && create < count, [free, create, count].join(' '));
    assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), order.join(' '));
    assert.deepEqual(rs.filter((s) => s.env?.GH_TOKEN).map((s) => s.name), ['The draft release']);
    assert.match(run(jobs.release), /case "\$CANDIDATE" in/);
    assert.doesNotMatch(readFileSync(path.join(folder, 'engine.yml'), 'utf8'), /git push|git tag |gh release (edit|upload)|--latest|--draft=false/);
    assert.equal((run(jobs.release).match(/gh release create/g) ?? []).length, 1);
  });
});
