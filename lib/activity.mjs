import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson } from './paths.mjs';
import { errorResult, isProcessAlive, sha256 } from './util.mjs';

const RECENT_MS = 60_000;

export function isAgyWakeEligible({ record, conv, now = Date.now(), windowMs = RECENT_MS } = {}) {
  if (!conv || conv.killed) return { eligible: false, reason: 'offline' };
  if (conv.worker) return { eligible: false, reason: 'worker' };
  if (String(conv.status).toLowerCase() === 'running') return { eligible: true, reason: 'active' };
  if (conv.waiting) return { eligible: false, reason: 'waiting' };

  // Only hook activity counts. Metadata edits and lookups can also touch lastSeenAt.
  if (record?.statusHint === 'working') {
    const at = Date.parse(record.workingAt || (!record.source && record.lastSeenAt));
    if (now >= at && now - at <= 15_000) return { eligible: true, reason: 'active_hint' };
  }
  if (windowMs > 0 && record?.lastStopAt) {
    const age = now - Date.parse(record.lastStopAt);
    if (age >= 0 && age <= Math.min(windowMs, RECENT_MS)) {
      return { eligible: true, reason: 'recently_stopped', remainingMs: Math.min(windowMs, RECENT_MS) - age };
    }
    return { eligible: false, reason: 'stopped_too_long_ago' };
  }
  return { eligible: false, reason: 'inactive' };
}

export function agyActivity(record, conv, now) {
  const { eligible, reason } = isAgyWakeEligible({ record, conv, now });
  if (eligible) return { activity: reason === 'recently_stopped' ? 'recent' : 'active', delivery: 'native' };
  if (reason === 'worker' || reason === 'offline') return { activity: reason, delivery: reason };
  if (reason === 'waiting' && record) return { activity: 'waiting', delivery: 'inbox' };
  return { activity: reason === 'waiting' ? 'waiting' : 'idle', delivery: 'confirmation_required' };
}

export function piActivity(peer, env) {
  // agy-pi-bridge publishes one lock per executing Pi session, not an AGY parent ID.
  const root = env.AGY_PI_BRIDGE_STATE_DIR || join(env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity'), 'plugin_state', 'agy-pi-bridge');
  const lock = readJson(join(root, 'session-' + sha256(peer.id)));
  if ((lock?.runId && isProcessAlive(lock.pid)) || /^subagent[:_-]/.test(peer.id)) {
    return { activity: 'worker', delivery: 'worker' };
  }
  if (/^(thinking\b|tool:|running\b)/i.test(peer.status)) return { activity: 'active', delivery: 'pi' };
  // Broker presence updates can refresh lastActivity without starting a model turn.
  return { activity: 'idle', delivery: 'confirmation_required' };
}

export function visiblePeer(view, includeAll, hours, now) {
  if (includeAll) return true;
  if (view.activity === 'worker' || view.activity === 'offline') return false;
  if (view.activity === 'active') return true;
  if (hours === 0) return false;
  if (hours === undefined && ['waiting', 'recent'].includes(view.activity)) return true;
  const age = now - Math.max(Date.parse(view.lastModified) || 0, Date.parse(view.lastSeenAt) || 0);
  return age >= 0 && age <= (hours === undefined ? RECENT_MS : hours * 3600_000);
}

export function deliveryError(target) {
  if (target.delivery === 'worker') {
    return errorResult('worker_target', 'Execution session; no parent was contacted. Coordinate only with a verified owner if needed.');
  }
  if (target.delivery === 'confirmation_required') {
    return errorResult('wake_confirmation_required', 'Not sent. History requires intercom_wake with the full ID and separate user approval. Do not wake for routine coordination.', { id: target.id });
  }
}
