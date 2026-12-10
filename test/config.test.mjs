/**
 * 配置边界回归：把优化前散落在各个分支里的默认值与钳制规则显式钉住。
 *
 * 参照 dsh-proactive/lib/config.js（resolveConfig 坏值回退默认）与
 * dsh-proactive/lib/settings.js（封闭键集 + clamp 对齐注释）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { CONFIG_DEFAULTS, normalizeConfig, resolveDbPath, tuningDirOf } from '../lib/config.js';
import { DB_PATH_ENV, DEFAULT_DB_PATH } from '../lib/contracts.js';

function withoutEnv(fn) {
  const saved = process.env[DB_PATH_ENV];
  delete process.env[DB_PATH_ENV];
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[DB_PATH_ENV];
    else process.env[DB_PATH_ENV] = saved;
  }
}

test('默认配置：路径、开关与关键数值与优化前一致', () => {
  withoutEnv(() => {
    const cfg = normalizeConfig({});
    // 发布版不内置任何具体机器的路径：这里断言「能推导出一个绝对路径」，
    // 而不是等于某个写死的常量。DSH_MEMORY_DB 未设置、配置未指定时，
    // resolveDbPath 落在 <DSH_HOME 或 ~/.dsh>/anchor/memory.db。
    assert.equal(typeof cfg.dbPath, 'string');
    assert.ok(path.isAbsolute(cfg.dbPath), 'dbPath 应是绝对路径');
    assert.ok(cfg.dbPath.endsWith('memory.db'), 'dbPath 应指向 memory.db');
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.taskProfile.enabled, false, '分档默认关闭，关闭时走旧路径');
    assert.equal(cfg.capture.episodic, 'smart');
    assert.equal(cfg.capture.snapshotChars, 2000);
    assert.equal(cfg.recall.maxNodes, 8);
    assert.equal(cfg.recall.maxBytes, 3200);
    assert.equal(cfg.recall.digestMode, 'auto');
    assert.equal(cfg.recall.deterministicLookup.enabled, true);
    assert.equal(cfg.recall.deterministicLookup.minTitleChars, 4);
    assert.deepEqual(cfg.recall.deterministicLookup.categories, ['preference']);
    assert.deepEqual(cfg.recall.deterministicLookup.kinds, ['policy']);
    assert.equal(cfg.recall.weights, undefined);
    assert.equal(cfg.consolidate.everyTurns, 6);
    assert.equal(cfg.events.retentionDays, 0);
  });
});

test('非法值回落默认、越界值钳到边界', () => {
  const cfg = normalizeConfig({
    capture: { snapshotChars: 'abc', snapshotTurns: -1, episodic: 'nope', episodeTtlDays: 'x' },
    recall: { digestMode: 'nope', digestEveryTurns: 0, deterministicLookup: { minTitleChars: 999, maxNodes: 0 } },
    taskProfile: { enabled: true, shortUntilTurn: 'oops', longFromTurn: 999, deep: { checkpointEveryTurns: 1 } }
  });
  assert.equal(cfg.capture.snapshotChars, 2000);
  assert.equal(cfg.capture.snapshotTurns, 2);
  assert.equal(cfg.capture.episodic, 'smart');
  assert.equal(cfg.capture.episodeTtlDays, 14);
  assert.equal(cfg.recall.digestMode, 'auto');
  assert.equal(cfg.recall.digestEveryTurns, 2);
  assert.equal(cfg.recall.deterministicLookup.minTitleChars, 20);
  assert.equal(cfg.recall.deterministicLookup.maxNodes, 1);
  assert.equal(cfg.taskProfile.shortUntilTurn, 9);
  assert.equal(cfg.taskProfile.longFromTurn, 30);
  assert.equal(cfg.taskProfile.deep.checkpointEveryTurns, 2);
});

test('未知权重键被丢弃，合法权重保留为数字', () => {
  const cfg = normalizeConfig({ recall: { weights: { text: '0.7', bogus: 9 } } });
  assert.deepEqual(cfg.recall.weights, { text: 0.7 });
});

test('dbPath 优先级：显式配置 > 环境变量 > 推导默认', () => {
  const saved = process.env[DB_PATH_ENV];
  try {
    delete process.env[DB_PATH_ENV];
    const derived = resolveDbPath({});
    assert.ok(path.isAbsolute(derived), '未配置时应推导出绝对路径');
    assert.ok(derived.endsWith('memory.db'), '推导结果应指向 memory.db');
    process.env[DB_PATH_ENV] = 'D:/env/memory.db';
    assert.equal(resolveDbPath({}), 'D:/env/memory.db');
    assert.equal(resolveDbPath({ dbPath: 'D:/explicit/m.db' }), 'D:/explicit/m.db');
    assert.equal(normalizeConfig({}).dbPath, path.resolve('D:/env/memory.db'));
    assert.equal(tuningDirOf({}), path.resolve('D:/env'));
  } finally {
    if (saved === undefined) delete process.env[DB_PATH_ENV];
    else process.env[DB_PATH_ENV] = saved;
  }
});

test('CONFIG_DEFAULTS 与 normalizeConfig({}) 逐项对齐（抽样）', () => {
  withoutEnv(() => {
    const cfg = normalizeConfig({});
    assert.equal(cfg.recall.maxChars, CONFIG_DEFAULTS.recall.maxChars);
    assert.equal(cfg.recall.mmrLambda, CONFIG_DEFAULTS.recall.mmrLambda);
    assert.equal(cfg.dedupe.threshold, CONFIG_DEFAULTS.dedupe.threshold);
    assert.equal(cfg.consolidate.maxTokensPerDay, CONFIG_DEFAULTS.consolidate.maxTokensPerDay);
    assert.equal(cfg.taskProfile.shortUntilTurn, CONFIG_DEFAULTS.taskProfile.shortUntilTurn[2]);
    assert.equal(cfg.taskProfile.deep.checkpointEveryTurns, CONFIG_DEFAULTS.taskProfile.deep.checkpointEveryTurns[2]);
  });
});
