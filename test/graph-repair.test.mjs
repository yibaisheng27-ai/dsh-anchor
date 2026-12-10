/**
 * 图边质量回归：
 *  1) 写入时没带 related 的节点在维护后应补上语义边（scopeKey 驼峰映射）
 *  2) co_recall 共现边在扩散中降权，不能靠反复共召回伪装成概念关联
 *  3) 开关可关闭，且不会跨会话乱连
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PROJECT = 'D:/Work/Demo';
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'graphfix-'));
  const mem = new Memory(normalizeConfig({
    dbPath: path.join(dir, 'memory.db'),
    dedupe: { enabled: false },
    events: { retentionDays: 0 },
    ...extra
  }), noop);
  return { mem, done: () => {
    try { mem.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  } };
}

const BODY = '部署脚本统一放在 bin 目录，运行时用绝对路径调用，避免在不同工作目录里找不到文件。';

test('孤立节点在维护后补上 related 边（scope_key → scopeKey 映射正确）', () => {
  const { mem, done } = makeMem();
  try {
    const a = mem.upsertNode({ kind: 'semantic', scope: 'project', scopeKey: PROJECT, title: '部署脚本放在 bin 目录', body: BODY });
    const b = mem.upsertNode({ kind: 'semantic', scope: 'project', scopeKey: PROJECT, title: '脚本路径要用绝对路径', body: BODY });
    const iso = () => mem.db.prepare(`SELECT COUNT(*) c FROM node n WHERE n.status='active' AND NOT EXISTS(SELECT 1 FROM edge e WHERE e.src=n.id OR e.dst=n.id)`).get().c;
    assert.equal(iso(), 2, '两个节点写入时都没有边');
    const result = mem.maintain({ force: true });
    assert.ok(result.graph >= 1, '维护应报告补边数');
    assert.ok(iso() < 2, '维护后不应还是全孤立');
    const edge = mem.get('SELECT * FROM edge WHERE rel=? AND ((src=? AND dst=?) OR (src=? AND dst=?))', 'related', a.id, b.id, b.id, a.id);
    assert.ok(edge, '两个近邻之间应建立 related 边');
  } finally {
    done();
  }
});

test('graphRepair.enabled=false 时一条边都不补', () => {
  const { mem, done } = makeMem({ recall: { graphRepair: { enabled: false } } });
  try {
    mem.upsertNode({ kind: 'semantic', scope: 'project', scopeKey: PROJECT, title: '部署脚本放在 bin 目录', body: BODY });
    mem.upsertNode({ kind: 'semantic', scope: 'project', scopeKey: PROJECT, title: '脚本路径要用绝对路径', body: BODY });
    const result = mem.maintain({ force: true });
    assert.equal(result.graph, 0);
    assert.equal(mem.db.prepare('SELECT COUNT(*) c FROM edge').get().c, 0);
  } finally {
    done();
  }
});

test('不同会话的同名节点不会被当成近邻乱连', () => {
  const { mem, done } = makeMem();
  try {
    mem.ensureSession('s1', PROJECT);
    mem.ensureSession('s2', PROJECT);
    const a = mem.upsertNode({ kind: 'episodic', scope: 'session', scopeKey: 's1', title: '会话一：部署脚本放在 bin', body: BODY });
    const b = mem.upsertNode({ kind: 'episodic', scope: 'session', scopeKey: 's2', title: '会话二：部署脚本放在 bin', body: BODY });
    const near = mem.findNear({ id: a.id, kind: 'episodic', scope: 'session', scopeKey: 's1', title: '会话一：部署脚本放在 bin', body: BODY, minSimilarity: 0.05 }, 5);
    assert.ok(!near.some((n) => Number(n.id) === Number(b.id)), '跨会话不应成为近邻');
  } finally {
    done();
  }
});

test('PPR 扩散中 co_recall 边权重被压低，related 边占主导', () => {
  const { mem, done } = makeMem();
  try {
    const seed = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '种子记忆', body: '这是查询命中的种子。' });
    const byRecall = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '共现邻居', body: '只是经常被一起召回。' });
    const byRelated = mem.upsertNode({ kind: 'semantic', scope: 'global', title: '语义邻居', body: '和种子讲同一件事。' });
    mem.addEdge(seed.id, byRecall.id, 'co_recall', 0.45);
    mem.addEdge(seed.id, byRelated.id, 'related', 0.45);

    const { activation } = mem.spreadActivation([{ id: seed.id, score: 1 }], 2);
    const recallEnergy = activation.get(Number(byRecall.id)) ?? 0;
    const relatedEnergy = activation.get(Number(byRelated.id)) ?? 0;
    assert.ok(relatedEnergy > recallEnergy, `related(${relatedEnergy}) 应高于 co_recall(${recallEnergy})`);
  } finally {
    done();
  }
});
