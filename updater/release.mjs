import { createHash, createPublicKey, verify } from 'node:crypto';

export const REPOSITORY = 'In-the-sudden/surfcore-codex';
export const BOOTSTRAP_PROTOCOL = 2;
export const ASSETS = Object.freeze({
  package: 'surfcore-runtime-win32.json',
  manifest: 'surfcore-runtime-win32.manifest.json',
  signature: 'surfcore-runtime-win32.manifest.sig',
});
export const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 256;
const MAX_MANIFEST_BYTES = 8 * 1024;
const limits = { package: MAX_PACKAGE_BYTES, manifest: MAX_MANIFEST_BYTES, signature: 64 };
const latest = 'https://api.github.com/repos/' + REPOSITORY + '/releases/latest';
const assetRoot = 'https://github.com/' + REPOSITORY + '/releases/download/';
const githubCdn = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']);
const versionPattern = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2,3}$/;
const requiredFiles = new Set([
  '.codex-plugin/plugin.json', '.mcp.json', 'assets/icon.jpg',
  'characters/lin/persona.md', 'characters/ming/persona.md', 'skills/role-companion/SKILL.md',
  'panel/avatar.jpg', 'panel/index.html', 'panel/memory-cloud.js', 'panel/memory-graph.css',
  'panel/panel.css', 'panel/panel.js', 'panel/qq.js', 'panel/update.js',
  'src/cli.mjs', 'src/entrypoint.mjs', 'src/mcp.mjs', 'src/panel-launcher.mjs', 'src/panel-worker.mjs', 'src/panel.mjs', 'src/runtime.mjs',
]);

export function isStableVersion(version) {
  return typeof version === 'string' && versionPattern.test(version);
}

export function compareStableVersions(left, right) {
  if (!isStableVersion(left) || !isStableVersion(right)) throw new Error('稳定版本号无效。');
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const order = (a[i] ?? 0) - (b[i] ?? 0);
    if (order) return Math.sign(order);
  }
  return 0;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function signingPublicKey(key) {
  const publicKey = key?.type === 'public' ? key : createPublicKey(key);
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('安装时的签名公钥必须是 Ed25519 公钥。');
  return publicKey;
}

function releasedAt(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= now && new Date(parsed).toISOString() === value.replace('Z', '.000Z');
}

export function verifyManifest(encoded, signature, publicKey, now = Date.now()) {
  if (encoded.length > MAX_MANIFEST_BYTES || signature.length !== 64 ||
      !verify(null, encoded, signingPublicKey(publicKey), signature)) {
    throw new Error('更新清单签名校验失败。');
  }
  const manifest = JSON.parse(encoded.toString('utf8'));
  if (manifest?.schema !== 1 || manifest.repository !== REPOSITORY || manifest.platform !== 'win32' ||
      manifest.bootstrap !== BOOTSTRAP_PROTOCOL || !isStableVersion(manifest.version) ||
      !releasedAt(manifest.notBefore, now) || !Number.isInteger(manifest.bytes) ||
      manifest.bytes < 1 || manifest.bytes > MAX_PACKAGE_BYTES ||
      typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error('更新清单的版本、平台、启动器协议、发布时间或校验信息无效。');
  }
  return manifest;
}

function inspectRelease(data, installed, now) {
  if (data?.draft !== false || data.prerelease !== false || !releasedAt(data.published_at, now) ||
      typeof data.tag_name !== 'string' || !data.tag_name.startsWith('v') || !isStableVersion(data.tag_name.slice(1))) {
    throw new Error('未找到已发布的稳定版本。');
  }
  const version = data.tag_name.slice(1);
  if (compareStableVersions(version, installed) <= 0) return null;
  if (!Array.isArray(data.assets)) throw new Error('发布缺少更新文件。');
  const assets = {};
  for (const [kind, name] of Object.entries(ASSETS)) {
    const matches = data.assets.filter((asset) => typeof asset?.name === 'string' && asset.name.toLowerCase() === name);
    const [asset] = matches;
    const url = assetRoot + data.tag_name + '/' + name;
    if (matches.length !== 1 || asset.name !== name || asset.state !== 'uploaded' ||
        asset.browser_download_url !== url || !Number.isInteger(asset.size) || asset.size < 1 || asset.size > limits[kind]) {
      throw new Error('发布缺少完整的官方更新文件。');
    }
    assets[kind] = { url, size: asset.size };
  }
  return { version, assets };
}

async function responseBytes(response, limit) {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body?.cancel();
    throw new Error('更新下载超过大小限制。');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('更新下载缺少内容。');
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) throw new Error('更新下载超过大小限制。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

export function createReleaseClient({ publicKey, fetch: fetchImpl = globalThis.fetch, now = Date.now }) {
  const key = signingPublicKey(publicKey);
  async function request(url, limit, signal, asset = false) {
    const timeout = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (let redirects = 0; ; redirects++) {
      const response = await fetchImpl(url, {
        redirect: 'manual', signal: requestSignal,
        headers: { Accept: asset ? 'application/octet-stream' : 'application/vnd.github+json' },
      });
      if (response.status === 200) return responseBytes(response, limit);
      await response.body?.cancel();
      if (!asset || redirects >= 2 || ![301, 302, 303, 307, 308].includes(response.status)) {
        throw new Error('无法下载官方更新文件（HTTP ' + response.status + '）。');
      }
      const redirect = new URL(response.headers.get('location') || '', url);
      if (redirect.protocol !== 'https:' || redirect.port || redirect.username || redirect.password ||
          !githubCdn.has(redirect.hostname)) throw new Error('更新下载重定向地址无效。');
      url = redirect.href;
    }
  }

  async function getAsset(asset, signal) {
    const bytes = await request(asset.url, asset.size, signal, true);
    if (bytes.length !== asset.size) throw new Error('更新文件大小与发布记录不一致。');
    return bytes;
  }

  return {
    async check(installed, { signal } = {}) {
      const release = inspectRelease(JSON.parse(await request(latest, 256 * 1024, signal)), installed, now());
      if (!release) return null;
      const { version, assets } = release;
      const [encoded, signature] = await Promise.all([getAsset(assets.manifest, signal), getAsset(assets.signature, signal)]);
      const manifest = verifyManifest(encoded, signature, key, now());
      if (manifest.version !== version || manifest.bytes !== assets.package.size) {
        throw new Error('签名清单与发布版本或文件大小不一致。');
      }
      return { version, encoded, signature, manifest };
    },
    async download(release, { signal } = {}) {
      const manifest = verifyManifest(release.encoded, release.signature, key, now());
      const url = assetRoot + 'v' + manifest.version + '/' + ASSETS.package;
      const payload = await getAsset({ url, size: manifest.bytes }, signal);
      if (sha256(payload) !== manifest.sha256) throw new Error('更新包内容校验失败。');
      return payload;
    },
  };
}

export function isRuntimePath(path) {
  if (typeof path !== 'string') return false;
  if (requiredFiles.has(path)) return true;
  const extra = /^(?:src\/([a-z0-9][a-z0-9_-]{0,63})\.(?:mjs|py|cs)|characters\/([a-z0-9][a-z0-9_-]{0,63})\/persona\.md)$/.exec(path);
  return Boolean(extra && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(extra[1] || extra[2]));
}

export function readPackage(payload) {
  if (payload.length > MAX_PACKAGE_BYTES) throw new Error('更新包超过大小限制。');
  const entries = JSON.parse(payload.toString('utf8'));
  if (!Array.isArray(entries) || entries.length > MAX_FILES) throw new Error('更新包文件列表无效。');
  const files = new Map();
  const names = new Set();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('更新包仅接受普通文件。');
    const [path, content] = entry;
    if (!isRuntimePath(path) || names.has(path.toLowerCase()) || typeof content !== 'string' ||
        content.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new Error('更新包文件路径或大小无效。');
    const bytes = Buffer.from(content, 'base64');
    if (bytes.length > MAX_FILE_BYTES || bytes.toString('base64') !== content) throw new Error('更新包文件内容无效。');
    names.add(path.toLowerCase());
    files.set(path, bytes);
  }
  if ([...requiredFiles].some((path) => !files.has(path))) throw new Error('更新包缺少运行时文件。');
  const plugin = JSON.parse(files.get('.codex-plugin/plugin.json').toString('utf8'));
  if (plugin?.name !== 'surfcore-codex' || !isStableVersion(plugin.version)) throw new Error('更新包插件身份无效。');
  return { version: plugin.version, files };
}
