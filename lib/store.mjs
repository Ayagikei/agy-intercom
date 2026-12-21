import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  askFile,
  atomicWriteJson,
  ensurePrivateDir,
  inboxFile,
  leasesDir,
  readJson,
  replyFile,
  sessionFile,
  withLock
} from './paths.mjs';
import { newId, nowIso, sha256, shortId } from './util.mjs';

// -------------------------------------------------------------------- sessions

export function readSession(dir, id) {
  return readJson(sessionFile(dir, id), null);
}

export function listSessions(dir) {
  const root = join(dir, 'sessions');
  if (!existsSync(root)) return [];
  const out = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const record = readJson(join(root, name), null);
    if (record?.id) out.push(record);
  }
  out.sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
  return out;
}

export function saveSession(dir, record) {
  const next = {
    ...record,
    short: record.short || shortId(record.id),
    updatedAt: nowIso()
  };
  atomicWriteJson(sessionFile(dir, next.id), next);
  return next;
}

export function upsertSession(dir, id, patch, { now = Date.now() } = {}) {
  return withLock(dir, `session-${id}`, () => {
    const existing = readSession(dir, id) || { id, short: shortId(id), registeredAt: nowIso(now) };
    const next = {
      ...existing,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      id,
      lastSeenAt: nowIso(now)
    };
    return saveSession(dir, next);
  });
}

export function touchSession(dir, id, patch = {}, { now = Date.now() } = {}) {
  const existing = readSession(dir, id);
  if (!existing) return null;
  return withLock(dir, `session-${id}`, () => {
    const fresh = readSession(dir, id) || existing;
    const next = {
      ...fresh,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      id,
      lastSeenAt: nowIso(now)
    };
    return saveSession(dir, next);
  });
}

export function removeSession(dir, id) {
  const path = sessionFile(dir, id);
  if (existsSync(path)) rmSync(path, { force: true });
}

// ---------------------------------------------------------------------- leases

function leasePath(dir, resource) {
  return join(leasesDir(dir), `${sha256(resource)}.json`);
}

function readLeaseFile(dir, resource) {
  return readJson(leasePath(dir, resource), null);
}

/**
 * Try to acquire (or renew) one resource immediately. Returns the decision and
 * the current holder when the resource belongs to someone else.
 */
export function tryAcquireLease(dir, { resource, sessionId, purpose = '', ttlSec = 1800, now = Date.now() }) {
  return withLock(dir, 'leases', () => {
    const current = readLeaseFile(dir, resource);
    const active = current && current.expiresAt > now;
    if (active && current.sessionId !== sessionId) {
      return { granted: false, holder: current };
    }
    const lease = {
      resource,
      sessionId,
      purpose: String(purpose || current?.purpose || '').slice(0, 300),
      ttlSec,
      acquiredAt: active && current.sessionId === sessionId ? current.acquiredAt : nowIso(now),
      renewedAt: nowIso(now),
      expiresAt: now + ttlSec * 1000
    };
    atomicWriteJson(leasePath(dir, resource), lease);
    return { granted: true, lease, renewed: Boolean(active && current.sessionId === sessionId) };
  });
}

export function readLease(dir, resource) {
  return readLeaseFile(dir, resource);
}

export function releaseLease(dir, { resource, sessionId, now = Date.now() }) {
  return withLock(dir, 'leases', () => {
    const current = readLeaseFile(dir, resource);
    if (!current) return { released: false, reason: 'missing' };
    if (current.expiresAt <= now) {
      rmSync(leasePath(dir, resource), { force: true });
      return { released: false, reason: 'expired' };
    }
    if (current.sessionId !== sessionId) {
      return { released: false, reason: 'held-by-other', holder: current };
    }
    rmSync(leasePath(dir, resource), { force: true });
    return { released: true };
  });
}

export function listLeases(dir, { includeExpired = false, now = Date.now() } = {}) {
  const root = leasesDir(dir);
  if (!existsSync(root)) return [];
  const leases = [];
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const lease = readJson(join(root, name), null);
    if (!lease?.resource) continue;
    const expired = lease.expiresAt <= now;
    if (expired && !includeExpired) continue;
    leases.push({ ...lease, expired });
  }
  leases.sort((a, b) => String(a.resource).localeCompare(String(b.resource)));
  return leases;
}

export function releaseAllLeasesForSession(dir, sessionId, { now = Date.now() } = {}) {
  const released = [];
  for (const lease of listLeases(dir, { now })) {
    if (lease.sessionId !== sessionId) continue;
    const result = releaseLease(dir, { resource: lease.resource, sessionId, now });
    if (result.released) released.push(lease.resource);
  }
  return released;
}

// ---------------------------------------------------------------------- inbox

/** Queue a message for delivery by the recipient's next hook invocation. */
export function enqueueInbox(dir, sessionId, item) {
  return withLock(dir, 'inbox', () => {
    const path = inboxFile(dir, sessionId);
    ensurePrivateDir(join(dir, 'inbox'));
    appendFileSync(path, `${JSON.stringify(item)}\n`, { encoding: 'utf8', mode: 0o600 });
    return item;
  });
}

export function peekInbox(dir, sessionId) {
  const path = inboxFile(dir, sessionId);
  if (!existsSync(path)) return [];
  const items = [];
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line));
      } catch {
        // Skip a torn line rather than losing the whole inbox.
      }
    }
  } catch {
    return [];
  }
  return items;
}

/** Read and clear a session's pending messages atomically. */
export function drainInbox(dir, sessionId) {
  return withLock(dir, 'inbox', () => {
    const path = inboxFile(dir, sessionId);
    if (!existsSync(path)) return [];
    const items = peekInbox(dir, sessionId);
    rmSync(path, { force: true });
    return items;
  });
}

// ----------------------------------------------------------------- asks/replies

export function createAsk(dir, ask) {
  const record = {
    askId: ask.askId || newId('ask'),
    from: ask.from,
    to: ask.to,
    question: ask.question,
    status: 'pending',
    createdAt: nowIso(ask.now),
    answeredAt: null,
    transport: ask.transport || 'agy',
    ...(ask.transport === 'pi'
      ? {
          piMessageId: ask.piMessageId,
          piFromId: ask.piFromId,
          piFromName: ask.piFromName || ''
        }
      : {})
  };
  atomicWriteJson(askFile(dir, record.askId), record);
  return record;
}

export function readAsk(dir, askId) {
  return readJson(askFile(dir, askId), null);
}

export function saveReply(dir, askId, reply) {
  const path = replyFile(dir, askId);
  atomicWriteJson(path, reply);
  const ask = readAsk(dir, askId);
  if (ask) {
    ask.status = 'answered';
    ask.answeredAt = reply.createdAt;
    atomicWriteJson(askFile(dir, askId), ask);
  }
  return reply;
}

export function readReply(dir, askId) {
  return readJson(replyFile(dir, askId), null);
}

export function appendMessageLog(dir, record) {
  try {
    const path = join(dir, 'messages.jsonl');
    ensurePrivateDir(dir);
    appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // The delivery path is authoritative; a failed audit log must not break it.
  }
}

export function writeDebug(dir, name, text) {
  try {
    ensurePrivateDir(join(dir, 'debug'));
    writeFileSync(join(dir, 'debug', name), String(text), { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Debug helpers never affect normal operation.
  }
}
