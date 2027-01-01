import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { convSpec, createFixture, parseAgentApiLog, uuid } from './helpers.mjs';
import { createFakePiBroker } from './fake-pi-broker.mjs';
import { callTool } from '../lib/mcp.mjs';
import { handleStop, handlePreInvocation } from '../lib/hooks.mjs';
import { atomicWriteJson } from '../lib/paths.mjs';
import { createAsk, peekInbox, readSession } from '../lib/store.mjs';
import { sha256 } from '../lib/util.mjs';
import * as service from '../lib/service.mjs';

const from = uuid(1), old = uuid(2), waiting = uuid(3), child = uuid(4);
async function setup(t) {
  const now = Date.now();
  const ago = minutes => new Date(now - minutes * 60000).toISOString();
  const peer = (id, minutes, extra) => ({ ...convSpec({ id, title: id.slice(0, 8), cwd: '/demo', lastModified: ago(minutes) }), ...extra });
  const fx = await createFixture(t, { conversations: [
    peer(from, 0, { status: 'RUNNING' }), peer(old, 22 * 60),
    peer(waiting, 8, { notFullyIdle: true, tasks: 1 }),
    peer(child, 1, { depth: 1, parent: from, status: 'RUNNING' }),
    peer(uuid(5), 4), peer(uuid(6), 120, { notFullyIdle: true }),
    peer(uuid(7), 10, { status: 'RUNNING' })
  ] });
  const { dataDir: dir, env } = fx;
  const payload = { conversationId: old, cwd: '/demo' };
  const then = Date.parse(ago(22 * 60));
  await service.registerFromHook(dir, payload, { env, now: then });
  handleStop(payload, dir, { env, now: then });
  await service.registerFromHook(dir, { conversationId: waiting }, { env, now: Date.parse(ago(8)) });
  handleStop({ conversationId: waiting }, dir, { now: Date.parse(ago(8)) });
  const call = (tool, args = {}) => callTool('intercom_' + tool, { session_id: from, ...args }, { dir, env });
  return { ...fx, dir, now, payload, call };
}

test('default roster separates waiting work from history, fractional hours apply even to registered sessions', async t => {
  const { call } = await setup(t);
  const list = async opts => (await call('list', opts)).groups.same_cwd;
  const ids = async opts => (await list(opts)).map(v => v.id).sort();
  assert.deepEqual(await ids(), [waiting, uuid(7)]);
  assert.equal((await list()).find(v => v.id === waiting).delivery, 'inbox');
  assert.deepEqual(await ids({ recent_hours: 0 }), [uuid(7)]);
  assert.deepEqual(await ids({ recent_hours: 0.1 }), [uuid(5), uuid(7)]);
  assert.deepEqual(await ids({ recent_hours: 1 }), [waiting, uuid(5), uuid(7)]);
  assert.ok((await ids({ recent_hours: 24 })).includes(old));
  const history = await list({ include_all: true });
  assert.equal(history.find(v => v.id === old).delivery, 'confirmation_required');
  assert.equal(history.find(v => v.id === child).delivery, 'worker');
  assert.equal((await call('list', { recent_hours: -1 })).error.code, 'bad_recent_hours');
});

test('ordinary send and ask cannot wake history even by ID; late reply goes to inbox', async t => {
  const { call, readLog, dir } = await setup(t);
  const send = await call('send', { to: old, message: 'wait', wake: true, confirmed: true });
  assert.equal(send.error?.code, 'wake_confirmation_required');
  assert.equal((await call('ask', { to: old.slice(0, 8), question: '?', timeout_sec: 0 })).error.code, 'wake_confirmation_required');
  assert.equal(peekInbox(dir, old).length, 0);
  const ask = createAsk(dir, { from: old, to: from, question: '?' });
  assert.equal((await call('reply', { ask_id: ask.askId, message: 'late' })).delivered, 'inbox');
  assert.equal(peekInbox(dir, old).length, 1);
  assert.equal((await call('send', { to: waiting, message: 'use mini' })).delivered, 'inbox');
  assert.equal(peekInbox(dir, waiting).length, 1);
  assert.equal((await call('send', { to: child, message: 'test' })).error.code, 'worker_target');
  assert.equal(readLog(), '');
});

test('repeated Stop updates actual stop time, even inside the touch throttle', async t => {
  const { payload, dir, env, now } = await setup(t);
  await handlePreInvocation(payload, dir, { env, now: now - 500 });
  handleStop(payload, dir, { env, now });
  assert.equal(Date.parse(readSession(dir, old).lastStopAt), now);
});

test('wake needs full target ID and a fresh local decision per message, never falls through to another target', async t => {
  const { dir, env, call, readLog, state } = await setup(t);
  assert.equal((await call('wake', { to: old.slice(0, 8), message: 'hi', confirmed: true })).error.code, 'full_id_required');
  let decisions = 0;
  const run = decision => service.wakePeer(dir, { fromSessionId: from, to: old, message: 'resume', env }, async ({ target, body }) => {
    decisions++;
    assert.equal(target.id, old);
    assert.equal(body, 'resume');
    return decision();
  });
  assert.equal((await run(() => false)).error.code, 'wake_cancelled');
  assert.equal((await run(() => { throw new Error('no UI'); })).error.code, 'confirmation_unavailable');
  assert.equal(readLog(), '');
  assert.equal((await run(() => true)).delivered, 'native');
  assert.equal((await run(() => { state.conversations = state.conversations.filter(v => v.id !== old); return true; })).ok, false);
  assert.equal(decisions, 4);
  assert.deepEqual(parseAgentApiLog(readLog()).map(c => c.args[4]), [old]);
});

test('idle Pi heartbeat does not grant wake; consent applies only to the requested full ID', async t => {
  const { env, call, dir } = await setup(t);
  const broker = await createFakePiBroker(t);
  Object.assign(env, { AGY_INTERCOM_PI: 'on', AGY_INTERCOM_PI_BROKER_SOCKET: broker.socketPath });
  const id = uuid(93);
  await broker.connectPeer({ id, status: 'idle', name: 'idle-pi' });
  const to = 'pi:' + id;
  const normal = await call('send', { to, message: 'hello' });
  assert.equal(normal.error.code, 'wake_confirmation_required');
  assert.equal((await call('ask', { to, question: '?', timeout_sec: 0 })).error.code, 'wake_confirmation_required');
  assert.equal(broker.deliveries.length, 0);
  const sent = await service.wakePeer(dir, { fromSessionId: from, to, message: 'hello', env }, async () => true);
  assert.equal(sent.delivered, 'pi');
  assert.deepEqual(broker.deliveries.map(d => d.to), [id]);
});

test('Pi bridge session lock hides a worker without guessing or messaging its parent', async t => {
  const { env, root, call, readLog } = await setup(t);
  const broker = await createFakePiBroker(t);
  Object.assign(env, { AGY_INTERCOM_PI: 'on', AGY_INTERCOM_PI_BROKER_SOCKET: broker.socketPath, AGY_PI_BRIDGE_STATE_DIR: root });
  const id = uuid(92);
  await broker.connectPeer({ id, status: 'thinking', cwd: '/demo', name: 'worker' });
  atomicWriteJson(join(root, `session-${sha256(id)}`), { pid: process.pid, runId: uuid(20) });
  assert.equal((await call('list')).counts.pi_peers, 0);
  const all = await call('list', { include_all: true });
  assert.equal(all.groups.same_cwd.find(v => v.id === id).delivery, 'worker');
  assert.equal((await call('send', { to: 'pi:' + id, message: 'test' })).error.code, 'worker_target');
  assert.equal((await call('ask', { to: 'worker', question: '?', timeout_sec: 1 })).error.code, 'worker_target');
  assert.equal(readLog(), '');
  assert.equal(broker.deliveries.length, 0);
});
