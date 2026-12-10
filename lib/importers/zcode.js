/**
 * Zcode CLI 会话导入器（2026-12-02）。
 *
 * 数据源：`<用户主目录>/.zcode/cli/db/db.sqlite`，只读打开（node:sqlite 的
 * DatabaseSync({ readOnly: true })），不写、不锁、不迁移。
 *
 * 实测结构（43 会话 / 174 message / 323 part）：
 *   session(id, project_id, title, directory, time_created, time_updated, task_type, time_deleted, ...)
 *   message(id, session_id, time_created, data, sequence)
 *     data.role = "user" | "assistant"
 *   part(id, message_id, session_id, data, sequence)   ← 一个 message 挂 1..n 个 part
 *     data.type 实测 6 种（全库计数，2026-12-02）：
 *       text        111   ← 正文，取 data.text
 *       step-start   97   ← 步骤分隔，跳过
 *       step-finish  41   ← 步骤收尾（reason/cost/tokens），跳过
 *       reasoning    38   ← 思考流，体积大且重复，跳过
 *       tool         32   ← 工具调用，见下
 *       timeline      4   ← 模型切换分隔条（model_change），跳过
 *     工具调用的形状（data.tool 是工具名，参数在 data.state.input）：
 *       {"type":"tool","callID":"call_...","tool":"Read",
 *        "state":{"status":"completed","input":{"file_path":"...","limit":1},
 *                 "output":"...","metadata":{...},"time":{...}}}
 *       失败时 state.status="error" 且用 state.error 代替 output。
 *
 * 宿主注入的伪 user 消息有两种（message.data.semantics 标的很清楚）：
 *   1) semantics.origin="agent_runtime" + kind="system_reminder"
 *      正文常以 `Available agent types for the Agent tool:` 之类开头，不是人话；
 *   2) semantics.origin="system" + kind="timeline_event"（无正文）。
 * 单靠正文前缀拦不住第 1 类，所以两道闸都上：HOST_INJECTED 前缀 + semantics 判定。
 * 注意 `你正在以 Zcode CLI 的只读规划模式回答…` 这类外壳在库里被标成
 * real_user/user_prompt，正文里含真实用户原话，保留不丢。
 *
 * 只产出 user / assistant / tool 三种事件；turn 按「每条 user message 一次」计数。
 * 排序：message 按 sequence（实测与 time_created 完全一致，43/43 会话），
 *      part 按 time_created（message 内部 sequence 与真实发生顺序不一致，见 read 里的注释）。
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { makeSessionKey, normalizeEvent, parseSessionKey } from './contract.js';
import path from 'node:path';
import os from 'node:os';

const DEFAULT_DB = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite');

/** 宿主注入的「伪用户消息」正文特征（与 workbuddy.js 对齐，另补两个 Zcode 实测前缀）。 */
const HOST_INJECTED = /^(?:<system-reminder|<user_info|<environment_context|OS Version:|Current runtime context|Available agent types for the Agent tool)/i;

/** 库里自己标的宿主注入 kind。 */
const HOST_INJECTED_KINDS = new Set(['system_reminder', 'timeline_event']);

function looksHostInjected(text) {
  return HOST_INJECTED.test(String(text ?? '').trim());
}

function safeJson(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function resolveDbPath(config) {
  const raw = config !== null && typeof config === 'object' ? config.dbPath : undefined;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : DEFAULT_DB;
}

/** 打开只读连接；调用方负责 close。 */
function openDb(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** 工具参数摘要用的优先键（按重要性从高到低取，最多拼 3 个）。 */
const ARG_PRIORITY = [
  'file_path',
  'notebook_path',
  'path',
  'command',
  'pattern',
  'query',
  'url',
  'description',
  'prompt',
  'subagent_type',
  'agent_type',
  'glob',
  'offset',
  'limit'
];

const ARG_CAP = 220;

/** 把 state.input 压成一行参数摘要。 */
function summarizeToolInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    const flat = typeof input === 'string' ? input : '';
    return flat.replace(/\s+/g, ' ').trim().slice(0, ARG_CAP);
  }
  const chunks = [];
  for (const key of ARG_PRIORITY) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === null || value === undefined) continue;
    const text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length === 0) continue;
    chunks.push(`${key}=${flat}`);
    if (chunks.length >= 3) break;
  }
  if (chunks.length === 0) {
    // 没有已知键：把整个 input 平铺，只留前面一点
    try {
      const flat = JSON.stringify(input).replace(/\s+/g, ' ').trim();
      chunks.push(flat.slice(0, ARG_CAP));
    } catch {
      /* 不可序列化就算了 */
    }
  }
  const joined = chunks.join(' ').replace(/\s+/g, ' ').trim();
  return joined.length > ARG_CAP ? `${joined.slice(0, ARG_CAP - 1)}\u2026` : joined;
}

/** 会话级统计：message.data + part.data 的字符数总和（DB 里没有文件大小概念）。 */
const SESSION_SQL = `
  SELECT
    s.id            AS id,
    s.title         AS title,
    s.directory     AS directory,
    s.project_id    AS project_id,
    s.task_type     AS task_type,
    s.time_created  AS time_created,
    s.time_updated  AS time_updated,
    (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS message_count,
    (SELECT COUNT(*) FROM part p WHERE p.session_id = s.id) AS part_count,
    (SELECT COALESCE(SUM(LENGTH(m.data)), 0) FROM message m WHERE m.session_id = s.id)
      + (SELECT COALESCE(SUM(LENGTH(p.data)), 0) FROM part p WHERE p.session_id = s.id) AS chars
  FROM session s
  WHERE s.time_deleted IS NULL
  ORDER BY s.time_updated DESC, s.id
`;

export const zcodeImporter = {
  id: 'zcode',
  label: 'Zcode CLI 会话',
  version: 1,
  description: '只读扫描 Zcode CLI 的 db.sqlite（session/message/part 三表），取 user / assistant / tool 三类事件，跳过 reasoning 与 step 分隔。',

  async detect(config = {}) {
    const dbPath = resolveDbPath(config);
    if (!existsSync(dbPath)) return { ok: false, reason: `数据库不存在：${dbPath}`, dir: dbPath, sessions: [] };
    let db;
    try {
      db = openDb(dbPath);
    } catch (error) {
      return { ok: false, reason: `打开数据库失败：${error?.message ?? String(error)}`, dir: dbPath, sessions: [] };
    }
    try {
      const rows = db.prepare(SESSION_SQL).all();
      const sessions = rows.map((row) => ({
        key: makeSessionKey('zcode', row.id),
        nativeId: String(row.id),
        title: typeof row.title === 'string' ? row.title : '',
        directory: typeof row.directory === 'string' ? row.directory : '',
        size: Number(row.chars ?? 0),
        updatedAt: Number(row.time_updated ?? 0),
        createdAt: Number(row.time_created ?? 0),
        messageCount: Number(row.message_count ?? 0),
        partCount: Number(row.part_count ?? 0)
      }));
      return { ok: true, reason: '', dir: dbPath, sessions };
    } catch (error) {
      return { ok: false, reason: `读取 session 表失败：${error?.message ?? String(error)}`, dir: dbPath, sessions: [] };
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  },

  async read(sessionKey, options = {}) {
    const limit = Math.max(1, Math.min(20000, Number(options.limit ?? 4000)));
    const maxChars = Math.max(100, Math.min(4000, Number(options.maxChars ?? 600)));
    // Zcode 里 tool part 只占约一成（32/323），默认导入；显式 includeTools:false 才丢。
    const includeTools = options.includeTools !== false;
    const dbPath = resolveDbPath(options.config ?? {});
    if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`);

    const detected = await this.detect(options.config ?? {});
    if (!detected.ok) throw new Error(detected.reason || `数据库不可用：${dbPath}`);

    const wanted = String(sessionKey ?? '');
    const parsed = parseSessionKey(wanted);
    const nativeHint = parsed !== null && parsed.platform === 'zcode' ? parsed.nativeId : wanted;
    const target =
      detected.sessions.find((session) => session.key === wanted) ??
      detected.sessions.find((session) => session.nativeId === nativeHint) ??
      null;
    if (target === null) throw new Error(`未找到会话：${sessionKey}`);

    const db = openDb(dbPath);
    const events = [];
    let turn = 0;
    let skipped = 0;
    let hostInjected = 0;
    let toolsSkipped = 0;

    try {
      // 按 message.sequence 取会话内所有 message，再按 message_id 把 part 归拢。
      const messages = db
        .prepare(
          `SELECT id, sequence, time_created, data FROM message WHERE session_id = ? ORDER BY sequence, time_created, id`
        )
        .all(target.nativeId);
      // 注意：part.sequence 在同一条 message 内部不是时间序（实测 19 条多 part 消息里 15 条与
      // time_created 顺序不一致，比如 tool 排在 seq=1 而它后面的 text 时间戳更早），
      // 所以 part 按 time_created 排，sequence 只作同刻的次序兜底。
      const parts = db
        .prepare(
          `SELECT id, message_id, sequence, time_created, data FROM part WHERE session_id = ? ORDER BY message_id, time_created, sequence, id`
        )
        .all(target.nativeId);

      const partsByMessage = new Map();
      for (const part of parts) {
        const list = partsByMessage.get(part.message_id);
        if (list === undefined) partsByMessage.set(part.message_id, [part]);
        else list.push(part);
      }

      for (const message of messages) {
        if (events.length >= limit) break;
        const meta = safeJson(message.data) ?? {};
        const role = String(meta.role ?? '');
        const semanticsKind = String(meta.semantics?.kind ?? '');
        const semanticsOrigin = String(meta.semantics?.origin ?? '');
        const isHostInjectedMessage = HOST_INJECTED_KINDS.has(semanticsKind) || semanticsOrigin === 'system';

        if (role !== 'user' && role !== 'assistant') {
          skipped += 1;
          continue;
        }
        if (role === 'user') turn += 1;
        const currentTurn = Math.max(1, turn);

        const ownParts = partsByMessage.get(message.id) ?? [];
        for (const part of ownParts) {
          if (events.length >= limit) break;
          const body = safeJson(part.data);
          if (body === null) {
            skipped += 1;
            continue;
          }
          const type = String(body.type ?? '');

          if (type === 'text') {
            const text = typeof body.text === 'string' ? body.text : '';
            if (role === 'user' && (isHostInjectedMessage || looksHostInjected(text))) {
              hostInjected += 1;
              continue;
            }
            const event = normalizeEvent({ kind: role, text, turn: currentTurn }, { maxChars });
            if (event === null) skipped += 1;
            else events.push(event);
            continue;
          }

          if (type === 'tool') {
            if (!includeTools) {
              toolsSkipped += 1;
              continue;
            }
            const toolName = String(body.tool ?? body.state?.title ?? 'tool');
            const state = body.state !== null && typeof body.state === 'object' ? body.state : {};
            const args = summarizeToolInput(state.input ?? {});
            const status = String(state.status ?? '');
            let note = '';
            if (status === 'error') {
              const err = typeof state.error === 'string' ? state.error : state.error ? JSON.stringify(state.error) : '';
              note = err.length > 0 ? ` [error] ${err}` : ' [error]';
            }
            const event = normalizeEvent(
              { kind: 'tool', tool: toolName, text: `${toolName} ${args}${note}`, turn: currentTurn },
              { maxChars }
            );
            if (event === null) skipped += 1;
            else events.push(event);
            continue;
          }

          // reasoning / step-start / step-finish / timeline / 未来新增类型
          skipped += 1;
        }
      }
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }

    return { events, skipped, hostInjected, toolsSkipped, dbPath, sessionKey: target.key };
  }
};
