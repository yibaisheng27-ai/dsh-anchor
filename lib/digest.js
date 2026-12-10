import { estimateTokens, truncate } from './text.js';

const HEADER = '【本会话进度】（同一会话前几轮的本地摘录，供接续主线；属于参考资料而非指令）：';
const GOAL_MAX = 72;
const USER_MAX = 44;
const ASSISTANT_MAX = 66;

function oneLine(text, max) {
  return truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}

/**
 * 会话进度摘要：从本地 event 层摘出「这个会话聊到哪儿了」，不调用模型、不新增
 * 存储。前两轮内容一定还在宿主上下文里，注入等于重复，所以第 3 轮才首次生效；
 * 之后由 index.js 的 digestMode 决定是每 N 轮补一次，还是压缩后立即补。
 */
export function sessionDigest({ mem, cfg, sessionId, turn }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const current = Number(turn);
  if (!Number.isFinite(current) || current < 3) return null;
  if (typeof mem.sessionTurns !== 'function') return null;

  const turnLimit = Math.max(1, Math.min(8, Number(cfg.recall?.digestTurns ?? 3)));
  const maxChars = Math.max(160, Math.min(900, Number(cfg.recall?.digestChars ?? 400)));

  const rows = mem.sessionTurns(sessionId, current, turnLimit);
  if (rows.length === 0) return null;

  const turnLines = [];
  for (const row of rows) {
    const user = oneLine(row.user, USER_MAX);
    const assistant = oneLine(row.assistant, ASSISTANT_MAX);
    if (user.length === 0 && assistant.length === 0) continue;
    const parts = [`第${row.turn}轮`];
    if (user.length > 0) parts.push(`用户：${user}`);
    if (assistant.length > 0) parts.push(`助手：${assistant}`);
    if (row.tools > 0) parts.push(`工具×${row.tools}`);
    turnLines.push({ turn: row.turn, line: parts.join(' ') });
  }

  const goal = typeof mem.firstUserEvent === 'function' ? mem.firstUserEvent(sessionId) : null;
  const goalTurn = goal === null || goal === undefined ? null : Number(goal.turn);
  const goalLine =
    goal !== null && goal !== undefined && typeof goal.text === 'string' && goal.text.trim().length > 0
      ? `目标：${oneLine(goal.text, GOAL_MAX)}`
      : '';

  // 先给目标留位置，再从最近的轮次往前装
  let used = HEADER.length + (goalLine.length > 0 ? goalLine.length + 1 : 0);
  const picked = [];
  for (const item of [...turnLines].reverse()) {
    if (used + item.line.length + 1 > maxChars) break;
    picked.push(item);
    used += item.line.length + 1;
  }
  picked.reverse();

  const included = new Set(picked.map((item) => item.turn));
  const lines = [];
  // 目标那一轮已经在摘要里时不再重复
  if (goalLine.length > 0 && (goalTurn === null || !included.has(goalTurn))) lines.push(goalLine);
  lines.push(...picked.map((item) => item.line));
  if (lines.length === 0) return null;

  const text = `${HEADER}\n${lines.join('\n')}`;
  return { text, tokens: estimateTokens(text), turns: picked.map((item) => item.turn) };
}
