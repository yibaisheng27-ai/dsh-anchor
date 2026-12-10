import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, CATEGORIES, CATEGORY_LABEL, TTL_DAYS } from '../lib/categories.js';

// 2026-12-09 分类细分：note 里 100% 是轮次切片、project 里混着决策与通用知识，
// 拆出 digest / decision / knowledge 三类。这些用例锁住判据，防止再宽回去。

test('三类新增分类都在 CATEGORIES / LABEL / TTL 里齐备', () => {
  for (const c of ['digest', 'decision', 'knowledge']) {
    assert.ok(CATEGORIES.includes(c), c + ' 应在 CATEGORIES');
    assert.ok(CATEGORY_LABEL[c], c + ' 应有中文标签');
    assert.equal(typeof TTL_DAYS[c], 'number', c + ' 应有 TTL');
  }
  assert.equal(TTL_DAYS.digest, 7, '切片是短期原料');
  assert.equal(TTL_DAYS.decision, 0, '拍板结论不过期');
});

test('会话轮次切片归 digest，不再占 note', () => {
  assert.equal(classify({ kind: 'episodic', scope: 'session', title: '第 5 轮：记忆库注入还在塞切片吗' }), 'digest');
  assert.equal(classify({ kind: 'episodic', scope: 'session', title: '会话快照 · 压缩于第 11 轮' }), 'digest');
});

test('拍板结论归 decision', () => {
  assert.equal(
    classify({ kind: 'semantic', scope: 'global', title: '黑潮之下：6377 拍板改成 6412', body: '以后统一用 6412' }),
    'decision'
  );
  assert.equal(
    classify({ kind: 'semantic', scope: 'global', title: '备份纪律', body: '验证通过即删旧备份，以后只留一份' }),
    'decision'
  );
});

test('事故复盘里的「结论：」不算拍板（#45 曾误判）', () => {
  const c = classify({
    kind: 'semantic',
    scope: 'project',
    title: '事故教训：目录联接搞坏 EAC 隔离环境',
    body: 'EAC 启动时核对真实位置，判定损坏，清空了整棵树。结论：dpx 隔离环境不支持跨盘 junction。'
  });
  assert.notEqual(c, 'decision', '带结论词但属于事故复盘');
  // 顺带锁住 env 判据收窄：短句里出现「目录」不该再一律判成环境事实。
  // 这类"语义版事故教训"目前落在 knowledge——分类还缺一个 lesson，记录在案，本轮不加。
  assert.notEqual(c, 'env', '「目录」二字不该把事故复盘判成环境事实');
});

test('「目录」不再是环境事实的单独判据', () => {
  assert.notEqual(
    classify({ kind: 'semantic', scope: 'project', title: '输出目录约定', body: '报告统一写到工作区下的子目录里' }),
    'env'
  );
  assert.equal(
    classify({ kind: 'semantic', scope: 'global', title: 'Mythpen 安装位置', body: '装在哪：D 盘妙笔目录' }),
    'env',
    '「安装位置 / 装在哪」仍应判环境'
  );
});

test('没有项目实体的语义知识归 knowledge', () => {
  assert.equal(
    classify({ kind: 'semantic', scope: 'global', title: 'FTS5 的 bm25 是负数且无上界', body: '需要压到 0~1' }),
    'knowledge'
  );
});

test('带项目/本机实体的语义事实仍归 project', () => {
  assert.equal(
    classify({ kind: 'semantic', scope: 'global', title: 'Mythpen 项目库位置', body: '数据在 user 目录下的 mythpen 子目录里' }),
    'project'
  );
});

test('policy 仍是 preference、procedural 仍是 recipe（细分不动这两条老规则）', () => {
  assert.equal(classify({ kind: 'policy', scope: 'global', title: '先给结论', body: '' }), 'preference');
  assert.equal(classify({ kind: 'procedural', scope: 'project', title: '导出简报流程', body: '' }), 'recipe');
});
