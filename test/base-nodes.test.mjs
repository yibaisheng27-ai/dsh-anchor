/**
 * L1 常备池回归：baseNodes 在全局常备之外纳入项目级 env / preference，
 * 且 preference 恒排在 env 之前（salience 再高也不能把约定挤出简报），
 * 其他项目与普通项目条目不可见。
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

test('baseNodes：项目级 preference / env 入池，preference 优先，跨项目不可见', () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'base-nodes-'));
  const mem = new Memory(
    normalizeConfig({
      dbPath: path.join(dir, 'memory.db'),
      dedupe: { enabled: false },
      events: { retentionDays: 0 }
    }),
    noop
  );
  try {
    mem.upsertNode({ kind: 'policy', scope: 'global', title: '全局偏好回复语言', body: '一律用简体中文回复。', salience: 0.6 });
    mem.upsertNode({ kind: 'semantic', scope: 'project', project: 'D:/alpha', category: 'preference', title: 'alpha 命名约定', body: '模块名一律小写中划线。', salience: 0.4 });
    mem.upsertNode({ kind: 'semantic', scope: 'project', project: 'D:/alpha', category: 'env', title: 'alpha 部署端口', body: '上线端口 8422。', salience: 0.9 });
    mem.upsertNode({ kind: 'semantic', scope: 'project', project: 'D:/beta', category: 'preference', title: 'beta 命名约定', body: '模块名一律驼峰。', salience: 0.9 });
    mem.upsertNode({ kind: 'semantic', scope: 'project', project: 'D:/alpha', title: 'alpha 一次发版事故', body: '发版后回滚一次。' });

    const titles = mem.baseNodes('D:/alpha', 8).map((node) => node.title);
    assert.ok(titles.includes('全局偏好回复语言'), '全局常备仍在池中');
    assert.ok(titles.includes('alpha 命名约定'), '项目级 preference 入池');
    assert.ok(titles.includes('alpha 部署端口'), '项目级 env 入池');
    assert.ok(!titles.includes('beta 命名约定'), '其他项目的约定不可见');
    assert.ok(!titles.includes('alpha 一次发版事故'), '普通项目条目不进常备池');

    const prefIdx = titles.indexOf('alpha 命名约定');
    const envIdx = titles.indexOf('alpha 部署端口');
    assert.ok(prefIdx !== -1 && envIdx !== -1 && prefIdx < envIdx, 'preference 恒在 env 之前，不受 salience 影响');

    const capped = mem.baseNodes('D:/alpha', 2);
    assert.equal(capped.length, 2);
    assert.ok(capped.every((node) => node.category === 'preference'), 'limit 收紧时先保约定，环境事实让位');
  } finally {
    mem.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  }
});
