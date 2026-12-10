/**
 * 预算下限回归：低预算 + 长中文正文时，旧实现把整条候选跳过，
 * 导致 recall / briefing 直接返回 null（用户配了预算却一条都拿不到）。
 *
 * 修法：单行超出本层/全局预算时按剩余字节截断装入，而不是整条丢弃。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { recall, briefing } from '../lib/recall.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const noop = { debug() {}, info() {}, warn() {}, error() {} };
const LONG_CN = '这是一段很长的中文正文用于测试预算截断行为，检索关键词记忆库面板动画显卡渲染。'.repeat(14);

function makeMem(recallCfg = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'budgetfloor-'));
  const cfg = normalizeConfig({
    dbPath: path.join(dir, 'memory.db'),
    dedupe: { enabled: false },
    events: { retentionDays: 0 },
    recall: recallCfg
  });
  const mem = new Memory(cfg, noop);
  for (let i = 0; i < 8; i += 1) {
    mem.upsertNode({
      kind: 'semantic',
      scope: 'global',
      title: `测试条目编号${i}关于检索预算的长标题`,
      body: LONG_CN,
      category: 'note'
    });
  }
  return {
    mem,
    cfg,
    done: () => {
      try { mem.close?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

const ASK = { sessionId: 's', project: '', agentKey: '', promptText: '测试条目 检索预算', turn: 1 };

test('低预算 + 长中文正文：recall 不再返回 null，且不超字节预算', () => {
  const { mem, cfg, done } = makeMem({ maxChars: 500, maxBytes: 2000, maxNodes: 8 });
  try {
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r, '旧实现这里会得到 null');
    assert.ok(r.ids.length >= 1, '至少要装入一条');
    assert.ok(Buffer.byteLength(r.text) <= 2000, '不能超字节预算');
    assert.ok(r.text.includes('测试条目'), '截断后仍能看出是哪条记忆');
  } finally {
    done();
  }
});

test('极小预算（320 字节下限）也能装入一条，不因标题就放弃', () => {
  const { mem, cfg, done } = makeMem({ maxChars: 120, maxBytes: 320, maxNodes: 8 });
  try {
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r, '极小预算下也不该整轮为空');
    assert.ok(r.ids.length >= 1);
    assert.ok(Buffer.byteLength(r.text) <= 320);
  } finally {
    done();
  }
});

test('briefing 低预算同样按剩余字节截断，而不是整条跳过', () => {
  const { mem, cfg, done } = makeMem({ briefingChars: 200, briefingBytes: 400 });
  try {
    const b = briefing({ mem, cfg, project: '' });
    assert.ok(b, '旧实现这里会得到 null');
    assert.ok(b.ids.length >= 1);
    assert.ok(Buffer.byteLength(b.text) <= 400);
  } finally {
    done();
  }
});

test('字符预算截断后 ids 同步收缩，不把用户没看到的节点标记为已注入', () => {
  const { mem, cfg, done } = makeMem({ maxChars: 500, maxBytes: 10000, maxNodes: 8 });
  try {
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r);
    assert.ok(r.ids.length < 8, '字符预算确实截断了候选');
    for (const id of r.ids) {
      const node = mem.getNode(id);
      assert.ok(r.text.includes(String(node.title).slice(0, 10)), `#${id} 没出现在注入文本里却留在 ids 中`);
    }
    assert.equal(r.layers.length, r.ids.length, 'layers 必须与 ids 同长');
  } finally {
    done();
  }
});

test('默认预算下仍按完整正文注入，截断逻辑不改变正常路径', () => {
  const { mem, cfg, done } = makeMem();
  try {
    const r = recall({ mem, cfg, ...ASK });
    assert.ok(r);
    assert.ok(Buffer.byteLength(r.text) <= 3200);
    assert.ok(r.text.includes('测试条目编号'), '默认预算下正文完整可读（renderLine 自身的省略号不算预算截断）');
    assert.ok(!r.truncated, '预算信封不该报告截断');
  } finally {
    done();
  }
});
