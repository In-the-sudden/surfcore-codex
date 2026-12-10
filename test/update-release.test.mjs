import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import pluginManifest from '../plugin/.codex-plugin/plugin.json' with { type: 'json' };
import { BOOTSTRAP_PROTOCOL } from '../updater/release.mjs';

const updater = () => import('../updater/release.mjs');
const installedVersion = pluginManifest.version;
const repo = 'In-the-sudden/surfcore-codex';
const latest = 'https://api.github.com/repos/' + repo + '/releases/latest';
const files = {
  package: 'surfcore-runtime-win32.json',
  manifest: 'surfcore-runtime-win32.manifest.json',
  signature: 'surfcore-runtime-win32.manifest.sig',
};
const time = Date.parse('2026-12-10T12:00:00Z');

function releaseFixture({ changeRelease, changeManifest, wrongKey, respond, version = '0.2.0' } = {}) {
  const key = generateKeyPairSync('ed25519');
  const bytes = Buffer.from('synthetic archive bytes');
  const manifest = {
    schema: 1, repository: repo, platform: 'win32', bootstrap: BOOTSTRAP_PROTOCOL, version,
    notBefore: '2026-12-10T11:00:00Z', bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  changeManifest?.(manifest);
  const encoded = Buffer.from(JSON.stringify(manifest));
  const signature = sign(null, encoded, wrongKey ? generateKeyPairSync('ed25519').privateKey : key.privateKey);
  const root = 'https://github.com/' + repo + '/releases/download/v' + version + '/';
  const assets = new Map([[files.package, bytes], [files.manifest, encoded], [files.signature, signature]]);
  const release = {
    tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2026-12-10T11:00:00Z',
    assets: [...assets].map(([name, data]) => ({ name, size: data.length, state: 'uploaded', browser_download_url: root + name })),
  };
  changeRelease?.(release);
  const requested = [];
  return {
    bytes, requested, root,
    options: {
      publicKey: key.publicKey, now: () => time,
      fetch: async (url, options) => {
        url = String(url);
        requested.push(url);
        assert.equal(options.redirect, 'manual');
        const override = respond?.(url, options);
        if (override) return override;
        if (url === latest) return Response.json(release);
        assert.ok(url.startsWith(root) && assets.has(url.slice(root.length)), url);
        return new Response(assets.get(url.slice(root.length)));
      },
    },
  };
}

test('stable versions compare numerically across three and legacy four components', async () => {
  const { compareStableVersions } = await updater();
  assert.equal(compareStableVersions('0.1.10', '0.1.9.9'), 1);
  assert.equal(compareStableVersions('0.1.8.2', '0.1.8'), 1);
  assert.equal(compareStableVersions('1.0.0', '1.0.0.0'), 0);
  assert.equal(compareStableVersions('0.2.0', '1.0.0'), -1);
  for (const invalid of ['v1.0.0', '01.0.0', '1.0', '1.0.0-rc.1', '1.0.0+test', '1.0.0.0.1', '1.0.0\n']) {
    assert.throws(() => compareStableVersions(invalid, '1.0.0'), /版本/);
  }
});

test('verifies metadata before offering a release and downloads only the selected official asset', async () => {
  const { createReleaseClient } = await updater();
  const fixture = releaseFixture();
  const client = createReleaseClient(fixture.options);
  const release = await client.check(installedVersion);
  assert.equal(release.version, '0.2.0');
  assert.deepEqual(fixture.requested, [latest, fixture.root + files.manifest, fixture.root + files.signature]);
  assert.deepEqual(await client.download(release), fixture.bytes);
  assert.equal(fixture.requested.at(-1), fixture.root + files.package);
});

test('already installed and older stable releases do not fetch assets', async () => {
  const { createReleaseClient } = await updater();
  const fixture = releaseFixture();
  const client = createReleaseClient(fixture.options);
  assert.equal(await client.check('0.2.0'), null);
  assert.equal(await client.check('0.2.1'), null);
  assert.deepEqual(fixture.requested, [latest, latest]);
});

test('rejects incomplete, unstable, premature and foreign release records before downloading assets', async () => {
  const { createReleaseClient } = await updater();
  for (const changeRelease of [
    (data) => { data.draft = true; },
    (data) => { data.prerelease = true; },
    (data) => { data.tag_name = 'v0.2.0-rc.1'; },
    (data) => { data.published_at = '2026-12-11T11:00:00Z'; },
    (data) => { data.assets.pop(); },
    (data) => { data.assets[0].state = 'new'; },
    (data) => { data.assets.push(data.assets[0]); },
    (data) => { data.assets[0].browser_download_url = 'https://github.com/another/repo/releases/download/v0.2.0/' + files.package; },
  ]) {
    const fixture = releaseFixture({ changeRelease });
    await assert.rejects(createReleaseClient(fixture.options).check(installedVersion));
    assert.deepEqual(fixture.requested, [latest]);
  }
});

test('rejects unsigned metadata, wrong identity, incompatible bootstrap and future activation', async () => {
  const { createReleaseClient } = await updater();
  for (const options of [
    { wrongKey: true },
    { changeManifest: (data) => { data.repository = 'another/repo'; } },
    { changeManifest: (data) => { data.version = '0.2.1'; } },
    { changeManifest: (data) => { data.platform = 'linux'; } },
    { changeManifest: (data) => { data.bootstrap = BOOTSTRAP_PROTOCOL - 1; } },
    { changeManifest: (data) => { data.notBefore = '2026-12-11T11:00:00Z'; } },
    { changeManifest: (data) => { data.bytes++; } },
  ]) {
    const fixture = releaseFixture(options);
    await assert.rejects(createReleaseClient(fixture.options).check(installedVersion));
    assert.ok(!fixture.requested.includes(fixture.root + files.package));
  }
});

test('stops an oversized streamed package and refuses tampered or truncated bytes', async () => {
  const { createReleaseClient } = await updater();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(100)); },
    cancel() { cancelled = true; },
  });
  for (const body of [stream, 'x', 'x'.repeat(23)]) {
    const fixture = releaseFixture({ respond: (url) => url.endsWith('/' + files.package) && new Response(body) });
    const client = createReleaseClient(fixture.options);
    await assert.rejects(client.download(await client.check(installedVersion)), /大小|校验/);
  }
  assert.equal(cancelled, true);
});

test('refuses attacker-controlled redirects and oversized response headers', async () => {
  const { createReleaseClient } = await updater();
  for (const response of [
    () => Response.redirect('https://example.test/anything'),
    () => new Response('too large', { headers: { 'content-length': '99999999' } }),
    () => new Response(null, { status: 404 }),
  ]) {
    const fixture = releaseFixture({ respond: (url) => url.endsWith('/' + files.manifest) && response() });
    await assert.rejects(createReleaseClient(fixture.options).check(installedVersion));
    assert.ok(fixture.requested.every((url) => url === latest || url.startsWith(fixture.root)));
  }
});

test('validates the complete runtime layout before materializing package files', async () => {
  const { readPackage } = await updater();
  const paths = [
    '.codex-plugin/plugin.json', '.mcp.json', 'assets/icon.jpg', 'characters/lin/persona.md',
    'characters/ming/persona.md', 'panel/avatar.jpg', 'panel/index.html', 'panel/memory-cloud.js',
    'panel/memory-graph.css', 'panel/panel.css', 'panel/panel.js', 'panel/qq.js', 'panel/update.js',
    'skills/role-companion/SKILL.md', 'src/cli.mjs', 'src/entrypoint.mjs', 'src/mcp.mjs', 'src/panel-launcher.mjs',
    'src/panel-worker.mjs', 'src/panel.mjs', 'src/runtime.mjs',
  ];
  const entries = paths.map((name) => [name,
    Buffer.from(name === paths[0] ? '{"name":"surfcore-codex","version":"0.2.0"}' : 'fixture').toString('base64')]);
  const bundle = (list) => Buffer.from(JSON.stringify(list));
  assert.equal(readPackage(bundle(entries)).version, '0.2.0');
  for (const addition of [
    entries[1], ['Src/CLI.mjs', 'eA=='], ['src/../outside.mjs', 'eA=='], ['src/aux.mjs', 'eA=='],
    ['src/tool.mjs:stream', 'eA=='], ['src\\tool.mjs', 'eA=='], ['/src/tool.mjs', 'eA=='],
    ['src/tool.mjs.', 'eA=='], ['src/tool.mjs', 'eA==', 'link'], ['src/tool.mjs', 'not base64'],
    ['settings.json', 'eA=='], ['src', 'eA=='],
  ]) assert.throws(() => readPackage(bundle([...entries, addition])));
  assert.throws(() => readPackage(bundle(entries.slice(0, -1))));
});
