import childProcess from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';

const { SURFCORE_TEST_FIXTURE, SURFCORE_TEST_RELEASE_ORIGIN } = process.env;
const repository = '/In-the-sudden/surfcore-codex';
const localFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if ((url.origin === 'https://api.github.com' && url.pathname === '/repos' + repository + '/releases/latest') ||
      (url.origin === 'https://github.com' && url.pathname.startsWith(repository + '/releases/download/'))) {
    return localFetch(SURFCORE_TEST_RELEASE_ORIGIN + url.pathname, options);
  }
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return localFetch(input, options);
  throw new Error('The Windows updater fixture only permits loopback requests');
};

const spawn = childProcess.spawn;
childProcess.spawn = (executable, args, options) => {
  if (executable === process.execPath) return spawn(executable, args, options);
  if (basename(executable).toLowerCase() !== 'powershell.exe' ||
      args.at(-1) !== 'Start-Process -FilePath ([Console]::In.ReadToEnd()) -ErrorAction Stop') {
    throw new Error('Unexpected subprocess in the Windows updater fixture');
  }
  return spawn(process.execPath, ['--input-type=module', '-e', [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'writeFileSync(join(process.env.SURFCORE_TEST_FIXTURE, "panel-url"), readFileSync(0));',
  ].join('\n')], options);
};
syncBuiltinESMExports();

if (basename(process.argv[1] || '') === 'bootstrap.mjs' && process.argv[2] === 'panel-worker') {
  writeFileSync(join(SURFCORE_TEST_FIXTURE, 'worker-pid'), String(process.pid));
  const stop = join(SURFCORE_TEST_FIXTURE, 'stop-worker');
  setInterval(() => {
    if (existsSync(stop)) process.exit(0);
  }, 25).unref();
}
