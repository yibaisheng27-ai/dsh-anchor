/**
 * 运行时工厂：把原来散落在 index.js 闭包里的纯函数与副作用工厂收拢到这里。
 *
 * 参照 dsh-proactive/lib/index.js（apply 只做 wire-up，算法在 domain/config/store）
 * 与 dsh-session-superagent/lib/watch.js（纯逻辑与宿主隔离）。
 *
 * 注意：disposed / lastRoute 在 apply 里是会被重新赋值的 let，因此这里一律通过
 * getter 实时读取，绝不在工厂创建时按值捕获（否则关闭后的行为会失真）。
 */

import { contentText, formatApproxTokens, truncate } from './text.js';
import { ACTIVITIES, CONSOLIDATE_DELAY_MS, SOURCE_KIND, TIERS } from './contracts.js';

/** 取最后一条真实用户消息；跳过本插件注入的消息。 */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === null || typeof message !== 'object') continue;
    if (message.role !== 'user') continue;
    if (message.source !== undefined && message.source?.kind === SOURCE_KIND) continue;
    const text = contentText(message.content);
    if (text.trim().length > 0) return truncate(text, 1200);
  }
  return '';
}

export function suppressedFor(cfg, state) {
  return !cfg.capture.enabled || (state.testSession && cfg.capture.skipTestSessions);
}

export function createSuppressed(cfg) {
  return (state) => suppressedFor(cfg, state);
}

/**
 * 求本轮档位并写回 state。开关关闭时零副作用：不写 state、不写日志、不换 cfg，
 * 因此 enabled:false 与改动前的运行路径逐字节等价。
 */
export function createTierResolver({ cfg, log, resolveTier }) {
  return (state, promptText) => {
    if (!cfg.taskProfile.enabled) {
      return { tier: TIERS.STANDARD, reason: 'disabled', explicitRecall: false, pinned: false };
    }
    const resolved = resolveTier(state, cfg, promptText);
    state.tier = resolved.tier;
    state.tierPinned = resolved.pinned;
    if (state.lastTier !== resolved.tier) {
      log(`task-profile: ${state.lastTier || 'init'} -> ${resolved.tier} (${resolved.reason})`);
      state.lastTier = resolved.tier;
    }
    return resolved;
  };
}

/** 上下文被压缩/裁剪后写会话快照；同一个 turn 只写一次。 */
export function createSnapshotWriter({ mem, cfg, log, captureSnapshot, suppressed }) {
  return (sessionId, project, state, reason) => {
    if (!cfg.capture.snapshot || suppressed(state)) return;
    const turn = Math.max(1, Math.round(Number(state.turn) || 0));
    if (turn <= state.lastSnapshotTurn) return;
    try {
      const result = captureSnapshot({
        mem,
        cfg,
        sessionId,
        project,
        upToTurn: turn,
        summary: state.compactionSummary,
        tokenCount: state.compactionTokens,
        reason // 压缩 / 裁剪 / 周期进度快照各自落真实原因，不再硬编码
      });
      if (result !== null) {
        state.lastSnapshotTurn = turn;
        mem.addActivity(ACTIVITIES.SNAPSHOT, {
          session: sessionId,
          nodeId: result.id,
          // reason 为内部枚举（compaction/manual/periodic…），按历史约定保留原值。
          detail: `${reason}:第${turn}轮/${formatApproxTokens(result.tokens)}`
        });
      }
    } catch (error) {
      log(`snapshot: ${error?.message ?? error}`);
    }
    state.compactionSummary = '';
    state.compactionTokens = 0;
  };
}

/** 延迟触发冷路径整理；所有定时器登记进 timers，dispose 时可一次性清理。 */
export function createScheduleConsolidation({
  ctx,
  mem,
  cfg,
  log,
  timers,
  inFlight,
  consolidate,
  getDisposed,
  getRoute
}) {
  // 每个会话只保留一个待触发的整理：新的一轮到达时取消本会话旧 timer，
  // 避免测试/快速连续轮次堆积出「执行很久之前那轮任务」的串台。
  const pending = new Map(); // sessionId -> timer
  const cancel = (sessionId) => {
    const old = pending.get(sessionId);
    if (old !== undefined) {
      clearTimeout(old);
      timers.delete(old);
      pending.delete(sessionId);
    }
  };
  return (sessionId, project, effectiveCfg = cfg) => {
    try {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      cancel(sessionId);
      const timer = setTimeout(() => {
        pending.delete(sessionId);
        timers.delete(timer);
        if (getDisposed()) return;
        // 触发瞬间再校验：若期间该会话又排了新任务，本 timer 已被 cancel，不会走到这里。
        consolidate({
          ctx,
          mem,
          cfg: effectiveCfg,
          sessionId,
          project,
          getRoute,
          inFlight,
          logger: log
        })
          .then((outcome) => {
            if (
              outcome &&
              outcome.skipped &&
              !['not-enough-turns', 'too-soon', 'retry-backoff'].includes(outcome.skipped)
            ) {
              log(`consolidate skipped: ${outcome.skipped}`);
            }
          })
          .catch((error) => log(`consolidate rejected: ${error?.message ?? error}`));
      }, CONSOLIDATE_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();
      timers.add(timer);
      pending.set(sessionId, timer);
    } catch (error) {
      log(`schedule failed: ${error?.message ?? error}`);
    }
  };
}
