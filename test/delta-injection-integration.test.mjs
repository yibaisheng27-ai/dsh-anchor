/**
 * 增量注入端到端：mock Cordis 宿主跑真实 apply()，连续多轮验证
 * 「首轮注入 → 重复轮跳过 → 压缩后重发完整 → 周期刷新到期重发 → 刷新轮回访
 * 未命中重点」，且召回记账不丢。
 *
 * 隔离：临时 DB 落在系统临时目录，结束自动删除，不碰真实记忆库。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { apply } from '../index.js';
import { PLUGIN_NAME, SESSION_EVENTS } from '../lib/contracts.js';
import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { DatabaseSync } from 'node:sqlite';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PREFERENCE = '请记住：一律用简体中文回复，不要使用英文。';
const PROMPT = '一律用简体中文回复';
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function injectedTextOf(decision) {
  const extra = decision.messages.slice(1).find((message) => message?.source?.kind === PLUGIN_NAME);
  if (!extra) return null;
  return Array.isArray(extra.content) ? extra.content.map((block) => block.text ?? '').join('\n') : String(extra.content ?? '');
}

/** 每个用例独立的 mock 宿主 + 临时 DB，互不串扰。 */
function createHarness(recallOverrides) {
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
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'delta-refresh-'));
  apply(ctx, {
    dbPath: path.join(dir, 'memory.db'),
    enabled: true,
    consolidate: { enabled: false },
    taskProfile: { enabled: false },
    capture: { snapshot: true, events: true, episodic: 'smart' },
    recall: { digest: false, profile: false, ...recallOverrides }
  });
  let seq = 0;
  return {
    dbPath: path.join(dir, 'memory.db'),
    emit(type, data, session) {
      handlers.get('session/event')?.(session, { type, data, seq: (seq += 1) });
    },
    preStep(session, turn, prompt = PROMPT) {
      const decision = { kind: 'continue', messages: [{ role: 'user', content: prompt }] };
      return handlers.get('agent/pre-step')(
        { step: 1, turn, agent: { session }, signal: {} },
        async () => decision
      );
    },
    recallDetails() {
      const db = new DatabaseSync(path.join(dir, 'memory.db'));
      const details = db
        .prepare("SELECT detail FROM activity WHERE type = 'recall' ORDER BY ts")
        .all()
        .map((row) => row.detail);
      db.close();
      return details;
    },
    cleanup() {
      try { dispose?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

/** 往记忆库写一条稳定可召回的长期偏好。 */
function seedPreference(harness, session) {
  harness.emit(SESSION_EVENTS.TURN_START, { turn: 1 }, session);
  harness.emit(SESSION_EVENTS.USER_MESSAGE, { content: PREFERENCE }, session);
  harness.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '好的，已记下。' }, session);
  harness.emit(SESSION_EVENTS.TURN_END, {}, session);
}

/**
 * 在同一 DB 上用真实写入路径造项目节点（raw INSERT 会绕过 FTS 索引）。
 * 节点之间、节点与 PREFERENCE 之间不得共享任何 CJK 双字组，否则
 * FTS OR 匹配会互相串扰，破坏「本轮只命中一个」的断言前提。
 */
function seedProjectNodes(dbPath, nodes) {
  const mem = new Memory(
    normalizeConfig({ dbPath, dedupe: { enabled: false }, events: { retentionDays: 0 } }),
    noop
  );
  try {
    return nodes.map((node) => Number(mem.upsertNode(node).id));
  } finally {
    mem.close();
  }
}

test('开启增量注入后重复轮不再推送，压缩后重发完整，召回照常记账', async () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'delta-integration-'));
  const dbPath = path.join(dir, 'memory.db');

  const handlers = new Map();
  let dispose = null;
  const ctx = {
    logger: { debug() {}, info() {}, warn() {} },
    effect(register) { dispose = register(); },
    on(event, handler) { handlers.set(event, handler); },
    systemPrompt: { section() {} },
    tools: { register() {} }
  };

  const sessionA = { id: 'delta-session-A', header: { cwd: 'D:/demo' } };
  const sessionB = { id: 'delta-session-B', header: { cwd: 'D:/demo' } };
  let seq = 0;
  const emit = (type, data, session = sessionA) =>
    handlers.get('session/event')?.(session, { type, data, seq: (seq += 1) });
  const preStep = (session, turn) => {
    const decision = { kind: 'continue', messages: [{ role: 'user', content: PROMPT }] };
    return handlers.get('agent/pre-step')(
      { step: 1, turn, agent: { session }, signal: {} },
      async () => decision
    );
  };

  try {
    apply(ctx, {
      dbPath,
      enabled: true,
      consolidate: { enabled: false },
      taskProfile: { enabled: false },
      capture: { snapshot: true, events: true, episodic: 'smart' },
      recall: {
        digest: false,
        profile: false,
        deltaInjection: { enabled: true, maxSeenLines: 400 }
      }
    });

    // 写入一条长期偏好，后续每轮用偏好原话追问，保证召回结果稳定
    emit(SESSION_EVENTS.TURN_START, { turn: 1 });
    emit(SESSION_EVENTS.USER_MESSAGE, { content: PREFERENCE });
    emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '好的，已记下。' });
    emit(SESSION_EVENTS.TURN_END, {});

    const first = injectedTextOf(await preStep(sessionB, 1));
    assert.ok(first, '首轮必须注入记忆简报');
    assert.ok(first.includes('简体中文'), '首轮应包含刚写入的偏好');

    const second = injectedTextOf(await preStep(sessionB, 2));
    assert.equal(second, null, '第二轮召回全是重复条目，应整条跳过注入');

    const third = injectedTextOf(await preStep(sessionB, 3));
    assert.equal(third, null, '第三轮仍应跳过');

    // 宿主裁剪上下文：清空指纹，下一轮必须重发完整内容
    emit(SESSION_EVENTS.COMPACTION_START, {}, sessionB);
    const afterCompaction = injectedTextOf(await preStep(sessionB, 4));
    assert.ok(afterCompaction, '压缩后必须重发完整简报');
    assert.ok(afterCompaction.includes('简体中文'), '压缩后重发内容应含偏好原文');

    // 跳过的轮次仍要记账：4 轮召回 = 4 条 recall 记录
    const db = new DatabaseSync(dbPath);
    const recalls = db.prepare('SELECT COUNT(*) n FROM recall').get().n;
    const details = db.prepare("SELECT detail FROM activity WHERE type = 'recall' ORDER BY ts").all().map((r) => r.detail);
    db.close();
    assert.ok(recalls >= 4, `召回记账缺失: ${recalls}`);
    assert.ok(details.some((d) => String(d).includes('+delta-skip')), '活动日志应记录跳过的增量轮次');
  } finally {
    try { dispose?.(); } catch { /* 关闭失败不影响断言 */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  }
});

test('refreshEveryTurns 到期轮整条重发并记 +delta-refresh，其余轮照常跳过', async () => {
  const capture = { id: 'refresh-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'refresh-inject', header: { cwd: 'D:/demo' } };
  const h = createHarness({
    deltaInjection: { enabled: true, maxSeenLines: 400, refreshEveryTurns: 3 }
  });
  try {
    seedPreference(h, capture);

    const first = injectedTextOf(await h.preStep(inject, 1));
    assert.ok(first?.includes('简体中文'), '首轮注入应包含偏好原文');
    assert.equal(injectedTextOf(await h.preStep(inject, 2)), null, '第 2 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 3)), null, '第 3 轮跳过（3-1=2 < 3）');

    const refreshed = injectedTextOf(await h.preStep(inject, 4));
    assert.ok(refreshed, '第 4 轮到期（4-1=3）必须重发完整简报');
    assert.ok(refreshed.includes('简体中文'), '刷新内容应包含偏好原文');
    assert.ok(!refreshed.includes('【回访】'), '未配置 revisitNodes 时不产生回访块');

    assert.equal(injectedTextOf(await h.preStep(inject, 5)), null, '刷新后重新起算，第 5 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 6)), null, '第 6 轮跳过');
    assert.ok(injectedTextOf(await h.preStep(inject, 7)), '第 7 轮（7-4=3）再次到期重发');

    const refreshCount = h.recallDetails().filter((d) => String(d).includes('+delta-refresh')).length;
    assert.equal(refreshCount, 2, `应恰好两次 +delta-refresh（第 4、7 轮），实际 ${refreshCount}`);
  } finally {
    h.cleanup();
  }
});

test('压缩重发构成新的刷新基线，周期从压缩后的完整注入重新起算', async () => {
  const capture = { id: 'refresh-compaction-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'refresh-compaction-inject', header: { cwd: 'D:/demo' } };
  const h = createHarness({
    deltaInjection: { enabled: true, maxSeenLines: 400, refreshEveryTurns: 4 }
  });
  try {
    seedPreference(h, capture);

    assert.ok(injectedTextOf(await h.preStep(inject, 1)), '首轮注入（基线=1）');
    assert.equal(injectedTextOf(await h.preStep(inject, 2)), null, '第 2 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 3)), null, '第 3 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 4)), null, '第 4 轮跳过（4-1=3 < 4）');
    assert.ok(injectedTextOf(await h.preStep(inject, 5)), '第 5 轮到期（5-1=4）重发（基线=5）');

    h.emit(SESSION_EVENTS.COMPACTION_START, {}, inject);
    assert.ok(injectedTextOf(await h.preStep(inject, 6)), '压缩后第 6 轮重发完整（新基线=6）');
    assert.equal(injectedTextOf(await h.preStep(inject, 7)), null, '第 7 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 8)), null, '第 8 轮跳过');
    assert.equal(injectedTextOf(await h.preStep(inject, 9)), null, '第 9 轮跳过（9-6=3 < 4）');
    assert.ok(injectedTextOf(await h.preStep(inject, 10)), '第 10 轮（10-6=4）按新基线到期重发');

    const refreshCount = h.recallDetails().filter((d) => String(d).includes('+delta-refresh')).length;
    assert.equal(refreshCount, 2, '压缩前后的 +delta-refresh 应各一次（第 5、10 轮）');
  } finally {
    h.cleanup();
  }
});

test('未配置 refreshEveryTurns：长会话只有首轮注入，不触发周期刷新', async () => {
  const capture = { id: 'refresh-default-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'refresh-default-inject', header: { cwd: 'D:/demo' } };
  const h = createHarness({
    deltaInjection: { enabled: true, maxSeenLines: 400 }
  });
  try {
    seedPreference(h, capture);

    assert.ok(injectedTextOf(await h.preStep(inject, 1)), '首轮注入');
    for (let turn = 2; turn <= 8; turn += 1) {
      assert.equal(injectedTextOf(await h.preStep(inject, turn)), null, `第 ${turn} 轮应保持跳过`);
    }
    const details = h.recallDetails().map(String);
    assert.ok(!details.some((d) => d.includes('+delta-refresh')), '默认关闭时不得出现 +delta-refresh');
  } finally {
    h.cleanup();
  }
});

test('刷新轮回访：早前注入、本轮未命中的项目条目以【回访】块带回近端', async () => {
  const capture = { id: 'revisit-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'revisit-inject', header: { cwd: 'D:/demo' } };
  const h = createHarness({
    deltaInjection: {
      enabled: true,
      maxSeenLines: 400,
      refreshEveryTurns: 3,
      revisitNodes: 4,
      revisitChars: 600
    }
  });
  // 两条词面完全不相交的项目条目：甲在刷新轮被召回，乙沉底后由回访带回
  const NODE_A = { kind: 'semantic', scope: 'project', project: 'D:/demo', title: '发版流程安排', body: '本项目上线前要跑完整回归再发版。', salience: 0.9 };
  const NODE_B = { kind: 'semantic', scope: 'project', project: 'D:/demo', title: '测试账号备注', body: '联调环境用公共账号登录后台。', salience: 0.85 };
  const PROMPT_A = '本项目上线前要跑完整回归';
  const PROMPT_B = '联调环境用公共账号';
  try {
    seedPreference(h, capture);
    const seeded = seedProjectNodes(h.dbPath, [NODE_A, NODE_B]);
    assert.equal(seeded.length, 2, '两条项目节点都应写入成功');

    const first = injectedTextOf(await h.preStep(inject, 1, PROMPT_A));
    assert.ok(first?.includes('发版流程安排'), '首轮应召回甲');
    assert.ok(!first.includes('【回访】'), '非刷新轮不产生回访块');

    const second = injectedTextOf(await h.preStep(inject, 2, PROMPT_B));
    assert.ok(second?.includes('测试账号备注'), '第 2 轮应召回乙');

    assert.equal(injectedTextOf(await h.preStep(inject, 3, PROMPT_B)), null, '第 3 轮重复，整条跳过');

    const refreshed = injectedTextOf(await h.preStep(inject, 4, PROMPT_A));
    assert.ok(refreshed, '第 4 轮到期重发');
    assert.ok(refreshed.includes('发版流程安排'), '刷新轮应再次召回甲');
    assert.ok(refreshed.includes('【回访】'), '乙未在本轮命中，应以回访块带回');
    assert.ok(refreshed.includes('测试账号备注'), '回访块应包含乙的条目');

    const details = h.recallDetails().map(String);
    assert.ok(details.some((d) => d.includes('+revisit-1')), '活动日志应记录 +revisit-1');
    assert.equal(details.filter((d) => d.includes('+delta-refresh')).length, 1, '仅第 4 轮一次刷新');
  } finally {
    h.cleanup();
  }
});
