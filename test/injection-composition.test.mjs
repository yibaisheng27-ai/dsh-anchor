/**
 * 注入组合顺序回归：压缩后补发常备简报、再次命中、单轮总预算。
 *
 * 这三个机制都是 0.9.4 新增：前两项分别修正「压缩后简报缺席到下一次刷新」
 * 与「越相关越容易被去重到远处」，第三项给多块叠加的注入加总闸。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { apply } from '../index.js';
import { PLUGIN_NAME, SESSION_EVENTS } from '../lib/contracts.js';
import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const PREFERENCE = '请记住：一律用简体中文回复，不要使用英文。';
const UNRELATED = '帮我看看今天的天气预报';
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function injectedTextOf(decision) {
  const extra = decision.messages.slice(1).find((message) => message?.source?.kind === PLUGIN_NAME);
  if (!extra) return null;
  return Array.isArray(extra.content) ? extra.content.map((block) => block.text ?? '').join('\n') : String(extra.content ?? '');
}

function createHarness(recallOverrides = {}) {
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
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'injection-composition-'));
  const dbPath = path.join(dir, 'memory.db');
  apply(ctx, {
    dbPath,
    enabled: true,
    consolidate: { enabled: false },
    taskProfile: { enabled: false },
    dedupe: { enabled: false },
    capture: { snapshot: true, events: true, episodic: 'smart' },
    recall: { digest: false, profile: false, ...recallOverrides }
  });
  let seq = 0;
  return {
    dbPath,
    emit(type, data, session) {
      handlers.get('session/event')?.(session, { type, data, seq: (seq += 1) });
    },
    preStep(session, turn, prompt = UNRELATED) {
      const decision = { kind: 'continue', messages: [{ role: 'user', content: prompt }] };
      return handlers.get('agent/pre-step')(
        { step: 1, turn, agent: { session }, signal: {} },
        async () => decision
      );
    },
    recallDetails() {
      const db = new DatabaseSync(dbPath);
      try {
        return db
          .prepare("SELECT detail FROM activity WHERE type = 'recall' ORDER BY ts")
          .all()
          .map((row) => row.detail);
      } finally {
        db.close();
      }
    },
    cleanup() {
      try { dispose?.(); } catch { /* 关闭失败不影响断言 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

function seedPreference(harness, session) {
  harness.emit(SESSION_EVENTS.TURN_START, { turn: 1 }, session);
  harness.emit(SESSION_EVENTS.USER_MESSAGE, { content: PREFERENCE }, session);
  harness.emit(SESSION_EVENTS.ASSISTANT_MESSAGE, { content: '好的，已记下。' }, session);
  harness.emit(SESSION_EVENTS.TURN_END, {}, session);
}

function seedProjectNode(dbPath, node) {
  const mem = new Memory(normalizeConfig({ dbPath, dedupe: { enabled: false }, events: { retentionDays: 0 } }), noop);
  try {
    return mem.upsertNode({ scope: 'project', project: 'D:/demo', tags: [], confidence: 0.9, ...node });
  } finally {
    mem.close();
  }
}

test('压缩后下一轮补发常备简报，而不是等到下次周期刷新', async () => {
  const h = createHarness({ deltaInjection: { enabled: true, maxSeenLines: 400 } });
  const capture = { id: 'rebrief-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'rebrief-inject', header: { cwd: 'D:/demo' } };
  try {
    seedPreference(h, capture);

    const first = injectedTextOf(await h.preStep(inject, 1));
    assert.ok(first?.includes('常备记忆'), '首轮应注入常备简报');
    assert.ok(first.includes('简体中文'));

    assert.equal(injectedTextOf(await h.preStep(inject, 2)), null, '第 2 轮无新增内容应跳过');

    // 宿主压缩：简报所在消息可能已被裁掉
    h.emit(SESSION_EVENTS.COMPACTION_START, {}, inject);
    const after = injectedTextOf(await h.preStep(inject, 3));
    assert.ok(after, '压缩后必须重新注入，而不是等到 12 轮刷新');
    assert.ok(after.includes('常备记忆'), '压缩后应补发常备简报');
    assert.ok(after.includes('简体中文'), '补发内容应包含全局偏好');

    assert.equal(injectedTextOf(await h.preStep(inject, 4)), null, '补发只做一次，后续轮次不再重复');
  } finally {
    h.cleanup();
  }
});

test('再次命中：Top 相关条目沉底超过阈值后补回，发送后重新计时', async () => {
  const h = createHarness({
    briefing: false,
    deltaInjection: { enabled: true, maxSeenLines: 400, rehitNodes: 1, rehitAfterTurns: 2 }
  });
  const inject = { id: 'rehit-inject', header: { cwd: 'D:/demo' } };
  const PROMPT = '发版流程安排';
  try {
    seedProjectNode(h.dbPath, {
      kind: 'semantic',
      title: '发版流程安排',
      body: '上线前跑完整回归再发版。',
      salience: 0.9
    });

    const first = injectedTextOf(await h.preStep(inject, 1, PROMPT));
    assert.ok(first?.includes('发版流程安排'), '首轮应注入相关条目');
    assert.ok(!first.includes('【再次命中】'));

    assert.equal(injectedTextOf(await h.preStep(inject, 2, PROMPT)), null, '未超过阈值时仍按增量跳过');

    const rehit = injectedTextOf(await h.preStep(inject, 3, PROMPT));
    assert.ok(rehit?.includes('【再次命中】'), '距上次发送满 2 轮后应补回');
    assert.ok(rehit.includes('发版流程安排'));

    assert.equal(injectedTextOf(await h.preStep(inject, 4, PROMPT)), null, '补回后重新计时，下一轮不重复补');
    assert.ok(
      h.recallDetails().some((detail) => String(detail).includes('+rehit-1')),
      '活动日志应记录再次命中'
    );
  } finally {
    h.cleanup();
  }
});

test('单轮总预算按 recall > brief 的优先级取舍，并记录 +budget', async () => {
  const h = createHarness({
    briefing: true,
    briefingChars: 500,
    maxChars: 400,
    injectBudget: { enabled: true, maxChars: 200 }
  });
  const capture = { id: 'budget-capture', header: { cwd: 'D:/demo' } };
  const inject = { id: 'budget-inject', header: { cwd: 'D:/demo' } };
  const PROMPT = '发版流程安排';
  try {
    seedPreference(h, capture);
    seedProjectNode(h.dbPath, {
      kind: 'semantic',
      title: '发版流程安排',
      body: '上线前跑完整回归再发版，发版后还要做一次回滚演练并记录结果，确认没有遗留的配置差异。'.repeat(2),
      salience: 0.95
    });

    const text = injectedTextOf(await h.preStep(inject, 1, PROMPT));
    assert.ok(text, '预算内至少应保留本轮召回');
    assert.ok(text.includes('记忆参考'), '最高优先级块应保留');
    assert.ok(text.includes('发版流程安排'));
    assert.ok(!text.includes('常备记忆'), '预算不足时低优先级的简报块被丢弃');
    assert.ok(text.length <= 200, `总预算失效: ${text.length}`);
    assert.ok(
      h.recallDetails().some((detail) => String(detail).includes('+budget-1')),
      '活动日志应记录落选块数量'
    );
  } finally {
    h.cleanup();
  }
});
