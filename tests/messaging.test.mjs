import test from 'node:test';
import assert from 'node:assert/strict';
import { convSpec, createFixture, parseAgentApiLog, uuid } from './helpers.mjs';
import { askPeer, registerFromHook, replyToAsk, sendToPeer } from '../lib/service.mjs';
import { handlePreInvocation, handleStop } from '../lib/hooks.mjs';
import { drainInbox, peekInbox, readAsk, readReply } from '../lib/store.mjs';

async function setup(t, opts = {}) {
  const a = uuid(1);
  const b = uuid(2);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: a, title: '会话甲', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: b, title: '会话乙', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'IDLE' }),
      convSpec({ id: uuid(3), title: '无关会话', cwd: '/w/proj-c', projectKey: 'org/proj-c', status: 'IDLE' })
    ],
    agentapiFail: opts.agentapiFail
  });
  for (const id of [a, b]) {
    await registerFromHook(fx.dataDir, { conversationId: id, cwd: id === a ? '/w/proj-a' : '/w/proj-b' }, { env: fx.env });
  }
  return { fx, a, b };
}

test('send delivers through agentapi with framed sender header and recipient id', async (t) => {
  const { fx, a, b } = await setup(t);
  const result = await sendToPeer(fx.dataDir, { fromSessionId: a, to: b.slice(0, 8), message: '请先别改 HomeScreen', env: fx.env });
  assert.equal(result.ok, true);
  assert.equal(result.delivered, 'native');
  assert.equal(result.queued, false);
  assert.equal(result.to.ref, b.slice(0, 8));
  const calls = parseAgentApiLog(fx.readLog());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].addr, `127.0.0.1:${fx.port}`);
  assert.equal(calls[0].args[0], 'agentapi');
  assert.equal(calls[0].args[1], 'send-message');
  assert.ok(calls[0].args.some((x) => x.startsWith('--title=Intercom')));
  assert.equal(calls[0].args[3], '--');
  assert.equal(calls[0].args[4], b);
  const body = calls[0].args[5];
  assert.match(body, new RegExp(`^\\[agy-intercom:message from ${a.slice(0, 8)} "会话甲"\\]\\n`));
  assert.ok(body.includes('请先别改 HomeScreen'));
  assert.equal(peekInbox(fx.dataDir, b).length, 0);
});

test('send can target a unique title substring and rejects ambiguous/self targets', async (t) => {
  const { fx, a, b } = await setup(t);
  const byTitle = await sendToPeer(fx.dataDir, { fromSessionId: a, to: '会话乙', message: 'hi', env: fx.env });
  assert.equal(byTitle.ok, true);
  assert.equal(byTitle.to.ref, b.slice(0, 8));

  const self = await sendToPeer(fx.dataDir, { fromSessionId: a, to: a, message: 'hi', env: fx.env });
  assert.equal(self.error.code, 'self_send');

  const missing = await sendToPeer(fx.dataDir, { fromSessionId: a, to: '不存在的标题', message: 'hi', env: fx.env });
  assert.equal(missing.error.code, 'target_not_found');
});

test('when native delivery fails the message is queued and injected by the recipient hook', async (t) => {
  const { fx, a, b } = await setup(t);
  const failingEnv = { ...fx.env, AGY_INTERCOM_TEST_FAIL: '1' };
  const result = await sendToPeer(fx.dataDir, { fromSessionId: a, to: b, message: '离线也要收到', env: failingEnv });
  assert.equal(result.ok, true);
  assert.equal(result.delivered, 'inbox');
  assert.equal(result.queued, true);
  assert.equal(result.nativeError.code, 'agentapi-failed');
  assert.equal(peekInbox(fx.dataDir, b).length, 1);

  const out = await handlePreInvocation({ conversationId: b, cwd: '/w/proj-b' }, fx.dataDir, { env: fx.env });
  assert.equal(out.injectSteps.length, 1);
  const injected = out.injectSteps[0].systemMessage.systemMessage;
  assert.ok(injected.includes('You have 1 message from other sessions'));
  assert.ok(injected.includes('离线也要收到'));
  assert.ok(injected.includes(a.slice(0, 8)));
  assert.equal(peekInbox(fx.dataDir, b).length, 0);

  const second = await handlePreInvocation({ conversationId: b, cwd: '/w/proj-b' }, fx.dataDir, { env: fx.env });
  assert.deepEqual(second, {});
});

test('Stop hook continues the turn when inbox messages are pending', async (t) => {
  const { fx, a, b } = await setup(t);
  const failingEnv = { ...fx.env, AGY_INTERCOM_TEST_FAIL: '1' };
  await sendToPeer(fx.dataDir, { fromSessionId: a, to: b, message: 'stop 前处理我', env: failingEnv });
  const out = handleStop({ conversationId: b }, fx.dataDir);
  assert.equal(out.decision, 'continue');
  assert.ok(out.reason.includes('stop 前处理我'));
  assert.equal(peekInbox(fx.dataDir, b).length, 0);
  const again = handleStop({ conversationId: b }, fx.dataDir);
  assert.deepEqual(again, {});
});

test('ask and reply resolve the pending ask and deliver the answer', async (t) => {
  const { fx, a, b } = await setup(t);
  const askPromise = askPeer(fx.dataDir, { fromSessionId: a, to: b, question: '可以开始构建吗？', timeoutSec: 2, env: fx.env });
  await new Promise((r) => setTimeout(r, 100));
  const asksDir = await import('node:fs').then((fs) => fs.readdirSync(`${fx.dataDir}/asks`));
  assert.equal(asksDir.length, 1);
  const askId = asksDir[0].replace('.json', '');
  const askRecord = readAsk(fx.dataDir, askId);
  assert.equal(askRecord.to, b);
  assert.match(parseAgentApiLog(fx.readLog())[0].args[5], /\[agy-intercom:ask from/);
  assert.ok(parseAgentApiLog(fx.readLog())[0].args[5].includes(`askId=${askId}`));

  const wrong = await replyToAsk(fx.dataDir, { fromSessionId: uuid(3), askId, message: '不该答', env: fx.env });
  assert.equal(wrong.error.code, 'not_addressee');

  const reply = await replyToAsk(fx.dataDir, { fromSessionId: b, askId, message: '可以，我已释放构建锁', env: fx.env });
  assert.equal(reply.ok, true);
  assert.equal(reply.delivered, 'native');
  assert.equal(readReply(fx.dataDir, askId).message, '可以，我已释放构建锁');

  const asked = await askPromise;
  assert.equal(asked.ok, true);
  assert.equal(asked.answered, true);
  assert.equal(asked.askId, askId);
  assert.equal(asked.reply, '可以，我已释放构建锁');
  assert.equal(asked.from.ref, b.slice(0, 8));

  const dup = await replyToAsk(fx.dataDir, { fromSessionId: b, askId, message: '第二次', env: fx.env });
  assert.equal(dup.alreadyAnswered, true);
  assert.equal(dup.reply, '可以，我已释放构建锁');
});

test('ask timeout returns pending askId; late reply still delivers', async (t) => {
  const { fx, a, b } = await setup(t);
  const res = await askPeer(fx.dataDir, { fromSessionId: a, to: b, question: '有人吗？', timeoutSec: 0, env: fx.env });
  assert.equal(res.ok, true);
  assert.equal(res.answered, false);
  assert.ok(res.askId);
  const reply = await replyToAsk(fx.dataDir, { fromSessionId: b, askId: res.askId, message: '迟到的回答', env: fx.env });
  assert.equal(reply.ok, true);
  const calls = parseAgentApiLog(fx.readLog());
  assert.equal(calls.length, 2);
  assert.match(calls[1].args[5], new RegExp(`^\\[agy-intercom:reply from ${b.slice(0, 8)}`));
  assert.ok(calls[1].args[5].includes('迟到的回答'));
});

test('ask reply queued to inbox when the asker is not live', async (t) => {
  const { fx, a, b } = await setup(t);
  const res = await askPeer(fx.dataDir, { fromSessionId: a, to: b, question: '问个问题', timeoutSec: 0, env: fx.env });
  // Simulate the asker going offline.
  const { state } = fx;
  state.conversations = state.conversations.filter((c) => c.id !== a);
  const reply = await replyToAsk(fx.dataDir, { fromSessionId: b, askId: res.askId, message: '离线回答', env: fx.env });
  assert.equal(reply.ok, true);
  assert.equal(reply.delivered, 'inbox');
  const inbox = peekInbox(fx.dataDir, a);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'reply');
  assert.equal(inbox[0].askId, res.askId);
  drainInbox(fx.dataDir, a);
});

test('empty message is rejected', async (t) => {
  const { fx, a, b } = await setup(t);
  const res = await sendToPeer(fx.dataDir, { fromSessionId: a, to: b, message: '   ', env: fx.env });
  assert.equal(res.error.code, 'empty_message');
});
