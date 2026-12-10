import test from 'node:test';
import assert from 'node:assert/strict';

import { contextCue, recall } from '../lib/recall.js';
import { coverage, queryTokens, uniqueTokens } from '../lib/text.js';

const NOW = Date.now();
const PROJECT = 'D:/demo';

function makeNode(id, title, body) {
  return {
    id,
    kind: 'semantic',
    scope: 'project',
    scope_key: PROJECT,
    category: 'project',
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
    last_verified_at: NOW - 86400000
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
        if (options.project !== undefined && node.scope_key !== options.project) continue;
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
}

const cfg = {
  recall: {
    maxNodes: 8,
    maxCandidates: 64,
    minScore: 0.05,
    excerpt: false,
    includeToolHints: false
  }
};

const buildNode = makeNode(1, '面板构建命令', '使用 dotnet build -c Release -r win-x64 构建 WPF 面板');
const replayNode = makeNode(2, '神经元回放节奏', '回放间隔 0.9 秒，同时最多 6 个光点，避免频闪');
const mem = makeMem([buildNode, replayNode]);
const base = { mem, cfg, project: PROJECT, sessionId: 's1', turn: 4 };

test('长且自足的提问不触发情境线索', () => {
  assert.equal(contextCue('请帮我把面板重新构建并发布到 dist 目录', '神经元动画回放太鬼畜了'), '');
});

test('短问句用上一轮话题做线索', () => {
  const cue = contextCue('还有吗？', '神经元动画回放太鬼畜了，帮我改慢一点');
  assert.equal(cue, '神经元动画回放太鬼畜了，帮我改慢一点');
});

test('指代句即使略长也触发线索，且截断到 160 字', () => {
  const previous = '神经元'.repeat(100);
  const cue = contextCue('那它现在还会频闪吗，之前那个回放效果到底改没改好', previous);
  assert.equal(cue.length, 160);
  assert.ok(cue.endsWith('…'));
});

test('上一轮太短或无上文时不拼线索', () => {
  assert.equal(contextCue('继续', ''), '');
  assert.equal(contextCue('继续', '嗯'), '');
});

test('接续型提问在没有上下文时召回为空', () => {
  const result = recall({ ...base, promptText: '还有吗？' });
  assert.equal(result, null);
});

test('接续型提问借上一轮话题召回到相关条目', () => {
  const result = recall({ ...base, promptText: '还有吗？', contextText: '神经元回放动画太鬼畜了' });
  assert.ok(result !== null);
  assert.deepEqual(result.ids, [replayNode.id]);
  assert.equal(result.contextHits, 1);
});

test('情境线索的条目排在原话命中之后', () => {
  const result = recall({
    ...base,
    promptText: '面板构建命令是什么',
    contextText: '神经元回放动画太鬼畜了'
  });
  assert.ok(result !== null);
  assert.deepEqual(result.ids, [buildNode.id, replayNode.id]);
  assert.equal(result.contextHits, 1);
});

test('没有线索时行为与原来一致', () => {
  const result = recall({ ...base, promptText: '面板构建命令是什么' });
  assert.ok(result !== null);
  assert.deepEqual(result.ids, [buildNode.id]);
  assert.equal(result.contextHits, 0);
});

// 2026-12-09：注入路径与 memory_search 口径对齐。
// 此前 recall 只调 searchNodes，不过滤「第 N 轮」切片与会话快照；实测最近 6 轮里
// 24 个注入位有 21 个被这类进度残渣占掉，还会把模型往「接着上次任务做」带偏。
test('注入候选剔除轮次切片与会话快照', () => {
  const real = makeNode(11, '面板构建命令', '使用 dotnet build -c Release 构建面板');
  const turn = makeNode(12, '第 5 轮：面板构建命令怎么用', '使用 dotnet build 构建面板的命令');
  const snap = makeNode(13, '会话快照 · 压缩于第 11 轮', '面板构建命令 dotnet build 的进度记录');
  const result = recall({ ...base, mem: makeMem([turn, snap, real]), promptText: '面板构建命令' });
  assert.ok(result !== null);
  assert.deepEqual(result.ids, [real.id]);
});

test('excludeTurnDigest=false 时切片照旧参与注入（可回退）', () => {
  const real = makeNode(21, '面板构建命令', '使用 dotnet build -c Release 构建面板');
  const turn = makeNode(22, '第 5 轮：面板构建命令怎么用', '使用 dotnet build 构建面板的命令');
  const result = recall({
    ...base,
    mem: makeMem([turn, real]),
    cfg: { recall: { ...cfg.recall, excludeTurnDigest: false } },
    promptText: '面板构建命令'
  });
  assert.ok(result !== null);
  assert.ok(result.ids.includes(turn.id), '关掉开关后切片应仍在候选里');
});
