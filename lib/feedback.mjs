import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, withLock } from './paths.mjs';
import { listSessions } from './store.mjs';
import { VERSION, cleanText, errorResult, oneLine, shortId } from './util.mjs';

const HEADER = `# agy-intercom 使用反馈

> 由使用中的 Agent 在遇到插件问题或体验摩擦时追加（见 rules/AGENTS.md）。插件维护者按条目复核、修复后标注 [已闭环修复] 或 [忽略]。
> 每条保持一行：\`- [YYYY-MM-DD HH:mm] [<类别>] <现象> | plugin=<版本> | session=<ref "标题"或 无> | tool=<工具或 无> | error=<错误码或 无> | 回退=<是/否/原因> | 建议=<一句话>\`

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
  const cat = oneLine(category, 30) || '未分类';
  const sym = cleanText(symptom, 300);
  if (!sym) return errorResult('empty_symptom', 'symptom is required: describe the observed plugin problem or friction.');
  const session = matchSession(dir, sessionId);
  const sessionText = session ? `${shortId(session.id)} "${oneLine(session.title || '', 60)}"` : '无';
  const toolText = oneLine(tool, 80) || '无';
  const errorText = oneLine(errorCode, 60) || '无';
  const fallbackText = oneLine(fallback, 80) || '未说明';
  const suggestionText = oneLine(suggestion, 200) || '无';
  const line = `- [${formatLocalTimestamp(now)}] [${cat}] ${sym.replace(/\s+/g, ' ')} | plugin=${VERSION} | session=${sessionText} | tool=${toolText} | error=${errorText} | 回退=${fallbackText} | 建议=${suggestionText}`;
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
