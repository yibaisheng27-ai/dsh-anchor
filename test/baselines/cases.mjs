/**
 * 配置归一化的边界输入集（19 组）。
 *
 * 同时供 refactor-equivalence.test.mjs 与内联基线 behavior.json 使用，
 * 保证「跑出来的期望值」和「比对的输入」永远是同一份。
 */

export const CASES = [
  {},
  null,
  undefined,
  { enabled: false },
  { dbPath: 'D:/x/m.db' },
  { capture: { episodic: 'off', snapshotChars: 99999, snapshotTurns: 0, episodeTtlDays: 3 } },
  { capture: { episodic: 'bogus', snapshotChars: 'abc', snapshotTurns: -1 } },
  { dedupe: { threshold: 0.9, mergeThreshold: 0.75 } },
  { recall: { maxNodes: 3, maxBytes: 100, digestMode: 'compaction', layerCaps: { base: 1 } } },
  { recall: { weights: { text: 0.7, bogus: 9 } } },
  { recall: { deterministicLookup: { enabled: false, minTitleChars: 99, maxNodes: 0, categories: ['a', 'b'], kinds: ['k'] } } },
  { recall: { digestMode: 'always', digestEveryTurns: 1, digestChars: 'x' } },
  { consolidate: { everyTurns: 2, maxTokensPerDay: 1, model: 'm' } },
  { events: { retentionDays: 7 } },
  { panel: { exe: 'D:/p/MemoryPanel.exe' } },
  { taskProfile: { enabled: true } },
  { taskProfile: { enabled: false, light: { briefingChars: -5 }, deep: { recallMaxBytes: 999999 } } },
  {
    taskProfile: {
      enabled: true,
      longFromTurn: 999,
      shortUntilTurn: 'oops',
      deep: { recallMaxBytes: 999999, checkpointEveryTurns: 1, consolidateMinIntervalMs: 1 },
      light: { briefingChars: 1, spreadHops: 99 },
      explicitRecallWords: ['a', 'b']
    }
  },
  { recall: { maxChars: 99999 }, capture: {}, taskProfile: {}, consolidate: {}, panel: {}, dedupe: {}, events: {} }
];

/**
 * 把输出里的绝对路径抹成占位符，使基线不依赖具体机器盘符。
 * 路径优先级另有 config.test.mjs 专门覆盖，这里只比归一化逻辑本身。
 */
export function normalizePaths(value) {
  if (typeof value === 'string') {
    return /^(?:[A-Za-z]:[\\/]|\/)/.test(value) ? '<PATH>' : value;
  }
  if (Array.isArray(value)) return value.map(normalizePaths);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizePaths(item)]));
  }
  return value;
}
