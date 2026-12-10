import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const managerURL = new URL('../updater/manager.mjs?unit', import.meta.url).href;
const installationURL = 'data:text/javascript,' + encodeURIComponent(`
  export const readState = (installation) => installation.readState();
  export const setAuto = (installation, enabled) => installation.setAuto(enabled);
  export const stageRelease = () => { throw new Error('Unexpected release staging'); };
`);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === managerURL && specifier === './installation.mjs') {
      return nextResolve(installationURL, context);
    }
    return nextResolve(specifier, context);
  },
});
const { createUpdateManager } = await import(managerURL).finally(() => hooks.deregister());

test('re-enabling auto-update during a disabled state read queues one check', async (t) => {
  const finishFirstCheck = Promise.withResolvers();
  const finishDisabledRead = Promise.withResolvers();
  let auto = true;
  let pauseNextRead = false;
  let pausedState;
  const installation = {
    async readState() {
      const snapshot = { auto };
      if (pauseNextRead) {
        pauseNextRead = false;
        pausedState = snapshot;
        await finishDisabledRead.promise;
      }
      return snapshot;
    },
    async setAuto(enabled) { auto = enabled; },
  };
  const checks = [];
  const client = {
    async check(_version, { signal }) {
      checks.push(signal);
      if (checks.length === 1) await finishFirstCheck.promise;
      signal.throwIfAborted();
      return null;
    },
  };
  const manager = createUpdateManager(installation, { version: '1.0.0' }, { client });
  t.after(async () => {
    finishFirstCheck.resolve();
    finishDisabledRead.resolve();
    await manager.close();
  });

  manager.start();
  await setImmediate();
  assert.equal(checks.length, 1);
  assert.equal((await manager.setAuto(false)).auto, false);
  assert.equal(checks[0].aborted, true);

  pauseNextRead = true;
  finishFirstCheck.resolve();
  await setImmediate();
  assert.equal(pausedState?.auto, false, 'follow-up tick captured the disabled state');

  assert.equal((await manager.setAuto(true)).auto, true);
  await manager.setAuto(true);
  assert.equal(checks.length, 1, 'the disabled read still holds the automatic slot');

  finishDisabledRead.resolve();
  await setImmediate();
  assert.equal(checks.length, 2, 'the enable requests schedule exactly one fresh check');
  assert.equal(checks[1].aborted, false);
});
