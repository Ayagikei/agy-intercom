#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dataDir } from '../lib/paths.mjs';
import { runMcpServer } from '../lib/mcp.mjs';
import { runHookCommand } from '../lib/hooks.mjs';
import {
  askPeer,
  claimResource,
  leasesView,
  listSessionsView,
  registerFromHook,
  releaseResource,
  replyToAsk,
  sendToPeer,
  setMyStatus,
  wakePeer,
  whoAmI
} from '../lib/service.mjs';
import { discoverHubs, listLiveConversations } from '../lib/hub.mjs';
import { listSessions, readSession } from '../lib/store.mjs';
import { VERSION, isProcessAlive, shortId } from '../lib/util.mjs';
import { addFeedback, ensureFeedbackFile, feedbackFile } from '../lib/feedback.mjs';
import { detectLocale } from '../lib/locale.mjs';
import { getPiConfig, piBrokerAvailable, readPiBridgePid } from '../lib/pi-adapter.mjs';

const dir = dataDir();

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const eq = key.indexOf('=');
      if (eq !== -1) {
        flags[key.slice(0, eq)] = key.slice(eq + 1);
      } else if (['json', 'all', 'all-projects', 'help', 'forget'].includes(key)) {
        flags[key] = true;
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        flags[key] = args[i + 1];
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function sessionLine(s, prefix = '') {
  const flags = [
    s.self ? 'self' : '',
    s.status || '',
    s.delivery ? 'delivery=' + s.delivery : '',
    s.delivery === 'confirmation_required' || s.delivery === 'inbox' ? 'id=' + (s.runtime === 'pi' ? 'pi:' : '') + s.id : '',
    s.intercom ? 'intercom' : 'no-hook',
    s.topic ? `topic=${s.topic}` : '',
    s.role ? `role=${s.role}` : '',
    s.leases?.length ? `leases=${s.leases.join(',')}` : ''
  ].filter(Boolean);
  const note = s.note ? `\n${prefix}    note: ${s.note}` : '';
  return `${prefix}- ${s.ref} "${s.title}" [${flags.join(' | ')}] ${s.projectName}:${s.cwd}${note}`;
}

function formatListView(result) {
  const lines = [];
  lines.push(`self: ${result.self?.resolved === false ? `unresolved (${result.self.reason})` : sessionLine(result.self).replace(/^- /, '')}`);
  if (result.scopeFallback) lines.push(`scope: ${result.scope} (fallback: ${result.scopeFallback})`);
  lines.push('');
  lines.push(`same_cwd (${result.groups.same_cwd.length}):`);
  for (const s of result.groups.same_cwd) lines.push(sessionLine(s, '  '));
  lines.push(`same_project_other_cwd (${result.groups.same_project_other_cwd.length}):`);
  for (const s of result.groups.same_project_other_cwd) lines.push(sessionLine(s, '  '));
  const hiddenProjects = result.counts?.hidden_other_projects || 0;
  if (result.scope === 'project' && hiddenProjects > 0) {
    lines.push(`other_projects (hidden: ${hiddenProjects} projects / ${result.counts.hidden_other_sessions || 0} sessions; use --all-projects or scope="all")`);
  } else {
    lines.push(`other_projects (${result.groups.other_projects.length}):`);
    for (const group of result.groups.other_projects) {
      lines.push(`  [${group.projectName}]`);
      for (const s of group.sessions) lines.push(sessionLine(s, '    '));
    }
  }
  lines.push('');
  lines.push(`leases (${result.leases.length}):`);
  for (const lease of result.leases) {
    lines.push(`  - ${lease.resource} held by ${lease.holder.ref} "${lease.holder.title}" (${lease.remaining_sec}s left)${lease.purpose ? ` · ${lease.purpose}` : ''}`);
  }
  if (result.hubErrors?.length) {
    lines.push(`hub errors: ${result.hubErrors.map((e) => `${e.hub}: ${e.message}`).join('; ')}`);
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const [command = 'help', ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest);
  const env = process.env;

  if (command === 'mcp') {
    await runMcpServer({ dir, env });
    return;
  }
  if (command === 'hook') {
    await runHookCommand(positional[0] || '', { dir, env });
    return;
  }
  if (command === '--version' || command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (command === 'list' || command === 'sessions') {
    const hours = flags['recent-hours'];
    const result = await listSessionsView(dir, {
      sessionId: String(flags.self || flags.session || env.AGY_INTERCOM_SESSION_ID || ''),
      includeAll: Boolean(flags.all),
      recentHours: hours === undefined ? undefined : Number(typeof hours === 'string' && hours.trim() || NaN),
      scope: flags['all-projects'] ? 'all' : flags.scope,
      env
    });
    if (result.ok === false) {
      process.stderr.write(`${JSON.stringify(result.error)}\n`);
      process.exitCode = 1;
      return;
    }
    if (flags.json) printJson(result);
    else process.stdout.write(formatListView(result));
    return;
  }
  if (command === 'whoami') {
    printJson(await whoAmI(dir, { sessionId: String(flags.self || positional[0] || env.AGY_INTERCOM_SESSION_ID || ''), env }));
    return;
  }
  if (command === 'send' || command === 'wake') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    const [to, ...msgParts] = positional;
    const message = flags.message || msgParts.join(' ');
    const result = await (command === 'wake' ? wakePeer : sendToPeer)(dir, { fromSessionId: from, to, message, env });
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'ask') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    const [to, ...qParts] = positional;
    const question = flags.question || qParts.join(' ');
    const result = await askPeer(dir, { fromSessionId: from, to, question, timeoutSec: flags.timeout || 0, env });
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'reply') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    const [askId, ...msgParts] = positional;
    const result = await replyToAsk(dir, { fromSessionId: from, askId, message: flags.message || msgParts.join(' '), env });
    printJson(result);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'status') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    printJson(
      await setMyStatus(dir, {
        fromSessionId: from,
        topic: flags.topic,
        role: flags.role,
        note: flags.note,
        declaredState: flags.state,
        env
      })
    );
    return;
  }
  if (command === 'claim') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    printJson(
      await claimResource(dir, {
        fromSessionId: from,
        resource: positional[0],
        purpose: flags.purpose || '',
        ttlSec: flags.ttl,
        waitSec: flags.wait || 0,
        env
      })
    );
    return;
  }
  if (command === 'release') {
    const from = String(flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || '');
    printJson(await releaseResource(dir, { fromSessionId: from, resource: positional[0], env }));
    return;
  }
  if (command === 'leases') {
    const result = await leasesView(dir, { includeExpired: Boolean(flags['include-expired']), env });
    if (flags.json) printJson(result);
    else if (!result.leases.length) process.stdout.write('no active leases\n');
    else {
      for (const lease of result.leases) {
        process.stdout.write(`${lease.resource} · holder ${lease.holder.ref} "${lease.holder.title}" · ${lease.remaining_sec}s left${lease.purpose ? ` · ${lease.purpose}` : ''}\n`);
      }
    }
    return;
  }
  if (command === 'feedback') {
    if (flags.list) {
      process.stdout.write(readFileSync(ensureFeedbackFile(dir), 'utf8'));
      return;
    }
    const result = addFeedback(dir, {
      category: flags.category || 'uncategorized',
      symptom: flags.symptom || positional.join(' '),
      detail: flags.detail,
      tool: flags.tool,
      errorCode: flags['error-code'] || flags.error,
      fallback: flags.fallback,
      suggestion: flags.suggestion,
      sessionId: flags.session || flags.from || flags.self || env.AGY_INTERCOM_SESSION_ID || ''
    });
    if (!result.ok) {
      process.stderr.write(`${JSON.stringify(result.error)}\n`);
      process.exitCode = 1;
      return;
    }
    if (flags.json) printJson(result);
    else process.stdout.write(`Feedback appended: ${result.file}\n${result.entry}\n`);
    return;
  }
  if (command === 'doctor') {
    const hubs = discoverHubs({ refresh: true });
    const live = await listLiveConversations({ refresh: true }).catch((err) => ({ conversations: [], errors: [{ hub: 'all', message: String(err?.message || err) }] }));
    const localeInfo = detectLocale({ env });
    const piCfg = getPiConfig(env);
    const piBridge = readPiBridgePid(dir);
    printJson({
      version: VERSION,
      node: process.version,
      dataDir: dir,
      locale: localeInfo.locale,
      localeSource: localeInfo.source,
      pi: {
        enabled: piCfg.enabled,
        socketPath: piCfg.socketPath,
        socketAvailable: piBrokerAvailable(piCfg),
        wakeWindowSec: piCfg.wakeWindowSec,
        bridgePid: piBridge?.pid || null,
        bridgeRunning: Boolean(piBridge && isProcessAlive(piBridge.pid))
      },
      feedbackPath: feedbackFile(dir),
      feedbackExists: existsSync(feedbackFile(dir)),
      platform: process.platform,
      hubs: hubs.map((h) => ({ product: h.product, pid: h.pid, port: h.port, version: h.version, exe: h.exe })),
      liveConversations: live.conversations.length,
      hubErrors: live.errors,
      registeredSessions: listSessions(dir).length,
      recentSessions: listSessions(dir).slice(0, 5).map((s) => ({ ref: shortId(s.id), title: s.title, cwd: s.cwd, lastSeenAt: s.lastSeenAt })),
      activeLeases: (await leasesView(dir, { env })).leases.length
    });
    return;
  }
  if (command === 'register' && positional[0]) {
    printJson(
      await registerFromHook(
        dir,
        { conversationId: positional[0], cwd: flags.cwd || process.cwd(), modelName: '', source: 'cli' },
        { env }
      )
    );
    return;
  }
  if (command === 'show') {
    printJson(readSession(dir, String(positional[0] || '')) || { error: 'not found' });
    return;
  }
  process.stdout.write(
    [
      'agy-intercom — Antigravity session intercom / coordination plugin',
      '',
      'Usage:',
      '  agy-intercom mcp                              (launched by Antigravity)',
      '  agy-intercom hook <event>                     (launched by hooks.json)',
      '  agy-intercom list [--self <ref>] [--scope project|all] [--all-projects] [--recent-hours <hours> | --all] [--json]',
      '  agy-intercom whoami [ref]',
      '  agy-intercom status --from <ref> [--topic T] [--role R] [--note N] [--state S]',
      '  agy-intercom send <to> <message> --from <ref>',
      '  agy-intercom wake <full-id> <message> --from <ref> (requires human confirmation)',
      '  agy-intercom ask <to> <question> --from <ref> [--timeout 60]',
      '  agy-intercom reply <ask_id> <message> --from <ref>',
      '  agy-intercom claim <resource> --from <ref> [--purpose P] [--ttl 1800] [--wait 0]',
      '  agy-intercom release [resource] --from <ref>',
      '  agy-intercom leases [--include-expired] [--json]',
      '  agy-intercom feedback --category C --symptom S [--session <ref>] [--tool T] [--error-code E] [--fallback F] [--suggestion X] [--detail D]',
      '  agy-intercom feedback --list',
      '  agy-intercom doctor',
      '',
      '  Pi peers appear in list as pi:<8-char>; send/ask accept pi:<ref|name> (default wake window 60s after stop, override AGY_INTERCOM_PI_WAKE_WINDOW_SEC).',
      ''
    ].join('\n')
  );
}

main().catch((err) => {
  process.stderr.write(`agy-intercom: ${err?.stack || err}\n`);
  process.exitCode = 1;
});
