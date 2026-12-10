/**
 * 导入器注册表。
 *
 * 内置适配器一律「只有实现、默认不启用」：list 能看到，run 必须显式指定
 * platform + 配置了目录才会读盘。新增平台只需要在 registry 里加一行 register，
 * 删掉同理。
 */
import { validateImporter } from './contract.js';
import { workbuddyImporter } from './workbuddy.js';
import { zcodeImporter } from './zcode.js';
import { qoderImporter } from './qoder.js';
import { qwenImporter } from './qwen.js';
import { opencodeImporter } from './opencode.js';

const REGISTRY = new Map();

export function registerImporter(importer, { silent = false } = {}) {
  const problems = validateImporter(importer);
  if (problems.length > 0) {
    if (!silent) throw new Error(`导入器 ${importer?.id ?? '?'} 不符合契约：${problems.join('；')}`);
    return false;
  }
  REGISTRY.set(importer.id, importer);
  return true;
}

export function getImporter(id) {
  return REGISTRY.get(String(id ?? '')) ?? null;
}

export function listImporters() {
  return [...REGISTRY.values()].map((importer) => ({
    id: importer.id,
    label: importer.label,
    version: importer.version ?? 1,
    description: importer.description ?? ''
  }));
}

// ---- 内置适配器 -----------------------------------------------------------
// 想拆掉某个平台：删掉对应 register 行即可；已导入的数据用
// session key 前缀 `import:<platform>:` 整段清理。
//
// 2026-12-02 接入五个平台。豆包 / 腾讯元宝没有接入：两者都是
// Chromium IndexedDB（leveldb），实测 ldb 文件里零中文明文，内容加密或
// 走服务端，本地没有可解析的会话库。
registerImporter(workbuddyImporter, { silent: true });
registerImporter(zcodeImporter, { silent: true });
registerImporter(qoderImporter, { silent: true });
registerImporter(qwenImporter, { silent: true });
registerImporter(opencodeImporter, { silent: true });

/** 仅供测试：重置注册表。 */
export function __resetRegistry() {
  REGISTRY.clear();
}
