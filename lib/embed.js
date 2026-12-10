/**
 * 进程内向量编码器（可选组件）。
 *
 * 记忆库本身零依赖：这里不 import 任何第三方包，而是在运行时从
 * `vector.runtimeDir` 目录动态加载 @huggingface/transformers（ONNX Runtime + 分词器）。
 * 目录不存在、加载失败、模型损坏，一律降级为「不可用」，调用方继续走词法检索。
 *
 * 为什么放在宿主进程内而不是复用 laya-serve 侧车：检索要在热路径上跑，
 * 侧车冷启动 2.6 s，只有进程内 ONNX 能做到毫秒级（实测单条 query 3–6 ms）。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BRIDGE = 'bridge.mjs';
const BRIDGE_SOURCE = "export { env, pipeline } from '@huggingface/transformers';\n";

/** 把窗口化的分数压到 [0,1]；空向量返回 null。 */
function normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) sum += vec[i] * vec[i];
  const len = Math.sqrt(sum);
  if (!(len > 0)) return null;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / len;
  return out;
}

function ensureBridge(runtimeDir) {
  const path = join(runtimeDir, BRIDGE);
  if (existsSync(path)) return path;
  // 动态 import 的包解析以「桥文件所在目录」为基准，因此必须在 runtimeDir 内落一个薄壳。
  writeFileSync(path, BRIDGE_SOURCE, 'utf8');
  return path;
}

export function createEmbedder({ cfg, log = () => {} } = {}) {
  const opts = cfg?.vector ?? {};
  const enabled = opts.enabled === true;
  const runtimeDir = String(opts.runtimeDir ?? '');
  const model = String(opts.model ?? 'bge-small-zh-v1.5');
  const dtype = String(opts.dtype ?? 'fp32');
  const prefix = String(opts.queryPrefix ?? '');
  const retryMs = Number(opts.retryMs ?? 300000);

  let state = 'idle'; // idle | loading | ready | failed
  let extractor = null;
  let dim = 0;
  let failedAt = 0;
  let lastError = '';
  let chain = Promise.resolve();

  function status() {
    return { enabled, state, model, dtype, dim, runtimeDir, lastError };
  }

  async function load() {
    if (state === 'ready') return true;
    if (state === 'failed' && Date.now() - failedAt < retryMs) return false;
    if (state === 'loading') return false;
    if (!enabled) return false;
    if (runtimeDir.length === 0 || !existsSync(join(runtimeDir, 'node_modules'))) {
      // 目录缺失只在第一次记日志，避免每轮检索刷屏。
      if (state !== 'failed') log(`vector: 运行时目录不可用（${runtimeDir}），已降级为词法检索`);
      state = 'failed';
      failedAt = Date.now();
      lastError = 'runtime-missing';
      return false;
    }
    state = 'loading';
    try {
      const bridge = ensureBridge(runtimeDir);
      const mod = await import(pathToFileURL(bridge).href);
      const { env, pipeline } = mod;
      // 完全离线：模型只从本地目录读，不连 HuggingFace（宿主不一定有网，镜像也可能挂）。
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = join(runtimeDir, 'models');
      env.cacheDir = join(runtimeDir, '.cache');
      try { mkdirSync(env.cacheDir, { recursive: true }); } catch { /* best effort */ }
      extractor = await pipeline('feature-extraction', model, { dtype });
      const probe = await extractor(['warmup'], { pooling: 'cls', normalize: true });
      dim = Number(probe.dims?.at(-1) ?? 0);
      state = 'ready';
      log(`vector: 已加载 ${model} (${dtype}, dim=${dim})`);
      return true;
    } catch (error) {
      state = 'failed';
      failedAt = Date.now();
      lastError = String(error?.message ?? error);
      log(`vector: 加载失败，降级为词法检索（${lastError}）`);
      return false;
    }
  }

  /** 串行执行，避免多个检索并发打满 CPU。 */
  function run(task) {
    const next = chain.then(task, task);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  async function embedBatch(texts) {
    if (texts.length === 0) return [];
    if (!state || !(await load())) return null;
    return run(async () => {
      const out = [];
      const batch = 8;
      for (let i = 0; i < texts.length; i += batch) {
        const chunk = texts.slice(i, i + batch);
        const res = await extractor(chunk, { pooling: 'cls', normalize: true });
        const stride = Number(res.dims?.at(-1) ?? dim);
        for (let k = 0; k < chunk.length; k += 1) {
          const slice = Array.prototype.slice.call(res.data, k * stride, (k + 1) * stride);
          out.push(normalize(Float32Array.from(slice)));
        }
      }
      return out;
    }).catch((error) => {
      lastError = String(error?.message ?? error);
      return null;
    });
  }

  /** 查询编码：短文本单条，热路径用。失败返回 null。 */
  async function embedQuery(text) {
    const value = String(text ?? '').trim();
    if (value.length === 0) return null;
    const [vec] = (await embedBatch([prefix + value])) ?? [];
    return vec ?? null;
  }

  /** 文档编码：批量，冷路径（闲置整理）用。 */
  async function embedDocs(texts) {
    const list = texts.map((text) => String(text ?? ''));
    return embedBatch(list);
  }

  return { status, load, embedQuery, embedDocs };
}

/** 节点文本：标题 + 正文 + 标签，与建索引时的口径保持一致。 */
export function nodeText(node) {
  const tags = String(node?.tags ?? '').replace(/"/g, ' ');
  return `${node?.title ?? ''}\n${node?.body ?? ''}\n${tags}`.trim();
}
