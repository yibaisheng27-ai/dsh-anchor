/**
 * 外部会话导入器的契约（2026-12-02）。
 *
 * 目的不是「把各平台聊天全灌进库」，而是留一个可插拔的口子：以后想接
 * WorkBuddy / Qoder / 千问，只写一个符合本契约的适配器；想拆就摘掉注册行，
 * 已经导入的数据按 session 前缀整段清掉即可。
 *
 * 三条硬约束：
 *  1. 导入只写 event 表，不写 node 表 —— 原始对话不该参与检索、不该占注入预算。
 *  2. 会话 id 统一加 `import:<platform>:` 前缀，便于按平台统计与整体清理。
 *  3. 适配器只做「读取 + 规范化」，不做打分、不做摘要、不调模型。
 */

/** event 表接受的 kind（与 lib/constants 的 EVENT_KINDS 保持一致）。 */
export const IMPORT_EVENT_KINDS = Object.freeze(['user', 'assistant', 'tool', 'system']);

const SESSION_PREFIX = 'import:';

/** 生成全局唯一的会话 key：import:<platform>:<nativeId>。 */
export function makeSessionKey(platform, nativeId) {
  const clean = String(nativeId ?? '').trim().replace(/[^\w.:-]/g, '_');
  if (clean.length === 0) throw new Error('nativeId 不能为空');
  return `${SESSION_PREFIX}${platform}:${clean}`;
}

/** 反解会话 key，用于按平台统计/清理。 */
export function parseSessionKey(key) {
  const text = String(key ?? '');
  if (!text.startsWith(SESSION_PREFIX)) return null;
  const rest = text.slice(SESSION_PREFIX.length);
  const at = rest.indexOf(':');
  if (at <= 0) return null;
  return { platform: rest.slice(0, at), nativeId: rest.slice(at + 1) };
}

/** 是否由导入器写入的会话。 */
export function isImportedSession(key) {
  return String(key ?? '').startsWith(SESSION_PREFIX);
}

/**
 * 规范化一条事件。适配器只要给出 kind 和 text，其余字段在这里兜底。
 * 返回 null 表示这条不值得存（空文本、超长垃圾、未知 kind）。
 */
export function normalizeEvent(input, { maxChars = 600 } = {}) {
  if (input === null || typeof input !== 'object') return null;
  const kind = String(input.kind ?? '');
  if (!IMPORT_EVENT_KINDS.includes(kind)) return null;
  const raw = typeof input.text === 'string' ? input.text : '';
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return null;
  const tool = typeof input.tool === 'string' && input.tool.trim().length > 0 ? input.tool.trim().slice(0, 40) : undefined;
  const turn = Number.isFinite(Number(input.turn)) ? Math.max(1, Math.floor(Number(input.turn))) : 1;
  return {
    turn,
    kind,
    ...(tool === undefined ? {} : { tool }),
    text: text.length > maxChars ? `${text.slice(0, maxChars - 1)}\u2026` : text,
    chars: Math.min(text.length, maxChars)
  };
}

/** 校验一个适配器对象是否满足契约；返回问题列表，空数组表示合格。 */
export function validateImporter(importer) {
  const problems = [];
  if (importer === null || typeof importer !== 'object') return ['importer 必须是对象'];
  if (typeof importer.id !== 'string' || !/^[a-z0-9-]{2,32}$/.test(importer.id)) {
    problems.push('id 必须是 2-32 位小写字母/数字/连字符');
  }
  if (typeof importer.label !== 'string' || importer.label.trim().length === 0) problems.push('label 不能为空');
  if (typeof importer.detect !== 'function') problems.push('缺少 detect(config)');
  if (typeof importer.read !== 'function') problems.push('缺少 read(sessionKey, options)');
  return problems;
}
