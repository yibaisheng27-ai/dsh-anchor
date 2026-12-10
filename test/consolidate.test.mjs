/**
 * 整理（consolidate）冷路径回归。
 *
 * 覆盖 2026-11-15 修复的三类缺陷：
 *  - 失败/解析失败不再推进窗口游标（旧实现会让一批 episode 永久失去整理机会）；
 *  - 成功时游标取本批最后一条的时间（整理期间新写入的 episode 不会被跳过）；
 *  - backlog 超过单批上限时最老优先分批消化，prompt 预算不足也不丢「已有记忆」块。
 */
import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { consolidate, summaryPrompt } from '../lib/consolidate.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const RETRY_KEY = 'summary_retry:';

function harness(overrides = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'consolidate-'));
  const cfg = normalizeConfig({
    dbPath: path.join(dir, 'memory.db'),
    dedupe: { enabled: false },
    ...overrides
  });
  const mem = new Memory(cfg, () => {});
  return {
    cfg,
    mem,
    cleanup() {
      try { mem.close(); } catch { /* 已关闭 */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    }
  };
}

function seedSession(mem, sessionId, turns = 6) {
  mem.ensureSession(sessionId, 'D:/work');
  mem.setSession(sessionId, { summarized_upto_turn: 0 });
  mem.run('UPDATE session SET turns = ? WHERE id = ?', turns, sessionId);
}

let seq = 0;
function seedEpisode(mem, sessionId, tag, createdAt, body = '') {
  seq += 1;
  const result = mem.upsertNode({
    kind: 'episodic',
    scope: 'session',
    scopeKey: sessionId,
    project: 'D:/work',
    title: `第 ${seq} 轮：记录 ${tag}`,
    body: body || `会话记录 ${tag} 的细节内容。`,
    tags: [],
    confidence: 0.9,
    salience: 0.35,
    session: sessionId,
    seq,
    sourceRef: `${sessionId}#${seq}`
  });
  mem.run('UPDATE node SET created_at = ? WHERE id = ?', createdAt, result.id);
  return { id: Number(result.id), createdAt };
}

function createCtx(reply, options = {}) {
  const prompts = [];
  return {
    prompts,
    get(name) {
      if (name !== 'llm') return undefined;
      return {
        async *stream(request) {
          prompts.push(request.messages[0].content[0].text);
          if (options.failCode) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: options.failCode } } };
            return;
          }
          yield { type: 'text-delta', text: reply };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }
      };
    }
  };
}

const OK_REPLY = JSON.stringify({
  facts: [{ title: '整理出的事实', body: '来自本轮工作记录的稳定结论' }],
  preferences: [],
  workflows: [],
  tool_notes: []
});

function run(mem, cfg, ctx, sessionId, inFlight = new Set()) {
  return consolidate({
    ctx,
    mem,
    cfg,
    sessionId,
    project: 'D:/work',
    getRoute: () => ({ provider: 'mock', model: 'mock' }),
    inFlight,
    logger: () => {}
  });
}

test('成功时游标只推进到本批最后一条，整理期间新写入的 episode 下一批仍会被整理', async () => {
  const h = harness();
  try {
    const sessionId = 's-cursor';
    seedSession(h.mem, sessionId, 6);
    const base = Date.now() - 3_600_000;
    seedEpisode(h.mem, sessionId, 'alpha1', base);
    seedEpisode(h.mem, sessionId, 'alpha2', base + 1000);
    const third = seedEpisode(h.mem, sessionId, 'alpha3', base + 2000);

    const ctx1 = createCtx(OK_REPLY);
    const out1 = await run(h.mem, h.cfg, ctx1, sessionId);
    assert.equal(out1.written, 1);
    let session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, third.createdAt);
    assert.equal(session.summarized_upto_turn, 6);
    assert.match(ctx1.prompts[0], /alpha1/);

    // 整理请求在途期间又写入了一条：它的 created_at 大于游标，不能被吞掉。
    const fourth = seedEpisode(h.mem, sessionId, 'alpha4', base + 3000);
    h.mem.run('UPDATE session SET turns = ? WHERE id = ?', 12, sessionId);

    const ctx2 = createCtx(OK_REPLY);
    await run(h.mem, h.cfg, ctx2, sessionId);
    session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, fourth.createdAt);
    assert.equal(session.summarized_upto_turn, 12);
    assert.match(ctx2.prompts[0], /alpha4/);
    assert.doesNotMatch(ctx2.prompts[0], /alpha1/);
  } finally {
    h.cleanup();
  }
});

test('失败不推进窗口并进入退避，同一批记录重试后仍能整理', async () => {
  const h = harness();
  try {
    const sessionId = 's-fail';
    seedSession(h.mem, sessionId, 6);
    const base = Date.now() - 3_600_000;
    seedEpisode(h.mem, sessionId, 'beta1', base);
    const second = seedEpisode(h.mem, sessionId, 'beta2', base + 1000);

    const fail = createCtx('', { failCode: 'AUTH' });
    const out1 = await run(h.mem, h.cfg, fail, sessionId);
    assert.equal(out1.skipped, 'error');
    let session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, null, '失败不得推进窗口游标');
    assert.ok(Number(h.mem.getMeta(RETRY_KEY + sessionId)) > 0, '失败要记录退避时间');
    assert.equal(session.summary_calls, 0);

    const tooSoon = await run(h.mem, h.cfg, createCtx(OK_REPLY), sessionId);
    assert.equal(tooSoon.skipped, 'retry-backoff');
    assert.equal(h.mem.getSession(sessionId).last_summary_at, null);

    h.mem.run('DELETE FROM meta WHERE k = ?', RETRY_KEY + sessionId);
    const ok = createCtx(OK_REPLY);
    const out2 = await run(h.mem, h.cfg, ok, sessionId);
    assert.equal(out2.written, 1);
    session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, second.createdAt);
    assert.match(ok.prompts[0], /beta1/);
    assert.match(ok.prompts[0], /beta2/);
  } finally {
    h.cleanup();
  }
});

test('解析失败记账但不推进窗口，下一轮仍然重试同一批', async () => {
  const h = harness();
  try {
    const sessionId = 's-unparsable';
    seedSession(h.mem, sessionId, 6);
    const base = Date.now() - 3_600_000;
    seedEpisode(h.mem, sessionId, 'gamma1', base);
    const second = seedEpisode(h.mem, sessionId, 'gamma2', base + 1000);

    const broken = createCtx('这不是 JSON');
    const out1 = await run(h.mem, h.cfg, broken, sessionId);
    assert.equal(out1.skipped, 'unparsable');
    let session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, null);
    assert.equal(session.summary_calls, 1);
    assert.equal(h.mem.budget().summary_calls, 1);
    assert.ok(Number(h.mem.getMeta(RETRY_KEY + sessionId)) > 0);

    h.mem.run('DELETE FROM meta WHERE k = ?', RETRY_KEY + sessionId);
    const ok = createCtx(OK_REPLY);
    await run(h.mem, h.cfg, ok, sessionId);
    session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, second.createdAt);
    assert.match(ok.prompts[0], /gamma1/);
    assert.match(ok.prompts[0], /gamma2/);
  } finally {
    h.cleanup();
  }
});

test('backlog 超过单批上限时最老优先，分两批全部消化', async () => {
  const h = harness();
  try {
    const sessionId = 's-batch';
    seedSession(h.mem, sessionId, 6);
    const base = Date.now() - 3_600_000;
    const episodes = [];
    for (let index = 1; index <= 25; index += 1) {
      const tag = `ep-${String(index).padStart(2, '0')}`;
      episodes.push(seedEpisode(h.mem, sessionId, tag, base + index * 1000));
    }

    const ctx1 = createCtx(OK_REPLY);
    await run(h.mem, h.cfg, ctx1, sessionId);
    assert.match(ctx1.prompts[0], /ep-01/);
    assert.match(ctx1.prompts[0], /ep-20/);
    assert.doesNotMatch(ctx1.prompts[0], /ep-21/);
    let session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, episodes[19].createdAt);
    assert.equal(session.summarized_upto_turn, 0, '还有积压时不推进轮次闸门');

    const ctx2 = createCtx(OK_REPLY);
    await run(h.mem, h.cfg, ctx2, sessionId);
    assert.match(ctx2.prompts[0], /ep-21/);
    assert.match(ctx2.prompts[0], /ep-25/);
    assert.doesNotMatch(ctx2.prompts[0], /ep-01/);
    session = h.mem.getSession(sessionId);
    assert.equal(session.last_summary_at, episodes[24].createdAt);
    assert.equal(session.summarized_upto_turn, 6);
  } finally {
    h.cleanup();
  }
});

test('prompt 预算不足时先压记录，「已有记忆」参考块必须保留', async () => {
  const h = harness({ consolidate: { maxInputChars: 4000 } });
  try {
    const sessionId = 's-budget';
    seedSession(h.mem, sessionId, 6);
    for (let index = 1; index <= 5; index += 1) {
      h.mem.upsertNode({
        kind: 'policy',
        scope: 'global',
        title: `长期偏好 ${index}：一律用简体中文回复第 ${index} 条`,
        body: `用户要求一律用简体中文回复，这是第 ${index} 条长期偏好。`,
        tags: ['user-preference'],
        confidence: 0.8,
        salience: 0.7
      });
    }
    const base = Date.now() - 3_600_000;
    const filler = '这条记录用于填充预算，确保记录部分装不下全部批次。'.repeat(12);
    for (let index = 1; index <= 20; index += 1) {
      seedEpisode(h.mem, sessionId, `pad-${String(index).padStart(2, '0')}`, base + index * 1000, filler);
    }

    const ctx = createCtx(OK_REPLY);
    await run(h.mem, h.cfg, ctx, sessionId);
    const prompt = ctx.prompts[0];
    assert.ok(prompt.length <= 4000, `prompt 超预算：${prompt.length}`);
    assert.match(prompt, /已有记忆（只是/);
    assert.match(prompt, /工作记录/);
    assert.ok(prompt.indexOf('已有记忆（只是') < prompt.indexOf('工作记录：'));
    assert.match(prompt, /pad-01/);
    assert.doesNotMatch(prompt, /pad-20/);
    const session = h.mem.getSession(sessionId);
    assert.ok(session.last_summary_at < base + 20 * 1000, '游标只推进到实际装入的最后一条');
    assert.equal(session.summarized_upto_turn, 0);
  } finally {
    h.cleanup();
  }
});

test('summaryPrompt 把已有记忆放在工作记录之前', () => {
  const prompt = summaryPrompt(['[第 1 轮：x] y'], ['#7 [policy] 已有偏好']);
  assert.ok(prompt.indexOf('已有记忆（只是') >= 0);
  assert.ok(prompt.indexOf('已有记忆（只是') < prompt.indexOf('工作记录：'));
  assert.ok(prompt.indexOf('工作记录：') < prompt.indexOf('[第 1 轮：x]'));
});
