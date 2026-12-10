import { createHash, randomUUID } from 'node:crypto';

/**
 * 整数钳制。tools.js 与 snapshot.js 原先各写了一份逐字相同的实现；
 * 参照 dsh-session-superagent/lib/gates.js「只 re-export，避免两份规则各自漂移」，
 * 此处收敛为单点真源。语义与两份旧实现完全一致：非法值回落 fallback。
 */
export function intIn(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u;
const ASCII_WORD = /[a-z0-9_]+/g;

/** Split text into searchable tokens: lowercase ASCII words plus overlapping CJK bigrams. */
export function tokenize(text) {
  const out = [];
  if (typeof text !== 'string' || text.length === 0) return out;
  const lower = text.toLowerCase();
  for (const word of lower.match(ASCII_WORD) ?? []) {
    if (word.length >= 2 && word.length <= 40) out.push(word);
  }
  let run = '';
  const flush = () => {
    if (run.length === 1) out.push(run);
    for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2));
    run = '';
  };
  for (const ch of lower) {
    if (CJK.test(ch)) run += ch;
    else flush();
  }
  flush();
  return out;
}

/** Unique, deduplicated tokens for an FTS MATCH expression. */
export function queryTokens(text, limit = 32) {
  const seen = new Set();
  for (const token of tokenize(text)) {
    if (token.length < 1) continue;
    seen.add(token);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

/** Rough token estimate: ASCII ~4 chars/token, CJK and others ~0.9 token/char. */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let ascii = 0;
  let wide = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) < 128) ascii += 1;
    else wide += 1;
  }
  return Math.ceil(ascii / 4 + wide * 0.9);
}

/** Truncate on a character budget, appending an ellipsis when shortened. */
export function truncate(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** Collapse whitespace so stored bodies stay compact and comparable. */
export function normalizeSpace(text) {
  return (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim();
}

export function sha1(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

export function uuid() {
  return randomUUID();
}

/** Token-set Jaccard similarity in [0,1]. */
export function jaccard(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

/** Sørensen–Dice similarity: less punishing than Jaccard for short CJK titles. */
export function dice(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

/** Fraction of the query's distinct tokens that the document actually contains. */
export function coverage(queryTokens, docTokens) {
  const query = new Set(queryTokens);
  if (query.size === 0) return 0;
  const doc = new Set(docTokens);
  let hit = 0;
  for (const token of query) if (doc.has(token)) hit += 1;
  return hit / query.size;
}

/**
 * IDF-weighted coverage: rare query tokens count more than common ones.
 *
 * `idf` maps token -> inverse document frequency (higher = rarer). When absent,
 * every token weighs 1 and this is exactly `coverage()`. Callers that scan their
 * corpus can pass real IDF so a hit on "mythpen" outranks a hit on "工具".
 */
export function weightedCoverage(queryTokens, docTokens, idf = null) {
  const query = new Set(queryTokens);
  if (query.size === 0) return 0;
  const doc = new Set(docTokens);
  if (idf === null || typeof idf !== 'object') return coverage(queryTokens, docTokens);
  let hit = 0;
  let total = 0;
  for (const token of query) {
    const weight = Math.max(0.25, Number(idf[token] ?? 1));
    total += weight;
    if (doc.has(token)) hit += weight;
  }
  return total === 0 ? 0 : Math.min(1, hit / total);
}

/**
 * Classify a query into 'exact' (names a specific fact) vs 'broad' (a general
 * question). Exact queries should favour literal text matches; broad queries
 * should lean on importance/graph expansion to find topic-related memories.
 *
 * Pure heuristic: no corpus needed, so it works before IDF is built.
 */
export function classifyQuery(text) {
  const raw = String(text ?? '');
  if (raw.trim().length === 0) return 'broad';
  // Path / identifier / dotted name / mixed-case proper noun → look for a specific thing
  if (/[\\/]|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[a-z]+[A-Z]|[A-Z]{2,}/.test(raw)) return 'exact';
  // Quoted phrase or explicit "what was X" with a named entity
  if (/["“][^"”]{2,}["”]/.test(raw)) return 'exact';
  // Generic question words without a named anchor → broad
  if (/(怎么|如何|为什么|为啥|怎么回事|是什么|怎么办|how|why|what|howto|攻略|教程)/i.test(raw)) return 'broad';
  return 'exact';
}

/**
 * Build an IDF table from tokenized documents: idf = ln(1 + N / df).
 * Rare tokens get larger values; common tokens approach 1. Pure function.
 */
export function buildIdf(tokenLists) {
  const df = new Map();
  let n = 0;
  for (const list of tokenLists) {
    n += 1;
    for (const token of new Set(list)) df.set(token, (df.get(token) ?? 0) + 1);
  }
  const idf = {};
  for (const [token, count] of df) idf[token] = Math.log(1 + n / Math.max(1, count));
  return idf;
}

/** Unique tokens, in first-seen order. */
export function uniqueTokens(text, limit = 400) {
  const seen = new Set();
  for (const token of tokenize(text)) {
    if (token.length < 1) continue;
    seen.add(token);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

const NEGATIVE_TOKENS = [
  '不要', '不用', '不准', '不许', '禁止', '别再', '别用', '避免', '不允许', '禁用',
  'never', "don't", 'do not', 'avoid', 'disable', 'without'
];

/**
 * Coarse polarity for a policy sentence: -1 when it is mainly prohibitive.
 * Only used to spot contradictions, never to rewrite or drop a memory.
 */
export function polarityOf(text) {
  const value = (typeof text === 'string' ? text : '').toLowerCase();
  if (value.length === 0) return 1;
  let negative = 0;
  for (const token of NEGATIVE_TOKENS) {
    if (!value.includes(token)) continue;
    negative += 1;
  }
  return negative > 0 ? -1 : 1;
}

/** Explicit "this replaces the old rule" markers, used before auto-superseding. */
export function hasChangeMarker(text) {
  return /(?:改为|改成|换成|换成用|不再|取消|替代|取代|废弃|instead|no longer|switch to|replace(?:d)? with|deprecate)/i.test(
    typeof text === 'string' ? text : ''
  );
}

export function clamp01(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(1, Math.max(0, parsed));
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private-key]'],
  [/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, 'gh-***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, 'xox-***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[jwt]'],
  [/\b(?:Bearer|bearer)\s+[A-Za-z0-9._~+/-]{12,}=*/g, 'Bearer ***'],
  [/\b(?:Basic|basic)\s+[A-Za-z0-9+/=]{8,}/g, 'Basic ***'],
  [/\b(?:gsk_|hf_|npm_|pypi-|glpat-|dop_v1_|shpat_|xox[baprs]-)[A-Za-z0-9_-]{12,}/g, '[token]'],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, 'AIza***'],
  [/\bya29\.[0-9A-Za-z_-]{20,}\b/g, 'ya29.***'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s/@]+@/gi, '$1***@'],
  [/((?:api[_-]?key|apikey|secret|token|password|passwd|pwd|credential)s?\s*[:=]\s*)["']?[^\s"',;]{6,}/gi, '$1***']
];

// 长 base64 串单独判断：git sha / md5 / sha1 这类纯十六进制标识不是秘密，不能误伤
const BASE64_BLOB = /\b[A-Za-z0-9+/]{40,}={0,2}\b/g;

function looksLikeBase64Secret(value) {
  if (/^[0-9a-fA-F]+$/.test(value)) return false;
  let classes = 0;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  // 有 + / = 的几乎必然是编码后的二进制；没有时要求大小写数字齐备
  return /[+/=]/.test(value) || classes >= 3;
}

/** Redact credentials before anything reaches persistent storage. */
export function redact(text) {
  let out = typeof text === 'string' ? text : '';
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  out = out.replace(BASE64_BLOB, (match) => (looksLikeBase64Secret(match) ? '[redacted]' : match));
  return out;
}

/** UTF-8 字节数：预算按字节算才不会在中文上翻三倍。 */
export function byteLength(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : String(text ?? ''), 'utf8');
}

/** 按 UTF-8 字节裁剪，不切断多字节字符；超预算时补省略号。 */
export function clampToBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (limit === 0) return '';
  if (byteLength(value) <= limit) return value;
  let bytes = 0;
  let out = '';
  const room = Math.max(0, limit - 3);
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > room) break;
    out += ch;
    bytes += size;
  }
  return `${out}…`;
}

/** Plain text from a model content-block array. */
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** Deep-freeze a value, mirroring the host's message immutability contract. */
export function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.getOwnPropertyNames(value)) {
    const child = value[key];
    if (child && typeof child === 'object') deepFreeze(child);
  }
  return Object.freeze(value);
}

/** Build one durable user message the way the host's createUserMessage does. */
export function createUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: uuid() }));
}

export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * 面向中文界面的展示格式化原语。全部为纯函数，只负责把内部数值变成
 * 稳定、可读的文案；不参与检索、打分、预算或任何数据结构的计算。
 * 统一约定：非法值（NaN/Infinity/undefined）一律回落到中性表达，
 * 避免界面出现 "NaN%"、"Infinity 条"、"undefined 毫秒" 这类粗糙输出。
 */

/** 有限非负整数，否则回落 fallback（默认 0）。 */
function safeCount(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}

/** 计数：千位分隔，但不改写数值本身（如 12345 → "12,345"）。 */
export function formatCount(value) {
  return safeCount(value).toLocaleString('en-US');
}

/** 百分比：入参是 0~1 比率；越界钳制，非法值回落 0%。 */
export function formatPercent(ratio) {
  const n = Number(ratio);
  const safe = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
  return `${Math.round(safe * 100)}%`;
}

/** 毫秒：不足 1000 用毫秒，否则换算为秒并保留一位小数。 */
export function formatDuration(ms) {
  const n = safeCount(ms);
  if (n < 1000) return `${n} 毫秒`;
  return `${(n / 1000).toFixed(1)} 秒`;
}

/** 置信度：统一两位小数；非法值回落 0.00。 */
export function formatConfidence(value) {
  const n = Number(value);
  const safe = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
  return safe.toFixed(2);
}

/**
 * 相对天数：不足 1 天说「今天」，1 天说「1 天前」，避免出现「0 天前」。
 * 边界（负数 / NaN / 时钟回拨）一律按今天处理。
 */
export function formatAgeDays(days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n < 1) return '今天';
  return `${safeCount(n)} 天前`;
}

/** 体积：统一 KB，保留一位小数；小于 1 KB 显示实际字节数。 */
export function formatBytes(bytes) {
  const n = safeCount(bytes);
  if (n < 1024) return `${n} 字节`;
  return `${(n / 1024).toFixed(1)} KB`;
}

/** token 数：估算值统一前缀「约」，避免与精确计量混淆。 */
export function formatApproxTokens(tokens) {
  return `约 ${formatCount(tokens)} token`;
}
