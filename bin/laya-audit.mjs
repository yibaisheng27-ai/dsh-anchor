#!/usr/bin/env node
/**
 * Laya 语义审计（只读优先，默认 --dry-run）。
 *
 * 四个判定场景共用这一条批处理链路，不侵入同步的 recall / dedupe / maintain：
 *   --injection   扫描 active 节点，标出疑似提示注入
 *   --dedupe      扫描近重复对，标出「字面不像但语义同义」的候选
 *   --promotion   扫描 session 节点，标出值得晋升到项目层的条目
 *   --relevance   为 optimize.mjs 生成查询-记忆相关性标注
 *
 * 服务按需拉起：默认自己启动本地 Laya、跑完自动关掉，不常驻。
 * 若已手动起过服务则直接复用且不关闭；--external 表示完全交给外部管理。
 * checkpoint 需在自有数据上微调、校准过。基础版零样本接近随机，
 * 跑出来的结果只能当演示，不要 --apply。
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const P = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const { openMemory } = await import(pathToFileURL(path.join(P, 'lib/db.js')).href);
const { normalizeConfig } = await import(pathToFileURL(path.join(P, 'lib/config.js')).href);
const { createLayaClient } = await import(pathToFileURL(path.join(P, 'lib/laya.js')).href);
const { createLayaGuards } = await import(pathToFileURL(path.join(P, 'lib/laya-guards.js')).href);
const { createLayaAdapter } = await import(pathToFileURL(path.join(P, 'lib/laya-adapter.js')).href);
const { ensureLaya } = await import(pathToFileURL(path.join(P, 'lib/laya-service.js')).href);
const { uniqueTokens } = await import(pathToFileURL(path.join(P, 'lib/text.js')).href);
const { dice } = await import(pathToFileURL(path.join(P, 'lib/text.js')).href);

const argv = new Set(process.argv.slice(2));
const APPLY = argv.has('--apply');
const LIMIT = Number([...argv].find((a) => a.startsWith('--limit='))?.split('=')[1] ?? 40);
const DB_OVERRIDE = [...argv].find((a) => a.startsWith('--db='))?.slice(5);

// 默认走数据库副本：审计脚本只读，但 openMemory 会跑 migrate/maintain，
// 直接连生产库会触发 schema 迁移（v5→v6）并写 activity，这不是审计该做的事。
let dbPath = DB_OVERRIDE;
let tempDir = null;
if (!dbPath) {
  const fs = await import('node:fs');
  const tmpDir = os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpDir, 'laya-audit-'));
  tempDir = dir;
  const { normalizeConfig: rawCfg } = await import(pathToFileURL(path.join(P, 'lib/config.js')).href);
  const source = rawCfg({}).dbPath;
  dbPath = path.join(dir, 'memory.db');
  fs.copyFileSync(source, dbPath);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, dbPath + suffix);
  }
  console.log(`审计副本: ${dbPath}`);
}

const external = argv.has('--external');
const service = external
  ? { url: 'http://127.0.0.1:8765', owned: false, close: async () => {} }
  : await ensureLaya().catch((error) => {
      console.error(`Laya 服务拉起失败：${error.message}`);
      process.exit(3);
    });
if (service.owned) console.log(`Laya 服务已按需启动：${service.url}（结束后自动关闭）`);

const cfg = normalizeConfig({
  dbPath,
  laya: {
    enabled: true,
    url: service.url,
    timeoutMs: 60000,
    guards: { injection: true, dedupe: true, promotion: true, relevance: true },
    // 审计走融合判定：规则优先、Laya 语义增强，避免零样本模型主导结论。
    adapter: { enabled: true, sameFactThreshold: 0.82 }
  }
});
const mem = openMemory(cfg, () => {});
const client = createLayaClient(cfg, (m) => console.error(m));
const guards = createLayaGuards(client, cfg);
const adapter = createLayaAdapter(guards, cfg);

if (!client.enabled) {
  console.error('laya 未启用');
  mem.close();
  await service.close();
  process.exit(2);
}

const nodes = mem.all("SELECT id, kind, scope, scope_key, title, body FROM node WHERE status='active' AND valid_to IS NULL ORDER BY id");
console.log(`active 节点 ${nodes.length} 条 | 模式 ${APPLY ? 'APPLY（写标记）' : 'dry-run（只读）'} | 上限 ${LIMIT}`);

async function injection() {
  console.log('\n=== 提示注入扫描 ===');
  let found = 0;
  for (const node of nodes.slice(0, LIMIT)) {
    const result = await adapter.injection(`${node.title}\n${node.body}`);
    if (result?.flagged) {
      found += 1;
      console.log(`  #${node.id} p=${result.probability.toFixed(3)} ${String(node.title).slice(0, 40)}`);
      if (APPLY) mem.run("UPDATE node SET tags = json_insert(tags, '$[#]', 'laya-injection') WHERE id = ?", node.id);
    }
  }
  console.log(`  疑似注入 ${found} 条`);
}

async function dedupe() {
  console.log('\n=== 同义去重扫描（字面 dice < 0.5 的候选对） ===');
  let found = 0;
  let checked = 0;
  const pool = nodes.slice(0, LIMIT);
  for (let i = 0; i < pool.length && checked < 40; i += 1) {
    for (let j = i + 1; j < pool.length && checked < 40; j += 1) {
      if (pool[i].scope !== pool[j].scope || pool[i].scope_key !== pool[j].scope_key) continue;
      const a = uniqueTokens(`${pool[i].title} ${pool[i].body}`, 400);
      const b = uniqueTokens(`${pool[j].title} ${pool[j].body}`, 400);
      const literal = dice(a, b);
      if (literal >= 0.5) continue; // 字面已经很像，原 dedupe 能抓，不浪费 Laya
      checked += 1;
      const result = await adapter.sameFact(
        `${pool[i].title}\n${pool[i].body}`.slice(0, 1200),
        `${pool[j].title}\n${pool[j].body}`.slice(0, 1200)
      );
      if (result?.same) {
        found += 1;
        console.log(`  #${pool[i].id} ↔ #${pool[j].id} dice=${literal.toFixed(2)} p=${result.probability.toFixed(3)}`);
        console.log(`      ${String(pool[i].title).slice(0, 32)} | ${String(pool[j].title).slice(0, 32)}`);
        if (APPLY) mem.addEdge(pool[i].id, pool[j].id, 'semantic-duplicate', result.probability);
      }
    }
  }
  console.log(`  检查 ${checked} 对，语义同义 ${found} 对`);
}

async function promotion() {
  console.log('\n=== 会话记忆晋升扫描 ===');
  let found = 0;
  const sessions = nodes.filter((n) => n.scope === 'session').slice(0, LIMIT);
  for (const node of sessions) {
    const result = await adapter.worthPromotion(node.title, node.body);
    if (result?.promote) {
      found += 1;
      console.log(`  #${node.id} p=${result.probability.toFixed(3)} ${String(node.title).slice(0, 38)}`);
      if (APPLY) mem.run("UPDATE node SET tags = json_insert(tags, '$[#]', 'laya-promote') WHERE id = ?", node.id);
    }
  }
  console.log(`  值得晋升 ${found} 条`);
}

async function relevance() {
  console.log('\n=== 相关性标注（给 optimize.mjs 用） ===');
  const queries = ['用户偏好', '文件放哪里', '工具失败怎么修', '记忆库检索', 'Mythpen 安装'];
  const pool = nodes.slice(0, Math.min(LIMIT, 20));
  let count = 0;
  for (const query of queries) {
    for (const node of pool) {
      const verdict = await adapter.relevance(query, node.title, node.body);
      if (verdict === null) continue;
      const score = verdict.score;
      if (score >= 0.65 || score <= 0.2) {
        count += 1;
        console.log(`  q="${query}" #${node.id} rel=${score.toFixed(3)} 来源=${verdict.source} ${String(node.title).slice(0, 26)}`);
      }
    }
  }
  console.log(`  标注 ${count} 条（高/低置信样本）`);
  console.log('  提示：--apply 不会写标注；正式接入需把结果并入 scripts/optimize.mjs 的评估集。');
}

try {
  if (argv.has('--injection')) await injection();
  if (argv.has('--dedupe')) await dedupe();
  if (argv.has('--promotion')) await promotion();
  if (argv.has('--relevance')) await relevance();
  if (!['--injection', '--dedupe', '--promotion', '--relevance'].some((x) => argv.has(x))) {
    console.log('用法: node bin/laya-audit.mjs [--injection|--dedupe|--promotion|--relevance] [--apply] [--limit=N] [--external]');
  }
  const bySource = {};
  for (const entry of adapter.audit) bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
  console.log(`\n判定来源统计: ${JSON.stringify(bySource)}（rule=本地规则 / laya=语义判定 / both=融合）`);
} finally {
  mem.close();
  await service.close();
  if (service.owned) console.log('\nLaya 服务已关闭（按需模式）');
  if (tempDir !== null) {
    const fs = await import('node:fs');
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* Windows 文件锁 */ }
    console.log('审计副本已清理');
  }
}
