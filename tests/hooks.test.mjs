import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import {
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop,
  identityMessage,
  runHookCommand
} from '../lib/hooks.mjs';
import { enqueueInbox, readSession } from '../lib/store.mjs';

test('SessionStart registers the conversation and injects an identity system message', async (t) => {
  const id = uuid(1);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: '接入测试', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })]
  });
  const out = await handleSessionStart(
    { conversationId: id, cwd: '/w/proj-a', workspacePaths: ['/w/proj-a'], modelName: 'auto', hookEventName: 'SessionStart' },
    fx.dataDir,
    { env: fx.env }
  );
  assert.equal(out.injectSteps.length, 1);
  const text = out.injectSteps[0].systemMessage.systemMessage;
  assert.ok(text.startsWith('[agy-intercom]'));
  assert.ok(text.includes(`session_id="${id.slice(0, 8)}"`));
  assert.ok(text.includes('接入测试'));
  assert.ok(text.includes('proj-a'));
  assert.ok(text.includes('/w/proj-a'));
  assert.ok(!('additionalContext' in out));

  const record = readSession(fx.dataDir, id);
  assert.equal(record.title, '接入测试');
  assert.equal(record.cwd, '/w/proj-a');
  assert.equal(record.projectName, 'proj-a');
  assert.equal(record.model, 'auto');
  assert.equal(record.statusHint, 'working');
});

test('PreToolUse auto-fills session_id for intercom tools only when missing', () => {
  const id = uuid(1);
  const payload = { conversationId: id, toolCall: { name: 'intercom_claim', args: { resource: 'build:x' } } };
  const out = handlePreToolUse(payload, '/unused');
  assert.deepEqual(out, { decision: 'allow', overwrite: { session_id: id } });

  assert.deepEqual(
    handlePreToolUse({ conversationId: id, toolCall: { name: 'intercom_feedback', args: {} } }, '/unused'),
    { decision: 'allow', overwrite: { session_id: id } }
  );
  assert.deepEqual(
    handlePreToolUse({ conversationId: id, toolCall: { name: 'agy-intercom_intercom_list', args: {} } }, '/unused'),
    { decision: 'allow', overwrite: { session_id: id } }
  );
  assert.deepEqual(
    handlePreToolUse({ conversationId: id, toolCall: { name: 'mcp__srv__intercom_send', args: {} } }, '/unused'),
    { decision: 'allow', overwrite: { session_id: id } }
  );
  assert.deepEqual(
    handlePreToolUse({ conversationId: id, toolCall: { name: 'intercom_send', args: { session_id: 'keep' } } }, '/unused'),
    {}
  );
  assert.deepEqual(handlePreToolUse({ conversationId: id, toolCall: { name: 'run_command', args: {} } }, '/unused'), {});
  assert.deepEqual(handlePreToolUse({ conversationId: id, toolCall: { name: 'mcp_tool', args: {} } }, '/unused'), {});
  assert.deepEqual(handlePreToolUse({ conversationId: id, toolCall: { name: 'intercom_unknown', args: {} } }, '/unused'), {});
  assert.deepEqual(handlePreToolUse({ conversationId: '', toolCall: { name: 'intercom_list', args: {} } }, '/unused'), {});
});

test('PreInvocation registers an unseen conversation and injects identity once', async (t) => {
  const id = uuid(2);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: '中途启用', cwd: '/w/proj-a', projectKey: 'org/proj-a' })]
  });
  const out = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  assert.equal(out.injectSteps.length, 1);
  assert.ok(out.injectSteps[0].systemMessage.systemMessage.includes('中途启用'));
  const second = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  assert.deepEqual(second, {});
});

test('PreInvocation injects pending inbox with ask reply hint and clears it', async (t) => {
  const id = uuid(3);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: '收件方', cwd: '/w/proj-a', projectKey: 'org/proj-a' })]
  });
  await handleSessionStart({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  enqueueInbox(fx.dataDir, id, {
    id: 'msg_1',
    kind: 'ask',
    askId: 'ask_abc',
    from: uuid(9),
    fromShort: '0009aaaa',
    fromTitle: '提问方',
    body: '能并行编译吗？',
    createdAt: new Date().toISOString()
  });
  const out = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  const text = out.injectSteps[0].systemMessage.systemMessage;
  assert.ok(text.includes('ask_abc'));
  assert.ok(text.includes('能并行编译吗？'));
  assert.ok(text.includes(id.slice(0, 8)));
  assert.ok(text.includes('intercom_reply'));
  const again = await handlePreInvocation({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  assert.deepEqual(again, {});
});

test('Stop marks the session idle and continues when messages are pending', async (t) => {
  const id = uuid(4);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: '停止测试', cwd: '/w/proj-a', projectKey: 'org/proj-a' })]
  });
  await handleSessionStart({ conversationId: id, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  const stopped = handleStop({ conversationId: id }, fx.dataDir, { env: fx.env });
  assert.deepEqual(stopped, {});
  assert.equal(readSession(fx.dataDir, id).statusHint, 'idle');

  enqueueInbox(fx.dataDir, id, { id: 'm2', kind: 'message', from: uuid(8), fromShort: '0008aaaa', body: '稍后处理', createdAt: new Date().toISOString() });
  const cont = handleStop({ conversationId: id }, fx.dataDir, { env: fx.env });
  assert.equal(cont.decision, 'continue');
  assert.ok(cont.reason.includes('稍后处理'));
});

test('runHookCommand writes strict JSON to stdout for valid stdin', async () => {
  const id = uuid(5);
  const dir = `/tmp/agy-intercom-hook-test-${process.pid}`;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let written = '';
  stdout.on('data', (chunk) => {
    written += chunk.toString();
  });
  const pending = runHookCommand('pre-tool-use', {
    stdin,
    stdout,
    dir,
    env: { ...process.env, AGY_INTERCOM_DATA_DIR: dir }
  });
  stdin.end(JSON.stringify({ conversationId: id, toolCall: { name: 'intercom_list', args: {} } }));
  await pending;
  assert.deepEqual(JSON.parse(written), { decision: 'allow', overwrite: { session_id: id } });
});

test('identityMessage tolerates missing title/cwd', () => {
  const text = identityMessage({ id: uuid(6), title: '', cwd: '', projectName: '' }, { env: { AGY_INTERCOM_LOCALE: 'en' } });
  assert.ok(text.includes('Untitled session'));
  assert.ok(text.includes(uuid(6).slice(0, 8)));
});
