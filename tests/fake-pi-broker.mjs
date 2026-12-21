import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createPiFrameReader, PiBrokerClient, writePiFrame } from '../lib/pi-broker.mjs';

/**
 * In-process fake pi-intercom broker speaking protocol v1 over a Unix socket.
 * Exposes connected session records and delivered messages for assertions.
 */
export async function createFakePiBroker(t) {
  const root = mkdtempSync(join(tmpdir(), 'agypi-'));
  const socketPath = join(root, 'pi.sock');
  const sessions = new Map();
  const deliveries = [];
  const clients = new Set();

  const server = net.createServer((socket) => {
    let self = null;
    const reader = createPiFrameReader(
      (msg) => handle(socket, msg),
      (error) => socket.destroy(error)
    );
    socket.on('data', reader);
    socket.on('close', () => {
      if (self && sessions.get(self.id)?.socket === socket) sessions.delete(self.id);
    });

    function sendBack(payload) {
      writePiFrame(socket, payload);
    }

    function broadcastOthers(payload) {
      for (const entry of sessions.values()) {
        if (entry.socket !== socket) {
          try {
            writePiFrame(entry.socket, payload);
          } catch {
            // ignore
          }
        }
      }
    }

    function handle(socket, msg) {
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'register') {
        const id = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : randomUUID();
        const now = Date.now();
        const info = {
          id,
          ...msg.session,
          pid: msg.session?.pid || process.pid,
          startedAt: msg.session?.startedAt || now,
          lastActivity: now,
          status: msg.session?.status || 'idle',
          trustedLocal: true
        };
        self = { id, info, socket };
        sessions.set(id, self);
        sendBack({ type: 'registered', sessionId: id, features: [] });
        broadcastOthers({ type: 'session_joined', session: info });
        return;
      }
      if (!self) {
        sendBack({ type: 'error', error: 'not registered' });
        return;
      }
      switch (msg.type) {
        case 'list': {
          sendBack({ type: 'sessions', requestId: msg.requestId, sessions: [...sessions.values()].map((s) => s.info) });
          return;
        }
        case 'send': {
          const message = msg.message;
          if (!message || typeof message.id !== 'string') {
            sendBack({ type: 'delivery_failed', messageId: String(message?.id || ''), reason: 'invalid message', delivery: 'failed' });
            return;
          }
          const target = resolve(msg.to, self.id);
          if (!target) {
            sendBack({ type: 'delivery_failed', messageId: message.id, reason: `no session ${msg.to}`, delivery: 'failed', retryable: false, outcomeKnown: true });
            return;
          }
          deliveries.push({ from: self.id, to: target.id, message });
          writePiFrame(target.socket, { type: 'message', from: self.info, message });
          sendBack({ type: 'delivered', messageId: message.id, delivery: 'socket_delivered', retryable: false, outcomeKnown: true });
          return;
        }
        case 'presence': {
          for (const key of ['name', 'status', 'model', 'runtimeFallbackAlias']) {
            if (key in msg) self.info[key] = msg[key];
          }
          broadcastOthers({ type: 'presence_update', session: self.info });
          return;
        }
        case 'unregister': {
          sessions.delete(self.id);
          broadcastOthers({ type: 'session_left', sessionId: self.id });
          return;
        }
        default:
          return;
      }
    }

    function resolve(to, senderId) {
      if (typeof to !== 'string' || !to) return null;
      const exact = sessions.get(to);
      if (exact && exact.id !== senderId) return exact;
      const list = [...sessions.values()].filter((s) => s.id !== senderId);
      const lower = to.toLowerCase();
      const byName = list.filter((s) => String(s.info.name || '').toLowerCase() === lower);
      if (byName.length === 1) return byName[0];
      const byPrefix = list.filter((s) => s.id.toLowerCase().startsWith(lower));
      if (byPrefix.length === 1) return byPrefix[0];
      return null;
    }
  });

  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    for (const client of clients) {
      await client.disconnect().catch(() => {});
    }
    for (const entry of sessions.values()) {
      try {
        entry.socket.destroy();
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  return {
    socketPath,
    sessions,
    deliveries,
    async connectPeer({ id = randomUUID(), name, cwd = '/w/proj-a', model = 'test-model', status = 'idle' } = {}) {
      const client = new PiBrokerClient(socketPath);
      await client.connect({ cwd, model, pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), name, status }, { sessionId: id });
      client.on('error', () => {});
      clients.add(client);
      t.after(async () => {
        await client.disconnect().catch(() => {});
      });
      return client;
    }
  };
}

export async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}
