import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const [runtime] = process.argv.slice(2);
const scratch = await mkdtemp(join(tmpdir(), 'surfcore-startup-probe-'));
process.chdir(scratch);
for (const name of ['SURFCORE_DATA_DIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'CODEX_HOME', 'TEMP', 'TMP']) {
  process.env[name] = scratch;
}
async function cleanup() {
  process.chdir(dirname(scratch));
  await rm(scratch, { recursive: true, force: true });
}

async function panelVersion(address) {
  const url = new URL(address);
  const key = new URLSearchParams(url.hash.slice(1)).get('access');
  const [page, state] = await Promise.all([
    fetch(url.origin + '/'),
    fetch(url.origin + '/api/update', { headers: { 'x-surfcore-key': key } }),
  ]);
  await page.text();
  if (!page.ok || !state.ok) throw new Error('控制台健康检查失败。');
  return (await state.json()).installed;
}

const timer = setTimeout(async () => {
  try { await cleanup(); } finally { process.exit(1); }
}, 6_000);
try {
  const { startRuntime } = await import(pathToFileURL(join(runtime, 'src', 'runtime.mjs')).href);
  let handshake = '';
  await startRuntime('mcp', [], { scope: scratch, mcp: {
    input: Readable.from(['{"jsonrpc":"2.0","id":1,"method":"initialize"}\n']),
    output: new Writable({ write(chunk, encoding, done) { handshake += chunk.toString(); done(); } }),
  } });
  const mcp = JSON.parse(handshake).result.serverInfo;
  const panelOptions = { port: 0, maintainVoiceCache: false };
  const panel = await startRuntime('cli', ['panel'], { scope: scratch, consolePanel: {
    panelOptions, print: () => {},
  } });
  let installed;
  try {
    installed = await panelVersion(panel.url);
  } finally {
    await panel.close();
  }
  if (mcp.name !== 'surfcore-roles' || mcp.version !== installed) throw new Error('运行时入口版本不一致。');
  if (process.platform === 'win32') {
    const { panelPipeFor, requestPanelOpen } = await import(pathToFileURL(join(runtime, 'src', 'panel-launcher.mjs')).href);
    let address;
    const closeWorker = await startRuntime('panel-worker', [], { scope: scratch, workerPanel: {
      panelOptions, openBrowser: (url) => { address = url; },
    } });
    try {
      if (!closeWorker || !await requestPanelOpen(panelPipeFor(scratch)) || await panelVersion(address) !== installed) {
        throw new Error('后台控制台健康检查失败。');
      }
    } finally {
      await closeWorker?.();
    }
  }
  console.log(JSON.stringify({ version: installed }));
} finally {
  clearTimeout(timer);
  await cleanup();
}
