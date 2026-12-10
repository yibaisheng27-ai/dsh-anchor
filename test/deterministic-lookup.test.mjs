import test from 'node:test';
import assert from 'node:assert/strict';

import { recall } from '../lib/recall.js';
import { coverage, queryTokens, uniqueTokens } from '../lib/text.js';

const NOW = Date.now();
const PROJECT = 'D:/demo';
const STATIC_TITLE = '产出文件一律放D盘';

function makeNode(id, title, extra = {}) {
  return {
    id,
    kind: 'policy',
    scope: 'global',
    scope_key: '',
    category: 'preference',
    title,
    body: '这是常备的长期偏好正文',
    tags: '[]',
    confidence: 0.9,
    salience: 0.8,
    evidence: 2,
    stability: 540,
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

function makeMem(nodes, { withStatic = true } = {}) {
  const calls = { search: 0, spread: 0, static: 0 };
  const byId = new Map(nodes.map((node) => [Number(node.id), node]));
  const mem = {
    calls,
    searchNodes(query, options = {}) {
      calls.search += 1;
      const limit = options.limit ?? 40;
      const tokens = queryTokens(query);
      if (tokens.length === 0) return [];
      const hits = [];
      for (const node of nodes) {
        const docTokens = uniqueTokens(`${node.title} ${node.body} ${node.tags}`, 500);
        const covered = coverage(tokens, docTokens);
        if (covered === 0) continue;
        if (options.project !== undefined && node.scope !== 'global' && node.scope_key !== options.project) continue;
        const overlap = tokens.filter((token) => docTokens.includes(token)).length;
        hits.push({ ...node, bm25: overlap * 2, rank: overlap * 2, coverage: covered });
      }
      hits.sort((a, b) => b.bm25 - a.bm25);
      return hits.slice(0, limit);
    },
    getNode(id) {
      return byId.get(Number(id));
    },
    readable(node, options = {}) {
      return node.scope === 'global' || node.scope_key === options.project || node.scope_key === options.sessionId;
    },
    spreadActivation(seeds) {
      calls.spread += 1;
      const activation = new Map();
      const seedIds = new Set();
      for (const seed of seeds) {
        activation.set(seed.id, seed.score);
        seedIds.add(seed.id);
      }
      return { activation, seedIds };
    },
    excerptForNode() {
      return null;
    },
    toolHints() {
      return [];
    }
  };

  if (withStatic) {
    // 与 lib/db.js staticLookup 同语义的内存版：一条查询、标题子串匹配、节点数上限
    mem.staticLookup = (promptText, options = {}) => {
      calls.static += 1;
      const text = String(promptText ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (text.length < 2) return [];
      const min = options.minTitleChars ?? 4;
      const max = options.maxNodes ?? 2;
      const cats = options.categories ?? ['preference'];
      const kinds = options.kinds ?? ['policy'];
      return nodes
        .filter((node) => node.status === 'active' && node.valid_to == null && node.title.length >= min)
        .filter((node) => cats.includes(node.category) || kinds.includes(node.kind))
        .filter((node) => text.includes(node.title.toLowerCase()) || node.title.toLowerCase().includes(text))
        .filter((node) => mem.readable(node, options))
        .sort((a, b) => b.salience - a.salience)
        .slice(0, max)
        .map((node) => ({ ...node, rank: 12, bm25: 12, coverage: 1, staticHit: true }));
    };
  }
  return mem;
}

function makeCfg(overrides = {}) {
  return {
    recall: {
      maxNodes: 8,
      maxCandidates: 64,
      minScore: 0.05,
      excerpt: false,
      includeToolHints: false,
      deterministicLookup: {
        enabled: true,
        minTitleChars: 4,
        maxNodes: 2,
        categories: ['preference'],
        kinds: ['policy']
      },
      ...overrides
    }
  };
}

function run(mem, cfg, promptText) {
  return recall({
    mem,
    cfg,
    sessionId: 'session-test',
    project: PROJECT,
    agentKey: 'agent-test',
    promptText,
    contextText: '',
    recentTools: [],
    turn: 3,
    includeBase: true
  });
}

test('静态命中时直接短路，不跑 FTS5 / PPR / MMR', () => {
  const node = makeNode(1, STATIC_TITLE);
  const mem = makeMem([node, makeNode(2, '普通项目笔记', { category: 'note', kind: 'semantic' })]);
  const result = run(mem, makeCfg(), `之前说的${STATIC_TITLE}还算数吗`);

  assert.ok(result, '应有召回结果');
  assert.equal(result.deterministic, true);
  assert.equal(result.staticHits, 1);
  assert.deepEqual(result.ids, [1]);
  assert.match(result.text, /产出文件一律放D盘/);
  assert.equal(mem.calls.search, 0, 'FTS5 检索不应执行');
  assert.equal(mem.calls.spread, 0, '图扩散不应执行');
  assert.equal(mem.calls.static, 1);
});

test('未命中时回退原有动态链路', () => {
  const node = makeNode(1, STATIC_TITLE);
  const mem = makeMem([node]);
  // 只包含标题的前半段：静态直查要求整条标题出现，故不命中；FTS5 仍能靠二元组召回
  const result = run(mem, makeCfg(), '产出文件 这个报错要怎么排查');

  assert.equal(result?.deterministic ?? false, false);
  assert.equal(result?.staticHits ?? 0, 0);
  assert.ok(mem.calls.search > 0, '应回退到 FTS5 检索');
  assert.ok(mem.calls.spread > 0, '应回退到图扩散');
});

test('关闭开关后完全不走直查，行为与旧版一致', () => {
  const mem = makeMem([makeNode(1, STATIC_TITLE)]);
  const result = run(mem, makeCfg({ deterministicLookup: { enabled: false } }), `还记得${STATIC_TITLE}吗`);

  assert.equal(mem.calls.static, 0);
  assert.equal(result?.deterministic ?? false, false);
  assert.ok(mem.calls.search > 0);
});

test('mem 不支持 staticLookup 时安全回退', () => {
  const mem = makeMem([makeNode(1, STATIC_TITLE)], { withStatic: false });
  const result = run(mem, makeCfg(), `还记得${STATIC_TITLE}吗`);
  assert.equal(result?.deterministic ?? false, false, '不支持直查时不应抛错、也不应标记为静态');
  assert.ok(mem.calls.search > 0);
});

test('过短标题与非静态类别都不命中，避免误伤', () => {
  const mem = makeMem([
    makeNode(1, '偏好', { salience: 1 }),
    makeNode(2, '一个很长的普通笔记标题', { category: 'note', kind: 'semantic', salience: 1 })
  ]);
  const result = run(mem, makeCfg(), '偏好是什么，一个很长的普通笔记标题又是什么');
  assert.equal(mem.calls.static, 1);
  assert.equal(result?.deterministic ?? false, false);
  assert.ok(mem.calls.search > 0);
});

test('静态命中数受 maxNodes 限制', () => {
  const nodes = [
    makeNode(1, '第一条长期约定内容', { salience: 0.9 }),
    makeNode(2, '第二条长期约定内容', { salience: 0.8 }),
    makeNode(3, '第三条长期约定内容', { salience: 0.7 })
  ];
  const mem = makeMem(nodes);
  const cfg = makeCfg({
    deterministicLookup: { enabled: true, minTitleChars: 4, maxNodes: 1, categories: ['preference'], kinds: ['policy'] }
  });
  const result = run(mem, cfg, '第一条长期约定内容 第二条长期约定内容 第三条长期约定内容');
  assert.equal(result.deterministic, true);
  assert.equal(result.staticHits, 1);
});

test('静态命中与动态召回的返回结构字段一致', () => {
  const nodes = [makeNode(1, STATIC_TITLE)];
  const staticResult = run(makeMem(nodes), makeCfg(), `还记得${STATIC_TITLE}吗`);
  const dynamicResult = run(makeMem(nodes), makeCfg({ deterministicLookup: { enabled: false } }), '产出文件 这个报错要怎么排查');

  assert.ok(staticResult && dynamicResult, '两种路径都应有召回结果');
  const staticKeys = Object.keys(staticResult).filter((key) => !['deterministic', 'staticHits'].includes(key));
  assert.deepEqual(staticKeys.sort(), Object.keys(dynamicResult).sort());
  assert.equal(typeof staticResult.text, 'string');
  assert.ok(Array.isArray(staticResult.ids));
  assert.equal(typeof staticResult.tokens, 'number');
  assert.ok(Array.isArray(staticResult.layers));
});
