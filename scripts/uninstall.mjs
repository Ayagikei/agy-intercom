#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(homedir(), '.gemini', 'config', 'plugins', 'agy-intercom');

function fail(message) {
  process.stderr.write(`agy-intercom uninstall: ${message}\n`);
  process.exit(1);
}

function isOurs(path) {
  if (!existsSync(path)) return false;
  try {
    if (lstatSync(path).isSymbolicLink()) return resolve(dirname(path), readlinkSync(path)) === root;
    const manifest = JSON.parse(readFileSync(join(path, 'plugin.json'), 'utf8'));
    return manifest?.name === 'agy-intercom';
  } catch {
    return false;
  }
}

if (!existsSync(target)) {
  process.stdout.write(`no installed plugin at ${target}\n`);
} else if (!isOurs(target)) {
  fail(`refusing to remove ${target}: it is not agy-intercom.`);
} else {
  rmSync(target, { recursive: true, force: true });
  process.stdout.write(`removed ${target}\n`);
}
process.stdout.write('Session registry and leases live in ~/.gemini/agy-intercom (left in place; delete manually if you want them gone).\n');
