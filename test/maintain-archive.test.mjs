/**
 * 会话记忆归档回归：inject_count 必须算「被用过」的证据。
 *
 * 背景：markUsed() 只涨 inject_count，applyFeedback('useful') 才涨 use_count。
 * 真实库里后者一次都没发生（103/103 节点 use_count=0）。旧 SQL 只看
 * use_count = 0，会把反复注入的会话记忆当作从未用过而归档。
 * 与遗忘曲线保持同一口径，并用 last_access_at 兜底防止无限堆积。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const DAY = 86400000;
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function insertNode(mem, { title, createdAt, useCount, injectCount, lastAccess }) {
  mem.run(
    `INSERT INTO node
       (kind, scope, title, body, hash, created_at, updated_at, status,
        use_count, inject_count, last_access_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    'episodic', 'session', title, '正文', `hash-${title}`,
    createdAt, createdAt, useCount, injectCount, lastAccess
  );
  return mem.all('SELECT id FROM node WHERE hash = ?', `hash-${title}`)[0].id;
}

test('maintain: 归档只看 use_count 会误删被注入过的会话记忆', () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'maintain-archive-'));
  const mem = new Memory(
    normalizeConfig({
      dbPath: path.join(dir, 'memory.db'),
      capture: { episodeTtlDays: 14 },
      dedupe: { enabled: false },
      events: { retentionDays: 0 }
    }),
    noop
  );
  try {
    const now = Date.now();
    const old = now - 20 * DAY;
    const recent = now - 2 * DAY;

    const untouched = insertNode(mem, {
      title: 'untouched', createdAt: old, useCount: 0, injectCount: 0, lastAccess: null
    });
    const injectedRecently = insertNode(mem, {
      title: 'injected-recently', createdAt: old, useCount: 0, injectCount: 5, lastAccess: recent
    });
    const injectedLongAgo = insertNode(mem, {
      title: 'injected-long-ago', createdAt: old, useCount: 0, injectCount: 5, lastAccess: old
    });
    const fresh = insertNode(mem, {
      title: 'fresh', createdAt: recent, useCount: 0, injectCount: 0, lastAccess: null
    });

    const result = mem.maintain({ force: true });
    const statusOf = (id) => mem.all('SELECT status FROM node WHERE id = ?', id)[0].status;

    // 旧实现只归档 untouched；新实现把「久未访问」的 injected-long-ago 也归档，
    // 这是有意的兜底，避免被注入过的 session 节点永不过期、无限堆积。
    assert.equal(result.retired, 2);
    assert.equal(statusOf(untouched), 'archived', '从未使用的旧会话记忆应归档');
    assert.equal(statusOf(injectedLongAgo), 'archived', '久未访问的旧会话记忆仍应归档');
    assert.equal(statusOf(injectedRecently), 'active', '近期仍被注入的会话记忆不得归档');
    assert.equal(statusOf(fresh), 'active', '未到 TTL 的会话记忆不得归档');
  } finally {
    try { mem.close?.(); } catch { /* 关闭失败不影响断言 */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  }
});
