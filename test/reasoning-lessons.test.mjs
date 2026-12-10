/**
 * 思考过程→失败教训：只留「失败→修复」的一小段诊断，原始思考不落盘。
 *
 * 宿主会话记录里 reasoning 块的结构（type/text）来自 2026-11-15 实机抽查：
 * assistant/message 的 content 同时含 reasoning / text / tool-call 三种块。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { apply } from '../index.js';
import { SESSION_EVENTS } from '../lib/contracts.js';
import { buildReasoningLesson } from '../lib/capture.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const SESSION = { id: 'session-reasoning-lessons', header: { cwd: 'project' } };
const ERROR_TEXT = 'command not found: node scripts/optimize.mjs';
const REPAIR_THOUGHT =
  '刚才的 command not found 是因为在错误目录执行了 node scripts/optimize.mjs。问题在路径不对，' +
  '我应该先切到项目根目录，再用绝对路径重试，而不是继续猜路径。';
const IRRELEVANT_THOUGHT = '先确认一下当前工作目录里有哪些文件，再看看要不要读 README，暂时没有别的想法。';

function stateWith(overrides = {}) {
  return {
    turn: 3,
    tools: [
      { name: 'bash', ok: false },
      { name: 'bash', ok: true }
    ],
    failures: [{ tool: 'bash', message: ERROR_TEXT, index: 0 }],
    reasoningParts: [IRRELEVANT_THOUGHT, REPAIR_THOUGHT],
    assistantAfterFailure: false,
    ...overrides
  };
}

function createHarness(options = {}) {
  const handlers = new Map();
  let dispose = null;
  const ctx = {
    logger: { debug() {}, info() {}, warn() {} },
    effect(register) { dispose = register(); },
    on(event, handler) { handlers.set(event, handler); },
    systemPrompt: { section() {} },
    tools: { register() {} }
  };
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'reasoning-lesson-'));
  apply(ctx, {
    dbPath: path.join(dir, 'memory.db'),
    enabled: true,
    consolidate: { enabled: false },
    taskProfile: { enabled: false },
    dedupe: { enabled: false },
    capture: { reasoningLessons: { enabled: options.enabled !== false } }
  });
  let seq = 0;
  return {
    dbPath: path.join(dir, 'memory.db'),
    emit(type, data) {
      handlers.get('session/event')?.(SESSION, { type, data, seq: (seq += 1) });
    },
    toolResult(exec, result) {
      handlers.get('tools/result')?.(exec, result);
    },
    cleanup() {
      try { dispose?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

function query(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function failureExec(callId) {
  return { name: 'bash', callId, agent: { session: SESSION } };
}

function runFailedThenFixedTurn(h) {
  h.emit(SESSION_EVENTS.TURN_START, { turn: 1 });
  h.emit(SESSION_EVENTS.USER_MESSAGE, { content: [{ type: 'text', text: '跑一下优化脚本' }] });
  h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, {
    message: {
      content: [
        { type: 'reasoning', text: IRRELEVANT_THOUGHT },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: {} }
      ]
    }
  });
  h.toolResult(failureExec('c1'), { isError: true, error: { message: ERROR_TEXT } });
  h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, {
    message: {
      content: [
        { type: 'reasoning', text: REPAIR_THOUGHT },
        { type: 'tool-call', id: 'c2', name: 'bash', arguments: {} }
      ]
    }
  });
  h.toolResult(failureExec('c2'), { isError: false, content: [{ type: 'text', text: 'ok' }] });
  h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, {
    message: { content: [{ type: 'text', text: '已切到项目根目录并用绝对路径重跑，脚本正常结束，产物已生成。' }] }
  });
  h.emit(SESSION_EVENTS.TURN_END, { turn: 1 });
}

test('只取带诊断措辞且与错误重合的思考片段', () => {
  const lesson = buildReasoningLesson(stateWith(), { enabled: true });
  assert.equal(lesson?.kind, 'episodic');
  assert.equal(lesson?.scope, 'session');
  assert.ok(lesson.tags.includes('reasoning-lesson'));
  assert.match(lesson.body, /修正思路/);
  assert.ok(lesson.body.length <= 600, `正文 ${lesson.body.length} 超限`);
  assert.ok(lesson.body.includes('command not found'));
  assert.equal(lesson.body.includes('暂时没有别的想法'), false);
});

test('没有修复信号、开关关闭或没有诊断措辞时不写', () => {
  assert.equal(buildReasoningLesson(stateWith({ tools: [{ name: 'bash', ok: false }] }), { enabled: true }), null);
  assert.equal(buildReasoningLesson(stateWith(), { enabled: false }), null);
  assert.equal(
    buildReasoningLesson(stateWith({ reasoningParts: [IRRELEVANT_THOUGHT] }), { enabled: true }),
    null
  );
  assert.equal(buildReasoningLesson(stateWith({ reasoningParts: [] }), { enabled: true }), null);
});

test('失败后给出实质回答也算修复信号', () => {
  const lesson = buildReasoningLesson(
    stateWith({ tools: [{ name: 'bash', ok: false }], assistantAfterFailure: true }),
    { enabled: true }
  );
  assert.equal(lesson?.kind, 'episodic');
});

test('选段与正文都经过脱敏', () => {
  const lesson = buildReasoningLesson(
    stateWith({
      reasoningParts: [
        `执行失败后我发现 token 写错了：sk-abcdefghijklmnop 已失效，command not found 的根因是路径不对；改用环境变量后重试成功。`
      ]
    }),
    { enabled: true }
  );
  assert.equal(lesson?.kind, 'episodic');
  assert.equal(lesson.body.includes('sk-abcdefghijklmnop'), false);
  assert.ok(lesson.body.length <= 600);
});

test('配置未提供时该键不出现，提供时默认关闭并按区间钳制', () => {
  const off = normalizeConfig({});
  assert.equal(off.capture.reasoningLessons, undefined);
  const explicit = normalizeConfig({ capture: { reasoningLessons: { enabled: false } } });
  assert.equal(explicit.capture.reasoningLessons.enabled, false);
  assert.equal(explicit.capture.reasoningLessons.maxChars, 600);
  const clamped = normalizeConfig({
    capture: { reasoningLessons: { enabled: true, maxChars: 99999, minOverlap: 0, maxParts: 99, partChars: 1 } }
  });
  assert.equal(clamped.capture.reasoningLessons.enabled, true);
  assert.equal(clamped.capture.reasoningLessons.maxChars, 2000);
  assert.equal(clamped.capture.reasoningLessons.minOverlap, 0.01);
  assert.equal(clamped.capture.reasoningLessons.maxParts, 8);
  assert.equal(clamped.capture.reasoningLessons.partChars, 200);
});

test('事件链路：写入 1 条教训节点，原始思考不进 event 表', () => {
  const h = createHarness();
  try {
    runFailedThenFixedTurn(h);
    const lessons = query(h.dbPath, "SELECT id, body, tags FROM node WHERE tags LIKE '%reasoning-lesson%'");
    assert.equal(lessons.length, 1);
    assert.ok(lessons[0].body.length <= 600);
    assert.equal(lessons[0].body.includes('暂时没有别的想法'), false);
    const activities = query(h.dbPath, "SELECT node_id FROM activity WHERE type = 'reasoning-lesson'");
    assert.equal(activities.length, 1);
    const leaked = query(h.dbPath, "SELECT id FROM event WHERE text LIKE '%刚才的 command not found 是因为%'");
    assert.deepEqual(leaked, []);
    const leakedIrrelevant = query(h.dbPath, "SELECT id FROM event WHERE text LIKE '%暂时没有别的想法%'");
    assert.deepEqual(leakedIrrelevant, []);
  } finally {
    h.cleanup();
  }
});

test('事件链路：开关关闭时零写入', () => {
  const h = createHarness({ enabled: false });
  try {
    runFailedThenFixedTurn(h);
    assert.deepEqual(query(h.dbPath, "SELECT id FROM node WHERE tags LIKE '%reasoning-lesson%'"), []);
    assert.deepEqual(query(h.dbPath, "SELECT id FROM activity WHERE type = 'reasoning-lesson'"), []);
  } finally {
    h.cleanup();
  }
});
