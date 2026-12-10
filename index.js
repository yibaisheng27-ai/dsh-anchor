/**
 * 集体记忆数据库 · DSH/Cordis 插件入口（wire-up only）。
 *
 * 优化前本文件 841 行，混合了配置归一化、日志、会话状态机、6 个宿主 hook、
 * 提示词与工具注册。现按参照插件的分层方式拆开：
 *   lib/contracts.js     纯常量契约（事件/活动/工具名/枚举/上限）
 *   lib/config.js        配置归一化与默认值（纯计算）
 *   lib/logger.js        日志工厂
 *   lib/runtime-state.js 会话状态机
 *   lib/runtime.js       运行时函数工厂（档位/快照/整理调度）
 *   lib/hooks.js         宿主接入层（只做注册）
 *   index.js             装配上述模块 + 生命周期清理
 *
 * 参照依据：dsh-proactive/lib/index.js（apply 只做 resolveConfig→new 服务→注册→start）、
 * dsh-mnemon/lib/core.js（入口一行注册）、dsh-as-mcp-server/dsh/index.js（宿主层与核心分离）。
 *
 * 对外契约完全不变：导出仍然是 name / inject / normalizeConfig / apply，
 * 注册顺序、事件名、工具名、提示词、配置默认值、日志文案均与优化前一致。
 */

import { openMemory } from './lib/db.js';
import { consolidate } from './lib/consolidate.js';
import { captureSnapshot } from './lib/snapshot.js';
import { loadTuning, mergeTuning } from './lib/tuning.js';
import { resolveTier } from './lib/task-profile.js';
import { normalizeConfig, tuningDirOf } from './lib/config.js';
import { makeLogger } from './lib/logger.js';
import { createStateFor } from './lib/runtime-state.js';
import {
  createSnapshotWriter,
  createSuppressed,
  createTierResolver,
  createScheduleConsolidation
} from './lib/runtime.js';
import { registerHooks } from './lib/hooks.js';
import { createLayaIdle } from './lib/laya-idle.js';
import { createVectorRetrieval } from './lib/vector-retrieval.js';
import { createReranker } from './lib/rerank.js';
import { MAX_STATES, PLUGIN_NAME } from './lib/contracts.js';

export const name = PLUGIN_NAME;
export const inject = ['tools', 'systemPrompt', 'agents', 'sessions'];
export { normalizeConfig } from './lib/config.js';

export function apply(ctx, rawConfig) {
  // 自调参：用户显式配置优先，tuning 只补未设置的项（见 lib/tuning.js）。
  const tuning = loadTuning(tuningDirOf(rawConfig));
  const cfg = normalizeConfig(mergeTuning(rawConfig, tuning.params));
  const log = makeLogger(ctx, cfg);
  if (!cfg.enabled) {
    log('disabled by config');
    return;
  }
  log(`tuning v${tuning.version} (${Object.keys(tuning.params).length} params)${tuning.updatedAt ? ` @ ${tuning.updatedAt}` : ''}`);

  let mem;
  try {
    mem = openMemory(cfg, log);
    log(`opened ${cfg.dbPath}`);
  } catch (error) {
    log(`open failed: ${error?.message ?? error}`);
    return;
  }

  const states = new Map();
  const inFlight = new Set();
  const starts = new Map();
  const timers = new Set();
  let disposed = false;
  let lastRoute = { provider: '', model: '' };

  // ---- 装配运行时（顺序与优化前的闭包定义顺序一致）----
  const stateFor = createStateFor(states, MAX_STATES);
  const suppressed = createSuppressed(cfg);
  const currentTier = createTierResolver({ cfg, log, resolveTier });
  const writeSnapshot = createSnapshotWriter({ mem, cfg, log, captureSnapshot, suppressed });
  const layaIdle = createLayaIdle({
    mem, cfg, timers, log, getDisposed: () => disposed
  });
  // 语义检索（可选）：插件自身零依赖，运行时从 cfg.vector.runtimeDir 动态加载。
  const vector = createVectorRetrieval({
    mem, cfg, log, timers, getDisposed: () => disposed
  });
  // cross-encoder 精排（可选）：懒加载，只在 memory_search 真正检索时才载入模型。
  const rerank = createReranker({ cfg, log });
  const scheduleConsolidation = createScheduleConsolidation({
    ctx,
    mem,
    cfg,
    log,
    timers,
    inFlight,
    consolidate,
    getDisposed: () => disposed,
    getRoute: () => lastRoute
  });

  // ---- 生命周期：所有定时器、集合与 DB 句柄在 dispose 时一次性收拢 ----
  try {
    ctx.effect(() => () => {
      disposed = true;
      layaIdle.stop();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      try {
        mem.close();
      } catch {
        /* ignore */
      }
      states.clear();
      inFlight.clear();
      starts.clear();
    });
  } catch {
    /* effect registration is best effort */
  }

  // ---- 宿主接入：6 个事件钩子 + 提示词段 + 10 个工具 ----
  // guard 传给 hooks.js：护栏复用已有的 tools/pre-execute（那里在做工具计时），
  // 不再单独注册一个 hook——多一层注册会让「与改动前注册序列一致」的回归断言失效，
  // 也没必要为同一事件挂两个监听器。
  registerHooks({
    ctx,
    cfg,
    log,
    mem,
    starts,
    stateFor,
    suppressed,
    currentTier,
    writeSnapshot,
    scheduleConsolidation,
    bumpIdle: layaIdle.bump,
    vector,
    rerank,
    guard: rawConfig?.guard ?? {},
    getDisposed: () => disposed,
    setRoute: (route) => {
      lastRoute = route;
    }
  });

  vector.start();
  log(`ready${vector.enabled ? ' (vector on)' : ''}`);
}
