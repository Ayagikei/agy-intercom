import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import net from 'node:net';

const MAX_FRAME_BYTES = 1024 * 1024;
const PROTOCOL_LIVENESS_INTERVAL_MS = 30_000;

function sanitizePipeSegment(value) {
  return (
    value
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'default'
  );
}

export function getPiIntercomDir(env = process.env, home = homedir(), cwd = process.cwd()) {
  const configured = String(env.PI_CODING_AGENT_DIR || '').trim();
  const agentDir = configured
    ? isAbsolute(configured)
      ? configured
      : resolve(cwd, configured)
    : join(home, '.pi', 'agent');
  return join(agentDir, 'intercom');
}

/**
 * Resolve the local pi-intercom broker endpoint. Returns null on Windows TCP
 * transport (not supported by the lightweight bridge).
 */
export function piBrokerSocketPath(env = process.env, platform = process.platform, home = homedir(), cwd = process.cwd()) {
  const custom = String(env.AGY_INTERCOM_PI_BROKER_SOCKET || '').trim();
  if (custom) return custom;
  if (platform === 'win32') {
    const transport = String(env.PI_INTERCOM_TRANSPORT || env.PI_INTERCOM_TCP || '').trim().toLowerCase();
    if (transport === 'tcp' || transport === '1' || transport === 'true') return null;
    return `\\\\.\\pipe\\pi-intercom-${sanitizePipeSegment(join(home, '.pi', 'agent', env.PI_CODING_AGENT_DIR || ''))}`;
  }
  return join(getPiIntercomDir(env, home, cwd), 'broker.sock');
}

export function writePiFrame(socket, message) {
  const json = JSON.stringify(message);
  const payloadLength = Buffer.byteLength(json, 'utf8');
  const frame = Buffer.allocUnsafeSlow(4 + payloadLength);
  frame.writeUInt32BE(payloadLength, 0);
  frame.write(json, 4, payloadLength, 'utf8');
  socket.write(frame);
}

export function createPiFrameReader(onMessage, onError) {
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let payload = null;
  let payloadBytes = 0;
  let payloadLength = 0;
  return (data) => {
    let offset = 0;
    while (offset < data.length) {
      if (headerBytes < 4) {
        const bytes = Math.min(4 - headerBytes, data.length - offset);
        data.copy(header, headerBytes, offset, offset + bytes);
        headerBytes += bytes;
        offset += bytes;
        if (headerBytes < 4) return;
        payloadLength = header.readUInt32BE(0);
        if (payloadLength > MAX_FRAME_BYTES) {
          headerBytes = 0;
          onError(new Error(`pi-intercom frame length ${payloadLength} exceeds maximum ${MAX_FRAME_BYTES} bytes`));
          return;
        }
      }
      if (payloadBytes === 0 && data.length - offset >= payloadLength) {
        const framePayload = data.subarray(offset, offset + payloadLength);
        offset += payloadLength;
        headerBytes = 0;
        payload = null;
        payloadLength = 0;
        let parsed;
        try {
          parsed = JSON.parse(framePayload.toString('utf8'));
        } catch (err) {
          onError(new Error(`Failed to parse pi-intercom frame: ${err?.message || err}`));
          return;
        }
        onMessage(parsed);
        continue;
      }
      if (payload === null || payload.length !== payloadLength) {
        payload = Buffer.allocUnsafe(payloadLength);
      }
      const bytes = Math.min(payloadLength - payloadBytes, data.length - offset);
      data.copy(payload, payloadBytes, offset, offset + bytes);
      payloadBytes += bytes;
      offset += bytes;
      if (payloadBytes < payloadLength) return;
      const framePayload = payload;
      headerBytes = 0;
      payload = null;
      payloadBytes = 0;
      payloadLength = 0;
      let parsed;
      try {
        parsed = JSON.parse(framePayload.toString('utf8'));
      } catch (err) {
        onError(new Error(`Failed to parse pi-intercom frame: ${err?.message || err}`));
        return;
      }
      onMessage(parsed);
    }
  };
}

/**
 * Minimal pi-intercom broker client (protocol v1): register, list, send and
 * receive messages over the local socket. No dependency on Pi's tsx runtime.
 */
export class PiBrokerClient extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.socket = null;
    this._sessionId = null;
    this.connecting = false;
    this.disconnecting = false;
    this.features = new Set();
    this.pendingLists = new Map();
    this.pendingSends = new Map();
    this.sequence = 1;
  }

  get sessionId() {
    return this._sessionId;
  }

  get connected() {
    return Boolean(this._sessionId && this.socket && !this.socket.destroyed && !this.disconnecting);
  }

  connect(registration, { sessionId, timeoutMs = 5000 } = {}) {
    if (this.socket || this.connecting) return Promise.reject(new Error('Pi broker client already connecting/connected'));
    this.connecting = true;
    this.disconnecting = false;
    return new Promise((resolveConnect, rejectConnect) => {
      const socket = net.createConnection({ path: this.socketPath });
      this.socket = socket;
      let settled = false;
      const failPending = (error) => {
        for (const pending of this.pendingLists.values()) pending.reject(error);
        this.pendingLists.clear();
        for (const pending of this.pendingSends.values()) pending.reject(error);
        this.pendingSends.clear();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connecting = false;
        socket.destroy();
        rejectConnect(new Error('Pi intercom broker connection timeout'));
      }, timeoutMs);

      const onMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (!settled && msg.type === 'error') {
          settled = true;
          this.connecting = false;
          clearTimeout(timer);
          socket.destroy();
          rejectConnect(new Error(msg.error || 'Pi intercom broker rejected registration'));
          return;
        }
        if (!settled && msg.type === 'registered') {
          if (typeof msg.sessionId !== 'string') {
            failPending(new Error('Invalid pi-intercom registered frame'));
            return;
          }
          settled = true;
          this.connecting = false;
          clearTimeout(timer);
          this._sessionId = msg.sessionId;
          this.features = new Set(Array.isArray(msg.features) ? msg.features.filter((f) => typeof f === 'string') : []);
          resolveConnect(msg.sessionId);
          return;
        }
        this.handleMessage(msg, failPending);
      };

      const reader = createPiFrameReader(onMessage, (error) => {
        this.emit('error', error);
        socket.destroy();
      });

      const onError = (error) => {
        if (!settled) {
          settled = true;
          this.connecting = false;
          clearTimeout(timer);
          this._sessionId = null;
          rejectConnect(error);
          return;
        }
        this.emit('error', error);
      };

      const onClose = () => {
        clearTimeout(timer);
        const wasConnecting = !settled;
        const wasDisconnecting = this.disconnecting;
        this.connecting = false;
        this.socket = null;
        this._sessionId = null;
        this.features.clear();
        const error = new Error('Pi intercom broker disconnected');
        failPending(error);
        if (wasConnecting) {
          settled = true;
          rejectConnect(error);
        } else if (!wasDisconnecting) {
          this.emit('disconnected', error);
        }
      };

      socket.on('data', reader);
      socket.on('error', onError);
      socket.on('close', onClose);

      try {
        writePiFrame(socket, {
          type: 'register',
          session: { ...registration, livenessIntervalMs: PROTOCOL_LIVENESS_INTERVAL_MS },
          ...(sessionId ? { sessionId } : {})
        });
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        this.connecting = false;
        this.socket = null;
        socket.destroy();
        rejectConnect(err);
      }
    });
  }

  handleMessage(msg, failPending) {
    switch (msg.type) {
      case 'sessions': {
        const pending = this.pendingLists.get(msg.requestId);
        if (!pending) return;
        this.pendingLists.delete(msg.requestId);
        pending.resolve(Array.isArray(msg.sessions) ? msg.sessions : []);
        return;
      }
      case 'message': {
        if (msg.from && msg.message) this.emit('message', msg.from, msg.message);
        return;
      }
      case 'delivered': {
        const pending = this.pendingSends.get(msg.messageId);
        if (!pending) return;
        this.pendingSends.delete(msg.messageId);
        pending.resolve({ ok: true, id: msg.messageId, delivery: msg.delivery || 'socket_delivered', code: msg.code, demoted: msg.demoted });
        return;
      }
      case 'delivery_failed': {
        const pending = this.pendingSends.get(msg.messageId);
        if (!pending) return;
        this.pendingSends.delete(msg.messageId);
        pending.resolve({ ok: false, id: msg.messageId, reason: msg.reason || 'delivery failed', delivery: msg.delivery || 'failed' });
        return;
      }
      case 'error': {
        const error = new Error(msg.error || 'Pi intercom broker error');
        if (this.pendingLists.size || this.pendingSends.size) failPending(error);
        else this.emit('error', error);
        return;
      }
      case 'session_joined':
      case 'session_left':
      case 'presence_update':
      case 'message_receipt':
      case 'message_control':
      case 'extension_owner':
      case 'extension_message':
        this.emit('broker_event', msg);
        return;
      default:
        return;
    }
  }

  listSessions({ timeoutMs = 5000 } = {}) {
    if (!this.connected) return Promise.reject(new Error('Pi broker not connected'));
    return new Promise((resolveList, rejectList) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        if (this.pendingLists.has(requestId)) {
          this.pendingLists.delete(requestId);
          rejectList(new Error('Pi intercom list timeout'));
        }
      }, timeoutMs);
      this.pendingLists.set(requestId, {
        resolve: (sessions) => {
          clearTimeout(timer);
          resolveList(sessions);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectList(error);
        }
      });
      try {
        writePiFrame(this.socket, { type: 'list', requestId });
      } catch (err) {
        clearTimeout(timer);
        this.pendingLists.delete(requestId);
        rejectList(err);
      }
    });
  }

  send(to, { text, expectsReply, noWake, replyTo, messageId = randomUUID(), timeoutMs = 10_000 } = {}) {
    if (!this.connected) return Promise.reject(new Error('Pi broker not connected'));
    const message = {
      id: messageId,
      timestamp: Date.now(),
      senderSequence: this.sequence++,
      ...(replyTo !== undefined ? { replyTo } : {}),
      ...(expectsReply !== undefined ? { expectsReply: Boolean(expectsReply) } : {}),
      ...(noWake !== undefined ? { noWake: Boolean(noWake) } : {}),
      content: { text: String(text ?? '') }
    };
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        if (this.pendingSends.has(messageId)) {
          this.pendingSends.delete(messageId);
          rejectSend(new Error('Pi intercom send timeout'));
        }
      }, timeoutMs);
      this.pendingSends.set(messageId, {
        resolve: (result) => {
          clearTimeout(timer);
          resolveSend({ ...result, message });
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        }
      });
      try {
        writePiFrame(this.socket, { type: 'send', to, message });
      } catch (err) {
        clearTimeout(timer);
        this.pendingSends.delete(messageId);
        rejectSend(err);
      }
    });
  }

  updatePresence(patch = {}) {
    if (!this.connected) return;
    writePiFrame(this.socket, { type: 'presence', ...patch });
  }

  async disconnect(timeoutMs = 500) {
    const socket = this.socket;
    this.disconnecting = true;
    if (!socket) {
      this._sessionId = null;
      return;
    }
    await new Promise((resolveClose) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveClose();
      };
      const timer = setTimeout(() => {
        socket.destroy();
        finish();
      }, timeoutMs);
      socket.once('close', finish);
      try {
        writePiFrame(socket, { type: 'unregister' });
        socket.end();
      } catch {
        socket.destroy();
        finish();
      }
    });
    if (this.socket === socket) this.socket = null;
    this._sessionId = null;
    this.disconnecting = false;
  }
}
