import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const data = await mkdtemp(join(tmpdir(), 'surfcore-extraction-'));
process.env.SURFCORE_DATA_DIR = data;
process.env.SURFCORE_QQ_OWNER = '10001';
const store = await import('../plugin/src/store.mjs');
const { extractMemoryBatch, parseExtraction, listPendingExtractions, extractAllPending, autoExtractMemory, memoryExtractionStatus } = await import('../plugin/src/memory-extraction.mjs');

test('batch preserves provenance and scope, and successful processing is idempotent', async () => {
  await store.createCharacter('extract', '# Extract');
  await store.addMemory('extract', 'qq-group-10001', { incoming: '我今天很开心', reply: '太好了', messages: [{ senderId: '10002', messageId: '5', text: '我今天很开心' }] });
  await store.addMemory('extract', 'qq-10002', { incoming: 'private secret' });
  const file = join(data, 'characters/extract/qq-group-10001.jsonl');
  const original = await readFile(file, 'utf8');
  let calls = 0;
  const generate = async ({ message, extractionMode }) => {
    calls++;
    assert.equal(extractionMode, true);
    assert.equal(message.includes('private secret'), false);
    const { records } = JSON.parse(message);
    assert.equal(records[0].messages[0].senderId, '10002');
    return JSON.stringify({ candidates: [{ sourceIds: [records[0].sourceId], who: '10002', event: '今天开心', feeling: '开心', importance: 2 }] });
  };
  const result = await extractMemoryBatch('extract', 'qq-group-10001', { generate });
  assert.equal(result.processed, 1);
  assert.equal(result.candidates[0].feeling, '开心');
  assert.equal((await extractMemoryBatch('extract', 'qq-group-10001', { generate })).processed, 0);
  assert.equal(calls, 1);
  assert.equal((await store.extractionStatus('extract', 'qq-10002')).pending, 1);
  assert.equal((await store.extractionStatus('extract', 'qq-10002')).candidates.length, 0);
  assert.equal(await readFile(file, 'utf8'), original);
  const preview = await store.memoryRecallPreview('extract', 'qq-10002');
  assert.deepEqual(preview.sharedConcepts.map(({ text }) => text), ['今天开心']);
  assert.equal(JSON.stringify(preview.narrative).includes('今天开心'), false);
  assert.equal(JSON.stringify(preview).includes('我今天很开心'), false);
});

test('failed model, malformed output and invented sources stay pending for retry', async () => {
  await store.createCharacter('retry', '# Retry');
  await store.addMemory('retry', 'qq-10002', { incoming: '旧记录没有说话者元数据' });
  const failure = async () => { throw new Error('额度不足'); };
  await assert.rejects(extractMemoryBatch('retry', 'qq-10002', { generate: failure }), /额度不足/);
  await assert.rejects(extractMemoryBatch('retry', 'qq-10002', { generate: async () => 'not JSON' }), /JSON/);
  await assert.rejects(extractMemoryBatch('retry', 'qq-10002', { generate: async () => JSON.stringify({ candidates: [{ sourceIds: ['other'], who: '', event: '事件', feeling: '', importance: 1 }] }) }), /来源/);
  assert.equal((await store.extractionStatus('retry', 'qq-10002')).pending, 1);
  await extractMemoryBatch('retry', 'qq-10002', { generate: async ({ message }) => {
    const { records } = JSON.parse(message);
    assert.equal(records[0].messages, undefined);
    return JSON.stringify({ candidates: [{ sourceIds: [records[0].sourceId], who: '', event: '旧记录', feeling: '', importance: 1 }] });
  } });
  assert.equal((await store.extractionStatus('retry', 'qq-10002')).pending, 0);
});

test('overlapping work and changed sources cannot commit duplicate or stale results', async () => {
  await store.createCharacter('conflict', '# Conflict');
  await store.addMemory('conflict', 'qq-10002', { incoming: 'original' });
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const first = extractMemoryBatch('conflict', 'qq-10002', { generate: async () => { entered(); await waiting; return '{"candidates":[]}'; } });
  await enteredPromise;
  await assert.rejects(extractMemoryBatch('conflict', 'qq-10002', { generate: async () => '{}' }), /正在提炼/);
  release();
  await first;
  assert.equal((await store.extractionStatus('conflict', 'qq-10002')).processed, 1);
  await assert.rejects(store.extractionStatus('conflict', 'shared'), /共享/);
});

test('changed content fails the commit and an interrupted append remains retryable', async () => {
  await store.createCharacter('recovery', '# Recovery');
  await store.addMemory('recovery', 'qq-10002', { incoming: 'before' });
  const file = join(data, 'characters/recovery/qq-10002.jsonl');
  const original = await readFile(file, 'utf8');
  await assert.rejects(extractMemoryBatch('recovery', 'qq-10002', { generate: async () => {
    await writeFile(file, original.replace('before', 'after'));
    return '{"candidates":[]}';
  } }), /来源内容已更改/);
  assert.equal((await store.extractionStatus('recovery', 'qq-10002')).pending, 1);
  await appendFile(join(data, 'characters/recovery/memory-extractions.jsonl'), '{"version":1');
  await extractMemoryBatch('recovery', 'qq-10002', { generate: async () => '{"candidates":[]}' });
  assert.equal((await store.extractionStatus('recovery', 'qq-10002')).pending, 0);
});

async function readCorruptionBackup(file) {
  const prefix = basename(file) + '.corrupt-';
  const files = (await readdir(dirname(file))).filter((name) => name.startsWith(prefix));
  assert.equal(files.length, 1);
  assert.match(files[0].slice(prefix.length), /^\d+-[a-f0-9]{8}\.bak$/);
  return readFile(join(dirname(file), files[0]));
}

test('recovers a trailing memory record byte-for-byte and preserves the preceding legacy IDs', async () => {
  const role = 'trailing-memory', scope = 'qq-10002';
  await store.createCharacter(role, '# Trailing memory');
  const file = join(data, 'characters', role, scope + '.jsonl');
  const at = new Date().toISOString();
  const first = '  ' + JSON.stringify({ at, incoming: 'first' }) + ' \r';
  const second = JSON.stringify({ at, incoming: 'second' }) + ' \r';
  const clean = Buffer.from(first + '\n\n' + second + '\n');
  const partial = Buffer.concat([Buffer.from('{"incoming":"'), Buffer.from([0xe6, 0xb5])]);
  await writeFile(file, Buffer.concat([clean, partial]));

  const expectedIds = [[0, first], [2, second.trimEnd()]].map(([index, line]) =>
    createHash('sha256').update(index + ':' + line).digest('hex').slice(0, 24));
  const { batch } = await store.extractionStatus(role, scope);
  assert.deepEqual(batch.map(({ sourceId }) => sourceId), expectedIds);
  assert.deepEqual((await store.readMemory(role, scope)).map(({ id }) => id), expectedIds);
  assert.deepEqual(await readCorruptionBackup(file), partial);
  assert.deepEqual(await readFile(file), clean);
  assert.equal((await store.addMemory(role, scope, { incoming: 'after recovery' })).maintenanceError, undefined);
  const rows = await store.readMemory(role, scope);
  assert.deepEqual(rows.map(({ incoming }) => incoming), ['first', 'second', 'after recovery']);
  assert.deepEqual(rows.slice(0, 2).map(({ id }) => id), expectedIds);
});

test('adding a memory directly after an interrupted append preserves the new record', async () => {
  const role = 'append-after-tear', scope = 'qq-10002';
  await store.createCharacter(role, '# Append after tear');
  await store.addMemory(role, scope, { incoming: 'before' });
  const file = join(data, 'characters', role, scope + '.jsonl');
  const partial = Buffer.from('{"incoming":"interrupted');
  await appendFile(file, partial);

  assert.equal((await store.addMemory(role, scope, { incoming: 'after' })).maintenanceError, undefined);
  assert.deepEqual((await store.readMemory(role, scope)).map(({ incoming }) => incoming), ['before', 'after']);
  assert.deepEqual(await readCorruptionBackup(file), partial);
});

test('appending preserves valid final memory, schedule and card records missing their newline', async () => {
  const role = 'missing-journal-newline', scope = 'qq-10002', otherScope = 'qq-10003';
  await store.createCharacter(role, '# Missing journal newline');
  await store.addMemory(role, scope, { incoming: 'first' });
  const [first] = await store.readMemory(role, scope);
  await store.updateMemoryCard(role, scope, first.id, { event: 'first card' });
  await store.setExtractionSchedule(role, scope, { attempts: 2 });
  const directory = join(data, 'characters', role);
  for (const name of [scope + '.jsonl', 'memory-cards.jsonl', 'memory-extraction-schedule.jsonl']) {
    const file = join(directory, name);
    const raw = await readFile(file);
    assert.equal(raw.at(-1), 0x0a);
    await writeFile(file, raw.subarray(0, -1));
  }

  await store.addMemory(role, scope, { incoming: 'second' });
  const rows = await store.readMemory(role, scope);
  assert.deepEqual(rows.map(({ incoming }) => incoming), ['first', 'second']);
  await store.updateMemoryCard(role, scope, rows[1].id, { event: 'second card' });
  assert.deepEqual((await store.readMemory(role, scope)).map(({ card }) => card.event), ['first card', 'second card']);
  await store.setExtractionSchedule(role, otherScope, { attempts: 3 });
  assert.equal((await store.extractionSchedule(role, scope)).attempts, 2);
  assert.equal((await store.extractionSchedule(role, otherScope)).attempts, 3);
  assert.ok((await readdir(directory)).every((name) => !name.includes('.corrupt-')));
});

test('recovers a newline-terminated trailing schedule record without losing another scope', async () => {
  const role = 'trailing-schedule', scope = 'qq-10002', otherScope = 'qq-group-10003';
  await store.createCharacter(role, '# Trailing schedule');
  await store.setExtractionSchedule(role, scope, { attempts: 2, error: 'retry' });
  await store.setExtractionSchedule(role, otherScope, { attempts: 1 });
  const before = await store.extractionSchedule(role, scope);
  const other = await store.extractionSchedule(role, otherScope);
  const file = join(data, 'characters', role, 'memory-extraction-schedule.jsonl');
  const clean = await readFile(file);
  const partial = Buffer.from('{"scope":"qq-10002","attempts":\n\n');
  await appendFile(file, partial);

  assert.deepEqual(await store.extractionSchedule(role, scope), before);
  assert.deepEqual(await readCorruptionBackup(file), partial);
  assert.deepEqual(await readFile(file), clean);
  await store.setExtractionSchedule(role, scope, { attempts: 3, error: null });
  assert.deepEqual(await store.extractionSchedule(role, scope), { ...before, attempts: 3, error: null });
  assert.deepEqual(await store.extractionSchedule(role, otherScope), other);
});

test('middle corruption leaves memory and extraction schedule journals untouched', async () => {
  const role = 'middle-corruption', scope = 'qq-10002';
  await store.createCharacter(role, '# Middle corruption');
  const directory = join(data, 'characters', role);
  const memory = join(directory, scope + '.jsonl');
  const schedule = join(directory, 'memory-extraction-schedule.jsonl');
  const row = JSON.stringify({ at: new Date().toISOString(), incoming: 'valid' }) + '\n';
  const entry = JSON.stringify({ scope, attempts: 1 }) + '\n';
  const corrupt = '{"incomplete":\n';
  await writeFile(memory, row + corrupt + row);
  await writeFile(schedule, entry + corrupt + entry);
  const files = (await readdir(directory)).sort();

  await assert.rejects(store.readMemory(role, scope), /记忆记录损坏，请检查数据后重试。/);
  await assert.rejects(store.extractionStatus(role, scope), /记忆记录损坏，请检查数据后重试。/);
  await assert.rejects(store.addMemory(role, scope, { incoming: 'must not append' }), /记忆记录损坏，请检查数据后重试。/);
  await assert.rejects(store.extractionSchedule(role, scope), /提炼调度记录损坏，已停止自动提炼。/);
  assert.equal(await readFile(memory, 'utf8'), row + corrupt + row);
  assert.equal(await readFile(schedule, 'utf8'), entry + corrupt + entry);
  assert.deepEqual((await readdir(directory)).sort(), files);
});

test('recovers an incomplete first memory card and allows a new card to be written', async () => {
  const role = 'trailing-card', scope = 'qq-10002';
  await store.createCharacter(role, '# Trailing card');
  await store.addMemory(role, scope, { incoming: 'with a card' });
  const file = join(data, 'characters', role, 'memory-cards.jsonl');
  const partial = Buffer.from('{"who":"断开的卡片');
  await writeFile(file, partial);

  const [row] = await store.readMemory(role, scope);
  assert.equal(row.card, undefined);
  assert.deepEqual(await readCorruptionBackup(file), partial);
  assert.equal((await readFile(file)).length, 0);
  await store.updateMemoryCard(role, scope, row.id, { event: 'new card' });
  assert.equal((await store.readMemory(role, scope))[0].card.event, 'new card');
});

test('recall of shared and private memories repairs the common card journal only once', async () => {
  const role = 'shared-and-private-recovery', scope = 'qq-10002';
  await store.createCharacter(role, '# Shared and private recovery');
  await store.addMemory(role, 'shared', { note: 'shared' });
  await store.addMemory(role, scope, { incoming: 'private' });
  const file = join(data, 'characters', role, 'memory-cards.jsonl');
  const partial = Buffer.from('{"event":"partial');
  await writeFile(file, partial);

  const preview = await store.memoryRecallPreview(role, scope, { includeShared: true });
  assert.deepEqual(preview.shared.map(({ note }) => note), ['shared']);
  assert.deepEqual(preview.recent.map(({ incoming }) => incoming), ['private']);
  assert.deepEqual(await readCorruptionBackup(file), partial);
});

test('model-filled fields reach memory cards and same-group recall without sharing the named actor', async () => {
  await store.createCharacter('model-memory', '# Memory');
  const scope = 'qq-group-10003', destination = 'qq-group-10004';
  await store.addMemory('model-memory', scope, {
    incoming: '我给社区合唱团报名了，本来考虑了好几周，今天终于报上了。', reply: '祝排练顺利。',
    messages: [{ senderId: '10005', messageId: '8', text: '我给社区合唱团报名了，本来考虑了好几周，今天终于报上了。' }],
  });
  const { candidates: [first] } = await extractMemoryBatch('model-memory', scope, { generate: async ({ message }) => {
    const { records } = JSON.parse(message);
    return JSON.stringify({ candidates: [{ sourceIds: [records[0].sourceId], who: '10005', event: '报名参加社区合唱团', feeling: '', importance: 2,
      share: { decision: 'share', summary: '有人开始参加合唱活动' } }] });
  } });
  const { items: [row] } = await store.listMemoryPage('model-memory', { scope });
  assert.deepEqual(row.modelCards.map(({ who, event }) => ({ who, event })), [{ who: '10005', event: '报名参加社区合唱团' }]);
  const current = await store.memoryRecallPreview('model-memory', scope);
  assert.deepEqual(current.narrative.map(({ text }) => text), ['人物：10005；事件：报名参加社区合唱团']);
  const modelInput = (await import('../plugin/src/codex.mjs')).conversationInput;
  const other = JSON.parse(modelInput(await store.memoryRecallPreview('model-memory', destination), '对方聊到合唱'));
  assert.deepEqual(other.sharedConcepts, [{ memoryId: first.id, text: '有人开始参加合唱活动' }]);
  assert.equal(JSON.stringify(other).includes('10005'), false);
  await store.updateMemoryCard('model-memory', scope, row.id, { who: '合唱团新成员', event: '已完成报名' });
  assert.deepEqual((await store.memoryRecallPreview('model-memory', scope)).narrative.map(({ text }) => text), ['人物：合唱团新成员；事件：已完成报名']);
});

test('revoked authorization prevents an in-flight model result from being committed', async () => {
  await store.createCharacter('revoked-model-memory', '# Memory');
  const scope = 'qq-group-10004';
  await store.addMemory('revoked-model-memory', scope, { incoming: '等待获准处理的记录' });
  let authorized = true;
  await assert.rejects(extractMemoryBatch('revoked-model-memory', scope, { canCommit: () => authorized,
    generate: async () => { authorized = false; return '{"candidates":[]}'; } }), /提炼已取消/);
  assert.equal((await store.extractionStatus('revoked-model-memory', scope)).pending, 1);
});

test('replies informed by cross-conversation recall stay local during subsequent extraction', async () => {
  const role = 'shared-reply-memory', source = 'qq-group-10004', destination = 'qq-10002';
  await store.createCharacter(role, '# Memory');
  await store.activateCharacter(role);
  await store.addMemory(role, source, { incoming: '我今天报名了一个社区音乐活动。' });
  const sharedText = '有人开始参加合唱活动';
  const { candidates: [candidate] } = await extractMemoryBatch(role, source, { generate: async ({ message }) => {
    const { records } = JSON.parse(message);
    return JSON.stringify({ candidates: [{ sourceIds: [records[0].sourceId], who: '', event: '报名合唱活动', feeling: '', importance: 2,
      share: { decision: 'share', summary: sharedText } }] });
  } });
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const handle = createMessageHandler({ owner: '10002', selfId: '10001', deliver: async () => {},
    generate: async ({ role: context }) => context.sharedConcepts[0].text });
  try {
    await handle(sampleEvent('最近有什么事？', 100));
    await store.revokeSharedMemoryConcept(role, candidate.id);
    await extractMemoryBatch(role, destination, { generate: async ({ message }) => {
      const { records } = JSON.parse(message);
      assert.equal(records[0].incoming, '最近有什么事？');
      assert.equal(records[0].reply, undefined);
      return '{"candidates":[]}';
    } });
    assert.equal((await store.readMemory(role, destination))[0].reply, sharedText);
  } finally { await handle.close(); }
});

test('fenced JSON and surrounding text normalize optional kind and tags', () => {
  const [card, legacy] = parseExtraction('Result:\n```json\n' + JSON.stringify({ candidates: [
    { event: '返回', kind: ' preference ', tags: [' 音乐 ', '', '音乐', 3, '学习', 'a', 'b', 'c', 'd', 'e'] },
    { event: '普通事件', kind: 'unknown', tags: [' ', null] },
  ] }) + '\n```\n');
  assert.equal(card.kind, 'preference');
  assert.deepEqual(card.tags, ['音乐', '学习', 'a', 'b', 'c', 'd']);
  assert.deepEqual(legacy, { event: '普通事件' });
  assert.throws(() => parseExtraction('```json\n{broken}\n```'), /JSON/);
});

test('the requested record limit controls batch size independently of daily output', async () => {
  const role = 'prefix-budget', scope = 'qq-10002';
  await store.createCharacter(role, '# Prefix');
  await store.addMemory(role, scope, { incoming: '😀'.repeat(60) });
  await store.addMemory(role, scope, { incoming: '二'.repeat(60) });
  const result = await extractMemoryBatch(role, scope, { limit: 1, generate: async ({ message }) => {
    const { records } = JSON.parse(message);
    assert.equal(records.length, 1);
    return JSON.stringify({ candidates: [{ sourceIds: [records[0].sourceId], who: '', event: '一'.repeat(50), feeling: '', importance: 1,
      kind: 'fact', tags: [' 标签 ', '标签'] }] });
  } });
  assert.equal(result.processed, 1);
  assert.equal(result.pending, 1);
  assert.equal(result.remaining, 50);
  assert.equal(result.candidates[0].kind, 'fact');
  assert.deepEqual(result.candidates[0].tags, ['标签']);
  const second = await extractMemoryBatch(role, scope, { generate: async ({ message }) => {
    assert.equal(JSON.parse(message).records.length, 1);
    return '{"candidates":[]}';
  } });
  assert.equal(second.processed, 1);
  assert.equal(second.pending, 0);
  assert.equal(second.remaining, 50);
});

test('raw input does not consume the daily allowance for written summaries', async () => {
  const role = 'large-raw-input', scope = 'qq-10002';
  await store.createCharacter(role, '# Large raw input');
  const text = 'x'.repeat(650) + 'end of long message';
  await store.addMemory(role, scope, { incoming: text });
  await store.addMemory(role, scope, { incoming: 'short follow-up' });
  let calls = 0;
  const result = await extractMemoryBatch(role, scope, { generate: async ({ message }) => {
    calls++;
    const input = JSON.parse(message);
    assert.equal(input.maxChars, 100);
    assert.deepEqual(input.records.map((record) => record.incoming), [text, 'short follow-up']);
    return JSON.stringify({ candidates: [{ sourceIds: input.records.map((record) => record.sourceId), who: '', event: 'Short summary', feeling: '', importance: 1 }] });
  } });
  assert.equal(calls, 1);
  assert.equal(result.processed, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.todayChars, 'Short summary'.length);
});


test('an unusually large source is read in full before it is marked processed', async () => {
  const role = 'chunked-input', scope = 'qq-10002';
  await store.createCharacter(role, '# Chunked raw input');
  const incoming = 'abcdefghijklmnopqrstuvwxyz'.repeat(1200) + 'the end';
  await store.addMemory(role, scope, { incoming });
  await store.addMemory(role, scope, { incoming: 'short follow-up' });
  const generate = async ({ message }) => {
    const input = JSON.parse(message);
    assert.deepEqual(input.records.map((record) => record.incoming), ['short follow-up']);
    return '{"candidates":[]}';
  };
  assert.equal((await extractMemoryBatch(role, scope, { generate })).pending, 1);
  const fragments = [];
  let synthesisCalls = 0;
  const result = await extractMemoryBatch(role, scope, { generate: async ({ message }) => {
    const input = JSON.parse(message);
    if (input.sourceFragment) {
      assert.ok(Buffer.byteLength(message) <= 24 * 1024);
      assert.equal(input.sourceFragment.index, fragments.length + 1);
      fragments.push(input.sourceFragment.jsonExcerpt);
      return '{"candidates":[]}';
    }
    synthesisCalls++;
    assert.ok(fragments.length >= 2 && fragments.length <= 4);
    assert.equal(input.fragmentNotes.length, fragments.length);
    assert.equal(JSON.parse(fragments.join('')).incoming, incoming);
    assert.equal(input.maxChars, 100);
    return JSON.stringify({ candidates: [{ sourceIds: [input.sourceId], who: '', event: 'Short summary', feeling: '', importance: 1 }] });
  } });
  assert.equal(synthesisCalls, 1);
  assert.equal(result.processed, 1);
  assert.equal(result.pending, 0);
});

test('an unsuccessful fragment leaves the complete source pending', async () => {
  const role = 'failed-fragment', scope = 'qq-10002';
  await store.createCharacter(role, '# Failed fragment');
  await store.addMemory(role, scope, { incoming: 'x'.repeat(30_000) });
  let calls = 0;
  await assert.rejects(extractMemoryBatch(role, scope, { generate: async ({ message }) => {
    const input = JSON.parse(message);
    assert.ok(input.sourceFragment);
    if (++calls === 2) throw new Error('fake fragment failure');
    return '{"candidates":[]}';
  } }), /fake fragment failure/);
  assert.equal(calls, 2);
  assert.equal((await store.extractionStatus(role, scope)).pending, 1);
});


test('very large pending sources cannot hide a later short record beyond the first twenty', async () => {
  const role = 'extreme-input', scope = 'qq-10002';
  await store.createCharacter(role, '# Extreme raw input');
  for (let i = 0; i < 21; i++) await store.addMemory(role, scope, { incoming: 'x'.repeat(100_000) });
  await store.addMemory(role, scope, { incoming: 'short follow-up' });
  let calls = 0;
  const result = await extractMemoryBatch(role, scope, { limit: 1, generate: async ({ message }) => {
    calls++;
    assert.equal(JSON.parse(message).records[0].incoming, 'short follow-up');
    return '{"candidates":[]}';
  } });
  assert.equal(result.processed, 1);
  assert.equal(result.pending, 21);
  await assert.rejects(extractMemoryBatch(role, scope, { generate: async () => { calls++; } }),
    /\u5206\u6bb5\u63d0\u70bc\u4e0a\u9650/);
  assert.equal(calls, 1);
  assert.equal((await store.extractionStatus(role, scope)).pending, 21);
});

test('revocation between fragment requests stops further model calls and commit', async () => {
  const role = 'revoked-fragment', scope = 'qq-10002';
  await store.createCharacter(role, '# Revoked fragment');
  await store.addMemory(role, scope, { incoming: 'x'.repeat(30_000) });
  let calls = 0, approved = true;
  await assert.rejects(extractMemoryBatch(role, scope, { canCommit: () => approved, generate: async () => {
    calls++;
    approved = false;
    return '{"candidates":[]}';
  } }), /\u53d6\u6d88/);
  assert.equal(calls, 1);
  assert.equal((await store.extractionStatus(role, scope)).pending, 1);
});

test('exhausted daily budget never calls the model and leaves pending records untouched', async () => {
  const role = 'exhausted-budget', scope = 'qq-10002';
  await store.createCharacter(role, '# Exhausted');
  await store.addMemory(role, scope, { incoming: '记住' });
  await extractMemoryBatch(role, scope, { generate: async ({ message }) => JSON.stringify({ candidates: [{
    sourceIds: [JSON.parse(message).records[0].sourceId], who: '', event: '字'.repeat(100), feeling: '', importance: 1,
  }] }) });
  await store.addMemory(role, scope, { incoming: '新' });
  await assert.rejects(extractMemoryBatch(role, scope, { generate: async () => { assert.fail('exhausted budget called model'); } }), /额度/);
  assert.equal((await store.extractionStatus(role, scope)).pending, 1);
});

test('failed attempts persist error and use escalating short retries, with success resetting state', async () => {
  const role = 'short-retry', scope = 'qq-10001', now = Date.now();
  await store.createCharacter(role, '# Retry');
  for (let index = 0; index < 10; index++) await store.addMemory(role, scope, { incoming: '新' });
  let calls = 0;
  const generate = async () => { calls++; throw new Error('temporary failure'); };
  const first = await autoExtractMemory(role, scope, { owner: '10001', now, generate });
  assert.equal(Date.parse(first.dueAt), now + 5 * 60_000);
  const schedule = await store.extractionSchedule(role, scope);
  assert.equal(schedule.attempts, 1);
  assert.equal(schedule.error, 'temporary failure');
  assert.equal(schedule.lastAttemptAt, new Date(now).toISOString());
  assert.equal((await autoExtractMemory(role, scope, { owner: '10001', now: now + 5 * 60_000 - 1, generate })).reason, 'retry');
  assert.equal(calls, 1);
  const second = await autoExtractMemory(role, scope, { owner: '10001', now: now + 5 * 60_000, generate });
  assert.equal(Date.parse(second.dueAt), now + 20 * 60_000);
  assert.equal((await store.extractionSchedule(role, scope)).attempts, 2);
  assert.equal((await memoryExtractionStatus(role, scope, { owner: '10001', now: now + 6 * 60_000 })).automatic.state, 'retry');
  await extractMemoryBatch(role, scope, { generate: async () => '{"candidates":[]}' });
  const after = await store.extractionSchedule(role, scope);
  assert.equal(after.attempts, 0);
  assert.equal(after.error, null);
  assert.equal(after.lastFailureAt, null);
});

test('pending summaries include latest timestamps and run-all obeys caps while isolating failures', async () => {
  const role = 'all-pending';
  await store.createCharacter(role, '# All pending');
  for (let index = 0; index < 3; index++) await store.addMemory(role, 'codex', { incoming: '待处理' });
  await store.addMemory(role, 'qq-10002', { incoming: 'x'.repeat(100_000) });
  await store.addMemory(role, 'qq-10003', { incoming: '短' });
  await store.addMemory(role, 'shared', { note: '手记' });
  const before = await listPendingExtractions(role);
  assert.equal(before.pending, 5);
  assert.equal(before.scopes.length, 3);
  assert.ok(before.scopes.every((scope) => scope.firstPendingAt && scope.lastPendingAt && scope.schedule));
  const generate = async () => '{"candidates":[]}';
  const capped = await extractAllPending(role, { generate, maxRecords: 2 });
  assert.deepEqual(capped, { ok: true, processedScopes: 1, created: 0, scanned: 2, skipped: 3, errors: [] });
  const result = await extractAllPending(role, { generate });
  assert.equal(result.ok, false);
  assert.equal(result.processedScopes, 2);
  assert.equal(result.scanned, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.errors[0].scope, 'qq-10002');
  assert.equal((await listPendingExtractions(role)).pending, 1);
  await assert.rejects(extractAllPending(role, { maxRecords: 1001 }), /数量/);
});

test('unknown usage only blocks active fixed daily or weekly protection, including automatic extraction', async () => {
  const settings = await import('../plugin/src/settings.mjs');
  await settings.recordUsage(new Date(), null);
  const cases = [
    { id: 'usage-unlimited', limit: null, weeklyLimit: null, percentage: false, blocked: false },
    { id: 'usage-daily', limit: 1000, weeklyLimit: null, percentage: false, blocked: true },
    { id: 'usage-percent', limit: 1000, weeklyLimit: null, percentage: true, blocked: false },
    { id: 'usage-weekly', limit: null, weeklyLimit: 5000, percentage: true, blocked: true },
  ];
  try {
    for (const item of cases) {
      await store.createCharacter(item.id, '# Usage');
      for (let index = 0; index < 10; index++) await store.addMemory(item.id, 'qq-10001', { incoming: '新' });
      await settings.setBudget(item.limit, item.weeklyLimit);
      await settings.setQuotaPolicy({ enabled: item.percentage, primaryRemaining: 20, secondaryRemaining: 10 });
      let calls = 0;
      const generate = async () => { calls++; return '{"candidates":[]}'; };
      if (item.blocked) await assert.rejects(extractMemoryBatch(item.id, 'qq-10001', { generate }), /未知模型用量/);
      else {
        assert.equal((await memoryExtractionStatus(item.id, 'qq-10001', { owner: '10001' })).automatic.state, 'due');
        assert.equal((await autoExtractMemory(item.id, 'qq-10001', { owner: '10001', generate })).processed, 10);
      }
      assert.equal(calls, item.blocked ? 0 : 1);
    }
  } finally {
    await settings.setBudget(null);
    await settings.setQuotaPolicy({ enabled: false, primaryRemaining: 20, secondaryRemaining: 10 });
  }
});
