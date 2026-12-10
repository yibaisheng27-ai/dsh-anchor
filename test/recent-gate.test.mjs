/**
 * 开局注入的时间闸门：
 *  - 老记忆（超过 recentDays）不再自动进入上下文
 *  - base 层（用户长期约定/环境事实）豁免，始终可注入
 *  - 用户明确点名的老记忆（deterministicLookup）依然能命中
 *  - memory_search 工具查询不受闸门限制，老记忆照样查得到
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { recall } from '../lib/recall.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PROJECT = 'D:/Work/Demo';
const noop = { debug() {}, info() {}, warn() {}, error() {} };
const DAY = 86400000;

function makeMem(extra = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'recent-'));
  const cfg = normalizeConfig({
    dbPath: path.join(dir, 'memory.db'),
    dedupe: { enabled: false },
    events: { retentionDays: 0 },
    ...extra
  });
  const mem = new Memory(cfg, noop);
  return { mem, cfg, done: () => {
    try { mem.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  } };
}

function seed(mem, title, ageDays, extra = {}) {
  const { id } = mem.upsertNode({
    kind: 'episodic', scope: 'project', scopeKey: PROJECT,
    title, body: '这是用于验证时间闸门的记忆正文。', ...extra
  });
  mem.run('UPDATE node SET created_at = ?, updated_at = ? WHERE id = ?', Date.now() - ageDays * DAY, Date.now() - ageDays * DAY, id);
  return id;
}

const ASK = { sessionId: 's-recent', project: PROJECT, agentKey: '', promptText: '时间闸门 记忆正文', turn: 1 };

test('默认 14 天：老记忆不进开局注入，最近的照常进', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const oldId = seed(mem, '第一天就记下的旧约定', 40);
    const freshId = seed(mem, '昨天刚记录的近事', 1);
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r, '应仍能召回最近的记忆');
    assert.ok(r.ids.includes(freshId), '最近记忆应被注入');
    assert.ok(!r.ids.includes(oldId), '40 天前的记忆不该自动注入');
  } finally {
    done();
  }
});

test('base 层同样受闸门约束：老的环境事实不自动注入', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const baseId = seed(mem, '用户长期偏好：产出放D盘', 90, { scope: 'global', scopeKey: '', category: 'preference', kind: 'policy' });
    const r = recall({ mem, cfg, ...ASK, includeBase: true });
    assert.ok(!r || !r.ids.includes(baseId), '90 天前的条目即使属于 base 层也不自动注入');
  } finally {
    done();
  }
});

test('设 recentDays=0 关闭闸门，回到旧行为', () => {
  const { mem, cfg, done } = makeMem({ recall: { recentDays: 0 } });
  try {
    const oldId = seed(mem, '第一天就记下的旧约定', 40);
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r.ids.includes(oldId), '关闭闸门后老记忆应重新可注入');
  } finally {
    done();
  }
});

test('memory_search 工具不受闸门影响，老记忆仍可被主动查到', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const oldId = seed(mem, '第一天就记下的旧约定', 40);
    const hits = mem.searchNodes('第一天就记下的旧约定', { limit: 10, project: PROJECT, sessionId: 's-recent', agentKey: '' });
    assert.ok(hits.some((h) => Number(h.id) === Number(oldId)), '工具查询应能查到老记忆');
    // 再确认 recall 确实把它挡在门外
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(!r || !r.ids.includes(oldId));
  } finally {
    done();
  }
});
