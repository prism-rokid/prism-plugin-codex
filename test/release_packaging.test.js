const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, cp, mkdir, readFile, writeFile, rm, symlink } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const root = resolve(__dirname, '..');
const run = (dir, script, args = [], platform = 'windows-x64') => spawnSync(process.execPath, [join(dir, 'scripts', script), ...args], {
  cwd: dir, encoding: 'utf8', env: { ...process.env, PRISM_PLATFORM: platform, GITHUB_REF_TYPE: 'branch' },
});
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'prism-release-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(join(root, 'scripts'), join(dir, 'scripts'), { recursive: true });
  await mkdir(join(dir, 'dot'));
  for (const name of ['package.json', 'pluginbridge-plugin.yaml']) await cp(join(root, 'dot', name), join(dir, 'dot', name));
  return dir;
}

test('Dot workflow matrix matches the staged and Registry platforms', async () => {
  const { platformsFor } = await import(pathToFileURL(join(root, 'scripts/release-platforms.mjs')));
  const workflow = await readFile(join(root, '.github/workflows/build-dot.yml'), 'utf8');
  assert.deepEqual([...workflow.matchAll(/- target: (\S+)/g)].map(m => m[1]), platformsFor('dot'));
  assert.ok(workflow.includes('runner: windows-2022'));
  assert.ok(workflow.includes('node scripts/verify-release.mjs dot'));
  assert.ok(workflow.includes('node scripts/smoke-dot-release.mjs "$staged"'));
});

test('Dot release verification accepts Windows and rejects Linux, unknown plugins and version drift', async t => {
  const dir = await fixture(t);
  assert.equal(run(dir, 'verify-release.mjs', ['dot']).status, 0);
  assert.notEqual(run(dir, 'verify-release.mjs', ['dot'], 'linux-x64').status, 0);
  assert.notEqual(run(dir, 'verify-release.mjs', ['unknown']).status, 0);
  const pkg = JSON.parse(await readFile(join(dir, 'dot/package.json'), 'utf8'));
  pkg.version = '99.0.0';
  await writeFile(join(dir, 'dot/package.json'), JSON.stringify(pkg));
  assert.match(run(dir, 'verify-release.mjs', ['dot']).stderr, /does not equal package version/);
});

test('Dot metadata requires Windows alongside both macOS archives and hashes exact bytes', async t => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'artifacts'));
  const pkg = JSON.parse(await readFile(join(dir, 'dot/package.json'), 'utf8'));
  for (const platform of ['macos-arm64', 'macos-x64']) await writeFile(join(dir, 'artifacts', `dot-${pkg.version}-${platform}.tar.gz`), 'fixture');
  assert.notEqual(run(dir, 'create-release-metadata.mjs', ['artifacts', 'dot']).status, 0);
  await writeFile(join(dir, 'artifacts', `dot-${pkg.version}-windows-x64.tar.gz`), 'Windows fixture');
  const result = run(dir, 'create-release-metadata.mjs', ['artifacts', 'dot']);
  assert.equal(result.status, 0, result.stderr);
  const metadata = JSON.parse(await readFile(join(dir, 'artifacts/plugin-release.json'), 'utf8'));
  assert.deepEqual(metadata.supported_platforms, ['macos-arm64', 'macos-x64', 'windows-x64']);
  const win = metadata.assets.find(a => a.platform === 'windows-x64');
  assert.equal(win.size_bytes, 15);
  assert.equal(win.sha256, require('node:crypto').createHash('sha256').update('Windows fixture').digest('hex'));
  await writeFile(join(dir, 'artifacts', `dot-${pkg.version}-windows-x64.tar.gz`), '');
  assert.match(run(dir, 'create-release-metadata.mjs', ['artifacts', 'dot']).stderr, /empty platform archive/);
});

test('Windows Dot staging contains every runtime module and rejects external symlinks', async t => {
  const dir = await fixture(t);
  for (const name of ['index.cjs', 'adapter.cjs', 'attachments.cjs', 'delivery-ledger.cjs', 'desktop.cjs', 'display.cjs', 'navigation.cjs', 'send-labels.cjs', 'stdio.cjs', 'surface.cjs', 'README.md', 'package-lock.json']) await writeFile(join(dir, 'dot', name), 'fixture');
  await mkdir(join(dir, 'dot/node_modules'));
  await mkdir(join(dir, 'shared'));
  await writeFile(join(dir, 'shared/desktop-host.cjs'), 'host fixture');
  await writeFile(join(dir, 'LICENSE'), 'license fixture');
  const result = run(dir, 'stage-release.mjs', ['dot']);
  assert.equal(result.status, 0, result.stderr);
  const staged = result.stdout.trim();
  assert.ok(staged.endsWith('-windows-x64'));
  assert.equal(await readFile(join(staged, 'shared/desktop-host.cjs'), 'utf8'), 'host fixture');
  assert.equal(await readFile(join(staged, 'delivery-ledger.cjs'), 'utf8'), 'fixture');
  assert.equal(await readFile(join(staged, 'send-labels.cjs'), 'utf8'), 'fixture');
  assert.notEqual(run(dir, 'stage-release.mjs', ['dot'], 'linux-x64').status, 0);
  // Windows cannot create arbitrary symlinks without developer mode/admin rights.
  if (process.platform !== 'win32') {
    await symlink(dir, join(dir, 'dot/node_modules/outside'));
    assert.match(run(dir, 'stage-release.mjs', ['dot']).stderr, /发布归档不能引用归档外路径/);
  }
});
