/**
 * cross-encoder 重排（2026-12-02）。
 *
 * 现有链路是「FTS5 词法 + 512 维向量 + RRF 融合」，本质是 bi-encoder：
 * query 和文档各自编码成向量算余弦，两者从没见过面，分不清「证书怎么修」
 * 和「证书不要提交」这种词面重合但语义无关的候选。
 *
 * 这里补一级精排：把 (query, 候选正文) 拼成一对送进 cross-encoder，拿原始
 * logit 排序。只对少量候选做，代价可控。
 *
 * 三条硬约束（与 embed.js 一致）：
 *  1. 插件自身零依赖：运行时才从 vector.runtimeDir 动态 import @huggingface/transformers。
 *  2. 全离线：模型必须已在本地缓存目录，不在这里触发下载（下载走单独的预热脚本）。
 *  3. 任何失败一律返回 null，调用方保持原顺序，绝不因为重排出错让检索失败。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MODEL = 'Xenova/bge-reranker-base';
const DEFAULT_CACHE = path.join(os.homedir(), '.dsh', 'rerank-cache');
const BRIDGE = 'bridge.mjs';
// 同时导出 embed 需要的 pipeline 与本模块需要的 Auto*，避免互相覆盖。
const BRIDGE_SOURCE =
  "export { env, pipeline, AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers';\n";

/**
 * 动态 import 的包解析以「桥文件所在目录」为基准，所以必须在 runtimeDir 里落一个薄壳。
 * embed.js 的桥只导出 env/pipeline；这里需要 AutoModel/AutoTokenizer，缺就补全（不删旧符号）。
 */
function ensureBridge(runtimeDir) {
  const path = join(runtimeDir, BRIDGE);
  let ok = false;
  if (existsSync(path)) {
    try {
      ok = readFileSync(path, 'utf8').includes('AutoModelForSequenceClassification');
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    try {
      writeFileSync(path, BRIDGE_SOURCE, 'utf8');
    } catch {
      /* 写不了就让 import 去报错 */
    }
  }
  return path;
}

function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

export function createReranker({ cfg, log = () => {} } = {}) {
  const opts = cfg?.rerank ?? {};
  const enabled = opts.enabled === true;
  const runtimeDir = String(opts.runtimeDir ?? cfg?.vector?.runtimeDir ?? '');
  const cacheDir = String(opts.cacheDir ?? DEFAULT_CACHE);
  const model = String(opts.model ?? DEFAULT_MODEL);
  const dtype = String(opts.dtype ?? 'q8');
  const maxLength = Math.max(64, Math.min(1024, Number(opts.maxLength ?? 512)));
  const batchSize = Math.max(1, Math.min(64, Number(opts.batchSize ?? 16)));

  let state = 'idle'; // idle | loading | ready | failed
  let tokenizer = null;
  let model_ = null;
  let dim = 0;
  let lastError = '';
  let loadedAt = 0;
  let chain = Promise.resolve();

  function status() {
    return { enabled, state, model, dtype, cacheDir, loadedAt, lastError };
  }

  async function load() {
    if (state === 'ready') return true;
    if (state === 'loading' || state === 'failed') return false;
    if (!enabled) return false;
    if (runtimeDir.length === 0 || !existsSync(join(runtimeDir, 'node_modules'))) {
      state = 'failed';
      lastError = 'runtime-missing';
      log(`rerank: 运行时目录不可用（${runtimeDir}），跳过重排`);
      return false;
    }
    if (!existsSync(cacheDir)) {
      state = 'failed';
      lastError = 'cache-missing';
      log(`rerank: 模型缓存目录不存在（${cacheDir}），跳过重排`);
      return false;
    }
    state = 'loading';
    const started = Date.now();
    try {
      const bridge = ensureBridge(runtimeDir);
      const mod = await import(pathToFileURL(bridge).href);
      const { env, AutoTokenizer, AutoModelForSequenceClassification } = mod;
      // 完全离线：只读本地缓存
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.cacheDir = cacheDir;
      tokenizer = await AutoTokenizer.from_pretrained(model);
      model_ = await AutoModelForSequenceClassification.from_pretrained(model, { dtype });
      loadedAt = Date.now();
      state = 'ready';
      dim = 0;
      log(`rerank: 已加载 ${model} (${dtype}, ${loadedAt - started} ms)`);
      return true;
    } catch (error) {
      state = 'failed';
      lastError = String(error?.message ?? error);
      log(`rerank: 加载失败，检索保持原顺序（${lastError}）`);
      return false;
    }
  }

  function run(task) {
    const next = chain.then(task, task);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * 对候选打分。返回与 docs 等长的 0~1 数组；任何失败返回 null。
   * 不做排序，排序交给调用方（保持职责单一，也便于单测）。
   */
  async function score(query, docs) {
    if (!enabled) return null;
    const q = String(query ?? '').trim();
    const list = Array.isArray(docs) ? docs : [];
    if (q.length === 0 || list.length === 0) return null;
    const ready = await run(() => load());
    if (!ready) return null;
    return run(async () => {
      try {
        const out = new Array(list.length).fill(0);
        for (let start = 0; start < list.length; start += batchSize) {
          const chunk = list.slice(start, start + batchSize);
          const inputs = await tokenizer(chunk.map(() => q), {
            text_pair: chunk.map((text) => String(text ?? '')),
            padding: true,
            truncation: true,
            max_length: maxLength
          });
          const result = await model_(inputs);
          const data = result?.logits?.data;
          if (data === undefined || data === null) return null;
          for (let i = 0; i < chunk.length; i += 1) {
            out[start + i] = sigmoid(Number(data[i] ?? 0));
          }
        }
        return out;
      } catch (error) {
        lastError = String(error?.message ?? error);
        log(`rerank: 打分失败，保持原顺序（${lastError}）`);
        return null;
      }
    });
  }

  return { score, load, status, enabled };
}
