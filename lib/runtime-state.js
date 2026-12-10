/**
 * 会话状态机：纯状态容器，无 I/O、无定时器、无 Cordis。
 *
 * 参照 dsh-proactive/lib/store.js（状态集中一处）与
 * dsh-session-superagent/lib/watch.js 头部「no I/O, no timers, no Cordis，便于无宿主单测」的约定。
 * 抽成工厂后 LRU 上限与初始字段可被单测覆盖。
 */

import { MAX_STATES, TIERS } from './contracts.js';

/** 初始字段与顺序保持与优化前 index.js 的 stateFor 完全一致。 */
export function createStateFor(states, maxStates = MAX_STATES) {
  return (sessionId) => {
    let state = states.get(sessionId);
    if (state !== undefined) {
      // 访问即刷新 LRU 顺序，长期运行也不会无限积累会话状态
      states.delete(sessionId);
      states.set(sessionId, state);
      return state;
    }
    state = {
      turn: 0,
      userTexts: [],
      tools: [],
      errors: [],
      // 本轮思考片段与失败记录只存在内存里，turn/end 提炼完即清空。
      reasoningParts: [],
      failures: [],
      assistantAfterFailure: false,
      assistantText: '',
      lastUserText: '',
      prevUserText: '',
      lastInjectTurn: -1,
      briefed: false,
      // 压缩/裁剪后置 true：下一轮补发常备简报与画像（被裁掉的内容不在上下文里了）。
      rebriefDue: false,
      probeHits: 0,
      testSession: false,
      compactedPending: false,
      lastDigestTurn: -1,
      lastSnapshotTurn: -1,
      compactionSummary: '',
      compactionTokens: 0,
      // 长短任务分档：tierPinned 保证只升不降，lastCheckpointTurn 防同轮重复
      tier: TIERS.LIGHT,
      tierPinned: false,
      lastTier: '',
      lastCheckpointTurn: -1,
      totalTools: 0,
      // 会话级增量注入：已注入过的记忆条目指纹；压缩/快照时由 hooks 清空。
      // 纯内存状态，不落盘，新会话天然为空。
      injectedLines: new Set(),
      // L2 回访候选：nodeId → 最近一次注入所在轮。与指纹同口径，压缩时清空。
      injectedIds: new Map(),
      // 实际送进上下文的节点 → 最近一次真正发送的轮（跳过、去重轮不算）。
      // 只用于「再次命中」判断，与 injectedIds 的召回记账口径分开。
      sentNodeTurns: new Map(),
      // 周期刷新基线：最近一次完整注入（首轮 / 刷新到期 / 超限重置）所在轮，
      // -1 = 本会话还没有过完整注入。refreshEveryTurns 用它起算下一轮刷新。
      lastFullInjectTurn: -1
    };
    states.set(sessionId, state);
    while (states.size > maxStates) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
    return state;
  };
}
