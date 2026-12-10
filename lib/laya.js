/**
 * Laya 本地决策服务的 Node 客户端。
 *
 * 设计约束：
 *  - 默认关闭；只有显式 cfg.laya.enabled=true 才会发请求。
 *  - 任何异常一律返回 null，调用方必须降级到原有规则（不把可用性绑在 Python 侧）。
 *  - 连续失败熔断 + 冷却，避免每次召回都去撞一个挂掉的服务。
 *  - 相同 (state, questions) 缓存结果，重复判定不重复花钱/花 CPU。
 *  - 只走本地 HTTP，不向任何外部地址发数据。
 */

const DEFAULT_URL = 'http://127.0.0.1:8765';

function hashKey(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export function createLayaClient(cfg, logger = () => {}) {
  const options = cfg?.laya ?? {};
  const enabled = options.enabled === true;
  const baseUrl = String(options.url || DEFAULT_URL).replace(/\/+$/, '');
  // 显式指定模型时用指定值；默认 'laya' 保持所有既有行为不变。
  const model = typeof options.model === 'string' && options.model.length > 0 ? options.model : 'laya';
  const timeoutMs = Math.max(200, Number(options.timeoutMs ?? 2000));
  const maxFailures = Math.max(1, Number(options.maxFailures ?? 3));
  const cooldownMs = Math.max(1000, Number(options.cooldownMs ?? 60000));
  const cacheLimit = Math.max(0, Number(options.cacheSize ?? 256));

  const cache = new Map();
  let failures = 0;
  let cooldownUntil = 0;
  let log = logger;
  if (typeof logger === 'object' && logger !== null) {
    const inner = logger.warn ?? logger.debug ?? (() => {});
    log = (message) => inner(`[laya] ${message}`);
  }

  function onFailure(reason) {
    failures += 1;
    if (failures >= maxFailures) {
      cooldownUntil = Date.now() + cooldownMs;
      failures = 0;
      log(`cooldown ${cooldownMs}ms after ${maxFailures} failures (${reason})`);
    }
  }

  function onSuccess() {
    failures = 0;
  }

  function remember(key, value) {
    if (cacheLimit === 0) return;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, value);
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
  }

  /**
   * 一次请求可带多个问题，Laya/Jev 协议里它们是并行且互相隔离的。
   * @returns {object|null} 成功返回 questions 名字到答案的映射；失败返回 null。
   */
  async function judge(state, questions) {
    if (!enabled) return null;
    if (Date.now() < cooldownUntil) return null;
    if (typeof state !== 'string' || state.length === 0) return null;
    if (questions === null || typeof questions !== 'object' || Object.keys(questions).length === 0) return null;

    const key = hashKey(`${model}\u0000${state}\u0000${JSON.stringify(questions)}`);
    if (cache.has(key)) return cache.get(key);

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller === null ? null : setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${baseUrl}/v1/systemone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, state, questions }),
        ...(controller === null ? {} : { signal: controller.signal })
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const answers = payload?.answers ?? payload?.results ?? payload;
      if (answers === null || typeof answers !== 'object') throw new Error('bad response');
      onSuccess();
      remember(key, answers);
      return answers;
    } catch (error) {
      onFailure(error?.message ?? 'unknown');
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /** 是非判断：返回 yes 的概率；未启用/失败返回 null。 */
  async function noul(state, instructions) {
    const answers = await judge(state, {
      decision: { type: 'noul', instructions }
    });
    const value = answers?.decision?.noul ?? answers?.decision?.probability ?? answers?.decision;
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : null;
  }

  /** 单选：返回 { choice, probabilities, confidence }；未启用/失败返回 null。 */
  async function choice(state, instructions, criteria) {
    const question = { type: 'choice', instructions };
    if (criteria !== null && typeof criteria === 'object') question.criteria = criteria;
    const answers = await judge(state, { decision: question });
    const answer = answers?.decision;
    if (answer === null || typeof answer !== 'object') return null;
    const label = String(answer.choice ?? '');
    if (label.length === 0) return null;
    return {
      choice: label,
      probabilities: answer.probabilities !== null && typeof answer.probabilities === 'object' ? answer.probabilities : {},
      confidence: Number.isFinite(Number(answer.confidence)) ? Number(answer.confidence) : 0
    };
  }

  return {
    enabled,
    judge,
    noul,
    choice,
    get stats() {
      return { enabled, failures, cooling: Date.now() < cooldownUntil, cacheSize: cache.size };
    }
  };
}
