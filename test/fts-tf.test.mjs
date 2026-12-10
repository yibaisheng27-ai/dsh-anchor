/**
 * FTS 词频回归（schema v6）：
 * v5 的 new Set 去重让 bm25 词频恒为 1，长文里重复出现的关键词与只出现一次同权。
 * v6 保留词频（单 token 上限 8 次），旧库打开时自动重建索引。
 */

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { Memory } from '../lib/db.js';
import { normalizeConfig } from '../lib/config.js';

const TMP_ROOT = path.join(os.tmpdir(), 'dsh-mem-test');
const noop = { debug() {}, info() {}, warn() {}, error() {} };

function makeMem() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'ftstf-'));
  const mem = new Memory(normalizeConfig({ dbPath: path.join(dir, 'memory.db'), dedupe: { enabled: false } }), noop);
  return { mem, dir, done: () => {
    try { mem.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
  } };
}

test('ftsTokens 保留词频，但单个 token 最多 8 次', () => {
  const { mem, done } = makeMem();
  try {
    const tokens = mem.ftsTokens('检索 检索 检索', '记忆库检索检索检索检索检索检索检索 面板', []).split(/\s+/);
    const count = (t) => tokens.filter((x) => x === t).length;
    assert.equal(count('检索'), 8, '出现 10 次的词应保留到上限 8');
    assert.equal(count('记忆'), 1, '只出现一次的词仍保留');
    assert.ok(tokens.includes('面板'));
  } finally {
    done();
  }
});

test('词频影响 bm25：反复命中关键词的条目排在前面', () => {
  const { mem, done } = makeMem();
  try {
    mem.upsertNode({
      kind: 'semantic', scope: 'global', category: 'note',
      title: '稀疏命中', body: '这是一段提到检索的普通记录。'
    });
    mem.upsertNode({
      kind: 'semantic', scope: 'global', category: 'note',
      title: '密集命中', body: ('检索检索检索检索检索检索 ').repeat(4) + '讲的就是检索这件事。'
    });
    const hits = mem.searchNodes('检索', { limit: 5, project: '', sessionId: 's', agentKey: '' });
    assert.ok(hits.length >= 2);
    const dense = hits.find((h) => h.title === '密集命中');
    const sparse = hits.find((h) => h.title === '稀疏命中');
    assert.ok(dense && sparse);
    assert.ok(dense.bm25 > sparse.bm25, `密集 ${dense.bm25} 应高于稀疏 ${sparse.bm25}`);
  } finally {
    done();
  }
});

test('schema v5 旧库打开后自动重建 fts 索引并升到 v6', () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'ftsold-'));
  const dbPath = path.join(dir, 'memory.db');
  try {
    // 先用完整 schema 建库并写一条，再把版本退回 v5、把索引改成旧的「去重词集」
    {
      const seed = new Memory(normalizeConfig({ dbPath, dedupe: { enabled: false } }), noop);
      seed.upsertNode({ kind: 'semantic', scope: 'global', title: '旧库条目', body: '检索检索检索', tags: [] });
      seed.close();
    }
    {
      const db = new DatabaseSync(dbPath);
      db.exec("UPDATE meta SET v='5' WHERE k='schema_version'");
      const row = db.prepare('SELECT node_id, tokens FROM node_fts LIMIT 1').get();
      const deduped = [...new Set(String(row.tokens).split(/\s+/))].join(' ');
      db.prepare('UPDATE node_fts SET tokens=? WHERE node_id=?').run(deduped, row.node_id);
      db.close();
    }
    const mem = new Memory(normalizeConfig({ dbPath }), noop);
    try {
      assert.equal(mem.getMeta('schema_version'), '6');
      const row = mem.get('SELECT tokens FROM node_fts WHERE node_id = 1');
      assert.ok(row, '旧库必须重建出 fts 行');
      const tokens = String(row.tokens).split(/\s+/);
      assert.equal(tokens.filter((t) => t === '检索').length, 3, '重建后应带词频，不是去重后的 1 次');
    } finally {
      mem.close();
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 文件锁 / safe-delete */ }
  }
});
