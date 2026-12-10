import { estimateTokens, formatCount, formatPercent } from './text.js';

const HEADER = '【用户画像】（本地统计，参考）：';

function baseName(value) {
  const text = String(value ?? '').replace(/[\\/]+$/, '');
  if (text.length === 0) return '';
  const parts = text.split(/[\\/]+/);
  return parts[parts.length - 1] || text;
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 会话首轮的用户画像：项目重心、常用工具、高失败工具、提问长度。
 * 纯本地统计，不调用模型；与简报分工——简报给单条事实，画像给行为特征。
 * 预算由 recall.profileChars 控制，超出时从最不具体的部分开始丢。
 */
export function profile({ mem, cfg, project }) {
  if (typeof mem.profileFacts !== 'function') return null;
  const maxChars = Math.max(80, Number(cfg.recall?.profileChars ?? 200));
  const facts = mem.profileFacts(project);
  const parts = [];

  const current = facts.projects.find((entry) => entry.path === project && entry.sessions > 0);
  const focus = current ?? facts.projects.find((entry) => entry.sessions > 0);
  const focusName = baseName(focus?.path ?? '');
  if (focusName.length > 0) {
    parts.push(`${current ? '当前项目' : '最近常做'} ${clip(focusName, 24)}（${formatCount(focus?.sessions)} 次会话）`);
  }

  const flaky = facts.tools
    .filter((entry) => entry.calls >= 5 && entry.fail / entry.calls >= 0.2)
    .sort((a, b) => b.fail / b.calls - a.fail / a.calls || b.fail - a.fail)[0];

  // 失败率高的工具单独点名，不再混进「常用工具」，省一次重复
  const tools = facts.tools
    .filter((entry) => entry.calls > 0 && entry.tool !== flaky?.tool)
    .slice(0, 3);
  if (tools.length > 0) {
    const scope = facts.toolsScope === 'global' ? '本机' : '项目内';
    parts.push(`${scope}常用工具 ${tools.map((entry) => clip(entry.tool, 18)).join('、')}`);
  }

  if (flaky !== undefined) {
    parts.push(`${clip(flaky.tool, 18)} 失败率 ${formatPercent(flaky.fail / flaky.calls)}`);
  }

  const { samples, avgChars } = facts.ask;
  if (samples >= 20 && avgChars > 0) {
    const style = avgChars <= 40 ? '提问简短' : avgChars >= 220 ? '提问较详细' : '提问';
    parts.push(`${style}（平均 ${formatCount(avgChars)} 字）`);
  }

  if (parts.length === 0) return null;

  let lines = parts;
  let text = `${HEADER}${lines.join('；')}。`;
  while (text.length > maxChars && lines.length > 1) {
    lines = lines.slice(0, -1);
    text = `${HEADER}${lines.join('；')}。`;
  }
  if (text.length > maxChars) text = clip(text, maxChars);
  return { text, tokens: estimateTokens(text), ids: [] };
}
