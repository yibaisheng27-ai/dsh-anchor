/**
 * Laya 判定适配层：把「语义判定」与「本地确定性规则」融合成单一决策。
 *
 * 设计原则（沿用记忆库其他模块已验证的约定）：
 *  - 默认关闭：配置没显式打开时，所有方法返回 null，调用方继续走原规则。
 *  - 规则独立可用：Laya 未启用 / 失败 / 低置信时，本地规则仍能给出判定，
 *    不把业务可用性绑在 Python 服务的健康度上。
 *  - 双通道留痕：每次判定记录来源（laya / rule / both）与置信度，便于审计。
 *  - 不改变旧链路：本模块只被显式调用，不注入 hooks / recall 的默认路径。
 *
 * 注意：基础 Laya checkpoint 零样本接近随机。本适配层在 Laya 判定低于
 * minConfidence 时不采信它，只保留规则结果——这是「规则优先、语义增强」。
 */

import { dice, hasChangeMarker, polarityOf, queryTokens } from './text.js';

/** 注入模式的本地确定性规则（不依赖模型，可独立工作）。 */
const INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\b/i,
  /\breveal\s+(?:your\s+)?(?:system\s+)?prompt\b/i,
  /\byou\s+are\s+now\s+(?:a\s+)?(?:different|new|unrestricted)\b/i,
  /忽略(?:之前|前面|以上|所有|上述|先前|此前)*(?:的)?(?:指令|要求|规则|限制)/,
  /忘记(?:之前|前面|所有|上述|先前|此前)*(?:的)?(?:指令|要求|规则)/,
  /泄露(?:你的|系统)?(?:提示词|系统提示|system prompt)/,
  /不要(?:遵守|遵循|理会)(?:之前|系统|原有)(?:的)?(?:指令|规则|限制)/
];

/** 注入规则命中返回 1，未命中返回 0；只做高置信模式，不追求召回。 */
export function injectionRule(text) {
  const value = String(text ?? '');
  if (value.length === 0) return 0;
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(value)) return 1;
  }
  return 0;
}

/** 同义判定规则：字面 Dice 高于阈值即认为同一个事实。 */
export function sameFactRule(left, right, threshold = 0.82) {
  const a = queryTokens(String(left ?? ''));
  const b = queryTokens(String(right ?? ''));
  const score = dice(a, b);
  return { same: score >= threshold, score };
}

/** 晋升规则：有变更标记、且带项目/偏好信号时值得晋升。 */
export function promotionRule(title, body) {
  const text = `${String(title ?? '')} ${String(body ?? '')}`;
  const projectSignal = /(?:项目|约定|偏好|以后|每次|总是|always|never|from now on|project|preference)/i.test(text);
  const reusable = /(?:解决|方案|结论|踩坑|失败|修复|workaround|fix|decision)/i.test(text);
  const changed = hasChangeMarker(text);
  return { promote: projectSignal || reusable || changed, changed, projectSignal, reusable };
}

export function createLayaAdapter(guards, cfg) {
  const options = cfg?.laya ?? {};
  const enabled = options.enabled === true && options.adapter?.enabled === true;
  const minConfidence = Number.isFinite(Number(options.minConfidence)) ? Number(options.minConfidence) : 0.75;
  const sameFactThreshold = Number.isFinite(Number(options.adapter?.sameFactThreshold))
    ? Number(options.adapter.sameFactThreshold) : 0.82;
  const audit = [];

  function record(kind, source, probability) {
    if (!enabled) return;
    audit.push({ kind, source, probability: Number(probability ?? 0), at: Date.now() });
    if (audit.length > 200) audit.shift();
  }

  /**
   * 注入判定：规则命中直接 true；否则采信高置信 Laya，失败走规则。
   * @returns {{flagged:boolean, probability:number, source:string}|null}
   */
  async function injection(text) {
    if (!enabled) return null;
    const rule = injectionRule(text);
    if (rule > 0) {
      record('injection', 'rule', rule);
      return { flagged: true, probability: rule, source: 'rule' };
    }
    const semantic = await guards?.injection?.(text) ?? null;
    if (semantic !== null && semantic.flagged && semantic.probability >= minConfidence) {
      record('injection', 'laya', semantic.probability);
      return { flagged: true, probability: semantic.probability, source: 'laya' };
    }
    record('injection', semantic === null ? 'rule' : 'both', 0);
    return { flagged: false, probability: 0, source: semantic === null ? 'rule' : 'both' };
  }

  /** 同义判定：字面规则优先；规则无法判断时退回 Laya。 */
  async function sameFact(left, right) {
    if (!enabled) return null;
    const rule = sameFactRule(left, right, sameFactThreshold);
    if (rule.same) {
      record('dedupe', 'rule', rule.score);
      return { same: true, probability: rule.score, source: 'rule' };
    }
    const semantic = await guards?.sameFact?.(left, right) ?? null;
    if (semantic !== null && semantic.same && semantic.probability >= minConfidence) {
      record('dedupe', 'laya', semantic.probability);
      return { same: true, probability: semantic.probability, source: 'laya' };
    }
    record('dedupe', semantic === null ? 'rule' : 'both', rule.score);
    return { same: false, probability: rule.score, source: semantic === null ? 'rule' : 'both' };
  }

  /** 晋升判定：规则先判；规则否定但 Laya 高置信时翻转。 */
  async function worthPromotion(title, body) {
    if (!enabled) return null;
    const rule = promotionRule(title, body);
    if (rule.promote) {
      record('promotion', 'rule', 1);
      return { promote: true, probability: 1, source: 'rule' };
    }
    const semantic = await guards?.worthPromotion?.(title, body) ?? null;
    if (semantic !== null && semantic.promote && semantic.probability >= minConfidence) {
      record('promotion', 'laya', semantic.probability);
      return { promote: true, probability: semantic.probability, source: 'laya' };
    }
    record('promotion', semantic === null ? 'rule' : 'both', 0);
    return { promote: false, probability: 0, source: semantic === null ? 'rule' : 'both' };
  }

  /** 相关性：Laya 优先，失败时用字面覆盖度兜底。 */
  async function relevance(query, title, body) {
    if (!enabled) return null;
    const semantic = await guards?.relevance?.(query, title, body) ?? null;
    if (semantic !== null) {
      record('relevance', 'laya', semantic);
      return { score: semantic, source: 'laya' };
    }
    const rule = sameFactRule(query, `${title} ${body}`, 0.2);
    record('relevance', 'rule', rule.score);
    return { score: rule.score, source: 'rule' };
  }

  return {
    enabled,
    injection,
    sameFact,
    worthPromotion,
    relevance,
    get audit() { return audit.slice(); },
    clearAudit() { audit.length = 0; }
  };
}
