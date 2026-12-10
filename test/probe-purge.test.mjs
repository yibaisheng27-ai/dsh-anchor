/**
 * 探针会话回收回归。
 *
 * 2026-11-15 修复：识别出「测试会话」后只归档 session 级节点、清理原始事件，
 * 不再把从用户原话提取的全局偏好一起归档——三条短句误判不能带走真实偏好。
 * 同时锁定 forgetSession 的 scopes 选项契约。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { apply } from '../index.js';
import { SESSION_EVENTS } from '../lib/contracts.js';
import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PREFERENCE = '请记住：以后一律用简体中文回复，不要使用英文。';

function createHarness() {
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
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'probe-purge-'));
  const dbPath = path.join(dir, 'memory.db');
  apply(ctx, {
    dbPath,
    enabled: true,
    consolidate: { enabled: false },
    taskProfile: { enabled: false },
    dedupe: { enabled: false },
    capture: { snapshot: true, events: true, episodic: 'smart' }
  });
  let seq = 0;
  return {
    dbPath,
    emit(type, data, session) {
      handlers.get('session/event')?.(session, { type, data, seq: (seq += 1) });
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

function nodeStatus(dbPath, kind) {
  return query(dbPath, 'SELECT status FROM node WHERE kind = ? ORDER BY id', kind).map((row) => row.status);
}

test('探针会话只归档会话级节点，全局偏好与原始事件处理符合约定', () => {
  const h = createHarness();
  const session = { id: 'session-probe-purge', header: { cwd: 'D:/work' } };
  try {
    // 第 1 轮：真实偏好 + 长回答 → 全局 policy + 会话级 episodic 各一条
    h.emit(SESSION_EVENTS.TURN_START, { turn: 1 }, session);
    h.emit(SESSION_EVENTS.USER_MESSAGE, { content: PREFERENCE }, session);
    h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '好的，已记下。后续每轮都按简体中文回复。'.repeat(10) }, session);
    h.emit(SESSION_EVENTS.TURN_END, {}, session);

    assert.deepEqual(nodeStatus(h.dbPath, 'policy'), ['active']);
    assert.deepEqual(nodeStatus(h.dbPath, 'episodic'), ['active']);
    const eventsBefore = query(h.dbPath, 'SELECT COUNT(*) AS c FROM event WHERE session = ?', session.id)[0].c;
    assert.ok(eventsBefore > 0);

    // 第 2–4 轮：三条短探针，命中阈值后触发整段会话按测试处理
    for (let turn = 2; turn <= 4; turn += 1) {
      h.emit(SESSION_EVENTS.TURN_START, { turn }, session);
      h.emit(SESSION_EVENTS.USER_MESSAGE, { content: '测试一下' }, session);
      h.emit(SESSION_EVENTS.TURN_END, {}, session);
    }

    assert.deepEqual(nodeStatus(h.dbPath, 'policy'), ['active'], '误判也不能归档真实全局偏好');
    assert.deepEqual(nodeStatus(h.dbPath, 'episodic'), ['archived'], '会话级节点按测试处理归档');
    const eventsAfter = query(h.dbPath, 'SELECT COUNT(*) AS c FROM event WHERE session = ?', session.id)[0].c;
    assert.equal(eventsAfter, 0, '原始事件必须清掉');
  } finally {
    h.cleanup();
  }
});

test('长消息里出现探针话术不算探针，会话产物保持活跃', () => {
  const h = createHarness();
  const session = { id: 'session-false-positive', header: { cwd: 'D:/work' } };
  const baseTask =
    '我需要你配合做一次完整的联调测试一下接口稳定性，这次是一次正式的长任务联调，请按正常任务处理并保留全部上下文，不要只给一句结论。' +
    '完成后把结论写进项目文档里，并把验证步骤、观察到的现象、遗留风险和后续计划都记录下来，供之后的会话继续使用。' +
    '如果过程中出现异常，请说明复现条件和影响范围。';
  try {
    for (let turn = 1; turn <= 3; turn += 1) {
      h.emit(SESSION_EVENTS.TURN_START, { turn }, session);
      h.emit(SESSION_EVENTS.USER_MESSAGE, { content: `${baseTask}（第 ${turn} 轮）` }, session);
      h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: `第 ${turn} 轮结论：接口稳定，详细分析见文档。`.repeat(12) }, session);
      h.emit(SESSION_EVENTS.TURN_END, {}, session);
    }

    assert.ok(!nodeStatus(h.dbPath, 'episodic').includes('archived'), '长任务不得误判为探针');
    assert.equal(nodeStatus(h.dbPath, 'episodic').length, 3);
    const events = query(h.dbPath, 'SELECT COUNT(*) AS c FROM event WHERE session = ?', session.id)[0].c;
    assert.ok(events > 0, '非探针会话的原始事件不应被清理');
  } finally {
    h.cleanup();
  }
});

test('长任务轮次会清零累计命中，散落短句不误伤，连续探针仍可识别', () => {
  const h = createHarness();
  const session = { id: 'session-probe-reset', header: { cwd: 'D:/work' } };
  const longTask =
    '我需要你完整分析这个模块的实现并给出改造方案，这次是正式任务而不是一次简短验证，' +
    '请把关键文件、风险点、验证步骤和后续计划都写清楚，供之后继续这个项目时直接使用。' +
    '如果发现互相矛盾的约束，请明确说明取舍理由和影响范围。' +
    '另外请记住：以后一律用简体中文回复，不要使用英文。';
  try {
    for (let turn = 1; turn <= 2; turn += 1) {
      h.emit(SESSION_EVENTS.TURN_START, { turn }, session);
      h.emit(SESSION_EVENTS.USER_MESSAGE, { content: '测试一下' }, session);
      h.emit(SESSION_EVENTS.TURN_END, {}, session);
    }
    h.emit(SESSION_EVENTS.TURN_START, { turn: 3 }, session);
    h.emit(SESSION_EVENTS.USER_MESSAGE, { content: longTask }, session);
    h.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '分析结果如下，关键风险与验证步骤已经整理。'.repeat(10) }, session);
    h.emit(SESSION_EVENTS.TURN_END, {}, session);
    h.emit(SESSION_EVENTS.TURN_START, { turn: 4 }, session);
    h.emit(SESSION_EVENTS.USER_MESSAGE, { content: '测试一下' }, session);
    h.emit(SESSION_EVENTS.TURN_END, {}, session);

    assert.ok(!nodeStatus(h.dbPath, 'episodic').includes('archived'), '两次散落探针 + 一次长任务不得触发回收');
    assert.deepEqual(nodeStatus(h.dbPath, 'policy'), ['active']);
    const eventsMid = query(h.dbPath, 'SELECT COUNT(*) AS c FROM event WHERE session = ?', session.id)[0].c;
    assert.ok(eventsMid > 0, '未触发回收时原始事件应保留');

    // 清零之后再来一轮连续探针：累计到 3 仍应正常识别。
    for (let turn = 5; turn <= 6; turn += 1) {
      h.emit(SESSION_EVENTS.TURN_START, { turn }, session);
      h.emit(SESSION_EVENTS.USER_MESSAGE, { content: '测试一下' }, session);
      h.emit(SESSION_EVENTS.TURN_END, {}, session);
    }
    assert.deepEqual(nodeStatus(h.dbPath, 'episodic'), ['archived']);
    assert.deepEqual(nodeStatus(h.dbPath, 'policy'), ['active']);
    const eventsEnd = query(h.dbPath, 'SELECT COUNT(*) AS c FROM event WHERE session = ?', session.id)[0].c;
    assert.equal(eventsEnd, 0);
  } finally {
    h.cleanup();
  }
});

test('forgetSession 不传 scopes 时保持旧语义：整会话节点全部归档', () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'forget-scopes-'));
  const mem = new Memory(normalizeConfig({ dbPath: path.join(dir, 'memory.db'), dedupe: { enabled: false } }), () => {});
  try {
    const sessionId = 's-forget';
    mem.ensureSession(sessionId, 'D:/work');
    const shared = {
      scopeKey: '',
      project: 'D:/work',
      body: '用于验证回收范围的节点',
      tags: [],
      confidence: 0.6,
      salience: 0.4,
      session: sessionId
    };
    const policy = mem.upsertNode({ ...shared, kind: 'policy', scope: 'global', title: '全局偏好' });
    const episodic = mem.upsertNode({ ...shared, kind: 'episodic', scope: 'session', scopeKey: sessionId, title: '会话记录' });
    mem.forgetSession(sessionId, 'archive');
    const db = new DatabaseSync(path.join(dir, 'memory.db'));
    try {
      const statuses = db
        .prepare('SELECT id, status FROM node WHERE id IN (?, ?) ORDER BY id')
        .all(Number(policy.id), Number(episodic.id));
      assert.deepEqual(statuses.map((row) => row.status), ['archived', 'archived']);
    } finally {
      db.close();
    }
  } finally {
    try { mem.close(); } catch { /* 已关闭 */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  }
});
