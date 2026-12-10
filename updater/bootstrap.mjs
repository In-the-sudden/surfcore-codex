import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { openInstallation, selectRuntime } from './installation.mjs';
import { createUpdateManager } from './manager.mjs';
import { writeRuntime } from './runtime-files.mjs';

const bootstrap = fileURLToPath(import.meta.url);
const probeProgram = fileURLToPath(new URL('./probe.mjs', import.meta.url));

async function snapshot(installation, files) {
  const root = await mkdtemp(join(installation.root, '.runtime-'));
  const directory = join(root, 'plugin');
  const close = () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  try {
    // Materialize the authenticated bytes. The release tree is never imported.
    await writeRuntime(directory, files);
    return { name: basename(root), directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function withSnapshot(installation, files, use) {
  const runtime = await snapshot(installation, files);
  try {
    return await use(runtime.directory);
  } finally {
    await runtime.close();
  }
}

async function probe(installation, files) {
  return withSnapshot(installation, files, async (directory) => {
    const env = { TEMP: tmpdir(), TMP: tmpdir() };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const { stdout } = await promisify(execFile)(process.execPath, [probeProgram, directory], {
      env, timeout: 8_000, maxBuffer: 4096, windowsHide: true,
    });
    return JSON.parse(stdout).version;
  });
}

function send(channel, message) {
  return new Promise((resolve, reject) => channel.send(message, (error) => {
    if (error) reject(error);
    else resolve();
  }));
}

async function launch(installation, ref, files, mode, args) {
  const runtime = await snapshot(installation, files);
  const io = mode === 'mcp' ? 'pipe' : 'inherit';
  let child;
  try {
    child = spawn(process.execPath, [bootstrap, '--serve', runtime.name, ref.version, mode, ...args], {
      stdio: [io, io, 'inherit', 'ipc'], windowsHide: true,
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }
  const exited = once(child, 'close');
  const done = exited.finally(runtime.close);
  // A failed child can exit before the caller has finished handling its readiness error.
  void done.catch(() => {});
  const listening = new AbortController();
  const signal = AbortSignal.any([listening.signal, AbortSignal.timeout(15_000)]);
  const ready = Promise.race([
    once(child, 'message', { signal }).then(([reply]) => {
      if (reply?.ready !== true) throw Object.assign(new Error(reply?.error || '运行时就绪响应无效。'), { code: reply?.code });
    }),
    exited.then(() => { throw new Error('运行时在就绪前退出。'); }),
  ]).finally(() => listening.abort());
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done;
  }
  return {
    ready, stop,
    async run() {
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdout.pipe(process.stdout, { end: false });
      }
      try {
        await send(child, 'start');
        if (child.stdin) process.stdin.pipe(child.stdin);
        const [code] = await done;
        process.exitCode = code ?? 1;
      } catch (error) {
        await stop();
        throw error;
      } finally {
        if (child.stdin) {
          process.stdin.unpipe(child.stdin);
          process.stdin.pause();
        }
      }
    },
  };
}

async function startInstalled(installation, directory, ref, mode, args, onReady) {
  const { startRuntime } = await import(pathToFileURL(join(directory, 'src', 'runtime.mjs')).href);
  await startRuntime(mode, args, { bootstrap, scope: installation.root, updates: createUpdateManager(installation, ref), onReady });
}

async function serve(installation, [name, version, mode, ...args]) {
  if (!process.connected || !/^\.runtime-[A-Za-z0-9]{6}$/.test(name)) throw new Error('运行时服务必须由启动器监督。');
  const directory = join(installation.root, name, 'plugin');
  process.once('disconnect', () => process.exit(1));
  process.channel.unref();
  let started = false;
  try {
    await startInstalled(installation, directory, { version }, mode, args, async () => {
      process.channel.ref();
      const [, [command]] = await Promise.all([
        send(process, { ready: true }),
        once(process, 'message'),
      ]);
      if (command !== 'start') throw new Error('运行时启动未获确认。');
      started = true;
      process.channel.unref();
    });
    if (!started) throw new Error('运行时入口未报告就绪。');
  } catch (error) {
    if (started || !process.connected) throw error;
    await send(process, { error: error.message, code: error.code });
    process.exitCode = 1;
  }
}

try {
  const [mode, ...args] = process.argv.slice(2);
  if (!['mcp', 'cli', 'panel-worker', '--serve'].includes(mode) ||
      (['mcp', 'panel-worker'].includes(mode) && args.length)) {
    throw new Error('用法：node bootstrap.mjs mcp | cli <SurfCore 命令>');
  }
  const installation = await openInstallation(fileURLToPath(new URL('.', import.meta.url)));
  if (mode === '--serve') {
    await serve(installation, args);
  } else {
    // The panel client hands off to the managed worker. The worker owns activation.
    const transient = mode === 'cli' && args[0] === 'panel-open';
    const supervised = mode !== 'cli' || ['panel', 'qq'].includes(args[0]);
    const start = supervised ? (ref, files) => launch(installation, ref, files, mode, args) : undefined;
    const { ref, files, session } = await selectRuntime(installation, {
      activate: supervised, probe: (files) => probe(installation, files), start, transient,
    });
    if (session) await session.run();
    else await withSnapshot(installation, files, (directory) => startInstalled(installation, directory, ref, mode, args));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
