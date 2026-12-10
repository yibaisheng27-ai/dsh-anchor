#!/usr/bin/env node
/**
 * 工作区迁移：把某个 project 作用域键下的记忆改挂到新路径。
 *
 * 记忆的 project 键是会话的 cwd 绝对路径，换了工作目录（或路径大小写、盘符变了）
 * 之后，这批记忆就再也召回不到。这个脚本把它们整体搬到新键下，同时重算
 * node_hash（hash 里含 scopeKey），避免下次写入时被当成另一条新记忆。
 *
 * 用法：
 *   node bin/migrate-scope.mjs --from "C:\Users\me\Documents\old-workspace" --to "D:\work\new-workspace"
 *   node bin/migrate-scope.mjs --from ... --to ... --dry-run     # 只报告，不落盘
 *   node bin/migrate-scope.mjs --from ... --to ... --db "/path/to/memory.db"
 *
 * 注意：--from 的子目录会保留相对层级搬到 --to 下（old\sub → new\sub）。
 * 目标键上已存在同标题节点时会跳过该条并报告，不覆盖、不合并。
 */

import path from 'node:path';

import { Memory, normalizeScopeKey, sameProjectKey } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';
import { sha1 } from '../lib/text.js';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const from = arg('from');
const to = arg('to');
const dryRun = process.argv.includes('--dry-run');
const dbOverride = arg('db');

if (!from || !to) {
  console.error('用法: node bin/migrate-scope.mjs --from <旧工作区路径> --to <新工作区路径> [--dry-run] [--db <库路径>]');
  process.exit(2);
}

const cfg = normalizeConfig(dbOverride ? { dbPath: dbOverride } : {});
const mem = new Memory(cfg, { debug() {}, info() {}, warn() {}, error() {} });
const normFrom = normalizeScopeKey(from);
const toBase = to.trim().replace(/[\\/]+$/, '');

function remap(key) {
  const norm = normalizeScopeKey(key);
  if (norm === normFrom) return toBase;
  if (norm.startsWith(`${normFrom}/`)) return toBase + norm.slice(normFrom.length);
  return null;
}

const nodes = mem.all("SELECT id, kind, title, scope_key, hash FROM node WHERE scope = 'project'").filter((row) =>
  sameProjectKey(row.scope_key, from)
);
const sessions = mem.all('SELECT id, project FROM session').filter((row) => row.project && sameProjectKey(row.project, from));

console.log(`旧键: ${from}`);
console.log(`新键: ${toBase}`);
console.log(`命中节点: ${nodes.length} 条，命中会话: ${sessions.length} 个${dryRun ? '（演练模式，不写盘）' : ''}`);

let moved = 0;
let skipped = 0;
mem.tx(() => {
  for (const row of nodes) {
    const nextKey = remap(row.scope_key);
    if (nextKey === null) {
      skipped += 1;
      continue;
    }
    const nextHash = sha1([row.kind, 'project', nextKey, String(row.title).toLowerCase()].join('|'));
    if (nextHash !== row.hash) {
      const clash = mem.get('SELECT id FROM node WHERE hash = ? AND id <> ?', nextHash, row.id);
      if (clash !== undefined) {
        skipped += 1;
        console.log(`  跳过 #${row.id}（目标键已有同标题节点 #${clash.id}）: ${String(row.title).slice(0, 40)}`);
        continue;
      }
    }
    if (!dryRun) {
      mem.run('UPDATE node SET scope_key = ?, hash = ?, updated_at = ? WHERE id = ?', nextKey, nextHash, Date.now(), row.id);
    }
    moved += 1;
  }
  if (!dryRun) {
    for (const row of sessions) {
      mem.run('UPDATE session SET project = ? WHERE id = ?', remap(row.project) ?? row.project, row.id);
    }
  }
});

console.log(`完成: 迁移 ${moved} 条，跳过 ${skipped} 条${dryRun ? '（未落盘）' : ''}`);
if (moved > 0 && !dryRun) console.log('提示: node_fts 不存 scope，无需重建；下次检索即可命中新键。');
mem.close();
