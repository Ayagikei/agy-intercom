import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import { registerFromHook } from '../lib/service.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'bin', 'agy-intercom.mjs'), ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cli timeout: ${args.join(' ')}`));
    }, 8000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test('CLI list hides other projects by default and expands them with --all-projects', async (t) => {
  const a = uuid(1);
  const b = uuid(2);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: a, title: '甲会话', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: b, title: '乙会话', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'IDLE' })
    ]
  });
  await registerFromHook(fx.dataDir, { conversationId: a, cwd: '/w/proj-a' }, { env: fx.env });
  await registerFromHook(fx.dataDir, { conversationId: b, cwd: '/w/proj-b' }, { env: fx.env });
  const hidden = await runCli(['list', '--self', a.slice(0, 8)], fx.env);
  assert.equal(hidden.status, 0, hidden.stderr);
  assert.match(hidden.stdout, /other_projects \(hidden: 1 projects \/ 1 sessions/);
  assert.ok(!hidden.stdout.includes('乙会话'));

  const all = await runCli(['list', '--self', a.slice(0, 8), '--all-projects'], fx.env);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /\[proj-b\]/);
  assert.ok(all.stdout.includes('乙会话'));

  const scoped = await runCli(['list', '--self', a.slice(0, 8), '--scope', 'all'], fx.env);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.ok(scoped.stdout.includes('乙会话'));

  const bad = await runCli(['list', '--self', a.slice(0, 8), '--scope', 'world'], fx.env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /bad_scope/);
});

test('CLI fractional hours and history do not enable implicit wake', async t => {
  const a = uuid(1), b = uuid(2);
  const fx = await createFixture(t, { conversations: [
    convSpec({ id: a, title: 'sender', cwd: '/demo', status: 'RUNNING' }),
    convSpec({ id: b, title: 'old', cwd: '/demo', lastModified: new Date(Date.now() - 600_000).toISOString() })
  ] });
  for (const [window, count] of [['0', 0], ['0.1', 0], ['0.25', 1]]) {
    const result = await runCli(['list', '--self', a, '--recent-hours', window, '--json'], fx.env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).counts.peers, count);
  }
  const result = await runCli(['send', b, 'hello', '--from', a], fx.env);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'wake_confirmation_required');
  assert.equal(fx.readLog(), '');
});

test('CLI feedback appends to feedback.md and --list prints the document', async (t) => {
  const a = uuid(1);
  const fx = await createFixture(t, { conversations: [] });
  await registerFromHook(fx.dataDir, { conversationId: a, cwd: '/w/proj-a' }, { env: fx.env });
  const added = await runCli(
    [
      'feedback',
      '--category', 'lease_coordination',
      '--symptom', 'expired lease still shown as held',
      '--tool', 'intercom_leases',
      '--error-code', 'bad_scope',
      '--fallback', 'no',
      '--suggestion', 'check expiresAt filter',
      '--session', a.slice(0, 8)
    ],
    fx.env
  );
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /Feedback appended/);
  const file = `${fx.dataDir}/feedback.md`;
  const text = readFileSync(file, 'utf8');
  assert.ok(text.includes('[lease_coordination] expired lease still shown as held'));
  assert.ok(text.includes(`session=${a.slice(0, 8)}`));
  assert.ok(text.includes('tool=intercom_leases'));
  assert.ok(text.includes('suggestion=check expiresAt filter'));

  const listed = await runCli(['feedback', '--list'], fx.env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes('[lease_coordination] expired lease still shown as held'));

  const bad = await runCli(['feedback', '--category', 'other'], fx.env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /empty_symptom/);
});
