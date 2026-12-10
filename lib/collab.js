/**
 * 协同层（2026-12-05）：跨 agent 交接单与共享任务板。
 *
 * 与记忆条目的边界：
 *  - node 表（长期记忆）仍然只允许 DSH 写入，质量由单一入口把关；
 *  - handoff / task 两张表是「协作消息」，所有 agent 都要能写，否则协同不成立。
 *
 * 两张表都落在同一个 memory.db 里，additive 创建，不改动既有 schema，
 * 不影响 node / event / recall / activity 的任何行为。
 */
import { normalizeSpace, redact, truncate } from './text.js';

export const HANDOFF_STATUS = Object.freeze(['open', 'acked', 'done', 'dropped']);
export const TASK_STATUS = Object.freeze(['open', 'claimed', 'blocked', 'done']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS handoff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  task_id INTEGER,
  title TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  todo TEXT NOT NULL DEFAULT '',
  blockers TEXT NOT NULL DEFAULT '',
  memory_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  acked_at INTEGER,
  acked_by TEXT
);
CREATE INDEX IF NOT EXISTS handoff_to ON handoff(to_agent, status);
CREATE INDEX IF NOT EXISTS handoff_project ON handoff(project, ts);

CREATE TABLE IF NOT EXISTS task (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  owner TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL DEFAULT '',
  memory_ids TEXT NOT NULL DEFAULT '[]',
  handoff_id INTEGER
);
CREATE INDEX IF NOT EXISTS task_project ON task(project, status);
CREATE INDEX IF NOT EXISTS task_owner ON task(owner, status);
`;

const clean = (value, max) => truncate(normalizeSpace(redact(String(value ?? ''))), max);

/** 写入前统一过一遍脱敏与长度限制；id 列表只留正整数。 */
function idList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const id = Number(item);
    if (Number.isInteger(id) && id > 0 && !out.includes(id)) out.push(id);
    if (out.length >= 20) break;
  }
  return out;
}

function parseIds(text) {
  try {
    const value = JSON.parse(String(text ?? '[]'));
    return Array.isArray(value) ? value.filter((id) => Number.isInteger(id) && id > 0) : [];
  } catch {
    return [];
  }
}

function rowToHandoff(row) {
  return {
    id: row.id,
    ts: row.ts,
    from: row.from_agent,
    to: row.to_agent,
    project: row.project,
    taskId: row.task_id ?? null,
    title: row.title,
    state: row.state,
    todo: row.todo,
    blockers: row.blockers,
    memoryIds: parseIds(row.memory_ids),
    status: row.status,
    ackedAt: row.acked_at ?? null,
    ackedBy: row.acked_by ?? null
  };
}

function rowToTask(row) {
  return {
    id: row.id,
    ts: row.ts,
    updatedAt: row.updated_at,
    project: row.project,
    title: row.title,
    detail: row.detail,
    owner: row.owner,
    status: row.status,
    createdBy: row.created_by,
    memoryIds: parseIds(row.memory_ids),
    handoffId: row.handoff_id ?? null
  };
}

/** 建表；重复调用安全。多进程同时启动时靠 busy_timeout 排队。 */
export function ensureCollabSchema(mem) {
  mem.db.exec(SCHEMA);
}

export function createHandoff(mem, { from, to, project = '', taskId = null, title, state = '', todo = '', blockers = '', memoryIds = [] }) {
  const fromAgent = clean(from, 40);
  const toAgent = clean(to, 40);
  const titleText = clean(title, 200);
  if (fromAgent.length === 0) throw new Error('from 不能为空');
  if (toAgent.length === 0) throw new Error('to 不能为空');
  if (titleText.length === 0) throw new Error('title 不能为空');
  const now = Date.now();
  const result = mem.run(
    `INSERT INTO handoff(ts, from_agent, to_agent, project, task_id, title, state, todo, blockers, memory_ids, status)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
    now,
    fromAgent,
    toAgent,
    clean(project, 200),
    Number.isInteger(Number(taskId)) && Number(taskId) > 0 ? Number(taskId) : null,
    titleText,
    clean(state, 800),
    clean(todo, 800),
    clean(blockers, 400),
    JSON.stringify(idList(memoryIds))
  );
  return rowToHandoff(mem.get('SELECT * FROM handoff WHERE id = ?', Number(result.lastInsertRowid)));
}

export function listHandoffs(mem, { to = '', from = '', project = '', status = '', limit = 20 } = {}) {
  const where = [];
  const params = [];
  if (String(to ?? '').trim().length > 0) {
    where.push('to_agent = ?');
    params.push(clean(to, 40));
  }
  if (String(from ?? '').trim().length > 0) {
    where.push('from_agent = ?');
    params.push(clean(from, 40));
  }
  if (String(project ?? '').trim().length > 0) {
    where.push('project = ?');
    params.push(clean(project, 200));
  }
  if (HANDOFF_STATUS.includes(status)) {
    where.push('status = ?');
    params.push(status);
  }
  const cap = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 20));
  const sql = `SELECT * FROM handoff${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC LIMIT ?`;
  return mem.all(sql, ...params, cap).map(rowToHandoff);
}

export function ackHandoff(mem, { id, by, status = 'acked' }) {
  const handoffId = Number(id);
  if (!Number.isInteger(handoffId) || handoffId <= 0) throw new Error('id 必须是正整数');
  if (!HANDOFF_STATUS.includes(status)) throw new Error(`status 必须是 ${HANDOFF_STATUS.join(' / ')}`);
  const row = mem.get('SELECT * FROM handoff WHERE id = ?', handoffId);
  if (row === undefined) throw new Error(`交接单不存在：#${handoffId}`);
  const now = Date.now();
  mem.run('UPDATE handoff SET status = ?, acked_at = ?, acked_by = ? WHERE id = ?', status, now, clean(by, 40), handoffId);
  return rowToHandoff(mem.get('SELECT * FROM handoff WHERE id = ?', handoffId));
}

export function createTask(mem, { project = '', title, detail = '', owner = '', createdBy = '', memoryIds = [], handoffId = null }) {
  const titleText = clean(title, 200);
  if (titleText.length === 0) throw new Error('title 不能为空');
  const now = Date.now();
  const result = mem.run(
    `INSERT INTO task(ts, updated_at, project, title, detail, owner, status, created_by, memory_ids, handoff_id)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    now,
    now,
    clean(project, 200),
    titleText,
    clean(detail, 1200),
    clean(owner, 40),
    owner ? 'claimed' : 'open',
    clean(createdBy, 40),
    JSON.stringify(idList(memoryIds)),
    Number.isInteger(Number(handoffId)) && Number(handoffId) > 0 ? Number(handoffId) : null
  );
  return rowToTask(mem.get('SELECT * FROM task WHERE id = ?', Number(result.lastInsertRowid)));
}

/**
 * 认领与状态更新。owner 传空字符串表示释放认领（回到 open）。
 * 认领是「先到先得」：已被别人认领的任务拒绝覆盖，除非 force=true。
 */
export function updateTask(mem, { id, owner, status, detail, force = false }) {
  const taskId = Number(id);
  if (!Number.isInteger(taskId) || taskId <= 0) throw new Error('id 必须是正整数');
  const row = mem.get('SELECT * FROM task WHERE id = ?', taskId);
  if (row === undefined) throw new Error(`任务不存在：#${taskId}`);
  const nextOwner = owner === undefined ? row.owner : clean(owner, 40);
  let nextStatus = status === undefined ? row.status : status;
  if (!TASK_STATUS.includes(nextStatus)) throw new Error(`status 必须是 ${TASK_STATUS.join(' / ')}`);
  const claiming = nextOwner.length > 0 && row.owner.length > 0 && nextOwner !== row.owner;
  if (claiming && force !== true) {
    throw new Error(`任务 #${taskId} 已被 ${row.owner} 认领；要抢单请传 force=true`);
  }
  // 状态跟随认领人：没人认领时是 open，有人认领就是 claimed。
  // 显式传 status 时以调用方为准（允许 claimed 之外的状态带 owner，例如 blocked）。
  if (status === undefined) {
    if (nextOwner.length > 0 && row.owner.length === 0) nextStatus = 'claimed';
    else if (nextOwner.length === 0 && row.owner.length > 0) nextStatus = 'open';
  }
  const nextDetail = detail === undefined ? row.detail : clean(detail, 1200);
  mem.run(
    'UPDATE task SET owner = ?, status = ?, detail = ?, updated_at = ? WHERE id = ?',
    nextOwner,
    nextStatus,
    nextDetail,
    Date.now(),
    taskId
  );
  return rowToTask(mem.get('SELECT * FROM task WHERE id = ?', taskId));
}

export function listTasks(mem, { project = '', owner = '', status = '', limit = 30 } = {}) {
  const where = [];
  const params = [];
  if (String(project ?? '').trim().length > 0) {
    where.push('project = ?');
    params.push(clean(project, 200));
  }
  if (String(owner ?? '').trim().length > 0) {
    where.push('owner = ?');
    params.push(clean(owner, 40));
  }
  if (TASK_STATUS.includes(status)) {
    where.push('status = ?');
    params.push(status);
  }
  const cap = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 30));
  const sql = `SELECT * FROM task${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC LIMIT ?`;
  return mem.all(sql, ...params, cap).map(rowToTask);
}

export function collabStats(mem) {
  const handoff = mem.all('SELECT status, COUNT(*) AS c FROM handoff GROUP BY status');
  const task = mem.all('SELECT status, COUNT(*) AS c FROM task GROUP BY status');
  const count = (rows) => Object.fromEntries(rows.map((row) => [row.status, Number(row.c)]));
  return { handoff: count(handoff), task: count(task) };
}
