import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFixture, uuid } from './helpers.mjs';
import { registerFromHook } from '../lib/service.mjs';
import { addFeedback, feedbackFile, formatLocalTimestamp } from '../lib/feedback.mjs';

test('feedback document is created once with a header and appends tracked entries', async (t) => {
  const id = uuid(3);
  const fx = await createFixture(t, { conversations: [] });
  await registerFromHook(fx.dataDir, { conversationId: id, cwd: '/w/proj-a', title: undefined }, { env: fx.env });
  const now = new Date(2026, 11, 20, 9, 5).getTime();
  assert.equal(formatLocalTimestamp(now), '2026-12-20 09:05');

  const first = addFeedback(fx.dataDir, {
    sessionId: id.slice(0, 8),
    category: '消息投递',
    symptom: 'native 成功但对方 hook 收件箱也为空',
    detail: 'tool=intercom_send to=其他会话\n回退：改用 CLI',
    tool: 'intercom_send',
    errorCode: 'native_timeout',
    fallback: '是（CLI）',
    suggestion: '补充投递回执',
    now
  });
  assert.equal(first.ok, true);
  assert.equal(first.file, feedbackFile(fx.dataDir));
  assert.equal(first.file, join(fx.dataDir, 'feedback.md'));
  assert.ok(first.entry.includes('[2026-12-20 09:05] [消息投递] native 成功但对方 hook 收件箱也为空'));
  assert.ok(first.entry.includes('plugin=0.1.0'));
  assert.ok(first.entry.includes(`session=${id.slice(0, 8)}`));
  assert.ok(first.entry.includes('tool=intercom_send'));
  assert.ok(first.entry.includes('error=native_timeout'));
  assert.ok(first.entry.includes('回退=是（CLI）'));
  assert.ok(first.entry.includes('建议=补充投递回执'));
  assert.ok(first.entry.includes('    回退：改用 CLI'));

  const second = addFeedback(fx.dataDir, { category: '', symptom: '第二条', now: now + 60_000 });
  assert.equal(second.ok, true);
  assert.ok(second.entry.includes('[未分类] 第二条'));
  assert.ok(second.entry.includes('回退=未说明'));
  const text = readFileSync(first.file, 'utf8');
  assert.equal((text.match(/^# agy-intercom 使用反馈/gm) || []).length, 1);
  assert.ok(text.includes('native 成功但对方 hook 收件箱也为空'));
  assert.ok(text.includes('第二条'));
  assert.equal(text.split('\n').filter((line) => line.startsWith('- [')).length, 2);
});

test('feedback rejects an empty symptom without creating a document', async (t) => {
  const fx = await createFixture(t, { conversations: [] });
  const res = addFeedback(fx.dataDir, { category: '工具故障', symptom: '   ' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'empty_symptom');
  assert.equal(addFeedback(fx.dataDir, { symptom: '' }).error.code, 'empty_symptom');
});
