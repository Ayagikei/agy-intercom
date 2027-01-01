import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  decodeFileUri,
  isProcessAlive,
  normalizePath,
  oneLine,
  shortId
} from './util.mjs';

const SERVICE = 'exa.language_server_pb.LanguageServerService';
const HUB_CACHE_MS = 4000;

let hubCache = { at: 0, hubs: [] };

export function daemonDirs(env = process.env, home = homedir()) {
  const custom = String(env.AGY_INTERCOM_DAEMON_DIRS || '').trim();
  if (custom) {
    return custom
      .split(process.platform === 'win32' ? ';' : ':')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const gemini = join(home, '.gemini');
  const preferred = ['antigravity', 'antigravity-cli', 'antigravity-ide'];
  const dirs = [];
  for (const product of preferred) {
    const dir = join(gemini, product, 'daemon');
    if (existsSync(dir)) dirs.push(dir);
  }
  try {
    for (const entry of readdirSync(gemini)) {
      if (preferred.includes(entry)) continue;
      const dir = join(gemini, entry, 'daemon');
      if (existsSync(dir)) dirs.push(dir);
    }
  } catch {
    // ~/.gemini may not exist.
  }
  return dirs;
}

function processExe(pid) {
  try {
    if (process.platform === 'linux') {
      return execFileSync('readlink', ['-f', `/proc/${pid}/exe`], { encoding: 'utf8', timeout: 1500 }).trim();
    }
    if (process.platform === 'darwin') {
      return execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1500
      }).trim();
    }
  } catch {
    // Fall through: an unknown executable does not invalidate a live pid.
  }
  return '';
}

function looksLikeLanguageServer(exe) {
  const name = basename(String(exe || '')).toLowerCase();
  return !name || name.includes('language_server') || name === 'agy';
}

export function discoverHubs({ env = process.env, home = homedir(), refresh = false } = {}) {
  const now = Date.now();
  const customDirs = Boolean(String(env.AGY_INTERCOM_DAEMON_DIRS || '').trim());
  if (!refresh && !customDirs && now - hubCache.at < HUB_CACHE_MS) return hubCache.hubs;
  const found = [];
  const seen = new Set();
  for (const dir of daemonDirs(env, home)) {
    let files = [];
    try {
      files = readdirSync(dir).filter((f) => /^hub_.*\.json$/.test(f));
    } catch {
      continue;
    }
    for (const file of files) {
      const path = join(dir, file);
      let data;
      let mtime = 0;
      try {
        data = JSON.parse(readFileSync(path, 'utf8'));
        mtime = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      const pid = data?.pid;
      const port = data?.httpPort;
      const csrf = data?.csrfToken;
      if (!Number.isInteger(pid) || !Number.isInteger(port) || typeof csrf !== 'string' || !csrf) continue;
      if (seen.has(`${pid}:${port}`)) continue;
      if (!isProcessAlive(pid)) continue;
      const exe = processExe(pid);
      if (!customDirs && !looksLikeLanguageServer(exe)) continue;
      seen.add(`${pid}:${port}`);
      const product = basename(join(dir, '..'));
      found.push({
        pid,
        port,
        csrf,
        exe,
        product,
        mtime,
        preferred: product === 'antigravity' ? 0 : product === 'antigravity-cli' ? 1 : product === 'antigravity-ide' ? 2 : 3,
        version: String(data?.lsVersion || '')
      });
    }
  }
  found.sort((a, b) => a.preferred - b.preferred || b.mtime - a.mtime);
  if (!customDirs) hubCache = { at: now, hubs: found };
  return found;
}

export function invalidateHubCache() {
  hubCache = { at: 0, hubs: [] };
}

export async function hubRpc(hub, method, body = {}, { timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${hub.port}/${SERVICE}/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': hub.csrf,
        'x-antigravity-csrf-token': hub.csrf
      },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      throw new Error(`${method}: HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function summaryWorkspace(summary) {
  return summary?.workspaces?.[0] || summary?.trajectoryMetadata?.workspaces?.[0] || {};
}

export function normalizeSummary(id, summary, hub) {
  const ws = summaryWorkspace(summary);
  const cwd = decodeFileUri(ws.workspaceFolderAbsoluteUri || '');
  const gitRoot = decodeFileUri(ws.gitRootAbsoluteUri || '') || cwd;
  const repo = ws.repository || {};
  const projectKey = String(repo.computedName || gitRoot || cwd || 'unknown');
  const statusRaw = String(summary?.status || 'UNKNOWN');
  return {
    id,
    short: shortId(id),
    title: String(summary?.annotations?.title || summary?.summary || '').trim() || `untitled ${shortId(id)}`,
    status: statusRaw.replace(/^CASCADE_RUN_STATUS_/, '').toLowerCase() || 'unknown',
    worker: Boolean(summary?.trajectoryMetadata?.parentConversationId || Number(summary?.trajectoryMetadata?.nestingDepth) > 0),
    killed: summary?.killed === true,
    waiting: summary?.notFullyIdle === true && Number(summary?.backgroundTaskCount) > 0,
    cwd,
    gitRoot: normalizePath(gitRoot),
    projectKey,
    projectName: projectDisplayName(projectKey, cwd),
    branch: String(ws.branchName || ''),
    steps: Number(summary?.stepCount || 0),
    lastModified: String(summary?.lastModifiedTime || ''),
    lastUserInput: String(summary?.lastUserInputTime || ''),
    hubPort: hub?.port ?? null,
    hubProduct: hub?.product ?? ''
  };
}

export function projectDisplayName(projectKey, cwd = '') {
  const key = String(projectKey || '');
  if (key.includes('/')) return key.split('/').filter(Boolean).pop();
  if (key && key !== 'unknown') return key;
  return cwd ? basename(normalizePath(cwd)) : 'unknown';
}

/**
 * Live conversations across every reachable Antigravity language server.
 * Returns { conversations, hubs, errors }.
 */
export async function listLiveConversations({ env = process.env, home = homedir(), refresh = false } = {}) {
  const hubs = discoverHubs({ env, home, refresh });
  const conversations = [];
  const seen = new Set();
  const errors = [];
  for (const hub of hubs) {
    try {
      const data = await hubRpc(hub, 'GetAllCascadeTrajectories', {});
      const summaries = data?.trajectorySummaries || {};
      for (const [id, summary] of Object.entries(summaries)) {
        if (seen.has(id)) continue;
        seen.add(id);
        conversations.push(normalizeSummary(id, summary, hub));
      }
    } catch (err) {
      errors.push({ hub: `${hub.product}:${hub.port}`, message: String(err?.message || err) });
    }
  }
  conversations.sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)));
  return { conversations, hubs, errors };
}

function pickHubForConversation(hubPort, env = process.env) {
  const hubs = discoverHubs({ env, refresh: true });
  if (hubPort) {
    const match = hubs.find((h) => h.port === hubPort);
    if (match) return match;
  }
  return hubs[0] || null;
}

export function agentApiExe(hub, env = process.env) {
  if (env.AGY_INTERCOM_AGENTAPI_EXE) return String(env.AGY_INTERCOM_AGENTAPI_EXE);
  if (hub?.exe && existsSync(hub.exe)) return hub.exe;
  return '';
}

/**
 * Deliver a message into an Antigravity conversation through the app's own
 * `agentapi send-message`, which wakes idle sessions natively.
 */
export function nativeSend({ hubPort, recipientId, title, content, env = process.env, timeoutMs = 15000 }) {
  const hub = pickHubForConversation(hubPort, env);
  if (!hub) return { ok: false, code: 'no-hub', message: 'No running Antigravity app found' };
  const exe = agentApiExe(hub, env);
  if (!exe) return { ok: false, code: 'no-agentapi', message: 'Cannot locate the Antigravity language server binary' };
  const safeTitle = oneLine(title || 'agy-intercom', 60);
  const args = ['agentapi', 'send-message', `--title=${safeTitle}`, '--', recipientId, content];
  const result = spawnSync(exe, args, {
    env: {
      ...process.env,
      ...env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${hub.port}`,
      ANTIGRAVITY_CSRF_TOKEN: hub.csrf
    },
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true
  });
  if (result.error) {
    return { ok: false, code: 'spawn-failed', message: String(result.error.message || result.error) };
  }
  const stdout = String(result.stdout || '').trim();
  const stderr = String(result.stderr || '').trim();
  if (result.status !== 0) {
    const detail = oneLine(stderr || stdout, 400);
    return { ok: false, code: 'agentapi-failed', message: detail || `agentapi exited ${result.status}` };
  }
  return { ok: true, hubPort: hub.port, stdout: oneLine(stdout, 200) };
}
