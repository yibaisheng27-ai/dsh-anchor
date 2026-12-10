/**
 * 闲置分类整理：任务活动停止 N 分钟后，用本地 Laya 分类模型整理记忆，跑完休眠。
 *
 * 设计约束（与记忆库既有约定一致）：
 *  - 不在输出阶段做任何判定：本模块只由「活动停止」触发，绝不接 LLM_STREAM / AGENT_PRE_STEP。
 *  - 默认关闭：cfg.laya.idle.enabled 必须显式为 true。
 *  - 只改低置信候选：高置信、incident 类、已被 Laya 分类过的节点一律跳过，
 *    避免把写入时规则定的正确分类覆盖成模型的猜测。
 *  - 改动留痕：每次覆盖记录原分类到 tags（laya-was:<old>）并写 activity，可追溯可回滚。
 *  - 跑完休眠：finish() 关闭 Laya 服务；服务拉起失败则整轮跳过，不影响宿主。
 *  - 定时器登记进 timers，dispose 时统一清理（与 createScheduleConsolidation 同构）。
 *
 * 分类体系差异：库里有 7 类（含 incident），微调模型只有 6 类（无 incident）。
 * 因此 incident 是硬豁免，绝不送进模型。
 */

import { pathToFileURL } from 'node:url';
import { routeNode, shouldOverrideFallback } from './laya-layering.js';

export const IDLE_DEFAULTS = Object.freeze({
  enabled: false,
  idleMs: 5 * 60 * 1000,
  minConfidence: 0.8,
  maxNodes: 20,
  batchSize: 8
});

const MODEL_CATEGORIES = ['tool', 'env', 'preference', 'project', 'note', 'recipe'];
const PROTECTED = new Set(['incident']);

/** 选出需要整理的候选：只取低置信、非保护类、未被整理过的 active 节点。 */
export function selectCandidates(nodes, { minConfidence = 0.8, maxNodes = 20 } = {}) {
  const out = [];
  for (const node of nodes) {
    if (node.status !== 'active' || node.valid_to != null) continue;
    if (PROTECTED.has(node.category)) continue;
    if (Number(node.confidence ?? 0) >= minConfidence) continue;
    const tags = String(node.tags ?? '[]');
    if (tags.includes('laya-cat:') || tags.includes('laya-was:')) continue;
    if (!MODEL_CATEGORIES.includes(node.category)) continue;
    out.push(node);
    if (out.length >= maxNodes) break;
  }
  return out;
}

/**
 * 判断模型分类是否值得覆盖原分类。
 *
 * 阈值来源：清洗后模型在 28 条独立 eval 集上，conf>=0.8 的 6 条准确率 0.667，
 * conf>=0.9 一条都没有。低置信区准确率仅 0.45，覆盖弊大于利。
 * 因此默认 minConfidence 提到 0.8，且要求原节点置信度低于该阈值（本来就可疑）。
 */
export function shouldOverride(original, suggested, score, minConfidence = 0.8, originalConfidence = 0) {
  if (!MODEL_CATEGORIES.includes(suggested)) return false;
  if (Number(score ?? 0) < minConfidence) return false;
  if (Number(originalConfidence ?? 0) >= minConfidence) return false;
  return suggested !== original;
}

/**
 * 创建闲置调度器。
 * @param deps.mem Memory 实例
 * @param deps.cfg 归一化配置
 * @param deps.timers Set<timer>
 * @param deps.getDisposed () => boolean
 * @param deps.log logger
 * @param deps.ensureLaya 可选；注入以便测试（默认动态 import lib/laya-service.js）
 * @param deps.makeClient 可选；注入 client 工厂以便测试（默认用 createLayaClient）
 * @returns {{bump:(sessionId?:string, isTest?:boolean)=>void, stop:()=>void, runOnce:()=>Promise<object|null>}}
 */
export function createLayaIdle({
  mem, cfg, timers, getDisposed, log,
  ensureLaya = null,
  makeClient = null
}) {
  const opts = { ...IDLE_DEFAULTS, ...(cfg?.laya?.idle ?? {}) };
  const enabled = cfg?.laya?.enabled === true && opts.enabled === true;
  const idleMs = Math.max(60000, Number(opts.idleMs) || IDLE_DEFAULTS.idleMs);
  const minConfidence = Math.min(1, Math.max(0.5, Number(opts.minConfidence) || IDLE_DEFAULTS.minConfidence));
  const maxNodes = Math.max(1, Math.min(100, Number(opts.maxNodes) || IDLE_DEFAULTS.maxNodes));
  let timer = null;
  let timerSession = null; // 当前 timer 属于哪个会话；跨会话活动一律取消
  let running = false;

  function stop() {
    if (timer !== null) {
      clearTimeout(timer);
      timers.delete(timer);
      timer = null;
      timerSession = null;
    }
  }

  /**
   * 每次活动调用：重置闲置计时器。输出阶段不调用本函数。
   * @param sessionId 触发活动的会话；若与已排队会话不同则取消旧任务（新会话不跑老会话的整理）
   * @param isTest 测试会话标记；为真时不排任何 timer（测试期间不执行后台整理）
   */
  function bump(sessionId, isTest = false) {
    if (!enabled) return;
    // 测试会话：既取消可能存在的旧任务，也不安排新任务。
    if (isTest === true) {
      stop();
      return;
    }
    // 会话切换：老会话排队的整理不再属于当前活动上下文，取消。
    if (typeof sessionId === 'string' && sessionId.length > 0 && timerSession !== null && timerSession !== sessionId) {
      stop();
    }
    stop();
    if (getDisposed?.()) return;
    try {
      const owner = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
      timerSession = owner;
      timer = setTimeout(() => {
        const firedSession = timerSession;
        const firedTimer = timer;
        timers.delete(firedTimer);
        timer = null;
        timerSession = null;
        if (getDisposed?.()) return;
        // 触发瞬间再校验会话归属：若期间排了别的会话任务，本 timer 已被取消。
        if (firedSession !== owner) return;
        runOnce()
          .then((outcome) => {
            if (outcome?.error) log?.(`laya-idle: ${outcome.error}`);
          })
          .catch((error) => log?.(`laya-idle rejected: ${error?.message ?? error}`));
      }, idleMs);
      if (typeof timer.unref === 'function') timer.unref();
      timers.add(timer);
    } catch (error) {
      log?.(`laya-idle schedule failed: ${error?.message ?? error}`);
    }
  }

  /** 写回一次分类修正，统一留痕（rule/model 都走这里）。 */
  function applyCategory(node, next, source, score) {
    const old = node.category;
    if (next === old) return false;
    const tags = JSON.parse(String(node.tags ?? '[]'));
    if (!Array.isArray(tags)) return false;
    tags.push(`laya-was:${old}`, `laya-cat:${next}`);
    mem.run('UPDATE node SET category=?, tags=?, updated_at=? WHERE id=?',
      next, JSON.stringify(tags), Date.now(), node.id);
    mem.addActivity?.('laya-classify', {
      detail: `#${node.id} ${old} -> ${next} (${source}${score === undefined ? '' : ` p=${score.toFixed(3)}`})`
    });
    return true;
  }

  /** 跑一次整理：规则层先行 → 模型层只处理兜底 → 休眠。 */
  async function runOnce() {
    if (!enabled || running) return null;
    running = true;
    let service = null;
    try {
      const nodes = mem.all(
        `SELECT id, kind, scope, title, body, category, confidence, tags, status, valid_to
         FROM node WHERE status='active' AND valid_to IS NULL ORDER BY id`
      );
      const candidates = selectCandidates(nodes, { minConfidence, maxNodes });
      if (candidates.length === 0) return { processed: 0, changed: 0, ruleFixed: 0, modelFixed: 0, modelCalls: 0 };

      // ---- 规则层：强信号节点直接用 classify() 修正，不调模型 ----
      const routed = candidates.map((node) => ({ node, decision: routeNode(node) }));
      let ruleFixed = 0;
      for (const { node, decision } of routed) {
        if (decision.route !== 'rule') continue;
        if (applyCategory(node, decision.category, 'rule')) ruleFixed += 1;
      }

      // ---- 模型层：只处理规则兜底（project vs note 二元判断）----
      const modelNodes = routed.filter((x) => x.decision.route === 'model').map((x) => x.node);
      if (modelNodes.length === 0) {
        return { processed: candidates.length, changed: ruleFixed, ruleFixed, modelFixed: 0, modelCalls: 0 };
      }

      const ensure = ensureLaya ?? (await import(new URL('./laya-service.js', import.meta.url).href)).ensureLaya;
      service = await ensure({ url: cfg?.laya?.url, home: cfg?.laya?.home });
      const clientFactory = makeClient ?? (await import(new URL('./laya.js', import.meta.url).href)).createLayaClient;
      const client = clientFactory({
        ...cfg,
        // 用配置指定模型；默认 laya（基础模型在二元判断上 0.82，优于所有微调版）
        laya: { ...cfg.laya, url: service.url, timeoutMs: 60000 }
      });

      let modelFixed = 0;
      for (const node of modelNodes) {
        const answer = await client.choice(
          `标题：${node.title}\n正文：${String(node.body ?? '').slice(0, 800)}`,
          '这条记忆更适合归为「项目约定」还是「其他笔记」？',
          { project: '项目约定', note: '其他笔记' }
        );
        if (answer === null) continue;
        const score = Number(answer.probabilities?.[answer.choice] ?? answer.confidence ?? 0);
        if (!shouldOverrideFallback(node.category, answer, minConfidence)) continue;
        if (applyCategory(node, answer.choice, 'model', score)) modelFixed += 1;
      }
      return {
        processed: candidates.length,
        changed: ruleFixed + modelFixed,
        ruleFixed,
        modelFixed,
        modelCalls: modelNodes.length
      };
    } catch (error) {
      return { error: error?.message ?? String(error) };
    } finally {
      // 弄完休眠：无论成功失败都关掉服务，不常驻。
      if (service?.owned && typeof service.close === 'function') {
        try { await service.close(); } catch { /* ignore */ }
      }
      running = false;
    }
  }

  return { enabled, bump, stop, runOnce };
}
