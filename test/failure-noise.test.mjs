import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolFailure, buildReasoningLesson, isNoisyFailure } from '../lib/capture.js';

const NOISE = [
  'the user rejected tool "pwsh"',
  '[sandbox: file access denied under read-only mode]',
  'Permission denied: D:/某些路径',
  'operation was cancelled by user'
];

test('环境/权限类失败不产出工具失败记忆', () => {
  for (const msg of NOISE) {
    assert.equal(isNoisyFailure(msg), true, msg);
    assert.equal(buildToolFailure('pwsh', msg, 'D:/proj'), null, msg);
  }
});

test('真实执行失败仍产出记忆', () => {
  const out = buildToolFailure('node', 'SyntaxError: unexpected token at line 3', 'D:/proj');
  assert.ok(out, '实质错误仍要记住');
  assert.equal(out.tags.includes('tool-error'), true);
});

const repair =
  '刚才的 command not found 是因为在错误目录执行了 node scripts/optimize.mjs。问题在路径不对，' +
  '我应该先切到项目根目录，再用绝对路径重试，而不是继续猜路径。';

test('推理教训保留真实修复信号（噪声过滤只作用于 toolFailures 入库）', () => {
  const state = {
    failures: [{ tool: 'bash', message: 'command not found: node scripts/optimize.mjs', index: 0 }],
    reasoningParts: [repair],
    tools: [{ name: 'bash', ok: false }, { name: 'bash', ok: true }],
    assistantAfterFailure: true
  };
  assert.ok(buildReasoningLesson(state, { enabled: true }), '有修复信号应产出教训');
  // 无修复信号时不产出（教训提炼自身的硬门槛，与噪声过滤无关）
  const noRepair = {
    ...state,
    reasoningParts: ['只是随便看看，暂时没有结论。'],
    tools: [{ name: 'bash', ok: false }]
  };
  assert.equal(buildReasoningLesson(noRepair, { enabled: true }), null);
});

test('非噪声失败仍产出教训', () => {
  const state = {
    failures: [{ tool: 'bash', message: 'command not found: node scripts/optimize.mjs', index: 0 }],
    reasoningParts: [repair],
    tools: [{ name: 'bash', ok: false }, { name: 'bash', ok: true }],
    assistantAfterFailure: true
  };
  assert.ok(buildReasoningLesson(state, { enabled: true }), '可复用教训保留');
});
