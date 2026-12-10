/**
 * 重构等价性回归：内联行为基线 + 可选的原包备份对比。
 *
 * 参照 dsh-as-mcp-server/dsh/bridge-regression.test.mjs（用 mock ctx 跑真实 apply，
 * 正负向留档历史 bug）与 dsh-session-superagent/test/update-semver.test.mjs
 * （审计两份实现是否 verbatim 一致）。
 *
 * 2026-11-11 改进：把 19 组配置期望值与宿主注册序列内联成 behavior.json，
 * 非原机也能跑等价性验证；原包备份对比作为额外一层保留（不存在时跳过）。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { CASES, normalizePaths } from './baselines/cases.mjs';

// 发布版不随包携带改动前快照：默认留空 → 相关对比项跳过，内联基线仍会执行。
// 设 MEMORY_BASELINE_DIR 指向一份旧版插件目录即可启用原包对比。
const BASELINE = process.env.MEMORY_BASELINE_DIR ?? '';
const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const HAS_BASELINE = fs.existsSync(path.join(BASELINE, 'index.js'));
const skipReason = HAS_BASELINE ? false : '未找到优化前基线备份，跳过原包对比（内联基线测试仍会执行）';

const BEHAVIOR = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, 'baselines', 'behavior.json'), 'utf8')
);

function mockCtx() {
  const calls = [];
  const ctx = {
    calls,
    logger: { debug() {}, info() {}, warn() {} },
    effect(register) {
      calls.push(['effect']);
      ctx.dispose = register();
    },
    on(event, handler, options) {
      // 只记录可序列化的注册契约：通道名与选项；handler 函数不参与比较。
      calls.push(['on', event, JSON.stringify(options ?? null)]);
    },
    systemPrompt: {
      section(spec) {
        calls.push(['section', spec.name, spec.order, spec.text]);
      }
    },
    tools: {
      register(tool) {
        calls.push(['tool', tool.name]);
      }
    }
  };
  return ctx;
}

/** 在独立临时目录里跑一次真实 apply，返回宿主注册序列。 */
async function captureApplyCalls(entryPath, label) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `equiv-${label}-`));
  const mod = await import(pathToFileURL(entryPath).href);
  const ctx = mockCtx();
  try {
    mod.apply(ctx, { dbPath: path.join(dir, 'memory.db'), enabled: true });
    return ctx.calls;
  } finally {
    try {
      if (typeof ctx.dispose === 'function') ctx.dispose();
    } catch {
      /* 关闭失败不影响断言 */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 下偶有文件锁，残留由 runtime/tmp 统一清理 */
    }
  }
}

/** 运行时输出与 JSON 基线都做一次 JSON 净化，显式 undefined 字段才不会造成假差异。 */
const plain = (value) => JSON.parse(JSON.stringify(normalizePaths(value)));

/**
 * 与 2026-11-10 原包对比时允许的「有意漂移」。
 *
 * 这些不是重构事故，而是后续修功能时新增/改动的配置项，逐项登记后仍保留
 * 对其余所有字段的逐字比对能力。
 *   recall.sessionFallback —— 2026-11-20 召回修复：同工作区的历史会话记忆可见。
 */
const KNOWN_DRIFT = [
  'recall.sessionFallback',           // 2026-11-20 会话记忆跨会话可见
  'recall.graphRepair',               // 2026-11-24 孤立节点补边 + 共现边降权
  'recall.recentDays',                // 2026-11-24 开局注入的时间闸门
  'recall.dynamicBudget',             // 2026-11-24 动态分层预算
  'recall.intentWeights',             // 2026-11-24 查询意图分层
  'recall.searchStatus',              // 2026-11-28 memory_search 显式状态信号
  'consolidate.sessionPromotion',     // 2026-11-24 规则式会话晋升兜底
  'laya',                             // 2026-11-24 Laya 本地决策服务配置（默认关闭）
  'vector'                            // 2026-11-28 语义检索配置（可选组件，默认关闭）
];

function stripKnownDrift(cfg) {
  const copy = structuredClone(cfg);
  for (const dotted of KNOWN_DRIFT) {
    const parts = dotted.split('.');
    if (parts.length === 1) {
      delete copy[parts[0]]; // 整个顶层配置段都是新增的
      continue;
    }
    const [head, key] = parts;
    if (copy[head] !== null && typeof copy[head] === 'object') delete copy[head][key];
  }
  return copy;
}

// ---------------------------------------------------------------- 内联基线（始终运行）

test('normalizeConfig 与内联基线逐项一致（19 组，不依赖原包备份）', async () => {
  assert.equal(BEHAVIOR.caseCount, CASES.length, '基线用例数与输入集不一致，需重新生成 behavior.json');
  const { normalizeConfig } = await import('../index.js');
  for (let index = 0; index < CASES.length; index += 1) {
    assert.deepEqual(
      plain(normalizeConfig(CASES[index])),
      BEHAVIOR.normalizeConfig[index],
      `case #${index} 与内联基线出现漂移: ${JSON.stringify(CASES[index])}`
    );
  }
});

test('apply 的宿主注册序列与内联基线一致（不依赖原包备份）', async () => {
  const after = await captureApplyCalls(path.join(process.cwd(), 'index.js'), 'inline');
  assert.deepEqual(after, BEHAVIOR.applyCalls, '事件通道/选项、提示词段或工具注册顺序发生变化');
  assert.deepEqual(
    after.filter((entry) => entry[0] === 'on').map((entry) => entry[1]),
    ['llm/stream', 'tools/pre-execute', 'session/event', 'tools/result', 'agent/pre-step']
  );
  // 11 = 10 个原有工具 + memory_import（导入其它平台会话，2026-11 加入）
  assert.equal(after.filter((entry) => entry[0] === 'tool').length, 11);
  assert.equal(after.find((entry) => entry[0] === 'section')?.[2], 1150);
});

// ---------------------------------------------------------------- 原包对比（额外一层）

test('对外导出契约与重构前一致', { skip: skipReason }, async () => {
  const old = await import(pathToFileURL(path.join(BASELINE, 'index.js')).href);
  const now = await import('../index.js');
  assert.equal(now.name, old.name);
  assert.deepEqual(now.inject, old.inject);
  assert.deepEqual(Object.keys(now).sort(), Object.keys(old).sort());
  assert.equal(typeof now.apply, 'function');
  assert.equal(typeof now.normalizeConfig, 'function');
});

test('normalizeConfig 与重构前逐字段等价（19 组边界输入）', { skip: skipReason }, async () => {
  const old = await import(pathToFileURL(path.join(BASELINE, 'index.js')).href);
  const now = await import('../index.js');
  for (let index = 0; index < CASES.length; index += 1) {
    const before = old.normalizeConfig(CASES[index]);
    const after = now.normalizeConfig(CASES[index]);
    assert.deepEqual(
      stripKnownDrift(after),
      stripKnownDrift(before),
      `case #${index} 出现行为漂移: ${JSON.stringify(CASES[index])}`
    );
  }
});

test('apply 的宿主注册序列与重构前一致', { skip: skipReason }, async () => {
  const before = await captureApplyCalls(path.join(BASELINE, 'index.js'), 'before');
  const after = await captureApplyCalls(path.join(process.cwd(), 'index.js'), 'after');
  // 已知漂移：2026-12-02 有意把提示词从「每轮自动注入」改为「按需拉取」，
  // 只忽略 section 的文本，注册顺序/事件通道/工具名单仍逐字段严格对比。
  const stripPromptText = (calls) => calls.map((call) =>
    Array.isArray(call) && call[0] === 'section' ? [call[0], call[1], call[2], '<prompt-text>'] : call
  );
  assert.deepEqual(stripPromptText(after), stripPromptText(before), '事件通道/选项、提示词段或工具注册顺序发生变化');
});
