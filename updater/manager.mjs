import { readState, setAuto, stageRelease } from './installation.mjs';
import { compareStableVersions, createReleaseClient } from './release.mjs';

// Only a listening managed console starts this timer.
const interval = 6 * 60 * 60 * 1000;

export function createUpdateManager(installation, running, { client = createReleaseClient(installation) } = {}) {
  const lifetime = new AbortController();
  let offer = null;
  let checked = false;
  let error = null;
  let timer;
  let automatic;
  let automaticAbort;
  let enableCheckPending = false;
  let operations = 0;

  async function status() {
    const state = await readState(installation);
    return {
      managed: true,
      installed: running.version,
      available: offer?.version ?? null,
      checked,
      auto: state.auto,
      busy: operations > 0,
      error,
      pending: state.pending ? { version: state.pending.ref.version, source: state.pending.source } : null,
      rollback: state.rollback ? { version: state.rollback.ref.version, reason: state.rollback.reason } : null,
    };
  }

  async function track(action, signal) {
    operations++;
    error = null;
    try {
      await action();
    } catch (cause) {
      if (!signal.aborted) error = cause.message;
      throw cause;
    } finally {
      operations--;
    }
  }

  async function check(signal) {
    offer = null;
    checked = false;
    offer = await client.check(running.version, { signal });
    checked = true;
    return offer;
  }

  function tick() {
    if (!timer || automatic || lifetime.signal.aborted) return;
    enableCheckPending = false;
    const abort = new AbortController();
    automaticAbort = abort;
    const signal = AbortSignal.any([abort.signal, lifetime.signal]);
    automatic = (async () => {
      const state = await readState(installation);
      signal.throwIfAborted();
      if (!state.auto || state.pending?.source === 'manual') return;
      await track(async () => {
        const release = await check(signal);
        if (release) await stageRelease(installation, release, {
          source: 'auto', epoch: state.autoEpoch, download: client.download, signal,
        });
      }, signal);
    })().catch((cause) => {
      if (!signal.aborted) error = cause.message;
    }).finally(() => {
      automatic = automaticAbort = undefined;
      if (abort.signal.aborted || enableCheckPending) tick();
    });
  }

  return {
    status,
    async check() {
      await track(() => check(lifetime.signal), lifetime.signal);
      return status();
    },
    async stage(version) {
      const release = offer;
      if (!release || version !== release.version || compareStableVersions(version, running.version) <= 0) {
        throw new Error('请先检查并选择已验证的更新版本。');
      }
      await track(() => stageRelease(installation, release, {
        source: 'manual', download: client.download, signal: lifetime.signal,
      }), lifetime.signal);
      return status();
    },
    async setAuto(enabled) {
      await setAuto(installation, enabled);
      enableCheckPending = enabled;
      if (enabled) tick();
      else automaticAbort?.abort();
      return status();
    },
    start() {
      if (timer || lifetime.signal.aborted) return;
      timer = setInterval(tick, interval);
      timer.unref();
      tick();
    },
    async close() {
      clearInterval(timer);
      timer = undefined;
      lifetime.abort();
      await automatic;
    },
  };
}
