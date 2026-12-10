/**
 * 外部会话导入器（预留接口）。
 *
 * 用法（从工具侧）：
 *   memory_import action=list                       看有哪些适配器
 *   memory_import action=detect platform=workbuddy  看这个平台有哪些会话可导
 *   memory_import action=preview platform=... session=...   只读不写，看会变成什么
 *   memory_import action=run platform=... session=... dryRun=false   真正写入 event 表
 *
 * 想接新平台：在 lib/importers/ 下加一个符合 contract.js 契约的文件，
 * 然后在 registry.js 里加一行 registerImporter。想拆：删那一行，再按
 * `import:<platform>:` 前缀清理 event 表。
 */
export {
  IMPORT_EVENT_KINDS,
  isImportedSession,
  makeSessionKey,
  normalizeEvent,
  parseSessionKey,
  validateImporter
} from './contract.js';

export { __resetRegistry, getImporter, listImporters, registerImporter } from './registry.js';
