import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const APP = 'agy-intercom';
export const VERSION = '0.1.0';
export const MAX_MESSAGE_CHARS = 12000;

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

export function shortId(id) {
  return String(id || '').slice(0, 8);
}

export function newId(prefix = 'msg') {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function clip(text, max = 200) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function oneLine(text, max = 120) {
  return clip(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}

export function cleanText(text, max = MAX_MESSAGE_CHARS) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

export function normalizePath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let out = raw.replace(/\\/g, '/');
  if (out.length > 1 && out.endsWith('/')) out = out.replace(/\/+$/, '');
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

export function decodeFileUri(uri) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (raw.startsWith('file://')) {
    try {
      return normalizePath(fileURLToPath(raw));
    } catch {
      return normalizePath(decodeURIComponent(raw.replace(/^file:\/\//, '')));
    }
  }
  return normalizePath(raw);
}

export function resolveRealPath(value) {
  const raw = String(value || '');
  if (!raw) return '';
  try {
    return normalizePath(realpathSync(raw));
  } catch {
    return normalizePath(raw);
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function safeJsonParse(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function frameMessage({ fromShort, fromTitle, kind, askId, body }) {
  const title = oneLine(fromTitle, 60) || 'untitled';
  const header = `[agy-intercom:${kind} from ${fromShort} "${title}"${askId ? ` askId=${askId}` : ''}]`;
  return `${header}\n${cleanText(body)}`;
}

export function errorResult(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}
