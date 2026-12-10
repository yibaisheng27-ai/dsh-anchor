import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatAgeDays,
  formatApproxTokens,
  formatBytes,
  formatConfidence,
  formatCount,
  formatDuration,
  formatPercent
} from '../lib/text.js';
import { renderLine, recall } from '../lib/recall.js';
import { profile } from '../lib/profile.js';
import { captureSnapshot } from '../lib/snapshot.js';
import { sessionDigest } from '../lib/digest.js';

// ---------- 计数：非法值 / 负数 / 0 / 大数 ----------

test('formatCount 千位分隔，非法值与负数回落 0', () => {
  assert.equal(formatCount(12345), '12,345');
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(-3), '0');
  assert.equal(formatCount(NaN), '0');
  assert.equal(formatCount(Infinity), '0');
  assert.equal(formatCount(undefined), '0');
  assert.equal(formatCount('42'), '42');
});

test('formatPercent 钳制 0~1，非法值回落 0%', () => {
  assert.equal(formatPercent(0.5), '50%');
  assert.equal(formatPercent(1.5), '100%');
  assert.equal(formatPercent(-1), '0%');
  assert.equal(formatPercent(undefined), '0%');
  assert.equal(formatPercent(NaN), '0%');
});

test('formatDuration 毫秒/秒分档，非法值回落 0 毫秒', () => {
  assert.equal(formatDuration(0), '0 毫秒');
  assert.equal(formatDuration(999), '999 毫秒');
  assert.equal(formatDuration(1500), '1.5 秒');
  assert.equal(formatDuration(-10), '0 毫秒');
  assert.equal(formatDuration(undefined), '0 毫秒');
});

test('formatConfidence 两位小数，越界钳制，非法值回落 0.00', () => {
  assert.equal(formatConfidence(0.8), '0.80');
  assert.equal(formatConfidence(2), '1.00');
  assert.equal(formatConfidence(-1), '0.00');
  assert.equal(formatConfidence(undefined), '0.00');
});

test('formatAgeDays 不再出现「0 天前」，边界一律「今天」', () => {
  assert.equal(formatAgeDays(0), '今天');
  assert.equal(formatAgeDays(0.4), '今天');
  assert.equal(formatAgeDays(1), '1 天前');
  assert.equal(formatAgeDays(3.6), '4 天前');
  assert.equal(formatAgeDays(-2), '今天');
  assert.equal(formatAgeDays(NaN), '今天');
});

test('formatBytes 小于 1 KB 用字节，非法值回落 0 字节', () => {
  assert.equal(formatBytes(0), '0 字节');
  assert.equal(formatBytes(512), '512 字节');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(undefined), '0 字节');
});

test('formatApproxTokens 统一「约 N token」，大数千位分隔', () => {
  assert.equal(formatApproxTokens(0), '约 0 token');
  assert.equal(formatApproxTokens(69102), '约 69,102 token');
  assert.equal(formatApproxTokens(undefined), '约 0 token');
});

// ---------- 关键文案：本土化措辞 ----------

test('工具经验行：全角冒号、中文单位、无 ms/半角括号', () => {
  const node = {
    id: 1, kind: 'tool', scope: 'project', scope_key: 'D:/demo', category: 'tool',
    title: '构建工具', body: '使用 dotnet build', tags: '[]', confidence: 0.9,
    salience: 0.6, evidence: 2, stability: 365, polarity: 1, status: 'active',
    valid_to: null, source_ref: null, use_count: 0, inject_count: 0,
    created_at: Date.now() - 86400000, updated_at: Date.now() - 86400000
  };
  assert.equal(renderLine(node, 240), '- [项目·工具] 构建工具 — 使用 dotnet build');
});

test('认识态标签与过期提示共存时不再出现「0 天前」', () => {
  const node = {
    id: 2, kind: 'policy', scope: 'global', scope_key: '', category: 'preference',
    title: '旧偏好', body: '旧内容', tags: '[]', confidence: 0.9,
    salience: 0.6, evidence: 2, stability: 1, polarity: 1, status: 'active',
    valid_to: null, source_ref: null, use_count: 0, inject_count: 0,
    created_at: Date.now() - 1000, updated_at: Date.now() - 1000
  };
  const line = renderLine(node, 240, 'hypothesis');
  assert.ok(line.includes('|hypothesis]'));
  if (line.includes('记录')) assert.ok(!line.includes('0 天前'));
});

test('自检输出：KB 单位与全角冒号（只读文本，不改状态标签）', () => {
  const src = read(new URL('../bin/check.mjs', import.meta.url));
  assert.ok(src.includes(' KB'));
  assert.ok(src.includes('结果：'));
  assert.ok(src.includes('说明：'));
  assert.ok(src.includes(' OK / '), 'OK/WARN/FAIL 汇总格式保持不变');
});

// ---------- 对外行为兼容：历史基线锚点 ----------

test('历史标记 +delta- 系列在 hooks.js 中完整保留', () => {
  const src = read(new URL('../lib/hooks.js', import.meta.url));
  for (const mark of ['+delta-', '+delta-reset', '+delta-refresh', '+delta-skip', '+revisit-', '+briefing', '+profile', '+digest', '+static', 'tier=']) {
    assert.ok(src.includes(mark), `历史标记缺失：${mark}`);
  }
});

test('digest / snapshot 注入文案保持历史基线字面（逐字段等价）', () => {
  const digest = read(new URL('../lib/digest.js', import.meta.url));
  const snap = read(new URL('../lib/snapshot.js', import.meta.url));
  assert.ok(digest.includes('`第${row.turn}轮`'));
  assert.ok(digest.includes('`工具×${row.tools}`'));
  assert.ok(snap.includes('`第${row.turn}轮`'));
  assert.ok(snap.includes('`工具×${row.tools}`'));
  assert.ok(snap.includes('【会话快照】第 ${firstTurn}–${turn} 轮'));
});

test('runtime.js 活动日志保留 ${reason}:第${turn}轮 前缀', () => {
  const src = read(new URL('../lib/runtime.js', import.meta.url));
  assert.ok(src.includes('`${reason}:第${turn}轮/'));
});

test('工具契约枚举值未被本土化改写', () => {
  const src = read(new URL('../lib/tools.js', import.meta.url));
  for (const value of ["'useful', 'wrong', 'outdated'", "'archive', 'delete'", "['global', 'project', 'session']"]) {
    assert.ok(src.includes(value), `枚举值被改动：${value}`);
  }
});


// node:fs 是内置模块，用同步读取即可；这里用显式 import 更清晰
import { readFileSync } from 'node:fs';
function read(file) {
  return readFileSync(file, 'utf8');
}
