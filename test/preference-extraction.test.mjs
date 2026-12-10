/**
 * 偏好抽取边界回归。
 *
 * 2026-11-15 实机样本：「记忆注入测试：请只回复「收到」，不要调用任何工具。」
 * 曾因“短句否定”规则被写成全局 policy（node 150）。单轮限制输出/工具的话
 * 默认只作用于当前轮；持久化措辞（以后/统一/记住）仍按偏好处理。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { apply } from '../index.js';
import { SESSION_EVENTS } from '../lib/contracts.js';
import { extractPolicy } from '../lib/capture.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const LIVE_SAMPLE = '记忆注入测试：请只回复「收到」，不要调用任何工具。';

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
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'pref-extract-'));
  apply(ctx, {
    dbPath: path.join(dir, 'memory.db'),
    enabled: true,
    consolidate: { enabled: false },
    taskProfile: { enabled: false },
    dedupe: { enabled: false }
  });
  let seq = 0;
  return {
    dbPath: path.join(dir, 'memory.db'),
    emit(type, data, session) {
      handlers.get('session/event')?.(session, { type, data, seq: (seq += 1) });
    },
    cleanup() {
      try { dispose?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

function query(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

test('实机样本：单轮输出/工具限制不写成全局偏好', () => {
  assert.equal(extractPolicy(LIVE_SAMPLE), null);
});

test('其他单轮指令同样不入库', () => {
  for (const text of [
    '只回复 OK，不要调用任何工具',
    '不要调用任何工具',
    '请不要使用任何脚本，直接回答',
    '这次只输出 diff，不要解释',
    '本轮只用 bash 跑一遍'
  ]) {
    assert.equal(extractPolicy(text), null, text);
  }
});

test('持久化措辞与显式记忆词仍然按偏好处理', () => {
  const durable = extractPolicy('以后都不要调用任何外部工具。');
  assert.equal(durable?.kind, 'policy');
  assert.equal(durable?.scope, 'global');
  assert.deepEqual(durable?.tags, ['user-preference']);

  const explicit = extractPolicy('记住：这个项目不要动 C 盘。');
  assert.equal(explicit?.kind, 'policy');

  const shortNegative = extractPolicy('别用 npm，用 pnpm');
  assert.equal(shortNegative?.kind, 'policy');
});

test('实机样本经 session/event 链路也不落 policy 节点', () => {
  const h = createHarness();
  try {
    h.emit(
      SESSION_EVENTS.USER_MESSAGE,
      { content: [{ type: 'text', text: LIVE_SAMPLE }] },
      { id: 'session-pref-regression' }
    );
    assert.deepEqual(query(h.dbPath, "SELECT id FROM node WHERE category = 'preference'"), []);
    assert.deepEqual(query(h.dbPath, "SELECT id FROM activity WHERE type = 'preference'"), []);
  } finally {
    h.cleanup();
  }
});
