/**
 * Taxonomy for the memory store: one category per node decides how it is
 * recalled, how long it stays trustworthy, and which layer it lives in.
 */

export const CATEGORIES = [
  'env',
  'tool',
  'project',
  'preference',
  'incident',
  'recipe',
  // 2026-12-09 细分：实测 active 库里 "note" 56 条 100% 是「第 N 轮」轮次切片，
  // "project" 36 条里混着 8 条拍板结论和 16 条通用技术知识。三类分开后，
  // 「其他」归零、切片有自己的短 TTL、决策能长期不过期。
  'digest',
  'decision',
  'knowledge',
  'note'
];

export const CATEGORY_LABEL = {
  env: '环境',
  tool: '工具',
  project: '项目',
  preference: '偏好',
  incident: '故障',
  recipe: '配方',
  digest: '过程',
  decision: '决策',
  knowledge: '知识',
  note: '其他'
};

// 0 = 不过期
export const TTL_DAYS = {
  env: 30,
  tool: 90,
  project: 365,
  preference: 0,
  incident: 180,
  recipe: 90,
  // 轮次切片是 consolidate 的短期原料，不是知识：7 天没被用掉就该归档
  digest: 7,
  // 拍板的约定（改哪个值、以后按什么来）长期有效，不做过期
  decision: 0,
  knowledge: 365,
  note: 180
};

const ENV_PATTERNS = [
  // 2026-12-09：把「目录」从通用触发词里去掉——短句里只要出现「目录」就判环境事实太宽，
  // 实测「事故教训：目录联接搞坏…」「数据在 user 目录下的 mythpen 子目录里」都被判成 env。
  // 保留「路径 / 安装目录 / 安装位置 / 装在哪」这类明确说法。
  /(?:路径|装在哪|安装位置|安装目录|版本|端口|环境变量|用户名|系统变量)/,
  /\bv\d+\.\d+(?:\.\d+)?\b/i,
  /\b(?:node|npm|pnpm|java|jdk|python|adb|docker|wsl|sdk)\b[^\n]{0,16}\d+\.\d+/i,
  /\b(?:localhost|127\.0\.0\.1):\d+/i
];

// 2026-12-02：原来「句子里有 X:\ 路径」直接判 env，结果任何会话摘要只要提到
// 一个路径就被归成环境事实（实测 env 39 条里大半是摘要）。路径单独出现不再
// 算证据，只有短句（<=200 字符，环境事实通常是短句）才当作环境描述。
// 同理，「目录/版本」这类意图词也只在短句里算数；长文本只认端口、环境变量
// 这种强信号，否则一句「把目录移到 D:\…」的摘要又会被判成 env。
const WINDOWS_PATH = /[A-Za-z]:\\/;
const ENV_PATH_MAX_CHARS = 200;
const STRONG_ENV_PATTERNS = [
  /\b(?:localhost|127\.0\.0\.1):\d+/i,
  /(?:环境变量|系统变量)/,
  /\bPATH\s*=/i
];

const TOOL_TAGS = new Set(['tool-error', 'tool-note', '工具']);

// 拍板/约定：这类内容的价值在「以后都按这个来」，过期就再也找不着了，所以单列一类。
// 判据只收强信号：事故复盘里几乎都带「结论：」，收进来会把教训误判成拍板（#45 实测误判）。
const DECISION_PATTERN = /(拍板|定为|锁定为|统一为|一律|以后都|以后只|以后不再|以后按|不要再|禁止|铁律|即生效|定稿)/;
// 具体项目/本机实体的名字：有这些才归 project，否则 semantic 就是通用知识。
const PROJECT_ENTITY = /(Mythpen|妙笔|黑潮|DSH|DeepSeek|cordis|记忆库|memory_|\bmythpen|\.py\b|\.mjs\b|\.db\b|脚本|插件|profile)/;

/** Pick the single category a node belongs to. Explicit values win. */
export function classify({ kind = 'semantic', scope = 'project', tags = [], title = '', body = '' } = {}) {
  const tagList = Array.isArray(tags) ? tags : [];
  if (kind === 'policy') return 'preference';
  if (kind === 'tool') return 'tool';
  if (tagList.some((tag) => TOOL_TAGS.has(tag))) return 'tool';
  if (kind === 'procedural') return 'recipe';
  if (tagList.includes('workflow')) return 'recipe';
  // 2026-12-02：会话级切片（「第 N 轮：…」）是 consolidate 的原料，本质是过程记录。
  // 它们正文里常带路径/版本号，旧顺序会先被 env 规则截走，实测有「第 7 轮：怎么回事又？」
  // 被判成环境事实。真正的环境事实由 consolidate 提炼成 semantic/global 后再判。
  // 2026-12-09：单列 digest，不再塞进 note（那样「其他」会被切片填满，看不清真正的杂项）。
  if (kind === 'episodic' && scope === 'session') return 'digest';
  const text = `${title} ${body}`;
  if (text.length <= ENV_PATH_MAX_CHARS) {
    if (ENV_PATTERNS.some((pattern) => pattern.test(text)) || WINDOWS_PATH.test(text)) return 'env';
  } else if (STRONG_ENV_PATTERNS.some((pattern) => pattern.test(text))) {
    return 'env';
  }
  if (kind === 'episodic' && scope === 'project') return 'incident';
  if (DECISION_PATTERN.test(text)) return 'decision';
  if (PROJECT_ENTITY.test(text)) return 'project';
  if (kind === 'semantic') return 'knowledge';
  return 'note';
}

export function normalizeCategory(value) {
  return CATEGORIES.includes(value) ? value : undefined;
}

/**
 * 领域维度（2026-12-02 新增，与 category 正交）。
 *
 * category 决定 TTL 与注入层，domain 只回答「这条属于哪个话题域」，用来把
 * DSH 配置、Mythpen 项目事实、记忆库自身的坑分开。存在 tags 里的 `domain:xxx`，
 * 不新增表字段，检索时按 tags 过滤。
 */
export const DOMAINS = ['memory', 'agentlab', 'mythpen', 'dsh', 'env', 'general'];

// 顺序即优先级：记忆库自身提到 DSH 时归 memory，不当成 DSH 通用配置。
const DOMAIN_RULES = [
  ['memory', /(?:\u8bb0\u5fc6\u5e93|memory_search|memory_expand|memory_remember|consolidate|\u53ec\u56de|\u6ce8\u5165\u9884\u7b97|\u8bb0\u5fc6\u6761\u76ee)/i],
  ['agentlab', /(?:AgentLab|rea_call|rea_tools|\blaya\b|bge-|Kali|\u865a\u62df\u673a|\u9006\u5411)/i],
  ['mythpen', /(?:Mythpen|\u5999\u7b14|\u9ed1\u6f6e|\u5c0f\u8bf4|\u7ae0\u8282|\u8bbe\u5b9a\u96c6)/i],
  ['dsh', /(?:DSH|DeepSeek Harness|cordis|profile|\u63d2\u4ef6|\u4f1a\u8bdd\u65e5\u5fd7)/i],
  ['env', /[A-Za-z]:\\|(?:\u5b89\u88c5|\u7248\u672c|\u7aef\u53e3|\u73af\u5883\u53d8\u91cf)/]
];

/** 取已有 tags 里的 domain:xxx；没有就按内容推断，兜底 general。 */
export function inferDomain({ title = '', body = '', existing = [] } = {}) {
  for (const tag of Array.isArray(existing) ? existing : []) {
    if (typeof tag !== 'string' || !tag.startsWith('domain:')) continue;
    const value = tag.slice('domain:'.length);
    if (DOMAINS.includes(value)) return value;
  }
  const text = `${title} ${body}`;
  for (const [name, pattern] of DOMAIN_RULES) {
    if (pattern.test(text)) return name;
  }
  return 'general';
}

export function ageDaysOf(node, now = Date.now()) {
  const stamp = Number(node.last_verified_at ?? node.updated_at ?? node.created_at ?? now);
  return Math.max(0, (now - stamp) / 86400000);
}

/** True when a fact is old enough that it should be re-checked before use. */
export function isStale(node, now = Date.now()) {
  const ttl = TTL_DAYS[node.category ?? 'note'] ?? 180;
  if (!(ttl > 0)) return false;
  return ageDaysOf(node, now) > ttl;
}

/** Recall layer: base(常备) / project(项目) / episode(本次会话). */
export function layerOf(node) {
  if (node.scope === 'global') return 'base';
  if (node.scope === 'session') return 'episode';
  return 'project';
}

export const LAYER_LABEL = { base: '基础', project: '项目', episode: '本次' };
