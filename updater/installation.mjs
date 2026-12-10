import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ASSETS, compareStableVersions, isStableVersion, readPackage, sha256, signingPublicKey, verifyManifest,
} from './release.mjs';
import { InvalidRuntimeFileError, assertDirectory, bundleRuntime, encodeBundle, readRegularFile, writeRuntime } from './runtime-files.mjs';

const stateName = 'state.json';
const checkpointName = 'startup-checkpoint.json';
export const trustName = 'installation-trust.json';
const stateLimit = 64 * 1024;
const stateFile = (root) => join(root, stateName);

function validRef(ref) {
  return isStableVersion(ref?.version) && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256);
}

function sameRef(left, right) {
  return Boolean(left && right && left.version === right.version && left.sha256 === right.sha256);
}

export function releaseDirectory({ root }, ref) {
  if (!validRef(ref)) throw new Error('运行时版本引用无效。');
  return join(root, 'releases', ref.version + '-' + ref.sha256);
}

export async function openInstallation(directory) {
  await assertDirectory(directory);
  const root = await realpath(directory);
  await assertDirectory(join(root, 'releases'));
  const trust = JSON.parse(await readRegularFile(join(root, trustName), 8192));
  if (trust?.schema !== 1 || !validRef(trust.initial) || typeof trust.publicKey !== 'string') {
    throw new Error('安装时的运行时与签名公钥记录无效。');
  }
  return { root, initial: trust.initial, publicKey: signingPublicKey(trust.publicKey) };
}

export async function readState({ root }) {
  const state = JSON.parse(await readRegularFile(stateFile(root), stateLimit));
  if (Number.isSafeInteger(state?.schema) && state.schema > 1) throw new Error('不支持此运行时状态版本。');
  if (state?.schema !== 1 || !validRef(state.active) || typeof state.auto !== 'boolean' ||
      (state.lastKnownGood != null && !validRef(state.lastKnownGood)) ||
      !Number.isSafeInteger(state.autoEpoch) || state.autoEpoch < 0 ||
      !Array.isArray(state.leases) || state.leases.some((pid) => !Number.isInteger(pid) || pid < 1) ||
      (state.pending !== null && (!validRef(state.pending?.ref) || !['auto', 'manual'].includes(state.pending.source))) ||
      (state.trial !== null && !validRef(state.trial)) ||
      (state.rollback !== null && (!validRef(state.rollback?.ref) || !['unhealthy', 'interrupted', 'verification'].includes(state.rollback.reason)))) {
    throw new InvalidRuntimeFileError('运行时状态无效。');
  }
  return state;
}

// Only missing files and explicit content/format errors permit startup recovery.
async function readRecoveryRecord(read) {
  try {
    return await read();
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError || error instanceof InvalidRuntimeFileError) return null;
    throw error;
  }
}

async function readCheckpoint(root) {
  const record = JSON.parse(await readRegularFile(join(root, checkpointName), stateLimit));
  if (record?.schema !== 1 || !validRef(record.active)) throw new InvalidRuntimeFileError('启动检查点无效。');
  const { version, sha256 } = record.active;
  return { version, sha256 };
}

async function writeRecord(root, name, record) {
  const temporary = join(root, '.state-' + randomUUID());
  const bytes = Buffer.from(JSON.stringify(record) + '\n');
  if (bytes.length > stateLimit) throw new Error('运行时状态超过大小限制。');
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(root, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

function writeState(root, state) {
  return writeRecord(root, stateName, state);
}

function defaultState(ref) {
  return {
    schema: 1, active: ref, lastKnownGood: null, pending: null, trial: null, rollback: null, auto: false, autoEpoch: 0, leases: [],
  };
}

export async function initializeState(root, ref) {
  await writeState(root, defaultState(ref));
}

async function withLock({ root }, name, run, signal) {
  const windows = process.platform === 'win32';
  const pathHash = createHash('sha256').update(windows ? root.toLowerCase() : root).digest('hex');
  // The OS releases the pipe lock when its owner exits, including after a crash.
  const address = (windows ? '\\\\.\\pipe\\' : '\0') + 'surfcore-update-' + name + '-' + pathHash;
  const limit = Date.now() + 40_000;
  const server = createServer((socket) => socket.destroy());
  while (true) {
    signal?.throwIfAborted();
    try {
      await once(server.listen({ path: address, readableAll: false, writableAll: false }), 'listening');
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || Date.now() >= limit) throw error;
      await delay(35, undefined, { signal });
    }
  }
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function setAuto(installation, auto) {
  if (typeof auto !== 'boolean') throw new Error('请选择是否启用自动更新。');
  await withLock(installation, 'state', async () => {
    const state = await readState(installation);
    if (state.auto !== auto) state.autoEpoch++;
    state.auto = auto;
    if (!auto && state.pending?.source === 'auto') state.pending = null;
    await writeState(installation.root, state);
  });
}

function stageAllowed(state, ref, source, epoch) {
  if (compareStableVersions(ref.version, state.active.version) <= 0) {
    if (source === 'manual') throw new Error('此更新版本已不再高于当前安装版本。');
    return false;
  }
  if (source === 'manual') return true;
  return state.auto && state.autoEpoch === epoch && state.pending?.source !== 'manual' &&
    state.rollback?.ref.version !== ref.version &&
    (!state.pending || compareStableVersions(ref.version, state.pending.ref.version) >= 0);
}

function verifyRuntime(runtime, ref) {
  if (runtime.version !== ref.version || sha256(runtime.payload) !== ref.sha256) {
    throw new Error('运行时内容校验失败。');
  }
}

async function verifyRelease(installation, ref, signedOnly = false) {
  await assertDirectory(installation.root);
  await assertDirectory(join(installation.root, 'releases'));
  const directory = releaseDirectory(installation, ref);
  await assertDirectory(directory);
  let manifest;
  if (signedOnly || !sameRef(ref, installation.initial)) {
    const [encoded, signature] = await Promise.all([
      readRegularFile(join(directory, ASSETS.manifest), 8192),
      readRegularFile(join(directory, ASSETS.signature), 64),
    ]);
    manifest = verifyManifest(encoded, signature, installation.publicKey);
    if (!sameRef(manifest, ref)) throw new Error('运行时与已签名的版本引用不符。');
  }
  const runtime = await bundleRuntime(join(directory, 'plugin'));
  if (manifest && manifest.bytes !== runtime.payload.length) throw new Error('运行时与已签名的包大小不符。');
  verifyRuntime(runtime, ref);
  return runtime.files;
}

async function storeStaged(installation, ref, release, files) {
  const directory = releaseDirectory(installation, ref);
  const releases = join(installation.root, 'releases');
  await assertDirectory(releases);
  const existing = await lstat(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    try {
      await verifyRelease(installation, ref, true);
      return;
    } catch {
      // A fresh verified package can replace an interrupted or corrupt stage.
    }
  }
  const temporary = await mkdtemp(join(releases, '.staging-'));
  try {
    await writeRuntime(join(temporary, 'plugin'), files);
    await writeFile(join(temporary, ASSETS.manifest), release.encoded, { flag: 'wx' });
    await writeFile(join(temporary, ASSETS.signature), release.signature, { flag: 'wx' });
    if (existing) await rename(directory, join(releases, '.rejected-' + randomUUID()));
    await rename(temporary, directory);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function stageRelease(installation, release, { source, epoch, download, signal }) {
  const manifest = verifyManifest(release.encoded, release.signature, installation.publicKey);
  const ref = { version: manifest.version, sha256: manifest.sha256 };
  return withLock(installation, 'download', async () => {
    const needsDownload = await withLock(installation, 'state', async () => {
      const state = await readState(installation);
      if (!stageAllowed(state, ref, source, epoch)) return false;
      if (!sameRef(state.pending?.ref, ref)) return true;
      try {
        await verifyRelease(installation, ref, true);
      } catch {
        return true;
      }
      if (state.pending.source !== source) {
        state.pending.source = source;
        await writeState(installation.root, state);
      }
      return false;
    }, signal);
    if (!needsDownload) return;
    const payload = await download(release, { signal });
    if (payload.length !== manifest.bytes || sha256(payload) !== ref.sha256) throw new Error('更新包内容校验失败。');
    const { version, files } = readPackage(payload);
    if (version !== ref.version || !encodeBundle(files).equals(payload)) throw new Error('更新包版本或文件顺序无效。');
    await withLock(installation, 'state', async () => {
      const state = await readState(installation);
      if (!stageAllowed(state, ref, source, epoch)) return;
      await storeStaged(installation, ref, release, files);
      signal?.throwIfAborted();
      state.pending = { ref, source };
      await writeState(installation.root, state);
    }, signal);
  }, signal);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function rollBack(state, ref, reason) {
  state.rollback = { ref, reason };
  state.trial = null;
  if (sameRef(state.pending?.ref, ref)) state.pending = null;
}

async function startVerified(ref, files, start) {
  if (!start) return { ref, files };
  const session = await start(ref, files);
  try {
    await session.ready;
    return { ref, session };
  } catch (error) {
    await session.stop();
    throw error;
  }
}

export async function selectRuntime(installation, { activate, probe, start, transient = false }) {
  return withLock(installation, 'state', async () => {
    const primary = await readRecoveryRecord(() => readState(installation));
    const state = primary ?? defaultState(await readRecoveryRecord(() => readCheckpoint(installation.root)) ?? installation.initial);
    state.leases = state.leases.filter(processExists);
    if (state.trial) rollBack(state, state.trial, 'interrupted');
    if (!state.auto && state.pending?.source === 'auto') state.pending = null;
    if (state.pending && compareStableVersions(state.pending.ref.version, state.active.version) <= 0) state.pending = null;
    const refs = [state.active, state.lastKnownGood, installation.initial]
      .filter((ref, index, all) => ref && all.findIndex((other) => sameRef(ref, other)) === index);
    let selected;
    let failure;
    for (const ref of refs) {
      let files;
      try {
        files = await verifyRelease(installation, ref);
      } catch (error) {
        if (!primary && error.code && !['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        failure ??= { error, reason: 'verification' };
        continue;
      }
      if (activate && !failure && !state.leases.length && state.pending) {
        const candidate = state.trial = state.pending.ref;
        await writeState(installation.root, state);
        try {
          if (await probe(await verifyRelease(installation, candidate, true)) !== candidate.version) {
            throw new Error('运行时健康检查版本不符。');
          }
          selected = await startVerified(candidate, await verifyRelease(installation, candidate, true), start);
        } catch {
          rollBack(state, candidate, 'unhealthy');
        }
        if (selected) {
          state.lastKnownGood = ref;
          state.active = candidate;
          state.trial = state.pending = state.rollback = null;
          break;
        }
      }
      try {
        selected = await startVerified(ref, files, start);
      } catch (error) {
        if (error.code === 'EADDRINUSE' && (!primary || state.leases.length)) throw error;
        if (!primary && ['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
        failure ??= { error, reason: 'unhealthy' };
        continue;
      }
      if (failure) {
        if (primary) rollBack(state, state.active, failure.reason);
        state.active = ref;
        state.lastKnownGood = null;
      }
      break;
    }
    if (!selected) {
      if (!primary) throw new Error('无法恢复运行时状态：' + failure.error.message, { cause: failure.error });
      throw failure.error;
    }
    // A one-shot CLI can use verified bytes. The supervised entry point owns repair.
    if (transient || (!primary && !selected.session)) return selected;
    if (!state.leases.includes(process.pid)) state.leases.push(process.pid);
    try {
      if (selected.session) {
        const { version, sha256 } = selected.ref;
        await writeRecord(installation.root, checkpointName, { schema: 1, active: { version, sha256 } });
      }
      await writeState(installation.root, state);
    } catch (error) {
      await selected.session?.stop();
      throw error;
    }
    if (!primary) {
      const source = sameRef(selected.ref, installation.initial) ? '安装时固定的初始版本' : '启动检查点';
      console.error('已从' + source + '恢复运行时状态，版本 ' + selected.ref.version + '。');
    }
    return selected;
  });
}
