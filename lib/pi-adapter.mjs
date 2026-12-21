import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ensurePrivateDir, withLock } from './paths.mjs';
import { PiBrokerClient, piBrokerSocketPath } from './pi-broker.mjs';
import { errorResult, frameMessage, isProcessAlive, newId, normalizePath, oneLine, shortId } from './util.mjs';

export const DEFAULT_PI_WAKE_WINDOW_SEC = 60;
export const PI_TARGET_PREFIX = 'pi:';

const gitRootCache = new Map();

export function getPiConfig(env = process.env) {
  const rawEnabled = String(env.AGY_INTERCOM_PI ?? 'on').trim().toLowerCase();
  const enabled = !['off', '0', 'false', 'no'].includes(rawEnabled);
  const rawWindow = env.AGY_INTERCOM_PI_WAKE_WINDOW_SEC;
  let wakeWindowSec = DEFAULT_PI_WAKE_WINDOW_SEC;
  if (rawWindow !== undefined && String(rawWindow).trim() !== '') {
    const parsed = Number(rawWindow);
    if (Number.isFinite(parsed)) wakeWindowSec = Math.max(0, parsed);
  }
  const rawAuto = String(env.AGY_INTERCOM_PI_AUTOSTART ?? 'on').trim().toLowerCase();
  const autostart = !['off', '0', 'false', 'no'].includes(rawAuto);
  const rawPoll = Number(env.AGY_INTERCOM_PI_POLL_MS);
  const pollMs = Number.isFinite(rawPoll) && rawPoll >= 100 ? rawPoll : 2000;
  return {
    enabled,
    socketPath: piBrokerSocketPath(env),
    wakeWindowSec,
    wakeWindowMs: wakeWindowSec * 1000,
    autostart,
    pollMs
  };
}

/**
 * Active AGY sessions may always be woken; idle sessions only if their Stop
 * hook fired within the configured recent window (default 60s). Offline
 * sessions are never woken. Set AGY_INTERCOM_PI_WAKE_WINDOW_SEC=0 for active-only.
 */
export function isAgyWakeEligible({ record, conv, now = Date.now(), windowMs = DEFAULT_PI_WAKE_WINDOW_SEC * 1000 } = {}) {
  if (!conv) return { eligible: false, reason: 'offline' };
  const convStatus = String(conv?.status || '').toLowerCase();
  if (convStatus === 'running') return { eligible: true, reason: 'active' };
  if (record?.statusHint === 'working') {
    const seen = Date.parse(record.lastSeenAt || record.registeredAt || 0) || 0;
    if (seen && now - seen <= 15_000) return { eligible: true, reason: 'active_hint' };
  }
  if (windowMs > 0 && record?.lastStopAt) {
    const stopped = Date.parse(record.lastStopAt);
    if (Number.isFinite(stopped) && now >= stopped) {
      const age = now - stopped;
      if (age <= windowMs) return { eligible: true, reason: 'recently_stopped', remainingMs: windowMs - age };
      return { eligible: false, reason: 'stopped_too_long_ago' };
    }
  }
  const live = record?.statusHint === 'working' && record?.lastSeenAt ? Date.parse(record.lastSeenAt) : 0;
  if (live && now - live <= 5000 && conv.status !== 'running') {
    return { eligible: false, reason: 'inactive' };
  }
  return { eligible: false, reason: 'inactive' };
}

function findGitRoot(cwd) {
  const start = normalizePath(cwd || '');
  if (!start || start === '/') return '';
  if (gitRootCache.has(start)) return gitRootCache.get(start);
  let dir = start;
  for (let i = 0; i < 20; i += 1) {
    if (existsSync(join(dir, '.git'))) {
      gitRootCache.set(start, dir);
      return dir;
    }
    const parent = dirname(dir);
    if (!parent || parent === dir || parent === '.') break;
    dir = parent;
  }
  gitRootCache.set(start, '');
  return '';
}

export function piProjectName(cwd) {
  const root = findGitRoot(cwd);
  const path = root || normalizePath(cwd || '');
  return path ? basename(path) || 'unknown' : 'unknown';
}

export function piPeerShortId(id) {
  return String(id || '').slice(0, 8);
}

export function piPeerRef(peer) {
  return `${PI_TARGET_PREFIX}${piPeerShortId(peer?.id)}`;
}

export function compactPiPeer(peer) {
  return {
    ref: piPeerRef(peer),
    id: peer.id,
    title: peer.name || `Pi session ${piPeerShortId(peer.id)}`,
    status: peer.status || 'unknown',
    runtime: 'pi',
    cwd: normalizePath(peer.cwd || ''),
    model: peer.model || ''
  };
}

export function publicPiPeer(peer) {
  const cwd = normalizePath(peer.cwd || '');
  const projectName = piProjectName(cwd);
  const root = findGitRoot(cwd);
  return {
    runtime: 'pi',
    ref: piPeerRef(peer),
    id: peer.id,
    title: peer.name || `Pi session ${piPeerShortId(peer.id)}`,
    status: String(peer.status || 'unknown'),
    live: true,
    intercom: true,
    cwd,
    projectKey: `pi:${root || cwd || 'unknown'}`,
    projectName,
    branch: '',
    steps: null,
    lastModified: peer.lastActivity ? new Date(peer.lastActivity).toISOString() : '',
    hubPort: null,
    topic: '',
    role: '',
    note: '',
    declaredState: '',
    registeredAt: '',
    lastSeenAt: peer.lastActivity ? new Date(peer.lastActivity).toISOString() : '',
    lastStopAt: '',
    statusHint: '',
    piModel: peer.model || '',
    piPid: peer.pid,
    leases: []
  };
}

export function isExternalPiSession(session, ownSessionId) {
  if (!session || typeof session.id !== 'string') return false;
  if (ownSessionId && session.id === ownSessionId) return false;
  if (session.model === 'antigravity') return false;
  if (String(session.id).startsWith('agy:')) return false;
  const name = String(session.name || '');
  if (name === 'agy-probe' || name.startsWith('agy-out:') || name.startsWith('agy-ask:') || name.startsWith('agy-reply:')) return false;
  return true;
}

function buildRegistration({ name, cwd, model = 'antigravity', status = 'idle', startedAt, pid = process.pid } = {}) {
  const now = Date.now();
  return {
    cwd: normalizePath(cwd || '') || process.cwd() || '/',
    model,
    pid,
    startedAt: startedAt || now,
    lastActivity: now,
    name,
    status
  };
}

export function piBrokerAvailable(cfg) {
  return Boolean(cfg?.enabled && cfg.socketPath && existsSync(cfg.socketPath));
}

export async function probePiSessions({ self = null, env = process.env } = {}) {
  const cfg = getPiConfig(env);
  if (!piBrokerAvailable(cfg)) return { ok: true, peers: [], available: false };
  const client = new PiBrokerClient(cfg.socketPath);
  try {
    await client.connect(
      buildRegistration({ name: 'agy-probe', cwd: self?.cwd || process.cwd(), status: 'probing' }),
      { timeoutMs: 700 }
    );
    const sessions = await client.listSessions({ timeoutMs: 900 });
    const peers = sessions.filter((s) => isExternalPiSession(s, client.sessionId));
    return { ok: true, peers, available: true };
  } catch (err) {
    return { ok: false, peers: [], available: true, error: String(err?.message || err) };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export function resolvePiTarget(ref, peers) {
  const raw = String(ref || '').trim();
  const stripped = raw.toLowerCase().startsWith(PI_TARGET_PREFIX) ? raw.slice(PI_TARGET_PREFIX.length).trim() : raw;
  if (!stripped) return { error: errorResult('pi_target_not_found', 'Pi target is empty; use pi:<ref|name> from intercom_list.') };
  const lower = stripped.toLowerCase();
  const exactId = peers.find((p) => p.id === stripped);
  if (exactId) return { target: exactId };
  const prefix = peers.filter((p) => p.id.toLowerCase().startsWith(lower));
  if (prefix.length === 1) return { target: prefix[0] };
  if (prefix.length > 1) {
    return { error: errorResult('pi_target_ambiguous', `Pi target "${raw}" matches several ids.`, { candidates: prefix.slice(0, 8).map(compactPiPeer) }) };
  }
  const exactName = peers.filter((p) => String(p.name || '').toLowerCase() === lower);
  if (exactName.length === 1) return { target: exactName[0] };
  if (exactName.length > 1) {
    return { error: errorResult('pi_target_ambiguous', `Pi target "${raw}" matches several names.`, { candidates: exactName.slice(0, 8).map(compactPiPeer) }) };
  }
  const nameHits = peers.filter((p) => String(p.name || '').toLowerCase().includes(lower));
  if (nameHits.length === 1) return { target: nameHits[0] };
  if (nameHits.length > 1) {
    return { error: errorResult('pi_target_ambiguous', `Pi target "${raw}" matches several names.`, { candidates: nameHits.slice(0, 8).map(compactPiPeer) }) };
  }
  return { error: errorResult('pi_target_not_found', `No Pi intercom session matches "${raw}".`, { candidates: peers.slice(0, 8).map(compactPiPeer) }) };
}

function requirePiBroker(cfg) {
  if (!cfg.enabled) return errorResult('pi_disabled', 'Pi intercom adapter is disabled (AGY_INTERCOM_PI=off).');
  if (!cfg.socketPath) return errorResult('pi_unavailable', 'Pi intercom broker transport is not supported on this platform.');
  if (!existsSync(cfg.socketPath)) {
    return errorResult('pi_unavailable', 'Pi intercom broker is not running; start a Pi session with pi-intercom loaded, or set AGY_INTERCOM_PI=off to disable the adapter.');
  }
  return null;
}

function senderMeta(self) {
  return {
    fromShort: shortId(self.id),
    fromTitle: oneLine(self.title || self.topic || 'session', 60)
  };
}

export async function sendPiPeer({ self, to, message, env = process.env } = {}) {
  const cfg = getPiConfig(env);
  const unavailable = requirePiBroker(cfg);
  if (unavailable) return unavailable;
  const body = String(message ?? '').trim();
  if (!body) return errorResult('empty_message', 'message must be non-empty.');
  const client = new PiBrokerClient(cfg.socketPath);
  try {
    const name = `agy-out:${shortId(self.id)}-${Math.random().toString(16).slice(2, 6)}`;
    await client.connect(buildRegistration({ name, cwd: self.cwd, status: 'sending' }), { timeoutMs: 1200 });
    const sessions = await client.listSessions({ timeoutMs: 1500 });
    const peers = sessions.filter((s) => isExternalPiSession(s, client.sessionId));
    const resolved = resolvePiTarget(to, peers);
    if (resolved.error) return resolved.error;
    const target = resolved.target;
    const envelope = frameMessage({ ...senderMeta(self), kind: 'message', body });
    const result = await client.send(target.id, { text: envelope, expectsReply: false });
    if (!result.ok) {
      return errorResult('pi_delivery_failed', `Pi intercom delivery failed: ${result.reason || 'unknown reason'}`);
    }
    return {
      ok: true,
      messageId: result.id,
      delivered: 'pi',
      runtime: 'pi',
      to: compactPiPeer(target),
      note: 'Message delivered to the Pi intercom broker (an idle Pi session wakes natively). Delivery is not proof the peer acted.'
    };
  } catch (err) {
    return errorResult('pi_unavailable', `Pi intercom broker unavailable: ${String(err?.message || err)}`);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function askPiPeer({ self, to, question, timeoutSec = 60, env = process.env } = {}) {
  const cfg = getPiConfig(env);
  const unavailable = requirePiBroker(cfg);
  if (unavailable) return unavailable;
  const body = String(question ?? '').trim();
  if (!body) return errorResult('empty_question', 'question must be non-empty.');
  const seconds = Math.max(0, Math.min(150, Number(timeoutSec) || 0));
  if (seconds === 0) {
    const sent = await sendPiPeer({ self, to, message: body, env });
    if (!sent.ok) return sent;
    return {
      ...sent,
      answered: false,
      askId: null,
      note: 'Pi ask with timeout_sec=0 was sent as a normal message; use a positive timeout_sec to wait for a Pi reply.'
    };
  }
  const client = new PiBrokerClient(cfg.socketPath);
  try {
    const name = `agy-ask:${shortId(self.id)}-${Math.random().toString(16).slice(2, 6)}`;
    await client.connect(buildRegistration({ name, cwd: self.cwd, status: 'asking' }), { timeoutMs: 1200 });
    const sessions = await client.listSessions({ timeoutMs: 1500 });
    const peers = sessions.filter((s) => isExternalPiSession(s, client.sessionId));
    const resolved = resolvePiTarget(to, peers);
    if (resolved.error) return resolved.error;
    const target = resolved.target;
    const messageId = randomUUID();
    let replyResolve;
    const replyPromise = new Promise((resolveReply) => {
      replyResolve = resolveReply;
    });
    client.on('message', (from, msg) => {
      if (msg?.replyTo === messageId) replyResolve({ from, msg });
    });
    const envelope = frameMessage({ ...senderMeta(self), kind: 'ask', body });
    const sent = await client.send(target.id, { text: envelope, expectsReply: true, messageId });
    if (!sent.ok) {
      return errorResult('pi_delivery_failed', `Pi intercom ask delivery failed: ${sent.reason || 'unknown reason'}`);
    }
    let timer;
    const timeout = new Promise((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout(null), seconds * 1000);
    });
    const reply = await Promise.race([replyPromise, timeout]);
    clearTimeout(timer);
    if (reply) {
      const from = reply.from || {};
      return {
        ok: true,
        answered: true,
        askId: null,
        runtime: 'pi',
        delivered: 'pi',
        to: compactPiPeer(target),
        reply: String(reply.msg?.content?.text || ''),
        from: { ref: `pi:${piPeerShortId(from.id)}`, title: from.name || '' },
        answeredAt: new Date().toISOString()
      };
    }
    return {
      ok: true,
      answered: false,
      askId: null,
      runtime: 'pi',
      delivered: 'pi',
      to: compactPiPeer(target),
      note: `No Pi reply within ${seconds}s. This Pi ask was connection-bound and is now closed; use intercom_send for long-running work or ask again.`
    };
  } catch (err) {
    return errorResult('pi_unavailable', `Pi intercom broker unavailable: ${String(err?.message || err)}`);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/**
 * Send a reply to a Pi-originated ask. Used by intercom_reply when handling
 * ask records with transport="pi".
 */
export async function sendPiReply({ self, toPiId, replyTo, text, env = process.env } = {}) {
  const cfg = getPiConfig(env);
  const unavailable = requirePiBroker(cfg);
  if (unavailable) return unavailable;
  const client = new PiBrokerClient(cfg.socketPath);
  try {
    const name = `agy-reply:${shortId(self.id)}-${Math.random().toString(16).slice(2, 6)}`;
    await client.connect(buildRegistration({ name, cwd: self.cwd, status: 'replying' }), { timeoutMs: 1200 });
    const result = await client.send(toPiId, { text: String(text ?? ''), replyTo, expectsReply: false });
    if (!result.ok) {
      return errorResult('pi_delivery_failed', `Pi intercom reply delivery failed: ${result.reason || 'unknown reason'}`);
    }
    return { ok: true, messageId: result.id, delivered: 'pi', runtime: 'pi' };
  } catch (err) {
    return errorResult('pi_unavailable', `Pi intercom broker unavailable: ${String(err?.message || err)}`);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export function piBridgePidFile(dir) {
  return join(dir, 'pi-bridge.pid');
}

export function readPiBridgePid(dir) {
  try {
    const raw = readFileSync(piBridgePidFile(dir), 'utf8').trim();
    const parsed = JSON.parse(raw);
    return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function writePiBridgePid(dir, pid) {
  ensurePrivateDir(dir);
  writeFileSync(piBridgePidFile(dir), `${JSON.stringify({ pid, updatedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
}

export function maybeStartPiBridge({ dir, env = process.env } = {}) {
  const cfg = getPiConfig(env);
  if (!cfg.enabled || !cfg.autostart) return { started: false, reason: 'disabled' };
  if (!piBrokerAvailable(cfg)) return { started: false, reason: 'no-pi-broker' };
  try {
    return withLock(dir, 'pi-bridge-spawn', () => {
      const existing = readPiBridgePid(dir);
      if (existing && isProcessAlive(existing.pid)) return { started: false, reason: 'already-running', pid: existing.pid };
      const script = fileURLToPath(new URL('../bin/pi-bridge.mjs', import.meta.url));
      const child = spawn(process.execPath, [script, '--daemon'], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...env, AGY_INTERCOM_DATA_DIR: dir }
      });
      child.unref();
      writePiBridgePid(dir, child.pid);
      return { started: true, pid: child.pid };
    });
  } catch (err) {
    return { started: false, reason: 'spawn-failed', error: String(err?.message || err) };
  }
}
