/**
 * 规则 + 模型分层判定。
 *
 * 背景：验尸证明 6 类分类不该交给 Laya（准确率 0.393），而规则 classify()
 * 已能用强信号确定 79% 节点的分类。分层原则：
 *   规则强信号 → 直接用规则，绝不调模型
 *   规则兜底   → 只把「project vs note」二元判断交给模型（基础模型 0.82）
 *
 * 数据来源：库内 133 条 active 节点中 105 条（79%）命中强信号，
 * 28 条走兜底。测试数据见 test/laya-layering.test.mjs。
 */

import { classify } from './categories.js';

const DECISIVE_TAGS = new Set(['tool-error', 'tool-note', '工具', 'workflow']);

// 与 categories.js 的 ENV_PATTERNS 保持一致（规则强信号之一）
const ENV_PATTERNS = [
  /(?:路径|目录|装在哪|安装位置|安装目录|版本|端口|环境变量|用户名|系统变量)/,
  /[A-Za-z]:\\/,
  /\bv\d+\.\d+(?:\.\d+)?\b/i,
  /\b(?:node|npm|pnpm|java|jdk|python|adb|docker|wsl|sdk)\b[^\n]{0,16}\d+\.\d+/i,
  /\b(?:localhost|127\.0\.0\.1):\d+/i
];

/**
 * 判断规则是否对这条记忆做出了「强信号」判定。
 * 强信号 = 显式 kind / tag / 环境模式 / episodic 项目事故。
 * 弱信号（兜底）= semantic→project、其他→note，才需要模型介入。
 */
export function isDecisive({ kind = 'semantic', scope = 'project', tags = [], title = '', body = '' } = {}) {
  const tagList = Array.isArray(tags) ? tags : [];
  if (kind === 'policy' || kind === 'tool' || kind === 'procedural') return true;
  if (tagList.some((tag) => DECISIVE_TAGS.has(tag))) return true;
  const text = `${title} ${body}`;
  if (ENV_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (kind === 'episodic' && scope === 'project') return true;
  return false;
}

/** 模型层只在 project / note 之间二选一（规则兜底仅剩这两个候选）。 */
export const FALLBACK_CATEGORIES = Object.freeze(['project', 'note']);

/**
 * 分层决策：返回 { route, category?, needsModel? }
 * route = 'rule'（规则已定）| 'model'（需模型）| 'skip'（保护类不处理）
 */
export function routeNode(node, { protectedCategories = new Set(['incident']) } = {}) {
  // DB 读出来的 tags 是 JSON 字符串，必须解析——否则丢失 tool-note 等强信号标签，
  // 会把「工具经验」误判成 incident。
  let tags = Array.isArray(node.tags) ? node.tags : [];
  if (typeof node.tags === 'string' && node.tags.trim().length > 0) {
    try {
      const parsed = JSON.parse(node.tags);
      if (Array.isArray(parsed)) tags = parsed;
    } catch { /* 非法 JSON 按空数组处理 */ }
  }
  const raw = typeof node.tags === 'string' ? node.tags : JSON.stringify(tags);
  if (protectedCategories.has(node.category)) return { route: 'skip', reason: 'protected' };
  if (raw.includes('laya-cat:') || raw.includes('laya-was:')) return { route: 'skip', reason: 'already-touched' };
  if (isDecisive({ kind: node.kind, scope: node.scope, tags, title: node.title, body: node.body })) {
    const category = classify({ kind: node.kind, scope: node.scope, tags, title: node.title, body: node.body });
    // episodic+project→incident 是弱语义规则（「会话摘要」不等于「事故」），
    // 不作为自动覆盖依据，但仍是强信号节点——不送模型，只是保持原样。
    if (category === 'incident') return { route: 'skip', reason: 'incident-rule-not-authoritative' };
    return { route: 'rule', category };
  }
  return { route: 'model', needsModel: true, candidates: FALLBACK_CATEGORIES };
}

/** 把模型二元答案映射为覆盖判定。 */
export function shouldOverrideFallback(original, answer, minConfidence = 0.75) {
  if (!FALLBACK_CATEGORIES.includes(answer?.choice)) return false;
  if (Number(answer.probabilities?.[answer.choice] ?? answer.confidence ?? 0) < minConfidence) return false;
  return answer.choice !== original;
}

/** 统计分层覆盖度（纯函数，便于审计）。 */
export function summarizeLayering(nodes) {
  const out = { rule: 0, model: 0, skip: 0, total: nodes.length };
  for (const node of nodes) out[routeNode(node).route] += 1;
  return out;
}
