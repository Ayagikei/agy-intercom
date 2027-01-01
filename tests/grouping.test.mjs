import test from 'node:test';
import assert from 'node:assert/strict';
import { convSpec, createFixture, uuid } from './helpers.mjs';
import { registerFromHook, listSessionsView, setMyStatus } from '../lib/service.mjs';
import { listLiveConversations } from '../lib/hub.mjs';
import { enqueueInbox } from '../lib/store.mjs';

test('hub discovery reads titles, status, project, branch and workspace from trajectory summaries', async (t) => {
  const fx = await createFixture(t, {
    conversations: [convSpec({ id: uuid(1), title: '修复登录', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING', branch: 'feat/login' })]
  });
  const { conversations, errors } = await listLiveConversations({ env: fx.env });
  assert.equal(errors.length, 0);
  assert.equal(conversations.length, 1);
  const c = conversations[0];
  assert.equal(c.title, '修复登录');
  assert.equal(c.status, 'running');
  assert.equal(c.cwd, '/w/proj-a');
  assert.equal(c.projectKey, 'org/proj-a');
  assert.equal(c.projectName, 'proj-a');
  assert.equal(c.branch, 'feat/login');
});

test('list groups sessions into same_cwd, same_project_other_cwd and other_projects', async (t) => {
  const selfId = uuid(1);
  const sameCwdId = uuid(2);
  const worktreeId = uuid(3);
  const otherId = uuid(4);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: '主会话', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: sameCwdId, title: '同目录并行', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'IDLE' }),
      convSpec({ id: worktreeId, title: '另一个 worktree', cwd: '/w/proj-a/.worktrees/x', projectKey: 'org/proj-a', status: 'IDLE' }),
      convSpec({ id: otherId, title: '别的项目', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'RUNNING' })
    ]
  });
  for (const id of [selfId, sameCwdId, worktreeId, otherId]) {
    await registerFromHook(fx.dataDir, { conversationId: id, cwd: '/w/proj-a' }, { env: fx.env });
  }
  await setMyStatus(fx.dataDir, { fromSessionId: selfId, topic: '修会话列表', role: 'implement', env: fx.env });
  await enqueueInbox(fx.dataDir, sameCwdId, { id: 'm1', kind: 'message', from: uuid(9), fromShort: '0009aaaa', body: 'later' });

  const result = await listSessionsView(fx.dataDir, { sessionId: selfId, env: fx.env });
  assert.equal(result.scope, 'project');
  assert.equal(result.self.ref, selfId.slice(0, 8));
  assert.equal(result.self.topic, '修会话列表');
  assert.equal(result.self.role, 'implement');
  assert.equal(result.self.status, 'running');
  assert.equal(result.groups.same_cwd.length, 1);
  assert.equal(result.groups.same_cwd[0].ref, sameCwdId.slice(0, 8));
  assert.equal(result.groups.same_cwd[0].title, '同目录并行');
  assert.equal(result.groups.same_cwd[0].status, 'idle');
  assert.equal(result.groups.same_project_other_cwd.length, 1);
  assert.equal(result.groups.same_project_other_cwd[0].ref, worktreeId.slice(0, 8));
  assert.equal(result.groups.same_project_other_cwd[0].projectName, 'proj-a');
  assert.deepEqual(result.groups.other_projects, []);
  assert.equal(result.counts.hidden_other_projects, 1);
  assert.equal(result.counts.hidden_other_sessions, 1);
  assert.match(result.hint, /scope: "all"/);
  assert.deepEqual(result.leases, []);

  const allResult = await listSessionsView(fx.dataDir, { sessionId: selfId, env: fx.env, scope: 'all' });
  assert.equal(allResult.scope, 'all');
  assert.equal(allResult.groups.other_projects.length, 1);
  assert.equal(allResult.groups.other_projects[0].projectName, 'proj-b');
  assert.equal(allResult.groups.other_projects[0].sessions[0].ref, otherId.slice(0, 8));
  assert.equal(allResult.counts.hidden_other_projects, 0);
  assert.equal(allResult.counts.hidden_other_sessions, 0);
});

test('unregistered live conversations appear as intercom:false; old ones need include_all', async (t) => {
  const selfId = uuid(1);
  const recentId = uuid(2);
  const oldId = uuid(3);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: selfId, title: '自己', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING', lastModified: '2026-12-19T12:00:00Z' }),
      convSpec({ id: recentId, title: '最近但没装 hook', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'IDLE', lastModified: new Date().toISOString() }),
      convSpec({ id: oldId, title: '很久以前', cwd: '/w/proj-c', projectKey: 'org/proj-c', status: 'IDLE', lastModified: '2020-01-01T00:00:00Z' })
    ]
  });
  await registerFromHook(fx.dataDir, { conversationId: selfId, cwd: '/w/proj-a' }, { env: fx.env });

  const visible = await listSessionsView(fx.dataDir, { sessionId: selfId, env: fx.env });
  assert.deepEqual(visible.groups.other_projects, []);
  assert.equal(visible.counts.hidden_other_projects, 1);
  assert.equal(visible.counts.hidden_other_sessions, 1);
  assert.equal(visible.groups.same_cwd.length, 0);

  const allVisible = await listSessionsView(fx.dataDir, { sessionId: selfId, env: fx.env, scope: 'all' });
  const visibleSessions = allVisible.groups.other_projects.flatMap((g) => g.sessions);
  assert.equal(visibleSessions.length, 1);
  assert.equal(visibleSessions[0].title, '最近但没装 hook');
  assert.equal(visibleSessions[0].intercom, false);

  const older = await listSessionsView(fx.dataDir, { sessionId: selfId, env: fx.env, includeAll: true, scope: 'all' });
  const allWithHistory = older.groups.other_projects.flatMap((g) => g.sessions);
  assert.equal(allWithHistory.length, 2);
  assert.ok(allWithHistory.some((s) => s.title === '很久以前'));
});

test('self can be resolved from explicit short ref even before hooks registered it', async (t) => {
  const liveId = uuid(7);
  const otherId = uuid(8);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: liveId, title: '未注册会话', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: otherId, title: '邻居', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'IDLE', lastModified: new Date().toISOString() })
    ]
  });
  const result = await listSessionsView(fx.dataDir, { sessionId: liveId.slice(0, 8), env: fx.env });
  assert.equal(result.self.ref, liveId.slice(0, 8));
  assert.equal(result.self.intercom, true);
  assert.equal(result.groups.same_cwd.length, 1);
  assert.equal(result.groups.same_cwd[0].ref, otherId.slice(0, 8));
});

test('cwd fallback resolves only when a single recent session matches the process cwd', async (t) => {
  const a = uuid(1);
  const b = uuid(2);
  const fx = await createFixture(t, { conversations: [] });
  await registerFromHook(fx.dataDir, { conversationId: a, cwd: '/w/shared' }, { env: fx.env });
  const envOne = { ...fx.env, PWD: '/w/shared' };
  const one = await listSessionsView(fx.dataDir, { env: envOne });
  assert.equal(one.self.ref, a.slice(0, 8));

  await registerFromHook(fx.dataDir, { conversationId: b, cwd: '/w/shared' }, { env: fx.env });
  const two = await listSessionsView(fx.dataDir, { env: envOne });
  assert.equal(two.self.resolved, false);
  assert.equal(two.self.reason, 'ambiguous');
  assert.equal(two.self.candidates.length, 2);
});

test('invalid scope is rejected with bad_scope', async (t) => {
  const fx = await createFixture(t, { conversations: [] });
  const res = await listSessionsView(fx.dataDir, { scope: 'world', env: fx.env });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'bad_scope');
});

test('unresolved self falls back to all projects instead of hiding everything', async (t) => {
  const liveId = uuid(1);
  const otherId = uuid(2);
  const fx = await createFixture(t, {
    conversations: [
      convSpec({ id: liveId, title: '甲', cwd: '/w/proj-a', projectKey: 'org/proj-a', status: 'RUNNING' }),
      convSpec({ id: otherId, title: '乙', cwd: '/w/proj-b', projectKey: 'org/proj-b', status: 'RUNNING' })
    ]
  });
  const envUnknown = { ...fx.env, PWD: '/nowhere' };
  const res = await listSessionsView(fx.dataDir, { env: envUnknown });
  assert.equal(res.self.resolved, false);
  assert.equal(res.scope, 'all');
  assert.equal(res.scopeFallback, 'session_unresolved');
  assert.equal(res.groups.other_projects.length, 2);
  assert.match(res.hint, /session_id/);
});
