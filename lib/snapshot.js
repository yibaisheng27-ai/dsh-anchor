import { estimateTokens, intIn, truncate } from './text.js';

const GOAL_MAX = 110;
const SUMMARY_MAX = 800;
const USER_MAX = 70;
const ASSISTANT_MAX = 90;

function oneLine(text, max) {
  return truncate(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
}

// 宿主摘要常自带“摘要：”前缀，正文里我们自己会加标签，别叠成两层
function stripSummaryLabel(text) {
  return String(text ?? '').replace(/^(?:宿主|压缩)?摘要\s*[:：]\s*/u, '');
}

function formatCount(value) {
  const n = Math.round(Number(value) || 0);
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/**
 * 上下文被压缩/裁剪时把这一段会话固化成一条 node：目标 + 宿主摘要 + 本地回看。
 * 压缩前被移出上下文的内容，宿主原本只留在会话日志里；写成节点后才能被
 * 跨会话召回。全程不调用模型，成本只有一次数据库写入。
 */
export function captureSnapshot({
  mem,
  cfg,
  sessionId,
  project,
  upToTurn,
  summary,
  tokenCount,
  reason = 'compaction'
}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  if (typeof mem?.upsertNode !== 'function') return null;

  const turn = Math.max(1, Math.round(Number(upToTurn) || 0));
  const cap = intIn(cfg?.capture?.snapshotChars, 400, 4000, 2000);
  const turnLimit = intIn(cfg?.capture?.snapshotTurns, 2, 30, 10);

  const rows =
    typeof mem.sessionTurns === 'function' ? mem.sessionTurns(sessionId, turn + 1, turnLimit) : [];
  const goalRow = typeof mem.firstUserEvent === 'function' ? mem.firstUserEvent(sessionId) : null;
  const goal = oneLine(goalRow?.text, GOAL_MAX);
  const host = oneLine(stripSummaryLabel(summary), SUMMARY_MAX);
  const tokens = Number(tokenCount) > 0 ? Math.round(Number(tokenCount)) : 0;
  if (rows.length === 0 && host.length === 0) return null;

  const firstTurn = rows.length > 0 ? Number(rows[0].turn) : turn;
  const header = `【会话快照】第 ${firstTurn}–${turn} 轮${tokens > 0 ? ` · 压缩前 ${formatCount(tokens)} tokens` : ''}`;
  const lines = [header];
  if (goal.length > 0) lines.push(`目标：${goal}`);
  if (host.length > 0) lines.push(`${reason === 'manual' ? '备注' : '宿主摘要'}：${host}`);

  // 预算按“先目标/摘要、后最近的轮次”分配，从新到旧装，最后翻回时间顺序
  let used = lines.join('；').length;
  const turnLines = [];
  for (const row of [...rows].reverse()) {
    const user = oneLine(row.user, USER_MAX);
    const assistant = oneLine(row.assistant, ASSISTANT_MAX);
    if (user.length === 0 && assistant.length === 0) continue;
    const parts = [`第${row.turn}轮`];
    if (user.length > 0) parts.push(`用户：${user}`);
    if (assistant.length > 0) parts.push(`助手：${assistant}`);
    if (row.tools > 0) parts.push(`工具×${row.tools}`);
    const line = parts.join(' ');
    if (turnLines.length > 0 && used + line.length + 1 > cap) break;
    turnLines.push(line);
    used += line.length + 1;
  }
  turnLines.reverse();
  if (turnLines.length === 0 && host.length === 0) return null;
  lines.push(...turnLines);

  // upsertNode 会把正文里的换行压成空格，分段就用全角分号；上一段已带句号时不再补
  const body = lines.reduce(
    (acc, line) => (acc.length === 0 ? line : acc + (/[。！？…）]$/u.test(acc) ? ' ' : '；') + line),
    ''
  );
  // periodic = 长任务周期进度快照，不是压缩产物，标题/标签要能区分开
  const isPeriodic = reason === 'periodic';
  const title = `${isPeriodic ? '会话快照 · 进度保存于' : reason === 'manual' ? '会话快照 · 手动保存于' : '会话快照 · 压缩于'}第 ${turn} 轮`;
  // 快照的用途就是“换个会话/换个上下文还能接上主线”，所以按项目共享；
  // 没有项目目录的会话退回到会话作用域，避免跨项目串味。
  const shared = typeof project === 'string' && project.length > 0;
  const result = mem.upsertNode({
    kind: 'episodic',
    scope: shared ? 'project' : 'session',
    scopeKey: shared ? project : sessionId,
    project,
    title,
    body,
    tags: ['snapshot', isPeriodic ? 'periodic' : reason === 'manual' ? 'manual' : 'compaction'],
    confidence: 0.9,
    salience: 0.55,
    session: sessionId,
    sourceRef: `${sessionId}#${turn}`,
    // 快照之间不该按相似度合并：两次压缩各自覆盖不同的轮次
    reconcile: false
  });
  return {
    id: result.id,
    created: result.created,
    merged: Boolean(result.merged),
    turn,
    lines: turnLines.length,
    tokens: estimateTokens(body)
  };
}
