import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const liveModel = process.env.SURFCORE_TEST_LIVE_MODEL === '1';

test('OneBot private reply through ' + (liveModel ? 'live Codex' : 'a stub model'), { timeout: liveModel ? 120_000 : 8_000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'surfcore-onebot-'));
  process.env.SURFCORE_DATA_DIR = data;
  const { sampleEvent, startOneBot } = await import('../plugin/src/bridge.mjs');
  let connection;
  let wsAuth;
  let httpRequest;
  let sendCalls = 0;
  let loginAuth;
  let incomingEvent;
  let historyRequests = [];
  const deliveryReadbacks = [];
  let textDelivery = {};
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/get_login_info') {
      loginAuth = req.headers.authorization;
      res.end('{"retcode":0,"data":{"user_id":10001}}');
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/get_msg' && body.message_id === 42) {
      deliveryReadbacks.push(body);
      if (textDelivery.readback === 'pending') {
        textDelivery.started.resolve(res);
        return;
      }
      if (textDelivery.readback === 'failure') {
        res.writeHead(502).end('{}');
        return;
      }
      const group = httpRequest.path === '/send_group_msg';
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: {
        message_id: 42, message_type: group ? 'group' : 'private', user_id: 10001,
        ...(group ? { group_id: textDelivery.readback === 'mismatch' ? 10005 : httpRequest.body.group_id }
          : { target_id: httpRequest.body.user_id }),
        message: httpRequest.body.message,
      } }));
      return;
    }
    if (req.url === '/get_msg' || req.url === '/get_friend_msg_history') {
      historyRequests.push({ path: req.url, body });
      const quote = {
        sub_type: 'friend', user_id: 10002, message_id: -42,
        message: [{ type: 'text', data: { text: '引用上下文来自同一私聊' } }],
      };
      res.end(JSON.stringify({ status: 'ok', retcode: 0,
        data: req.url === '/get_msg' ? quote : { messages: [quote] },
      }));
      return;
    }
    sendCalls++;
    httpRequest = { path: req.url, auth: req.headers.authorization, body };
    const text = body.message?.[0]?.type === 'text';
    res.end(JSON.stringify({ status: text && textDelivery.rejected ? 'failed' : 'ok', retcode: 0,
      data: text && textDelivery.noReceipt ? {} : { message_id: text ? '42' : 42 },
    }));
  });
  server.on('upgrade', (req, socket) => {
    connection = socket;
    wsAuth = req.headers.authorization;
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const payload = Buffer.from(JSON.stringify(incomingEvent ?? sampleEvent(liveModel ? '你好，请用一句话介绍自己，带上你的角色名字。' : 'hello', 1)));
    const frame = Buffer.alloc(4);
    frame[0] = 0x81;
    frame[1] = 126;
    frame.writeUInt16BE(payload.length, 2);
    socket.write(Buffer.concat([frame, payload]));
  });

  try {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    const port = server.address().port;
    let failure;
    const generate = liveModel ? async (input) => {
      try {
        const { runCodex } = await import('../plugin/src/codex.mjs');
        return await runCodex(input);
      } catch (error) {
        failure = error;
        throw error;
      }
    } : async () => 'hello back';
    const options = { owner: '10002', selfId: '10001', wsUrl: 'ws://127.0.0.1:' + port,
      httpUrl: 'http://127.0.0.1:' + port, wsToken: 'fake-ws', httpToken: 'fake-http', send: true, generate };
    await assert.rejects(startOneBot({ ...options, selfId: '10009' }), /登录账号和配置的机器人 QQ 不一致/);
    assert.equal(connection, undefined);
    const events = [];
    const run = startOneBot({ ...options, onEvent: (event) => events.push(event) });
    run.catch((error) => { failure = error; });

    // Wait for readback and persistence before closing the fixture.
    const { readMemory } = await import('../plugin/src/store.mjs');
    const deadline = Date.now() + (liveModel ? 110_000 : 2_500);
    let sent = [];
    while (Date.now() < deadline) {
      if (failure) throw failure;
      try { sent = await readMemory('lin', 'qq-10002'); }
      catch (error) { if (error.code !== 'EPERM') throw error; }
      if (sent.length) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(loginAuth, 'Bearer fake-http');
    assert.equal(wsAuth, 'Bearer fake-ws');
    assert.equal(httpRequest?.path, '/send_private_msg');
    assert.equal(httpRequest.auth, 'Bearer fake-http');
    assert.equal(httpRequest.body.user_id, 10002);
    assert.equal(sent.length, 1);
    const expectedReply = liveModel ? /林/ : /^hello back$/;
    assert.match(sent[0].reply, expectedReply);
    assert.deepEqual(httpRequest.body.message, [{ type: 'text', data: { text: sent[0].reply } }]);
    assert.deepEqual(deliveryReadbacks, [{ message_id: 42 }]);
    assert.deepEqual(events.slice(1), [
      { type: 'sent', kind: 'private', contact: '10002', format: 'text', deliveryStatus: 'accepted', messageId: 42 },
      { type: 'textVerified', kind: 'private', contact: '10002', deliveryStatus: 'verified', messageId: 42 },
    ]);
    connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
    connection.end();
    await run;

    const previews = [];
    const previewRun = startOneBot({ ...options, send: false, onEvent: (event) => { if (event.type === 'preview') previews.push(event); } });
    previewRun.catch((error) => { failure = error; });
    const previewDeadline = Date.now() + 2_500;
    while (!previews.length && Date.now() < previewDeadline) {
      if (failure) throw failure;
      await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(previews.length, 1);
    assert.equal(sendCalls, 1, 'preview mode must not call OneBot send endpoints');
    connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
    connection.end();
    await previewRun;

    const faceSent = Promise.withResolvers();
    const faceRun = startOneBot({
      ...options, autonomousMedia: true,
      loadReplyFaces: async () => [{ id: 'selected-fixture-face', label: '贴贴' }],
      generate: async ({ faceOptions }) => {
        assert.deepEqual(faceOptions, [{ choice: 1, label: '贴贴' }]);
        return { action: 'speak', text: '贴贴。', face: 1 };
      },
      onEvent: (event) => { if (event.format === 'face') faceSent.resolve(); },
    });
    faceRun.catch(faceSent.reject);
    const timer = setTimeout(() => faceSent.reject(new Error('Face send did not complete')), 2_500);
    try { await faceSent.promise; }
    finally { clearTimeout(timer); }
    assert.deepEqual(httpRequest, {
      path: '/send_custom_face', auth: 'Bearer fake-http',
      body: { user_id: 10002, emoji_id: 'selected-fixture-face' },
    });
    connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
    connection.end();
    await faceRun;

    const { localStickers } = await import('../plugin/src/qq-local-stickers.mjs');
    const original = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    await localStickers.save('lin', '10001:qq-10002', { bytes: original, extension: 'gif', label: '先前收藏的动图' });
    incomingEvent = sampleEvent('看看我引用的那条', 12);
    incomingEvent.message.unshift({ type: 'reply', data: { id: '-42' } });
    const localSent = Promise.withResolvers();
    let quoteTurns = 0;
    const stickerRun = startOneBot({
      ...options, autonomousMedia: true,
      generate: async ({ conversationTools, message }) => {
        quoteTurns++;
        assert.equal(conversationTools.canReadQuote, false);
        assert.match(message, /引用上下文来自同一私聊/);
        assert.deepEqual(conversationTools.stickers, [{ choice: 1, label: '先前收藏的动图' }]);
        return { action: 'speak', text: '我看到啦。', localSticker: 1 };
      },
      onEvent: (event) => { if (event.format === 'local-sticker') localSent.resolve(); },
    });
    stickerRun.catch(localSent.reject);
    const stickerTimer = setTimeout(() => localSent.reject(new Error('Stored sticker did not send')), 2_500);
    try { await localSent.promise; }
    finally { clearTimeout(stickerTimer); }
    assert.equal(quoteTurns, 1, 'the quote is available without a model lookup turn');
    assert.deepEqual(historyRequests, [
      { path: '/get_msg', body: { message_id: -42 } },
      { path: '/get_friend_msg_history', body: { user_id: 10002, message_id: -42, count: 1 } },
    ]);
    assert.equal(httpRequest.path, '/send_private_msg');
    assert.equal(httpRequest.body.user_id, 10002);
    assert.equal(httpRequest.body.message[0].type, 'image');
    assert.equal(httpRequest.body.message[0].data.sub_type, 1);
    assert.equal(httpRequest.body.message[0].data.file, 'base64://' + original.toString('base64'));
    connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
    connection.end();
    await stickerRun;

    for (const send of [false, true]) {
      historyRequests = [];
      const completed = Promise.withResolvers();
      const before = sendCalls;
      let turns = 0;
      const quoteRun = startOneBot({
        ...options, send, autonomousMedia: false,
        generate: async ({ message, conversationTools }) => {
          turns++;
          assert.match(JSON.parse(message).quotedMessage, /引用上下文来自同一私聊/);
          assert.equal(conversationTools.canReadQuote, false);
          assert.equal(conversationTools.canReadHistory, false);
          assert.equal(conversationTools.canManage, false);
          assert.deepEqual(conversationTools.stickers, []);
          return { action: 'speak', text: '引用已预载。' };
        },
        onEvent: (event) => {
          if (event.type === (send ? 'textVerified' : 'preview')) completed.resolve();
          if (event.type === 'error') completed.reject(new Error(event.message));
        },
      });
      quoteRun.catch(completed.reject);
      const timer = setTimeout(() => completed.reject(new Error('Quote preload did not complete')), 2500);
      try { await completed.promise; }
      finally { clearTimeout(timer); }
      assert.equal(turns, 1);
      assert.deepEqual(historyRequests.map(({ path }) => path), ['/get_msg', '/get_friend_msg_history']);
      assert.equal(sendCalls, before + Number(send));
      connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
      connection.end();
      await quoteRun;
    }

    const textCases = [
      { name: 'text readback HTTP failure remains accepted', readback: 'failure' },
      { name: 'mismatched group target remains accepted', group: true, readback: 'mismatch' },
      { name: 'matching group readback verifies the text', group: true, verified: true },
      { name: 'missing numeric receipt is accepted without readback', noReceipt: true },
      { name: 'OneBot must accept the send before emitting a delivery event', rejected: true },
    ];
    for (const [index, testCase] of textCases.entries()) {
      await t.test(testCase.name, async () => {
        textDelivery = testCase;
        incomingEvent = sampleEvent('text delivery fixture', 20 + index);
        const kind = testCase.group ? 'group' : 'private';
        const contact = testCase.group ? '10004' : '10002';
        if (testCase.group) {
          incomingEvent.message_type = 'group';
          incomingEvent.group_id = Number(contact);
          incomingEvent.message.unshift({ type: 'at', data: { qq: '10001' } });
        }
        const received = [];
        const completed = Promise.withResolvers();
        const before = sendCalls, readbacksBefore = deliveryReadbacks.length;
        const run = startOneBot({ ...options, groups: ['10004'], generate: async () => 'text reply',
          onEvent: (event) => {
            if (event.type !== 'connected') received.push(event);
            if (['textVerified', 'textUnverified', 'error'].includes(event.type)) completed.resolve();
          },
        });
        run.catch(completed.reject);
        const timer = setTimeout(() => completed.reject(new Error('Missing text delivery outcome')), 2_500);
        try { await completed.promise; }
        finally {
          clearTimeout(timer);
          connection.write(Buffer.from([0x88, 2, 0x03, 0xe8]));
          connection.end();
          await run;
        }
        assert.equal(sendCalls, before + 1, 'the bridge must send text at most once');
        assert.deepEqual(deliveryReadbacks.slice(readbacksBefore), testCase.noReceipt || testCase.rejected ? [] : [{ message_id: 42 }]);
        if (testCase.rejected) {
          assert.ok(received.length > 0);
          assert.ok(received.every(({ type, message }) => type === 'error' && /OneBot send_private_msg 失败/.test(message)));
        } else {
          const receipt = testCase.noReceipt ? {} : { messageId: 42 };
          assert.deepEqual(received, [
            { type: 'sent', kind, contact, format: 'text', deliveryStatus: 'accepted', ...receipt },
            { type: testCase.verified ? 'textVerified' : 'textUnverified', kind, contact,
              deliveryStatus: testCase.verified ? 'verified' : 'accepted', ...receipt },
          ]);
        }
      });
    }

    await t.test('disconnect during text readback drops the interrupted turn without retrying', async () => {
      const started = Promise.withResolvers();
      textDelivery = { readback: 'pending', started };
      incomingEvent = sampleEvent('disconnect during text readback', 80);
      const events = [], before = sendCalls;
      const run = startOneBot({ ...options, generate: async () => 'fixture reply', onEvent: ({ type }) => events.push(type) });
      run.catch(started.reject);
      let readback;
      try {
        readback = await started.promise;
        connection.destroy();
        await assert.rejects(run, /OneBot WebSocket (已断开|连接失败)/);
        const rows = await readMemory('lin', 'qq-10002');
        assert.ok(rows.every(({ incoming }) => incoming !== 'disconnect during text readback'));
        assert.deepEqual(events, ['connected', 'sent']);
        assert.equal(sendCalls, before + 1);
      } finally {
        readback?.destroy();
        connection?.destroy();
        textDelivery = {};
        await run.catch(() => {});
      }
    });

    await t.test('abrupt OneBot disconnect aborts an in-flight generation without delivery or handler errors', async () => {
      const started = Promise.withResolvers();
      const cleanup = new AbortController();
      const events = [];
      const before = sendCalls;
      incomingEvent = sampleEvent('disconnect during generation', 13);
      const run = startOneBot({ ...options,
        generate: async ({ signal }) => {
          started.resolve(signal);
          const workSignal = signal ? AbortSignal.any([signal, cleanup.signal]) : cleanup.signal;
          await delay(30_000, undefined, { signal: workSignal });
          return 'late reply';
        },
        onEvent: ({ type }) => events.push(type),
      });
      run.catch(started.reject);
      try {
        const signal = await started.promise;
        assert.ok(signal instanceof AbortSignal, 'in-flight generation must receive an AbortSignal');
        assert.equal(signal.aborted, false);
        const start = performance.now();
        connection.destroy();
        await assert.rejects(Promise.race([
          run,
          delay(1000, undefined, { signal: cleanup.signal }).then(() => assert.fail('disconnect exceeded 1000 ms')),
        ]), /OneBot WebSocket (已断开|连接失败)/);
        assert.ok(performance.now() - start < 1000);
        assert.equal(signal.aborted, true);
        assert.equal(signal.reason.name, 'AbortError');
        assert.deepEqual(events, ['connected']);
        assert.equal(sendCalls, before);
      } finally {
        connection?.destroy();
        cleanup.abort();
        await run.catch(() => {});
      }
    });
  } finally {
    connection?.destroy();
    server.close();
    delete process.env.SURFCORE_DATA_DIR;
    if (dirname(resolve(data)) === resolve(tmpdir())) await rm(data, { recursive: true, force: true });
  }
});
