import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

const dir = await mkdtemp(join(tmpdir(), 'surfcore-qq-test-'));
process.env.SURFCORE_DATA_DIR = dir;
let unreadFileId = 0;
const unreadStateFile = () => join(dir, 'social-unread-' + (++unreadFileId) + '.jsonl');
const { createQQManager, snowTokens } = await import('../plugin/src/qq-manager.mjs');
const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
const bridgeConfig = { owner: '10002', selfId: '10001', admins: [], groups: ['10004'], wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' };

function mentionedGroup(text, id, groupId = 10004) {
  const event = sampleEvent(text, id);
  return { ...event, message_type: 'group', group_id: groupId,
    message: [{ type: 'at', data: { qq: '10001' } }, ...event.message] };
}

async function within(promise, message) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, setTimeout(2_000, undefined, { signal: timer.signal }).then(() => assert.fail(message))]);
  } finally { timer.abort(); }
}

async function pendingGroupState(withUnread) {
  const file = unreadStateFile(), scope = 'qq-group-10004';
  const incoming = { kind: 'group', contact: '10004', messageId: '1', text: '等待中的群消息', senderId: '10002' };
  await writeFile(file, JSON.stringify({
    op: 'snapshot', sessions: withUnread ? { [scope]: [{ ...incoming, at: Date.now() }] } : {},
    pending: { [scope]: { action: 'wait', deadline: Date.now() + 5_000, waitMs: 5_000, watermark: '1', incoming } },
  }) + '\n');
  return file;
}

test('SnowLuma credentials require matching bot and endpoints', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snow-config-test-'));
  try {
    await mkdir(join(root, 'config'));
    await writeFile(join(root, 'config', 'onebot_10001.json'), JSON.stringify({ networks: {
      httpServers: [{ host: '127.0.0.1', port: 3000, path: '/', accessToken: 'http-secret' }],
      wsServers: [{ host: '127.0.0.1', port: 3001, path: '/', accessToken: 'ws-secret' }],
    } }));
    const config = { selfId: '10001', httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' };
    assert.deepEqual(await snowTokens(config, root), { httpToken: 'http-secret', wsToken: 'ws-secret' });
    await assert.rejects(snowTokens({ ...config, httpUrl: 'http://127.0.0.1:3002' }, root), /无法匹配/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('QQ settings validate, persist without tokens, and control only the managed bridge', async () => {
  let options;
  const manager = createQQManager({ runner: async (value) => {
    options = value;
    value.onEvent({ type: 'connected' });
    await new Promise((resolve) => value.signal.addEventListener('abort', resolve, { once: true }));
  }, generate: async () => 'stub' });
  try {
    const config = { owner: '10002', selfId: '10001', admins: ['10003', '10003'], groups: ['10004'], wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' };
    assert.equal((await manager.status()).state, 'stopped');
    await assert.rejects(manager.save({ ...config, httpUrl: 'http://example.com:3000' }), /本机/);
    await assert.rejects(manager.save({ ...config, admins: ['10001'] }), /机器人/);
    assert.deepEqual((await manager.save(config)).config.admins, ['10003']);
    await writeFile(join(dir, 'qq-settings.json'), JSON.stringify({ ...config, social: { enabled: true, botName: '知微', keywords: ['海边'], speakerIds: ['10003'], probability: 0.05 } }));
    assert.equal((await manager.status()).config.imageDelayCompensation, true);
    await assert.rejects(manager.save({ ...config, imageDelayCompensation: 'false' }), /图片慢加载/);
    await manager.save({ ...config, imageDelayCompensation: false });
    assert.equal((await manager.save(config)).config.imageDelayCompensation, false);
    assert.deepEqual((await manager.status()).config.social.botNames, ['知微']);
    assert.deepEqual((await manager.save(config)).config.social.botNames, ['知微']);
    const namesConfig = { enabled: true, botNames: ['知微', ' 小知 ', '小知'], keywords: ['海边'], speakerIds: ['10003'], probability: 0.05 };
    const savedNames = (await manager.save({ ...config, social: namesConfig })).config.social;
    assert.deepEqual(savedNames.botNames, ['知微', '小知']);
    assert.equal(savedNames.botName, '知微');
    assert.deepEqual((await manager.status()).config.social.botNames, ['知微', '小知']);
    const oldPanelSettings = { enabled: true, botName: '知微', keywords: ['海边'], speakerIds: ['10003'], probability: 0.05 };
    assert.deepEqual((await manager.save({ ...config, social: oldPanelSettings })).config.social.botNames, ['知微', '小知']);
    await assert.rejects(manager.save({ ...config, social: { ...namesConfig, botNames: Array(21).fill('name') } }), /最多 20/);
    await assert.rejects(manager.save({ ...config, social: { ...namesConfig, botNames: ['x'.repeat(41)] } }), /40 字符/);
    assert.deepEqual((await manager.save({ ...config, social: { ...namesConfig, botName: '知微', botNames: [] } })).config.social.botNames, []);
    await manager.save({ ...config, social: namesConfig });
    const starting = manager.start({ mode: 'preview', wsToken: 'private-ws', httpToken: 'private-http' });
    await assert.rejects(manager.start({ mode: 'preview' }), /已启动/);
    await starting;
    assert.equal((await manager.status()).state, 'connected');
    assert.equal(options.send, false);
    assert.equal(options.imageDelayCompensation, false);
    assert.deepEqual(options.social.botNames, ['知微', '小知']);
    assert.equal(options.shouldContinue(), true);
    await manager.pause(true);
    assert.equal(options.shouldContinue(), false);
    await assert.rejects(manager.save(config), /先停止/);
    await manager.pause(false);
    assert.equal(options.shouldContinue(), true);
    await manager.stop();
    assert.equal((await manager.status()).state, 'stopped');
    assert.equal(options.shouldContinue(), false);
    const saved = await readFile(join(dir, 'qq-settings.json'), 'utf8');
    assert.doesNotMatch(saved, /private-ws|private-http/);
  } finally { await manager.stop(); }
});

test('QQ bridge clears group authorization on disconnect and reconnects with fresh SnowLuma tokens', { timeout: 5_000 }, async (t) => {
  let tokenLoads = 0;
  const { promise: disconnect, resolve: closeConnection } = Promise.withResolvers();
  const { promise: reconnected, resolve: notifyReconnect } = Promise.withResolvers();
  const tokens = [];
  const manager = createQQManager({
    reconnectDelaysMs: [200],
    loadTokens: async () => ({ wsToken: 'ws-' + ++tokenLoads, httpToken: 'http-' + tokenLoads }),
    runner: async ({ onEvent, signal, wsToken, httpToken }) => {
      tokens.push([wsToken, httpToken]);
      onEvent({ type: 'connected' });
      if (tokens.length === 1) {
        onEvent({ type: 'group-authorization', authorized: true });
        await disconnect;
        return;
      }
      notifyReconnect();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  t.after(async () => { closeConnection(); await manager.stop(); });
  await manager.save(bridgeConfig);
  await manager.start({ mode: 'send', useSnowTokens: true });
  assert.equal((await manager.status()).groupAuthorized, true);
  closeConnection();
  await setImmediate();
  const retrying = await manager.status();
  assert.equal(retrying.state, 'reconnecting');
  assert.equal(retrying.groupAuthorized, false);
  assert.equal(retrying.mode, 'send');
  await reconnected;
  const connected = await manager.status();
  assert.equal(connected.state, 'connected');
  assert.equal(connected.groupAuthorized, false);
  assert.deepEqual(tokens, [['ws-1', 'http-1'], ['ws-2', 'http-2']]);
});

test('stopping while reconnecting cancels the pending retry immediately', { timeout: 2_000 }, async (t) => {
  let calls = 0;
  const manager = createQQManager({
    reconnectDelaysMs: [30_000],
    runner: async () => { calls++; throw new Error('test disconnect'); },
  });
  t.after(() => manager.stop());
  await manager.save(bridgeConfig);
  await manager.start({ mode: 'preview' });
  const retrying = await manager.status();
  assert.equal(retrying.state, 'reconnecting');
  assert.ok(retrying.log.some(({ message }) => /test disconnect/.test(message) && message.includes('30')));
  const stopped = await manager.stop();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.mode, null);
  assert.equal(stopped.paused, false);
  assert.equal(stopped.groupAuthorized, false);
  assert.equal(calls, 1);
});

test('a fatal login mismatch stops the QQ bridge without retrying', { timeout: 2_000 }, async (t) => {
  let calls = 0;
  const manager = createQQManager({
    reconnectDelaysMs: [1],
    runner: async () => { calls++; throw new Error('登录账号和配置的机器人 QQ 不一致'); },
  });
  t.after(() => manager.stop());
  await manager.save(bridgeConfig);
  await manager.start({ mode: 'preview' });
  await setTimeout(15);
  const stopped = await manager.status();
  assert.equal(stopped.state, 'stopped');
  assert.ok(stopped.log.some(({ message }) => message.includes('登录账号和配置的机器人 QQ 不一致')));
  assert.equal(calls, 1);
});

test('QQ status logs accepted text separately from verified and unverified readbacks', async (t) => {
  const manager = createQQManager({ runner: async ({ onEvent, signal }) => {
    onEvent({ type: 'connected' });
    onEvent({ type: 'sent', kind: 'private', contact: '10002', format: 'text', deliveryStatus: 'accepted', messageId: 42 });
    onEvent({ type: 'textVerified', kind: 'private', contact: '10002', deliveryStatus: 'verified', messageId: 42 });
    onEvent({ type: 'sent', kind: 'group', contact: '10004', format: 'text', deliveryStatus: 'accepted' });
    onEvent({ type: 'textUnverified', kind: 'group', contact: '10004', deliveryStatus: 'accepted' });
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  } });
  t.after(() => manager.stop());
  await manager.save(bridgeConfig);
  await manager.start({ mode: 'send' });
  const { log } = await manager.status();
  assert.deepEqual(log.map(({ message }) => message).slice(-4), [
    'OneBot 已接受文字 · 私聊尾号 0002',
    'OneBot 回读确认文字已发送。',
    'OneBot 已接受文字 · 群尾号 0004',
    'OneBot 已接受文字，暂未回读确认。',
  ]);
});

test('QQ runs different scopes concurrently within the slot cap, preserving FIFO and silent group backpressure', async () => {
  const entered = [];
  const delivered = [];
  const gates = new Map(['A1', 'A2', 'B1', 'owner'].map((text) =>
    [text, { started: Promise.withResolvers(), resume: Promise.withResolvers() }]));
  const handle = createMessageHandler({ ...bridgeConfig, groups: ['10004', '10005'], maxConcurrent: 2, maxQueue: 4, record: false,
    resolveMedia: async ({ text }) => {
      entered.push(text);
      const gate = gates.get(text);
      gate?.started.resolve();
      await gate?.resume.promise;
      return { text, images: [] };
    },
    generate: async ({ message }) => message,
    deliver: async (contact, reply) => { delivered.push([contact, reply]); },
  });
  try {
    const a1 = handle(mentionedGroup('A1', 1));
    await within(gates.get('A1').started.promise, 'group A did not start');
    const a2 = handle(mentionedGroup('A2', 2));
    const b1 = handle(mentionedGroup('B1', 3, 10005));
    await within(gates.get('B1').started.promise, 'group B was blocked by group A');
    const owner = handle(sampleEvent('owner', 4));
    assert.equal(await within(handle(mentionedGroup('overflow', 5, 10005)), 'full group queue did not drop the message'), null);
    assert.deepEqual(entered, ['A1', 'B1']);
    assert.deepEqual(delivered, [], 'a full group queue must stay silent');

    gates.get('B1').resume.resolve();
    await within(gates.get('owner').started.promise, 'the owner did not acquire the freed slot');
    assert.deepEqual(entered, ['A1', 'B1', 'owner']);
    gates.get('owner').resume.resolve();
    await owner;
    assert.deepEqual(delivered, [['10005', 'B1'], ['10002', 'owner']]);

    gates.get('A1').resume.resolve();
    await within(gates.get('A2').started.promise, 'second message in group A did not start');
    assert.equal((await a1).reply, 'A1');
    gates.get('A2').resume.resolve();
    await Promise.all([a2, b1, handle.idle()]);
    assert.deepEqual(delivered, [['10005', 'B1'], ['10002', 'owner'], ['10004', 'A1'], ['10004', 'A2']]);
  } finally {
    for (const { resume } of gates.values()) resume.resolve();
    await handle.close();
  }
});

test('closing QQ cancels heads waiting for slots before draining the active scope', async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const entered = [], delivered = [];
  const handle = createMessageHandler({ ...bridgeConfig, groups: ['10004', '10005'], maxConcurrent: 1, record: false,
    resolveMedia: async ({ text }, { signal }) => {
      entered.push(text);
      if (text === 'active') {
        started.resolve(signal);
        await release.promise;
      }
      return { text, images: [] };
    },
    generate: async () => 'unexpected reply',
    deliver: async (...args) => { delivered.push(args); },
  });
  try {
    const active = handle(mentionedGroup('active', 1));
    const signal = await within(started.promise, 'active scope did not start');
    const sameScope = handle(mentionedGroup('same scope', 2));
    const owner = handle(sampleEvent('owner', 3));
    const otherGroup = handle(mentionedGroup('other group', 4, 10005));
    await setImmediate();
    assert.deepEqual(entered, ['active']);

    let drained = false;
    const closing = handle.close().then(() => { drained = true; });
    assert.equal(signal.aborted, true);
    assert.deepEqual(await within(Promise.all([owner, otherGroup]), 'slot waiters were not canceled'), [null, null]);
    assert.equal(drained, false);
    release.resolve();
    await within(closing, 'QQ scope queues did not drain');
    assert.deepEqual(await Promise.all([active, sameScope]), [null, null]);
    assert.equal(await handle(sampleEvent('after close', 5)), null);
    assert.deepEqual(entered, ['active']);
    assert.deepEqual(delivered, []);
  } finally {
    release.resolve();
    await handle.close();
  }
});

test('closing QQ waits for unread state cleanup triggered by loading the persisted journal', async () => {
  const file = await pendingGroupState(false);
  const pruning = Promise.withResolvers(), release = Promise.withResolvers();
  const handle = createMessageHandler({ ...bridgeConfig, persistUnread: true, unreadStateFile: file, social: { enabled: true },
    stateLock: async (work) => {
      pruning.resolve();
      await release.promise;
      return work();
    },
  });
  try {
    let drained = false;
    const closing = handle.close().then(() => { drained = true; });
    await within(pruning.promise, 'unread journal cleanup did not start');
    assert.equal(drained, false);
    release.resolve();
    await within(closing, 'unread journal cleanup did not drain');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).pending, {});
  } finally {
    release.resolve();
    await handle.close();
  }
});

test('closing QQ during a consent acknowledgement does not rearm pending group waiters', async () => {
  const acknowledging = Promise.withResolvers(), acknowledge = Promise.withResolvers();
  const timers = new Set();
  const handle = createMessageHandler({ ...bridgeConfig, persistUnread: true, unreadStateFile: await pendingGroupState(true), social: { enabled: true },
    deliver: async () => { acknowledging.resolve(); await acknowledge.promise; },
    scheduleTimer: (callback) => { timers.add(callback); return callback; },
    cancelTimer: (callback) => timers.delete(callback),
  });
  try {
    const grant = handle(sampleEvent('同意群聊', 2));
    await within(acknowledging.promise, 'consent acknowledgement did not start');
    const closing = handle.close();
    acknowledge.resolve();
    await within(Promise.all([grant, closing]), 'consent acknowledgement did not drain');
    assert.equal(timers.size, 0);
  } finally {
    acknowledge.resolve();
    await handle.close();
  }
});

test('a queued group timer cannot act on a replacement waiter in that scope', async () => {
  const blocking = Promise.withResolvers(), release = Promise.withResolvers();
  const timers = new Map();
  let groupTurns = 0;
  const handle = createMessageHandler({ ...bridgeConfig, maxConcurrent: 1, record: false, social: { enabled: true },
    resolveMedia: async ({ text }) => {
      if (text === 'block a slot') { blocking.resolve(); await release.promise; }
      return { text, images: [] };
    },
    generate: async ({ decisionMode }) => decisionMode
      ? JSON.stringify({ action: 'wait', waitMs: 5_000 * ++groupTurns })
      : 'private reply',
    deliver: async () => {},
    scheduleTimer: (callback, delay) => { timers.set(callback, delay); return callback; },
    cancelTimer: (callback) => timers.delete(callback),
  });
  try {
    await handle(sampleEvent('同意群聊', 1));
    await handle(mentionedGroup('start a wait', 2));
    const [oldTimer] = timers.keys();
    assert.equal(timers.get(oldTimer), 5_000);
    const privateTurn = handle(sampleEvent('block a slot', 3));
    await within(blocking.promise, 'private turn did not acquire its slot');
    const newWait = handle(mentionedGroup('replace the wait', 4));
    await setImmediate();
    timers.delete(oldTimer);
    oldTimer();
    release.resolve();
    await Promise.all([privateTurn, newWait, handle.idle()]);
    assert.equal(groupTurns, 2);
    assert.deepEqual([...timers.values()], [10_000]);
  } finally {
    release.resolve();
    await handle.close();
  }
});

test('concurrent QQ scopes keep one song learning job while its acknowledgement is pending', async () => {
  const acknowledging = Promise.withResolvers(), acknowledge = Promise.withResolvers(), learned = Promise.withResolvers();
  const groupReplies = [];
  let learning = 0;
  const handle = createMessageHandler({ ...bridgeConfig, record: false,
    generate: async ({ operationStatus }) => operationStatus
      ? 'song status: ' + operationStatus.status
      : { action: 'sing', song: { title: '示例歌曲' } },
    resolveReplySong: async () => ({ text: '开始准备', learn: async () => { learning++; return learned.promise; } }),
    deliver: async (_contact, reply, kind, audio) => {
      if (kind === 'group') groupReplies.push(reply);
      else if (!audio) { acknowledging.resolve(); await acknowledge.promise; }
    },
  });
  try {
    const first = handle(sampleEvent('点歌一', 1));
    await within(acknowledging.promise, 'first song was not acknowledged');
    await within(handle(mentionedGroup('点歌二', 2)), 'another scope did not get the song status');
    assert.deepEqual(groupReplies, ['song status: busy']);
    acknowledge.resolve();
    await first;
    learned.resolve({ text: '学会了', audio: Buffer.from('audio') });
    await within(handle.idle(), 'song learning was not drained');
    assert.equal(learning, 1);
  } finally {
    acknowledge.resolve();
    learned.resolve({ text: '学会了', audio: Buffer.from('audio') });
    await handle.close();
  }
});

test('the grounded image turn waits for canceled provisional generation to settle', { timeout: 5_000 }, async () => {
  const { requireBudget, reserveBudget, setBudget } = await import('../plugin/src/settings.mjs');
  const usageDate = new Date('2030-02-13T04:00:00Z');
  const media = Promise.withResolvers();
  const provisionalStarted = Promise.withResolvers();
  const provisionalCanceled = Promise.withResolvers();
  const releaseProvisional = Promise.withResolvers();
  let reservationHeld = false;
  let provisionalSignal;
  const handle = createMessageHandler({ ...bridgeConfig, record: false, imageReplyDelayMs: 0,
    resolveMedia: () => media.promise,
    shouldContinue: () => {
      assert.ok(!provisionalSignal?.aborted || !reservationHeld, 'the provisional turn must release its reservation first');
      return true;
    },
    generate: async ({ imageReplyPhase, signal }) => {
      if (imageReplyPhase !== 'initial') {
        await requireBudget(usageDate);
        return '看到了图片。';
      }
      const reservation = await reserveBudget(usageDate);
      provisionalSignal = signal;
      const aborted = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      reservationHeld = true;
      provisionalStarted.resolve();
      try {
        await aborted;
        provisionalCanceled.resolve();
        await releaseProvisional.promise;
        signal.throwIfAborted();
      } finally {
        await reservation.release();
        reservationHeld = false;
      }
    },
    deliver: async () => {},
  });
  const event = sampleEvent('看看这张图', 1);
  event.message.push({ type: 'image', data: { file: 'fixture.png' } });
  const fullMedia = { text: '看看图片', images: [{ bytes: Buffer.from('fixture'), extension: 'png' }] };
  await setBudget(100);
  try {
    const finished = handle(event).catch((error) => error);
    await provisionalStarted.promise;
    media.resolve(fullMedia);
    await provisionalCanceled.promise;
    // Let the handler advance past the settled media promise while cancellation is held.
    await setImmediate();
    releaseProvisional.resolve();
    const result = await finished;
    if (result instanceof Error) throw result;
    assert.equal(result.reply, '看到了图片。');
  } finally {
    media.resolve(fullMedia);
    releaseProvisional.resolve();
    await handle.close();
    await setBudget(null);
  }
});

test('nickname wake remains gated by session consent and group allowlist', async () => {
  let groupCalls = 0;
  const handler = createMessageHandler({ owner: '10002', selfId: '10001', groups: ['10004'], record: false,
    simulated: true, askGroupConsent: true, social: { enabled: true, botNames: ['知微', '小知'], probability: 0 },
    generate: async ({ decisionMode }) => { if (decisionMode) groupCalls++; return decisionMode ? JSON.stringify({ action: 'speak', text: 'ok' }) : 'ok'; },
    deliver: async () => {},
  });
  const group = (id, groupId) => ({ ...sampleEvent('小知，过来', id), user_id: 10003, message_type: 'group', group_id: groupId });
  assert.equal(await handler(group(1, 10004)), null);
  await handler(sampleEvent('同意群聊', 2));
  assert.equal(await handler(group(3, 10005)), null);
  assert.equal((await handler(group(4, 10004))).action, 'speak');
  assert.equal(groupCalls, 1);
  await handler(sampleEvent('撤销群聊', 5));
  assert.equal(await handler(group(6, 10004)), null);
  await handler.close();
});

test('pausing during generation cancels old replies and queued messages even after resume', async () => {
  let paused = false, generation = 0, begin, release, delivered = 0, generated = 0;
  const started = new Promise((resolve) => { begin = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const handler = createMessageHandler({ owner: '10002', selfId: '10001', record: false,
    shouldContinue: () => !paused,
    generationToken: () => generation,
    generate: async () => { generated++; begin(); await gate; return 'test reply'; },
    deliver: async () => { delivered++; },
  });
  const first = handler(sampleEvent('first', 1));
  await started;
  const second = handler(sampleEvent('queued', 2));
  paused = true; generation++;
  paused = false;
  release();
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal(generated, 1);
  assert.equal(delivered, 0);
  await rm(dir, { recursive: true, force: true });
});

for (const { phase, operations, image, quote, staged } of [
  { phase: 'model generation', operations: ['model'] },
  { phase: 'ordinary image resolution', operations: ['image'], image: true },
  { phase: 'staged image resolution and provisional generation', operations: ['image', 'model'], image: true, staged: true },
  { phase: 'quoted media resolution', operations: ['quote'], quote: true },
]) {
  test('bridge close quietly aborts ' + phase, { timeout: 5_000 }, async () => {
    const cleanup = new AbortController();
    const inFlight = new Map(operations.map((operation) => [operation, Promise.withResolvers()]));
    const stall = async (operation, signal) => {
      assert.ok(inFlight.has(operation), 'unexpected work: ' + operation);
      inFlight.get(operation).resolve(signal);
      const workSignal = signal ? AbortSignal.any([signal, cleanup.signal]) : cleanup.signal;
      await setTimeout(30_000, undefined, { signal: workSignal });
      assert.fail('work was not cancelled: ' + operation);
    };
    const incoming = sampleEvent('hello', 1);
    if (image) incoming.message.push({ type: 'image', data: { file: 'slow.png' } });
    if (quote) incoming.message.unshift({ type: 'reply', data: { id: '42' } });
    const quotedMedia = { text: '[图片1]', media: [] };
    const delivered = [], errors = [];
    const handler = createMessageHandler({ owner: '10002', selfId: '10001', record: false,
      imageDelayCompensation: Boolean(staged), imageReplyDelayMs: 0, preloadQuote: Boolean(quote),
      readConversation: quote ? async () => ({ text: 'quoted', quotedMedia }) : null,
      generate: ({ signal, imageReplyPhase }) => {
        if (staged) assert.equal(imageReplyPhase, 'initial');
        return stall('model', signal);
      },
      resolveMedia: (item, { signal } = {}) => item === quotedMedia ? stall('quote', signal)
        : image ? stall('image', signal) : { text: item.text, images: [] },
      deliver: (...args) => delivered.push(args), onError: (error) => errors.push(error),
    });
    const pending = handler(incoming).catch((error) => error);
    try {
      const signals = await Promise.all([...inFlight.values()].map(({ promise }) => promise));
      for (const signal of signals) {
        assert.ok(signal instanceof AbortSignal, 'in-flight work must receive an AbortSignal');
        assert.equal(signal.aborted, false);
      }
      const start = performance.now();
      await Promise.race([
        handler.close(),
        setTimeout(1000, undefined, { signal: cleanup.signal }).then(() => assert.fail('bridge close exceeded 1000 ms')),
      ]);
      assert.ok(performance.now() - start < 1000);
      assert.ok(signals.every((signal) => signal.aborted && signal.reason.name === 'AbortError'));
      assert.equal(await pending, null);
      assert.deepEqual(delivered, []);
      assert.deepEqual(errors, []);
    } finally {
      cleanup.abort();
      await handler.close();
    }
  });
}

test('social opt-in accumulates whitelisted group unread until a model speaks; owner private remains direct', async () => {
  const delivered = [], prompts = [];
  const handler = createMessageHandler({ owner: '10002', selfId: '10001', groups: ['10004'], record: false,
    unreadStateFile: unreadStateFile(),
    social: { enabled: true, botName: '知微', keywords: ['海边'], speakerIds: ['10005'], probability: 0 },
    generate: async ({ message, decisionMode }) => {
      prompts.push({ payload: JSON.parse(message), decisionMode });
      return JSON.stringify({ action: prompts.length === 1 ? 'wait' : 'speak', text: '预览结果' });
    },
    deliver: async (contact, reply) => delivered.push([contact, reply]),
  });
  assert.equal((await handler(sampleEvent('同意群聊', 0))).action, 'authorization');
  const group = (text, id, sender = 10003) => {
    const base = sampleEvent(text, id);
    return { ...base, user_id: sender, message_type: 'group', group_id: 10004 };
  };
  assert.equal((await handler(group('普通聊天', 1))).reason, 'no-trigger');
  assert.equal((await handler(group('知微，你觉得呢', 2))).action, 'wait');
  assert.deepEqual(prompts[0].payload.unread.map((message) => message.text), ['普通聊天', '知微，你觉得呢']);
  assert.equal((await handler(group('海边很漂亮', 3))).action, 'speak');
  assert.deepEqual(prompts[1].payload.unread.map((message) => message.text), ['普通聊天', '知微，你觉得呢', '海边很漂亮']);
  assert.equal(delivered.length, 2);
  const privateHandler = createMessageHandler({ owner: '10002', selfId: '10001', social: { enabled: true }, record: false,
    generate: async ({ decisionMode }) => { assert.equal(decisionMode, false); return '主人私聊回复'; },
    deliver: async (contact, reply) => delivered.push([contact, reply]),
  });
  await privateHandler(sampleEvent('主人来信', 10));
  assert.deepEqual(delivered.at(-1), ['10002', '主人私聊回复']);
});

test('model failures preserve unread and malformed decisions never reach the preview delivery callback', async () => {
  let calls = 0, previews = 0;
  const handler = createMessageHandler({ owner: '10002', selfId: '10001', groups: ['10004'], record: false,
    unreadStateFile: unreadStateFile(),
    social: { enabled: true, botName: '知微' },
    generate: async ({ message }) => {
      const unread = JSON.parse(message).unread;
      calls++;
      if (calls === 1) throw new Error('model unavailable');
      if (unread.length === 2) return 'not valid decision';
      return JSON.stringify({ action: 'speak', text: '可预览' });
    },
    deliver: async (contact, reply, kind) => { if (kind === 'group') previews++; },
  });
  assert.equal((await handler(sampleEvent('同意群聊', 0))).authorized, true);
  const event = (text, id) => {
    const base = sampleEvent(text, id);
    return { ...base, user_id: 10003, message_type: 'group', group_id: 10004 };
  };
  await assert.rejects(handler(event('知微，来看看', 1)), /model unavailable/);
  assert.equal((await handler(event('知微，还在吗', 2))).action, 'wait');
  assert.equal(previews, 0);
  assert.equal((await handler(event('知微，继续聊', 3))).action, 'speak');
  assert.equal(previews, 1);
});

test('group consent is prompted after an owner reply and lasts only for the allowlisted groups in this bridge session', async () => {
  const delivered = [], modes = [];
  let calls = 0;
  const options = {
    owner: '10002', selfId: '10001', groups: ['10004'], record: false, askGroupConsent: true,
    unreadStateFile: unreadStateFile(),
    social: { enabled: true, botName: '知微', probability: 0 },
    generate: async ({ decisionMode }) => {
      calls++;
      modes.push(decisionMode);
      return decisionMode ? JSON.stringify({ action: 'speak', text: '群聊回复' }) : '主号回复';
    },
    deliver: async (contact, reply, kind) => delivered.push({ contact, reply, kind }),
  };
  const handler = createMessageHandler(options);
  await handler(sampleEvent('你好', 1));
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].reply, /同意群聊/);
  assert.match(delivered[1].reply, /白名单外群始终不处理/);

  const group = (text, id, groupId = 10004) => {
    const event = sampleEvent(text, id);
    return { ...event, user_id: 10003, message_type: 'group', group_id: groupId };
  };
  assert.equal(await handler(group('知微，你觉得呢？', 2)), null);
  assert.equal(await handler(group('知微，你觉得呢？', 3, 10005)), null);
  assert.equal(calls, 1);

  assert.equal((await handler(sampleEvent('同意群聊。', 4))).effective, true);
  assert.equal((await handler(group('知微，你觉得呢？', 5))).action, 'speak');
  assert.equal(modes.at(-1), true);
  assert.equal((await handler(sampleEvent('撤销群聊', 6))).authorized, false);
  assert.equal(await handler(group('知微，再聊聊？', 7)), null);

  const nextSession = createMessageHandler(options);
  assert.equal(await nextSession(group('知微，你觉得呢？', 8)), null);
});
