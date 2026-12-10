/**
 * 配置归一化：默认值、钳制、路径解析的唯一入口。
 *
 * 参照 dsh-proactive/lib/config.js（DEFAULT_CONFIG + resolveConfig，坏值回退默认）
 * 与 dsh-proactive/lib/settings.js（封闭键集校验）以及
 * dsh-session-superagent/lib/index.js 头部写明的配置优先级约定。
 *
 * 配置优先级（与优化前等价，新增第 3 层仅在不设环境变量时完全不生效）：
 *   1. cordis.patch.yml 里用户显式写出的字段（tuning 不覆盖）
 *   2. tuning.json 里自优化补的空缺（见 lib/tuning.js 的 mergeTuning）
 *   3. DSH_MEMORY_DB 环境变量（可选，未设置时跳过）
 *   4. CONFIG_DEFAULTS / DEFAULT_DB_PATH 内置默认
 *
 * 本模块为纯计算 + path.resolve，无 I/O、无定时器、无 Cordis，可脱离宿主单测。
 */

import path from 'node:path';

import { DELTA_DEFAULTS } from './delta-injection.js';

import { clampInt, DEFAULT_EXPLICIT_RECALL_WORDS } from './task-profile.js';
import { DEFAULT_DB_PATH, DEFAULT_PANEL_EXE, DB_PATH_ENV, ENUMS } from './contracts.js';
import os from 'node:os';

/** 全部数值默认值与钳制区间。值与优化前 normalizeConfig 内联字面量逐字段相同。 */
export const CONFIG_DEFAULTS = Object.freeze({
  dbPath: DEFAULT_DB_PATH,
  panelExe: DEFAULT_PANEL_EXE,
  capture: Object.freeze({
    episodic: 'smart',
    episodeTtlDays: 14,
    snapshotChars: Object.freeze({ min: 400, max: 4000, fallback: 2000 }),
    snapshotTurns: Object.freeze({ min: 2, max: 30, fallback: 10 }),
    reasoningLessons: Object.freeze({
      maxChars: Object.freeze({ min: 200, max: 2000, fallback: 600 }),
      minOverlap: Object.freeze({ min: 0.01, max: 0.5, fallback: 0.08 }),
      maxParts: Object.freeze({ min: 1, max: 8, fallback: 4 }),
      partChars: Object.freeze({ min: 200, max: 4000, fallback: 1200 })
    })
  }),
  dedupe: Object.freeze({ threshold: 0.82, mergeThreshold: 0.82 }),
  recall: Object.freeze({
    maxNodes: 8,
    maxCandidates: 64,
    maxChars: 3200,
    spreadHops: 2,
    pprIterations: 8,
    restart: 0.35,
    mmrLambda: 0.75,
    minScore: 0.08,
    // 开局自动注入只看最近 N 天的记忆；base 层（长期约定）豁免。
    // 设 0 或负数表示关闭时间闸门（回到「所有高分条目都注入」的旧行为）。
    // memory_search 工具查询不受此限制，老记忆照样能查出来。
    recentDays: 14,
    // 分层预算按候选分布动态分配；置 false 回到固定 30/45/25。
    dynamicBudget: true,
    // 查询意图分层（精确查询 vs 泛问）；置 false 回到统一权重。
    intentWeights: true,
    // memory_search 显式返回 found / unknown / conflict 状态；
    // 置 false 时不输出 status/conflicts 字段，回到原返回结构。
    searchStatus: true,
    // LIGHT 档「这句话跟库有关吗」的向量预筛（2026-12-02）。
    // 旧行为只认 7 个显式记忆词；打开后按余弦相似度放行，阈值不够就静默。
    // 设 enabled: false 回到纯关键词判断；向量不可用时自动退回关键词行为。
    semanticGate: Object.freeze({ enabled: true, threshold: 0.55, topK: 8 }),
    // 同一工作区的历史会话记忆也参与召回（否则会话级记忆换会话就再也读不到）
    sessionFallback: true,
    // 每日维护时给孤立节点补语义近邻；co_recall 共现边在扩散中降权
    graphRepair: Object.freeze({ enabled: true, minSimilarity: 0.25, maxNeighbors: 2 }),
    briefingNodes: 6,
    briefingChars: 800,
    briefingBytes: 2400,
    profileChars: 200,
    digestMode: 'auto',
    digestChars: 400,
    digestTurns: 3,
    digestEveryTurns: 10,
    digestEveryTurnsMin: 2,
    excerptChars: 480,
    deterministicLookup: Object.freeze({
      minTitleChars: Object.freeze({ min: 2, max: 20, fallback: 4 }),
      maxNodes: Object.freeze({ min: 1, max: 8, fallback: 2 }),
      listLimit: 8
    })
  }),
  events: Object.freeze({ retentionDays: 0 }),
  laya: Object.freeze({
    enabled: false,
    url: 'http://127.0.0.1:8765',
    // 本地服务安装目录：按需拉起时直接执行 <home>/venv/Scripts/laya-serve，
    // 不经过 bash（宿主进程的 PATH 里通常没有 bash）。
    home: path.join(os.homedir(), '.dsh', 'laya'),
    // 默认基础模型；换成微调模型时显式指定注册名（如 memory-gatekeeper）。
    model: 'laya',
    timeoutMs: 2000,
    maxFailures: 3,
    cooldownMs: 60000,
    cacheSize: 256,
    minConfidence: 0.75,
    guards: Object.freeze({ injection: false, dedupe: false, promotion: false, relevance: false }),
    // 适配层：规则优先 + Laya 语义增强，默认关闭；开启后 guard 结果才与本地规则融合。
    adapter: Object.freeze({ enabled: false, sameFactThreshold: 0.82 }),
    // 闲置分类整理：活动停止 N 分钟后用分类模型整理，跑完休眠；默认关闭。
    idle: Object.freeze({ enabled: false, idleMs: 300000, minConfidence: 0.8, maxNodes: 20, batchSize: 8 })
  }),
  // 语义检索（可选）：进程内 ONNX 编码 + 与词法做 RRF 融合。
  // 运行时目录缺失或模型加载失败时自动降级为纯词法，不影响主流程。
  vector: Object.freeze({
    enabled: false,
    // 独立于插件仓库的外部运行时：node_modules + models 都在这里，插件本身保持零依赖。
    runtimeDir: path.join(os.homedir(), '.dsh', 'embed'),
    model: 'bge-small-zh-v1.5',
    dtype: 'fp32',
    topK: 60,
    // bge v1.5 官方建议给查询加指令前缀；实测对 R@5 有增益。
    queryPrefix: '为这个句子生成表示以用于检索相关文章：',
    retryMs: 300000,
    // 索引回填：插件启动后延迟开始，分批编码缺失节点，跑完即止（不常驻）。
    backfill: Object.freeze({ enabled: true, startupDelayMs: 45000, intervalMs: 600000, maxPerRun: 40 })
  }),
  // cross-encoder 精排（2026-12-02）：对词法/向量粗排的前 pool 条做 (query, doc) 打分。
  // 模型与缓存放在插件仓库之外；加载失败或缓存缺失时静默跳过，检索保持原顺序。
  rerank: Object.freeze({
    enabled: true,
    // 空字符串表示复用 vector.runtimeDir（同一个 transformers 运行时），不要填成绝对路径。
    runtimeDir: '',
    model: 'Xenova/bge-reranker-base',
    dtype: 'q8',
    cacheDir: path.join(os.homedir(), '.dsh', 'rerank-cache'),
    maxLength: 512,
    batchSize: 16,
    // 只对粗排前 N 条重排；N 越大越准也越慢，实测 20 条约 200~300 ms。
    pool: 30,
    // 重排后低于该分数的候选直接丢弃（0 = 不丢，只重排）
    minScore: 0
  }),
  // 外部会话导入器（2026-12-02 预留接口）。
  // 默认 enabled: false —— 适配器能 list/detect/preview，但 write 要显式开启。
  // adapters.<id> 透传给对应适配器的 detect/read，例如 { workbuddy: { dir: '...' } }。
  importers: Object.freeze({
    enabled: false,
    adapters: Object.freeze({})
  }),
  consolidate: Object.freeze({
    everyTurns: 6,
    minIntervalMs: 600000,
    maxCallsPerSession: 20,
    maxCallsPerDay: 60,
    maxTokensPerDay: 50000,
    maxTokensPerSession: 8000,
    timeoutMs: 90000,
    maxInputChars: 7000,
    // 规则式会话晋升：consolidate 没跑时的兜底。门槛刻意设高，宁可少升也不要误抽。
    sessionPromotion: Object.freeze({ enabled: true, minInjections: 2, minConfidence: 0.7 })
  }),
  taskProfile: Object.freeze({
    shortUntilTurn: Object.freeze([1, 60, 9]),
    longFromTurn: Object.freeze([2, 30, 6]),
    longFromTools: Object.freeze([1, 100, 10]),
    deepMinTools: Object.freeze([0, 100, 3]),
    shortPromptChars: Object.freeze([20, 1000, 120]),
    explicitRecallWordsLimit: 24,
    light: Object.freeze({
      briefingChars: Object.freeze([100, 2400, 400]),
      recallMaxNodes: Object.freeze([1, 32, 2]),
      recallMaxBytes: Object.freeze([400, 12000, 800]),
      spreadHops: Object.freeze([0, 4, 0])
    }),
    deep: Object.freeze({
      recallMaxNodes: Object.freeze([1, 32, 12]),
      recallMaxBytes: Object.freeze([400, 12000, 4800]),
      digestEveryTurns: Object.freeze([2, 30, 6]),
      checkpointEveryTurns: Object.freeze([2, 30, 8]),
      consolidateEveryTurns: Object.freeze([2, 30, 4]),
      consolidateMinIntervalMs: Object.freeze([60000, 3600000, 300000])
    })
  })
});

const D = CONFIG_DEFAULTS;

/** dbPath 解析：显式配置 > 可选环境变量 > 内置默认。未设环境变量时逐字等价于旧实现。 */
export function resolveDbPath(raw) {
  const explicit = typeof raw?.dbPath === 'string' && raw.dbPath.trim().length > 0 ? raw.dbPath.trim() : '';
  if (explicit.length > 0) return explicit;
  const fromEnv = typeof process.env[DB_PATH_ENV] === 'string' ? process.env[DB_PATH_ENV].trim() : '';
  if (fromEnv.length > 0) return fromEnv;
  if (typeof D.dbPath === 'string' && D.dbPath.length > 0) return D.dbPath;
  // 发布版兜底：未配置时落在用户自己的目录下（<home>/.dsh/anchor/memory.db），
  // 不硬编码任何一台机器的路径。
  const homeDir = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0
    ? process.env.DSH_HOME.trim()
    : path.join(os.homedir(), '.dsh');
  return path.join(homeDir, 'anchor', 'memory.db');
}

/** tuning.json 与 db 同目录；优化器写它，插件启动时读一次。 */
export function tuningDirOf(raw) {
  return path.dirname(path.resolve(resolveDbPath(raw)));
}

export function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {};
  const dbPathRaw = resolveDbPath(input);
  const recallCfg = input.recall !== null && typeof input.recall === 'object' ? input.recall : {};
  const consolidateCfg = input.consolidate !== null && typeof input.consolidate === 'object' ? input.consolidate : {};
  const captureCfg = input.capture !== null && typeof input.capture === 'object' ? input.capture : {};
  const reasoningCfg =
    captureCfg.reasoningLessons !== null && typeof captureCfg.reasoningLessons === 'object'
      ? captureCfg.reasoningLessons
      : {};
  const reasoningLimits = D.capture.reasoningLessons;
  const panelCfg = input.panel !== null && typeof input.panel === 'object' ? input.panel : {};
  const layaCfg = input.laya !== null && typeof input.laya === 'object' ? input.laya : {};
  const vectorCfg = input.vector !== null && typeof input.vector === 'object' ? input.vector : {};
  const dedupeCfg = input.dedupe !== null && typeof input.dedupe === 'object' ? input.dedupe : {};
  const taskProfileCfg = input.taskProfile !== null && typeof input.taskProfile === 'object' ? input.taskProfile : {};
  const importersCfg = input.importers !== null && typeof input.importers === 'object' ? input.importers : {};
  const rerankCfg = input.rerank !== null && typeof input.rerank === 'object' ? input.rerank : {};
  const lightCfg = taskProfileCfg.light !== null && typeof taskProfileCfg.light === 'object' ? taskProfileCfg.light : {};
  const deepCfg = taskProfileCfg.deep !== null && typeof taskProfileCfg.deep === 'object' ? taskProfileCfg.deep : {};
  const weightsCfg = recallCfg.weights !== null && typeof recallCfg.weights === 'object' ? recallCfg.weights : {};
  const episodicMode = typeof captureCfg.episodic === 'string' ? captureCfg.episodic : D.capture.episodic;
  const detLimits = D.recall.deterministicLookup;
  return {
    dbPath: path.resolve(dbPathRaw),
    enabled: input.enabled !== false,
    capture: {
      enabled: captureCfg.enabled !== false,
      policy: captureCfg.policy !== false,
      episodic: ENUMS.EPISODIC_MODES.includes(episodicMode) ? episodicMode : D.capture.episodic,
      toolFailures: captureCfg.toolFailures !== false,
      events: captureCfg.events !== false,
      skipTestSessions: captureCfg.skipTestSessions !== false,
      episodeTtlDays: Number.isFinite(Number(captureCfg.episodeTtlDays))
        ? Math.max(0, Number(captureCfg.episodeTtlDays))
        : D.capture.episodeTtlDays,
      // 上下文写满（压缩/裁剪）时把被挤出上下文的部分固化成一条会话快照
      snapshot: captureCfg.snapshot !== false,
      snapshotChars: Number.isFinite(Number(captureCfg.snapshotChars))
        ? Math.min(D.capture.snapshotChars.max, Math.max(D.capture.snapshotChars.min, Number(captureCfg.snapshotChars)))
        : D.capture.snapshotChars.fallback,
      snapshotTurns: Number.isFinite(Number(captureCfg.snapshotTurns))
        ? Math.min(D.capture.snapshotTurns.max, Math.max(D.capture.snapshotTurns.min, Number(captureCfg.snapshotTurns)))
        : D.capture.snapshotTurns.fallback,
      // 思考过程只提炼「失败→修复」教训，默认关闭；未配置时该键不出现，输出与 0.9.5 等价。
      ...(captureCfg.reasoningLessons !== null && typeof captureCfg.reasoningLessons === 'object'
        ? {
            reasoningLessons: {
              enabled: reasoningCfg.enabled === true,
              maxChars: Number.isFinite(Number(reasoningCfg.maxChars))
                ? Math.min(
                    reasoningLimits.maxChars.max,
                    Math.max(reasoningLimits.maxChars.min, Number(reasoningCfg.maxChars))
                  )
                : reasoningLimits.maxChars.fallback,
              minOverlap: Number.isFinite(Number(reasoningCfg.minOverlap))
                ? Math.min(
                    reasoningLimits.minOverlap.max,
                    Math.max(reasoningLimits.minOverlap.min, Number(reasoningCfg.minOverlap))
                  )
                : reasoningLimits.minOverlap.fallback,
              maxParts: Number.isFinite(Number(reasoningCfg.maxParts))
                ? Math.min(
                    reasoningLimits.maxParts.max,
                    Math.max(reasoningLimits.maxParts.min, Number(reasoningCfg.maxParts))
                  )
                : reasoningLimits.maxParts.fallback,
              partChars: Number.isFinite(Number(reasoningCfg.partChars))
                ? Math.min(
                    reasoningLimits.partChars.max,
                    Math.max(reasoningLimits.partChars.min, Number(reasoningCfg.partChars))
                  )
                : reasoningLimits.partChars.fallback
            }
          }
        : {})
    },
    dedupe: {
      enabled: dedupeCfg.enabled !== false,
      threshold: Number.isFinite(Number(dedupeCfg.threshold)) ? Number(dedupeCfg.threshold) : D.dedupe.threshold,
      mergeThreshold: Number.isFinite(Number(dedupeCfg.mergeThreshold))
        ? Number(dedupeCfg.mergeThreshold)
        : D.dedupe.mergeThreshold
    },
    recall: {
      enabled: recallCfg.enabled !== false,
      maxNodes: Number.isFinite(Number(recallCfg.maxNodes)) ? Number(recallCfg.maxNodes) : D.recall.maxNodes,
      maxCandidates: Number.isFinite(Number(recallCfg.maxCandidates))
        ? Number(recallCfg.maxCandidates)
        : D.recall.maxCandidates,
      maxChars: Number.isFinite(Number(recallCfg.maxChars)) ? Number(recallCfg.maxChars) : D.recall.maxChars,
      // 召回注入的硬字节上限：中文 1 字 3 字节，只按字符算会超预算三倍。
      // 默认跟随 maxChars（≥3200），单独配 maxBytes 可以更紧。
      maxBytes: Number.isFinite(Number(recallCfg.maxBytes))
        ? Number(recallCfg.maxBytes)
        : Math.max(D.recall.maxChars, Number.isFinite(Number(recallCfg.maxChars)) ? Number(recallCfg.maxChars) : 0),
      spreadHops: Number.isFinite(Number(recallCfg.spreadHops)) ? Number(recallCfg.spreadHops) : D.recall.spreadHops,
      pprIterations: Number.isFinite(Number(recallCfg.pprIterations))
        ? Number(recallCfg.pprIterations)
        : D.recall.pprIterations,
      restart: Number.isFinite(Number(recallCfg.restart)) ? Number(recallCfg.restart) : D.recall.restart,
      mmrLambda: Number.isFinite(Number(recallCfg.mmrLambda)) ? Number(recallCfg.mmrLambda) : D.recall.mmrLambda,
      minScore: Number.isFinite(Number(recallCfg.minScore)) ? Number(recallCfg.minScore) : D.recall.minScore,
      recentDays: Number.isFinite(Number(recallCfg.recentDays)) ? Number(recallCfg.recentDays) : D.recall.recentDays,
      dynamicBudget: recallCfg.dynamicBudget !== false,
      intentWeights: recallCfg.intentWeights !== false,
      // 检索工具的打分口径：'intent'（默认，按查询意图）或 'text'（文本偏重）。
      // 后者实测 R@1 33.9%→56.5%，但会整体抬高分数、影响 minScore 判定，需显式开启。
      ...(recallCfg.searchWeights === 'text' || recallCfg.searchWeights === 'intent'
        ? { searchWeights: recallCfg.searchWeights }
        : {}),
      searchStatus: recallCfg.searchStatus !== false,
      semanticGate: {
        enabled: recallCfg.semanticGate?.enabled !== false,
        threshold: Number.isFinite(Number(recallCfg.semanticGate?.threshold))
          ? Math.min(1, Math.max(0.1, Number(recallCfg.semanticGate.threshold)))
          : D.recall.semanticGate.threshold,
        topK: Number.isFinite(Number(recallCfg.semanticGate?.topK))
          ? Math.max(1, Math.min(40, Math.floor(Number(recallCfg.semanticGate.topK))))
          : D.recall.semanticGate.topK
      },
      sessionFallback: recallCfg.sessionFallback !== false,
      graphRepair: {
        enabled: recallCfg.graphRepair?.enabled !== false,
        minSimilarity: Number.isFinite(Number(recallCfg.graphRepair?.minSimilarity))
          ? Math.min(0.8, Math.max(0.1, Number(recallCfg.graphRepair.minSimilarity)))
          : D.recall.graphRepair.minSimilarity,
        maxNeighbors: Number.isFinite(Number(recallCfg.graphRepair?.maxNeighbors))
          ? Math.min(5, Math.max(1, Math.round(Number(recallCfg.graphRepair.maxNeighbors))))
          : D.recall.graphRepair.maxNeighbors
      },
      weights:
        Object.keys(weightsCfg).length === 0
          ? undefined
          : Object.fromEntries(
              Object.entries(weightsCfg)
                .filter(([key, value]) => ENUMS.RECALL_WEIGHT_KEYS.includes(key) && Number.isFinite(Number(value)))
                .map(([key, value]) => [key, Number(value)])
            ),
      includeToolHints: recallCfg.includeToolHints !== false,
      // 确定性直查：常备偏好标题被明确提及时短路动态检索（Engram 式静态查表层）
      deterministicLookup: {
        enabled: recallCfg.deterministicLookup?.enabled !== false,
        minTitleChars: Number.isFinite(Number(recallCfg.deterministicLookup?.minTitleChars))
          ? Math.max(detLimits.minTitleChars.min, Math.min(detLimits.minTitleChars.max, Number(recallCfg.deterministicLookup.minTitleChars)))
          : detLimits.minTitleChars.fallback,
        maxNodes: Number.isFinite(Number(recallCfg.deterministicLookup?.maxNodes))
          ? Math.max(detLimits.maxNodes.min, Math.min(detLimits.maxNodes.max, Number(recallCfg.deterministicLookup.maxNodes)))
          : detLimits.maxNodes.fallback,
        categories: Array.isArray(recallCfg.deterministicLookup?.categories)
          ? recallCfg.deterministicLookup.categories.filter((x) => typeof x === 'string').slice(0, detLimits.listLimit)
          : [...ENUMS.DETERMINISTIC_CATEGORIES],
        kinds: Array.isArray(recallCfg.deterministicLookup?.kinds)
          ? recallCfg.deterministicLookup.kinds.filter((x) => typeof x === 'string').slice(0, detLimits.listLimit)
          : [...ENUMS.DETERMINISTIC_KINDS]
      },
      briefing: recallCfg.briefing !== false,
      briefingNodes: Number.isFinite(Number(recallCfg.briefingNodes))
        ? Number(recallCfg.briefingNodes)
        : D.recall.briefingNodes,
      briefingChars: Number.isFinite(Number(recallCfg.briefingChars))
        ? Number(recallCfg.briefingChars)
        : D.recall.briefingChars,
      briefingBytes: Number.isFinite(Number(recallCfg.briefingBytes))
        ? Number(recallCfg.briefingBytes)
        : D.recall.briefingBytes,
      profile: recallCfg.profile !== false,
      profileChars: Number.isFinite(Number(recallCfg.profileChars))
        ? Number(recallCfg.profileChars)
        : D.recall.profileChars,
      digest: recallCfg.digest !== false,
      digestMode: ENUMS.DIGEST_MODES.includes(recallCfg.digestMode) ? recallCfg.digestMode : D.recall.digestMode,
      digestChars: Number.isFinite(Number(recallCfg.digestChars)) ? Number(recallCfg.digestChars) : D.recall.digestChars,
      digestTurns: Number.isFinite(Number(recallCfg.digestTurns)) ? Number(recallCfg.digestTurns) : D.recall.digestTurns,
      digestEveryTurns: Number.isFinite(Number(recallCfg.digestEveryTurns))
        ? Math.max(D.recall.digestEveryTurnsMin, Number(recallCfg.digestEveryTurns))
        : D.recall.digestEveryTurns,
      excerpt: recallCfg.excerpt !== false,
      excerptChars: Number.isFinite(Number(recallCfg.excerptChars))
        ? Number(recallCfg.excerptChars)
        : D.recall.excerptChars,
      layerCaps: recallCfg.layerCaps !== null && typeof recallCfg.layerCaps === 'object' ? recallCfg.layerCaps : {},
      layerShare: recallCfg.layerShare !== null && typeof recallCfg.layerShare === 'object' ? recallCfg.layerShare : {},
      // 借鉴 Mnemosyne 的三项结构性防注入。三者都是可选开关：配置未提供时
      // 这些键完全不出现在 normalizeConfig 的输出里，使默认结果与改动前
      // 逐字段一致（等价性回归依赖）。设 enabled: false 即一行回滚。
      ...(recallCfg.epistemicLabel === undefined || recallCfg.epistemicLabel === null
        ? {}
        : {
            epistemicLabel: {
              // 只给 L1（base / 常备层）打认识态标签，L2/L3 不打，把 token 开销压到最低。
              enabled: recallCfg.epistemicLabel === true || recallCfg.epistemicLabel?.enabled === true,
              layers: Array.isArray(recallCfg.epistemicLabel?.layers)
                ? recallCfg.epistemicLabel.layers.filter((x) => typeof x === 'string').slice(0, 3)
                : ['base'],
              // 未显式标注来源的节点一律按「记录」而非「事实」处理，避免推测冒充事实。
              factConfidence: Number.isFinite(Number(recallCfg.epistemicLabel?.factConfidence))
                ? Math.max(0, Math.min(1, Number(recallCfg.epistemicLabel.factConfidence)))
                : 0.85
            }
          }),
      ...(recallCfg.budgetEnvelope === undefined || recallCfg.budgetEnvelope === null
        ? {}
        : {
            budgetEnvelope: {
              // 固定开销超预算时明确拒绝装入，而不是静默截断后仍报告成功。
              enabled: recallCfg.budgetEnvelope === true || recallCfg.budgetEnvelope?.enabled === true,
              // 调用方声明的、本轮已被占用的固定上下文字节（工具定义/历史等）。
              // 只是估算输入，不采信任何「精确计量」声明；0 表示不额外占用。
              fixedOverheadBytes: Number.isFinite(Number(recallCfg.budgetEnvelope?.fixedOverheadBytes))
                ? Math.max(0, Math.min(1000000, Math.floor(Number(recallCfg.budgetEnvelope.fixedOverheadBytes))))
                : 0
            }
          }),
      // 会话级增量注入是可选开关：未提供时这个键完全不出现在输出里，
      // 使 normalizeConfig 的默认结果与优化前逐字段一致（等价性回归依赖）。
      // 运行时由 cordis.patch.yml 显式开启；设 enabled: false 即一行回滚。
      ...(recallCfg.deltaInjection === undefined || recallCfg.deltaInjection === null
        ? {}
        : {
            deltaInjection: {
              enabled:
                recallCfg.deltaInjection === true || recallCfg.deltaInjection?.enabled === true,
              maxSeenLines: Number.isFinite(Number(recallCfg.deltaInjection?.maxSeenLines))
                ? Math.max(32, Math.min(2000, Number(recallCfg.deltaInjection.maxSeenLines)))
                : DELTA_DEFAULTS.maxSeenLines,
              refreshEveryTurns: Number.isFinite(Number(recallCfg.deltaInjection?.refreshEveryTurns))
                ? Math.max(0, Math.min(1000, Math.floor(Number(recallCfg.deltaInjection.refreshEveryTurns))))
                : DELTA_DEFAULTS.refreshEveryTurns,
              // L2 回访：刷新轮补发「早前注入、本轮未命中」的重点条目。
              // 代码默认 0 = 关闭，由 cordis.patch.yml 显式开启（一行回滚）。
              revisitNodes: Number.isFinite(Number(recallCfg.deltaInjection?.revisitNodes))
                ? Math.max(0, Math.min(10, Math.floor(Number(recallCfg.deltaInjection.revisitNodes))))
                : 0,
              revisitChars: Number.isFinite(Number(recallCfg.deltaInjection?.revisitChars))
                ? Math.max(0, Math.min(2000, Math.floor(Number(recallCfg.deltaInjection.revisitChars))))
                : 600,
              // 再次命中：Top-N 且距上次真正发送超过 N 轮时补回被去重掉的相关条目。
              // 代码默认 0 = 关闭，由配置显式开启。
              rehitNodes: Number.isFinite(Number(recallCfg.deltaInjection?.rehitNodes))
                ? Math.max(0, Math.min(10, Math.floor(Number(recallCfg.deltaInjection.rehitNodes))))
                : DELTA_DEFAULTS.rehitNodes,
              rehitAfterTurns: Number.isFinite(Number(recallCfg.deltaInjection?.rehitAfterTurns))
                ? Math.max(1, Math.min(1000, Math.floor(Number(recallCfg.deltaInjection.rehitAfterTurns))))
                : DELTA_DEFAULTS.rehitAfterTurns
            }
          }),
      // 单轮注入总预算：profile/brief/digest/recall/revisit 各自有上限，叠加后可能
      // 超过预期；开启后按 recall > revisit > brief > portrait > digest 的优先级
      // 装入。键未提供时完全不出现在输出里，保持默认逐字段等价。
      ...(recallCfg.injectBudget === undefined || recallCfg.injectBudget === null
        ? {}
        : {
            injectBudget: {
              enabled: recallCfg.injectBudget === true || recallCfg.injectBudget?.enabled === true,
              maxChars: Number.isFinite(Number(recallCfg.injectBudget?.maxChars))
                ? Math.max(200, Math.min(20000, Math.floor(Number(recallCfg.injectBudget.maxChars))))
                : 3000
            }
          }),
      // 纯文本回合（请求级工具集为空，lowMAX 是成因之一）降召回预算。
      // 键未提供时完全不出现在输出里，保持默认逐字段等价；一行回滚。
      ...(recallCfg.textOnlyBudget === undefined || recallCfg.textOnlyBudget === null
        ? {}
        : {
            textOnlyBudget: {
              enabled: recallCfg.textOnlyBudget === true || recallCfg.textOnlyBudget?.enabled === true,
              maxNodes: Number.isFinite(Number(recallCfg.textOnlyBudget?.maxNodes))
                ? Math.max(1, Math.min(20, Math.floor(Number(recallCfg.textOnlyBudget.maxNodes))))
                : 2,
              maxChars: Number.isFinite(Number(recallCfg.textOnlyBudget?.maxChars))
                ? Math.max(120, Math.min(20000, Math.floor(Number(recallCfg.textOnlyBudget.maxChars))))
                : 800
            }
          })
    },
    events: {
      retentionDays: Number.isFinite(Number(input.events?.retentionDays))
        ? Number(input.events.retentionDays)
        : D.events.retentionDays
    },
    panel: {
      exe:
        typeof panelCfg.exe === 'string' && panelCfg.exe.trim().length > 0
          ? path.resolve(panelCfg.exe.trim())
          : path.resolve(D.panelExe)
    },
    laya: {
      // 默认关闭：基础 checkpoint 零样本接近随机，必须本地微调后才能用于判定。
      enabled: layaCfg.enabled === true,
      url: typeof layaCfg.url === 'string' && layaCfg.url.trim().length > 0
        ? layaCfg.url.trim()
        : D.laya.url,
      home: typeof layaCfg.home === 'string' && layaCfg.home.trim().length > 0
        ? path.resolve(layaCfg.home.trim())
        : path.resolve(D.laya.home),
      model: typeof layaCfg.model === 'string' && layaCfg.model.trim().length > 0
        ? layaCfg.model.trim()
        : D.laya.model,
      timeoutMs: Number.isFinite(Number(layaCfg.timeoutMs))
        ? Math.max(200, Number(layaCfg.timeoutMs))
        : D.laya.timeoutMs,
      maxFailures: Number.isFinite(Number(layaCfg.maxFailures))
        ? Math.max(1, Number(layaCfg.maxFailures))
        : D.laya.maxFailures,
      cooldownMs: Number.isFinite(Number(layaCfg.cooldownMs))
        ? Math.max(1000, Number(layaCfg.cooldownMs))
        : D.laya.cooldownMs,
      cacheSize: Number.isFinite(Number(layaCfg.cacheSize))
        ? Math.max(0, Number(layaCfg.cacheSize))
        : D.laya.cacheSize,
      minConfidence: Number.isFinite(Number(layaCfg.minConfidence))
        ? Math.min(1, Math.max(0.5, Number(layaCfg.minConfidence)))
        : D.laya.minConfidence,
      guards: {
        injection: layaCfg.guards?.injection === true,
        dedupe: layaCfg.guards?.dedupe === true,
        promotion: layaCfg.guards?.promotion === true,
        relevance: layaCfg.guards?.relevance === true
      },
      adapter: {
        enabled: layaCfg.adapter?.enabled === true,
        sameFactThreshold: Number.isFinite(Number(layaCfg.adapter?.sameFactThreshold))
          ? Math.min(1, Math.max(0.5, Number(layaCfg.adapter.sameFactThreshold)))
          : D.laya.adapter.sameFactThreshold
      },
      idle: {
        enabled: layaCfg.idle?.enabled === true,
        idleMs: Number.isFinite(Number(layaCfg.idle?.idleMs))
          ? Math.max(60000, Number(layaCfg.idle.idleMs))
          : D.laya.idle.idleMs,
        minConfidence: Number.isFinite(Number(layaCfg.idle?.minConfidence))
          ? Math.min(1, Math.max(0.5, Number(layaCfg.idle.minConfidence)))
          : D.laya.idle.minConfidence,
        maxNodes: Number.isFinite(Number(layaCfg.idle?.maxNodes))
          ? Math.min(100, Math.max(1, Math.round(Number(layaCfg.idle.maxNodes))))
          : D.laya.idle.maxNodes,
        batchSize: Number.isFinite(Number(layaCfg.idle?.batchSize))
          ? Math.min(32, Math.max(1, Math.round(Number(layaCfg.idle.batchSize))))
          : D.laya.idle.batchSize
      }
    },
    vector: {
      enabled: vectorCfg.enabled === true,
      runtimeDir: typeof vectorCfg.runtimeDir === 'string' && vectorCfg.runtimeDir.trim().length > 0
        ? path.resolve(vectorCfg.runtimeDir.trim())
        : path.resolve(D.vector.runtimeDir),
      model: typeof vectorCfg.model === 'string' && vectorCfg.model.trim().length > 0
        ? vectorCfg.model.trim()
        : D.vector.model,
      dtype: typeof vectorCfg.dtype === 'string' && ['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4'].includes(vectorCfg.dtype)
        ? vectorCfg.dtype
        : D.vector.dtype,
      topK: Number.isFinite(Number(vectorCfg.topK))
        ? Math.min(200, Math.max(1, Math.round(Number(vectorCfg.topK))))
        : D.vector.topK,
      queryPrefix: typeof vectorCfg.queryPrefix === 'string' ? vectorCfg.queryPrefix : D.vector.queryPrefix,
      retryMs: Number.isFinite(Number(vectorCfg.retryMs))
        ? Math.max(1000, Number(vectorCfg.retryMs))
        : D.vector.retryMs,
      backfill: {
        enabled: vectorCfg.backfill?.enabled !== false,
        startupDelayMs: Number.isFinite(Number(vectorCfg.backfill?.startupDelayMs))
          ? Math.max(0, Number(vectorCfg.backfill.startupDelayMs))
          : D.vector.backfill.startupDelayMs,
        intervalMs: Number.isFinite(Number(vectorCfg.backfill?.intervalMs))
          ? Math.max(60000, Number(vectorCfg.backfill.intervalMs))
          : D.vector.backfill.intervalMs,
        maxPerRun: Number.isFinite(Number(vectorCfg.backfill?.maxPerRun))
          ? Math.min(200, Math.max(1, Math.round(Number(vectorCfg.backfill.maxPerRun))))
          : D.vector.backfill.maxPerRun
      }
    },
    rerank: {
      enabled: rerankCfg.enabled === true,
      // 空字符串表示复用 vector.runtimeDir（同一个 transformers 运行时）
      runtimeDir: typeof rerankCfg.runtimeDir === 'string' && rerankCfg.runtimeDir.trim().length > 0
        ? rerankCfg.runtimeDir.trim()
        : D.rerank.runtimeDir,
      model: typeof rerankCfg.model === 'string' && rerankCfg.model.trim().length > 0
        ? rerankCfg.model.trim()
        : D.rerank.model,
      dtype: typeof rerankCfg.dtype === 'string' && rerankCfg.dtype.trim().length > 0
        ? rerankCfg.dtype.trim()
        : D.rerank.dtype,
      cacheDir: typeof rerankCfg.cacheDir === 'string' && rerankCfg.cacheDir.trim().length > 0
        ? rerankCfg.cacheDir.trim()
        : D.rerank.cacheDir,
      maxLength: Number.isFinite(Number(rerankCfg.maxLength))
        ? Math.max(64, Math.min(1024, Math.round(Number(rerankCfg.maxLength))))
        : D.rerank.maxLength,
      batchSize: Number.isFinite(Number(rerankCfg.batchSize))
        ? Math.max(1, Math.min(64, Math.round(Number(rerankCfg.batchSize))))
        : D.rerank.batchSize,
      pool: Number.isFinite(Number(rerankCfg.pool))
        ? Math.max(1, Math.min(100, Math.round(Number(rerankCfg.pool))))
        : D.rerank.pool,
      minScore: Number.isFinite(Number(rerankCfg.minScore))
        ? Math.min(1, Math.max(0, Number(rerankCfg.minScore)))
        : D.rerank.minScore
    },
    consolidate: {
      enabled: consolidateCfg.enabled !== false,
      everyTurns: Number.isFinite(Number(consolidateCfg.everyTurns))
        ? Number(consolidateCfg.everyTurns)
        : D.consolidate.everyTurns,
      minIntervalMs: Number.isFinite(Number(consolidateCfg.minIntervalMs))
        ? Number(consolidateCfg.minIntervalMs)
        : D.consolidate.minIntervalMs,
      maxCallsPerSession: Number.isFinite(Number(consolidateCfg.maxCallsPerSession))
        ? Number(consolidateCfg.maxCallsPerSession)
        : D.consolidate.maxCallsPerSession,
      maxCallsPerDay: Number.isFinite(Number(consolidateCfg.maxCallsPerDay))
        ? Number(consolidateCfg.maxCallsPerDay)
        : D.consolidate.maxCallsPerDay,
      maxTokensPerDay: Number.isFinite(Number(consolidateCfg.maxTokensPerDay))
        ? Number(consolidateCfg.maxTokensPerDay)
        : D.consolidate.maxTokensPerDay,
      maxTokensPerSession: Number.isFinite(Number(consolidateCfg.maxTokensPerSession))
        ? Number(consolidateCfg.maxTokensPerSession)
        : D.consolidate.maxTokensPerSession,
      timeoutMs: Number.isFinite(Number(consolidateCfg.timeoutMs))
        ? Number(consolidateCfg.timeoutMs)
        : D.consolidate.timeoutMs,
      maxInputChars: Number.isFinite(Number(consolidateCfg.maxInputChars))
        ? Number(consolidateCfg.maxInputChars)
        : D.consolidate.maxInputChars,
      sessionPromotion: {
        enabled: consolidateCfg.sessionPromotion?.enabled !== false,
        minInjections: Number.isFinite(Number(consolidateCfg.sessionPromotion?.minInjections))
          ? clampInt(consolidateCfg.sessionPromotion.minInjections, 1, 20, D.consolidate.sessionPromotion.minInjections)
          : D.consolidate.sessionPromotion.minInjections,
        minConfidence: Number.isFinite(Number(consolidateCfg.sessionPromotion?.minConfidence))
          ? Math.min(1, Math.max(0.1, Number(consolidateCfg.sessionPromotion.minConfidence)))
          : D.consolidate.sessionPromotion.minConfidence
      },
      provider: typeof consolidateCfg.provider === 'string' ? consolidateCfg.provider : '',
      model: typeof consolidateCfg.model === 'string' ? consolidateCfg.model : '',
      // 试用期：归纳新条目先 provisional（不进常备简报/直查），反复注入或
      // 用户确认才晋升 active。键未提供时不出现在输出里；一行回滚。
      ...(consolidateCfg.provisional === undefined || consolidateCfg.provisional === null
        ? {}
        : {
            provisional: {
              enabled: consolidateCfg.provisional === true || consolidateCfg.provisional?.enabled === true,
              promoteAfterInjections: Number.isFinite(Number(consolidateCfg.provisional?.promoteAfterInjections))
                ? Math.max(1, Math.min(20, Math.floor(Number(consolidateCfg.provisional.promoteAfterInjections))))
                : 3
            }
          })
    },
    // 外部会话导入器：默认关闭，只透传 adapters 配置。
    importers: {
      enabled: importersCfg?.enabled === true,
      adapters:
        importersCfg?.adapters !== null && typeof importersCfg?.adapters === 'object' && !Array.isArray(importersCfg.adapters)
          ? importersCfg.adapters
          : {}
    },
    // 长短任务分档：默认关闭，关闭时所有分支与原路径逐字节等价。
    // 开关只在 cordis.patch.yml 显式打开；数值一律钳制，非法值回落默认。
    taskProfile: {
      enabled: taskProfileCfg.enabled === true,
      shortUntilTurn: clampInt(taskProfileCfg.shortUntilTurn, ...D.taskProfile.shortUntilTurn),
      longFromTurn: clampInt(taskProfileCfg.longFromTurn, ...D.taskProfile.longFromTurn),
      longFromTools: clampInt(taskProfileCfg.longFromTools, ...D.taskProfile.longFromTools),
      deepMinTools: clampInt(taskProfileCfg.deepMinTools, ...D.taskProfile.deepMinTools),
      shortPromptChars: clampInt(taskProfileCfg.shortPromptChars, ...D.taskProfile.shortPromptChars),
      explicitRecallWords: Array.isArray(taskProfileCfg.explicitRecallWords)
        ? taskProfileCfg.explicitRecallWords
            .filter((word) => typeof word === 'string' && word.length > 0)
            .slice(0, D.taskProfile.explicitRecallWordsLimit)
        : DEFAULT_EXPLICIT_RECALL_WORDS,
      light: {
        briefingCompact: lightCfg.briefingCompact !== false,
        briefingChars: clampInt(lightCfg.briefingChars, ...D.taskProfile.light.briefingChars),
        portrait: lightCfg.portrait === true,
        digest: lightCfg.digest === true,
        episodic: lightCfg.episodic === true,
        consolidate: lightCfg.consolidate === true,
        recallMaxNodes: clampInt(lightCfg.recallMaxNodes, ...D.taskProfile.light.recallMaxNodes),
        recallMaxBytes: clampInt(lightCfg.recallMaxBytes, ...D.taskProfile.light.recallMaxBytes),
        spreadHops: clampInt(lightCfg.spreadHops, ...D.taskProfile.light.spreadHops)
      },
      deep: {
        recallMaxNodes: clampInt(deepCfg.recallMaxNodes, ...D.taskProfile.deep.recallMaxNodes),
        recallMaxBytes: clampInt(deepCfg.recallMaxBytes, ...D.taskProfile.deep.recallMaxBytes),
        digestEveryTurns: clampInt(deepCfg.digestEveryTurns, ...D.taskProfile.deep.digestEveryTurns),
        checkpointEveryTurns: clampInt(deepCfg.checkpointEveryTurns, ...D.taskProfile.deep.checkpointEveryTurns),
        consolidateEveryTurns: clampInt(deepCfg.consolidateEveryTurns, ...D.taskProfile.deep.consolidateEveryTurns),
        consolidateMinIntervalMs: clampInt(
          deepCfg.consolidateMinIntervalMs,
          ...D.taskProfile.deep.consolidateMinIntervalMs
        )
      }
    }
  };
}
