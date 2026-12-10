import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { normalizeConfig } from '../lib/config.js';
import { epistemicStatusOf, recall, renderLine } from '../lib/recall.js';
import { coverage, queryTokens, uniqueTokens } from '../lib/text.js';

const NOW = Date.now();
const PROJECT = 'D:/demo';

function makeNode(id, title, body, extra = {}) {
  return {
    id,
    kind: 'policy',
    scope: 'global',
    scope_key: '',
    category: 'preference',
    title,
    body,
    tags: '[]',
    confidence: 0.8,
    salience: 0.6,
    evidence: 2,
    stability: 365,
    polarity: 1,
    status: 'active',
    valid_to: null,
    source_ref: null,
    use_count: 0,
    inject_count: 0,
    created_at: NOW - 86400000,
    updated_at: NOW - 86400000,
    last_verified_at: NOW - 86400000,
    ...extra
  };
}

function makeMem(nodes) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return {
    searchNodes(query, options = {}) {
      const limit = options.limit ?? 40;
      const tokens = queryTokens(query);
      if (tokens.length === 0) return [];
      const hits = [];
      for (const node of nodes) {
        const docTokens = uniqueTokens(`${node.title} ${node.body} ${node.tags}`, 500);
        const covered = coverage(tokens, docTokens);
        if (covered === 0) continue;
        const overlap = tokens.filter((token) => docTokens.includes(token)).length;
        hits.push({ ...node, bm25: overlap * 2, rank: overlap * 2, coverage: covered });
      }
      hits.sort((a, b) => b.bm25 - a.bm25);
      return hits.slice(0, limit);
    },
    getNode(id) {
      return byId.get(Number(id));
    },
    readable() {
      return true;
    },
    spreadActivation(seeds) {
      const activation = new Map(seeds.map((s) => [s.id, s.score]));
      return { activation, seedIds: new Set(seeds.map((s) => s.id)) };
    },
    excerptForNode() {
      return null;
    },
    toolHints() {
      return [];
    }
  };
}

const factNode = makeNode(1, '偏好使用简体中文', '一律用简体中文回复，不要使用英文', {
  confidence: 0.95, epistemic: 'fact'
});
const inferredNode = makeNode(2, '推测用户偏好简洁', '根据历史推断用户偏好简短回答', {
  confidence: 0.95, epistemic: 'inference', scope: 'project', scope_key: PROJECT, category: 'project'
});
const mem = makeMem([factNode, inferredNode]);

function cfgWith(extra = {}) {
  return { recall: { maxNodes: 8, maxCandidates: 64, minScore: 0.05, excerpt: false, includeToolHints: false, ...extra } };
}

const base = { mem, project: PROJECT, sessionId: 's1', turn: 4, promptText: '中文回复' };

// ---------- 认识态判定 ----------

test('显式 fact → record，显式 inference → hypothesis', () => {
  assert.equal(epistemicStatusOf({ epistemic: 'fact' }), 'record');
  assert.equal(epistemicStatusOf({ epistemic: 'inference' }), 'hypothesis');
  assert.equal(epistemicStatusOf({ epistemic: 'hypothesis' }), 'hypothesis');
});

test('未声明时按置信度兜底，低置信度不冒充事实', () => {
  assert.equal(epistemicStatusOf({ confidence: 0.95 }), 'record');
  assert.equal(epistemicStatusOf({ confidence: 0.6 }), 'hypothesis');
});

test('source_ref 标记为 summary/generated 时判为推测', () => {
  assert.equal(epistemicStatusOf({ confidence: 0.99, source_ref: 'summary' }), 'hypothesis');
  assert.equal(epistemicStatusOf({ confidence: 0.99, source_ref: 'generated' }), 'hypothesis');
});

// ---------- renderLine 等价性 ----------

test('renderLine 不传认识态参数时输出与改动前一致', () => {
  assert.equal(
    renderLine(factNode, 240),
    '- [基础·偏好] 偏好使用简体中文 — 一律用简体中文回复，不要使用英文'
  );
});

test('renderLine 传认识态时标签插入位置正确', () => {
  assert.ok(renderLine(factNode, 240, 'record').startsWith('- [基础·偏好|record]'));
  assert.ok(renderLine(inferredNode, 240, 'hypothesis').startsWith('- [项目·项目|hypothesis]'));
});

// ---------- 配置层：开关默认关 + 未提供时键不出现 ----------

test('normalizeConfig 默认不产生三个新键（等价性）', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.recall.epistemicLabel, undefined);
  assert.equal(cfg.recall.budgetEnvelope, undefined);
});

test('开关可显式开启，且默认值正确', () => {
  const cfg = normalizeConfig({ recall: { epistemicLabel: { enabled: true }, budgetEnvelope: true } });
  assert.equal(cfg.recall.epistemicLabel.enabled, true);
  assert.deepEqual(cfg.recall.epistemicLabel.layers, ['base']);
  assert.equal(cfg.recall.epistemicLabel.factConfidence, 0.85);
  assert.equal(cfg.recall.budgetEnvelope.enabled, true);
});

test('设 enabled:false 即一行回滚', () => {
  const cfg = normalizeConfig({ recall: { epistemicLabel: { enabled: false } } });
  assert.equal(cfg.recall.epistemicLabel.enabled, false);
});

// ---------- recall 行为 ----------

test('默认关：返回结构不含 fits/measurement/reasonCodes，文本无认识态标签', () => {
  const result = recall({ ...base, cfg: cfgWith() });
  assert.ok(result !== null);
  assert.equal(result.fits, undefined);
  assert.equal(result.measurement, undefined);
  assert.equal(result.reasonCodes, undefined);
  assert.equal(result.text.includes('|record'), false);
  assert.equal(result.text.includes('|hypothesis'), false);
});

test('开启认识态标签：只给 L1(base) 打标，L2/L3 不打', () => {
  const cfg = cfgWith({ epistemicLabel: { enabled: true, layers: ['base'] } });
  const result = recall({ ...base, cfg, promptText: '中文回复 推测用户偏好简洁' });
  assert.ok(result !== null);
  assert.ok(result.text.includes('|record'), 'L1 事实条目应有 record 标签');
  assert.equal(result.text.includes('|hypothesis'), false, 'L2 不应打标');
});

test('开启认识态标签：显式 inference 的 L1 节点标为 hypothesis', () => {
  const inferredGlobal = makeNode(3, '推测的偏好', '模型推断内容', { epistemic: 'inference', confidence: 0.95 });
  const localMem = makeMem([inferredGlobal]);
  const result = recall({ ...base, mem: localMem, cfg: cfgWith({ epistemicLabel: { enabled: true } }), promptText: '推测的偏好' });
  assert.ok(result !== null);
  assert.ok(result.text.includes('|hypothesis'));
});

test('开启 budgetEnvelope：正常路径返回 fits=true 且诚实标注估算', () => {
  const cfg = cfgWith({ budgetEnvelope: { enabled: true } });
  const result = recall({ ...base, cfg });
  assert.ok(result !== null);
  assert.equal(result.fits, true);
  assert.equal(result.measurement, 'estimated');
  assert.equal(result.tokenMeasurement.accurate, false);
  assert.deepEqual(result.reasonCodes, []);
});

test('开启 budgetEnvelope：固定开销超预算时明确拒绝，不静默截断', () => {
  // maxBytes 有 320 字节硬地板，提示头仅 153 字节；用声明的已占用固定开销
  // 模拟「工具定义 + 历史已把上下文占满」的真实场景。
  const cfg = cfgWith({ budgetEnvelope: { enabled: true, fixedOverheadBytes: 5000 } });
  const result = recall({ ...base, cfg });
  assert.ok(result !== null);
  assert.equal(result.fits, false);
  assert.deepEqual(result.ids, []);
  assert.equal(result.tokens, 0);
  assert.deepEqual(result.reasonCodes, ['fixed_overhead_exceeds_budget']);
  assert.equal(result.measurement, 'estimated');
  assert.ok(result.text.includes('固定开销已超预算'));
});

test('budgetEnvelope 关闭时：即使声明了超预算开销也走原有静默截断路径', () => {
  const cfg = cfgWith({ budgetEnvelope: { enabled: false, fixedOverheadBytes: 5000 } });
  const result = recall({ ...base, cfg });
  if (result !== null) {
    assert.equal(result.fits, undefined);
    assert.equal(result.text.includes('固定开销已超预算'), false);
  }
});

// ---------- 来源优先判定（依据本机真实写入字段，不新增设定） ----------

test('用户明确陈述的偏好：policy + user-preference 即判 record，不受低置信度影响', () => {
  // capture.js 真实写入值：confidence 0.78 / 0.64，低于 0.85 兜底阈值
  assert.equal(epistemicStatusOf({
    kind: 'policy', tags: ['user-preference'], confidence: 0.64, source_ref: null
  }), 'record');
  assert.equal(epistemicStatusOf({
    kind: 'policy', tags: '["user-preference"]', confidence: 0.78, source_ref: null
  }), 'record');
});

test('会话情景与快照：带 #轮次 引用可回查，但正文属归纳生成，判 hypothesis', () => {
  // snapshot.js / hooks.js 真实写入值：confidence 0.9，高于兜底阈值
  assert.equal(epistemicStatusOf({
    kind: 'episodic', tags: ['snapshot'], confidence: 0.9, source_ref: 's1#12'
  }), 'hypothesis');
  assert.equal(epistemicStatusOf({
    kind: 'episodic', tags: [], confidence: 0.9, source_ref: 's1#3'
  }), 'hypothesis');
});

test('低重合度归纳条目一律按推测处理，即使置信度很高', () => {
  // consolidate.js 真实写入的 low-overlap 标签
  assert.equal(epistemicStatusOf({
    kind: 'semantic', tags: ['low-overlap'], confidence: 0.99, source_ref: null
  }), 'hypothesis');
});

test('显式声明优先级高于任何来源信号', () => {
  assert.equal(epistemicStatusOf({
    epistemic: 'fact', kind: 'episodic', tags: ['low-overlap'], confidence: 0.2, source_ref: 's1#9'
  }), 'record');
  assert.equal(epistemicStatusOf({
    epistemic: 'inference', kind: 'policy', tags: ['user-preference'], confidence: 0.99, source_ref: null
  }), 'hypothesis');
});

test('source_ref 归纳标记兼容大小写与首尾空格', () => {
  assert.equal(epistemicStatusOf({ confidence: 0.99, source_ref: ' SUMMARY ' }), 'hypothesis');
  assert.equal(epistemicStatusOf({ confidence: 0.99, source_ref: 'Generated' }), 'hypothesis');
});

test('无来源信号时仍按置信度兜底（等价性不被破坏）', () => {
  assert.equal(epistemicStatusOf({ kind: 'semantic', tags: [], confidence: 0.95, source_ref: null }), 'record');
  assert.equal(epistemicStatusOf({ kind: 'semantic', tags: [], confidence: 0.6, source_ref: null }), 'hypothesis');
});

test('端到端：真实写入字段的节点在 L1 得到正确标签，L2 不打标', () => {
  const userPreference = makeNode(3, '用户要求：用中文回复', '一律用简体中文回复', {
    kind: 'policy', tags: '["user-preference"]', confidence: 0.64, source_ref: null
  });
  const summary = makeNode(4, '归纳出的偏好', '根据历史推断用户偏好简短回答', {
    source_ref: 'summary', confidence: 0.99
  });
  const projectNote = makeNode(5, '项目约定', '本项目用中文回复', {
    scope: 'project', scope_key: PROJECT, category: 'project'
  });
  const localMem = makeMem([userPreference, summary, projectNote]);
  const cfg = cfgWith({ epistemicLabel: { enabled: true, layers: ['base'], factConfidence: 0.85 } });
  const result = recall({ ...base, mem: localMem, promptText: '中文回复 归纳 项目', cfg });
  assert.ok(result !== null);
  assert.ok(result.text.includes('|record'), '用户明确陈述应标 record');
  assert.ok(result.text.includes('|hypothesis'), '归纳摘要应标 hypothesis');
  const projectLine = result.text.split('\n').find((line) => line.includes('项目约定'));
  if (projectLine) assert.equal(projectLine.includes('|record') || projectLine.includes('|hypothesis'), false,
    'L2 不应打认识态标签');
});

test('接线：cordis.patch.yml 已显式启用两个开关，且只标注 L1', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assert.ok(/epistemicLabel:\s*\n\s+enabled:\s*true/.test(patch), 'epistemicLabel 未启用');
  assert.ok(/budgetEnvelope:\s*\n\s+enabled:\s*true/.test(patch), 'budgetEnvelope 未启用');
  assert.ok(/layers:\s*\[base\]/.test(patch), '认识态标签应只给 L1');
});

test('特色保持：开启标签的 token 增量控制在 4 token 内', () => {
  const off = recall({ ...base, cfg: cfgWith({}) });
  const on = recall({
    ...base,
    cfg: cfgWith({ epistemicLabel: { enabled: true, layers: ['base'] } })
  });
  assert.ok(off !== null && on !== null);
  assert.ok(on.tokens - off.tokens <= 4, `实测增量 ${on.tokens - off.tokens} token，超出预期`);
});
