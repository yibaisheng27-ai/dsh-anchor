/** 配置归一化层的公开类型。参照 dsh-proactive 的 .js/.d.ts 一一对应做法。 */

export interface DeterministicLookupConfig {
  enabled: boolean;
  minTitleChars: number;
  maxNodes: number;
  categories: string[];
  kinds: string[];
}

export interface RecallConfig {
  enabled: boolean;
  maxNodes: number;
  maxCandidates: number;
  maxChars: number;
  maxBytes: number;
  spreadHops: number;
  pprIterations: number;
  restart: number;
  mmrLambda: number;
  minScore: number;
  /** 同一工作区的历史会话记忆也可被召回（默认 true；置 false 回到「只有本会话可读」）。 */
  sessionFallback: boolean;
  /** 孤立节点补语义边 + co_recall 共现边在 PPR 扩散中降权。 */
  graphRepair: {
    enabled: boolean;
    minSimilarity: number;
    maxNeighbors: number;
  };
  weights?: Record<string, number>;
  includeToolHints: boolean;
  /** 会话级增量注入（去重/刷新/回访/再次命中）。配置未提供时不存在。 */
  deltaInjection?: {
    enabled: boolean;
    maxSeenLines: number;
    refreshEveryTurns: number;
    revisitNodes: number;
    revisitChars: number;
    rehitNodes: number;
    rehitAfterTurns: number;
  };
  deterministicLookup: DeterministicLookupConfig;
  /** 认识态标签：事实/推断分离，只给指定层打 |record / |hypothesis。配置未提供时不存在。 */
  epistemicLabel?: {
    enabled: boolean;
    layers: string[];
    factConfidence: number;
  };
  /** 预算信封：固定开销超预算时明确拒装并返回 fits=false。配置未提供时不存在。 */
  budgetEnvelope?: {
    enabled: boolean;
    fixedOverheadBytes: number;
  };
  /** 单轮注入总预算：按优先级整块装入。配置未提供时不存在。 */
  injectBudget?: {
    enabled: boolean;
    maxChars: number;
  };
  /** 纯文本回合降召回预算（可见工具集为空时生效）。配置未提供时不存在。 */
  textOnlyBudget?: {
    enabled: boolean;
    maxNodes: number;
    maxChars: number;
  };
  briefing: boolean;
  briefingNodes: number;
  briefingChars: number;
  briefingBytes: number;
  profile: boolean;
  profileChars: number;
  digest: boolean;
  digestMode: 'auto' | 'always' | 'compaction';
  digestChars: number;
  digestTurns: number;
  digestEveryTurns: number;
  excerpt: boolean;
  excerptChars: number;
  layerCaps: Record<string, unknown>;
  layerShare: Record<string, unknown>;
}

export interface CaptureConfig {
  enabled: boolean;
  policy: boolean;
  episodic: 'smart' | 'always' | 'off';
  toolFailures: boolean;
  events: boolean;
  skipTestSessions: boolean;
  episodeTtlDays: number;
  snapshot: boolean;
  snapshotChars: number;
  snapshotTurns: number;
  reasoningLessons?: {
    enabled: boolean;
    maxChars: number;
    minOverlap: number;
    maxParts: number;
    partChars: number;
  };
}

export interface ConsolidateConfig {
  enabled: boolean;
  everyTurns: number;
  minIntervalMs: number;
  maxCallsPerSession: number;
  maxCallsPerDay: number;
  maxTokensPerDay: number;
  maxTokensPerSession: number;
  timeoutMs: number;
  maxInputChars: number;
  /** 规则式会话晋升：consolidate 没跑时的兜底，只升高置信且被反复注入的会话流水。 */
  sessionPromotion: {
    enabled: boolean;
    minInjections: number;
    minConfidence: number;
  };
  provider: string;
  model: string;
  /** 归纳条目试用期：先 provisional，注入满阈值或 useful 反馈才晋升。配置未提供时不存在。 */
  provisional?: {
    enabled: boolean;
    promoteAfterInjections: number;
  };
}

export interface TaskProfileConfig {
  enabled: boolean;
  shortUntilTurn: number;
  longFromTurn: number;
  longFromTools: number;
  deepMinTools: number;
  shortPromptChars: number;
  explicitRecallWords: string[];
  light: {
    briefingCompact: boolean;
    briefingChars: number;
    portrait: boolean;
    digest: boolean;
    episodic: boolean;
    consolidate: boolean;
    recallMaxNodes: number;
    recallMaxBytes: number;
    spreadHops: number;
  };
  deep: {
    recallMaxNodes: number;
    recallMaxBytes: number;
    digestEveryTurns: number;
    checkpointEveryTurns: number;
    consolidateEveryTurns: number;
    consolidateMinIntervalMs: number;
  };
}

export interface MemoryConfig {
  dbPath: string;
  enabled: boolean;
  capture: CaptureConfig;
  dedupe: { enabled: boolean; threshold: number; mergeThreshold: number };
  recall: RecallConfig;
  events: { retentionDays: number };
  panel: { exe: string };
  consolidate: ConsolidateConfig;
  taskProfile: TaskProfileConfig;
}

/** 全部数值默认值与钳制区间（冻结）。 */
export declare const CONFIG_DEFAULTS: Readonly<Record<string, unknown>>;
export declare function resolveDbPath(raw?: unknown): string;
export declare function tuningDirOf(raw?: unknown): string;
export declare function normalizeConfig(raw?: unknown): MemoryConfig;
