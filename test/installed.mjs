import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { launchCodex } from '../plugin/src/codex.mjs';

const cwd = await mkdtemp(join(tmpdir(), 'surfcore-plugin-'));
const server = launchCodex(cwd, { plugins: true });
try {
  await server.initialize();
  const { data } = await server.request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 100 });
  const roles = data.find(({ name }) => name === 'surfcore_roles');
  const tools = Object.values(roles?.tools ?? {}).map(({ name }) => name);
  if (!tools.includes('get_character_context') || !tools.includes('activate_character')) {
    throw new Error('Codex did not discover the installed role tools: ' + JSON.stringify(data.map(({ name, tools }) => [name, Object.keys(tools)])));
  }
  console.log('Installed MCP server:', roles.name, '| tools:', tools.join(', '));
} finally {
  server.close();
  if (dirname(resolve(cwd)) === resolve(tmpdir())) await rm(cwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
