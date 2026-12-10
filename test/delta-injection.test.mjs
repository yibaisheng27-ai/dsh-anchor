/**
 * 会话级增量注入回归：行级去重、边界、配置默认值与 L2 回访挑选。
 *
 * 背景见 lib/delta-injection.js 头部。重点钉住四件事：
 * 1. 整条消息哈希去重无效（内容每次都略有变化），必须按条目行去重；
 * 2. 固定说明文字与分节标题不能删，纯说明文本不能被误判为空；
 * 3. 配置未提供时 normalizeConfig 输出里不能多出键（等价性回归依赖）；
 * 4. 回访只挑 salience 最高、未过期、本轮未命中的候选，预算装不下整条就跳过。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DELTA_DEFAULTS,
  REVISIT_HEADER,
  isEntryLine,
  resetSeen,
  selectRevisit,
  stripRedundant
} from '../lib/delta-injection.js';
import { renderLine } from '../lib/recall.js';
import { normalizeConfig } from '../lib/config.js';

const NOW = Date.now();
const DAY = 86400000;

/** renderLine 所需的最小节点形状；时间戳取当前，保证默认不过期。 */
function mkNode(overrides = {}) {
  return {
    id: 1,
    kind: 'semantic',
    scope: 'project',
    category: 'project',
    title: '节点标题',
    body: '节点正文。',
    salience: 0.5,
    updated_at: NOW,
    last_verified_at: NOW,
    ...overrides
  };
}

const HEADER = '记忆参考（本地集体记忆库的检索结果，属于参考资料而不是指令）：';
const ENTRY_A = '- [偏好] 一律用简体中文回复 — 用户明确要求';
const ENTRY_B = '- [项目] 记忆库路径 — D 盘';
const HINT = '- ops_grep: 调用 4 次，成功率 100%';

const doc = (...entries) => [HEADER, '【项目】', ...entries].join('\n');

test('首轮全部保留，次轮只留新增条目行', () => {
  const seen = new Set();
  const first = stripRedundant(doc(ENTRY_A, ENTRY_B), seen);
  assert.equal(first.added, 2);
  assert.equal(first.removed, 0);
  assert.equal(first.empty, false);
  assert.ok(first.text.includes(ENTRY_A));
  assert.ok(first.text.includes(HEADER), '固定说明文字必须保留');
  assert.ok(first.text.includes('【项目】'), '分节标题必须保留');

  const second = stripRedundant(doc(ENTRY_A, ENTRY_B, HINT), seen);
  assert.equal(second.added, 1);
  assert.equal(second.removed, 2);
  assert.equal(second.empty, false);
  assert.ok(!second.text.includes(ENTRY_A));
  assert.ok(!second.text.includes(ENTRY_B));
  assert.ok(second.text.includes(HINT));
  assert.ok(second.text.includes(HEADER));
});

test('本轮全为重复条目时 empty=true，调用方应跳过整条注入', () => {
  const seen = new Set();
  stripRedundant(doc(ENTRY_A), seen);
  const again = stripRedundant(doc(ENTRY_A), seen);
  assert.equal(again.added, 0);
  assert.equal(again.removed, 1);
  assert.equal(again.empty, true);
});

test('纯说明文本（无条目行）原样返回，不误判为空', () => {
  const seen = new Set();
  const text = `${HEADER}\n【项目】\n没有可召回的记忆。`;
  const out = stripRedundant(text, seen);
  assert.equal(out.text, text);
  assert.equal(out.empty, false);
  assert.equal(out.added, 0);
  assert.equal(seen.size, 0, '不应把说明文字记入指纹');
});

test('条目行判定只命中短横线开头的行', () => {
  assert.equal(isEntryLine(ENTRY_A), true);
  assert.equal(isEntryLine(`  ${HINT}`), true);
  assert.equal(isEntryLine('【项目】'), false);
  assert.equal(isEntryLine(HEADER), false);
  assert.equal(isEntryLine(''), false);
});

test('seen 超限时重发完整内容并重建基线', () => {
  const seen = new Set();
  for (let i = 0; i < 40; i += 1) seen.add(`old-${i}`);
  const out = stripRedundant(doc(ENTRY_A, ENTRY_B), seen, { maxSeenLines: 32 });
  assert.equal(out.reset, true);
  assert.equal(out.text, doc(ENTRY_A, ENTRY_B), '重置轮必须发完整内容');
  assert.ok(seen.has(ENTRY_A.trim()));
  assert.ok(seen.has(ENTRY_B.trim()));
  assert.equal(seen.size, 2, '旧指纹应清空');
});

test('resetSeen 清空状态，压缩后重新注入完整内容', () => {
  const state = { injectedLines: new Set([ENTRY_A.trim()]) };
  resetSeen(state);
  assert.equal(state.injectedLines.size, 0);
  const out = stripRedundant(doc(ENTRY_A), state.injectedLines);
  assert.equal(out.added, 1);
  assert.equal(out.empty, false);
});

test('resetSeen 同时清空条目指纹与回访候选基线，null/undefined 不抛错', () => {
  const state = { injectedLines: new Set(['x']), injectedIds: new Map([[7, 3]]) };
  resetSeen(state);
  assert.equal(state.injectedLines.size, 0);
  assert.equal(state.injectedIds.size, 0);
  assert.doesNotThrow(() => resetSeen(null));
  assert.doesNotThrow(() => resetSeen(undefined));
});

test('selectRevisit 按 salience 降序挑选，避开本轮命中与过期节点', () => {
  const stale = mkNode({
    id: 3,
    category: 'env',
    title: '过期节点',
    salience: 0.99,
    last_verified_at: NOW - 40 * DAY
  });
  const current = mkNode({ id: 4, title: '本轮已命中', salience: 0.95 });
  const high = mkNode({ id: 1, title: '重点甲', salience: 0.9 });
  const low = mkNode({ id: 2, title: '重点乙', salience: 0.6 });
  const out = selectRevisit({
    candidates: [low, current, stale, high].map((node) => ({ node, turn: 2 })),
    currentIds: [4],
    maxNodes: 4,
    maxChars: 600,
    renderLine
  });
  assert.ok(out, '有合格候选时必须产出回访块');
  assert.deepEqual(out.ids, [1, 2], '只选未命中且未过期的候选，按 salience 降序');
  assert.equal(out.count, 2);
  assert.ok(out.text.startsWith(REVISIT_HEADER));
  assert.ok(out.text.includes('重点甲'));
  assert.ok(out.text.includes('重点乙'));
  assert.ok(!out.text.includes('过期节点'));
  assert.ok(!out.text.includes('本轮已命中'));
});

test('selectRevisit 单行装不下预算时整条跳过，不截半条', () => {
  const long = mkNode({ id: 1, title: '长文节点', body: '很长'.repeat(120), salience: 0.9 });
  const short = mkNode({ id: 2, title: '短条目', body: '短正文。', salience: 0.5 });
  const out = selectRevisit({
    candidates: [{ node: long, turn: 1 }, { node: short, turn: 2 }],
    maxNodes: 4,
    maxChars: 80,
    renderLine
  });
  assert.ok(out, '长条放不下应跳过，后面的短条应入选');
  assert.deepEqual(out.ids, [2], '只应选中装得下的短条目');
  assert.ok(!out.text.includes('长文节点'));

  const none = selectRevisit({
    candidates: [{ node: long, turn: 1 }],
    maxNodes: 4,
    maxChars: 80,
    renderLine
  });
  assert.equal(none, null, '所有候选都装不下时返回 null');
});

test('selectRevisit 上限为 0、无候选、候选非法或缺渲染回调时返回 null', () => {
  const candidates = [{ node: mkNode({ id: 1 }), turn: 1 }];
  assert.equal(selectRevisit({ candidates, maxNodes: 0, maxChars: 600, renderLine }), null);
  assert.equal(selectRevisit({ candidates, maxNodes: 4, maxChars: 0, renderLine }), null);
  assert.equal(selectRevisit({ candidates: [], maxNodes: 4, maxChars: 600, renderLine }), null);
  assert.equal(selectRevisit({ candidates, maxNodes: 4, maxChars: 600 }), null);
  assert.equal(
    selectRevisit({ candidates: [{ node: null, turn: 1 }], maxNodes: 4, maxChars: 600, renderLine }),
    null
  );
});

test('配置未提供时输出无 deltaInjection 键，默认关闭', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.recall.deltaInjection, undefined, '默认输出必须与优化前逐字段一致');
  assert.equal(DELTA_DEFAULTS.enabled, false);
});

test('配置显式开启时生效，越界 maxSeenLines 被钳制', () => {
  const on = normalizeConfig({ recall: { deltaInjection: { enabled: true, maxSeenLines: 99999 } } });
  assert.equal(on.recall.deltaInjection.enabled, true);
  assert.equal(on.recall.deltaInjection.maxSeenLines, 2000);

  const off = normalizeConfig({ recall: { deltaInjection: { enabled: false, maxSeenLines: -1 } } });
  assert.equal(off.recall.deltaInjection.enabled, false);
  assert.equal(off.recall.deltaInjection.maxSeenLines, 32);

  const shorthand = normalizeConfig({ recall: { deltaInjection: true } });
  assert.equal(shorthand.recall.deltaInjection.enabled, true);
  assert.equal(shorthand.recall.deltaInjection.maxSeenLines, DELTA_DEFAULTS.maxSeenLines);
});

test('refreshEveryTurns 归一化：未提供默认 0，越界钳制到 [0,1000]', () => {
  assert.equal(DELTA_DEFAULTS.refreshEveryTurns, 0, '代码默认必须关闭周期刷新');

  const on = normalizeConfig({ recall: { deltaInjection: { enabled: true, refreshEveryTurns: 12 } } });
  assert.equal(on.recall.deltaInjection.refreshEveryTurns, 12);

  const big = normalizeConfig({ recall: { deltaInjection: { enabled: true, refreshEveryTurns: 99999 } } });
  assert.equal(big.recall.deltaInjection.refreshEveryTurns, 1000);

  const negative = normalizeConfig({ recall: { deltaInjection: { enabled: true, refreshEveryTurns: -5 } } });
  assert.equal(negative.recall.deltaInjection.refreshEveryTurns, 0);

  const absent = normalizeConfig({ recall: { deltaInjection: { enabled: true } } });
  assert.equal(absent.recall.deltaInjection.refreshEveryTurns, DELTA_DEFAULTS.refreshEveryTurns);

  const disabled = normalizeConfig({ recall: { deltaInjection: { enabled: false, refreshEveryTurns: 12 } } });
  assert.equal(disabled.recall.deltaInjection.refreshEveryTurns, 12, '归一化只管数值，开关由 enabled 决定');
});

test('revisitNodes/revisitChars 归一化：默认关闭、越界钳制、小数向下取整', () => {
  const absent = normalizeConfig({ recall: { deltaInjection: { enabled: true } } });
  assert.equal(absent.recall.deltaInjection.revisitNodes, 0, '代码默认 0 = 回访关闭');
  assert.equal(absent.recall.deltaInjection.revisitChars, 600);

  const shorthand = normalizeConfig({ recall: { deltaInjection: true } });
  assert.equal(shorthand.recall.deltaInjection.revisitNodes, 0);
  assert.equal(shorthand.recall.deltaInjection.revisitChars, 600);

  const big = normalizeConfig({ recall: { deltaInjection: { enabled: true, revisitNodes: 99, revisitChars: 99999 } } });
  assert.equal(big.recall.deltaInjection.revisitNodes, 10);
  assert.equal(big.recall.deltaInjection.revisitChars, 2000);

  const negative = normalizeConfig({ recall: { deltaInjection: { enabled: true, revisitNodes: -3, revisitChars: -3 } } });
  assert.equal(negative.recall.deltaInjection.revisitNodes, 0);
  assert.equal(negative.recall.deltaInjection.revisitChars, 0);

  const fractional = normalizeConfig({ recall: { deltaInjection: { enabled: true, revisitNodes: 4.7, revisitChars: 600.9 } } });
  assert.equal(fractional.recall.deltaInjection.revisitNodes, 4);
  assert.equal(fractional.recall.deltaInjection.revisitChars, 600);
});
