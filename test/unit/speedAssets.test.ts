// The speed tools' engine files (test/speed/assets.ts; test/speed/README.md): the release's file
// names in dist/engine, the image and index a core-data manifest names, another engine folder for a paired run, and
// the fixed dates, which now travel in the engine host's environment override (EngineAssetPaths.env) instead of the
// speed probe, so they hold with the probe on or off.

import * as assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { checkEnvOverrides, ENV_OVERRIDES } from '../../src/engine-host/engine/layout';
import * as off from '../../src/engine-host/engine/speedProbeOff';
import { engineAssets, engineHashFiles, FIXED_DATES } from '../speed/assets';
import { root, tempFolder } from '../support/helpers';

/** A repository-shaped folder with a staged engine and core data, as stage-engine.mjs --data leaves them. */
function stagedRepo(image = { file: 'core.data', index: 'core.index.json' }): string {
  const repo = tempFolder('livemd2tex-speed-assets-');
  mkdirSync(path.join(repo, 'dist', 'engine'), { recursive: true });
  mkdirSync(path.join(repo, 'dist', 'data'), { recursive: true });
  for (const name of ['engine.js', 'engine.wasm', 'texmf-override.cnf']) {
    writeFileSync(path.join(repo, 'dist', 'engine', name), name);
  }
  writeFileSync(path.join(repo, 'dist', 'data', 'manifest.json'), JSON.stringify({ image }));
  writeFileSync(path.join(repo, 'dist', 'data', path.basename(image.file)), 'image');
  writeFileSync(path.join(repo, 'dist', 'data', path.basename(image.index)), 'index');
  return repo;
}

describe('speed tools: the engine files and the fixed dates (assets.ts)', () => {
  it('takes the staged engine by the release names and the image the core-data manifest names', () => {
    const repo = stagedRepo();
    const a = engineAssets(null, null, repo);
    assert.equal(a.glue, path.join(repo, 'dist', 'engine', 'engine.js'));
    assert.equal(a.wasm, path.join(repo, 'dist', 'engine', 'engine.wasm'));
    assert.equal(a.cnfOverride, path.join(repo, 'dist', 'engine', 'texmf-override.cnf'));
    assert.equal(a.data, path.join(repo, 'dist', 'data', 'core.data'));
    assert.equal(a.index, path.join(repo, 'dist', 'data', 'core.index.json'));
    assert.deepEqual(Object.keys(a).sort(), ['cnfOverride', 'data', 'env', 'glue', 'index', 'wasm'], 'no fontsConf, no loader: the names of the engine before ours');
  });

  it('sets the fixed dates through the environment override, which the engine host accepts', () => {
    const a = engineAssets(null, null, stagedRepo());
    assert.deepEqual(a.env, { SOURCE_DATE_EPOCH: '1700000000', FORCE_SOURCE_DATE: '1' });
    assert.deepEqual(a.env, { ...FIXED_DATES });
    assert.doesNotThrow(() => checkEnvOverrides(a.env));
    for (const k of Object.keys(FIXED_DATES)) {
      assert.ok(ENV_OVERRIDES.has(k), `${k} is not an override the engine host allows`);
    }
    // Each call gets its own copy: a tool that changed one run's environment could not change the next run's.
    (a.env as Record<string, string>).SOURCE_DATE_EPOCH = '1';
    assert.equal(engineAssets(null, null, stagedRepo()).env?.SOURCE_DATE_EPOCH, '1700000000');
  });

  it('the dates no longer come from the speed probe: neither the probe nor its stand-in sets the environment', () => {
    assert.equal('probeEnv' in off, false);
    const probe = readFileSync(path.join(root, 'src', 'engine-host', 'engine', 'speedProbe.ts'), 'utf8');
    assert.doesNotMatch(probe, /SOURCE_DATE_EPOCH: '/);
    const worker = readFileSync(path.join(root, 'src', 'engine-host', 'engine', 'worker.ts'), 'utf8');
    assert.doesNotMatch(worker, /probeEnv/);
    // The override is spread last in the worker's environment, so it wins over every variable set before it.
    const env = worker.slice(worker.indexOf('const env: Record<string, string> = {'), worker.indexOf('return factory({'));
    assert.match(env, /\.\.\.setup\.env,\s*\};\s*$/);
  });

  it("takes a data package's data/ folder and the names its manifest gives, as file names only", () => {
    const repo = stagedRepo();
    const pkg = tempFolder('livemd2tex-speed-pkg-');
    writeFileSync(path.join(pkg, 'manifest.json'), JSON.stringify({ image: { file: 'sub/other.data', index: 'other.index.json' } }));
    writeFileSync(path.join(pkg, 'other.data'), 'image');
    writeFileSync(path.join(pkg, 'other.index.json'), 'index');
    const a = engineAssets(pkg, null, repo);
    assert.equal(a.data, path.join(pkg, 'other.data'));
    assert.equal(a.index, path.join(pkg, 'other.index.json'));
  });

  it("takes another engine folder's engine.js and engine.wasm, and our texmf.cnf from the staged engine", () => {
    const repo = stagedRepo();
    const variant = tempFolder('livemd2tex-speed-variant-');
    writeFileSync(path.join(variant, 'engine.js'), 'glue');
    writeFileSync(path.join(variant, 'engine.wasm'), 'wasm');
    const a = engineAssets(null, variant, repo);
    assert.equal(a.glue, path.join(variant, 'engine.js'));
    assert.equal(a.wasm, path.join(variant, 'engine.wasm'));
    assert.equal(a.cnfOverride, path.join(repo, 'dist', 'engine', 'texmf-override.cnf'));
    assert.deepEqual(engineHashFiles(a), [a.glue, a.wasm, a.cnfOverride]);
    const old = tempFolder('livemd2tex-speed-old-');
    writeFileSync(path.join(old, 'busytex.js'), 'glue');
    writeFileSync(path.join(old, 'busytex.wasm'), 'wasm');
    assert.throws(() => engineAssets(null, old, repo), /no engine\.js and engine\.wasm/);
  });

  it('stops with the staging command when the core data or an engine file is missing', () => {
    const empty = tempFolder('livemd2tex-speed-empty-');
    assert.throws(() => engineAssets(null, null, empty), /no manifest\.json naming an image.*stage-engine\.mjs --data/);
    const repo = stagedRepo({ file: 'core.data', index: 'gone.index.json' });
    writeFileSync(path.join(repo, 'dist', 'data', 'manifest.json'), JSON.stringify({ image: { file: 'core.data', index: 'missing.index.json' } }));
    assert.throws(() => engineAssets(null, null, repo), /engine files missing \(index\)/);
  });
});
