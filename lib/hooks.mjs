import { readSession, touchSession } from './store.mjs';
import {
  ensureSessionFromHook,
  registerFromHook
} from './service.mjs';
import { drainInbox, peekInbox } from './store.mjs';
import { formatInbox, identityText, stopContinueReason } from './i18n.mjs';
import { shortId } from './util.mjs';
import { maybeStartPiBridge } from './pi-adapter.mjs';

function startPiBridgeQuietly(dir, env) {
  try {
    maybeStartPiBridge({ dir, env });
  } catch {
    // Pi bridge is optional
  }
}

const TOUCH_THROTTLE_MS = 30_000;
const INTERCOM_TOOL_RE = /(?:^|_)intercom_(?:list|wake|send|ask|reply|status|claim|release|leases|whoami|feedback)$/i;

export function identityMessage(record, { env = process.env, locale } = {}) {
  return identityText(record, { env, locale });
}

function touchIfStale(dir, record, patch = {}, now = Date.now()) {
  const last = Date.parse(record.lastSeenAt || record.registeredAt || 0) || 0;
  const changedStatus = patch.statusHint && patch.statusHint !== record.statusHint;
  const changedStop = patch.lastStopAt && patch.lastStopAt !== record.lastStopAt;
  if (now - last < TOUCH_THROTTLE_MS && !changedStatus && !changedStop) return record;
  const updated = touchSession(dir, record.id, patch, { now });
  return updated || record;
}

export async function handleSessionStart(payload, dir, { env = process.env } = {}) {
  const result = await registerFromHook(dir, payload, { env });
  if (!result.ok) return {};
  startPiBridgeQuietly(dir, env);
  return {
    injectSteps: [{ systemMessage: { systemMessage: identityMessage(result.session, { env }) } }]
  };
}

export async function handlePreInvocation(payload, dir, { env = process.env, now = Date.now() } = {}) {
  const id = String(payload?.conversationId || '').trim();
  if (!id) return {};
  const existing = readSession(dir, id);
  if (!existing) {
    const ensured = await ensureSessionFromHook(dir, payload, { env, now });
    if (!ensured.ok) return {};
    startPiBridgeQuietly(dir, env);
    return {
      injectSteps: [{ systemMessage: { systemMessage: identityMessage(ensured.session, { env }) } }]
    };
  }
  touchIfStale(dir, existing, { statusHint: 'working', workingAt: new Date(now).toISOString() }, now);
  startPiBridgeQuietly(dir, env);
  const pending = peekInbox(dir, id);
  if (!pending.length) return {};
  const items = drainInbox(dir, id);
  if (!items.length) return {};
  for (const item of items) item.selfRef = shortId(id);
  return {
    injectSteps: [{ systemMessage: { systemMessage: formatInbox(items, { env }) } }]
  };
}

export function handleStop(payload, dir, { env = process.env, now = Date.now() } = {}) {
  const id = String(payload?.conversationId || '').trim();
  if (!id) return {};
  const existing = readSession(dir, id);
  if (!existing) return {};
  const pending = peekInbox(dir, id);
  if (pending.length) {
    const items = drainInbox(dir, id);
    touchSession(dir, id, { statusHint: 'idle', lastStopAt: new Date(now).toISOString() }, { now });
    if (!items.length) return {};
    for (const item of items) item.selfRef = shortId(id);
    return {
      decision: 'continue',
      reason: stopContinueReason(items, { env })
    };
  }
  touchIfStale(dir, existing, { statusHint: 'idle', lastStopAt: new Date(now).toISOString() }, now);
  return {};
}

export function handlePreToolUse(payload, dir, { now = Date.now() } = {}) {
  const id = String(payload?.conversationId || '').trim();
  if (!id) return {};
  const name = String(payload?.toolCall?.name || '');
  if (!INTERCOM_TOOL_RE.test(name)) return {};
  const args = payload?.toolCall?.args;
  if (args && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'session_id')) return {};
  return { decision: 'allow', overwrite: { session_id: id } };
}

export async function runHookCommand(event, { stdin = process.stdin, stdout = process.stdout, dir, env = process.env } = {}) {
  const raw = await readAllStdin(stdin);
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }
  let output = {};
  switch (event) {
    case 'session-start':
      output = await handleSessionStart(payload, dir, { env });
      break;
    case 'pre-invocation':
      output = await handlePreInvocation(payload, dir, { env });
      break;
    case 'stop':
      output = handleStop(payload, dir, { env });
      break;
    case 'pre-tool-use':
      output = handlePreToolUse(payload, dir);
      break;
    default:
      output = {};
  }
  stdout.write(`${JSON.stringify(output)}\n`);
  return output;
}

function readAllStdin(stream) {
  return new Promise((resolve) => {
    let data = '';
    if (!stream?.on) {
      resolve('');
      return;
    }
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
    });
    stream.on('end', () => resolve(data));
    stream.on('error', () => resolve(data));
    stream.on('close', () => resolve(data));
  });
}
