/** 会话级增量注入的纯函数契约。实现见 lib/delta-injection.js。 */

export declare const DELTA_DEFAULTS: Readonly<{
  enabled: boolean;
  maxSeenLines: number;
  /** 距上次完整注入满 N 轮后重发完整简报；0 = 关闭（代码默认） */
  refreshEveryTurns: number;
  /** 再次命中：本轮召回 Top-N 且距上次真正发送超过 N 轮时补回；0 = 关闭（代码默认） */
  rehitNodes: number;
  rehitAfterTurns: number;
}>;

export declare function isEntryLine(line: string): boolean;

export interface DeltaResult {
  /** 过滤后的注入文本 */
  text: string;
  /** 本轮新增的条目行数 */
  added: number;
  /** 被判为重复而丢弃的条目行数 */
  removed: number;
  /** 被判为重复的具体行（trim 后），供「再次命中」判断 */
  removedKeys: string[];
  /** 本轮没有任何新条目，调用方可整条跳过注入（仍应记账） */
  empty: boolean;
  /** seen 超限，本轮重发完整内容并重建基线 */
  reset: boolean;
}

export declare function stripRedundant(
  text: string,
  seen: Set<string>,
  options?: { maxSeenLines?: number }
): DeltaResult;

/** 压缩 / 快照后清空会话指纹与发送轮次，下一轮重发完整内容。 */
export declare function resetSeen(state: {
  injectedLines?: Set<string>;
  injectedIds?: Map<number, number>;
  sentNodeTurns?: Map<number, number>;
}): void;

/** 回访块的固定说明行（数据声明，不是指令）。 */
export declare const REVISIT_HEADER: string;

/** 再次命中块的固定说明行（数据声明，不是指令）。 */
export declare const REHIT_HEADER: string;

export interface RevisitResult {
  /** 拼好的回访区块（含说明行） */
  text: string;
  /** 回访条目的节点 id */
  ids: number[];
  /** 回访条数 */
  count: number;
}

/** L2 回访：刷新轮补发「早前注入、本轮未命中」的重点；过期节点不回访。 */
export declare function selectRevisit(options: {
  candidates: Array<{ node: Record<string, unknown>; turn?: number }>;
  currentIds?: Iterable<number>;
  maxNodes?: number;
  maxChars?: number;
  renderLine: (node: Record<string, unknown>, bodyMax?: number) => string;
}): RevisitResult | null;
