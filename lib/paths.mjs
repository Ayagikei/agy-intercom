import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function dataDir(env = process.env) {
  const custom = String(env.AGY_INTERCOM_DATA_DIR || '').trim();
  if (custom) return custom;
  return join(homedir(), '.gemini', 'agy-intercom');
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function sessionFile(dir, id) {
  return join(dir, 'sessions', `${id}.json`);
}

export function leasesDir(dir) {
  return join(dir, 'leases');
}

export function inboxFile(dir, id) {
  return join(dir, 'inbox', `${id}.jsonl`);
}

export function askFile(dir, askId) {
  return join(dir, 'asks', `${askId}.json`);
}

export function replyFile(dir, askId) {
  return join(dir, 'replies', `${askId}.json`);
}

export function atomicWriteJson(path, value) {
  ensurePrivateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Cross-process mutex based on an atomic mkdir. Short critical sections only:
 * callers must never hold it while running network requests or waiting.
 */
export function withLock(dir, name, fn, { timeoutMs = 3000, staleMs = 15000 } = {}) {
  ensurePrivateDir(dir);
  const lockPath = join(dir, `.lock-${name}`);
  const started = Date.now();
  let acquired = false;
  for (;;) {
    try {
      mkdirSync(lockPath);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = existsSync(lockPath) ? statSync(lockPath) : null;
        if (stat && Date.now() - stat.mtimeMs > staleMs) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Another process may have removed the lock; retry.
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`intercom lock timeout: ${name}`);
      }
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) rmSync(lockPath, { recursive: true, force: true });
  }
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(sleepBuffer, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // Fallback spin wait.
    }
  }
}
