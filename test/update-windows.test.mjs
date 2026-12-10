import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ASSETS, REPOSITORY } from '../updater/release.mjs';
import { bundleRuntime } from '../updater/runtime-files.mjs';

const run = promisify(execFile);
const fromRepo = (path) => fileURLToPath(new URL(path, new URL('../', import.meta.url)));

test('Windows installer, signed packaging, Start-Panel.cmd and stdio MCP share one runtime and preserve isolated data', {
  skip: process.platform !== 'win32', timeout: 90_000,
}, async (t) => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'surfcore updater win-'));
  assert.equal(dirname(await realpath(root)), temp);
  const profile = join(root, 'profile');
  const local = join(profile, 'LocalAppData');
  const codex = join(profile, 'codex');
  const data = join(profile, 'surfcore-data');
  const workerPid = join(root, 'worker-pid');
  const workerStop = join(root, 'stop-worker');
  const panelUrl = join(root, 'panel-url');
  const destination = join(local, 'SurfCoreCodexRuntime');
  const bootstrap = join(destination, 'bootstrap.mjs');
  const options = {
    env: {
      SystemRoot: process.env.SystemRoot, Path: dirname(process.execPath),
      TEMP: root, TMP: root, USERPROFILE: profile, LOCALAPPDATA: local, APPDATA: local,
      CODEX_HOME: codex, SURFCORE_DATA_DIR: data,
    },
    cwd: root, windowsHide: true, timeout: 20_000,
  };
  const node = (...args) => run(process.execPath, args, options);

  async function stopWorker() {
    const pid = Number(await readFile(workerPid, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    }));
    if (!Number.isInteger(pid) || pid < 1) return;
    await writeFile(workerStop, '');
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
        await Promise.all([workerPid, workerStop, panelUrl].map((path) => rm(path, { force: true })));
        return;
      }
      await delay(25);
    }
    assert.fail('The isolated background panel did not exit');
  }

  let served, damaged = false;
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const { assets, version } = served;
    const releaseBase = '/' + REPOSITORY + '/releases/download/v' + version + '/';
    if (request.url === '/repos/' + REPOSITORY + '/releases/latest') {
      response.end(JSON.stringify({
        tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2020-01-01T00:00:00Z',
        assets: [...assets].map(([name, bytes]) => ({
          name, size: bytes.length, state: 'uploaded', browser_download_url: 'https://github.com' + releaseBase + name,
        })),
      }));
      return;
    }
    const name = request.url.startsWith(releaseBase) && request.url.slice(releaseBase.length);
    const bytes = assets.get(name);
    if (!bytes) response.writeHead(404).end();
    else response.end(damaged && name === ASSETS.package ? Buffer.from(bytes).fill(0, 0, 1) : bytes);
  });
  t.after(async () => {
    try {
      await stopWorker();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await Promise.all([local, codex, join(data, 'characters', 'lin')].map((directory) => mkdir(directory, { recursive: true })));
  const markers = new Map([
    [join(codex, 'marker.txt'), 'fake Codex profile\n'],
    [join(data, '.env'), 'SURFCORE_TEST_MARKER=preserve\n'],
    [join(data, 'characters', 'lin', 'persona.md'), 'fake character\n'],
    [join(data, 'characters', 'lin', 'shared.jsonl'), '{"note":"fake memory"}\n'],
  ]);
  for (const [path, contents] of markers) await writeFile(path, contents);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPath = join(root, 'synthetic-public.pem');
  const privatePath = join(root, 'synthetic-private.pem');
  await writeFile(publicPath, publicKey.export({ type: 'spki', format: 'pem' }));
  await writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await node(fromRepo('updater/install.mjs'), publicPath);

  const development = await bundleRuntime(fromRepo('plugin/'));
  const major = Number(development.version.split('.')[0]);
  const next = (major + 1) + '.0.0';
  const unhealthy = (major + 2) + '.0.0';
  const source = join(root, 'release source');
  await mkdir(source);
  await Promise.all([
    cp(fromRepo('plugin/'), join(source, 'plugin'), { recursive: true }),
    cp(fromRepo('updater/'), join(source, 'updater'), { recursive: true }),
  ]);
  const pluginManifest = join(source, 'plugin', '.codex-plugin', 'plugin.json');
  const metadata = JSON.parse(await readFile(pluginManifest, 'utf8'));
  async function publishFixture(version, failManagedWorker = false) {
    await writeFile(pluginManifest, JSON.stringify({ ...metadata, version }));
    if (failManagedWorker) {
      const src = join(source, 'plugin', 'src');
      await cp(join(src, 'runtime.mjs'), join(src, 'fixture-runtime.mjs'));
      await writeFile(join(src, 'runtime.mjs'), [
        'import { startRuntime as run } from "./fixture-runtime.mjs";',
        'export function startRuntime(mode, args, options) {',
        '  if (mode === "panel-worker" && options.bootstrap) throw new Error("synthetic managed worker failure");',
        '  return run(mode, args, options);',
        '}',
      ].join('\n'));
    }
    const output = join(root, version);
    await node(join(source, 'updater', 'package.mjs'), output, privatePath);
    const assets = new Map();
    for (const name of Object.values(ASSETS)) assets.set(name, await readFile(join(output, name)));
    served = { version, assets };
  }
  await publishFixture(next);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(options.env, {
    NODE_OPTIONS: '--import=' + new URL('./fixtures/update-windows-preload.mjs', import.meta.url).href,
    SURFCORE_TEST_FIXTURE: root,
    SURFCORE_TEST_RELEASE_ORIGIN: 'http://127.0.0.1:' + server.address().port,
  });

  async function openPanel() {
    const batch = join(destination, 'Start-Panel.cmd');
    const command = run(join(options.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/s', '/c', '""' + batch + '""'], {
      ...options, windowsVerbatimArguments: true,
    });
    command.child.stdin.end();
    await command;
    const url = new URL(await readFile(panelUrl, 'utf8'));
    const headers = { 'x-surfcore-key': new URLSearchParams(url.hash.slice(1)).get('access'), 'Content-Type': 'application/json' };
    return async (path = '', body, expectedStatus = 200) => {
      const response = await fetch(url.origin + '/api/update' + path,
        body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
      assert.equal(response.status, expectedStatus);
      return response.json();
    };
  }

  async function mcpVersion(...args) {
    const call = node(...args);
    call.child.stdin.end('{"jsonrpc":"2.0","method":"initialize","id":1}\n');
    return JSON.parse((await call).stdout).result.serverInfo.version;
  }

  let update = await openPanel();
  assert.equal((await update()).installed, development.version);
  assert.equal((await update()).auto, false);
  assert.deepEqual(requests, []);
  assert.equal((await update('/check', {})).available, next);
  damaged = true;
  assert.match((await update('/stage', { version: next }, 400)).error, /校验/);
  assert.equal((await update()).pending, null);
  assert.equal(await mcpVersion(bootstrap, 'mcp'), development.version);
  damaged = false;
  assert.deepEqual((await update('/stage', { version: next })).pending, { version: next, source: 'manual' });
  assert.equal(await mcpVersion(bootstrap, 'mcp'), development.version);

  await stopWorker();
  update = await openPanel();
  assert.equal((await update()).installed, next);
  assert.equal((await update()).pending, null);
  assert.equal(await mcpVersion(bootstrap, 'mcp'), next);
  assert.equal(await mcpVersion(fromRepo('plugin/src/mcp.mjs')), development.version);

  await publishFixture(unhealthy, true);
  assert.equal((await update('/check', {})).available, unhealthy);
  assert.equal((await update('/stage', { version: unhealthy })).pending.version, unhealthy);
  await stopWorker();
  update = await openPanel();
  assert.equal((await update()).installed, next);
  assert.deepEqual((await update()).rollback, { version: unhealthy, reason: 'unhealthy' });
  assert.equal(await mcpVersion(bootstrap, 'mcp'), next);
  await stopWorker();
  await writeFile(join(destination, 'state.json'), '{"schema":');
  update = await openPanel();
  assert.equal((await update()).installed, next);
  assert.equal((await update()).auto, false);
  assert.equal((await update()).pending, null);
  assert.equal(await mcpVersion(bootstrap, 'mcp'), next);
  assert.deepEqual((await bundleRuntime(fromRepo('plugin/'))).payload, development.payload);
  for (const [path, contents] of markers) assert.equal(await readFile(path, 'utf8'), contents);
});
