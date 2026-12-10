import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import pluginManifest from '../plugin/.codex-plugin/plugin.json' with { type: 'json' };

const repo = 'In-the-sudden/surfcore-codex';
const plugin = new URL('../plugin/', import.meta.url);
const installedVersion = pluginManifest.version;
const candidateVersion = (Number(installedVersion.split('.')[0]) + 1) + '.0.0';
const testManaged = (name, run) => test(name, { skip: !['win32', 'linux'].includes(process.platform) }, run);
const panelData = await mkdtemp(join(tmpdir(), 'surfcore-update-panel-'));
process.env.SURFCORE_DATA_DIR = panelData;
after(() => rm(panelData, { recursive: true, force: true }));

async function poll(action) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await action();
    if (result) return result;
    await delay(25);
  }
  throw new Error('Fixture did not reach the expected state');
}

async function setup(t, { overrideRuntime } = {}) {
  const { installRuntime } = await import('../updater/install.mjs');
  const { readState } = await import('../updater/installation.mjs');
  const { createUpdateManager } = await import('../updater/manager.mjs');
  const { createReleaseClient, ASSETS } = await import('../updater/release.mjs');
  const { buildRelease } = await import('../updater/package.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'surfcore-update-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const applicationData = join(directory, 'data');
  await mkdir(join(applicationData, 'characters', 'lin'), { recursive: true });
  const sentinel = [
    ['.env', 'SURFCORE_TEST_SENTINEL=unchanged\n'],
    ['panel-settings.jsonl', '{"sentinel":"settings"}\n'],
    ['characters/lin/persona.md', 'Fixture persona\n'],
    ['characters/lin/codex.jsonl', '{"note":"fixture memory"}\n'],
  ];
  for (const [path, contents] of sentinel) await writeFile(join(applicationData, path), contents);
  const key = generateKeyPairSync('ed25519');
  const destination = join(directory, 'managed');
  const installation = await installRuntime({ source: plugin, destination, publicKey: key.publicKey });
  const source = join(directory, 'candidate');
  await cp(plugin, source, { recursive: true });
  const version = candidateVersion;
  const manifest = join(source, '.codex-plugin', 'plugin.json');
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')), version }));
  if (overrideRuntime) {
    const runtime = join(source, 'src', 'runtime.mjs');
    await cp(runtime, join(source, 'src', 'fixture-runtime.mjs'));
    await writeFile(runtime, overrideRuntime);
  }
  const releaseAssets = await buildRelease(source, key.privateKey, '2020-01-01T00:00:00Z');
  const releasePath = '/repos/' + repo + '/releases/latest';
  const downloadPath = '/' + repo + '/releases/download/v' + version + '/';
  const requested = [];
  let holdDownload;
  const server = createServer(async (request, response) => {
    requested.push(request.url);
    if (request.url === releasePath) {
      response.end(JSON.stringify({
        tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2020-01-01T00:00:00Z',
        assets: [...releaseAssets].map(([name, bytes]) => ({
          name, size: bytes.length, state: 'uploaded', browser_download_url: 'https://github.com' + downloadPath + name,
        })),
      }));
      return;
    }
    const bytes = releaseAssets.get(request.url.slice(downloadPath.length));
    if (!request.url.startsWith(downloadPath) || !bytes) {
      response.writeHead(404).end();
      return;
    }
    if (request.url === downloadPath + ASSETS.package) await holdDownload;
    response.end(bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const client = createReleaseClient({
    publicKey: key.publicKey,
    fetch: (url, options) => fetch('http://127.0.0.1:' + server.address().port + new URL(url).pathname, options),
  });
  const manager = createUpdateManager(installation, (await readState(installation)).active, { client });
  t.after(() => manager.close());
  return {
    destination, applicationData, installation, manager, version, requested,
    state: () => readState(installation),
    async stageVersion(next) {
      const { stageRelease } = await import('../updater/installation.mjs');
      await writeFile(manifest, JSON.stringify({ ...pluginManifest, version: next }));
      const assets = await buildRelease(source, key.privateKey, '2020-01-01T00:00:00Z');
      await stageRelease(installation, {
        encoded: assets.get(ASSETS.manifest), signature: assets.get(ASSETS.signature),
      }, { source: 'manual', download: async () => assets.get(ASSETS.package) });
    },
    assertDataPreserved: async () => {
      for (const [path, contents] of sentinel) assert.equal(await readFile(join(applicationData, path), 'utf8'), contents);
    },
    downloads: () => requested.filter((path) => path === downloadPath + ASSETS.package).length,
    pauseDownload() {
      const gate = Promise.withResolvers();
      holdDownload = gate.promise;
      return gate.resolve;
    },
  };
}

function launch(t, fixture, args = ['mcp']) {
  const child = spawn(process.execPath, [join(fixture.destination, 'bootstrap.mjs'), ...args], {
    env: { ...process.env, SURFCORE_DATA_DIR: fixture.applicationData }, windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const stdoutLines = [];
  lines.on('line', (line) => stdoutLines.push(line));
  const output = Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(15_000) }).then(([line]) => line),
    exited.then(([code]) => { throw new Error('Managed fixture exited: ' + code + ' ' + stderr); }),
  ]);
  void output.catch(() => {});
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return {
    child, output, exited,
    stdout() { return stdoutLines.join('\n'); },
    async version() {
      child.stdin.write('{"jsonrpc":"2.0","method":"initialize","id":1}\n');
      return JSON.parse(await output).result.serverInfo.version;
    },
    async stop() {
      child.stdin.end();
      assert.deepEqual(await exited, [0, null], stderr);
    },
  };
}

async function manualStage(fixture) {
  assert.equal((await fixture.manager.check()).available, fixture.version);
  assert.equal((await fixture.manager.stage(fixture.version)).pending.source, 'manual');
}

test('direct entry point detection works on Node 24 before import.meta.main', async () => {
  const { isEntryPoint } = await import('../plugin/src/entrypoint.mjs');
  assert.equal(isEntryPoint({ url: import.meta.url }), true);
  assert.equal(isEntryPoint({ url: new URL('../plugin/src/mcp.mjs', import.meta.url).href }), false);
});

test('direct panel shows its version and declines installation under existing authentication and Origin rules', async (t) => {
  const { startPanel } = await import('../plugin/src/panel.mjs');
  const panel = await startPanel({ port: 0 });
  t.after(() => panel.close());
  const url = new URL(panel.url);
  const html = await (await fetch(url.origin + '/')).text();
  assert.match(html, /data-subpanel="system:updates"/);
  assert.match(html, /下载并在下次启动安装/);
  assert.match(html, /id="update-auto"[^>]*type="checkbox"/);
  assert.equal((await fetch(url.origin + '/update.js')).status, 200);
  const headers = { 'x-surfcore-key': new URLSearchParams(url.hash.slice(1)).get('access'), 'Content-Type': 'application/json' };
  const endpoint = url.origin + '/api/update';
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { ...headers, Origin: 'https://elsewhere.test' } })).status, 403);
  const installed = await (await fetch(endpoint, { headers })).json();
  assert.equal(installed.installed, installedVersion);
  assert.equal(installed.managed, false);
  const stage = url.origin + '/api/update/stage';
  assert.equal((await fetch(stage, { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await fetch(stage, { method: 'POST', headers: { ...headers, Origin: 'https://elsewhere.test' }, body: '{}' })).status, 403);
  assert.equal((await fetch(stage, { method: 'POST', headers, body: JSON.stringify({ version: candidateVersion }) })).status, 409);
});

testManaged('local signed release stages independently and CLI and MCP start on the same version', async (t) => {
  const fixture = await setup(t);
  const { startPanel } = await import('../plugin/src/panel.mjs');
  const panel = await startPanel({ port: 0, updates: fixture.manager });
  t.after(() => panel.close());
  const url = new URL(panel.url);
  const headers = { 'x-surfcore-key': new URLSearchParams(url.hash.slice(1)).get('access'), 'Content-Type': 'application/json' };
  const api = async (path, body) => {
    const response = await fetch(url.origin + '/api/update' + path,
      body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await api('')).auto, false);
  assert.equal(fixture.requested.length, 0);
  const old = launch(t, fixture);
  assert.equal(await old.version(), installedVersion);
  assert.equal((await api('/check', {})).available, fixture.version);
  const stage = await api('/stage', { version: fixture.version });
  assert.deepEqual(stage.pending, { version: fixture.version, source: 'manual' });
  assert.equal(stage.installed, installedVersion);
  assert.equal(fixture.downloads(), 1);
  assert.equal((await readdir(join(fixture.destination, 'releases'))).length, 2);
  const existing = launch(t, fixture);
  assert.equal(await existing.version(), installedVersion);
  await existing.stop();
  await old.stop();

  const mcp = launch(t, fixture);
  const cli = launch(t, fixture, ['cli', 'panel']);
  const [version, line] = await Promise.all([mcp.version(), cli.output]);
  assert.equal(version, fixture.version);
  const cliUrl = new URL(line.slice(line.indexOf('http://')));
  const key = new URLSearchParams(cliUrl.hash.slice(1)).get('access');
  const installed = await (await fetch(cliUrl.origin + '/api/update', { headers: { 'x-surfcore-key': key } })).json();
  assert.equal(installed.installed, fixture.version);
  assert.equal(installed.pending, null);
  assert.equal((await fixture.state()).trial, null);
  await fixture.assertDataPreserved();
  await mcp.stop();
});

testManaged('parallel manual requests publish one staged version and reuse one download', async (t) => {
  const fixture = await setup(t);
  await fixture.manager.check();
  const results = await Promise.all([fixture.manager.stage(fixture.version), fixture.manager.stage(fixture.version)]);
  assert.deepEqual(results.map((result) => result.pending.source), ['manual', 'manual']);
  assert.equal(fixture.downloads(), 1);
});

testManaged('disabling automatic updates cancels queued and in-flight automatic work and preserves manual staging', async (t) => {
  const fixture = await setup(t);
  fixture.manager.start();
  await delay(50);
  assert.equal(fixture.requested.length, 0);
  const resume = fixture.pauseDownload();
  try {
    await fixture.manager.setAuto(true);
    await poll(() => fixture.downloads() === 1);
    await fixture.manager.setAuto(false);
  } finally { resume(); }
  assert.equal((await fixture.manager.status()).pending, null);
  await fixture.manager.setAuto(true);
  await poll(async () => (await fixture.manager.status()).pending?.source === 'auto');
  assert.equal((await fixture.manager.setAuto(false)).pending, null);
  await manualStage(fixture);
  await fixture.manager.setAuto(true);
  assert.deepEqual((await fixture.manager.setAuto(false)).pending, { version: fixture.version, source: 'manual' });
  await fixture.assertDataPreserved();
});

testManaged('a candidate that cannot start or acknowledges another version falls back without changing user data', async (t) => {
  for (const overrideRuntime of [
    'throw new Error("synthetic startup failure");',
    'import { startRuntime as run } from "./fixture-runtime.mjs"; export function startRuntime(mode, args, options) { if (mode !== "mcp") return run(mode, args, options); options.mcp.output.write(JSON.stringify({ result: { serverInfo: { name: "surfcore-roles", version: "0.0.0" } } })); }',
  ]) {
    const fixture = await setup(t, { overrideRuntime });
    await manualStage(fixture);
    const failed = launch(t, fixture);
    assert.equal(await failed.version(), installedVersion);
    const view = await fixture.manager.status();
    assert.equal(view.rollback.version, fixture.version);
    assert.equal(view.pending, null);
    await fixture.assertDataPreserved();
    await failed.stop();
  }
});

testManaged('an update must start its managed entry points before the bootstrap commits it', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: 'export function checkRuntime() { return ' + JSON.stringify(candidateVersion) +
      '; } export function startRuntime() { throw new Error("not ready"); }',
  });
  await manualStage(fixture);
  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  assert.equal((await fixture.state()).active.version, installedVersion);
  assert.equal((await fixture.manager.status()).rollback.reason, 'unhealthy');
  await fixture.assertDataPreserved();
  await next.stop();
});

testManaged('a signed candidate that starts in scratch but fails managed MCP startup rolls back', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: [
      'import { startRuntime as run } from "./fixture-runtime.mjs";',
      'export function startRuntime(mode, args, options) {',
      '  if (mode === "mcp" && options.bootstrap) throw new Error("synthetic managed startup failure");',
      '  return run(mode, args, options);',
      '}',
    ].join('\n'),
  });
  await manualStage(fixture);
  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  assert.equal((await fixture.state()).active.version, installedVersion);
  assert.deepEqual((await fixture.manager.status()).rollback, { version: fixture.version, reason: 'unhealthy' });
  await fixture.assertDataPreserved();
  await next.stop();
});

testManaged('the active pointer stays on the previous release through real startup and interruption', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { setTimeout as delay } from "node:timers/promises";',
      'import { startRuntime as run } from "./fixture-runtime.mjs";',
      'export async function startRuntime(mode, args, options) {',
      '  if (mode === "mcp" && options.bootstrap) {',
      '    const data = process.env.SURFCORE_DATA_DIR;',
      '    writeFileSync(join(data, "startup-entered"), String(process.pid));',
      '    while (!existsSync(join(data, "startup-continue"))) await delay(20);',
      '  }',
      '  return run(mode, args, options);',
      '}',
    ].join('\n'),
  });
  await manualStage(fixture);
  const entered = join(fixture.applicationData, 'startup-entered');
  const interrupted = launch(t, fixture);
  const runtimePid = Number(await poll(() => readFile(entered, 'utf8').catch(() => null)));
  const during = await fixture.state();
  assert.equal(during.active.version, installedVersion);
  assert.equal(during.trial.version, fixture.version);
  interrupted.child.kill();
  await interrupted.exited;
  await poll(() => {
    try {
      process.kill(runtimePid, 0);
      return false;
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      return true;
    }
  });
  const recovered = launch(t, fixture);
  assert.equal(await recovered.version(), installedVersion);
  assert.deepEqual((await fixture.manager.status()).rollback, { version: fixture.version, reason: 'interrupted' });
  await recovered.stop();

  await rm(entered);
  await manualStage(fixture);
  const next = launch(t, fixture);
  await poll(() => readFile(entered, 'utf8').catch(() => null));
  await writeFile(join(fixture.applicationData, 'startup-continue'), '');
  assert.equal(await next.version(), fixture.version);
  const after = await fixture.state();
  assert.equal(after.active.version, fixture.version);
  assert.equal(after.lastKnownGood.version, installedVersion);
  assert.equal(after.trial, null);
  await fixture.assertDataPreserved();
  await next.stop();
});

testManaged('an active release that fails a later managed startup recovers to the verified previous release', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: [
      'import { existsSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { startRuntime as run } from "./fixture-runtime.mjs";',
      'export function startRuntime(mode, args, options) {',
      '  if (options.bootstrap && existsSync(join(process.env.SURFCORE_DATA_DIR, "fail-startup"))) {',
      '    throw new Error("synthetic later startup failure");',
      '  }',
      '  return run(mode, args, options);',
      '}',
    ].join('\n'),
  });
  await manualStage(fixture);
  const activated = launch(t, fixture);
  assert.equal(await activated.version(), fixture.version);
  await activated.stop();

  await writeFile(join(fixture.applicationData, 'fail-startup'), '');
  const recovered = launch(t, fixture);
  assert.equal(await recovered.version(), installedVersion);
  assert.equal((await fixture.state()).active.version, installedVersion);
  assert.deepEqual((await fixture.manager.status()).rollback, { version: fixture.version, reason: 'unhealthy' });
  await fixture.assertDataPreserved();
  await recovered.stop();
});

testManaged('an interrupted activation leaves the previous pointer and rolls back on the next boot', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: 'import { startRuntime as run } from "./fixture-runtime.mjs"; export async function startRuntime(...args) { await new Promise((resolve) => setTimeout(resolve, 1000)); return run(...args); }',
  });
  await manualStage(fixture);
  const interrupted = launch(t, fixture);
  const trial = await poll(async () => (await fixture.state()).trial);
  assert.equal(trial.version, fixture.version);
  assert.equal((await fixture.state()).active.version, installedVersion);
  interrupted.child.kill();
  await interrupted.exited;
  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  const view = await fixture.manager.status();
  assert.equal(view.rollback.version, fixture.version);
  assert.equal(view.pending, null);
  await fixture.assertDataPreserved();
  await next.stop();
});

testManaged('a corrupt stage rolls back and can be replaced by an explicit verified re-download', async (t) => {
  const fixture = await setup(t);
  await manualStage(fixture);
  const releases = join(fixture.destination, 'releases');
  const { pending } = await fixture.state();
  const candidate = pending.ref.version + '-' + pending.ref.sha256;
  await writeFile(join(releases, candidate, 'plugin', 'src', 'runtime.mjs'), 'export {};\n');
  const old = launch(t, fixture);
  assert.equal(await old.version(), installedVersion);
  assert.equal((await fixture.manager.status()).rollback.reason, 'unhealthy');
  await old.stop();

  await manualStage(fixture);
  assert.equal(fixture.downloads(), 2);
  const next = launch(t, fixture);
  assert.equal(await next.version(), fixture.version);
  await fixture.assertDataPreserved();
  await next.stop();
});

test('a candidate must start the installed panel worker before activation', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: [
      'import { startRuntime as run } from "./fixture-runtime.mjs";',
      'export function startRuntime(mode, ...args) {',
      '  if (mode === "panel-worker") throw new Error("synthetic panel worker failure");',
      '  return run(mode, ...args);',
      '}',
    ].join('\n'),
  });
  await manualStage(fixture);
  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  assert.deepEqual((await fixture.manager.status()).rollback, { version: fixture.version, reason: 'unhealthy' });
  await fixture.assertDataPreserved();
  await next.stop();
});

testManaged('startup refuses a modified active runtime tree', async (t) => {
  const fixture = await setup(t);
  const { releaseDirectory } = await import('../updater/installation.mjs');
  const { active } = await fixture.state();
  const entry = join(releaseDirectory(fixture.installation, active), 'plugin', 'src', 'runtime.mjs');
  await writeFile(entry, await readFile(entry, 'utf8') + '\n// Synthetic post-install damage.\n');
  const next = launch(t, fixture);
  await assert.rejects(next.version(), /运行时内容校验失败/);
  assert.equal((await next.exited)[0], 1);
  await fixture.assertDataPreserved();
});

testManaged('cold boot requires a valid active signature and verifies the previous signed release before fallback', async (t) => {
  const fixture = await setup(t);
  const { releaseDirectory } = await import('../updater/installation.mjs');
  const { ASSETS } = await import('../updater/release.mjs');
  await manualStage(fixture);
  const previous = launch(t, fixture);
  assert.equal(await previous.version(), fixture.version);
  await previous.stop();

  const latestVersion = (Number(fixture.version.split('.')[0]) + 1) + '.0.0';
  await fixture.stageVersion(latestVersion);
  const latest = launch(t, fixture);
  assert.equal(await latest.version(), latestVersion);
  await latest.stop();

  const { active } = await fixture.state();
  await writeFile(join(releaseDirectory(fixture.installation, active), ASSETS.signature), Buffer.alloc(64));
  const recovered = launch(t, fixture);
  assert.equal(await recovered.version(), fixture.version);
  assert.equal((await fixture.state()).active.version, fixture.version);
  await recovered.stop();

  const { active: recoveredRef } = await fixture.state();
  await rm(join(releaseDirectory(fixture.installation, recoveredRef), ASSETS.manifest));
  const initial = launch(t, fixture);
  assert.equal(await initial.version(), installedVersion);
  await initial.stop();
  await fixture.assertDataPreserved();
});

for (const damage of ['missing', 'unparseable']) {
  testManaged('state recovery retains the ready signed release when the primary is ' + damage, async (t) => {
    const fixture = await setup(t);
    await fixture.stageVersion(fixture.version);
    const ready = launch(t, fixture);
    assert.equal(await ready.version(), fixture.version);
    await ready.stop();
    const { active } = await fixture.state();
    const { setAuto } = await import('../updater/installation.mjs');
    await setAuto(fixture.installation, true);
    await fixture.stageVersion((Number(fixture.version.split('.')[0]) + 1) + '.0.0');
    const primary = join(fixture.destination, 'state.json');
    if (damage === 'missing') await rm(primary);
    else await writeFile(primary, '{"schema":');

    const recovered = launch(t, fixture);
    assert.equal(await recovered.version(), fixture.version);
    assert.deepEqual(await fixture.state(), {
      schema: 1, active, lastKnownGood: null, pending: null, trial: null, rollback: null,
      auto: false, autoEpoch: 0, leases: [recovered.child.pid],
    });
    await recovered.stop();
    await fixture.assertDataPreserved();
  });
}

testManaged('state recovery defers repair to a ready entry point when an older install has no checkpoint', async (t) => {
  const fixture = await setup(t);
  const primary = join(fixture.destination, 'state.json');
  await rm(primary);
  const client = launch(t, fixture, ['cli', 'list']);
  await client.stop();
  assert.ok(JSON.parse(client.stdout()).characters.some(({ id, name }) => id === 'lin' && name === 'Fixture persona'));
  await assert.rejects(readFile(primary), { code: 'ENOENT' });

  const initial = launch(t, fixture);
  assert.equal(await initial.version(), installedVersion);
  assert.deepEqual((await fixture.state()).active, fixture.installation.initial);
  await initial.stop();
  await fixture.assertDataPreserved();
});

test('state recovery leaves an exclusively opened Windows primary alone', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await setup(t);
  const primary = join(fixture.destination, 'state.json');
  const before = await readFile(primary);
  const holder = spawn(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    "$file = [IO.File]::Open($env:SURFCORE_FIXTURE_STATE, 'Open', 'ReadWrite', 'None'); try { [Console]::WriteLine('held'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }",
  ], { env: { ...process.env, SURFCORE_FIXTURE_STATE: primary }, windowsHide: true });
  const exited = once(holder, 'close');
  try {
    const lines = createInterface({ input: holder.stdout });
    assert.deepEqual(await once(lines, 'line', { signal: AbortSignal.timeout(5000) }), ['held']);
    const blocked = launch(t, fixture);
    await assert.rejects(blocked.version(), /EBUSY|EPERM|EACCES/);
    assert.equal((await blocked.exited)[0], 1);
  } finally {
    holder.stdin.end('\n');
    await exited;
  }
  assert.deepEqual(await readFile(primary), before);
  await fixture.assertDataPreserved();
});

testManaged('state recovery verifies the signed checkpoint and the independent initial digest', async (t) => {
  const fixture = await setup(t);
  await fixture.stageVersion(fixture.version);
  const ready = launch(t, fixture);
  assert.equal(await ready.version(), fixture.version);
  await ready.stop();
  const { releaseDirectory } = await import('../updater/installation.mjs');
  const { ASSETS } = await import('../updater/release.mjs');
  const { active } = await fixture.state();
  await rm(join(releaseDirectory(fixture.installation, active), ASSETS.signature));
  const primary = join(fixture.destination, 'state.json');
  await writeFile(primary, '{}');
  const fallback = launch(t, fixture);
  assert.equal(await fallback.version(), installedVersion);
  assert.deepEqual((await fixture.state()).active, fixture.installation.initial);
  await fallback.stop();

  const initialDirectory = releaseDirectory(fixture.installation, fixture.installation.initial);
  await writeFile(join(initialDirectory, 'plugin', 'panel', 'panel.css'), '/* synthetic incomplete copy */');
  await writeFile(primary, '{"schema":');
  const unavailable = launch(t, fixture);
  await assert.rejects(unavailable.version(), /运行时内容校验失败/);
  assert.equal((await unavailable.exited)[0], 1);
  assert.equal(await readFile(primary, 'utf8'), '{"schema":');
  await fixture.assertDataPreserved();
});

testManaged('state recovery checks managed readiness and replaces a failed checkpoint with the runnable fallback', async (t) => {
  const fixture = await setup(t, {
    overrideRuntime: [
      'import { existsSync } from "node:fs";',
      'import { join } from "node:path";',
      'import { startRuntime as run } from "./fixture-runtime.mjs";',
      'export function startRuntime(mode, args, options) {',
      '  if (options.bootstrap && existsSync(join(process.env.SURFCORE_DATA_DIR, "unavailable"))) throw new Error("synthetic startup failure");',
      '  return run(mode, args, options);',
      '}',
    ].join('\n'),
  });
  await fixture.stageVersion(fixture.version);
  const ready = launch(t, fixture);
  assert.equal(await ready.version(), fixture.version);
  await ready.stop();
  const primary = join(fixture.destination, 'state.json');
  const unavailable = join(fixture.applicationData, 'unavailable');
  await writeFile(unavailable, '');
  await rm(primary);
  const fallback = launch(t, fixture);
  assert.equal(await fallback.version(), installedVersion);
  await fallback.stop();

  await rm(unavailable);
  await rm(primary);
  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  await next.stop();
  await fixture.assertDataPreserved();
});

testManaged('changing state cannot designate a new unsigned initial runtime', async (t) => {
  const fixture = await setup(t);
  const { releaseDirectory } = await import('../updater/installation.mjs');
  const { sha256 } = await import('../updater/release.mjs');
  const { bundleRuntime } = await import('../updater/runtime-files.mjs');
  const state = await fixture.state();
  const initialDirectory = releaseDirectory(fixture.installation, state.active);
  const copy = join(fixture.destination, 'fixture-copy');
  await cp(initialDirectory, copy, { recursive: true });
  const style = join(copy, 'plugin', 'panel', 'panel.css');
  await writeFile(style, await readFile(style, 'utf8') + '\n/* Synthetic fixture damage. */\n');
  state.active = { version: installedVersion, sha256: sha256((await bundleRuntime(join(copy, 'plugin'))).payload) };
  await cp(copy, releaseDirectory(fixture.installation, state.active), { recursive: true });
  await writeFile(join(fixture.destination, 'state.json'), JSON.stringify(state));

  const next = launch(t, fixture);
  assert.equal(await next.version(), installedVersion);
  assert.equal(releaseDirectory(fixture.installation, (await fixture.state()).active), initialDirectory);
  await next.stop();
});
