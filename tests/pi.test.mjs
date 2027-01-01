import test from 'node:test';
import assert from 'node:assert/strict';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import { createFakePiBroker, waitFor } from './fake-pi-broker.mjs';
import { askPeer, listSessionsView, registerFromHook, replyToAsk, sendToPeer } from '../lib/service.mjs';
import { isAgyWakeEligible, isExternalPiSession, maybeStartPiBridge, piBridgePidFile } from '../lib/pi-adapter.mjs';
import { isProcessAlive } from '../lib/util.mjs';
import { createPiBridgeRuntime, handleInboundPiMessage } from '../lib/pi-bridge-runtime.mjs';
import { peekInbox, readAsk, touchSession } from '../lib/store.mjs';
import { existsSync } from 'node:fs';

function piEnv(fx, broker, extra = {}) {
  return {
    ...fx.env,
    AGY_INTERCOM_PI: 'on',
    AGY_INTERCOM_PI_BROKER_SOCKET: broker.socketPath,
    AGY_INTERCOM_PI_AUTOSTART: 'off',
    ...extra
  };
}

test('intercom_list includes Pi peers, grouped by scope', async (t) => {
  const selfId = uuid(1);
  const otherId = uuid(2);
  const samePeerId = uuid(91);
  const otherPeerId = uuid(92);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Self', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: otherId, title: 'AGY Other', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'IDLE' })
    ]
  });
  const broker = await createFakePiBroker(t);
  await broker.connectPeer({ id: samePeerId, name: 'pi-same', cwd: '/w/proj-a' });
  await broker.connectPeer({ id: otherPeerId, name: 'pi-other', cwd: '/w/proj-b' });
  const env = piEnv(fx, broker);
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env });

  const scoped = await listSessionsView(fx.dataDir, {
    sessionId: selfId.slice(0, 8),
    scope: 'project',
    includeAll: true,
    env
  });
  assert.equal(scoped.ok, true);
  assert.equal(scoped.scope, 'project');
  assert.equal(scoped.counts.pi_peers, 2);
  assert.ok(scoped.groups.same_cwd.some((v) => v.title === 'pi-same' && v.runtime === 'pi'));
  const projectVisible = JSON.stringify(scoped.groups);
  assert.ok(!projectVisible.includes('pi-other'));

  const all = await listSessionsView(fx.dataDir, {
    sessionId: selfId.slice(0, 8),
    scope: 'all',
    includeAll: true,
    env
  });
  assert.equal(all.ok, true);
  assert.ok(JSON.stringify(all.groups).includes('pi-other'));
  const allPi = [
    ...all.groups.same_cwd,
    ...all.groups.same_project_other_cwd,
    ...all.groups.other_projects.flatMap((g) => g.sessions)
  ].filter((v) => v.runtime === 'pi');
  assert.equal(allPi.length, 2);
  assert.ok(allPi.every((v) => v.ref.startsWith('pi:')));
});

test('AGY can send to and ask Pi peers, with name fallback and reply correlation', async (t) => {
  const selfId = uuid(1);
  const peerId = uuid(93);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Sender', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })
    ]
  });
  const broker = await createFakePiBroker(t);
  const peer = await broker.connectPeer({ id: peerId, name: 'pi-worker', status: 'thinking', cwd: '/w/proj-a' });
  const env = piEnv(fx, broker);
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env });
  const received = [];
  peer.on('message', (from, message) => {
    received.push({ from, message });
    if (message.expectsReply) {
      void peer.send(from.id, { text: 'pi answer', replyTo: message.id });
    }
  });

  const sent = await sendToPeer(fx.dataDir, {
    fromSessionId: selfId.slice(0, 8),
    to: `pi:${peerId.slice(0, 8)}`,
    message: 'hello pi explicit',
    env
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.runtime, 'pi');
  assert.equal(sent.delivered, 'pi');
  assert.equal(sent.to.ref, `pi:${peerId.slice(0, 8)}`);
  await waitFor(() => received.length === 1);
  assert.ok(received[0].message.content.text.includes('[agy-intercom:message'));
  assert.ok(received[0].message.content.text.includes('hello pi explicit'));

  const viaName = await sendToPeer(fx.dataDir, {
    fromSessionId: selfId.slice(0, 8),
    to: 'pi-worker',
    message: 'hello pi by name',
    env
  });
  assert.equal(viaName.ok, true, JSON.stringify(viaName));
  await waitFor(() => received.length === 2);
  assert.ok(received[1].message.content.text.includes('hello pi by name'));

  const asked = await askPeer(fx.dataDir, {
    fromSessionId: selfId.slice(0, 8),
    to: `pi:${peerId.slice(0, 8)}`,
    question: 'can Pi answer?',
    timeoutSec: 2,
    env
  });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.answered, true);
  assert.equal(asked.runtime, 'pi');
  assert.equal(asked.reply, 'pi answer');
  await waitFor(() => received.length === 3);
  assert.equal(received[2].message.expectsReply, true);
  assert.ok(received[2].message.content.text.includes('can Pi answer?'));
});

test('AGY to Pi returns pi_unavailable when the broker socket is missing', async (t) => {
  const selfId = uuid(1);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Sender', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })
    ]
  });
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env: fx.env });
  const env = {
    ...fx.env,
    AGY_INTERCOM_PI: 'on',
    AGY_INTERCOM_PI_BROKER_SOCKET: '/tmp/agy-intercom-no-such-pi-broker.sock',
    AGY_INTERCOM_PI_AUTOSTART: 'off'
  };
  const sent = await sendToPeer(fx.dataDir, {
    fromSessionId: selfId.slice(0, 8),
    to: 'pi:whatever',
    message: 'hello',
    env
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.error.code, 'pi_unavailable');
});

test('AGY wake eligibility: active or recently stopped only, configurable window', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  assert.equal(isAgyWakeEligible({ record: {}, conv: { status: 'RUNNING' }, now, windowMs: 60_000 }).eligible, true);
  assert.equal(isAgyWakeEligible({ record: {}, conv: { status: 'RUNNING' }, now, windowMs: 60_000 }).reason, 'active');

  const recent = isAgyWakeEligible({
    record: { lastStopAt: new Date(now - 30_000).toISOString() },
    conv: { status: 'IDLE' },
    now,
    windowMs: 60_000
  });
  assert.equal(recent.eligible, true);
  assert.equal(recent.reason, 'recently_stopped');

  const old = isAgyWakeEligible({
    record: { lastStopAt: new Date(now - 120_000).toISOString() },
    conv: { status: 'IDLE' },
    now,
    windowMs: 60_000
  });
  assert.equal(old.eligible, false);
  assert.equal(old.reason, 'stopped_too_long_ago');

  const activeOnly = isAgyWakeEligible({
    record: { lastStopAt: new Date(now - 10_000).toISOString() },
    conv: { status: 'IDLE' },
    now,
    windowMs: 0
  });
  assert.equal(activeOnly.eligible, false);

  const activeHint = isAgyWakeEligible({
    record: { statusHint: 'working', lastSeenAt: new Date(now - 5_000).toISOString() },
    conv: { status: 'IDLE' },
    now,
    windowMs: 60_000
  });
  assert.equal(activeHint.eligible, true);
  assert.equal(activeHint.reason, 'active_hint');

  const offline = isAgyWakeEligible({ record: {}, conv: null, now, windowMs: 60_000 });
  assert.equal(offline.eligible, false);
  assert.equal(offline.reason, 'offline');
});

test('Pi to AGY: native wake for active sessions, inbox fallback for stale ones', async (t) => {
  const selfId = uuid(1);
  const staleId = uuid(2);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Active', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: staleId, title: 'AGY Stale', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'IDLE' })
    ]
  });
  const broker = await createFakePiBroker(t);
  const env = piEnv(fx, broker);
  const from = { id: uuid(94), name: 'pi-sender' };

  const active = await handleInboundPiMessage({
    dir: fx.dataDir,
    env,
    agyId: selfId,
    record: { id: selfId, title: 'AGY Active', cwd: '/w/proj-a' },
    conv: { id: selfId, status: 'RUNNING', hubPort: fx.port },
    from,
    message: { id: 'pi-m-active', timestamp: Date.now(), expectsReply: false, content: { text: 'wake active agy' } }
  });
  assert.equal(active.delivered, 'native');
  assert.equal(active.eligible, true);
  assert.equal(peekInbox(fx.dataDir, selfId).length, 0);
  const log = fx.readLog();
  assert.ok(log.includes(`ARG=${selfId}`));
  assert.ok(log.includes('wake active agy'));

  const now = Date.now();
  const stale = await handleInboundPiMessage({
    dir: fx.dataDir,
    env,
    agyId: staleId,
    record: { id: staleId, title: 'AGY Stale', cwd: '/w/proj-a', lastStopAt: new Date(now - 120_000).toISOString() },
    conv: { id: staleId, status: 'IDLE', hubPort: fx.port },
    from,
    message: { id: 'pi-m-stale', timestamp: now, expectsReply: false, content: { text: 'do not wake stale agy' } }
  });
  assert.equal(stale.delivered, 'inbox');
  assert.equal(stale.eligible, false);
  assert.ok(!fx.readLog().includes(`ARG=${staleId}`));
  const inbox = peekInbox(fx.dataDir, staleId);
  assert.equal(inbox.length, 1);
  assert.ok(inbox[0].body.includes('do not wake stale agy'));
  assert.equal(inbox[0].fromShort, `pi:${from.id.slice(0, 8)}`);

  const recentId = uuid(3);
  const recent = await handleInboundPiMessage({
    dir: fx.dataDir,
    env: { ...env, AGY_INTERCOM_PI_WAKE_WINDOW_SEC: '60' },
    agyId: recentId,
    record: { id: recentId, title: 'AGY Recent', cwd: '/w/proj-a', lastStopAt: new Date(now - 20_000).toISOString() },
    conv: { id: recentId, status: 'IDLE', hubPort: fx.port },
    from,
    message: { id: 'pi-m-recent', timestamp: now, expectsReply: false, content: { text: 'recently stopped agy' } }
  });
  assert.equal(recent.delivered, 'native');
  assert.equal(recent.reason, 'recently_stopped');
  assert.ok(fx.readLog().includes(`ARG=${recentId}`));
});

test('Pi ask reaches AGY inbox, and intercom_reply resolves it back to Pi', async (t) => {
  const selfId = uuid(1);
  const peerId = uuid(95);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Receiver', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })
    ]
  });
  const broker = await createFakePiBroker(t);
  const peer = await broker.connectPeer({ id: peerId, name: 'pi-asker', status: 'tool:intercom', cwd: '/w/proj-a' });
  const env = piEnv(fx, broker);
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env });
  const staleStop = new Date(Date.now() - 120_000).toISOString();
  touchSession(fx.dataDir, selfId, { statusHint: 'idle', lastStopAt: staleStop }, { now: Date.now() });

  const incoming = await handleInboundPiMessage({
    dir: fx.dataDir,
    env,
    agyId: selfId,
    record: null,
    conv: { id: selfId, status: 'IDLE', hubPort: fx.port },
    from: { id: peerId, name: 'pi-asker' },
    message: { id: 'pi-ask-1', timestamp: Date.now(), expectsReply: true, content: { text: 'can AGY confirm?' } }
  });
  assert.equal(incoming.delivered, 'inbox');
  assert.ok(incoming.askId);
  const ask = readAsk(fx.dataDir, incoming.askId);
  assert.equal(ask.transport, 'pi');
  assert.equal(ask.piMessageId, 'pi-ask-1');
  assert.equal(ask.piFromId, peerId);
  const inbox = peekInbox(fx.dataDir, selfId);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'ask');
  assert.equal(inbox[0].askId, incoming.askId);

  const received = [];
  peer.on('message', (from, message) => received.push({ from, message }));
  const replied = await replyToAsk(fx.dataDir, {
    fromSessionId: selfId.slice(0, 8),
    askId: incoming.askId,
    message: 'confirmed by agy',
    env
  });
  assert.equal(replied.ok, true, JSON.stringify(replied));
  assert.equal(replied.delivered, 'pi');
  assert.equal(replied.runtime, 'pi');
  await waitFor(() => received.length === 1);
  assert.equal(received[0].message.replyTo, 'pi-ask-1');
  assert.equal(received[0].message.content.text, 'confirmed by agy');
});

test('bridge runtime registers only active/recent AGY sessions and wakes them from Pi', async (t) => {
  const selfId = uuid(1);
  const idleId = uuid(2);
  const peerId = uuid(96);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Active Bridge', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: idleId, title: 'AGY Idle Bridge', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'IDLE' })
    ]
  });
  const broker = await createFakePiBroker(t);
  const peer = await broker.connectPeer({ id: peerId, name: 'pi-caller', cwd: '/w/proj-a' });
  const env = piEnv(fx, broker);
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env });
  await registerFromHook(fx.dataDir, { conversationId: idleId, cwd: '/w/proj-a' }, { env });
  const runtime = createPiBridgeRuntime({ dir: fx.dataDir, env });
  t.after(async () => {
    await runtime.disconnectAll().catch(() => {});
  });

  touchSession(fx.dataDir, idleId, { statusHint: 'idle', lastStopAt: new Date(Date.now() - 120_000).toISOString() }, { now: Date.now() });
  const synced = await runtime.syncOnce(Date.now());
  assert.equal(synced.socketMissing, false);
  assert.equal(synced.eligible, 1);
  assert.equal(synced.connections, 1);
  assert.ok(broker.sessions.has(`agy:${selfId}`));
  assert.ok(!broker.sessions.has(`agy:${idleId}`));
  const bridgeSession = broker.sessions.get(`agy:${selfId}`).info;
  assert.equal(bridgeSession.name, `agy:${selfId.slice(0, 8)}`);
  assert.equal(bridgeSession.model, 'antigravity');
  assert.equal(bridgeSession.status, 'running');

  const sent = await peer.send(`agy:${selfId}`, { text: 'hello from Pi bridge', expectsReply: false });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await waitFor(() => fx.readLog().includes('hello from Pi bridge'));
  assert.ok(fx.readLog().includes(`ARG=${selfId}`));
  assert.ok(fx.readLog().includes(`Pi intercom - pi:${peerId.slice(0, 8)}`));

  // Session stops; after the recent wake window it must be unregistered from Pi.
  const stoppedAt = Date.now() - 120_000;
  fx.state.conversations.find((c) => c.id === selfId).status = 'IDLE';
  touchSession(fx.dataDir, selfId, { statusHint: 'idle', lastStopAt: new Date(stoppedAt).toISOString() }, { now: stoppedAt });
  // A message can race the next bridge poll. The previous RUNNING snapshot cannot authorize wake.
  const raced = await peer.send(`agy:${selfId}`, { text: 'after stop', expectsReply: false });
  assert.equal(raced.ok, true);
  await waitFor(() => peekInbox(fx.dataDir, selfId).some(m => m.body === 'after stop'));
  assert.ok(!fx.readLog().includes('after stop'));
  const afterStop = await runtime.syncOnce(Date.now());
  assert.equal(afterStop.eligible, 0);
  assert.equal(afterStop.connections, 0);
  assert.ok(!runtime.connections.has(selfId));
  await waitFor(() => !broker.sessions.has(`agy:${selfId}`));
});

test('hooks spawn path: maybeStartPiBridge runs a daemon that registers and later exits', async (t) => {
  const selfId = uuid(1);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: 'AGY Daemon', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })
    ]
  });
  const broker = await createFakePiBroker(t);
  const env = piEnv(fx, broker, {
    AGY_INTERCOM_PI_AUTOSTART: 'on',
    AGY_INTERCOM_PI_POLL_MS: '100'
  });
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env });
  let pid = null;
  t.after(() => {
    if (pid && isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  });
  const started = maybeStartPiBridge({ dir: fx.dataDir, env });
  assert.equal(started.started, true, JSON.stringify(started));
  pid = started.pid;
  await waitFor(() => broker.sessions.has(`agy:${selfId}`));
  assert.ok(existsSync(piBridgePidFile(fx.dataDir)));

  fx.state.conversations.find((c) => c.id === selfId).status = 'IDLE';
  const stoppedAt = Date.now() - 120_000;
  touchSession(fx.dataDir, selfId, { statusHint: 'idle', lastStopAt: new Date(stoppedAt).toISOString() }, { now: stoppedAt });
  await waitFor(() => !broker.sessions.has(`agy:${selfId}`) && !isProcessAlive(pid), { timeoutMs: 4000 });
  await waitFor(() => !existsSync(piBridgePidFile(fx.dataDir)));
});


test('Pi peer filtering excludes adapter/bridge sessions but keeps user titles starting with agy-', () => {
  assert.equal(isExternalPiSession({ id: 'uuid-1', model: 'deepseek', name: 'agy-intercom 插件开发' }, 'self'), true);
  assert.equal(isExternalPiSession({ id: 'uuid-2', model: 'deepseek', name: 'agy-pi bridge help' }, 'self'), true);
  assert.equal(isExternalPiSession({ id: 'agy:uuid-3', model: 'deepseek', name: 'agy:1234abcd' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'agy:uuid-3', model: 'antigravity', name: 'whatever' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'uuid-4', model: 'deepseek', name: 'agy-probe' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'uuid-5', model: 'deepseek', name: 'agy-out:1234abcd-dead' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'uuid-6', model: 'deepseek', name: 'agy-ask:1234abcd-dead' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'uuid-7', model: 'deepseek', name: 'agy-reply:1234abcd-dead' }, 'self'), false);
  assert.equal(isExternalPiSession({ id: 'self', model: 'deepseek', name: 'me' }, 'self'), false);
});
