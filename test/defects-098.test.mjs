/**
 * 0.9.8 缺陷修复回归：
 *  1) 增量去重跳过轮不得把试用条目「假晋升」为 active；
 *  2) wrong 反馈 / 长期过期要淘汰 provisional，不能永久占位；
 *  3) applyRecall 缺省 usedIds 时与旧行为逐字段等价；
 *  4) 类型定义与归一化输出的新开关同步；
 *  5) textOnlyBudget 三个预算口径一起降。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { textOnlyRecallCfg } from '../lib/recall.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const DAY = 86400000;
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'defects098-'));
  const mem = new Memory(
    normalizeConfig({
      dbPath: path.join(dir, 'memory.db'),
      dedupe: { enabled: false },
      events: { retentionDays: 0 },
      consolidate: { provisional: { enabled: true, promoteAfterInjections: 3 } },
      ...extra
    }),
    noop
  );
  return {
    mem,
    done: () => {
      try { mem.close?.(); } catch { /* Windows 文件锁 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  };
}

test('1) 去重跳过轮传 usedIds=[]：试用条目三轮都看不到也仍是 provisional', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '归纳猜测条目',
      body: '来自归纳的推测正文。', trial: true
    });
    assert.equal(mem.getNode(id).status, 'provisional');
    // 三轮都召回到该节点，但用户实际没看到（去重跳过）→ usedIds 为空
    for (let turn = 1; turn <= 3; turn += 1) {
      mem.applyRecall({ sessionId: 's1', turn, ids: [id], usedIds: [], tokens: 100 });
      assert.equal(mem.getNode(id).status, 'provisional', `第 ${turn} 轮不应晋升`);
      assert.equal(Number(mem.getNode(id).inject_count), 0, '去重轮不得涨 inject_count');
    }
    // 召回日志仍记原始 ids（不是空的）
    const logged = mem.get('SELECT node_ids FROM recall ORDER BY ts DESC LIMIT 1');
    assert.deepEqual(JSON.parse(logged.node_ids), [id], '召回日志仍记原始 ids');
  } finally { done(); }
});

test('2) 真正发送的轮次正常晋升（usedIds 显式传入）', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '被看到的试用条目',
      body: '真正进入上下文的推测。', trial: true
    });
    for (let turn = 1; turn <= 3; turn += 1) {
      mem.applyRecall({ sessionId: 's1', turn, ids: [id], usedIds: [id], tokens: 100 });
    }
    assert.equal(mem.getNode(id).status, 'active', '真正被注入 3 次应晋升');
    assert.equal(Number(mem.getNode(id).inject_count), 3);
  } finally { done(); }
});

test('3) 缺省 usedIds 与旧行为等价（向后兼容）', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '旧调用兼容', body: '正文。', trial: true
    });
    mem.applyRecall({ sessionId: 's1', turn: 1, ids: [id], tokens: 100 });
    assert.equal(Number(mem.getNode(id).inject_count), 1, '不传 usedIds 时仍等于 ids');
  } finally { done(); }
});

test('4) wrong 反馈淘汰 provisional 条目', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '被否定的猜测',
      body: '错误归纳内容。', trial: true
    });
    mem.applyFeedback([id], 'wrong', '', 's1');
    const node = mem.getNode(id);
    assert.equal(node.status, 'archived', '试用条目收到 wrong 应归档');
    assert.ok(node.valid_to != null, '归档应写 valid_to');
    // 归档后不再出现在动态召回
    assert.equal(mem.searchNodes('被否定的猜测', { limit: 5 }).length, 0);
  } finally { done(); }
});

test('5) 长期过期且未被使用的 provisional 被归档', () => {
  const { mem, done } = makeMem();
  try {
    const old = Date.now() - 400 * DAY;
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '过期试用条目',
      body: '很旧的归纳内容。', trial: true
    });
    // 低稳定性 + 低置信度才能让 retention 跌破 0.12；高 stability 的条目按
    // 遗忘曲线本就不该归档（设计如此），这里只验证 provisional 进入候选集。
    mem.run(
      'UPDATE node SET created_at=?, updated_at=?, last_verified_at=?, stability=1, confidence=0.05 WHERE id=?',
      old, old, old, id
    );
    mem.maintain({});
    const node = mem.getNode(id);
    assert.equal(node.status, 'archived', '过期试用条目应归档，不永久占位');
    assert.ok(node.valid_to != null);
  } finally { done(); }
});

test('6) 新写入的试用条目不会被 maintain 误归档', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({
      kind: 'semantic', scope: 'global', title: '新鲜试用条目',
      body: '刚写的内容。', trial: true
    });
    mem.maintain({});
    assert.equal(mem.getNode(id).status, 'provisional', '新条目不应被归档');
  } finally { done(); }
});

test('7) 类型定义与归一化输出的新开关同步', () => {
  const dts = fs.readFileSync(path.join(import.meta.dirname, '../types/config.d.ts'), 'utf8');
  const cfg = normalizeConfig({
    recall: {
      epistemicLabel: { enabled: true, layers: ['base'], factConfidence: 0.85 },
      budgetEnvelope: { enabled: true, fixedOverheadBytes: 0 },
      injectBudget: { enabled: true, maxChars: 3000 },
      textOnlyBudget: { enabled: true, maxNodes: 2, maxChars: 800 },
      deltaInjection: { enabled: true, revisitNodes: 4, revisitChars: 600 }
    },
    consolidate: { provisional: { enabled: true, promoteAfterInjections: 3 } }
  });
  // 归一化输出里存在的所有新键，类型定义里必须声明
  const newKeys = [
    ...Object.keys(cfg.recall).filter((k) => [
      'epistemicLabel', 'budgetEnvelope', 'injectBudget', 'textOnlyBudget', 'deltaInjection'
    ].includes(k)),
    ...Object.keys(cfg.consolidate).filter((k) => k === 'provisional')
  ];
  assert.equal(newKeys.length, 6, '六个新开关都应被归一化输出');
  for (const key of newKeys) {
    assert.ok(dts.includes(`${key}?:`), `config.d.ts 缺少可选键 ${key}`);
  }
  // deltaInjection 内的 rehit 字段也要在类型里
  assert.ok(dts.includes('rehitNodes:'), 'config.d.ts 缺少 rehitNodes');
  assert.ok(dts.includes('rehitAfterTurns:'), 'config.d.ts 缺少 rehitAfterTurns');
});

test('8) textOnlyBudget 降级时三个预算口径一致', () => {
  const deep = { maxNodes: 12, maxChars: 4800, maxBytes: 4800 };
  const result = textOnlyRecallCfg(deep, 0, { enabled: true, maxNodes: 2, maxChars: 800 });
  assert.equal(result.maxNodes, 2);
  assert.equal(result.maxChars, 800);
  assert.equal(result.maxBytes, 800, 'maxBytes 不应残留 DEEP 的 4800');
  // 自定义 maxBytes 优先
  const custom = textOnlyRecallCfg(deep, 0, { enabled: true, maxNodes: 2, maxChars: 800, maxBytes: 2000 });
  assert.equal(custom.maxBytes, 2000);
  // 宿主接口不可用（-1）或工具非空时不降级
  assert.equal(textOnlyRecallCfg(deep, -1, { enabled: true, maxNodes: 2, maxChars: 800 }), deep);
  assert.equal(textOnlyRecallCfg(deep, 3, { enabled: true, maxNodes: 2, maxChars: 800 }), deep);
});
