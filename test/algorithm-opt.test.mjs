/**
 * 三项检索算法优化的回归：
 *  1) 查询意图分层：精确查询重 text，泛问重 importance
 *  2) IDF 加权覆盖率：罕见词命中 > 常见词命中
 *  3) 动态分层预算：空层的份额让给有货的层
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { recall } from '../lib/recall.js';
import {
  buildIdf, weightedCoverage, coverage, classifyQuery
} from '../lib/text.js';
import {
  DEFAULT_WEIGHTS, weightsForIntent, scoreNode
} from '../lib/scoring.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PROJECT = 'D:/Work/Demo';
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'algopt-'));
  const cfg = normalizeConfig({
    dbPath: path.join(dir, 'memory.db'),
    dedupe: { enabled: false },
    events: { retentionDays: 0 },
    ...extra
  });
  const mem = new Memory(cfg, noop);
  return { mem, cfg, done: () => {
    try { mem.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  } };
}

// ---------------------------------------------------------------- 意图分层

test('classifyQuery 区分专名/路径与泛问', () => {
  assert.equal(classifyQuery('mythpen 自签名证书'), 'exact');
  assert.equal(classifyQuery('D:/Work/Demo 路径'), 'exact');
  assert.equal(classifyQuery('ksubdomain.exe 报错'), 'exact');
  assert.equal(classifyQuery('工具失败怎么修'), 'broad');
  assert.equal(classifyQuery('记忆库是怎么工作的'), 'broad');
});

test('意图权重：精确查询 text 更高，泛问 importance 更高', () => {
  const exact = weightsForIntent('exact');
  const broad = weightsForIntent('broad');
  assert.ok(exact.text > broad.text, '精确查询应更重字面匹配');
  assert.ok(broad.importance > exact.importance, '泛问应更重重要性');
  assert.equal(DEFAULT_WEIGHTS.text, 0.58, '默认权重不被改动');
});

test('意图权重真的影响评分排序', () => {
  const literal = { title: 'mythpen 自签名证书', body: '短正文', confidence: 0.3, salience: 0.2 };
  const important = { title: '一些思考', body: '泛泛而谈', confidence: 0.95, salience: 0.9 };
  const opts = { bm25: 4, coverage: 0.5 };
  const exactGap = scoreNode(literal, { ...opts, weights: weightsForIntent('exact') }).score -
    scoreNode(important, { ...opts, weights: weightsForIntent('exact') }).score;
  const broadGap = scoreNode(literal, { ...opts, weights: weightsForIntent('broad') }).score -
    scoreNode(important, { ...opts, weights: weightsForIntent('broad') }).score;
  assert.ok(exactGap > broadGap, '精确查询应更偏向字面命中的条目');
});

// ---------------------------------------------------------------- 词权重

test('weightedCoverage：罕见词命中权重高于常见词', () => {
  const idf = buildIdf([
    ['工具', '记忆', '常见'],
    ['工具', '记忆', '常见'],
    ['工具', '记忆', '常见'],
    ['mythpen', '罕见词']
  ]);
  assert.ok(idf.mythpen > idf['工具'], '罕见词 idf 应更高');
  const query = ['mythpen', '工具'];
  const rareHit = weightedCoverage(query, ['mythpen'], idf);
  const commonHit = weightedCoverage(query, ['工具'], idf);
  assert.ok(rareHit > commonHit, '命中罕见词应得更高覆盖率');
  assert.equal(weightedCoverage(query, ['mythpen', '工具'], idf), coverage(query, ['mythpen', '工具']), '全命中时两者都是 1');
});

test('不传 idf 时 weightedCoverage 退化为普通 coverage', () => {
  const q = ['a', 'b', 'c'];
  assert.equal(weightedCoverage(q, ['a']), coverage(q, ['a']));
});

test('searchNodes 使用 IDF：罕见专名命中排在泛词命中前面', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({ kind: 'semantic', scope: 'global', title: '泛词命中', body: '工具 工具 工具 工具 记忆', category: 'note' });
    mem.upsertNode({ kind: 'semantic', scope: 'global', title: '专名命中', body: 'mythpen 自签名证书', category: 'note' });
    // 多灌几条含"工具"的文档，拉低它的 IDF
    for (let i = 0; i < 5; i += 1) {
      mem.upsertNode({ kind: 'semantic', scope: 'global', title: `工具笔记${i}`, body: '工具 记忆 常见', category: 'note' });
    }
    const hits = mem.searchNodes('mythpen 工具', { limit: 10, project: '', sessionId: 's', agentKey: '' });
    const rare = hits.find((h) => h.title === '专名命中');
    const common = hits.find((h) => h.title === '泛词命中');
    assert.ok(rare && common);
    assert.ok(rare.coverage > common.coverage, `罕见词覆盖 ${rare.coverage} 应高于泛词 ${common.coverage}`);
  } finally {
    done();
  }
});

// ---------------------------------------------------------------- 动态预算

test('动态分层预算：候选集中在 project 层时，不再浪费 base 的 30%', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const t = Date.now();
    for (let i = 0; i < 6; i += 1) {
      const { id } = mem.upsertNode({
        kind: 'episodic', scope: 'project', scopeKey: PROJECT,
        title: `最近的项目记录${i}`, body: '动态预算验证正文', category: 'note'
      });
      mem.run('UPDATE node SET created_at=?, updated_at=? WHERE id=?', t, t, id);
    }
    const dynamic = recall({ mem, cfg, ...{ sessionId: 's', project: PROJECT, agentKey: '', promptText: '动态预算验证正文', turn: 1 } });
    const fixedCfg = normalizeConfig({ dbPath: mem.cfg.dbPath, dedupe: { enabled: false }, events: { retentionDays: 0 }, recall: { dynamicBudget: false } });
    const fixed = recall({ mem, cfg: fixedCfg, sessionId: 's', project: PROJECT, agentKey: '', promptText: '动态预算验证正文', turn: 1 });
    assert.ok(dynamic && fixed);
    // 动态预算应装下更多同层条目（或至少不少）
    assert.ok(dynamic.ids.length >= fixed.ids.length, `动态 ${dynamic.ids.length} 应 >= 固定 ${fixed.ids.length}`);
  } finally {
    done();
  }
});

test('动态预算可关闭，关闭后与旧行为一致', () => {
  const { mem, cfg, done } = makeMem({ recall: { dynamicBudget: false } });
  try {
    assert.equal(cfg.recall.dynamicBudget, false);
    const r = recall({ mem, cfg, sessionId: 's', project: PROJECT, agentKey: '', promptText: '空库', turn: 1 });
    assert.equal(r, null);
  } finally {
    done();
  }
});
