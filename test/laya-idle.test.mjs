/**
 * 闲置分类整理回归：输出阶段不判断 / 闲置计时 / 跑完休眠 / 分类留痕。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createLayaIdle, selectCandidates, shouldOverride, IDLE_DEFAULTS
} from '../lib/laya-idle.js';
import { normalizeConfig } from '../lib/config.js';

const node = (id, category, confidence = 0.55, tags = '[]') => ({
  id, category, confidence, tags, title: `t${id}`, body: `b${id}`, status: 'active', valid_to: null
});

function makeDeps(extra = {}) {
  const timers = new Set();
  const log = [];
  const closed = [];
  let disposed = false;
  const cfg = normalizeConfig({
    laya: { enabled: true, idle: { enabled: true, idleMs: 60000, ...extra } }
  });
  const deps = {
    timers, log: (m) => log.push(m), getDisposed: () => disposed,
    cfg,
    mem: {
      all: () => [],
      run: () => {},
      addActivity: () => {}
    },
    ensureLaya: async () => ({
      url: 'http://127.0.0.1:1', owned: true,
      close: async () => { closed.push(1); }
    })
  };
  return {
    deps, timers, log, closed,
    setDisposed: (v) => { disposed = v; },
    idle: createLayaIdle(deps)
  };
}

test('默认关闭：未显式开启时 bump 不建定时器', () => {
  const timers = new Set();
  const cfg = normalizeConfig({ laya: { enabled: true } });
  const idle = createLayaIdle({
    mem: {}, cfg, timers, getDisposed: () => false, log: () => {}
  });
  assert.equal(idle.enabled, false);
  idle.bump();
  assert.equal(timers.size, 0);
});

test('bump 重置计时器，多次 bump 只保留一个', () => {
  const ctx = makeDeps();
  ctx.idle.bump();
  assert.equal(ctx.timers.size, 1);
  ctx.idle.bump();
  ctx.idle.bump();
  assert.equal(ctx.timers.size, 1);
  ctx.idle.stop();
  assert.equal(ctx.timers.size, 0);
});

test('闲置时长必须下限 60 秒（不会误触发）', () => {
  const cfg = normalizeConfig({ laya: { enabled: true, idle: { enabled: true, idleMs: 100 } } });
  assert.equal(cfg.laya.idle.idleMs, 60000);
});

test('候选筛选：低置信、非保护类、未整理过', () => {
  const nodes = [
    node(1, 'tool', 0.55),
    node(2, 'project', 0.95),
    node(3, 'incident', 0.55),
    node(4, 'note', 0.55, '["laya-cat:tool"]'),
    node(5, 'env', 0.55, '["laya-was:note"]'),
    { ...node(6, 'tool', 0.55), status: 'archived' }
  ];
  const picked = selectCandidates(nodes, { minConfidence: 0.8, maxNodes: 20 });
  assert.deepEqual(picked.map((n) => n.id), [1]);
});

test('覆盖判定：只在高置信且分类变化时覆盖', () => {
  assert.equal(shouldOverride('tool', 'env', 0.9, 0.8, 0.55), true);
  assert.equal(shouldOverride('tool', 'env', 0.6, 0.8, 0.55), false, '低置信不覆盖');
  assert.equal(shouldOverride('tool', 'tool', 0.9, 0.8, 0.55), false, '分类相同不覆盖');
  assert.equal(shouldOverride('tool', 'incident', 0.9, 0.8, 0.55), false, '模型不该输出 incident');
  assert.equal(shouldOverride('tool', 'env', 0.9, 0.8, 0.95), false, '原分类高置信不覆盖');
});

test('runOnce 不调用服务（无候选时）', async () => {
  const ctx = makeDeps();
  const out = await ctx.idle.runOnce();
  assert.deepEqual(out, { processed: 0, changed: 0, ruleFixed: 0, modelFixed: 0, modelCalls: 0 });
  assert.equal(ctx.closed.length, 0, '无候选无需拉起服务');
});

test('disposed 后 bump 不建定时器', () => {
  const ctx = makeDeps();
  ctx.setDisposed(true);
  ctx.idle.bump();
  assert.equal(ctx.timers.size, 0);
});

test('IDLE_DEFAULTS 是 5 分钟', () => {
  assert.equal(IDLE_DEFAULTS.idleMs, 5 * 60 * 1000);
});

test('测试会话不排闲置整理定时器', () => {
  const ctx = makeDeps();
  ctx.idle.bump('session-test-abc', true);
  assert.equal(ctx.timers.size, 0, '测试会话不得排后台任务');
});

test('跨会话活动取消老会话排队任务', () => {
  const ctx = makeDeps();
  ctx.idle.bump('session-A', false);
  assert.equal(ctx.timers.size, 1, 'A 会话排了一个');
  ctx.idle.bump('session-B', false);
  assert.equal(ctx.timers.size, 1, 'B 会话只保留一个，A 的已被取消');
});

test('同会话重复 bump 只保留最新 timer', () => {
  const ctx = makeDeps();
  ctx.idle.bump('session-A', false);
  const first = [...ctx.timers][0];
  ctx.idle.bump('session-A', false);
  const second = [...ctx.timers][0];
  assert.equal(ctx.timers.size, 1);
  assert.notEqual(first, second, '旧 timer 被取消，换成新的');
});
