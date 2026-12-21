import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFixture, uuid } from './helpers.mjs';
import { registerFromHook } from '../lib/service.mjs';
import { addFeedback, feedbackFile, formatLocalTimestamp } from '../lib/feedback.mjs';

test('feedback document is created once with an English header and appends tracked entries', async (t) => {
  const id = uuid(3);
  const fx = await createFixture(t, { conversations: [] });
  await registerFromHook(fx.dataDir, { conversationId: id, cwd: '/w/proj-a' }, { env: fx.env });
  const now = new Date(2026, 11, 20, 9, 5).getTime();
  assert.equal(formatLocalTimestamp(now), '2026-12-20 09:05');

  const first = addFeedback(fx.dataDir, {
    sessionId: id.slice(0, 8),
    category: 'message_delivery',
    symptom: 'native delivery succeeded but the peer inbox is empty',
    detail: 'tool=intercom_send to=other-session\nfallback: used CLI',
    tool: 'intercom_send',
    errorCode: 'native_timeout',
    fallback: 'yes (CLI)',
    suggestion: 'add a delivery receipt',
    now
  });
  assert.equal(first.ok, true);
  assert.equal(first.file, feedbackFile(fx.dataDir));
  assert.equal(first.file, join(fx.dataDir, 'feedback.md'));
  assert.ok(first.entry.includes('[2026-12-20 09:05] [message_delivery] native delivery succeeded but the peer inbox is empty'));
  assert.ok(first.entry.includes('plugin=0.1.0'));
  assert.ok(first.entry.includes(`session=${id.slice(0, 8)}`));
  assert.ok(first.entry.includes('tool=intercom_send'));
  assert.ok(first.entry.includes('error=native_timeout'));
  assert.ok(first.entry.includes('fallback=yes (CLI)'));
  assert.ok(first.entry.includes('suggestion=add a delivery receipt'));
  assert.ok(first.entry.includes('    fallback: used CLI'));

  const second = addFeedback(fx.dataDir, { category: '', symptom: 'second entry', now: now + 60_000 });
  assert.equal(second.ok, true);
  assert.ok(second.entry.includes('[uncategorized] second entry'));
  assert.ok(second.entry.includes('fallback=unspecified'));
  assert.ok(second.entry.includes('tool=none'));
  const text = readFileSync(first.file, 'utf8');
  assert.match(text, /^# agy-intercom usage feedback/m);
  assert.equal((text.match(/^# agy-intercom usage feedback/gm) || []).length, 1);
  assert.ok(text.includes('native delivery succeeded but the peer inbox is empty'));
  assert.ok(text.includes('second entry'));
  assert.equal(text.split('\n').filter((line) => line.startsWith('- [')).length, 2);
});

test('feedback rejects an empty symptom without creating a document', async (t) => {
  const fx = await createFixture(t, { conversations: [] });
  const res = addFeedback(fx.dataDir, { category: 'tool_failure', symptom: '   ' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'empty_symptom');
  assert.equal(addFeedback(fx.dataDir, { symptom: '' }).error.code, 'empty_symptom');
  assert.equal(existsSync(feedbackFile(fx.dataDir)), false);
});
