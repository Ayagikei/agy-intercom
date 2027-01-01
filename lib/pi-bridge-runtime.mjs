import { existsSync } from 'node:fs';
import { createAsk, enqueueInbox, listSessions, readSession } from './store.mjs';
import { listLiveConversations, nativeSend } from './hub.mjs';
import { PiBrokerClient } from './pi-broker.mjs';
import { getPiConfig, isAgyWakeEligible } from './pi-adapter.mjs';
import { frameMessage, newId, normalizePath, oneLine, shortId } from './util.mjs';

export function buildBridgeRegistration(agyId, record, conv, now = Date.now()) {
  const startedAt = Date.parse(record?.registeredAt || '') || now;
  return {
    sessionId: `agy:${agyId}`,
    registration: {
      name: `agy:${shortId(agyId)}`,
      cwd: normalizePath(record?.cwd || conv?.cwd || '') || '/',
      model: 'antigravity',
      pid: process.pid,
      startedAt,
      lastActivity: now,
      status: conv?.status === 'running' ? 'running' : 'idle'
    }
  };
}

/**
 * Deliver one Pi-originated message into an AGY conversation. Native wake is
 * used only when the target is active or recently stopped within the wake
 * window; otherwise the message is queued to the hook inbox without waking.
 */
export async function handleInboundPiMessage({ dir, env = process.env, agyId, record, conv, from, message, now = Date.now() } = {}) {
  if (!from || !message) return { delivered: 'ignored' };
  const text = String(message?.content?.text ?? '');
  const fromId = String(from.id || '');
  const fromShort = `pi:${fromId.slice(0, 8)}`;
  const fromTitle = oneLine(from.name || `Pi ${fromId.slice(0, 8)}`, 60);
  const currentRecord = readSession(dir, agyId) || record || { id: agyId };
  const cfg = getPiConfig(env);
  const elig = isAgyWakeEligible({ record: currentRecord, conv, now, windowMs: cfg.wakeWindowMs });
  const expectsReply = Boolean(message.expectsReply);
  let askId = '';
  let envelope;
  let inboxKind;
  if (expectsReply) {
    const ask = createAsk(dir, {
      from: fromId,
      to: agyId,
      question: text,
      transport: 'pi',
      piMessageId: message.id,
      piFromId: fromId,
      piFromName: from.name || '',
      now
    });
    askId = ask.askId;
    envelope = frameMessage({
      fromShort,
      fromTitle,
      kind: 'ask',
      askId,
      body: `${text}\n\n[Reply with intercom_reply({ ask_id: "${askId}", session_id: "${shortId(agyId)}", message: "..." }).]`
    });
    inboxKind = 'ask';
  } else {
    envelope = frameMessage({ fromShort, fromTitle, kind: 'message', body: text });
    inboxKind = 'message';
  }

  let delivered = 'inbox';
  if (elig.eligible && conv) {
    const native = nativeSend({
      hubPort: conv.hubPort ?? null,
      recipientId: agyId,
      title: `Pi intercom - ${fromShort}`,
      content: envelope,
      env
    });
    if (native.ok) delivered = 'native';
  }
  if (delivered !== 'native') {
    enqueueInbox(dir, agyId, {
      id: message.id || newId('msg'),
      kind: inboxKind,
      askId,
      from: fromId,
      fromShort,
      fromTitle,
      body: text,
      createdAt: new Date(now).toISOString(),
      piExpectsReply: expectsReply || undefined
    });
  }
  return { delivered, eligible: elig.eligible, reason: elig.reason, askId: askId || undefined };
}

/**
 * Bridge runtime for AGY sessions registered into a local pi-intercom broker.
 * Only sessions that are currently active, or stopped within the wake window,
 * are registered on the Pi side.
 */
export function createPiBridgeRuntime({ dir, env = process.env, clientFactory = (socketPath) => new PiBrokerClient(socketPath) } = {}) {
  const cfg = getPiConfig(env);
  const connections = new Map();

  async function disconnectOne(id) {
    const entry = connections.get(id);
    if (!entry) return;
    connections.delete(id);
    try {
      await entry.client.disconnect();
    } catch {
      // best effort
    }
  }

  async function disconnectAll() {
    for (const id of [...connections.keys()]) await disconnectOne(id);
  }

  async function connectOne(agyId, record, conv, now) {
    const client = clientFactory(cfg.socketPath);
    const { sessionId, registration } = buildBridgeRegistration(agyId, record, conv, now);
    await client.connect(registration, { sessionId, timeoutMs: 1500 });
    client.on('message', (from, message) => {
      // The previous poll may still say running after a Stop. Never wake from a cached snapshot.
      void listLiveConversations({ env, refresh: true })
        .catch(() => ({ conversations: [] }))
        .then(({ conversations }) => handleInboundPiMessage({
          dir, env, agyId, record: connections.get(agyId)?.record || record,
          conv: conversations.find(c => c.id === agyId), from, message
        }))
        .catch(() => {});
    });
    client.on('disconnected', () => {
      const entry = connections.get(agyId);
      if (entry?.client === client) connections.delete(agyId);
    });
    client.on('error', () => {});
    connections.set(agyId, { client, status: registration.status, record, conv });
  }

  async function syncOnce(now = Date.now()) {
    if (!cfg.socketPath || !existsSync(cfg.socketPath)) {
      await disconnectAll();
      return { socketMissing: true, eligible: 0, connections: 0 };
    }
    const live = await listLiveConversations({ env, refresh: true }).catch(() => ({ conversations: [] }));
    const registry = new Map(listSessions(dir).map((record) => [record.id, record]));
    const desired = new Map();
    for (const conv of live.conversations || []) {
      const record = registry.get(conv.id) || {
        id: conv.id,
        title: conv.title,
        cwd: conv.cwd,
        registeredAt: new Date(now).toISOString(),
        statusHint: ''
      };
      const elig = isAgyWakeEligible({ record, conv, now, windowMs: cfg.wakeWindowMs });
      if (!elig.eligible) continue;
      desired.set(conv.id, { record, conv });
    }
    for (const id of [...connections.keys()]) {
      if (!desired.has(id)) await disconnectOne(id);
    }
    for (const [id, item] of desired) {
      let entry = connections.get(id);
      if (!entry) {
        try {
          await connectOne(id, item.record, item.conv, now);
          entry = connections.get(id);
        } catch {
          continue;
        }
      }
      if (!entry) continue;
      entry.record = item.record;
      entry.conv = item.conv;
      const status = item.conv.status === 'running' ? 'running' : 'idle';
      if (entry.status !== status) {
        try {
          entry.client.updatePresence?.({ status });
          entry.status = status;
        } catch {
          // reconnect on next tick
          await disconnectOne(id);
        }
      }
    }
    return { socketMissing: false, eligible: desired.size, connections: connections.size };
  }

  return { cfg, connections, syncOnce, disconnectAll, disconnectOne };
}
