import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import { canonicalToolName, callTool, handleRpcRequest, TOOLS } from '../lib/mcp.mjs';
import { handleSessionStart } from '../lib/hooks.mjs';
import { registerFromHook } from '../lib/service.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('MCP initialize and tools/list advertise the intercom toolset', async () => {
  const init = await handleRpcRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { dir: '/tmp/none' });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'agy-intercom');
  assert.ok(init.result.capabilities.tools);

  const list = await handleRpcRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { dir: '/tmp/none' });
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'intercom_ask',
    'intercom_claim',
    'intercom_feedback',
    'intercom_leases',
    'intercom_list',
    'intercom_release',
    'intercom_reply',
    'intercom_send',
    'intercom_status',
    'intercom_wake',
    'intercom_whoami'
  ]);
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(tool.description.length > 20);
  }
  const listTool = TOOLS.find((tool) => tool.name === 'intercom_list');
  assert.deepEqual(listTool.inputSchema.properties.scope.enum, ['project', 'all']);
  assert.equal(listTool.inputSchema.properties.scope.default, 'project');
});

test('canonicalToolName accepts namespaced names from Antigravity', () => {
  assert.equal(canonicalToolName('intercom_list'), 'intercom_list');
  assert.equal(canonicalToolName('agy-intercom_intercom_claim'), 'intercom_claim');
  assert.equal(canonicalToolName('mcp__srv__intercom_send'), 'intercom_send');
  assert.equal(canonicalToolName('other_tool'), 'other_tool');
});

test('notifications produce no response and unknown methods return -32601', async () => {
  assert.equal(await handleRpcRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, { dir: '/tmp/none' }), null);
  const unknown = await handleRpcRequest({ jsonrpc: '2.0', id: 9, method: 'unknown/method' }, { dir: '/tmp/none' });
  assert.equal(unknown.error.code, -32601);
});

test('tools/call runs status, list, claim, release and lease tools end to end', async (t) => {
  const a = uuid(1);
  const b = uuid(2);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: a, title: '甲会话', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: b, title: '乙会话', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'IDLE' })
    ]
  });
  await handleSessionStart({ conversationId: a, cwd: '/w/proj-a' }, fx.dataDir, { env: fx.env });
  await handleSessionStart({ conversationId: b, cwd: '/w/proj-b' }, fx.dataDir, { env: fx.env });

  const opts = { dir: fx.dataDir, env: fx.env };
  const status = await callTool('intercom_status', { session_id: a.slice(0, 8), topic: '修列表', role: 'implement' }, opts);
  assert.equal(status.ok, true);
  assert.equal(status.self.topic, '修列表');
  const listed = await callTool('agy-intercom_intercom_list', { session_id: a.slice(0, 8) }, opts);
  assert.equal(listed.ok, true);
  assert.equal(listed.scope, 'project');
  assert.deepEqual(listed.groups.other_projects, []);
  assert.equal(listed.counts.hidden_other_projects, 1);
  assert.equal(listed.counts.hidden_other_sessions, 1);

  const listedAll = await callTool('agy-intercom_intercom_list', { session_id: a.slice(0, 8), scope: 'all' }, opts);
  assert.equal(listedAll.scope, 'all');
  assert.equal(listedAll.groups.other_projects[0].sessions[0].topic, '');
  assert.equal(listedAll.groups.other_projects[0].sessions[0].ref, b.slice(0, 8));

  const badScope = await callTool('intercom_list', { session_id: a.slice(0, 8), scope: 'world' }, opts);
  assert.equal(badScope.error.code, 'bad_scope');
  const claim = await callTool('intercom_claim', { session_id: a.slice(0, 8), resource: 'build:proj-a', purpose: '编译' }, opts);
  assert.equal(claim.granted, true);
  const blocked = await callTool('intercom_claim', { session_id: b.slice(0, 8), resource: 'build:proj-a' }, opts);
  assert.equal(blocked.granted, false);
  assert.equal(blocked.holder.ref, a.slice(0, 8));

  const leases = await callTool('intercom_leases', {}, opts);
  assert.equal(leases.leases.length, 1);
  assert.equal(leases.leases[0].resource, 'build:proj-a');

  const whoami = await callTool('intercom_whoami', { session_id: b.slice(0, 8) }, opts);
  assert.equal(whoami.self.ref, b.slice(0, 8));
  assert.equal(whoami.self.title, '乙会话');

  const released = await callTool('intercom_release', { session_id: a.slice(0, 8) }, opts);
  assert.deepEqual(released.released, ['build:proj-a']);

  const rpc = await handleRpcRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'intercom_leases', arguments: {} } }, opts);
  assert.equal(rpc.result.isError, false);
  assert.equal(JSON.parse(rpc.result.content[0].text).leases.length, 0);
});

test('tools/call unknown tool returns an isError MCP result', async () => {
  const rpc = await handleRpcRequest({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } }, { dir: '/tmp/none' });
  assert.equal(rpc.result.isError, true);
  assert.equal(JSON.parse(rpc.result.content[0].text).error.code, 'unknown_tool');
});

test('tools/call intercom_feedback appends tracked entries with session context', async (t) => {
  const id = uuid(1);
  const fx = await createFixture(t, {
    conversations: [convSpec({ id, title: '甲会话', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' })]
  });
  await registerFromHook(fx.dataDir, { conversationId: id, cwd: '/w/proj-a' }, { env: fx.env });
  const opts = { dir: fx.dataDir, env: fx.env };
  const res = await callTool(
    'agy-intercom_intercom_feedback',
    {
      session_id: id.slice(0, 8),
      category: 'session_resolution',
      symptom: 'default scope hides same-project sessions',
      detail: 'step 1: intercom_list\nstep 2: inspect counts',
      tool: 'intercom_list',
      error_code: 'bad_scope',
      fallback: 'no',
      suggestion: 'check projectKey comparison'
    },
    opts
  );
  assert.equal(res.ok, true);
  assert.equal(res.file, join(fx.dataDir, 'feedback.md'));
  const text = readFileSync(res.file, 'utf8');
  assert.match(text, /^# agy-intercom usage feedback/);
  assert.ok(text.includes('[session_resolution] default scope hides same-project sessions'));
  assert.ok(text.includes('plugin=0.1.0'));
  assert.ok(text.includes(`session=${id.slice(0, 8)} "甲会话"`));
  assert.ok(text.includes('tool=intercom_list'));
  assert.ok(text.includes('error=bad_scope'));
  assert.ok(text.includes('suggestion=check projectKey comparison'));
  assert.ok(text.includes('    step 1: intercom_list\n    step 2: inspect counts'));

  const second = await callTool('intercom_feedback', { category: 'other', symptom: 'second feedback' }, opts);
  assert.equal(second.ok, true);
  const after = readFileSync(res.file, 'utf8');
  assert.equal((after.match(/# agy-intercom usage feedback/g) || []).length, 1);
  assert.ok(after.includes('default scope hides same-project sessions'));
  assert.ok(after.includes('second feedback'));

  const empty = await callTool('intercom_feedback', { category: 'other', symptom: '   ' }, opts);
  assert.equal(empty.error.code, 'empty_symptom');
});

test('MCP server runs over stdio through the shell launcher', async (t) => {
  const fx = await createFixture(t, { conversations: [] });
  const child = spawn('/bin/sh', [join(repoRoot, 'bin', 'agy-intercom.sh'), 'mcp'], {
    env: { ...fx.env, PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c.toString();
  });
  child.stderr.on('data', (c) => {
    stderr += c.toString();
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  child.stdin.end();
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`mcp child timeout; stderr=${stderr}`)), 8000);
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, 'agy-intercom');
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 11);
  assert.ok(lines[1].result.tools.some(tool => tool.name === 'intercom_wake'));
});
