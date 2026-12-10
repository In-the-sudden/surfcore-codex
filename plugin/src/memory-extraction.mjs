import { runCodex } from './codex.mjs';
import { createHash } from 'node:crypto';
import { extractionStatus, commitExtraction, extractionSchedule, setExtractionSchedule, memoryActivityDates, extractionScopeSummaries, normalizeMemoryMetadata } from './store.mjs';
import { availableMemoryChars, dailyMemoryLimit, memoryDay, memoryProcessingDue, retryBackoffMs } from './memory-daily-policy.mjs';
import { readBudget, readQuotaPolicy } from './settings.mjs';

const running = new Set();

export function parseExtraction(text) {
  if (typeof text !== 'string' || text.length > 50_000) throw new Error('提炼结果格式无效。');
  let result;
  const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = clean.indexOf('{'), end = clean.lastIndexOf('}');
  try { result = JSON.parse(clean.slice(start, end + 1)); } catch { throw new Error('提炼结果不是有效 JSON，请重试。'); }
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.candidates)) throw new Error('提炼结果缺少候选列表，请重试。');
  return result.candidates.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return candidate;
    const { kind, tags, ...fields } = candidate;
    return { ...fields, ...normalizeMemoryMetadata({ kind, tags }) };
  });
}

async function unknownUsageProtected(now) {
  const [budget, policy] = await Promise.all([readBudget(new Date(now)), readQuotaPolicy()]);
  return budget.unreported > 0 && ((!policy.enabled && budget.limit > 0) || budget.weeklyLimit > 0);
}

async function lowBudgetProtected(now) {
  const [budget, policy] = await Promise.all([readBudget(new Date(now)), readQuotaPolicy()]);
  const isLow = (limit, used) => {
    const remaining = limit - used;
    return remaining <= 0 || (used > 0 && remaining * 5 <= limit);
  };
  return (!policy.enabled && budget.limit !== null && isLow(budget.limit, budget.used)) ||
    (budget.weeklyLimit !== null && isLow(budget.weeklyLimit, budget.weeklyUsed));
}

// This bound protects model input; the daily allowance still applies only to stored summaries.
const MAX_RAW_BYTES = 24 * 1024;
const MAX_FRAGMENT_BYTES = MAX_RAW_BYTES - 512;
const MAX_FRAGMENTS = 4;
const MAX_FRAGMENT_NOTES_BYTES = 3 * 1024;

function readableRecord({ sharedContextUsed, reply, ...record }) {
  // Do not send a reply informed by shared recall as an independent source.
  return sharedContextUsed ? record : { ...record, reply };
}

function fragmentRecord(json) {
  // Fast impossibility check; the exact calculation also accounts for another JSON encoding.
  if (Buffer.byteLength(json) > MAX_FRAGMENT_BYTES * MAX_FRAGMENTS) return null;
  const chunks = [];
  let chunk = '', bytes = 0;
  for (const char of json) {
    const next = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (bytes + next > MAX_FRAGMENT_BYTES) {
      chunks.push(chunk);
      if (chunks.length >= MAX_FRAGMENTS) return null;
      chunk = ''; bytes = 0;
    }
    chunk += char;
    bytes += next;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function selectExtractionBatch(pending, limit) {
  const batch = [];
  let bytes = 2, first, chunkable;
  for (const row of pending) {
    first ??= row;
    const json = JSON.stringify(readableRecord(row));
    const size = Buffer.byteLength(json);
    if (size + 2 > MAX_RAW_BYTES) {
      if (!chunkable && fragmentRecord(json)) chunkable = row;
      continue;
    }
    const next = size + (batch.length ? 1 : 0);
    if (bytes + next > MAX_RAW_BYTES) break;
    batch.push(row);
    bytes += next;
    if (batch.length === limit) break;
  }
  // Short sources can advance even if a huge source ahead of them needs extra turns.
  // If nothing fits, keep one pending so the caller can surface the diagnostic.
  return batch.length ? batch : chunkable ? [chunkable] : first ? [first] : [];
}

export async function extractMemoryBatch(characterId, scope, { limit = 10, generate = runCodex, owner = process.env.SURFCORE_QQ_OWNER, now = Date.now(), canCommit = () => true } = {}) {
  const key = JSON.stringify([characterId, scope]);
  if (running.has(key)) throw new Error('此会话正在提炼，请稍后重试。');
  running.add(key);
  let status;
  try {
    status = await extractionStatus(characterId, scope, limit, now, selectExtractionBatch);
    if (!status.batch.length) return { scope, processed: 0, candidates: [], pending: 0 };
    let daily = null, maxChars = null;
    if (scope !== 'codex') {
      if (typeof owner !== 'string' || !/^[1-9][0-9]{3,14}$/.test(owner)) throw new Error('请先配置主人 QQ，才能执行摘要额度检查。');
      const activeDays = await memoryActivityDates(characterId, scope);
      const policy = dailyMemoryLimit({ scope, owner, activeDays: activeDays.map(memoryDay), today: memoryDay(now) });
      daily = { owner, day: memoryDay(now) };
      maxChars = policy.limit;
    }
    const previousCandidates = maxChars !== null ? status.todayCandidates : [];
    const merge = previousCandidates.length ? { day: memoryDay(now), revision: status.summaryRevision, sourceRevision: status.summarySourceRevision } : null;
    const remaining = availableMemoryChars(maxChars, status.todayChars);
    const batch = status.batch;
    if (remaining !== null && remaining <= 0) throw new Error('该对话今日摘要额度不足，来源保持待处理。');
    const conversation = scope === 'codex' ? { kind: 'codex' } : scope.includes('-group-') ? { kind: 'group' } : { kind: 'private', contactId: scope.split('-').at(-1) };
    const budgetInput = {
      ...(maxChars === null ? {} : { maxChars }),
      ...(merge ? { previousCandidates: previousCandidates.map(({ id, who, event, feeling, importance, kind, tags, shareAvailable }) =>
        ({ id, who, event, feeling, importance, ...normalizeMemoryMetadata({ kind, tags }), shareEligible: shareAvailable })) } : {}),
    };
    const runExtraction = async (payload) => {
      if (await unknownUsageProtected(now)) throw new Error('存在未知模型用量，已暂停提炼；请先核对用量。');
      if (!canCommit()) throw new Error('提炼已取消。');
      const text = await generate({
        role: { id: characterId, persona: '根据会话原文整理候选记忆。' },
        extractionMode: true,
        message: JSON.stringify(payload),
      });
      return parseExtraction(text);
    };
    const records = batch.map(readableRecord);
    let candidates;
    if (records.length === 1 && Buffer.byteLength(JSON.stringify(records)) > MAX_RAW_BYTES) {
      const parts = fragmentRecord(JSON.stringify(records[0]));
      if (!parts) throw new Error('单条原始记录超过分段提炼上限，原文保留待处理。');
      const { sourceId } = records[0];
      const fragmentNotes = [];
      for (const [i, jsonExcerpt] of parts.entries()) {
        const index = i + 1;
        const notes = await runExtraction({
          conversation, sourceFragment: { sourceId, index, total: parts.length, jsonExcerpt },
        });
        if (notes.length > 8 || Buffer.byteLength(JSON.stringify(notes)) > MAX_FRAGMENT_NOTES_BYTES ||
            notes.some((note) => !note || !Array.isArray(note.sourceIds) || note.sourceIds.length !== 1 || note.sourceIds[0] !== sourceId ||
              (note.previousCandidateIds !== undefined && (!Array.isArray(note.previousCandidateIds) || note.previousCandidateIds.length)))) {
          throw new Error('分段提炼返回的草稿格式或长度无效，原文保留待处理。');
        }
        fragmentNotes.push({ index, candidates: notes });
      }
      candidates = await runExtraction({ conversation, sourceId, fragmentNotes, ...budgetInput });
    } else {
      candidates = await runExtraction({ conversation, records, ...budgetInput });
    }
    const revision = createHash('sha256').update(JSON.stringify(batch)).digest('hex');
    const result = await commitExtraction(characterId, scope, batch.map((row) => row.sourceId), candidates, revision, daily, merge, canCommit);
    const after = await extractionStatus(characterId, scope, limit, now);
    await setExtractionSchedule(characterId, scope, { firstPendingAt: after.firstPendingAt,
      lastProcessedAt: new Date(now).toISOString(), lastAttemptAt: new Date(now).toISOString(), lastFailureAt: null, error: null, attempts: 0 });
    return { ...result, merged: Boolean(merge), todayChars: after.todayChars, pending: after.pending,
      remaining: availableMemoryChars(maxChars, after.todayChars) };
  } catch (error) {
    if (status && canCommit()) {
      const schedule = await extractionSchedule(characterId, scope);
      await setExtractionSchedule(characterId, scope, { firstPendingAt: status.firstPendingAt, error: error.message,
        lastAttemptAt: new Date(now).toISOString(), lastFailureAt: new Date(now).toISOString(), attempts: schedule.attempts + 1 });
    }
    throw error;
  } finally { running.delete(key); }
}

function automaticTiming(status, schedule, now) {
  const lastFailure = Date.parse(schedule.lastAttemptAt || schedule.lastFailureAt);
  const lastFailureAt = Number.isFinite(lastFailure) && (schedule.error || schedule.lastFailureAt) ? new Date(lastFailure).toISOString() : null;
  const retryAt = lastFailure + retryBackoffMs(Math.max(0, schedule.attempts - 1));
  if (lastFailureAt && now < retryAt) return { state: 'retry', dueAt: new Date(retryAt).toISOString(), lastFailureAt };
  if (lastFailureAt) return { state: 'due', dueAt: new Date(retryAt).toISOString(), lastFailureAt };
  const timing = memoryProcessingDue({ firstPendingAt: status.firstPendingAt, lastPendingAt: status.lastPendingAt,
    lastProcessedAt: schedule.lastProcessedAt || status.lastProcessedAt, now });
  if (status.pending >= 10) return { state: 'due', dueAt: status.firstPendingAt, lastFailureAt };
  return { state: timing.due ? 'due' : 'waiting', dueAt: timing.dueAt, lastFailureAt };
}

export async function memoryExtractionStatus(characterId, scope, { owner, now = Date.now() } = {}) {
  const status = await extractionStatus(characterId, scope, 10, now);
  const { pending, processed, candidates, todayChars, lastProcessedAt } = status;
  let automatic;
  if (running.has(JSON.stringify([characterId, scope]))) automatic = { state: 'running' };
  else if (!scope.startsWith('qq-')) automatic = { state: 'manual' };
  else if (!pending) automatic = { state: 'empty' };
  else if (!/^[1-9][0-9]{3,14}$/.test(owner || '')) automatic = { state: 'owner-unavailable' };
  else {
    automatic = automaticTiming(status, await extractionSchedule(characterId, scope), now);
    if (automatic.state === 'due') {
      if (await unknownUsageProtected(now)) automatic.state = 'usage-unknown';
      else if (await lowBudgetProtected(now)) automatic.state = 'low-budget';
    }
  }
  return { pending, processed, candidates, todayChars, lastProcessedAt, firstPendingAt: status.firstPendingAt, lastPendingAt: status.lastPendingAt, automatic,
    shareableCount: candidates.filter(({ shareAvailable }) => shareAvailable).length };
}

export async function autoExtractMemory(characterId, scope, { owner, now = Date.now(), generate = runCodex, canCommit = () => true } = {}) {
  if (scope === 'shared' || scope === 'codex') return { triggered: false, reason: 'scope-not-automatic' };
  if (typeof owner !== 'string' || !/^[1-9][0-9]{3,14}$/.test(owner)) return { triggered: false, reason: 'owner-unavailable' };
  const status = await extractionStatus(characterId, scope, 10, now);
  if (!status.pending) {
    const current = await extractionSchedule(characterId, scope);
    if (current.firstPendingAt !== null) await setExtractionSchedule(characterId, scope, { firstPendingAt: null });
    return { triggered: false, reason: 'empty' };
  }
  const schedule = await extractionSchedule(characterId, scope);
  const timing = automaticTiming(status, schedule, now);
  if (timing.state !== 'due') {
    if (schedule.firstPendingAt !== status.firstPendingAt) await setExtractionSchedule(characterId, scope, { firstPendingAt: status.firstPendingAt });
    return { triggered: false, reason: timing.state, dueAt: timing.dueAt };
  }
  if (await lowBudgetProtected(now)) {
    return { triggered: false, reason: 'low-budget', dueAt: new Date(now + 30 * 60_000).toISOString() };
  }
  let result;
  try {
    result = await extractMemoryBatch(characterId, scope, { limit: 10, owner, now, generate, canCommit });
  } catch (error) {
    if (!canCommit()) return { triggered: false, reason: 'canceled' };
    const failed = await extractionSchedule(characterId, scope);
    return { triggered: true, error: error.message, pending: status.pending,
      dueAt: new Date(now + retryBackoffMs(Math.max(0, failed.attempts - 1))).toISOString() };
  }
  const after = await extractionStatus(characterId, scope, 10);
  return { triggered: true, ...result, nextImmediate: after.pending >= 10 };
}

export async function listPendingExtractions(characterId) {
  const summaries = await extractionScopeSummaries(characterId);
  const scopes = summaries.filter((item) => item.pending > 0);
  return { ok: true, pending: scopes.reduce((sum, item) => sum + item.pending, 0), scopes,
    schedules: summaries.map((item) => item.schedule) };
}

export async function extractAllPending(characterId, options = {}) {
  const { maxBatches = 50, maxRecords = 500, limit = 10 } = options;
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 100 ||
      !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 1000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('批处理数量无效。');
  const initial = await listPendingExtractions(characterId), processed = new Set(), errors = [];
  let created = 0, scanned = 0, batches = 0;
  for (const { scope, pending } of initial.scopes) {
    let remaining = pending;
    while (remaining && batches < maxBatches && scanned < maxRecords) {
      batches++;
      try {
        const result = await extractMemoryBatch(characterId, scope, { ...options, limit: Math.min(limit, remaining, maxRecords - scanned) });
        if (!result.processed) break;
        processed.add(scope); scanned += result.processed; created += result.candidates.length;
        remaining -= result.processed;
      } catch (error) { errors.push({ scope, error: error.message }); break; }
    }
  }
  return { ok: errors.length === 0, processedScopes: processed.size, created, scanned,
    skipped: Math.max(0, initial.pending - scanned), errors };
}

export { extractionStatus };
