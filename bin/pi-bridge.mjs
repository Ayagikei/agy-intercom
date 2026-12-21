#!/usr/bin/env node
import { readFileSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../lib/paths.mjs';
import { createPiBridgeRuntime } from '../lib/pi-bridge-runtime.mjs';
import { piBridgePidFile, writePiBridgePid } from '../lib/pi-adapter.mjs';

function cleanupPid(dir, pid) {
  try {
    const raw = JSON.parse(readFileSync(piBridgePidFile(dir), 'utf8'));
    if (raw?.pid === pid) rmSync(piBridgePidFile(dir), { force: true });
  } catch {
    // ignore missing / replaced pid file
  }
}

export async function runPiBridgeDaemon({ dir = dataDir(), env = process.env } = {}) {
  writePiBridgePid(dir, process.pid);
  const runtime = createPiBridgeRuntime({ dir, env });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await runtime.disconnectAll().catch(() => {});
    cleanupPid(dir, process.pid);
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const tick = async () => {
    if (stopped) return;
    let result;
    try {
      result = await runtime.syncOnce();
    } catch (err) {
      result = { socketMissing: true, eligible: 0, connections: 0, error: String(err?.message || err) };
    }
    if (result.socketMissing || result.eligible === 0) {
      await runtime.disconnectAll().catch(() => {});
      cleanupPid(dir, process.pid);
      stopped = true;
      process.exit(0);
    }
    if (!stopped) setTimeout(tick, runtime.cfg.pollMs);
  };
  await tick();
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly && process.argv.includes('--daemon')) {
  runPiBridgeDaemon().catch((err) => {
    process.stderr.write(`agy-intercom pi-bridge: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
