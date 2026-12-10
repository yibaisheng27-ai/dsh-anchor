/**
 * 思考过程关键信息：从「失败→修复」提取教训 → 入库 → 被后续检索召回的端到端测试。
 *
 * 覆盖两条链路：
 *   1. buildReasoningLesson 的提取质量（选段、门槛、脱敏、截断）
 *   2. 教训落库后的可检索性（错误关键词、修正关键词、工具名、跨会话、完整 recall 注入）
 *
 * 思路：思考原文不落盘，只留一小段诊断；如果这段诊断之后检索不到，
 * 那整个提取机制等于白做。这里验证「提取得出来」且「之后找得回来」。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { buildReasoningLesson } from '../lib/capture.js';
import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { recall } from '../lib/recall.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PROJECT = 'D:/Work/Demo';
const noop = { debug() {}, info() {}, warn() {}, error() {} };

const ERROR_EN = 'command not found: node scripts/optimize.mjs';
const THOUGHT_EN =
  '刚才的 command not found 是因为在错误目录执行了 node scripts/optimize.mjs。问题在路径不对，' +
  '我应该先切到项目根目录，再用绝对路径重试，而不是继续猜路径。';
const THOUGHT_CN =
  '这次代理证书报错的根因是系统代理做了中间人，import 时用了自签名证书；' +
  '改用 NODE_EXTRA_CA_CERTS 指向本机导出的 CA 之后就通了，以后别再直接关证书校验。';
const ERROR_CN = 'self signed certificate in certificate chain';

function stateOf(overrides = {}) {
  return {
    turn: 3,
    tools: [{ name: 'bash', ok: false }, { name: 'bash', ok: true }],
    failures: [{ tool: 'bash', message: ERROR_EN, index: 0 }],
    reasoningParts: ['先看看当前目录有什么文件，暂时没有头绪。', THOUGHT_EN],
    assistantAfterFailure: false,
    ...overrides
  };
}

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'reasoning-retrieval-'));
  const mem = new Memory(
    normalizeConfig({ dbPath: path.join(dir, 'memory.db'), dedupe: { enabled: false }, events: { retentionDays: 0 }, ...extra }),
    noop
  );
  return {
    mem,
    cfg: mem.cfg,
    done: () => {
      try { mem.close?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

const OPT = (sessionId = 'sess-new') => ({ project: PROJECT, sessionId, agentKey: '' });

function storeLesson(mem, lesson, sessionId = 'sess-old') {
  mem.ensureSession(sessionId, PROJECT);
  return mem.upsertNode({ ...lesson, scopeKey: sessionId });
}

// ------------------------------------------------------------ 提取质量

test('提取：从多个思考片段中挑出与错误重合度最高的诊断段', () => {
  const lesson = buildReasoningLesson(stateOf(), { enabled: true, minOverlap: 0.08, maxChars: 600 });
  assert.ok(lesson, '应产出一条教训');
  assert.equal(lesson.kind, 'episodic');
  assert.equal(lesson.scope, 'session');
  assert.ok(lesson.title.includes('bash'), '标题带工具名');
  assert.ok(lesson.body.includes('失败：bash'));
  assert.ok(lesson.body.includes('修正思路：'));
  assert.ok(lesson.body.includes('绝对路径'), '选中的是第二段诊断，不是第一段的无关思考');
  assert.ok(!lesson.body.includes('先看看当前目录'), '原始无关思考不能进正文');
  assert.ok(lesson.tags.includes('reasoning-lesson'));
});

test('提取：失败后给出实质回答也算修复信号', () => {
  const state = stateOf({
    tools: [{ name: 'bash', ok: false }],
    assistantAfterFailure: true
  });
  const lesson = buildReasoningLesson(state, { enabled: true });
  assert.ok(lesson, '没有同名工具重试，但有实质回答，也要提取');
});

test('提取：无修复信号、无诊断措辞、重合度不足时都不写', () => {
  assert.equal(
    buildReasoningLesson(stateOf({ tools: [{ name: 'bash', ok: false }], assistantAfterFailure: false }), { enabled: true }),
    null,
    '失败后既没重试成功也没回答 → 不写'
  );
  assert.equal(
    buildReasoningLesson(stateOf({ reasoningParts: ['先看看当前目录有什么文件，暂时没有头绪。'] }), { enabled: true }),
    null,
    '没有诊断措辞 → 不写'
  );
  assert.equal(
    buildReasoningLesson(stateOf({ reasoningParts: ['报错了，不过原因大概是天气不好，我想换个思路慢慢看。'] }), { enabled: true }),
    null,
    '有诊断措辞但与错误零重合 → 不写'
  );
  assert.equal(buildReasoningLesson(stateOf(), { enabled: false }), null, '开关关闭 → 不写');
});

test('提取：正文脱敏且受 maxChars 约束', () => {
  const state = stateOf({
    tools: [{ name: 'http', ok: false }, { name: 'http', ok: true }],
    failures: [{ tool: 'http', message: 'Unauthorized token sk-abcdefghijklmnopqrstuvwxyz123456', index: 0 }],
    reasoningParts: [
      '这个报错的原因是 Authorization 头里带了 sk-abcdefghijklmnopqrstuvwxyz123456，' +
        '问题在于凭证过期了；应该换成环境变量读取后再重试请求，而不是把密钥写死在代码里。'
    ]
  });
  const lesson = buildReasoningLesson(state, { enabled: true, maxChars: 320 });
  assert.ok(lesson);
  assert.ok(!lesson.body.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), '密钥必须被脱敏');
  assert.ok(lesson.body.length <= 320, '正文不能超预算');
});

// ------------------------------------------------------------ 检索可召回性

test('检索：按错误关键词、修正关键词、工具名都能找回教训', () => {
  const { mem, done } = makeMem();
  try {
    const lesson = buildReasoningLesson(stateOf(), { enabled: true });
    const { id } = storeLesson(mem, lesson);

    for (const query of ['command not found', 'optimize.mjs', '绝对路径', 'bash']) {
      const hits = mem.searchNodes(query, { limit: 10, ...OPT() });
      assert.ok(hits.some((n) => Number(n.id) === Number(id)), `「${query}」应召回教训节点`);
    }
  } finally {
    done();
  }
});

test('检索：跨会话可召回（旧会话的教训新会话能看到）', () => {
  const { mem, done } = makeMem();
  try {
    const lesson = buildReasoningLesson(stateOf(), { enabled: true });
    const { id } = storeLesson(mem, lesson, 'sess-old');

    const own = mem.searchNodes('command not found', { limit: 10, ...OPT('sess-old') });
    const other = mem.searchNodes('command not found', { limit: 10, ...OPT('sess-new') });
    assert.ok(own.some((n) => Number(n.id) === Number(id)));
    assert.ok(other.some((n) => Number(n.id) === Number(id)), '新会话也应读到同项目旧会话的教训');

    const elsewhere = mem.searchNodes('command not found', { limit: 10, project: 'D:/Work/Other', sessionId: 'sess-new', agentKey: '' });
    assert.ok(!elsewhere.some((n) => Number(n.id) === Number(id)), '别的工作区不能读到');
  } finally {
    done();
  }
});

test('检索：完整 recall 链路会把教训注入到后续回合', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const lesson = buildReasoningLesson(stateOf(), { enabled: true });
    const { id } = storeLesson(mem, lesson);

    const result = recall({
      mem,
      cfg,
      sessionId: 'sess-new',
      project: PROJECT,
      agentKey: '',
      promptText: 'optimize.mjs 报 command not found 怎么处理',
      turn: 5
    });
    assert.ok(result, '应产出一个注入结果');
    assert.ok(result.ids.includes(Number(id)), '教训应进入最终注入 ids');
    assert.ok(result.text.includes('修正思路'), '注入文本里要带上修正思路');
  } finally {
    done();
  }
});

test('检索：中文错误与中文诊断同样能被召回', () => {
  const { mem, done } = makeMem();
  try {
    const state = stateOf({
      tools: [{ name: 'node-import', ok: false }, { name: 'node-import', ok: true }],
      failures: [{ tool: 'node-import', message: ERROR_CN, index: 0 }],
      reasoningParts: [THOUGHT_CN]
    });
    const lesson = buildReasoningLesson(state, { enabled: true });
    assert.ok(lesson, '中文场景也应提取出教训');
    const { id } = storeLesson(mem, lesson);

    for (const query of ['self signed certificate', '自签名证书', 'NODE_EXTRA_CA_CERTS', '中间人']) {
      const hits = mem.searchNodes(query, { limit: 10, ...OPT() });
      assert.ok(hits.some((n) => Number(n.id) === Number(id)), `「${query}」应召回中文教训`);
    }
  } finally {
    done();
  }
});

test('检索：无关查询不会把教训硬塞进来', () => {
  const { mem, done } = makeMem();
  try {
    const lesson = buildReasoningLesson(stateOf(), { enabled: true });
    const { id } = storeLesson(mem, lesson);
    const hits = mem.searchNodes('今天天气怎么样', { limit: 10, ...OPT() });
    assert.ok(!hits.some((n) => Number(n.id) === Number(id)), '完全无关的查询不应召回');
  } finally {
    done();
  }
});
