/**
 * 2026-11-20 召回修复的回归测试。
 *
 * 三个已修缺陷：
 *   P1 ASCII 标识符只能整词命中 —— ops 查不到 ops_bash
 *   P2 会话级记忆跨会话不可见 —— 换会话就失忆
 *   P3 project 键按路径字面比较 —— 大小写/斜杠/子目录都会失忆
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory, ftsTerm, normalizeScopeKey, sameProjectKey } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'recallscope-'));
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

const OPT = (project, sessionId = 'probe') => ({ project, sessionId, agentKey: '' });

// ------------------------------------------------------------------ P1 前缀

test('P1 ftsTerm：中文走精确短语，ASCII 长词才加前缀通配', () => {
  assert.equal(ftsTerm('ops'), 'ops*');
  assert.equal(ftsTerm('agents'), 'agents*');
  assert.equal(ftsTerm('记忆'), '"记忆"');
  assert.equal(ftsTerm('ai'), '"ai"', '短词不加通配，避免噪声');
  assert.equal(ftsTerm('a"b'), '"ab"', '引号必须剔除，否则会破坏 MATCH 语法');
  assert.equal(ftsTerm(''), '""');
});

test('P1 ASCII 前缀能召回标识符，中文 bigram 行为不变', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({
      kind: 'tool', scope: 'project', scopeKey: 'D:/Work/Demo',
      title: '工具 ops_bash 经验', body: 'ops_bash 跑的是 Bash 而不是 PowerShell。'
    });
    mem.upsertNode({
      kind: 'semantic', scope: 'project', scopeKey: 'D:/Work/Demo',
      title: '记忆库检索配置', body: '召回窗口按 limit 三倍预取。'
    });

    const byPrefix = mem.searchNodes('ops', { limit: 5, ...OPT('D:/Work/Demo') });
    assert.ok(byPrefix.some((n) => n.title.includes('ops_bash')), 'ops 应前缀命中 ops_bash');

    const byShortPrefix = mem.searchNodes('agen', { limit: 5, ...OPT('D:/Work/Demo') });
    assert.equal(byShortPrefix.length, 0, '库里没有 agents 相关节点，不应误命中');

    const byCjk = mem.searchNodes('检索', { limit: 5, ...OPT('D:/Work/Demo') });
    assert.ok(byCjk.some((n) => n.title.includes('检索')), '中文 bigram 匹配不受影响');
  } finally {
    done();
  }
});

test('P1 前缀通配不会把无关节点带进来', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({ kind: 'tool', scope: 'global', title: '工具 read 经验', body: 'read 读文件。' });
    const hits = mem.searchNodes('zzz', { limit: 5, ...OPT('D:/Work/Demo') });
    assert.equal(hits.length, 0);
  } finally {
    done();
  }
});

// ------------------------------------------------------------------ P3 路径

test('P3 作用域键规范化：大小写、斜杠、尾斜杠视为同一个', () => {
  assert.equal(normalizeScopeKey('D:\\Work\\Demo\\'), 'd:/work/demo');
  assert.ok(sameProjectKey('D:/Work/Demo', 'd:\\work\\demo\\'));
  assert.ok(sameProjectKey('D:/Work/Demo', 'D:/Work/Demo/sub'));
  assert.ok(sameProjectKey('D:/Work/Demo/sub', 'D:/Work/Demo'));
});

test('P3 不相干的路径、根路径、空键都不算同项目', () => {
  assert.ok(!sameProjectKey('D:/Work/Demo', 'D:/Work/Other'));
  assert.ok(!sameProjectKey('C:/', 'C:/Users/me/project'), '盘根不能当所有路径的祖先');
  assert.ok(!sameProjectKey('', 'D:/x/y/z'));
  assert.ok(!sameProjectKey('D:/a/b', ''), '空 project 不应放行所有项目记忆');
});

test('P3 路径写法差异不再导致项目记忆失忆', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({
      kind: 'semantic', scope: 'project', scopeKey: 'D:\\Work\\Demo',
      title: '部署脚本放 bin 目录', body: '部署脚本统一放在 bin 下面。'
    });
    const same = mem.searchNodes('部署', { limit: 5, ...OPT('d:/work/demo/') });
    assert.equal(same.length, 1, '大小写与斜杠差异应视为同一工作区');

    const sub = mem.searchNodes('部署', { limit: 5, ...OPT('D:/Work/Demo/packages/app') });
    assert.equal(sub.length, 1, '子目录应继承父工作区的记忆');

    const other = mem.searchNodes('部署', { limit: 5, ...OPT('D:/Work/Other') });
    assert.equal(other.length, 0, '别的工作区不能读到');
  } finally {
    done();
  }
});

// ------------------------------------------------------------------ P2 会话

test('P2 同一工作区的历史会话记忆可被新会话召回', () => {
  const { mem, done } = makeMem();
  try {
    mem.ensureSession('sess-old', 'D:/Work/Demo');
    const { id } = mem.upsertNode({
      kind: 'episodic', scope: 'session', scopeKey: 'sess-old',
      title: '第 3 轮：确认部署位置', body: '用户要求部署脚本统一放在 bin 目录下。'
    });
    const node = mem.getNode(id);

    assert.ok(mem.readable(node, OPT('D:/Work/Demo', 'sess-new')), '同项目新会话应可读');
    assert.ok(mem.readable(node, OPT('D:/Work/Demo', 'sess-old')), '原会话当然可读');
    assert.ok(!mem.readable(node, OPT('D:/Work/Other', 'sess-new')), '别的工作区不能读');
    assert.ok(!mem.readable(node, OPT('', 'sess-new')), '没有项目上下文时不放行');
  } finally {
    done();
  }
});

test('P2 sessionFallback=false 时回到旧语义（只有本会话可读）', () => {
  const { mem, done } = makeMem({ recall: { sessionFallback: false } });
  try {
    mem.ensureSession('sess-old', 'D:/Work/Demo');
    const { id } = mem.upsertNode({
      kind: 'episodic', scope: 'session', scopeKey: 'sess-old',
      title: '第 4 轮：聊了缓存', body: '缓存命中率的口径按字节算。'
    });
    const node = mem.getNode(id);
    assert.ok(mem.readable(node, OPT('D:/Work/Demo', 'sess-old')));
    assert.ok(!mem.readable(node, OPT('D:/Work/Demo', 'sess-new')), '开关关闭后新会话读不到');
  } finally {
    done();
  }
});

test('P2 会话项目缓存不会读到过期值', () => {
  const { mem, done } = makeMem();
  try {
    mem.ensureSession('sess-x', 'D:/Work/Aaa');
    assert.equal(mem.sessionProjectOf('sess-x'), 'D:/Work/Aaa');
    mem.setSession('sess-x', { project: 'D:/Work/Bbb' });
    assert.equal(mem.sessionProjectOf('sess-x'), 'D:/Work/Bbb', '改过 project 后缓存必须失效');
  } finally {
    done();
  }
});

// ------------------------------------------------------------------ 预取窗口

test('预取窗口比 limit 宽：大量不可见节点在前也不会挤掉本项目的记忆', () => {
  const { mem, done } = makeMem();
  try {
    for (let i = 0; i < 50; i += 1) {
      mem.ensureSession(`sess-noise-${i}`, 'D:/Work/Elsewhere');
      mem.upsertNode({
        kind: 'episodic', scope: 'session', scopeKey: `sess-noise-${i}`,
        title: `第 ${i} 轮：部署细节 ${i}`, body: `别的项目在聊部署细节第 ${i} 条，和本项目无关。`
      });
    }
    mem.upsertNode({
      kind: 'semantic', scope: 'project', scopeKey: 'D:/Work/Demo',
      title: '部署细节：本项目用 docker compose', body: '本项目部署用 docker compose，端口 8080。'
    });
    const hits = mem.searchNodes('部署细节', { limit: 8, ...OPT('D:/Work/Demo') });
    assert.ok(hits.length >= 1, '本项目记忆不能被前面的不可见节点挤掉');
    assert.ok(hits.every((n) => mem.readable(n, OPT('D:/Work/Demo'))), '返回的必须是可见节点');
  } finally {
    done();
  }
});
