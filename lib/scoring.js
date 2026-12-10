/**
 * Ranking and forgetting math for the collective memory store.
 *
 * The blend follows the Generative Agents retrieval function (relevance,
 * recency, importance) with two additions that matter for a long-lived local
 * store: query coverage (so an OR-query cannot win on one rare token) and
 * usage reinforcement. Recency is a half-life curve whose half-life is the
 * category's verify-by TTL instead of a hard-coded 45-day constant, which is
 * the same idea as spaced-repetition schedulers (and the Ebbinghaus retention
 * curve). An env fact is therefore half-forgotten in 30 days; a preference,
 * which never expires, fades over 540.
 *
 * Everything here is pure so it can be unit-tested without SQLite.
 */

import { clamp01, coverage, dice, tokenize, uniqueTokens } from './text.js';
import { TTL_DAYS } from './categories.js';

export const DAY_MS = 86400000;

export const DEFAULT_WEIGHTS = {
  text: 0.58,
  recency: 0.12,
  importance: 0.18,
  usage: 0.07,
  evidence: 0.05
};

/**
 * Weights tuned by query intent. Exact queries ("mythpen 自签名证书") lean on
 * literal text; broad questions ("工具失败怎么修") lean on importance and
 * usage so topic-related memories surface even without a literal token hit.
 */
export const INTENT_WEIGHTS = Object.freeze({
  exact: Object.freeze({ text: 0.7, recency: 0.08, importance: 0.12, usage: 0.05, evidence: 0.05 }),
  broad: Object.freeze({ text: 0.42, recency: 0.12, importance: 0.28, usage: 0.12, evidence: 0.06 })
});

export function weightsForIntent(intent, base = DEFAULT_WEIGHTS) {
  const preset = INTENT_WEIGHTS[intent];
  if (preset === undefined) return base;
  return { ...base, ...preset };
}

const clamp = (value, min, max) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return min;
  return Math.min(max, Math.max(min, parsed));
};

/** Base half-life in days: short-lived env facts fade fast, preferences do not. */
export function defaultStability(node = {}) {
  const ttl = Number(TTL_DAYS[node.category ?? 'note'] ?? 180);
  if (!(ttl > 0)) return 540;
  return clamp(ttl, 30, 540);
}

/** Ebbinghaus retention in [0,1] for the node's current age. */
export function retentionOf(node, now = Date.now()) {
  const stability = Math.max(1, Number(node.stability ?? 0) || defaultStability(node));
  const stamp = Number(node.last_verified_at ?? node.updated_at ?? node.created_at ?? now);
  const ageDays = Math.max(0, (now - stamp) / DAY_MS);
  return Math.pow(0.5, ageDays / stability);
}

/** Importance: how much this memory should win ties before relevance is known. */
export function importanceOf(node) {
  const confidence = clamp(node.confidence ?? 0.6, 0, 1);
  const salience = clamp(node.salience ?? 0.5, 0, 1);
  const evidence = clamp(Math.log1p(Math.max(0, Number(node.evidence ?? 1))) / Math.log1p(8), 0, 1);
  return clamp(0.45 * confidence + 0.35 * salience + 0.2 * evidence, 0, 1);
}

/** Usage reinforcement, damped by retention so old hits do not dominate forever. */
export function usageOf(node, retention) {
  const use = Math.max(0, Number(node.use_count ?? 0));
  const inject = Math.max(0, Number(node.inject_count ?? 0));
  // 注入是弱证据，必须封顶：原实现 (use + 0.3*inject)/6 里注入 20 次就顶格，
  // 于是"被塞进上下文 → 分高 → 更优先被塞"形成闭环，实测一条纯噪声靠 52 次注入
  // 拿到满分。现在注入最多贡献 0.3（12 次封顶），满分只能靠"真被读过"的 use_count。
  const raw = (use + 0.15 * Math.min(inject, 12)) / 6;
  return clamp(raw, 0, 1) * clamp(retention, 0, 1);
}

/** FTS5 bm25 is negative and unbounded; squash it into [0,1]. */
export function squashBm25(bm25) {
  const value = Math.max(0, Number(bm25) || 0);
  return value / (value + 4);
}

/** Internal text score: bm25 saturation, discounted by how much of the query it covers. */
export function textScoreOf({ bm25 = 0, coverage: covered = 0 } = {}) {
  const sat = squashBm25(bm25);
  const share = clamp(covered, 0, 1);
  // Multiplicative coverage keeps "one common token matched" from beating a
  // document that answers most of the query; additive blending let a short,
  // keyword-dense distractor win on bm25 alone.
  //
  // 2026-12-10：保底 0.55 → 0.32，覆盖面权重 0.45 → 0.68。
  // 原式里「只命中一个通用词」也能保底拿 55% 文本分，而 工具 / 插件 / 失败 / 目录
  // 这类词在全库高频，于是 memory_search("BOM 导致插件静默不加载…") 会把
  // 「工具 cua-driver.exe 经验」这种无关条目以 0.46 拉进返回（实测）。
  // 真正回答问题的那条覆盖率接近 1，几乎不受此改动影响；单词命中的噪声降约四成。
  return clamp(sat * (0.32 + 0.68 * share), 0, 1);
}

/**
 * Score one candidate. `parts` is returned for diagnostics/benchmarks.
 * Options: { now, weights, bm25, coverage }
 */
export function scoreNode(node, options = {}) {
  const now = Number(options.now ?? Date.now());
  const weights = { ...DEFAULT_WEIGHTS, ...(options.weights ?? {}) };
  const retention = retentionOf(node, now);
  const text = textScoreOf({ bm25: options.bm25 ?? 0, coverage: options.coverage ?? 0 });
  const importance = importanceOf(node);
  const usage = usageOf(node, retention);
  const evidence = clamp(Math.log1p(Math.max(0, Number(node.evidence ?? 1))) / Math.log1p(8), 0, 1);
  const total =
    weights.text * text +
    weights.recency * retention +
    weights.importance * importance +
    weights.usage * usage +
    weights.evidence * evidence;
  return {
    score: clamp(total, 0, 1),
    parts: { text, retention, importance, usage, evidence },
    retention
  };
}

/**
 * Token-level novelty of a node against items already picked (for MMR).
 * `tokensFor` 是可选的 token 缓存：MMR 每轮都会重新计算候选与已选项的分词，
 * 候选池到 120 条、选 8 条时就是近千次分词，实测占单次检索 110 ms 的绝大部分。
 */
function novelty(entry, picked, setFor) {
  const left = setFor(entry);
  if (left.size === 0) return 1;
  let most = 0;
  for (const other of picked) {
    const right = setFor(other);
    if (right.size === 0) continue;
    // 一次交集同时得出 dice 与 coverage：dice 对称、coverage 只算左侧覆盖率，
    // 与 text.js 的实现逐值等价，但省掉每次重建 Set 的开销。
    let shared = 0;
    for (const token of left) if (right.has(token)) shared += 1;
    if (shared === 0) continue;
    const similarity = Math.max((2 * shared) / (left.size + right.size), shared / left.size);
    if (similarity > most) most = similarity;
  }
  return 1 - most;
}

function textOf(entry) {
  const item = entry?.node ?? entry;
  return `${item?.title ?? ''} ${item?.body ?? ''}`;
}

/**
 * Maximal Marginal Relevance selection. Avoids spending the injection budget on
 * five paraphrases of the same fact (classic redundancy problem in top-k RAG).
 */
export function mmrSelect(entries, limit, lambda = 0.75) {
  const pool = [...entries];
  const picked = [];
  const cap = Math.max(0, Number(limit) || 0);
  // 每个条目的分词只做一次（对象身份缓存），避免 O(候选 × 已选) 次重复分词。
  const setCache = new Map();
  const setFor = (entry) => {
    let cached = setCache.get(entry);
    if (cached === undefined) {
      cached = new Set(uniqueTokens(textOf(entry), 240));
      setCache.set(entry, cached);
    }
    return cached;
  };
  while (picked.length < cap && pool.length > 0) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let index = 0; index < pool.length; index += 1) {
      const entry = pool[index];
      const relevance = clamp(entry.score ?? 0, 0, 1);
      const value = lambda * relevance + (1 - lambda) * novelty(entry, picked, setFor);
      if (value > bestValue) {
        bestValue = value;
        bestIndex = index;
      }
    }
    const [chosen] = pool.splice(bestIndex, 1);
    picked.push(chosen);
  }
  return picked;
}

/** Reciprocal Rank Fusion, kept for callers that want to fuse heterogeneous lists. */
export function rrf(lists, k = 60) {
  const fused = new Map();
  for (const list of lists) {
    list.forEach((id, index) => {
      fused.set(id, (fused.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return fused;
}

/** Similarity of two stored memories: title identity dominates, body adds detail. */
export function similarityFromTokens(left, right) {
  const title = dice(left.titleTokens, right.titleTokens);
  const body = dice(left.bodyTokens, right.bodyTokens);
  const covered = coverage(left.bodyTokens, right.bodyTokens);
  return {
    title,
    body,
    combined: 0.55 * title + 0.3 * body + 0.15 * covered
  };
}

/** Tokenizes both sides; prefer similarityFromTokens when comparing many pairs. */
export function similarityOf(left, right) {
  return similarityFromTokens(
    { titleTokens: tokenize(left.title ?? ''), bodyTokens: tokenize(left.body ?? '') },
    { titleTokens: tokenize(right.title ?? ''), bodyTokens: tokenize(right.body ?? '') }
  );
}
