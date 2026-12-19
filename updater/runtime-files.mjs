import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRuntimePath, MAX_FILES, MAX_FILE_BYTES, MAX_PACKAGE_BYTES, readPackage } from './release.mjs';

const directories = new Set([
  '.codex-plugin', 'assets', 'characters', 'panel', 'src', 'skills',
  'skills/open-console', 'skills/open-console/agents', 'skills/role-companion', 'skills/role-companion/agents',
]);
// Codex reads these from the marketplace plugin. Standalone protocol 2 only accepts the original skill file.
const codexOnlyFiles = new Set([
  'skills/open-console/SKILL.md', 'skills/open-console/agents/openai.yaml', 'skills/role-companion/agents/openai.yaml',
]);

export async function assertDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('运行时目录必须是普通目录。');
}

export class InvalidRuntimeFileError extends Error {}

export async function readRegularFile(path, limit) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > limit) {
    throw new InvalidRuntimeFileError('运行时文件类型或大小无效。');
  }
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new InvalidRuntimeFileError('运行时文件超过大小限制。');
  return bytes;
}

export function encodeBundle(files) {
  return Buffer.from(JSON.stringify([...files.keys()].sort().map((path) => [path, files.get(path).toString('base64')])));
}

export async function bundleRuntime(source) {
  const root = source instanceof URL ? fileURLToPath(source) : source;
  const files = new Map();
  let encodedSize = 0;
  await assertDirectory(root);
  async function collect(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix + entry.name;
      const file = join(directory, entry.name);
      if (entry.isFile() && codexOnlyFiles.has(path)) continue;
      if (entry.isDirectory() && (directories.has(path) || isRuntimePath(path + '/persona.md'))) {
        await assertDirectory(file);
        await collect(file, path + '/');
      } else if (entry.isFile() && isRuntimePath(path) && files.size < MAX_FILES) {
        const bytes = await readRegularFile(file, MAX_FILE_BYTES);
        encodedSize += Math.ceil(bytes.length / 3) * 4;
        if (encodedSize > MAX_PACKAGE_BYTES) throw new Error('运行时包超过大小限制。');
        files.set(path, bytes);
      } else {
        throw new Error('运行时目录有未知路径或链接：' + path);
      }
    }
  }
  await collect(root);
  const payload = encodeBundle(files);
  return { ...readPackage(payload), payload };
}

export async function writeRuntime(directory, files) {
  await mkdir(directory);
  for (const [path, bytes] of files) {
    const file = join(directory, ...path.split('/'));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes, { flag: 'wx' });
  }
}
