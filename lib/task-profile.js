/**
 * 长短任务记忆分档（task profile）
 *
 * 目标：短问答不必每轮全价注入一整份背景资料，长任务则在需要时给足历史并
 * 周期性写进度快照。全部判定只用 stateFor() 已有的状态字段，不新增采集。
 *
 * 这个模块只做纯计算：档位判定与「按档覆盖配置」。副作用（写 state、写日志、
 * 决定跳过注入）留在 index.js，方便单测，也保证开关关闭时零副作用。
 */

export const DEFAULT_EXPLICIT_RECALL_WORDS = [
  '之前', '上次', '记得', '以前', '继续', '接着', '按之前约定'
];

const TIER_RANK = { LIGHT: 0, STANDARD: 1, DEEP: 2 };

/** 数值钳制：非法值回落默认，绝不让配置写错导致插件加载失败。 */
export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function wordsOf(profile) {
  const raw = Array.isArray(profile.explicitRecallWords) ? profile.explicitRecallWords : [];
  const words = raw.filter((w) => typeof w === 'string' && w.length > 0).slice(0, 24);
  return words.length > 0 ? words : DEFAULT_EXPLICIT_RECALL_WORDS;
}

/**
 * 判定本轮档位。
 *
 * - enabled !== true 时返回 STANDARD 且 pinned=false，调用方据此完全走原路径。
 * - 「只升不降」：一旦达到 DEEP 就由调用方把 pinned 写回 state，之后恒为 DEEP，
 *   避免档位来回抖动反复改变注入文本、打断可复用的前缀缓存。
 * - 显式记忆词常开：命中时至少升到 STANDARD，保证用户明确要历史时不被短档漏掉；
 *   但不会把 DEEP 拉低。
 * - 测试会话不参与分档（它的写入本来就由 suppressed() 抑制）。
 *
 * @returns {{tier:'LIGHT'|'STANDARD'|'DEEP', reason:string, explicitRecall:boolean, pinned:boolean}}
 */
export function resolveTier(state, cfg, promptText = '') {
  const profile = cfg?.taskProfile ?? {};
  const text = String(promptText ?? '');
  const explicitRecall = wordsOf(profile).some((word) => text.includes(word));

  if (profile.enabled !== true) {
    return { tier: 'STANDARD', reason: 'disabled', explicitRecall, pinned: false };
  }

  const s = state ?? {};
  if (s.testSession === true) {
    return { tier: 'STANDARD', reason: 'test-session', explicitRecall, pinned: false };
  }

  const turn = Math.max(1, Math.round(Number(s.turn) || 0));
  // state.tools 每轮会清空，所以用跨轮累计值判定长任务，避免漏判「一轮调很多工具」。
  const toolCount = Math.max(
    Array.isArray(s.tools) ? s.tools.length : 0,
    Math.round(Number(s.totalTools) || 0)
  );
  if (s.tierPinned === true) {
    return { tier: 'DEEP', reason: 'pinned', explicitRecall, pinned: true };
  }

  const longFromTurn = clampInt(profile.longFromTurn, 2, 30, 6);
  const longFromTools = clampInt(profile.longFromTools, 1, 100, 10);
  const shortUntilTurn = clampInt(profile.shortUntilTurn, 1, 60, 9);
  const shortPromptChars = clampInt(profile.shortPromptChars, 20, 1000, 120);
  const deepMinTools = clampInt(profile.deepMinTools, 0, 100, 3);

  let tier;
  let reason;
  let pinned = false;
  // 实测校准：只看轮次会把「10 轮纯问答」误判成长任务，反而放宽预算、周期生成
  // digest，注入量净增 32%。因此 DEEP 必须有复杂度信号（用过工具），纯轮次不够。
  if (toolCount >= longFromTools) {
    tier = 'DEEP';
    reason = 'many-tools';
    pinned = true;
  } else if (turn >= longFromTurn && toolCount >= deepMinTools) {
    tier = 'DEEP';
    reason = 'long-task';
    pinned = true;
  } else if (turn <= 1) {
    tier = 'LIGHT';
    reason = 'first-turn';
  } else if (turn <= shortUntilTurn && toolCount === 0 && text.length < shortPromptChars) {
    tier = 'LIGHT';
    reason = 'short-task';
  } else {
    tier = 'STANDARD';
    reason = 'default';
  }

  if (explicitRecall && TIER_RANK[tier] < TIER_RANK.STANDARD) {
    tier = 'STANDARD';
    reason = 'explicit-recall';
  }
  return { tier, reason, explicitRecall, pinned };
}

/**
 * 按档构造一份配置。STANDARD / 开关关闭时返回**同一个 cfg 对象**，
 * 保证关闭状态下所有下游调用与改动前逐字节等价。
 *
 * LIGHT 的精简召回仍保留 deterministicLookup（常备偏好标题被明确提及时
 * O(1) 直查短路），即 11-06 落地的确定性直查层正是短档的低成本地基。
 */
export function effectiveConfig(cfg, tier) {
  if (cfg?.taskProfile?.enabled !== true || tier === 'STANDARD') return cfg;

  if (tier === 'LIGHT') {
    const light = cfg.taskProfile.light ?? {};
    const maxBytes = clampInt(light.recallMaxBytes, 400, 12000, 800);
    const recall = {
      ...cfg.recall,
      maxNodes: clampInt(light.recallMaxNodes, 1, 32, 2),
      maxBytes,
      maxChars: Math.min(cfg.recall.maxChars, Math.round(maxBytes / 3)),
      spreadHops: clampInt(light.spreadHops, 0, 4, 0),
      profile: light.portrait === true ? cfg.recall.profile : false,
      digest: light.digest === true ? cfg.recall.digest : false
    };
    if (light.briefingCompact !== false) {
      const briefingChars = clampInt(light.briefingChars, 100, 2400, 400);
      recall.briefingChars = Math.min(cfg.recall.briefingChars, briefingChars);
      recall.briefingBytes = Math.min(cfg.recall.briefingBytes, Math.round(briefingChars * 3));
    }
    return { ...cfg, recall };
  }

  if (tier === 'DEEP') {
    const deep = cfg.taskProfile.deep ?? {};
    const maxBytes = clampInt(deep.recallMaxBytes, 400, 12000, 4800);
    return {
      ...cfg,
      recall: {
        ...cfg.recall,
        maxNodes: clampInt(deep.recallMaxNodes, 1, 32, 12),
        maxBytes,
        maxChars: Math.max(cfg.recall.maxChars, Math.round(maxBytes / 3)),
        digestEveryTurns: clampInt(deep.digestEveryTurns, 2, 30, 6)
      },
      consolidate: {
        ...cfg.consolidate,
        everyTurns: clampInt(deep.consolidateEveryTurns, 2, 30, 4),
        minIntervalMs: clampInt(deep.consolidateMinIntervalMs, 60000, 3600000, 300000)
      }
    };
  }

  return cfg;
}
