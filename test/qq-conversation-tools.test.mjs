import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('the model can look up a quote and history, keep a seen sticker, send it and delete it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'surfcore-qq-tools-'));
  const previous = process.env.SURFCORE_DATA_DIR;
  process.env.SURFCORE_DATA_DIR = directory;
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const sticker = { bytes: Buffer.from('original sticker'), extension: 'gif' };
  const reads = [], sent = [], saved = new Map();
  let step = 0;
  const library = {
    list: async (_role, scope) => scope === '10001:qq-10002' ? [...saved.values()] : [],
    save: async (_role, scope, candidate, { canWrite }) => {
      assert.equal(scope, '10001:qq-10002');
      assert.equal(canWrite(), true);
      assert.equal(candidate.bytes, sticker.bytes);
      const entry = { ...candidate, id: 'saved-sticker' };
      saved.set(entry.id, entry);
      return { status: 'saved', id: entry.id, label: entry.label };
    },
    read: async (_role, _scope, id) => saved.get(id) ?? null,
    remove: async (_role, _scope, id, { canWrite }) => canWrite() && saved.delete(id),
  };
  const bridge = createMessageHandler({
    owner: '10002', selfId: '10001', record: false, stickerLibrary: library,
    readConversation: async (incoming, source) => {
      reads.push(source);
      assert.equal(incoming.quotedMessageId, -42);
      return source === 'quoted'
        ? { text: '已找到引用', quotedMedia: { text: '上一条是动图', media: [], messageId: '-42' } }
        : { text: '先前说过要去徒步' };
    },
    resolveMedia: async (incoming) => incoming.messageId === '-42'
      ? { text: '引用动图（完整预览）', images: [{ bytes: Buffer.from('sheet'), extension: 'png' }], stickers: [sticker] }
      : { text: incoming.text, images: [] },
    generate: async ({ conversationTools, message, mediaImages }) => {
      switch (step++) {
        case 0:
          assert.equal(conversationTools.canReadQuote, true);
          return { action: 'lookup', source: 'quoted' };
        case 1:
          assert.match(message, /引用动图（完整预览）/);
          assert.equal(mediaImages.length, 1);
          assert.equal(conversationTools.stickerCount, 1);
          return { action: 'lookup', source: 'history' };
        case 2:
          assert.match(message, /先前说过要去徒步/);
          return { action: 'manage_sticker', saveSticker: { choice: 1, label: '点头同意' } };
        case 3:
          assert.match(message, /已收藏/);
          assert.equal(conversationTools.stickers[0].label, '点头同意');
          return { action: 'speak', text: '同意！', localSticker: 1 };
        case 4:
          return { action: 'manage_sticker', removeSticker: 1 };
        default:
          assert.match(message, /已删除/);
          return { action: 'speak', text: '删掉啦。' };
      }
    },
    sendLocalSticker: async (contact, kind, asset) => sent.push({ contact, kind, bytes: asset.bytes }),
    deliver: async (_contact, text) => sent.push(text),
  });
  try {
    const event = sampleEvent('这个表情挺合适', 1);
    event.message.unshift({ type: 'reply', data: { id: '-42' } });
    await bridge(event);
    assert.deepEqual(reads, ['quoted', 'history']);
    assert.deepEqual(sent, [{ contact: '10002', kind: 'private', bytes: sticker.bytes }]);
    await bridge(sampleEvent('现在不想留这个表情', 2));
    assert.deepEqual(sent, [{ contact: '10002', kind: 'private', bytes: sticker.bytes }, '删掉啦。']);
    assert.equal(saved.size, 0);
    const failures = [];
    const ordinary = createMessageHandler({
      owner: '10002', selfId: '10001', record: false,
      readConversation: async () => ({ text: '同一会话的历史注册成功' }),
      stickerLibrary: { list: async () => { throw new Error('Database not available'); } },
      generate: async ({ conversationTools, message }) => {
        if (!conversationTools) return '临时会话正常回复。';
        assert.equal(conversationTools.canManage, false);
        if (conversationTools.canReadHistory) return { action: 'lookup', source: 'history' };
        assert.match(message, /同一会话的历史注册成功/);
        return { action: 'speak', text: '我看到了。' };
      },
      deliver: async (_contact, text) => failures.push(text),
    });
    try {
      await ordinary(sampleEvent('翻一下', 3));
      const temporary = sampleEvent('这是群临时会话', 4);
      temporary.sub_type = 'group';
      await ordinary(temporary);
      assert.deepEqual(failures, ['我看到了。', '临时会话正常回复。']);
    } finally { await ordinary.close(); }
    await t.test('preloading includes quote text, images and collectible stickers on the first turn', testPreloadedQuote);
    await t.test('preloading works without conversation tools, including staged image replies', testQuoteWithoutTools);
    await t.test('a burst keeps the latest earlier quote when the final message has none', testBurstQuote);
  } finally {
    await bridge.close();
    if (previous === undefined) delete process.env.SURFCORE_DATA_DIR;
    else process.env.SURFCORE_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

async function testPreloadedQuote() {
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const currentImage = { bytes: Buffer.alloc(1024), extension: 'png' };
  const quoteImage = { bytes: Buffer.from('quote preview'), extension: 'png' };
  const candidate = { bytes: Buffer.from('original gif'), extension: 'gif' };
  const reads = [], saved = [], calls = [];
  const bridge = createMessageHandler({
    owner: '10002', selfId: '10001', record: false, preloadQuote: true,
    readConversation: async (_incoming, source) => {
      reads.push(source);
      return { text: '引用文本', quotedMedia: { messageId: '-42', text: '引用动图', media: [] } };
    },
    resolveMedia: async (incoming, { signal, ...options }) => {
      if (incoming.messageId !== '-42') return { text: incoming.text, images: [currentImage], stickers: [currentImage] };
      assert.ok(signal instanceof AbortSignal);
      assert.deepEqual(options, {
        attachmentOffset: 1, stickerOffset: 1, maxImages: 3, maxTotalImageBytes: 8 * 1024 * 1024 - 1024,
      });
      return { text: '引用动图预览，附件2，可收藏表情2', images: [quoteImage], stickers: [candidate] };
    },
    stickerLibrary: {
      list: async () => [],
      save: async (_role, _scope, sticker) => { saved.push(sticker); return { status: 'saved', label: sticker.label }; },
    },
    generate: async (input) => {
      calls.push(input);
      assert.equal(input.conversationTools.canReadQuote, false);
      assert.equal(input.conversationTools.canReadHistory, true);
      assert.equal(input.conversationTools.stickerCount, 2);
      assert.match(JSON.parse(input.message).quotedMessage, /引用动图预览/);
      assert.deepEqual(input.mediaImages, [currentImage, quoteImage]);
      return calls.length === 1 ? { action: 'manage_sticker', saveSticker: { choice: 2, label: '引用收藏' } }
        : { action: 'speak', text: '看到了。' };
    },
    deliver: async () => {},
  });
  try {
    const event = sampleEvent('看看引用', 10);
    event.message.unshift({ type: 'reply', data: { id: '-42' } });
    await bridge(event);
    assert.deepEqual(reads, ['quoted']);
    assert.equal(calls.length, 2, 'only sticker management needs an additional model turn');
    assert.equal(saved[0].bytes, candidate.bytes);
  } finally { await bridge.close(); }
}

async function testQuoteWithoutTools(t) {
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  for (const staged of [false, true]) await t.test(staged ? 'slow image followup' : 'standard reply', async () => {
    const reads = [], calls = [], delivered = [];
    const quoteImage = { bytes: Buffer.from('quote'), extension: 'png' };
    const pending = Promise.withResolvers();
    const timeout = setTimeout(() => pending.resolve(), 1000);
    const bridge = createMessageHandler({
      owner: '10002', selfId: '10001', record: false, simulated: true, preloadQuote: true,
      imageReplyDelayMs: 1,
      readConversation: async (_incoming, source) => {
        reads.push(source);
        return { text: '引用文本', quotedMedia: { messageId: '-42', text: '引用图片', media: [] } };
      },
      resolveMedia: async (incoming, options) => {
        if (incoming.messageId !== '-42') {
          if (staged) await pending.promise;
          return { text: incoming.text, images: [] };
        }
        assert.equal(options.maxImages, 4);
        assert.equal(options.maxTotalImageBytes, 8 * 1024 * 1024);
        return { text: '引用图片已加载', images: [quoteImage] };
      },
      generate: async ({ message, mediaImages, conversationTools, imageReplyPhase }) => {
        calls.push(imageReplyPhase ?? 'standard');
        assert.equal(conversationTools, undefined);
        assert.match(message, /引用图片已加载/);
        assert.deepEqual(mediaImages, [quoteImage]);
        return staged ? { action: 'speak', text: '看到了。' } : '看到了。';
      },
      deliver: async (_contact, text) => {
        delivered.push(text);
        if (staged) pending.resolve();
      },
    });
    try {
      const event = sampleEvent('看看引用', 11);
      event.message.unshift({ type: 'reply', data: { id: '-42' } });
      if (staged) event.message.push({ type: 'image', data: { file: 'slow.png' } });
      await bridge(event);
      assert.deepEqual(calls, staged ? ['initial', 'followup'] : ['standard']);
      assert.equal(delivered.length, staged ? 2 : 1);
      assert.equal(reads.length, staged ? 2 : 1);
    } finally { clearTimeout(timeout); pending.resolve(); await bridge.close(); }
  });
}

test('quote preloading handles transient failures and checks cancellation after reads and media resolution', async (t) => {
  const { runConversationTurn } = await import('../plugin/src/qq-conversation-turn.mjs');
  for (const phase of ['read', 'media', 'error']) await t.test(phase, async () => {
    let active = true, generated = 0;
    const result = await runConversationTurn({
      preloadQuote: true, generation: { role: { id: 'lin' }, message: '当前消息' },
      incoming: { quotedMessageId: -42 }, resolved: { images: [] },
      readConversation: async () => {
        if (phase === 'error') throw new Error('temporary get_msg failure');
        if (phase === 'read') active = false;
        return { text: '引用文本', quotedMedia: { text: '引用图片', media: [] } };
      },
      resolveMedia: async () => { active = false; return { text: '引用图片', images: [] }; },
      canUseTools: async () => active, current: () => active, onError: () => {},
      generate: async ({ message, conversationTools }) => {
        generated++;
        assert.equal(conversationTools.canReadQuote, false);
        assert.match(message, /暂时.*引用/);
        return { action: 'speak', text: '继续回复。' };
      },
    });
    assert.equal(generated, phase === 'error' ? 1 : 0);
    if (phase !== 'error') assert.equal(result, null);
  });
});

test('preloaded quote media respects exhausted image and byte budgets', async () => {
  const { runConversationTurn } = await import('../plugin/src/qq-conversation-turn.mjs');
  for (const [images, remainingImages, remainingBytes] of [
    [Array.from({ length: 4 }, () => ({ bytes: Buffer.from('x') })), 0, 8 * 1024 * 1024 - 4],
    [[{ bytes: Buffer.alloc(8 * 1024 * 1024) }], 3, 0],
  ]) {
    let resolved = 0, generated = 0;
    await runConversationTurn({
      preloadQuote: true, generation: { role: { id: 'lin' }, message: '当前消息' },
      incoming: { quotedMessageId: -42 }, resolved: { images },
      readConversation: async () => ({ text: '引用文本', quotedMedia: { text: '引用图片', media: [] } }),
      resolveMedia: async (_incoming, options) => {
        resolved++;
        assert.equal(options.attachmentOffset, images.length);
        assert.equal(options.maxImages, remainingImages);
        assert.equal(options.maxTotalImageBytes, remainingBytes);
        return { text: '引用图片总大小超限', images: [] };
      },
      canUseTools: async () => true, current: () => true, onError: () => {},
      generate: async ({ mediaImages, message }) => {
        generated++;
        assert.deepEqual(mediaImages, images);
        assert.match(message, /引用图片总大小超限/);
        return { action: 'speak', text: '继续回复。' };
      },
    });
    assert.equal(resolved, 1);
    assert.equal(generated, 1);
  }
});

async function testBurstQuote() {
  const { createMessageHandler, sampleEvent } = await import('../plugin/src/bridge.mjs');
  const reads = [], calls = [];
  const bridge = createMessageHandler({
    owner: '10002', selfId: '10001', groups: ['10004'], social: { enabled: true },
    groupBursts: true, record: false, preloadQuote: true,
    readConversation: async (incoming, source) => {
      reads.push({ id: incoming.quotedMessageId, source });
      return { text: '合并前的引用' };
    },
    generate: async ({ message, conversationTools }) => {
      calls.push(JSON.parse(message));
      assert.equal(conversationTools.canReadQuote, false);
      return { action: 'speak', text: '收到。' };
    },
    deliver: async () => {},
  });
  try {
    await bridge(sampleEvent('同意群聊', 20));
    const pending = [-41, -42, null].map((quote, index) => bridge({
      post_type: 'message', message_type: 'group', self_id: 10001, group_id: 10004, user_id: 10003,
      message_id: 21 + index, message: [
        { type: 'at', data: { qq: '10001' } },
        ...(quote ? [{ type: 'reply', data: { id: String(quote) } }] : []),
        { type: 'text', data: { text: '消息' + index } },
      ],
    }));
    const settled = Promise.allSettled(pending);
    await new Promise(setImmediate);
    await bridge.idle();
    for (const result of await settled) if (result.status === 'rejected') throw result.reason;
    assert.deepEqual(reads, [{ id: -42, source: 'quoted' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].quotedMessage, '合并前的引用');
    assert.deepEqual(JSON.parse(calls[0].currentMessage).unread[0].messageIds, ['21', '22', '23']);
  } finally { await bridge.close(); }
}
