import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, withLock } from './paths.mjs';
import { listSessions } from './store.mjs';
import { VERSION, cleanText, errorResult, oneLine, shortId } from './util.mjs';

const HEADER = `# agy-intercom usage feedback

> Appended by agents that encounter plugin problems or friction (see rules/AGENTS.md). Maintainers review each entry and mark it [resolved] or [ignored].
> One entry per line: \`- [YYYY-MM-DD HH:mm] [<category>] <symptom> | plugin=<version> | session=<ref "title" or none> | tool=<tool or none> | error=<code or none> | fallback=<yes/no/reason> | suggestion=<one sentence>\`

`;
export function feedbackFile(dir) {
  return join(dir, 'feedback.md');
}

export function formatLocalTimestamp(now = Date.now()) {
  const d = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ensureFeedbackFile(dir) {
  ensurePrivateDir(dir);
  const path = feedbackFile(dir);
  if (!existsSync(path)) {
    try {
      writeFileSync(path, HEADER, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  return path;
}

function matchSession(dir, sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw) return null;
  const sessions = listSessions(dir);
  const exact = sessions.find((s) => s.id === raw);
  if (exact) return exact;
  const lower = raw.toLowerCase();
  return sessions.find((s) => s.id.toLowerCase().startsWith(lower)) || null;
}

/**
 * Append one feedback entry to the shared markdown document. Never throws on
 * bad input; returns an explicit error so tools can fall back gracefully.
 */
export function addFeedback(dir, { category, symptom, detail, tool, errorCode, fallback, suggestion, sessionId, now = Date.now() } = {}) {
  const cat = oneLine(category, 30) || 'uncategorized';
  const sym = cleanText(symptom, 300);
  if (!sym) return errorResult('empty_symptom', 'symptom is required: describe the observed plugin problem or friction.');
  const session = matchSession(dir, sessionId);
  const sessionText = session ? `${shortId(session.id)} "${oneLine(session.title || '', 60)}"` : 'none';
  const toolText = oneLine(tool, 80) || 'none';
  const errorText = oneLine(errorCode, 60) || 'none';
  const fallbackText = oneLine(fallback, 80) || 'unspecified';
  const suggestionText = oneLine(suggestion, 200) || 'none';
  const line = `- [${formatLocalTimestamp(now)}] [${cat}] ${sym.replace(/\s+/g, ' ')} | plugin=${VERSION} | session=${sessionText} | tool=${toolText} | error=${errorText} | fallback=${fallbackText} | suggestion=${suggestionText}`;
  const detailText = cleanText(detail, 1200);
  const detailBlock = detailText
    ? `\n${detailText
        .split('\n')
        .slice(0, 10)
        .map((part) => `    ${part}`)
        .join('\n')}`
    : '';
  const entry = `${line}${detailBlock}`;

  return withLock(dir, 'feedback', () => {
    const path = ensureFeedbackFile(dir);
    appendFileSync(path, `${entry}\n`, { encoding: 'utf8', mode: 0o600 });
    return { ok: true, file: path, entry };
  });
}
