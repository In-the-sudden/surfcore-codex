// Explicit opt-in smoke test. Uses synthetic input and an isolated data directory.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
process.env.SURFCORE_DATA_DIR = await mkdtemp(join(tmpdir(), 'surfcore-live-panel-'));
const { characterContext } = await import('../plugin/src/store.mjs');
const { setLanguage, readBudget } = await import('../plugin/src/settings.mjs');
const { runCodex } = await import('../plugin/src/codex.mjs');
const role = await characterContext();
await setLanguage(role.id, 'en');
const reply = await runCodex({ role, message: '请简单介绍一下你自己，用一小句话。' });
const budget = await readBudget();
assert.match(reply, /[a-zA-Z]{3}/);
assert.equal(budget.turns, 1);
console.log(JSON.stringify({ reply, budget }));
