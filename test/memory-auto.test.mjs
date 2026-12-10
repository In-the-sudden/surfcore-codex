import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';

process.env.SURFCORE_DATA_DIR = await mkdtemp(join(tmpdir(), 'surfcore-memory-auto-'));
const store = await import('../plugin/src/store.mjs');
const { autoExtractMemory } = await import('../plugin/src/memory-extraction.mjs');

test('ten pending records trigger immediately and each scope retains its own pending items', async () => {
  await store.createCharacter('automatic', '# Automatic');
  for (let index = 0; index < 10; index++) await store.addMemory('automatic', 'qq-10002', { incoming: '消息' + index, reply: '收到' });
  await store.addMemory('automatic', 'qq-10003', { incoming: '另一会话', reply: '收到' });
  let calls = 0;
  const result = await autoExtractMemory('automatic', 'qq-10002', { owner: '10001', generate: async ({ message }) => {
    calls++;
    const input = JSON.parse(message);
    assert.equal(input.maxChars, 100);
    assert.equal(input.records.length, 10);
    return JSON.stringify({ candidates: [{ sourceIds: [input.records[0].sourceId], who: '', event: '记住一件事', feeling: '', importance: 2 }] });
  } });
  assert.equal(result.processed, 10);
  assert.equal(calls, 1);
  assert.equal((await store.extractionStatus('automatic', 'qq-10003')).pending, 1);
});

test('under ten waits for quiet and oversize summaries stay pending', async () => {
  await store.createCharacter('automatic-wait', '# Automatic wait');
  await store.addMemory('automatic-wait', 'qq-10004', { incoming: '一条', reply: '回复' });
  const now = Date.now();
  assert.equal((await autoExtractMemory('automatic-wait', 'qq-10004', { owner: '10001', now })).reason, 'waiting');
  const future = now + 2 * 60 * 60 * 1000;
  const result = await autoExtractMemory('automatic-wait', 'qq-10004', { owner: '10001', now: future, generate: async ({ message }) => {
    const input = JSON.parse(message);
    return JSON.stringify({ candidates: [{ sourceIds: [input.records[0].sourceId], who: '', event: '长'.repeat(101), feeling: '', importance: 1 }] });
  } });
  assert.match(result.error, /额度|日期/);
  assert.equal((await store.extractionStatus('automatic-wait', 'qq-10004')).pending, 1);
});

test('remaining daily allowance permits recompression of previous summaries and new records', async () => {
  await store.createCharacter('automatic-limit', '# Automatic limit');
  const now = Date.now();
  for (let index = 0; index < 10; index++) await store.addMemory('automatic-limit', 'qq-10005', { incoming: '一条' + index, reply: '回复' });
  const first = await autoExtractMemory('automatic-limit', 'qq-10005', { owner: '10001', now, generate: async ({ message }) => {
    const input = JSON.parse(message);
    return JSON.stringify({ candidates: [{ sourceIds: [input.records[0].sourceId], who: '', event: '字'.repeat(80), feeling: '', importance: 1 }] });
  } });
  assert.equal(first.processed, 10);
  for (let index = 0; index < 10; index++) await store.addMemory('automatic-limit', 'qq-10005', { incoming: '新' });
  const second = await autoExtractMemory('automatic-limit', 'qq-10005', { owner: '10001', now, generate: async ({ message }) => {
    const input = JSON.parse(message);
    assert.equal(input.maxChars, 100);
    assert.equal(input.records.length, 10);
    assert.equal(input.previousCandidates[0].event, '字'.repeat(80));
    return JSON.stringify({ candidates: [{ sourceIds: [input.records[0].sourceId], previousCandidateIds: [input.previousCandidates[0].id],
      who: '', event: '合'.repeat(100), feeling: '', importance: 1 }] });
  } });
  assert.equal(second.processed, 10);
  assert.equal(second.merged, true);
  assert.equal(second.remaining, 0);
  const status = await store.extractionStatus('automatic-limit', 'qq-10005');
  assert.equal(status.pending, 0);
  assert.equal(status.todayChars, 100);
  assert.equal(status.candidates.length, 2);
  assert.equal(status.candidates[0].superseded, true);
  assert.equal(status.todayCandidates.length, 1);
  assert.equal(status.todayCandidates[0].sourceIds.length, 2);
});

test('bridge resumes pending extraction after pause without requiring a new message', async () => {
  const { createMessageHandler } = await import('../plugin/src/bridge.mjs');
  const scope = 'qq-10001';
  await store.addMemory('lin', scope, { incoming: '待压缩的记录' });
  const timers = new Set();
  let paused = false, generation = 0, calls = 0;
  const handle = createMessageHandler({ owner: '10001', selfId: '10002',
    shouldContinue: () => !paused, generationToken: () => generation,
    autoExtract: async (characterId, pendingScope) => {
      assert.equal(characterId, 'lin');
      assert.equal(pendingScope, scope);
      calls++;
      return { triggered: true, pending: 0 };
    },
    scheduleTimer: (callback) => { timers.add(callback); return callback; },
    cancelTimer: (timer) => timers.delete(timer),
  });
  const fire = () => {
    const [callback] = timers;
    if (callback) { timers.delete(callback); callback(); }
  };
  try {
    await handle.resumeExtractions();
    paused = true; generation++;
    fire();
    assert.equal(calls, 0);
    paused = false;
    fire();
    await Promise.resolve();
    assert.equal(calls, 1);
  } finally { await handle.close(); }
});

test('consent does not schedule group extraction when group participation is disabled', async () => {
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const timers = new Set();
  const handle = createMessageHandler({ owner: '10002', selfId: '10001', groups: ['10003'],
    social: { enabled: false }, deliver: async () => {}, autoExtract: async () => {},
    scheduleTimer: (callback) => { timers.add(callback); return callback; },
    cancelTimer: (callback) => timers.delete(callback),
  });
  try {
    assert.equal((await handle(sampleEvent('同意群聊'))).effective, false);
    assert.equal(timers.size, 0);
  } finally { await handle.close(); }
});

test('status reports when automatic model compression is in progress and when it will retry', async () => {
  const { memoryExtractionStatus } = await import('../plugin/src/memory-extraction.mjs');
  await store.createCharacter('automatic-status', '# Status');
  const scope = 'qq-group-10004', owner = '10001';
  for (let index = 0; index < 10; index++) await store.addMemory('automatic-status', scope, { incoming: '待处理' + index });
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const returned = new Promise((resolve) => { release = resolve; });
  const attempt = autoExtractMemory('automatic-status', scope, { owner, generate: async () => { entered(); return returned; } });
  try {
    await started;
    const status = await memoryExtractionStatus('automatic-status', scope, { owner });
    assert.equal(status.automatic.state, 'running');
    assert.equal(status.pending, 10);
  } finally {
    release('invalid JSON');
    await attempt;
  }
  const retry = await memoryExtractionStatus('automatic-status', scope, { owner });
  assert.equal(retry.automatic.state, 'retry');
  assert.ok(Date.parse(retry.automatic.dueAt) > Date.parse(retry.automatic.lastFailureAt));
  assert.equal(retry.pending, 10);
});

test('bridge schedules quiet time from the latest pending record and uses the returned failure backoff', async () => {
  const { createMessageHandler } = await import('../plugin/src/bridge.mjs');
  const role = 'bridge-quiet', scope = 'qq-10001', now = Date.now();
  await store.createCharacter(role, '# Quiet');
  await store.activateCharacter(role);
  await writeFile(join(process.env.SURFCORE_DATA_DIR, 'characters', role, scope + '.jsonl'), [
    { id: 'a'.repeat(24), at: new Date(now - 30 * 60_000).toISOString(), incoming: 'early record' },
    { id: 'b'.repeat(24), at: new Date(now - 5 * 60_000).toISOString(), incoming: 'latest record' },
  ].map(JSON.stringify).join('\n') + '\n');
  const status = await store.extractionStatus(role, scope);
  assert.equal(status.firstPendingAt, new Date(now - 30 * 60_000).toISOString());
  assert.equal(status.lastPendingAt, new Date(now - 5 * 60_000).toISOString());
  const timers = new Map(), observations = [];
  let clock = now;
  const handle = createMessageHandler({ owner: '10001', selfId: '10002',
    autoExtract: async (id, pendingScope, options) => {
      const result = await autoExtractMemory(id, pendingScope, { ...options, now: clock,
        generate: async () => { throw new Error('retry later'); } });
      observations.push(result);
      return result;
    },
    scheduleTimer: (callback, delay) => { timers.set(callback, delay); return callback; },
    cancelTimer: (callback) => timers.delete(callback), onError: () => {},
  });
  const fire = async () => {
    const [callback] = timers.keys();
    assert.ok(callback);
    timers.delete(callback); callback();
    // Wait for the asynchronous storage checks without running a real timer.
    for (let index = 0; index < 1000 && !timers.size; index++) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(timers.size, 1);
  };
  try {
    await handle.resumeExtractions();
    await fire();
    assert.equal(observations[0].reason, 'waiting');
    assert.equal(Date.parse(observations[0].dueAt), now + 10 * 60_000);
    assert.ok([...timers.values()][0] > 9 * 60_000);
    clock = now + 10 * 60_000;
    await fire();
    assert.equal(observations[1].error, 'retry later');
    assert.equal(Date.parse(observations[1].dueAt), clock + 5 * 60_000);
    assert.equal((await store.extractionSchedule(role, scope)).attempts, 1);
  } finally { await handle.close(); }
});

test('automatic extraction waits for both a queued group burst and an active waiter retry', { timeout: 5_000 }, async () => {
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const timers = new Map(), busyDelay = 123;
  const retryStarted = Promise.withResolvers(), releaseRetry = Promise.withResolvers();
  const extractionStarted = Promise.withResolvers(), releaseExtraction = Promise.withResolvers();
  let turns = 0, extractions = 0;
  const handle = createMessageHandler({ owner: '10002', selfId: '10001', groups: ['10004'], record: false,
    groupBursts: true, social: { enabled: true }, busyExtractionDelayMs: busyDelay,
    generate: async () => {
      if (++turns === 1) return '{"action":"wait","waitMs":5000}';
      retryStarted.resolve();
      await releaseRetry.promise;
      return '{"action":"speak","text":"回复"}';
    },
    deliver: async () => {},
    autoExtract: async () => {
      extractions++;
      extractionStarted.resolve();
      await releaseExtraction.promise;
      return { triggered: false, reason: 'empty' };
    },
    scheduleTimer: (callback, delay) => { timers.set(callback, delay); return callback; },
    cancelTimer: (callback) => timers.delete(callback),
  });
  const fire = (delay) => {
    const [callback] = [...timers].find(([, ms]) => ms === delay) ?? [];
    assert.ok(callback, 'expected a timer after ' + delay + ' ms');
    timers.delete(callback);
    callback();
  };
  try {
    await handle(sampleEvent('同意群聊', 1));
    const incoming = sampleEvent('一条待处理群消息', 2);
    incoming.message.unshift({ type: 'at', data: { qq: '10001' } });
    const queued = handle({ ...incoming, message_type: 'group', group_id: 10004, user_id: 10003 });
    await setImmediate();
    fire(0);
    await Promise.resolve();
    assert.equal(turns, 0, 'group burst was still buffered');
    assert.equal(extractions, 0, 'queued chat should defer extraction');

    await handle.idle();
    assert.equal((await queued).action, 'wait');
    fire(5_000);
    await retryStarted.promise;
    fire(busyDelay);
    await Promise.resolve();
    assert.equal(extractions, 0, 'a timer retry holds a slot without a queued incoming message');
    releaseRetry.resolve();
    await handle.idle();

    fire(busyDelay);
    await extractionStarted.promise;
    let drained = false;
    const draining = handle.idle().then(() => { drained = true; });
    await setImmediate();
    assert.equal(drained, false);
    releaseExtraction.resolve();
    await draining;
    assert.equal(extractions, 1);
  } finally {
    releaseRetry.resolve();
    releaseExtraction.resolve();
    await handle.close();
  }
});

test('fixed daily and weekly budget at 20 percent defers automatic extraction without blocking manual extraction', async () => {
  const { memoryExtractionStatus, extractMemoryBatch } = await import('../plugin/src/memory-extraction.mjs');
  const { recordUsage, requireBudget, setBudget, setQuotaPolicy } = await import('../plugin/src/settings.mjs');
  const role = 'automatic-low-budget', scope = 'qq-10002', owner = '10002', now = Date.now();
  const status = async () => (await memoryExtractionStatus(role, scope, { owner, now })).automatic.state;
  const quotaPolicy = { enabled: true, primaryRemaining: 20, secondaryRemaining: 10 };
  const shouldNotGenerate = () => assert.fail('automatic extraction called the model with low budget');
  const assertDeferred = async () => {
    assert.equal(await status(), 'low-budget');
    assert.deepEqual(await autoExtractMemory(role, scope, { owner, now, generate: shouldNotGenerate }), {
      triggered: false, reason: 'low-budget', dueAt: new Date(now + 30 * 60_000).toISOString(),
    });
    assert.equal((await store.extractionSchedule(role, scope)).attempts, 0);
  };
  try {
    await store.createCharacter(role, '# Low budget');
    for (let index = 0; index < 10; index++) await store.addMemory(role, scope, { incoming: '待处理' + index });
    await setBudget(100);
    await recordUsage(new Date(now), { totalTokens: 79 });
    assert.equal(await status(), 'due');
    await recordUsage(new Date(now), { totalTokens: 1 });
    await assertDeferred();

    await setQuotaPolicy(quotaPolicy);
    assert.equal(await status(), 'due', 'percentage mode masks the fixed daily limit');
    await setBudget(100, 100);
    await assertDeferred();

    let generated = 0;
    const manual = await extractMemoryBatch(role, scope, { owner, now, generate: async () => {
      await requireBudget(new Date(now));
      generated++;
      return '{"candidates":[]}';
    } });
    assert.equal(manual.processed, 10);
    assert.equal(generated, 1);
  } finally {
    await setBudget(null);
    await setQuotaPolicy({ ...quotaPolicy, enabled: false });
  }
});
