import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { scoreNode, usageOf } from '../lib/scoring.js';
import { storeSummary } from '../lib/consolidate.js';
import { briefing, epistemicStatusOf, recall, textOnlyRecallCfg } from '../lib/recall.js';
import { byteLength } from '../lib/text.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const noop = { debug() {}, info() {}, warn() {}, error() {} };

// 2026-11-15 实机误抽样本（node #139，已归档）：consolidation 把第 2 轮的一次性
// 指令「那再测试一遍，用最低的token消耗回复我」归纳成了全局常备偏好。原样固化。
const LIVE_139_TITLE = '低 token 回复';
const LIVE_139_BODY = '用户要求测试复测时用最低 token 消耗回复，偏好精简输出、减少无必要工具调用与常驻开销。';
const LIVE_139_RECORD = '用户: 那再测试一遍，用最低的token消耗回复我 助手: 复测结果一致，本次仅 1 次工具调用。';
const STANDING_BODY = '用户偏好简洁回复，避免冗长解释与重复确认。';

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'opt097-'));
  const mem = new Memory(
    normalizeConfig({ dbPath: path.join(dir, 'memory.db'), dedupe: { enabled: false }, events: { retentionDays: 0 }, ...extra }),
    noop
  );
  return {
    mem,
    dir,
    done: () => {
      try { mem.close?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

function standing(mem, title = LIVE_139_TITLE, body = STANDING_BODY) {
  return mem.upsertNode({ kind: 'policy', scope: 'global', category: 'preference', title, body, revive: true });
}

test('P1 使用强化读真实注入信号：inject_count 进排序且召回行携带该列', () => {
  const { mem, done } = makeMem();
  try {
    assert.ok(usageOf({ use_count: 0, inject_count: 6 }, 1) > usageOf({ use_count: 0, inject_count: 0 }, 1));
    const cold = scoreNode({ title: 'x', body: 'y', use_count: 0, inject_count: 0 }, { bm25: 4, coverage: 1 });
    const warm = scoreNode({ title: 'x', body: 'y', use_count: 0, inject_count: 6 }, { bm25: 4, coverage: 1 });
    assert.ok(warm.parts.usage > cold.parts.usage);
    assert.ok(warm.score > cold.score);
    const { id } = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '注入信号样本', body: '正文内容甲乙丙丁。' });
    mem.markUsed([id]);
    const hit = mem.searchNodes('注入信号样本', { limit: 4 })[0];
    assert.equal(Number(hit.inject_count), 1);
  } finally {
    done();
  }
});

test('P2 每日整理去重桶含 category：跨类别同文不再合并', () => {
  const { mem, done } = makeMem({ dedupe: { enabled: true } });
  try {
    mem.upsertNode({ kind: 'semantic', scope: 'global', category: 'preference', title: '同一句话甲', body: '完全相同的正文内容。', reconcile: false });
    mem.upsertNode({ kind: 'semantic', scope: 'global', category: 'env', title: '同一句话乙', body: '完全相同的正文内容。', reconcile: false });
    const result = mem.dedupeNodes({ limit: 50 });
    assert.equal(result.merged, 0);
  } finally {
    done();
  }
});

test('P2 同类别真重复仍会合并（收紧不误伤）', () => {
  const { mem, done } = makeMem({ dedupe: { enabled: true } });
  try {
    // reconcile:false 绕过插入期合并，确保库里真的存在两行，交给每日整理去重。
    mem.upsertNode({ kind: 'semantic', scope: 'global', category: 'env', title: '同一句话甲', body: '完全相同的正文内容。', reconcile: false });
    mem.upsertNode({ kind: 'semantic', scope: 'global', category: 'env', title: '同一句话乙', body: '完全相同的正文内容。', reconcile: false });
    const result = mem.dedupeNodes({ limit: 50 });
    assert.ok(result.merged >= 1);
  } finally {
    done();
  }
});

test('P2 强标题弱正文判据加覆盖度闸：实机 #139 _pair 不再并入常备节点', () => {
  const { mem, done } = makeMem();
  try {
    const base = standing(mem, '低 token 回复约定');
    const written = mem.upsertNode({ kind: 'policy', scope: 'global', category: 'preference', title: LIVE_139_TITLE, body: LIVE_139_BODY });
    assert.equal(written.created, true);
    assert.equal(written.merged, false);
    assert.equal(mem.getNode(base.id).body, STANDING_BODY);
  } finally {
    done();
  }
});

test('P2 归档复活清 valid_to：useful 反馈后节点重新可召回', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '复活样本记忆', body: '正文内容戊己庚辛。' });
    mem.forget({ id, mode: 'archive' });
    assert.equal(mem.getNode(id).status, 'archived');
    assert.equal(mem.searchNodes('复活样本记忆', { limit: 4 }).length, 0);
    mem.applyFeedback([id], 'useful', '确认仍有价值', 's-test');
    const node = mem.getNode(id);
    assert.equal(node.status, 'active');
    assert.equal(node.valid_to, null);
    assert.equal(mem.searchNodes('复活样本记忆', { limit: 4 }).length, 1);
  } finally {
    done();
  }
});

test('P2 storeSummary 低重合条目降置信并打 low-overlap / hypothesis', () => {
  const { mem, done } = makeMem();
  try {
    const stored = storeSummary(
      mem,
      { facts: [], preferences: [{ title: '凭空偏好', body: '与原始记录毫无关系的归纳内容 xyz。' }], workflows: [], toolNotes: [] },
      { sessionId: 's-lo', project: 'p', records: ['用户: 今天天气如何 助手: 晴。'] }
    );
    assert.equal(stored.written, 1);
    assert.equal(stored.lowOverlap, 1);
    const node = mem.searchNodes('凭空偏好', { limit: 4 })[0];
    assert.ok(String(node.tags).includes('low-overlap'));
    assert.equal(Number(node.confidence), 0.55);
    assert.equal(epistemicStatusOf(node), 'hypothesis');
  } finally {
    done();
  }
});

test('P2 storeSummary replaces 只取代 active 目标，归档目标被忽略', () => {
  const { mem, done } = makeMem();
  try {
    const live = standing(mem, '旧约定标题', '旧约定正文。');
    const dead = standing(mem, '已归档约定', '已归档正文。');
    mem.forget({ id: dead.id, mode: 'archive' });
    const stored = storeSummary(
      mem,
      {
        facts: [],
        preferences: [
          { title: '新约定标题', body: '新约定正文。', replaces: live.id },
          { title: '另一新约定', body: '另一新约定正文。', replaces: dead.id }
        ],
        workflows: [],
        toolNotes: []
      },
      { sessionId: 's-rep', project: 'p', records: ['用户: 新约定正文。 新约定正文。 另一新约定正文。'] }
    );
    assert.equal(stored.superseded, 1);
    assert.equal(mem.getNode(live.id).status, 'superseded');
    assert.equal(mem.getNode(dead.id).status, 'archived');
  } finally {
    done();
  }
});

test('P2 recall 双硬闸：字符与字节都不超预算；固定开销超预算明确拒装', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({ kind: 'semantic', scope: 'global', title: '预算样本条目', body: '用户要求所有产出文件一律放在D盘指定目录，不要写入C盘系统目录，避免污染系统盘。' });
    const cfg = normalizeConfig({ recall: { maxNodes: 4, maxChars: 120, maxBytes: 600, spreadHops: 0 } });
    const result = recall({ mem, cfg, sessionId: 's-b', project: 'p', promptText: '预算样本条目', turn: 1 });
    assert.ok(result !== null);
    assert.ok(result.text.length <= 120);
    assert.ok(byteLength(result.text) <= 600);
    const envelope = normalizeConfig({
      recall: { maxChars: 200, maxBytes: 600, budgetEnvelope: { enabled: true, fixedOverheadBytes: 100000 } }
    });
    const refused = recall({ mem, cfg: envelope, sessionId: 's-b', project: 'p', promptText: '预算样本条目', turn: 1 });
    assert.ok(refused !== null);
    assert.equal(refused.fits, false);
    assert.deepEqual(refused.reasonCodes, ['fixed_overhead_exceeds_budget']);
    assert.deepEqual(refused.ids, []);
  } finally {
    done();
  }
});

test('P4 实机 #139 路径：试用期内不进常备简报与直查，但可被动态召回且标 hypothesis', () => {
  const { mem, done } = makeMem({ consolidate: { provisional: { enabled: true, promoteAfterInjections: 3 } } });
  try {
    const stored = storeSummary(
      mem,
      { facts: [], preferences: [{ title: LIVE_139_TITLE, body: LIVE_139_BODY }], workflows: [], toolNotes: [] },
      { sessionId: 's-139', project: 'p', records: [LIVE_139_RECORD] }
    );
    assert.equal(stored.written, 1);
    const node = mem.searchNodes(LIVE_139_TITLE, { limit: 4 })[0];
    assert.equal(node.status, 'provisional');
    assert.equal(epistemicStatusOf(node), 'hypothesis');
    assert.equal(mem.baseNodes('p', 8).length, 0);
    assert.equal(mem.staticLookup(LIVE_139_TITLE, { maxNodes: 2 }).length, 0);
    assert.equal(briefing({ mem, cfg: normalizeConfig({}), project: 'p' }), null);
  } finally {
    done();
  }
});

test('P4 晋升：注入满阈值或 useful 反馈才转 active', () => {
  const { mem, done } = makeMem({ consolidate: { provisional: { enabled: true, promoteAfterInjections: 3 } } });
  try {
    const a = mem.upsertNode({ kind: 'policy', scope: 'global', title: '试用晋升甲', body: '正文甲。', trial: true });
    mem.markUsed([a.id]);
    mem.markUsed([a.id]);
    assert.equal(mem.getNode(a.id).status, 'provisional');
    mem.markUsed([a.id]);
    assert.equal(mem.getNode(a.id).status, 'active');
    const b = mem.upsertNode({ kind: 'policy', scope: 'global', title: '试用晋升乙', body: '正文乙。', trial: true });
    mem.applyFeedback([b.id], 'useful', '用户确认', 's-p');
    assert.equal(mem.getNode(b.id).status, 'active');
    assert.equal(mem.getNode(b.id).valid_to, null);
  } finally {
    done();
  }
});

test('P4 试用条目不合并、不取代常备节点（同 hash 直接拦截）', () => {
  const { mem, done } = makeMem({ consolidate: { provisional: { enabled: true } } });
  try {
    const base = standing(mem);
    const blocked = mem.upsertNode({ kind: 'policy', scope: 'global', category: 'preference', title: LIVE_139_TITLE, body: LIVE_139_BODY, trial: true, supersedes: base.id });
    assert.equal(blocked.blocked, 'trial-existing');
    assert.equal(blocked.created, false);
    const node = mem.getNode(base.id);
    assert.equal(node.status, 'active');
    assert.equal(node.body, STANDING_BODY);
  } finally {
    done();
  }
});

test('P4 开关默认关闭：normalizeConfig 不产出键，storeSummary 仍写 active', () => {
  const plain = normalizeConfig({});
  assert.equal(plain.consolidate.provisional, undefined);
  assert.equal(plain.recall.textOnlyBudget, undefined);
  const { mem, done } = makeMem();
  try {
    storeSummary(
      mem,
      { facts: [], preferences: [{ title: LIVE_139_TITLE, body: LIVE_139_BODY }], workflows: [], toolNotes: [] },
      { sessionId: 's-off', project: 'p', records: [LIVE_139_RECORD] }
    );
    assert.equal(mem.searchNodes(LIVE_139_TITLE, { limit: 4 })[0].status, 'active');
  } finally {
    done();
  }
});

test('P5 墓碑：归档节点不被归纳重导入复活，显式 revive 才可复活', () => {
  const { mem, done } = makeMem();
  try {
    const { id } = standing(mem);
    mem.forget({ id, mode: 'archive' });
    const blocked = mem.upsertNode({ kind: 'policy', scope: 'global', category: 'preference', title: LIVE_139_TITLE, body: LIVE_139_BODY });
    assert.equal(blocked.blocked, 'tombstoned');
    assert.equal(mem.getNode(id).status, 'archived');
    const revived = mem.upsertNode({ kind: 'policy', scope: 'global', category: 'preference', title: LIVE_139_TITLE, body: LIVE_139_BODY, revive: true });
    assert.equal(revived.merged, true);
    assert.equal(mem.getNode(id).status, 'active');
  } finally {
    done();
  }
});

test('P5 PPR 扩散不经过墓碑节点：被归档的桥梁不能复活邻域', () => {
  const { mem, done } = makeMem();
  try {
    const a = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '扩散种子甲', body: '种子正文。' });
    const b = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '扩散桥梁乙', body: '桥梁正文。' });
    const c = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '扩散邻域丙', body: '邻域正文。' });
    mem.addEdge(a.id, b.id, 'co_recall', 0.9);
    mem.addEdge(b.id, c.id, 'co_recall', 0.9);
    mem.forget({ id: b.id, mode: 'archive' });
    const { activation } = mem.spreadActivation([{ id: a.id, score: 1 }], 2);
    assert.ok(activation.has(a.id));
    assert.equal(activation.has(c.id), false);
  } finally {
    done();
  }
});

test('P3 纯文本回合预算：工具集为空才降档，开关与信号缺一不可', () => {
  const base = { maxNodes: 4, maxChars: 1600 };
  const budget = { enabled: true, maxNodes: 2, maxChars: 800 };
  // 0.9.8：三个预算口径一起降，maxBytes 与 maxChars 同值（避免留下分档的大字节预算）
  assert.deepEqual(textOnlyRecallCfg(base, 0, budget), { maxNodes: 2, maxChars: 800, maxBytes: 800 });
  assert.equal(textOnlyRecallCfg(base, 5, budget), base);
  assert.equal(textOnlyRecallCfg(base, -1, budget), base);
  assert.equal(textOnlyRecallCfg(base, 0, { enabled: false }), base);
  assert.equal(textOnlyRecallCfg(base, 0, undefined), base);
  const shaped = normalizeConfig({ recall: { textOnlyBudget: { enabled: true, maxNodes: 2, maxChars: 800 } } });
  assert.deepEqual(shaped.recall.textOnlyBudget, { enabled: true, maxNodes: 2, maxChars: 800 });
});
