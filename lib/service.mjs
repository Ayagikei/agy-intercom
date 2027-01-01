import {
  appendMessageLog,
  createAsk,
  drainInbox,
  enqueueInbox,
  listLeases,
  listSessions,
  peekInbox,
  readAsk,
  readReply,
  readSession,
  releaseAllLeasesForSession,
  releaseLease,
  saveReply,
  touchSession,
  tryAcquireLease,
  upsertSession
} from './store.mjs';
import { listLiveConversations, nativeSend, projectDisplayName } from './hub.mjs';
import {
  cleanText,
  errorResult,
  frameMessage,
  newId,
  normalizePath,
  oneLine,
  shortId
} from './util.mjs';
import { askPiPeer, probePiSessions, publicPiPeer, sendPiPeer, sendPiReply } from './pi-adapter.mjs';
import { agyActivity, deliveryError, visiblePeer } from './activity.mjs';
import { confirmWake } from './confirm-wake.mjs';

const ACTIVE_TTL_MS = 24 * 60 * 60 * 1000;

const MAX_ASK_TIMEOUT_SEC = 150;
const DEFAULT_LEASE_TTL_SEC = 1800;
const MAX_LEASE_TTL_SEC = 24 * 60 * 60;
const MAX_WAIT_SEC = 120;
const POLL_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentCwd(env = process.env) {
  return normalizePath(env.PWD || process.cwd());
}

function sessionBrief(record) {
  return {
    ref: shortId(record.id),
    title: record.title || '',
    status: record.statusHint || '',
    projectName: record.projectName || '',
    cwd: record.cwd || ''
  };
}

function mergeSession(record, conv, now = Date.now()) {
  const base = conv || {};
  const cwd = normalizePath(base.cwd || record?.cwd || '');
  const projectKey = base.projectKey || record?.projectKey || cwd || 'unknown';
  return {
    id: record?.id || base.id,
    ref: shortId(record?.id || base.id),
    title: base.title || record?.title || `untitled ${shortId(record?.id || base.id)}`,
    status: conv ? base.status : 'offline',
    live: Boolean(conv && !conv.killed),
    ...agyActivity(record, conv, now),
    intercom: Boolean(record),
    cwd,
    projectKey,
    projectName: base.projectName || record?.projectName || projectDisplayName(projectKey, cwd),
    branch: base.branch || record?.branch || '',
    steps: base.steps ?? null,
    lastModified: base.lastModified || '',
    hubPort: base.hubPort ?? null,
    topic: record?.topic || '',
    role: record?.role || '',
    note: record?.note || '',
    declaredState: record?.declaredState || '',
    registeredAt: record?.registeredAt || '',
    lastSeenAt: record?.lastSeenAt || '',
    lastStopAt: record?.lastStopAt || '',
    statusHint: record?.statusHint || '',
    leases: []
  };
}

function joinRegistries(dir, live, now = Date.now()) {
  const registry = listSessions(dir);
  const byId = new Map();
  const liveById = new Map(live.map((c) => [c.id, c]));
  for (const record of registry) {
    byId.set(record.id, mergeSession(record, liveById.get(record.id), now));
  }
  for (const conv of live) {
    if (!byId.has(conv.id)) byId.set(conv.id, mergeSession(null, conv, now));
  }
  return [...byId.values()];
}

function publicSession(view, selfId) {
  return {
    ref: view.ref,
    id: view.id,
    title: view.title,
    status: view.status,
    intercom: view.intercom,
    self: Boolean(selfId && view.id === selfId),
    projectName: view.projectName,
    projectKey: view.projectKey,
    cwd: view.cwd,
    branch: view.branch,
    topic: view.topic,
    role: view.role,
    note: view.note,
    declaredState: view.declaredState,
    lastSeenAt: view.lastSeenAt,
    lastModified: view.lastModified,
    steps: view.steps,
    activity: view.activity,
    delivery: view.delivery,
    runtime: view.runtime || 'agy',
    ...(view.piModel ? { piModel: view.piModel } : {}),
    leases: view.leases
  };
}

function decorateLeases(views, leases) {
  const bySession = new Map();
  for (const lease of leases) {
    if (!bySession.has(lease.sessionId)) bySession.set(lease.sessionId, []);
    bySession.get(lease.sessionId).push(lease.resource);
  }
  for (const view of views) {
    view.leases = [...new Set(bySession.get(view.id) || [])];
  }
}


function holderViewIn(dir, views, sessionId) {
  const view = views.find((v) => v.id === sessionId);
  if (view) {
    return {
      ref: view.ref,
      title: view.title,
      status: view.status,
      projectName: view.projectName,
      cwd: view.cwd
    };
  }
  const record = readSession(dir, sessionId) || null;
  return record
    ? {
        ref: shortId(record.id),
        title: record.title || '',
        status: record.statusHint || 'unknown',
        projectName: record.projectName || '',
        cwd: record.cwd || ''
      }
    : { ref: shortId(sessionId), title: '', status: 'unknown', projectName: '', cwd: '' };
}

/**
 * Resolve the calling session. Explicit id/env wins; otherwise fall back only
 * when the current workspace has exactly one recently active registered session.
 */
export function resolveSelfSync(dir, { sessionId = '', env = process.env, activeTtlMs = ACTIVE_TTL_MS, now = Date.now() } = {}) {
  const registry = listSessions(dir);
  const explicit = String(sessionId || env.AGY_INTERCOM_SESSION_ID || '').trim();
  if (explicit) {
    const exact = registry.find((r) => r.id === explicit);
    if (exact) return { self: exact, candidates: [], explicit: true };
    const lower = explicit.toLowerCase();
    const byPrefix = registry.filter((r) => r.id.toLowerCase().startsWith(lower));
    if (byPrefix.length === 1) return { self: byPrefix[0], candidates: [], explicit: true };
    const byTitle = registry.filter((r) => String(r.title || '').toLowerCase().includes(lower));
    if (byTitle.length === 1) return { self: byTitle[0], candidates: [], explicit: true };
    return {
      self: null,
      candidates: registry.slice(0, 8).map(sessionBrief),
      reason: byPrefix.length > 1 || byTitle.length > 1 ? 'ambiguous' : 'unknown',
      explicit: true,
      explicitValue: explicit
    };
  }
  const cwd = currentCwd(env);
  const candidates = registry.filter((r) => {
    if (normalizePath(r.cwd) !== cwd) return false;
    const seen = Date.parse(r.lastSeenAt || r.registeredAt || 0) || 0;
    return now - seen <= activeTtlMs;
  });
  if (candidates.length === 1) return { self: candidates[0], candidates: [] };
  return {
    self: null,
    candidates: candidates.slice(0, 8).map(sessionBrief),
    reason: candidates.length > 1 ? 'ambiguous' : 'unregistered'
  };
}

function registerFromLiveConv(dir, conv, { now = Date.now(), existing = null } = {}) {
  return upsertSession(
    dir,
    conv.id,
    {
      title: conv.title,
      cwd: conv.cwd,
      workspacePaths: conv.cwd ? [conv.cwd] : existing?.workspacePaths || [],
      projectKey: conv.projectKey,
      projectName: conv.projectName,
      gitRoot: conv.gitRoot,
      branch: conv.branch,
      model: existing?.model || '',
      source: existing?.source || 'mcp',
      statusHint: existing?.statusHint || (conv.status === 'running' ? 'working' : 'idle')
    },
    { now }
  );
}

/**
 * Async variant: if an explicit id names a live conversation that has not run
 * the SessionStart hook yet, register it now so every tool still works.
 */
export async function resolveSelf(dir, { sessionId = '', env = process.env, live = null, now = Date.now() } = {}) {
  const resolution = resolveSelfSync(dir, { sessionId, env, now });
  if (resolution.self) return resolution;
  const explicit = resolution.explicit ? resolution.explicitValue : '';
  if (!explicit) return resolution;
  let conversations = live;
  if (!conversations) {
    try {
      conversations = (await listLiveConversations({ env })).conversations;
    } catch {
      conversations = [];
    }
  }
  const lower = explicit.toLowerCase();
  const exact = conversations.find((c) => c.id === explicit);
  const prefix = exact ? [] : conversations.filter((c) => c.id.toLowerCase().startsWith(lower));
  const byTitle = exact || prefix.length ? [] : conversations.filter((c) => c.title.toLowerCase().includes(lower));
  const conv = exact || (prefix.length === 1 ? prefix[0] : null) || (byTitle.length === 1 ? byTitle[0] : null);
  if (conv) {
    const record = registerFromLiveConv(dir, conv, { now, existing: readSession(dir, conv.id) });
    return { self: record, candidates: [], explicit: true };
  }
  return resolution;
}

function selfFailure(resolution) {
  const hint = resolution.candidates?.length
    ? 'Pass session_id with the caller session ref from the SessionStart message or intercom_list.'
    : 'Call intercom_list once; if still unresolved, pass session_id from the SessionStart message.';
  return errorResult(
    resolution.reason === 'ambiguous' ? 'ambiguous_session' : 'session_required',
    'Cannot determine the calling intercom session.',
    { candidates: resolution.candidates || [], hint }
  );
}

async function requireSelf(dir, sessionId, env, now, live = null) {
  const resolution = await resolveSelf(dir, { sessionId, env, live, now });
  if (!resolution.self) return { error: selfFailure(resolution) };
  return { self: resolution.self };
}

export async function registerFromHook(dir, payload, { env = process.env, now = Date.now() } = {}) {
  const id = String(payload?.conversationId || '').trim();
  const cwd = normalizePath(payload?.cwd || payload?.workspacePaths?.[0] || '');
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(id)) {
    return { ok: false, error: 'invalid conversationId' };
  }
  const existing = readSession(dir, id);
  let conv = null;
  try {
    const { conversations } = await listLiveConversations({ env });
    conv = conversations.find((c) => c.id === id) || null;
  } catch {
    conv = null;
  }
  const record = upsertSession(
    dir,
    id,
    {
      title: conv?.title || existing?.title || '',
      cwd: cwd || conv?.cwd || existing?.cwd || '',
      workspacePaths: Array.isArray(payload?.workspacePaths) ? payload.workspacePaths : existing?.workspacePaths || [],
      projectKey: conv?.projectKey || existing?.projectKey || cwd || 'unknown',
      projectName: conv?.projectName || existing?.projectName || projectDisplayName(conv?.projectKey || existing?.projectKey || cwd, cwd),
      gitRoot: conv?.gitRoot || existing?.gitRoot || '',
      branch: conv?.branch || existing?.branch || '',
      model: String(payload?.modelName || existing?.model || ''),
      source: existing?.source || 'hook',
      statusHint: 'working',
      workingAt: payload.source === 'cli' ? '' : new Date(now).toISOString()
    },
    { now }
  );
  return { ok: true, session: record, newlyRegistered: !existing };
}

export async function ensureSessionFromHook(dir, payload, { env = process.env, now = Date.now() } = {}) {
  const id = String(payload?.conversationId || '').trim();
  if (!id) return { ok: false, session: null, newlyRegistered: false };
  const existing = readSession(dir, id);
  if (existing) {
    touchSession(dir, id, {}, { now });
    return { ok: true, session: existing, newlyRegistered: false };
  }
  return registerFromHook(dir, payload, { env, now });
}

function upsertSessionQuiet(dir, id, patch) {
  try {
    return upsertSession(dir, id, patch);
  } catch {
    return readSession(dir, id);
  }
}

export async function listSessionsView(dir, { sessionId = '', includeAll = false, recentHours, scope = 'project', env = process.env, now = Date.now() } = {}) {
  if (recentHours !== undefined && (typeof recentHours !== 'number' || !Number.isFinite(recentHours) || recentHours < 0)) {
    return errorResult('bad_recent_hours', 'recent_hours must be a non-negative number; 0 lists active work only.');
  }
  const requestedScope = scope === undefined || scope === null || scope === '' ? 'project' : String(scope).trim().toLowerCase();
  if (!['project', 'all'].includes(requestedScope)) {
    return errorResult('bad_scope', 'scope must be "project" (default) or "all".');
  }
  const { conversations: live, errors } = await listLiveConversations({ env });
  const resolution = await resolveSelf(dir, { sessionId, env, live, now });
  let selfRecord = resolution.self;
  if (selfRecord) {
    const conv = live.find((c) => c.id === selfRecord.id);
    if (conv && conv.title && conv.title !== selfRecord.title) {
      selfRecord = upsertSessionQuiet(dir, selfRecord.id, { title: conv.title }) || selfRecord;
    }
  }
  const views = joinRegistries(dir, live, now);
  const leases = listLeases(dir, { now });
  decorateLeases(views, leases);
  const selfId = selfRecord?.id || null;

  const filtered = views.filter(v => v.id === selfId || visiblePeer(v, includeAll, recentHours, now));
  const piProbe = await probePiSessions({ self: selfRecord || { cwd: currentCwd(env) }, env });
  const piViews = (piProbe.peers || []).map(p => publicPiPeer(p, env))
    .filter(v => visiblePeer(v, includeAll, recentHours, now));
  const selfView = selfId
    ? publicSession(filtered.find((v) => v.id === selfId) || mergeSession(selfRecord, live.find((c) => c.id === selfId)), selfId)
    : null;
  const others = [...filtered.filter((v) => !selfId || v.id !== selfId), ...piViews];

  const groups = { same_cwd: [], same_project_other_cwd: [], other_projects: [] };
  if (selfView) {
    for (const v of others) {
      if (v.cwd && v.cwd === selfView.cwd) groups.same_cwd.push(publicSession(v, selfId));
      else if (v.projectKey === selfView.projectKey || (v.runtime === 'pi' && v.projectName && v.projectName === selfView.projectName)) groups.same_project_other_cwd.push(publicSession(v, selfId));
    }
  }
  const otherMap = new Map();
  for (const v of others) {
    if (selfView && (v.cwd === selfView.cwd || v.projectKey === selfView.projectKey || (v.runtime === 'pi' && v.projectName && v.projectName === selfView.projectName))) continue;
    if (!otherMap.has(v.projectKey)) otherMap.set(v.projectKey, { projectName: v.projectName, projectKey: v.projectKey, sessions: [] });
    otherMap.get(v.projectKey).sessions.push(publicSession(v, selfId));
  }
  const allOtherGroups = [...otherMap.values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
  const fallbackToAll = !selfView && requestedScope === 'project';
  const effectiveScope = requestedScope === 'all' || fallbackToAll ? 'all' : 'project';
  const hiddenGroups = effectiveScope === 'project' ? allOtherGroups : [];
  groups.other_projects = effectiveScope === 'all' ? allOtherGroups : [];
  const hiddenProjects = hiddenGroups.length;
  const hiddenSessions = hiddenGroups.reduce((n, g) => n + g.sessions.length, 0);

  const leaseViews = leases.map((lease) => ({
    resource: lease.resource,
    purpose: lease.purpose || '',
    expiresAt: new Date(lease.expiresAt).toISOString(),
    remaining_sec: Math.max(0, Math.round((lease.expiresAt - now) / 1000)),
    holder: holderViewIn(dir, views, lease.sessionId)
  }));
  const total = groups.same_cwd.length + groups.same_project_other_cwd.length + groups.other_projects.reduce((n, g) => n + g.sessions.length, 0);
  const hints = [];
  if (!selfView) hints.push('Pass session_id (caller ref) to intercom_* tools; see candidates or the SessionStart identity message.');
  if (fallbackToAll) hints.push('Could not resolve the calling session; temporarily showing all projects. Pass session_id to restore the default same-project filter.');
  if (effectiveScope === 'project' && hiddenSessions > 0) hints.push('Other-project sessions are hidden; use intercom_list({ scope: "all" }) (CLI --all-projects) to view them. The lease list remains global.');

  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    scope: effectiveScope,
    scopeFallback: fallbackToAll ? 'session_unresolved' : undefined,
    self: selfView || {
      resolved: false,
      reason: resolution.reason || 'unknown',
      candidates: resolution.candidates || []
    },
    counts: {
      peers: total,
      leases: leaseViews.length,
      hidden_other_projects: hiddenProjects,
      hidden_other_sessions: hiddenSessions,
      pi_peers: piViews.length
    },
    groups,
    leases: leaseViews,
    hubErrors: errors.length ? errors : undefined,
    piErrors: piProbe.ok ? undefined : [piProbe.error],
    hint: hints.length ? hints.join(' ') : undefined
  };
}

function resolveTarget(ref, views) {
  const raw = String(ref || '').trim();
  if (!raw) return { error: errorResult('missing_target', 'Recipient is required (session ref, full id, or unique title).') };
  const lower = raw.toLowerCase();
  const exact = views.find((v) => v.id === raw);
  if (exact) return { target: exact };
  const prefix = views.filter((v) => v.id.toLowerCase().startsWith(lower));
  if (prefix.length === 1) return { target: prefix[0] };
  if (prefix.length > 1) {
    return { error: errorResult('ambiguous_target', `Recipient "${raw}" matches several sessions.`, { candidates: prefix.slice(0, 8).map(candidateBrief) }) };
  }
  const titleExact = views.filter((v) => v.title.toLowerCase() === lower);
  if (titleExact.length === 1) return { target: titleExact[0] };
  const titleHits = views.filter((v) => v.title.toLowerCase().includes(lower));
  if (titleHits.length === 1) return { target: titleHits[0] };
  if (titleHits.length > 1) {
    return { error: errorResult('ambiguous_target', `Recipient "${raw}" matches several titles.`, { candidates: titleHits.slice(0, 8).map(candidateBrief) }) };
  }
  return { error: errorResult('target_not_found', `No live or registered session matches "${raw}".`, { hint: 'Call intercom_list to see sessions.' }) };
}

function candidateBrief(v) {
  return { ref: v.ref, title: v.title, status: v.status, projectName: v.projectName, cwd: v.cwd, intercom: v.intercom };
}

function selfEnvelopeMeta(self) {
  return { fromShort: shortId(self.id), fromTitle: oneLine(self.title || self.topic || 'session', 60) };
}

function compactPeer(view) {
  return {
    ref: view.ref,
    title: view.title,
    status: view.status,
    intercom: view.intercom,
    projectName: view.projectName,
    cwd: view.cwd
  };
}

function nativeSendSafe(args) {
  try {
    return nativeSend(args);
  } catch (err) {
    return { ok: false, code: 'native-exception', message: String(err?.message || err) };
  }
}

async function deliver({ dir, recipient, envelope, kind, askId, messageId, from, body, env }) {
  let nativeError;
  if (recipient.delivery === 'native') {
    const native = nativeSendSafe({
      hubPort: recipient.hubPort,
      recipientId: recipient.id,
      title: `Intercom - ${shortId(from.id)}`,
      content: envelope,
      env
    });
    if (native.ok) return { delivered: 'native', hubPort: native.hubPort };
    nativeError = { code: native.code, message: native.message };
  }
  enqueueInbox(dir, recipient.id, {
    id: messageId, kind, askId: askId || '', from: from.id, ...selfEnvelopeMeta(from), body,
    createdAt: new Date().toISOString(),
    nativeError: nativeError && `${nativeError.code}: ${nativeError.message}`
  });
  return {
    delivered: 'inbox', queued: true, nativeError,
    recipientHooked: Boolean(recipient.intercom)
  };
}

function logPi(dir, self, to, type, body, result) {
  const at = new Date().toISOString();
  if (result.ok) {
    appendMessageLog(dir, { type, id: result.messageId, at, from: self.id, to: result.to?.id, delivery: 'pi', body });
  } else {
    appendMessageLog(dir, { type, at, from: self.id, to, delivery: 'failed', error: result.error.code });
  }
  return result;
}

// Wake is a separate action: no MCP argument or persistent preference can stand in for consent.
export async function wakePeer(dir, { fromSessionId, to, message, env = process.env }, confirm = confirmWake) {
  const body = cleanText(message);
  if (!body) return errorResult('empty_message', 'message must be non-empty.');
  const { self, error } = await requireSelf(dir, fromSessionId, env, Date.now());
  if (error) return error;
  const address = String(to || '').trim();
  const pi = address.startsWith('pi:');
  const id = pi ? address.slice(3) : address;
  const views = pi
    ? (await probePiSessions({ self, env })).peers.map(p => publicPiPeer(p, env))
    : joinRegistries(dir, (await listLiveConversations({ env })).conversations);
  const target = views.find(v => v.id === id);
  if (!target) return errorResult('full_id_required', 'Use the exact full ID from intercom_list, with pi: for Pi.');
  if (id === self.id) return errorResult('self_send', 'Cannot wake your own session.');
  if (!['confirmation_required', 'inbox'].includes(target.delivery)) {
    return errorResult('not_wakeable', 'Only a reachable idle or waiting peer can be woken. Use send for active peers.');
  }
  try {
    if (await confirm({ target, body, env }) !== true) return errorResult('wake_cancelled', 'Wake cancelled. Nothing sent.');
  } catch {
    return errorResult('confirmation_unavailable', 'Cannot request local confirmation. Nothing sent; use the interactive CLI.');
  }
  if (pi) {
    const result = await sendPiPeer({ self, to: address, message: body, env }, id);
    return logPi(dir, self, to, 'wake', body, result);
  }
  const fresh = (await listLiveConversations({ env, refresh: true })).conversations.find(c => c.id === id);
  if (!fresh || fresh.worker || fresh.killed) return errorResult('target_changed', 'The confirmed session is no longer available.');
  return sendAgyMessage(dir, self, { ...mergeSession(readSession(dir, id), fresh), delivery: 'native' }, body, env, 'wake');
}

export async function sendToPeer(dir, { fromSessionId, to, message, env = process.env } = {}) {
  const now = Date.now();
  const live = (await listLiveConversations({ env })).conversations;
  const { self, error } = await requireSelf(dir, fromSessionId, env, now, live);
  if (error) return error;
  const body = cleanText(message);
  if (!body) return errorResult('empty_message', 'message must be non-empty.');
  if (/^pi:/i.test(String(to || '').trim())) {
    const piResult = await sendPiPeer({ self, to, message: body, env });
    return logPi(dir, self, to, 'message', body, piResult);
  }
  const views = joinRegistries(dir, live);
  const resolved = resolveTarget(to, views);
  if (resolved.error) {
    if (resolved.error?.error?.code === 'target_not_found' || resolved.error?.code === 'target_not_found') {
      const piResult = await sendPiPeer({ self, to, message: body, env });
      if (!['pi_unavailable', 'pi_disabled'].includes(piResult.error?.code)) return logPi(dir, self, to, 'message', body, piResult);
    }
    return resolved.error;
  }
  const target = resolved.target;
  if (target.id === self.id) return errorResult('self_send', 'Sending to your own session is not useful; choose another session.');
  if (!target.live) {
    return errorResult('target_not_live', `Session ${target.ref} ("${target.title}") is not currently open in Antigravity.`, { target: compactPeer(target) });
  }
  const blocked = deliveryError(target);
  if (blocked) return blocked;
  return sendAgyMessage(dir, self, target, body, env, 'message');
}

async function sendAgyMessage(dir, self, target, body, env, type) {
  const messageId = newId('msg');
  const envelope = frameMessage({ ...selfEnvelopeMeta(self), kind: 'message', body });
  const delivery = await deliver({ dir, recipient: target, envelope, kind: 'message', messageId, from: self, body, env });
  appendMessageLog(dir, { type, id: messageId, at: new Date().toISOString(), from: self.id, to: target.id, delivery: delivery.delivered, body });
  return {
    ok: true,
    messageId,
    delivered: delivery.delivered,
    queued: Boolean(delivery.queued),
    nativeError: delivery.nativeError,
    to: compactPeer(target),
    note: delivery.delivered === 'native'
      ? 'Handed to Antigravity. This does not mean the peer acted.'
      : 'Queued without waking; the next recipient hook can collect the message.'
  };
}

export async function askPeer(dir, { fromSessionId, to, question, timeoutSec = 60, env = process.env } = {}) {
  const now = Date.now();
  const live = (await listLiveConversations({ env })).conversations;
  const { self, error } = await requireSelf(dir, fromSessionId, env, now, live);
  if (error) return error;
  const body = cleanText(question);
  if (!body) return errorResult('empty_question', 'question must be non-empty.');
  if (/^pi:/i.test(String(to || '').trim())) {
    const piResult = await askPiPeer({ self, to, question: body, timeoutSec, env });
    return logPi(dir, self, to, 'pi_ask', body, piResult);
  }
  const views = joinRegistries(dir, live);
  const resolved = resolveTarget(to, views);
  if (resolved.error) {
    if (resolved.error?.error?.code === 'target_not_found' || resolved.error?.code === 'target_not_found') {
      const piResult = await askPiPeer({ self, to, question: body, timeoutSec, env });
      if (!['pi_unavailable', 'pi_disabled'].includes(piResult.error?.code)) return logPi(dir, self, to, 'pi_ask', body, piResult);
    }
    return resolved.error;
  }
  const target = resolved.target;
  if (target.id === self.id) return errorResult('self_send', 'Asking your own session is not useful; choose another session.');
  if (!target.live) {
    return errorResult('target_not_live', `Session ${target.ref} ("${target.title}") is not currently open in Antigravity.`, { target: compactPeer(target) });
  }
  const blocked = deliveryError(target);
  if (blocked) return blocked;
  const ask = createAsk(dir, { from: self.id, to: target.id, question: body, now });
  const messageId = newId('msg');
  const envelope = frameMessage({
    ...selfEnvelopeMeta(self),
    kind: 'ask',
    askId: ask.askId,
    body: `${body}\n\n[Reply with intercom_reply({ ask_id: "${ask.askId}", session_id: "${target.ref}", message: "..." }).]`
  });
  const delivery = await deliver({ dir, recipient: target, envelope, kind: 'ask', askId: ask.askId, messageId, from: self, body, env });
  appendMessageLog(dir, { type: 'ask', id: messageId, askId: ask.askId, at: new Date().toISOString(), from: self.id, to: target.id, delivery: delivery.delivered, body });
  const seconds = Math.min(MAX_ASK_TIMEOUT_SEC, Math.max(0, Number(timeoutSec) || 0));
  if (seconds > 0) {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      const reply = readReply(dir, ask.askId);
      if (reply) {
        return {
          ok: true,
          answered: true,
          askId: ask.askId,
          to: compactPeer(target),
          delivered: delivery.delivered,
          reply: reply.message,
          from: { ref: reply.fromShort || shortId(reply.from), title: reply.fromTitle || '' },
          answeredAt: reply.createdAt
        };
      }
      await sleep(Math.min(POLL_MS, Math.max(50, deadline - Date.now())));
    }
  }
  return {
    ok: true,
    answered: false,
    askId: ask.askId,
    to: compactPeer(target),
    delivered: delivery.delivered,
    queued: Boolean(delivery.queued),
    note: 'No reply within the wait window. The question stays pending; a late reply can arrive natively or in the hook inbox.'
  };
}

export async function replyToAsk(dir, { fromSessionId, askId, message, env = process.env } = {}) {
  const now = Date.now();
  const id = String(askId || '').trim();
  if (!id) return errorResult('missing_ask_id', 'ask_id is required.');
  const ask = readAsk(dir, id);
  if (!ask) return errorResult('ask_not_found', `No pending ask with id ${id}.`);
  const live = (await listLiveConversations({ env })).conversations;
  const { self, error } = await requireSelf(dir, fromSessionId, env, now, live);
  if (error) return error;
  if (ask.to !== self.id) {
    return errorResult('not_addressee', 'This ask belongs to another session.', { ask: { askId: ask.askId, from: shortId(ask.from), to: shortId(ask.to) } });
  }
  const existing = readReply(dir, id);
  if (existing) {
    return { ok: true, askId: id, alreadyAnswered: true, reply: existing.message, to: { ref: shortId(ask.from), title: existing.toTitle || '' } };
  }
  const body = cleanText(message);
  if (!body) return errorResult('empty_message', 'message must be non-empty.');
  if (ask.transport === 'pi') {
    const piReply = await sendPiReply({ self, toPiId: ask.piFromId || ask.from, replyTo: ask.piMessageId, text: body, env });
    if (!piReply.ok) return logPi(dir, self, ask.from, 'reply', body, piReply);
    const replyRecord = {
      askId: id,
      from: self.id,
      fromShort: shortId(self.id),
      fromTitle: oneLine(self.title || self.topic || '', 60),
      to: ask.from,
      toTitle: oneLine(ask.piFromName || `Pi ${shortId(ask.from)}`, 60),
      message: body,
      createdAt: new Date().toISOString()
    };
    saveReply(dir, id, replyRecord);
    appendMessageLog(dir, { type: 'reply', askId: id, at: new Date().toISOString(), from: self.id, to: ask.from, delivery: 'pi', body });
    return { ok: true, askId: id, delivered: 'pi', runtime: 'pi', messageId: piReply.messageId };
  }
  const liveAsker = live.find((c) => c.id === ask.from);
  const asker = mergeSession(readSession(dir, ask.from) || { id: ask.from }, liveAsker);
  const replyRecord = {
    askId: id,
    from: self.id,
    fromShort: shortId(self.id),
    fromTitle: oneLine(self.title || self.topic || '', 60),
    to: ask.from,
    toTitle: oneLine(asker.title || '', 60),
    message: body,
    createdAt: new Date().toISOString()
  };
  saveReply(dir, id, replyRecord);
  const envelope = frameMessage({ ...selfEnvelopeMeta(self), kind: 'reply', askId: id, body });

  const delivery = await deliver({ dir, recipient: asker, envelope, kind: 'reply', askId: id, messageId: newId('msg'), from: self, body, env });
  appendMessageLog(dir, { type: 'reply', askId: id, at: new Date().toISOString(), from: self.id, to: ask.from, delivery: delivery.delivered, body });
  return { ok: true, askId: id, delivered: delivery.delivered, queued: Boolean(delivery.queued), nativeError: delivery.nativeError };
}

export async function setMyStatus(dir, { fromSessionId, topic, role, note, declaredState, env = process.env } = {}) {
  const now = Date.now();
  const { self, error } = await requireSelf(dir, fromSessionId, env, now);
  if (error) return error;
  const patch = {};
  if (topic !== undefined) patch.topic = oneLine(topic, 160);
  if (role !== undefined) patch.role = oneLine(role, 40);
  if (note !== undefined) patch.note = oneLine(note, 500);
  if (declaredState !== undefined) {
    const value = oneLine(declaredState, 24).toLowerCase();
    if (value && !['working', 'idle', 'waiting', 'blocked'].includes(value)) {
      return errorResult('bad_state', 'declared_state must be one of: working, idle, waiting, blocked (or empty).');
    }
    patch.declaredState = value;
  }
  if (!Object.keys(patch).length) {
    return errorResult('empty_patch', 'Provide at least one of: topic, role, note, declared_state.');
  }
  const record = touchSession(dir, self.id, patch, { now });
  return {
    ok: true,
    self: {
      ref: shortId(self.id),
      title: record.title || '',
      topic: record.topic || '',
      role: record.role || '',
      note: record.note || '',
      declared_state: record.declaredState || ''
    }
  };
}

function validateResource(resource) {
  const value = String(resource || '').trim();
  if (!value) return { error: errorResult('missing_resource', 'resource is required, e.g. "build:my-project", "verify:my-project", "emulator:emulator-5554".') };
  if (value.length > 160) return { error: errorResult('resource_too_long', 'resource must be at most 160 characters.') };
  if (/[\x00-\x1f\x7f]/.test(value)) return { error: errorResult('bad_resource', 'resource contains control characters.') };
  return { value };
}

function holderViewFromStore(dir, lease) {
  const record = readSession(dir, lease.sessionId);
  return {
    ref: shortId(lease.sessionId),
    title: record?.title || '',
    status: record?.statusHint || 'unknown',
    projectName: record?.projectName || '',
    cwd: record?.cwd || '',
    purpose: lease.purpose || '',
    acquiredAt: new Date(lease.acquiredAt).toISOString(),
    expiresAt: new Date(lease.expiresAt).toISOString()
  };
}

export async function claimResource(dir, { fromSessionId, resource, purpose = '', ttlSec, waitSec = 0, env = process.env, nowFn = Date.now } = {}) {
  const now = nowFn();
  const { self, error } = await requireSelf(dir, fromSessionId, env, now);
  if (error) return error;
  const validated = validateResource(resource);
  if (validated.error) return validated.error;
  const ttl = Math.min(MAX_LEASE_TTL_SEC, Math.max(30, Number(ttlSec) || DEFAULT_LEASE_TTL_SEC));
  const wait = Math.min(MAX_WAIT_SEC, Math.max(0, Number(waitSec) || 0));
  if (purpose && String(purpose).length > 300) return errorResult('purpose_too_long', 'purpose must be at most 300 characters.');
  const deadline = now + wait * 1000;
  for (;;) {
    const attempt = tryAcquireLease(dir, { resource: validated.value, sessionId: self.id, purpose, ttlSec: ttl, now: nowFn() });
    if (attempt.granted) {
      return {
        ok: true,
        granted: true,
        renewed: attempt.renewed,
        resource: validated.value,
        holder: { ref: shortId(self.id), title: self.title || '' },
        purpose: attempt.lease.purpose,
        ttl_sec: ttl,
        expiresAt: new Date(attempt.lease.expiresAt).toISOString(),
        note: 'Lease granted. Call intercom_claim again before expiry to renew, and intercom_release when done.'
      };
    }
    if (nowFn() >= deadline) {
      return {
        ok: true,
        granted: false,
        resource: validated.value,
        holder: holderViewFromStore(dir, attempt.holder),
        retry_after_sec: Math.max(1, Math.round((attempt.holder.expiresAt - nowFn()) / 1000)),
        hint: 'Resource is held by another session. Work on something else or retry with wait_sec.'
      };
    }
    await sleep(Math.min(POLL_MS, Math.max(20, deadline - nowFn())));
  }
}

export async function releaseResource(dir, { fromSessionId, resource, env = process.env } = {}) {
  const now = Date.now();
  const { self, error } = await requireSelf(dir, fromSessionId, env, now);
  if (error) return error;
  if (resource !== undefined && String(resource).trim()) {
    const validated = validateResource(resource);
    if (validated.error) return validated.error;
    const result = releaseLease(dir, { resource: validated.value, sessionId: self.id, now });
    if (result.released) return { ok: true, released: [validated.value] };
    if (result.reason === 'held-by-other') {
      return errorResult('held_by_other', `${validated.value} is held by another session.`, { holder: holderViewFromStore(dir, result.holder) });
    }
    return { ok: true, released: [], note: result.reason === 'expired' ? 'Lease had already expired.' : 'You held no lease for that resource.' };
  }
  const released = releaseAllLeasesForSession(dir, self.id, { now });
  return { ok: true, released, note: released.length ? 'All your leases were released.' : 'You held no leases.' };
}

export async function leasesView(dir, { includeExpired = false, env = process.env } = {}) {
  const now = Date.now();
  const leases = listLeases(dir, { includeExpired, now });
  let views = [];
  try {
    const { conversations } = await listLiveConversations({ env });
    views = joinRegistries(dir, conversations);
  } catch {
    views = [];
  }
  return {
    ok: true,
    leases: leases.map((lease) => ({
      resource: lease.resource,
      holder: holderViewIn(dir, views, lease.sessionId),
      purpose: lease.purpose || '',
      acquiredAt: new Date(lease.acquiredAt).toISOString(),
      expiresAt: new Date(lease.expiresAt).toISOString(),
      remaining_sec: Math.max(0, Math.round((lease.expiresAt - now) / 1000)),
      expired: lease.expired
    }))
  };
}

export async function whoAmI(dir, { sessionId = '', env = process.env } = {}) {
  const now = Date.now();
  const { conversations: live } = await listLiveConversations({ env }).catch(() => ({ conversations: [] }));
  const resolution = await resolveSelf(dir, { sessionId, env, live, now });
  if (!resolution.self) return { ...selfFailure(resolution), whoami: true };
  const self = resolution.self;
  const conv = live.find((c) => c.id === self.id) || null;
  const leases = listLeases(dir, { now });
  const views = joinRegistries(dir, live);
  decorateLeases(views, leases);
  return {
    ok: true,
    self: {
      ref: shortId(self.id),
      id: self.id,
      title: conv?.title || self.title || '',
      status: conv?.status || 'offline',
      intercom: true,
      projectName: conv?.projectName || self.projectName || '',
      projectKey: conv?.projectKey || self.projectKey || '',
      cwd: conv?.cwd || self.cwd || '',
      branch: conv?.branch || self.branch || '',
      topic: self.topic || '',
      role: self.role || '',
      note: self.note || '',
      declared_state: self.declaredState || ''
    },
    leases: leases
      .filter((l) => l.sessionId === self.id)
      .map((l) => ({ resource: l.resource, expiresAt: new Date(l.expiresAt).toISOString(), remaining_sec: Math.max(0, Math.round((l.expiresAt - now) / 1000)) })),
    pendingInbox: peekInbox(dir, self.id).length,
    peers: views
      .filter((v) => v.id !== self.id && v.activity === 'active')
      .slice(0, 12)
      .map((v) => ({ ref: v.ref, title: v.title, projectName: v.projectName, intercom: v.intercom, leases: v.leases }))
  };
}

export { drainInbox };
