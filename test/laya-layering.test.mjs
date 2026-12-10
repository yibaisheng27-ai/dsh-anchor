/**
 * 规则+模型分层回归：强信号走规则、兜底走模型、保护类跳过。
 * 数据依据：库内 133 条 active 节点中 105 条（79%）命中规则强信号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isDecisive, routeNode, shouldOverrideFallback, summarizeLayering, FALLBACK_CATEGORIES
} from '../lib/laya-layering.js';
import { classify } from '../lib/categories.js';

const node = (over = {}) => ({
  id: 1, kind: 'semantic', scope: 'project', title: '', body: '',
  category: 'note', tags: '[]', status: 'active', ...over
});

test('规则强信号：policy / tool / procedural kind', () => {
  assert.equal(isDecisive({ kind: 'policy' }), true);
  assert.equal(isDecisive({ kind: 'tool' }), true);
  assert.equal(isDecisive({ kind: 'procedural' }), true);
  assert.equal(isDecisive({ kind: 'semantic' }), false);
});

test('规则强信号：工具/流程 tag', () => {
  assert.equal(isDecisive({ tags: ['tool-error'] }), true);
  assert.equal(isDecisive({ tags: ['workflow'] }), true);
  assert.equal(isDecisive({ tags: ['random'] }), false);
});

test('规则强信号：环境模式（路径/版本/端口）', () => {
  assert.equal(isDecisive({ title: 'Python 3.11.9 在 C:\\tools' }), true);
  assert.equal(isDecisive({ body: '服务端口 8765' }), true);
  assert.equal(isDecisive({ title: '今天随便聊聊' }), false);
});

test('规则强信号：项目层 episodic', () => {
  assert.equal(isDecisive({ kind: 'episodic', scope: 'project' }), true);
  assert.equal(isDecisive({ kind: 'episodic', scope: 'session' }), false);
});

test('routeNode：强信号节点走 rule，返回 classify 结果', () => {
  const r = routeNode(node({ kind: 'policy', category: 'note' }));
  assert.equal(r.route, 'rule');
  assert.equal(r.category, classify({ kind: 'policy' }));
  assert.equal(r.category, 'preference');
});

test('routeNode：兜底节点走 model，候选只有 project/note', () => {
  const r = routeNode(node({ kind: 'semantic', title: '一段普通对话', body: '没有特别信息' }));
  assert.equal(r.route, 'model');
  assert.equal(r.needsModel, true);
  assert.deepEqual([...r.candidates], [...FALLBACK_CATEGORIES]);
});

test('routeNode：incident 与已整理节点跳过', () => {
  assert.equal(routeNode(node({ category: 'incident' })).route, 'skip');
  assert.equal(routeNode(node({ tags: '["laya-cat:env"]' })).route, 'skip');
  assert.equal(routeNode(node({ tags: '["laya-was:note"]' })).route, 'skip');
});

test('模型覆盖判定：只认 project/note 且高置信', () => {
  assert.equal(shouldOverrideFallback('note', { choice: 'project', probabilities: { project: 0.9 } }, 0.75), true);
  assert.equal(shouldOverrideFallback('note', { choice: 'project', probabilities: { project: 0.6 } }, 0.75), false);
  assert.equal(shouldOverrideFallback('note', { choice: 'env', probabilities: { env: 0.9 } }, 0.75), false, '模型不得输出规则外类别');
  assert.equal(shouldOverrideFallback('project', { choice: 'project', probabilities: { project: 0.9 } }, 0.75), false, '相同分类不覆盖');
});

test('分层统计：强信号与兜底比例', () => {
  const nodes = [
    node({ kind: 'policy' }),
    node({ kind: 'tool' }),
    node({ kind: 'episodic', scope: 'project' }),
    node({ kind: 'semantic', title: '普通对话' }),
    node({ category: 'incident' })
  ];
  const s = summarizeLayering(nodes);
  // 第 3 条是 episodic+project→incident，属弱语义规则，归 skip
  assert.equal(s.rule, 2);
  assert.equal(s.model, 1);
  assert.equal(s.skip, 2);
  assert.equal(s.total, 5);
});

test('DB 字符串 tags 必须解析：工具经验不被误判成 incident', () => {
  const n = node({
    kind: 'episodic', scope: 'project',
    tags: '["bailian_quota","tool-note","low-overlap"]',
    category: 'tool'
  });
  const r = routeNode(n);
  assert.equal(r.route, 'rule');
  assert.equal(r.category, 'tool', 'tool-note 标签必须优先于 episodic→incident');
});

test('分层决策与规则分类一致：强信号节点最终 category 由 classify 决定', () => {
  const cases = [
    { kind: 'policy', expect: 'preference' },
    { kind: 'tool', expect: 'tool' },
    { kind: 'procedural', expect: 'recipe' },
    { title: 'Python 3.11 路径 C:\\tools', expect: 'env' }
  ];
  for (const c of cases) {
    const r = routeNode(node(c));
    assert.equal(r.route, 'rule');
    assert.equal(r.category, c.expect);
  }
});

test('episodic→incident 是弱语义规则，不自动覆盖', () => {
  const r = routeNode(node({ kind: 'episodic', scope: 'project', title: '会话摘要：尝试装插件' }));
  assert.equal(r.route, 'skip');
  assert.equal(r.reason, 'incident-rule-not-authoritative');
});
