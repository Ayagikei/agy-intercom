#!/usr/bin/env node
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const linkMode = process.argv.includes('--link');
const target = join(homedir(), '.gemini', 'config', 'plugins', 'agy-intercom');
const copyItems = ['plugin.json', 'mcp_config.json', 'hooks.json', 'rules', 'bin', 'lib', 'assets', 'LICENSE', 'README.md'];

function fail(message) {
  process.stderr.write(`agy-intercom install: ${message}\n`);
  process.exit(1);
}

function isOurs(path) {
  if (!existsSync(path)) return false;
  try {
    if (lstatSync(path).isSymbolicLink()) {
      return resolve(dirname(path), readlinkSync(path)) === root;
    }
    const manifest = JSON.parse(readFileSync(join(path, 'plugin.json'), 'utf8'));
    return manifest?.name === 'agy-intercom';
  } catch {
    return false;
  }
}

mkdirSync(dirname(target), { recursive: true });
if (existsSync(target) && !isOurs(target)) {
  fail(`refusing to replace ${target}: it exists and is not agy-intercom.`);
}
if (existsSync(target)) rmSync(target, { recursive: true, force: true });

if (linkMode) {
  symlinkSync(root, target, 'dir');
  process.stdout.write(`linked ${target} -> ${root}\n`);
} else {
  mkdirSync(target, { recursive: true });
  for (const item of copyItems) {
    const source = join(root, item);
    if (!existsSync(source)) continue;
    cpSync(source, join(target, item), { recursive: true });
  }
  process.stdout.write(`copied plugin to ${target}\n`);
}
try {
  chmodSync(join(target, 'bin', 'agy-intercom.sh'), 0o755);
  chmodSync(join(target, 'bin', 'agy-intercom.mjs'), 0o755);
} catch {
  // Best effort: the plugin invokes the shell launcher through /bin/sh anyway.
}

process.stdout.write(
  [
    '',
    'Installed. Next steps:',
    '  1. Open [Antigravity Intercom](customization://agy-intercom) in Antigravity → Customizations → Installed.',
    '  2. Start a new conversation (or reload the app) so its SessionStart hook registers it.',
    '  3. Run `agy-intercom doctor` or ask the agent to call intercom_list.',
    ''
  ].join('\n')
);
