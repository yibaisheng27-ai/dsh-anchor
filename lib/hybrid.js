/**
 * 词法 + 向量的融合排序。
 *
 * 只做一件事：把两路互不兼容的排名（FTS5 bm25 与余弦相似度）合并成一个
 * 可以直接喂给 MMR 的 [0,1] 分数。
 *
 * 关键坑（实测踩过）：RRF 原始分只有 1/(60+rank) ≈ 0.016 量级，
 * 直接送进 mmrSelect 时 0.9*relevance 完全压不住 0.1*novelty，
 * MMR 退化成「纯多样性排序」，未召回率从 3.2% 恶化到 19.4%。
 * 因此这里必须先按最大值归一化。
 */
import { rrf } from './scoring.js';

/** 文本偏重权重：检索工具路径用，给字面匹配最高话语权。 */
export const TEXT_WEIGHTS = Object.freeze({
  text: 0.8,
  recency: 0.05,
  importance: 0.1,
  usage: 0.03,
  evidence: 0.02
});

/** 把 rrf 输出的 Map 归一化到 [0,1]。 */
export function normalizeFused(fused) {
  let max = 0;
  for (const value of fused.values()) if (value > max) max = value;
  const out = new Map();
  for (const [id, value] of fused) out.set(id, max > 0 ? value / max : 0);
  return out;
}

/**
 * 融合两路候选。任一为空则退化为另一路。
 * 返回按分数降序的 [{ id, score }]，score ∈ [0,1]。
 */
export function hybridOrder({ lexical = [], vector = [], k = 60 } = {}) {
  const lists = [lexical, vector].filter((list) => Array.isArray(list) && list.length > 0);
  if (lists.length === 0) return [];
  if (lists.length === 1) {
    const fused = rrf(lists, k);
    return [...normalizeFused(fused).entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score);
  }
  const fused = normalizeFused(rrf(lists, k));
  return [...fused.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/** 余弦 top-k。向量均已归一化，点积即余弦。 */
export function cosineTopK(index, query, limit = 60) {
  if (!query || query.length === 0) return [];
  const hits = [];
  for (const [id, vec] of index) {
    if (!vec || vec.length !== query.length) continue;
    let dot = 0;
    for (let i = 0; i < query.length; i += 1) dot += query[i] * vec[i];
    hits.push({ id, score: dot });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, Math.max(0, limit));
}
