import { createPrivateKey, sign } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSETS, BOOTSTRAP_PROTOCOL, REPOSITORY, sha256 } from './release.mjs';
import { bundleRuntime, readRegularFile } from './runtime-files.mjs';
import { isEntryPoint } from '../plugin/src/entrypoint.mjs';

export async function buildRelease(source, privateKey, notBefore = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')) {
  const key = privateKey?.type === 'private' ? privateKey : createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('发布签名必须使用 Ed25519 私钥。');
  const { version, payload } = await bundleRuntime(source);
  const manifest = Buffer.from(JSON.stringify({
    schema: 1, repository: REPOSITORY, platform: 'win32', bootstrap: BOOTSTRAP_PROTOCOL, version,
    notBefore, bytes: payload.length, sha256: sha256(payload),
  }) + '\n');
  return new Map([
    [ASSETS.package, payload], [ASSETS.manifest, manifest], [ASSETS.signature, sign(null, manifest, key)],
  ]);
}

if (isEntryPoint(import.meta)) {
  try {
    const [directory, keyPath, extra] = process.argv.slice(2);
    if (!directory || !keyPath || extra) throw new Error('Usage: node updater/package.mjs <new-output-directory> <ed25519-private-key.pem>');
    const key = await readRegularFile(keyPath, 8192);
    const assets = await buildRelease(new URL('../plugin/', import.meta.url), key);
    await mkdir(directory);
    for (const [name, bytes] of assets) await writeFile(join(directory, name), bytes, { flag: 'wx' });
    console.log('Packaged three signed Windows release assets.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
