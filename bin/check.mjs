#!/usr/bin/env node
/**
 * 不依赖 DSH 宿主的自检 CLI（只读）。
 *
 * 参照 dsh-session-superagent/bin/check.mjs（装完可跑、不靠插件自身工具证明插件已装）
 * 与 dsh-plugin-health 的「只读体检」思路。
 *
 * 约束：不创建/修改任何文件，不打开可写 DB，不启动面板，不执行包内脚本或外部命令，
 * 不打印任何凭据、记忆正文或日志内容；只报告存在性、可读性与结构完整性。
 * 退出码：0 = 全部通过（可有 WARN），1 = 存在 FAIL。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JSON_MODE = process.argv.includes('--json');
const checks = [];
const record = (name, status, detail) => checks.push({ name, status, detail });
let schemaVersion = '?';

function exists(relative) {
  return fs.existsSync(path.join(ROOT, relative));
}

function checkRequiredFiles() {
  const required = [
    'index.js',
    'package.json',
    'cordis.patch.yml',
    'icon.svg',
    'locale/zh.json',
    'locale/en.json',
    'types/index.d.ts',
    'types/contracts.d.ts',
    'types/config.d.ts',
    'README.md',
    'CHANGELOG.md',
    'SECURITY.md',
    'lib/contracts.js',
    'lib/config.js',
    'lib/logger.js',
    'lib/runtime-state.js',
    'lib/runtime.js',
    'lib/hooks.js',
    'lib/db.js',
    'lib/recall.js',
    'lib/scoring.js',
    'lib/graph.js',
    'lib/text.js',
    'lib/tools.js',
    'lib/tuning.js',
    'lib/task-profile.js',
    'lib/capture.js',
    'lib/consolidate.js',
    'lib/snapshot.js',
    'lib/digest.js',
    'lib/profile.js',
    'lib/categories.js',
    'test/config.test.mjs',
    'test/contracts.test.mjs',
    'test/refactor-equivalence.test.mjs',
    'bin/check.mjs',
    'scripts/optimize.mjs'
  ];
  const missing = required.filter((file) => !exists(file));
  record('必需文件', missing.length === 0 ? 'OK' : 'FAIL', missing.length === 0 ? `${required.length} 项齐全` : `缺失：${missing.join('、')}`);
}

function checkManifest() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const ok =
      pkg.type === 'module' &&
      pkg.exports?.['.'] === './index.js' &&
      typeof pkg.dsh?.bundle?.patch === 'string' &&
      exists(pkg.dsh.bundle.patch.replace(/^\.\//, '')) &&
      Number(pkg.engines?.node?.match(/\d+/)?.[0] ?? 0) >= 22;
    record('包清单', ok ? 'OK' : 'FAIL', ok ? `${pkg.name}@${pkg.version} · engines ${pkg.engines.node}` : '入口/exports/dsh.patch/engines 有一项不符合预期');
    return pkg;
  } catch (error) {
    record('包清单', 'FAIL', `package.json 无法解析：${error?.message ?? error}`);
    return null;
  }
}

function checkPatch() {
  try {
    const text = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
    const ok = text.includes('- insert:') && text.includes("name: 'dsh-anchor'") && text.includes('dbPath:');
    record('挂载配置', ok ? 'OK' : 'WARN', ok ? 'insert / name / dbPath 均在位（值未改动）' : '未识别到预期字段，请人工核对');
  } catch (error) {
    record('挂载配置', 'FAIL', `cordis.patch.yml 读取失败：${error?.message ?? error}`);
  }
}

async function checkModules() {
  const files = fs.readdirSync(path.join(ROOT, 'lib')).filter((file) => file.endsWith('.js')).sort();
  const failed = [];
  for (const file of files) {
    try {
      await import(pathToFileURL(path.join(ROOT, 'lib', file)).href);
    } catch (error) {
      failed.push(`${file}: ${error?.message ?? error}`);
    }
  }
  try {
    await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
  } catch (error) {
    failed.push(`index.js: ${error?.message ?? error}`);
  }
  record('模块可加载', failed.length === 0 ? 'OK' : 'FAIL', failed.length === 0 ? `${files.length + 1} 个模块导入成功` : failed.join(' | '));
}

async function checkContracts() {
  try {
    const c = await import(pathToFileURL(path.join(ROOT, 'lib', 'contracts.js')).href);
    const cfg = await import(pathToFileURL(path.join(ROOT, 'lib', 'config.js')).href);
    const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
    schemaVersion = c.SCHEMA_VERSION ?? '?';
    const normalized = cfg.normalizeConfig({});
    // 工具数与 buildTools 实际返回比对，不再硬编码数字（2026-12-05 缺陷审查 2.5）
    const toolsMod = await import(pathToFileURL(path.join(ROOT, 'lib', 'tools.js')).href);
    const liveTools = toolsMod
      .buildTools({ mem: {}, cfg: normalized, logger() {} })
      .map((tool) => tool.name);
    const toolsMatch =
      liveTools.length === c.TOOL_NAME_LIST.length &&
      liveTools.every((name, i) => name === c.TOOL_NAME_LIST[i]);
    const ok =
      plugin.name === c.PLUGIN_NAME &&
      c.SOURCE_KIND === c.PLUGIN_NAME &&
      toolsMatch &&
      new Set(c.ACTIVITY_VALUES).size === c.ACTIVITY_VALUES.length &&
      normalized.taskProfile.enabled === false &&
      normalized.recall.maxNodes === 8;
    record(
      '契约与配置',
      ok ? 'OK' : 'FAIL',
      ok
        ? `工具 ${c.TOOL_NAME_LIST.length} 个（与 buildTools 一致）/ 活动 ${c.ACTIVITY_VALUES.length} 类 / 分档默认关闭`
        : `契约常量或默认配置不一致（契约 ${c.TOOL_NAME_LIST.length} 个工具，实际 ${liveTools.length} 个）`
    );
    return normalized;
  } catch (error) {
    record('契约与配置', 'FAIL', `契约校验异常：${error?.message ?? error}`);
    return null;
  }
}

function checkDatabase(cfg) {
  if (!cfg) return;
  const dbPath = cfg.dbPath;
  if (!fs.existsSync(dbPath)) {
    record('记忆数据库', 'WARN', '数据库文件尚不存在（首次启动由插件创建，属正常）');
    return;
  }
  let handle;
  try {
    handle = fs.openSync(dbPath, 'r');
    const header = Buffer.alloc(16);
    fs.readSync(handle, header, 0, 16, 0);
    const ok = header.toString('ascii', 0, 15) === 'SQLite format 3';
    const size = fs.statSync(dbPath).size;
    record('记忆数据库', ok ? 'OK' : 'FAIL', ok ? `SQLite 头校验通过 · ${(size / 1024).toFixed(0)} KB · 契约登记 schema v${schemaVersion}` : '文件不是有效的 SQLite 数据库');
  } catch (error) {
    record('记忆数据库', 'FAIL', `只读校验失败：${error?.message ?? error}`);
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle); } catch { /* ignore */ }
    }
  }
}

function checkSidecars(cfg) {
  if (!cfg) return;
  const dir = path.dirname(cfg.dbPath);
  const tuningFile = path.join(dir, 'tuning.json');
  if (fs.existsSync(tuningFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tuningFile, 'utf8'));
      const count = Object.keys(parsed?.params ?? {}).length;
      record('自调参文件', 'OK', `tuning.json 可解析 · v${parsed?.version ?? '?'} · ${count} 个参数（不打印值）`);
    } catch {
      record('自调参文件', 'WARN', 'tuning.json 损坏；插件会按空参数优雅降级');
    }
  } else {
    record('自调参文件', 'OK', '未启用自调参（tuning.json 不存在）');
  }
  const panel = cfg.panel?.exe;
  record('查询面板', panel && fs.existsSync(panel) ? 'OK' : 'WARN', panel && fs.existsSync(panel) ? '面板可执行文件在位（未启动）' : '面板未构建或未就位；不影响核心记忆功能');
}

async function checkColdNodes(cfg) {
  if (!cfg || !fs.existsSync(cfg.dbPath)) return;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const categories = await import(pathToFileURL(path.join(ROOT, 'lib', 'categories.js')).href);
    // 只读连接统计 L3 冷节点（active 且从未被注入、且已超类别 TTL）。
    // TTL 判定复用 categories.js 的 ageDaysOf/TTL_DAYS，避免第二份口径。
    const db = new DatabaseSync(cfg.dbPath, { readOnly: true });
    let rows;
    try {
      rows = db
        .prepare("SELECT category, created_at, updated_at, last_verified_at FROM node WHERE status = 'active' AND inject_count = 0")
        .all();
    } finally {
      db.close();
    }
    const now = Date.now();
    const cold = rows.filter((row) => {
      const ttl = categories.TTL_DAYS[row.category ?? 'note'] ?? 180;
      return ttl > 0 && categories.ageDaysOf(row, now) > ttl;
    }).length;
    const detail =
      rows.length === 0
        ? '没有状态为 active 且从未被注入的节点（L3 冷节点 0 条）'
        : `状态为 active 且从未被注入 ${rows.length} 条 · 其中超过 TTL 的冷节点 ${cold} 条（只观测，不处理）`;
    record('冷节点观测', 'OK', detail);
  } catch (error) {
    record('冷节点观测', 'WARN', `统计不可用（不影响其它检查）：${error?.message ?? error}`);
  }
}

async function main() {
  checkRequiredFiles();
  checkManifest();
  checkPatch();
  await checkModules();
  const cfg = await checkContracts();
  checkDatabase(cfg);
  await checkColdNodes(cfg);
  checkSidecars(cfg);

  const failed = checks.filter((item) => item.status === 'FAIL');
  const warned = checks.filter((item) => item.status === 'WARN');
  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, checks, failed: failed.length, warned: warned.length }, null, 2)}\n`);
  } else {
    process.stdout.write('集体记忆数据库 · 只读自检\n');
    for (const item of checks) process.stdout.write(`  [${item.status.padEnd(4)}] ${item.name}: ${item.detail}\n`);
    process.stdout.write(`结果：${failed.length === 0 ? '通过' : '未通过'} · ${checks.length - failed.length - warned.length} OK / ${warned.length} WARN / ${failed.length} FAIL\n`);
    process.stdout.write('说明：本工具只读，不创建或修改任何文件；如需验证行为，请运行 npm test。\n');
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

await main();
