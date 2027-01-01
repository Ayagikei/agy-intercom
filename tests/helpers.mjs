import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function uuid(n) {
  const hex = String(n).padStart(4, '0');
  return `${hex}aaaa-1111-2222-3333-${hex}bbbbbbbb`;
}

export function convSpec({ id, title, cwd, projectKey, status = 'IDLE', branch = 'main', steps = 10, lastModified = '2026-12-19T12:00:00.000000Z' }) {
  return {
    id,
    title,
    cwd,
    projectKey: projectKey || cwd,
    status,
    branch,
    steps,
    lastModified
  };
}

function toSummary(conv) {
  const ws = {
    workspaceFolderAbsoluteUri: `file://${conv.cwd}`,
    gitRootAbsoluteUri: `file://${conv.cwd}`,
    repository: { computedName: conv.projectKey },
    branchName: conv.branch
  };
  return {
    summary: conv.title,
    annotations: { title: conv.title },
    status: `CASCADE_RUN_STATUS_${conv.status}`,
    workspaces: [ws],
    trajectoryMetadata: { workspaces: [ws], nestingDepth: conv.depth, parentConversationId: conv.parent },
    notFullyIdle: conv.notFullyIdle,
    backgroundTaskCount: conv.tasks,
    killed: conv.killed,
    stepCount: conv.steps,
    lastModifiedTime: conv.lastModified,
    createdTime: '2026-12-19T09:00:00.000000Z'
  };
}

export async function createFixture(t, { conversations = [], agentapiFail = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-intercom-test-'));
  const daemon = join(root, 'antigravity', 'daemon');
  const dataDir = join(root, 'data');
  mkdirSync(daemon, { recursive: true });
  const logPath = join(root, 'agentapi.log');
  const fakeExe = join(root, 'fake-agentapi');
  writeFileSync(
    fakeExe,
    `#!/bin/sh
if [ -n "\${AGY_INTERCOM_TEST_LOG:-}" ]; then
  { printf 'CALL\\n'; printf 'ADDR=%s\\n' "\${ANTIGRAVITY_LS_ADDRESS:-}"; for a in "$@"; do printf 'ARG=%s\\n' "$a"; done; } >> "$AGY_INTERCOM_TEST_LOG"
fi
if [ "\${AGY_INTERCOM_TEST_FAIL:-0}" = "1" ]; then echo "simulated agentapi failure" >&2; exit 1; fi
echo "sent"
exit 0
`,
    { mode: 0o755 }
  );
  chmodSync(fakeExe, 0o755);

  const state = {
    conversations: [...conversations],
    csrf: 'test-csrf-token',
    requests: []
  };

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      state.requests.push({ url: req.url, headers: req.headers, body });
      const token = req.headers['x-codeium-csrf-token'] || req.headers['x-antigravity-csrf-token'];
      if (token !== state.csrf) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad csrf' }));
        return;
      }
      if (req.url.endsWith('/GetAllCascadeTrajectories')) {
        const trajectorySummaries = {};
        for (const conv of state.conversations) trajectorySummaries[conv.id] = toSummary(conv);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ trajectorySummaries }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  writeFileSync(
    join(daemon, `hub_${port}.json`),
    JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: state.csrf, lsVersion: 'test' }),
    { mode: 0o600 }
  );

  const env = {
    ...process.env,
    AGY_INTERCOM_DATA_DIR: dataDir,
    AGY_INTERCOM_DAEMON_DIRS: daemon,
    AGY_INTERCOM_AGENTAPI_EXE: fakeExe,
    AGY_INTERCOM_TEST_LOG: logPath,
    AGY_INTERCOM_TEST_FAIL: agentapiFail ? '1' : '0',
    AGY_INTERCOM_PI: 'off',
    AGY_INTERCOM_LOCALE: 'en',
    AGY_INTERCOM_LOCALE: 'en',
    AGY_INTERCOM_SESSION_ID: '',
    PWD: '/'
  };

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    dataDir,
    daemon,
    env,
    port,
    state,
    logPath,
    readLog: () => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : '')
  };
}

export function parseAgentApiLog(text) {
  const calls = [];
  let current = null;
  for (const line of text.split('\n')) {
    if (line === 'CALL') {
      current = { addr: '', args: [] };
      calls.push(current);
    } else if (current && line.startsWith('ADDR=')) {
      current.addr = line.slice('ADDR='.length);
    } else if (current && line.startsWith('ARG=')) {
      current.args.push(line.slice('ARG='.length));
    } else if (current && current.args.length) {
      current.args[current.args.length - 1] += `\n${line}`;
    }
  }
  return calls;
}
