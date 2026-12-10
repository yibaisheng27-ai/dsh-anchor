/**
 * 记忆库自优化（self-tuning）。
 *
 * 调什么：检索排序权重、MMR 多样性系数、最低分阈值、去重阈值 —— 全是算法参数，
 * 不涉及权限、删除或安全边界。规则文本、开关、表结构一律不碰。
 *
 * 怎么评估：用库里已有的记忆做「留一检索」——
 *   正样本：一条记忆自己标题的 60% token 作为查询，应能命中它自己；
 *   负样本：另一条记忆的标题片段作为查询，不应命中它。
 * 指标：AUC（正样本得分高于负样本的比例）+ 平均分差，兼顾排序正确与区分度。
 *
 * 安全网：白名单 + 硬区间 + L1 步长上限 + 应用后跑 node --test，失败自动回滚。
 *
 *   node scripts/optimize.mjs            # 评估并应用（默认）
 *   node scripts/optimize.mjs --dry-run  # 只看报告，不写 tuning.json
 *   node scripts/optimize.mjs --rollback # 回退到上一版
 *   node scripts/optimize.mjs --verbose
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_WEIGHTS, scoreNode, similarityFromTokens } from '../lib/scoring.js';
import { coverage, dice, uniqueTokens } from '../lib/text.js';
import { TUNABLE, loadTuning, rollbackTuning, sanitizeParams, saveTuning } from '../lib/tuning.js';

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_DB = path.join(path.dirname(PLUGIN_DIR), 'memory.db');
const REPORT_DIR = path.join(path.dirname(PLUGIN_DIR), 'reports');
const WEIGHT_KEYS = ['text', 'recency', 'importance', 'usage', 'evidence'];
const MAX_L1_SHIFT = 0.18; // 相对默认权重的总移动上限，防止在饱和评估集上过拟合
const SHIFT_PENALTY = 0.25; // 目标函数里对「偏离默认」的惩罚系数
const MIN_GAIN = 0.004; // 低于这个提升不值得改

const argv = new Set(process.argv.slice(2));
const VERBOSE = argv.has('--verbose');
const DRY = argv.has('--dry-run');
const ROLLBACK = argv.has('--rollback');
const dbPath = process.env.MEMORY_DB || DEFAULT_DB;
const tuningDir = path.dirname(dbPath);

function log(message) {
  console.log(message);
}
function debug(message) {
  if (VERBOSE) console.log(`  · ${message}`);
}

function readNodes(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT id, title, body, category, confidence, salience, evidence,
                use_count, inject_count, created_at, updated_at, last_verified_at, scope
         FROM node
         WHERE status = 'active' AND valid_to IS NULL`
      )
      .all()
      .map((row) => ({
        ...row,
        id: Number(row.id),
        confidence: Number(row.confidence ?? 0.6),
        salience: Number(row.salience ?? 0.5),
        evidence: Number(row.evidence ?? 1),
        use_count: Number(row.use_count ?? 0),
        inject_count: Number(row.inject_count ?? 0)
      }));
  } finally {
    db.close();
  }
}

function normalizeWeights(weights) {
  const positive = WEIGHT_KEYS.map((key) => Math.max(0, Number(weights[key] ?? 0)));
  const sum = positive.reduce((total, value) => total + value, 0);
  if (!(sum > 0)) return { ...DEFAULT_WEIGHTS };
  return Object.fromEntries(WEIGHT_KEYS.map((key, index) => [key, positive[index] / sum]));
}

function buildSamples(nodes) {
  const samples = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const titleTokens = uniqueTokens(node.title ?? '', 40);
    if (titleTokens.length < 3) continue;
    // 文档只取正文、不含标题：否则「标题 token 必然出现在文档里」，正样本天然满分，
    // 评估集失去区分度，权重优化只会拟合噪声。
    const docTokens = uniqueTokens(node.body ?? '', 400);
    if (docTokens.length < 6) continue;
    const cut = Math.max(2, Math.ceil(titleTokens.length * 0.6));
    samples.push({ node, query: titleTokens.slice(0, cut), doc: docTokens, positive: true });

    const other = nodes[(index + 7) % nodes.length];
    if (other !== undefined && other.id !== node.id) {
      const otherTokens = uniqueTokens(other.title ?? '', 40);
      if (otherTokens.length >= 3) {
        const otherCut = Math.max(2, Math.ceil(otherTokens.length * 0.6));
        samples.push({ node, query: otherTokens.slice(0, otherCut), doc: docTokens, positive: false });
      }
    }
  }
  return samples;
}

/** AUC + 平均分差；AUC 衡量排序，margin 衡量区分度。 */
function evaluateWeights(samples, weights, now) {
  const scored = samples.map((sample) => {
    const covered = coverage(sample.query, sample.doc);
    // 离线拿不到 FTS bm25：用 Dice 相似度作代理（比覆盖率严格，避免「命中一个常见词」就高分）。
    const result = scoreNode(sample.node, { now, weights, bm25: 8 * dice(sample.query, sample.doc), coverage: covered });
    return { score: result.score, positive: sample.positive };
  });
  const positives = scored.filter((item) => item.positive).map((item) => item.score);
  const negatives = scored.filter((item) => !item.positive).map((item) => item.score);
  if (positives.length === 0 || negatives.length === 0) return { auc: 0.5, margin: 0, objective: 0 };

  let wins = 0;
  let pairs = 0;
  for (const pos of positives) {
    for (const neg of negatives) {
      pairs += 1;
      if (pos > neg) wins += 1;
      else if (pos === neg) wins += 0.5;
    }
  }
  const auc = pairs === 0 ? 0.5 : wins / pairs;
  const meanPos = positives.reduce((sum, value) => sum + value, 0) / positives.length;
  const meanNeg = negatives.reduce((sum, value) => sum + value, 0) / negatives.length;
  const margin = meanPos - meanNeg;
  // 惩罚偏离默认：评估集 AUC 容易饱和，不加正则会把权重推向极端（例如压死遗忘曲线）。
  const shift = l1Shift(weights, DEFAULT_WEIGHTS);
  return { auc, margin, shift, objective: auc + 0.5 * margin - SHIFT_PENALTY * shift, meanPos, meanNeg };
}

function l1Shift(weights, baseline) {
  return WEIGHT_KEYS.reduce((sum, key) => sum + Math.abs(Number(weights[key] ?? 0) - Number(baseline[key] ?? 0)), 0);
}

/** 坐标下降：每轮对每个权重试 ±1/±2 步，归一化后只在提升时接受。 */
function optimizeWeights(samples, start, now) {
  let best = normalizeWeights(start);
  let bestScore = evaluateWeights(samples, best, now).objective;
  for (let round = 0; round < 3; round += 1) {
    let moved = false;
    for (const key of WEIGHT_KEYS) {
      const step = TUNABLE[`recall.weights.${key}`].step;
      for (const delta of [-2, -1, 1, 2]) {
        const candidate = normalizeWeights({ ...best, [key]: Number(best[key]) + delta * step });
        if (l1Shift(candidate, DEFAULT_WEIGHTS) > MAX_L1_SHIFT) continue;
        const score = evaluateWeights(samples, candidate, now).objective;
        if (score > bestScore + 1e-6) {
          best = candidate;
          bestScore = score;
          moved = true;
          debug(`accept ${key} ${delta > 0 ? '+' : ''}${delta}x${step} → objective ${score.toFixed(4)}`);
        }
      }
    }
    if (!moved) break;
  }
  return { weights: best, objective: bestScore };
}

/** 评估去重阈值：正样本=标题几乎相同，负样本=明显不同。 */
function evaluateDedupe(nodes) {
  const rows = nodes
    .map((node) => ({
      id: node.id,
      tokens: {
        titleTokens: uniqueTokens(node.title ?? '', 60),
        bodyTokens: uniqueTokens(node.body ?? '', 400)
      }
    }))
    .filter((row) => row.tokens.titleTokens.length > 0);
  const pairs = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const similarity = similarityFromTokens(rows[i].tokens, rows[j].tokens);
      pairs.push(similarity);
    }
  }
  const positives = pairs.filter((pair) => pair.title >= 0.9);
  const negatives = pairs.filter((pair) => pair.combined < 0.4);
  if (positives.length === 0) return { threshold: null, positives: 0, negatives: negatives.length, f1: 0 };

  const isDup = (similarity, threshold) =>
    similarity.combined >= threshold || (similarity.title >= 0.85 && similarity.body >= 0.3);

  let best = { threshold: null, f1: -1, tp: 0, fp: 0 };
  for (let threshold = 0.74; threshold <= 0.9001; threshold += 0.02) {
    const tp = positives.filter((pair) => isDup(pair, threshold)).length;
    const fp = negatives.filter((pair) => isDup(pair, threshold)).length;
    const recall = tp / positives.length;
    const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    if (f1 > best.f1 + 1e-9) best = { threshold: Number(threshold.toFixed(2)), f1, tp, fp };
  }
  return { ...best, positives: positives.length, negatives: negatives.length };
}

function runRegression() {
  const result = spawnSync(process.execPath, ['--test'], {
    cwd: PLUGIN_DIR,
    encoding: 'utf8',
    timeout: 120000
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const pass = /# pass (\d+)/.exec(output)?.[1] ?? '?';
  const fail = /# fail (\d+)/.exec(output)?.[1] ?? '?';
  return { ok: result.status === 0, pass, fail, output: output.slice(-1200) };
}

function writeReport({ before, after, dedupe, applied, regression, nodes, samples }) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(REPORT_DIR, `optimize-${stamp}.md`);
  const fmt = (value) => (Number.isFinite(value) ? value.toFixed(4) : '—');
  const lines = [
    '# 记忆库自优化报告',
    '',
    `- 时间：${new Date().toISOString()}`,
    `- 库：${dbPath}`,
    `- 活跃记忆：${nodes} 条，评估样本：${samples} 个`,
    `- 结果：${applied ? '已应用' : '未应用（未达阈值或 dry-run）'}`,
    '',
    '## 检索权重',
    '',
    '| 权重 | 优化前 | 优化后 |',
    '| --- | ---: | ---: |',
    ...WEIGHT_KEYS.map((key) => `| ${key} | ${fmt(before.weights[key])} | ${fmt(after.weights[key])} |`),
    '',
    `- AUC：${fmt(before.auc)} → ${fmt(after.auc)}`,
    `- 正负分差：${fmt(before.margin)} → ${fmt(after.margin)}`,
    `- 目标值：${fmt(before.objective)} → ${fmt(after.objective)}`,
    '',
    '## 去重阈值',
    ''
  ];
  if (dedupe.threshold === null) {
    lines.push('- 样本不足（没有标题高度相似的对），本次不调整。');
  } else {
    lines.push(
      `- 建议阈值：${dedupe.threshold}（正样本 ${dedupe.positives} 对、负样本 ${dedupe.negatives} 对，F1 ${fmt(dedupe.f1)}，误合并 ${dedupe.fp} 对）`
    );
  }
  lines.push('', '## 回归测试', '');
  lines.push(`- \`node --test\`：${regression.ok ? '通过' : '失败'}（pass ${regression.pass} / fail ${regression.fail}）`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function main() {
  if (!fs.existsSync(dbPath)) {
    console.error(`找不到记忆库：${dbPath}`);
    process.exit(1);
  }

  if (ROLLBACK) {
    const state = rollbackTuning(tuningDir);
    if (state === null) {
      log('没有可回滚的历史版本。');
      process.exit(0);
    }
    log(`已回滚到上一版：v${state.version}，参数 ${Object.keys(state.params).length} 项。`);
    return;
  }

  const current = loadTuning(tuningDir);
  const nodes = readNodes(dbPath);
  if (nodes.length < 8) {
    log(`活跃记忆只有 ${nodes.length} 条，样本太少，跳过本次优化。`);
    return;
  }

  const samples = buildSamples(nodes);
  const now = Date.now();

  // 起点：tuning 里已应用的权重，缺项用默认权重补
  const start = normalizeWeights(
    Object.fromEntries(
      WEIGHT_KEYS.map((key) => [key, current.params[`recall.weights.${key}`] ?? DEFAULT_WEIGHTS[key]])
    )
  );
  const before = { ...evaluateWeights(samples, start, now), weights: start };
  const optimized = optimizeWeights(samples, start, now);
  const after = { ...evaluateWeights(samples, optimized.weights, now), weights: optimized.weights };
  const dedupe = evaluateDedupe(nodes);

  log(`记忆库：${nodes.length} 条活跃记忆，${samples.length} 个评估样本`);
  log(`检索：AUC ${before.auc.toFixed(4)} → ${after.auc.toFixed(4)}，分差 ${before.margin.toFixed(4)} → ${after.margin.toFixed(4)}`);
  log(`目标值：${before.objective.toFixed(4)} → ${after.objective.toFixed(4)}（阈值 ${MIN_GAIN}）`);

  const gain = after.objective - before.objective;
  const shouldApply = gain >= MIN_GAIN;
  if (!shouldApply) log('提升不足，保留现有参数。');

  const params = { ...current.params };
  if (shouldApply) {
    for (const key of WEIGHT_KEYS) {
      params[`recall.weights.${key}`] = Number(optimized.weights[key].toFixed(4));
    }
  }
  // 去重阈值：只有当正负样本都够、且与现值不同才写
  if (dedupe.threshold !== null && dedupe.positives >= 3 && dedupe.fp === 0) {
    const key = 'dedupe.mergeThreshold';
    if (Number(current.params[key] ?? 0.82) !== dedupe.threshold) {
      params[key] = dedupe.threshold;
      log(`去重阈值：0.82 → ${dedupe.threshold}（正样本 ${dedupe.positives}，误合并 ${dedupe.fp}）`);
    }
  }

  const clean = sanitizeParams(params);
  if (DRY) {
    const file = writeReport({
      before,
      after,
      dedupe,
      applied: false,
      regression: { ok: true, pass: '-', fail: '-' },
      nodes: nodes.length,
      samples: samples.length
    });
    log(`dry-run：未写入。报告 ${file}`);
    return;
  }

  if (!shouldApply && Object.keys(clean).length === Object.keys(current.params).length) {
    const file = writeReport({
      before,
      after,
      dedupe,
      applied: false,
      regression: { ok: true, pass: '-', fail: '-' },
      nodes: nodes.length,
      samples: samples.length
    });
    log(`无变更。报告 ${file}`);
    return;
  }

  const state = saveTuning(tuningDir, clean, {
    reason: 'memory self-tune',
    metrics: { auc: after.auc, margin: after.margin, samples: samples.length }
  });
  log(`已写入 tuning v${state.version}：${Object.keys(clean).length} 项参数`);

  const regression = runRegression();
  if (!regression.ok) {
    rollbackTuning(tuningDir);
    console.error(`回归失败（pass ${regression.pass} / fail ${regression.fail}），已自动回滚。`);
    console.error(regression.output);
    process.exit(2);
  }
  log(`回归通过：pass ${regression.pass} / fail ${regression.fail}`);

  const file = writeReport({
    before,
    after,
    dedupe,
    applied: true,
    regression,
    nodes: nodes.length,
    samples: samples.length
  });
  log(`报告：${file}`);
}

main();
