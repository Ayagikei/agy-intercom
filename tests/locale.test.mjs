import test from 'node:test';
import assert from 'node:assert/strict';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import { detectLocale, normalizeLocale } from '../lib/locale.mjs';
import { handlePreInvocation, handleSessionStart, handleStop } from '../lib/hooks.mjs';
import { enqueueInbox } from '../lib/store.mjs';

test('normalizeLocale maps system tags to supported locales', () => {
  assert.equal(normalizeLocale('zh_CN.UTF-8'), 'zh-CN');
  assert.equal(normalizeLocale('zh-Hans-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh-TW'), 'zh-CN');
  assert.equal(normalizeLocale('en_US.UTF-8'), 'en');
  assert.equal(normalizeLocale('fr-FR'), '');
  assert.equal(normalizeLocale(''), '');
});

test('detectLocale honours explicit override, macOS language, then env and English fallback', () => {
  assert.deepEqual(
    detectLocale({ env: { AGY_INTERCOM_LOCALE: 'en', LANG: 'zh_CN.UTF-8' }, platform: 'darwin', macLanguages: ['zh-Hans-CN'] }),
    { locale: 'en', source: 'env:AGY_INTERCOM_LOCALE' }
  );
  assert.deepEqual(
    detectLocale({ env: { AGY_INTERCOM_LOCALE: 'zh_CN' }, platform: 'linux' }),
    { locale: 'zh-CN', source: 'env:AGY_INTERCOM_LOCALE' }
  );
  assert.deepEqual(
    detectLocale({ env: { AGY_INTERCOM_LOCALE: 'fr-FR' }, platform: 'linux' }),
    { locale: 'en', source: 'env:AGY_INTERCOM_LOCALE' }
  );
  assert.deepEqual(
    detectLocale({ env: { AGY_INTERCOM_LOCALE: 'auto', LANG: 'zh_CN.UTF-8' }, platform: 'linux' }),
    { locale: 'zh-CN', source: 'env:LANG' }
  );
  assert.deepEqual(
    detectLocale({ env: { LANG: 'en_US.UTF-8' }, platform: 'darwin', macLanguages: ['zh-Hans-CN', 'en-US'] }),
    { locale: 'zh-CN', source: 'macos' }
  );
  assert.deepEqual(
    detectLocale({ env: { LANG: 'zh_CN.UTF-8' }, platform: 'darwin', macLanguages: ['fr-FR'] }),
    { locale: 'zh-CN', source: 'env:LANG' }
  );
});

test('hook-injected prompts localize to English or Simplified Chinese by locale', async (t) => {
  const id = uuid(1);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: 'Locale Session', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })]
  });
  const enEnv = { ...fx.env, AGY_INTERCOM_LOCALE: 'en' };
  const zhEnv = { ...fx.env, AGY_INTERCOM_LOCALE: 'zh-CN' };

  const startEn = await handleSessionStart({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: enEnv });
  const identityEn = startEn.injectSteps[0].systemMessage.systemMessage;
  assert.ok(identityEn.includes('This session is connected to intercom'));
  assert.ok(identityEn.includes(`session_id="${id.slice(0, 8)}"`));
  assert.ok(identityEn.includes('intercom_feedback'));

  const startZh = await handleSessionStart({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: zhEnv });
  const identityZh = startZh.injectSteps[0].systemMessage.systemMessage;
  assert.ok(identityZh.includes('本会话已接入互通'));
  assert.ok(identityZh.includes(`session_id="${id.slice(0, 8)}"`));

  const ask = {
    id: 'm1',
    kind: 'ask',
    askId: 'ask_locale',
    from: uuid(2),
    fromShort: '0002aaaa',
    fromTitle: 'Peer',
    body: 'Can we compile in parallel?',
    createdAt: new Date().toISOString()
  };
  enqueueInbox(fx.dataDir, id, ask);
  const inboxEn = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: enEnv });
  const textEn = inboxEn.injectSteps[0].systemMessage.systemMessage;
  assert.ok(textEn.includes('You have 1 message from other sessions'));
  assert.ok(textEn.includes('Reply: intercom_reply({ ask_id: "ask_locale"'));

  enqueueInbox(fx.dataDir, id, ask);
  const inboxZh = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: zhEnv });
  const textZh = inboxZh.injectSteps[0].systemMessage.systemMessage;
  assert.ok(textZh.includes('你有 1 条来自其他会话的消息'));
  assert.ok(textZh.includes('回复：intercom_reply({ ask_id: "ask_locale"'));

  enqueueInbox(fx.dataDir, id, { ...ask, id: 'm2', kind: 'message', askId: '' });
  const stopZh = handleStop({ conversationId: id }, fx.dataDir, { env: zhEnv });
  assert.equal(stopZh.decision, 'continue');
  assert.ok(stopZh.reason.includes('处理完这些消息后再结束本轮。'));

  enqueueInbox(fx.dataDir, id, { ...ask, id: 'm3', kind: 'message', askId: '' });
  const stopEn = handleStop({ conversationId: id }, fx.dataDir, { env: enEnv });
  assert.equal(stopEn.decision, 'continue');
  assert.ok(stopEn.reason.includes('Process these messages before ending this turn.'));
});
