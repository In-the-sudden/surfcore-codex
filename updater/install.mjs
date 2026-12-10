import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { initializeState, openInstallation, releaseDirectory, trustName } from './installation.mjs';
import { sha256, signingPublicKey } from './release.mjs';
import { bundleRuntime, readRegularFile, writeRuntime } from './runtime-files.mjs';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from '../plugin/src/entrypoint.mjs';

const launcherFiles = ['bootstrap.mjs', 'installation.mjs', 'manager.mjs', 'probe.mjs', 'release.mjs', 'runtime-files.mjs'];
const startPanel = [
  '@echo off',
  'setlocal',
  'node "%~dp0bootstrap.mjs" cli panel-open',
  'set "surfcore_exit=%errorlevel%"',
  'if not "%surfcore_exit%"=="0" pause',
  'exit /b %surfcore_exit%',
  '',
].join('\r\n');

export async function installRuntime({ source, destination, publicKey }) {
  const key = signingPublicKey(publicKey).export({ type: 'spki', format: 'pem' });
  const { version, files, payload } = await bundleRuntime(source);
  const ref = { version, sha256: sha256(payload) };
  const target = resolve(destination);
  const parent = await realpath(dirname(target));
  const root = join(parent, basename(target));
  const existing = await lstat(root).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('独立运行时已存在。请保留现有安装和签名公钥。');

  const temporary = await mkdtemp(join(parent, '.surfcore-install-'));
  try {
    const versionDirectory = releaseDirectory({ root: temporary }, ref);
    await mkdir(versionDirectory, { recursive: true });
    await writeRuntime(join(versionDirectory, 'plugin'), files);
    for (const name of launcherFiles) {
      const bytes = await readRegularFile(fileURLToPath(new URL(name, import.meta.url)), 128 * 1024);
      await writeFile(join(temporary, name), bytes, { flag: 'wx' });
    }
    await writeFile(join(temporary, 'Start-Panel.cmd'), startPanel, { flag: 'wx' });
    const trust = { schema: 1, initial: ref, publicKey: key };
    await writeFile(join(temporary, trustName), JSON.stringify(trust) + '\n', { flag: 'wx' });
    await initializeState(temporary, ref);
    await rename(temporary, root);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return openInstallation(root);
}

if (isEntryPoint(import.meta)) {
  try {
    const [keyPath, extra] = process.argv.slice(2);
    if (process.platform !== 'win32' || !process.env.LOCALAPPDATA || !keyPath || extra) {
      throw new Error('用法（Windows）：node updater/install.mjs <可信 Ed25519 公钥文件>');
    }
    const publicKey = await readRegularFile(keyPath, 8192);
    if (!publicKey.toString('utf8').trim().startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('请提供可信的 PEM 公钥文件。');
    const installation = await installRuntime({
      source: new URL('../plugin/', import.meta.url),
      destination: join(process.env.LOCALAPPDATA, 'SurfCoreCodexRuntime'),
      publicKey,
    });
    console.log('独立运行时已安装：' + installation.root);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
