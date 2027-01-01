import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { detectLocale } from './locale.mjs';
import { oneLine } from './util.mjs';

const dialog = `on run argv
  try
    set choice to display dialog (item 1 of argv) with title "AGY Intercom" buttons {item 2 of argv, item 3 of argv} default button 1 cancel button 1 with icon caution giving up after 60
    if not (gave up of choice) and (button returned of choice is item 3 of argv) then return "approved"
  on error number -128
    return "cancelled"
  end try
  return "cancelled"
end run`;

export async function confirmWake({ target, body, env }) {
  const zh = detectLocale({ env }).locale === 'zh-CN';
  const warning = zh ? '唤醒这个会话并发送消息？缓存可能已失效，恢复上下文可能消耗大量 token。' :
    'Wake this session and send a message? Restoring expired context can cost many tokens.';
  const summary = [warning, target.id, oneLine(target.title), target.lastModified || target.lastSeenAt,
    (zh ? '消息预览：' : 'Message preview: ') + oneLine(body, 300)].filter(Boolean).join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ');
  if (process.platform === 'darwin') {
    const { stdout } = await promisify(execFile)('/usr/bin/osascript',
      ['-e', dialog, summary, zh ? '取消' : 'Cancel', zh ? '唤醒并发送' : 'Wake and send']);
    return stdout.trim() === 'approved';
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('No interactive terminal');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(summary + (zh ? '\n输入完整收件 ID 确认：' : '\nEnter the full recipient ID to confirm: '));
    return answer.trim() === target.id;
  } finally {
    rl.close();
  }
}
