/**
 * 错误记忆必须退出注入池（2026-12-09）。
 *
 * 旧行为：memory_feedback(wrong) 只把 confidence 从 0.72 减到 0.47，节点仍 active，
 * 于是 recall 每轮继续把错误内容复述一遍（#501 实测 conf=0.47 / inject_count=2 / active）。
 * 现在：wrong 直接 archive（可被后续 useful 复活），outdated 行为保持不变。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'wrongfix-'));
  const mem = new Memory(
    normalizeConfig({
      dbPath: path.join(dir, 'memory.db'),
      dedupe: { enabled: false },
      events: { retentionDays: 0 }
    }),
    noop
  );
  return {
    mem,
    done: () => {
      try { mem.close?.(); } catch { /* Windows 文件锁 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  };
}

function addNode(mem, title) {
  return mem.upsertNode({
    kind: 'semantic',
    scope: 'global',
    title,
    body: title + ' 的正文内容。'
  }).id;
}

test('wrong 反馈直接归档，节点退出注入池', () => {
  const { mem, done } = makeMem();
  try {
    const id = addNode(mem, '被用户纠正的错误记忆');
    assert.equal(mem.getNode(id).status, 'active');

    mem.applyFeedback([id], 'wrong', '用户指出内容错误', 's1');

    const after = mem.getNode(id);
    assert.equal(after.status, 'archived', '错误记忆应立刻归档');
    assert.ok(after.valid_to !== null && after.valid_to !== undefined, '归档必须写 valid_to');
    assert.ok(Number(after.confidence) < 0.72, '置信度仍应下调');
  } finally { done(); }
});

test('归档后可被 useful 复活，且清掉 valid_to', () => {
  const { mem, done } = makeMem();
  try {
    const id = addNode(mem, '先判错后确认正确的记忆');
    mem.applyFeedback([id], 'wrong', '误判', 's1');
    assert.equal(mem.getNode(id).status, 'archived');

    mem.applyFeedback([id], 'useful', '其实是对的', 's1');
    const revived = mem.getNode(id);
    assert.equal(revived.status, 'active', 'useful 应复活节点');
    assert.equal(revived.valid_to, null, '复活必须清 valid_to，否则召回侧仍按过期过滤');
  } finally { done(); }
});

test('outdated 仍然归档（既有行为不回退）', () => {
  const { mem, done } = makeMem();
  try {
    const id = addNode(mem, '过时的环境事实');
    mem.applyFeedback([id], 'outdated', '已经换版本了', 's1');
    assert.equal(mem.getNode(id).status, 'archived');
  } finally { done(); }
});

test('wrong 会写进 feedback 表，便于以后审计', () => {
  const { mem, done } = makeMem();
  try {
    const id = addNode(mem, '带反馈记录的记忆');
    mem.applyFeedback([id], 'wrong', '记错了', 's1');
    const rows = mem.all('select signal, note from feedback where node_id = ?', id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].signal, 'wrong');
    assert.equal(rows[0].note, '记错了');
  } finally { done(); }
});
