import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const data = await mkdtemp(join(tmpdir(), 'surfcore-recompression-'));
process.env.SURFCORE_DATA_DIR = data;
const store = await import('../plugin/src/store.mjs');
const { extractMemoryBatch } = await import('../plugin/src/memory-extraction.mjs');
const { memoryDay } = await import('../plugin/src/memory-daily-policy.mjs');
const owner = '10001', scope = 'qq-10002';
const candidate = (sourceIds, event, previousCandidateIds = [], share) => ({ sourceIds, previousCandidateIds, who: '', event, feeling: '', importance: 2, ...(share ? { share } : {}) });
const output = (...candidates) => JSON.stringify({ candidates });
const extract = (role, generate, extra = {}) => extractMemoryBatch(role, scope, { owner, generate, ...extra });
async function seed(role, text = '最近开始学习吉他') {
  await store.createCharacter(role, '# Test');
  await store.addMemory(role, scope, { incoming: text, reply: '慢慢练习' });
}

test('manual extraction obeys final Unicode character allowance and preserves failed work', async () => {
  await seed('manual-limit');
  await assert.rejects(extract('manual-limit', async ({ message }) => {
    const input = JSON.parse(message);
    assert.equal(input.maxChars, 100);
    return output(candidate([input.records[0].sourceId], '字'.repeat(101)));
  }), /今日额度/);
  assert.equal((await store.extractionStatus('manual-limit', scope)).pending, 1);
  const result = await extract('manual-limit', async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], '字'.repeat(80))));
  assert.equal(result.todayChars, 80);
  await store.addMemory('manual-limit', scope, { incoming: '又练了一次' });
  const file = join(data, 'characters/manual-limit/' + scope + '.jsonl');
  const original = await readFile(file, 'utf8');
  await assert.rejects(extract('manual-limit', async ({ message }) => {
    const input = JSON.parse(message);
    return output(candidate([input.records[0].sourceId], '长'.repeat(101), [input.previousCandidates[0].id]));
  }), /今日额度/);
  assert.equal((await store.extractionStatus('manual-limit', scope)).todayChars, 80);
  const merged = await extract('manual-limit', async ({ message }) => {
    const input = JSON.parse(message);
    return output(candidate([input.records[0].sourceId], '\u{1f600}'.repeat(100), [input.previousCandidates[0].id]));
  });
  assert.equal(merged.todayChars, 100);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('an empty same-day merge processes new records and preserves existing shared recall', async () => {
  const role = 'empty-merge', sharedText = '有人对练习乐器感兴趣';
  await seed(role);
  const { candidates: [prior] } = await extract(role, async ({ message }) => output(
    candidate([JSON.parse(message).records[0].sourceId], '练习吉他', [], { decision: 'share', summary: sharedText })));
  await store.addMemory(role, scope, { incoming: '收到' });

  const result = await extract(role, async () => output());

  assert.equal(result.merged, true);
  assert.equal(result.processed, 1);
  const status = await store.extractionStatus(role, scope);
  assert.equal(status.pending, 0);
  assert.deepEqual(status.todayCandidates.map(({ id }) => id), [prior.id]);
  assert.equal(status.candidates[0].superseded, false);
  const recall = await store.memoryRecallPreview(role, 'qq-10003');
  assert.deepEqual(recall.sharedConcepts.map(({ text }) => text), [sharedText]);
});

test('partial replacement and append both count retained summaries as stored', async () => {
  const role = 'partial-merge';
  await seed(role);
  await store.addMemory(role, scope, { incoming: '最近开始阅读小说' });
  const { candidates: [first, retained] } = await extract(role, async ({ message }) => {
    const [music, reading] = JSON.parse(message).records;
    return output(candidate([music.sourceId], '甲'.repeat(20)),
      candidate([reading.sourceId], '乙'.repeat(30), [], { decision: 'share', summary: '有人正在培养阅读习惯' }));
  });
  // An outdated share can be derived anew for recall while its stored text still counts toward the cap.
  const file = join(data, 'characters', role, 'memory-extractions.jsonl');
  const transaction = JSON.parse(await readFile(file, 'utf8'));
  transaction.candidates[1].share.sourceDigest = '0'.repeat(64);
  await writeFile(file, JSON.stringify(transaction) + '\n');
  const before = await store.extractionStatus(role, scope);
  assert.equal(before.todayChars, 60);
  assert.equal(before.todayCandidates[1].share.derived, true);

  const summarize = (chars, parents = []) => async ({ message }) =>
    output(candidate([JSON.parse(message).records[0].sourceId], '新'.repeat(chars), parents));
  const overLimit = { message: '摘要超过该对话今日额度，未写入。' };
  await store.addMemory(role, scope, { incoming: '今天继续练习吉他' });
  await assert.rejects(extract(role, summarize(61, [first.id])), overLimit);
  assert.equal((await store.extractionStatus(role, scope)).pending, 1);
  const { candidates: [replacement] } = await extract(role, summarize(50, [first.id]));

  await store.addMemory(role, scope, { incoming: '今天报名了合唱活动' });
  await assert.rejects(extract(role, summarize(11)), overLimit);
  const { candidates: [added] } = await extract(role, summarize(10));
  const status = await store.extractionStatus(role, scope);
  assert.equal(status.pending, 0);
  assert.equal(status.todayChars, 100);
  assert.equal(status.candidates[0].superseded, true);
  assert.deepEqual(status.todayCandidates.map(({ id }) => id), [retained.id, replacement.id, added.id]);
});

test('an empty commit can mark sources processed when retained summaries already exceed the cap', async () => {
  const role = 'empty-over-limit';
  await seed(role);
  const initial = await store.extractionStatus(role, scope);
  const sourceIds = initial.batch.map(({ sourceId }) => sourceId);
  // A stored summary can predate quota enforcement.
  const { candidates: [prior] } = await store.commitExtraction(role, scope, sourceIds,
    [candidate(sourceIds, '字'.repeat(101))], initial.revision);
  await store.addMemory(role, scope, { incoming: '收到' });
  const next = await store.extractionStatus(role, scope);
  const day = memoryDay(Date.now());
  const result = await store.commitExtraction(role, scope, next.batch.map(({ sourceId }) => sourceId), [], next.revision,
    { owner, day }, { day, revision: next.summaryRevision, sourceRevision: next.summarySourceRevision });

  assert.equal(result.processed, 1);
  const status = await store.extractionStatus(role, scope);
  assert.equal(status.pending, 0);
  assert.equal(status.todayChars, 101);
  assert.deepEqual(status.todayCandidates.map(({ id }) => id), [prior.id]);
});

test('owner summaries have no daily cap and private source content still cannot cross conversations', async () => {
  await store.createCharacter('owner-private', '# Test');
  const ownerScope = 'qq-' + owner;
  await store.addMemory('owner-private', ownerScope, { incoming: '别告诉别人，今天我去了医院。' });
  const result = await extractMemoryBatch('owner-private', ownerScope, { owner, generate: async ({ message }) => {
    const input = JSON.parse(message);
    assert.equal('maxChars' in input, false);
    return output(candidate([input.records[0].sourceId], '事'.repeat(400), [], { decision: 'share', summary: '有人今天出门了' }));
  } });
  assert.equal(result.remaining, null);
  assert.equal(result.candidates[0].privacy.status, 'restricted');
  assert.equal(result.candidates[0].share, undefined);
  assert.deepEqual((await store.memoryRecallPreview('owner-private', 'qq-10003')).sharedConcepts, []);
});

test('replacement removes old shared recall, keeps lineage beyond twenty records and honors ancestor revocation', async () => {
  await seed('lineage');
  const first = await extract('lineage', async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], '练习吉他', [], { decision: 'share', summary: '有人对练习乐器感兴趣' })));
  for (let index = 0; index < 3; index++) {
    for (let row = 0; row < 10; row++) await store.addMemory('lineage', scope, { incoming: '练习进度' + index + '-' + row });
    await extract('lineage', async ({ message }) => {
      const input = JSON.parse(message);
      assert.equal(input.previousCandidates.length, 1);
      return output(candidate(input.records.map((row) => row.sourceId), '持续练习乐器', [input.previousCandidates[0].id], { decision: 'share', summary: '练习乐器需要持续投入' }));
    });
  }
  const status = await store.extractionStatus('lineage', scope);
  assert.equal(status.todayCandidates[0].sourceIds.length, 31);
  const recall = await store.memoryRecallPreview('lineage', 'qq-10003');
  assert.deepEqual(recall.sharedConcepts.map((concept) => concept.text), ['练习乐器需要持续投入']);
  await store.revokeSharedMemoryConcept('lineage', first.candidates[0].id);
  assert.deepEqual((await store.memoryRecallPreview('lineage', 'qq-10003')).sharedConcepts, []);
  await store.addMemory('lineage', scope, { incoming: '继续练习' });
  const after = await extract('lineage', async ({ message }) => {
    const input = JSON.parse(message);
    return output(candidate([input.records[0].sourceId], '继续练习乐器', [input.previousCandidates[0].id], { decision: 'share', summary: '有人正在培养乐器爱好' }));
  });
  assert.equal(after.candidates[0].share, undefined);
});

test('private parents cannot become shared through summary recompression', async () => {
  await seed('private-parent', '别告诉别人，我准备练习吉他');
  await extract('private-parent', async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], '练习吉他')));
  await store.addMemory('private-parent', scope, { incoming: '进展顺利' });
  const result = await extract('private-parent', async ({ message }) => {
    const input = JSON.parse(message);
    assert.equal(input.previousCandidates[0].shareEligible, false);
    return output(candidate([input.records[0].sourceId], '练习有所进展', [input.previousCandidates[0].id], { decision: 'share', summary: '练习可以带来进步' }));
  });
  assert.equal(result.candidates[0].share, undefined);
});

test('changed old sources reject recompression and retain the previous version and new pending records', async () => {
  await seed('source-change');
  await extract('source-change', async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], '练习吉他')));
  await store.addMemory('source-change', scope, { incoming: '继续练习' });
  const file = join(data, 'characters/source-change/' + scope + '.jsonl');
  await assert.rejects(extract('source-change', async ({ message }) => {
    const input = JSON.parse(message);
    await writeFile(file, (await readFile(file, 'utf8')).replace('学习吉他', '学习笛子'));
    return output(candidate([input.records[0].sourceId], '练习乐器', [input.previousCandidates[0].id]));
  }), /旧摘要来源已更改/);
  const status = await store.extractionStatus('source-change', scope);
  assert.equal(status.pending, 1);
  assert.equal(status.todayCandidates[0].event, '练习吉他');
});

test('stale parallel commits and cross-day commits cannot replace newer summaries', async () => {
  await seed('stale-commit');
  await extract('stale-commit', async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], '练习吉他')));
  await store.addMemory('stale-commit', scope, { incoming: '新的计划' });
  await store.addMemory('stale-commit', scope, { incoming: '另一条计划' });
  const status = await store.extractionStatus('stale-commit', scope);
  const merge = { day: memoryDay(Date.now()), revision: status.summaryRevision, sourceRevision: status.summarySourceRevision };
  const daily = { owner, day: merge.day };
  const results = await Promise.allSettled(status.batch.map((record) => store.commitExtraction('stale-commit', scope,
    [record.sourceId], [candidate([record.sourceId], '计划练习', [status.todayCandidates[0].id])],
    createHash('sha256').update(JSON.stringify([record])).digest('hex'), daily, merge)));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.match(results.find((result) => result.status === 'rejected').reason.message, /当日摘要或日期已变化/);
  await store.addMemory('stale-commit', scope, { incoming: '明天的计划' });
  const next = await store.extractionStatus('stale-commit', scope);
  await assert.rejects(store.commitExtraction('stale-commit', scope, next.batch.map((row) => row.sourceId), [], next.revision,
    { owner, day: memoryDay(Date.now() - 86_400_000) }), /日期已变化/);
  assert.equal((await store.extractionStatus('stale-commit', scope)).pending, 2);
});

test('legacy summaries count until replaced, while older days do not enter the daily merge', async () => {
  await seed('legacy-merge');
  const first = await store.extractionStatus('legacy-merge', scope);
  const file = join(data, 'characters/legacy-merge/memory-extractions.jsonl');
  await appendFile(file, JSON.stringify({ version: 1, scope, sourceIds: [first.batch[0].sourceId],
    candidates: [{ ...candidate([first.batch[0].sourceId], '旧'.repeat(80)), id: '11111111-1111-1111-1111-111111111111' }], at: new Date().toISOString() }) + '\n');
  await store.addMemory('legacy-merge', scope, { incoming: '今天的新消息' });
  await extract('legacy-merge', async ({ message }) => {
    const input = JSON.parse(message);
    assert.equal(input.previousCandidates[0].event.length, 80);
    return output(candidate([input.records[0].sourceId], '合并后摘要', [input.previousCandidates[0].id]));
  });
  const status = await store.extractionStatus('legacy-merge', scope);
  assert.equal(status.todayCandidates.length, 1);
  assert.equal(status.candidates[0].superseded, true);
  const tomorrow = await store.extractionStatus('legacy-merge', scope, 10, Date.now() + 86_400_000);
  assert.equal(tomorrow.todayChars, 0);
  assert.deepEqual(tomorrow.todayCandidates, []);
});

test('an empty daily recompression keeps the current summaries and processes the new source', async () => {
  const role = 'empty-recompression';
  await seed(role, 'A short note');
  const first = await extract(role, async ({ message }) => output(candidate([JSON.parse(message).records[0].sourceId], 'Old note')));
  await store.addMemory(role, scope, { incoming: 'Nothing to keep' });
  const result = await extract(role, async () => output());
  const status = await store.extractionStatus(role, scope);
  assert.equal(result.processed, 1);
  assert.equal(status.pending, 0);
  assert.equal(status.todayChars, 8);
  assert.deepEqual(status.todayCandidates.map(({ id, event }) => ({ id, event })), [{ id: first.candidates[0].id, event: 'Old note' }]);
});

test('partial recompression counts preserved summaries in the budget and replaces only referenced parents', async () => {
  const role = 'partial-recompression';
  const retained = 'a'.repeat(60);
  const replaced = 'b'.repeat(20);
  await seed(role, 'A short note');
  await store.addMemory(role, scope, { incoming: 'Another short note' });
  const first = await extract(role, async ({ message }) => {
    const [a, b] = JSON.parse(message).records;
    return output(candidate([a.sourceId], retained), candidate([b.sourceId], replaced));
  });
  await store.addMemory(role, scope, { incoming: 'The correction' });
  const generate = (length) => async ({ message }) => {
    const { records, previousCandidates } = JSON.parse(message);
    const target = previousCandidates.find(({ event }) => event === replaced);
    return output(candidate([records[0].sourceId], 'c'.repeat(length), [target.id]));
  };
  await assert.rejects(extract(role, generate(41)));
  const unchanged = await store.extractionStatus(role, scope);
  assert.equal(unchanged.pending, 1);
  assert.equal(unchanged.todayChars, 80);
  assert.deepEqual(unchanged.todayCandidates.map(({ id }) => id), first.candidates.map(({ id }) => id));
  const result = await extract(role, generate(40));
  const after = await store.extractionStatus(role, scope);
  assert.equal(after.todayChars, 100);
  assert.equal(after.pending, 0);
  assert.deepEqual(after.todayCandidates.map(({ id }) => id), [first.candidates[0].id, result.candidates[0].id]);
  assert.equal(after.candidates.find(({ event }) => event === replaced).superseded, true);
});

test('missing owner and unknown model usage stop manual extraction before making a model request', async () => {
  await seed('unknown-usage');
  let calls = 0;
  const generate = async () => { calls++; return output(); };
  await assert.rejects(extractMemoryBatch('unknown-usage', scope, { generate }), /配置主人/);
  const { recordUsage, setBudget } = await import('../plugin/src/settings.mjs');
  await recordUsage(new Date(), null);
  await setBudget(100);
  await assert.rejects(extract('unknown-usage', generate), /未知模型用量/);
  assert.equal(calls, 0);
  assert.equal((await store.extractionStatus('unknown-usage', scope)).pending, 1);
  await setBudget(null);
});
