/**
 * Qoder 会话导入器（2026-12-02 实测）。
 *
 * 数据源：`%APPDATA%\com.qodercn.app.stable\main.sqlite`（SQLite，只读打开）
 *   chat_sessions          (5 行): session_id, session_kind, title, cwd, created_at, updated_at, deleted_at
 *   chat_session_messages  (700 行): session_id, message_id, turn_id, sequence,
 *                                    payload_json, status, role, subtype, created_at, updated_at
 *
 * 实测 role 分布：user 286 / assistant 282 / system 132。
 * system 全是 subtype=hook_activity（SessionStart 之类），正文就是 hook 状态，跳过。
 * sequence 是会话内严格递增的顺序号（1..N，无重复），按它升序遍历即可。
 *
 * payload_json.parts 里的 type 实测分布（全量 700 条、24081 个 part）：
 *   tool               11939  {id,type,tool:{id,name,input,status,response,startedAt,completedAt,durationMs}}
 *   thinking            8519  {id,type,text,status,startedAt,completedAt,durationMs,parentToolUseId}   ← 不导
 *   hook                3853  {id,type,hook:{id,name,event,status,exitCode,...}}                      ← 不导
 *   text                1681  {id,type,text,parentToolUseId}                                         ← 只导这个
 *   contextCompression    89 {id,type,status}                                                        ← 不导
 *   无 parts              12  失败/中断的 assistant 轮次（payload 里带 failureReason）
 *
 * 会话标题在 chat_sessions.title（AI 生成或用户自定义），不需要回落到首条 user 消息。
 *
 * 只导 user / assistant 的 text 片段；tool 默认不导（一条助手消息里 tool part 能上百个），
 * 理由与 workbuddy/opencode 一致：体积大、复用价值低。
 */
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeSessionKey, normalizeEvent } from './contract.js';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DB = path.join(os.homedir(), 'AppData', 'Roaming', 'com.qodercn.app.stable', 'main.sqlite');

/** 宿主注入的「伪用户消息」：system-reminder、user_info、环境快照。 */
const HOST_INJECTED = /^(?:<system-reminder|<user_info|<environment_context|OS Version:|Current runtime context)/i;

function parseJson(raw) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
}

function partsOf(payload) {
  return Array.isArray(payload?.parts) ? payload.parts : [];
}

/** parts 里 type=text 的片段拼起来；其余（thinking / tool / hook / contextCompression）忽略。 */
function textOfParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

function toolPartsOf(parts) {
  if (!Array.isArray(parts)) return [];
  return parts.filter((part) => part !== null && typeof part === 'object' && part.type === 'tool');
}

function countThinking(parts) {
  if (!Array.isArray(parts)) return 0;
  return parts.filter((part) => part !== null && typeof part === 'object' && part.type === 'thinking').length;
}

function toolNameOf(part) {
  const name = part?.tool?.name ?? part?.name ?? 'tool';
  return String(name);
}

function toolArgsOf(part) {
  const input = part?.tool?.input ?? part?.input ?? {};
  try {
    const text = typeof input === 'string' ? input : JSON.stringify(input);
    return text === undefined || text === null || text === '{}' ? '' : String(text);
  } catch {
    return '';
  }
}

export const qoderImporter = {
  id: 'qoder',
  label: 'Qoder 会话',
  version: 1,
  description: '读取 Qoder 的 main.sqlite：chat_sessions + chat_session_messages，只取 user/assistant 的 text parts。',

  async detect(config = {}) {
    const dbPath = typeof config.dbPath === 'string' && config.dbPath.trim().length > 0 ? config.dbPath : DEFAULT_DB;
    if (!existsSync(dbPath)) return { ok: false, reason: `数据库不存在：${dbPath}`, dir: dirname(dbPath), sessions: [] };
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT s.session_id AS id,
                  s.title AS title,
                  s.cwd AS cwd,
                  s.session_kind AS kind,
                  COUNT(m.message_id) AS n,
                  COALESCE(SUM(COALESCE(m.payload_bytes, LENGTH(m.payload_json))), 0) AS bytes,
                  COALESCE(MAX(m.updated_at), s.updated_at, s.created_at, 0) AS updated
             FROM chat_sessions s
             LEFT JOIN chat_session_messages m ON m.session_id = s.session_id
            WHERE s.deleted_at IS NULL
            GROUP BY s.session_id
            ORDER BY updated DESC`
        )
        .all();
      const sessions = rows.map((row) => {
        const messages = Number(row.n ?? 0);
        const bytes = Number(row.bytes ?? 0);
        const nativeId = String(row.id);
        return {
          key: makeSessionKey('qoder', nativeId),
          nativeId,
          title: String(row.title ?? '').trim(),
          cwd: typeof row.cwd === 'string' ? row.cwd : '',
          kind: String(row.kind ?? ''),
          messages,
          // size 取 payload 字节总和（tools.js 会换算成 MB 展示）；没有 payload 时退回消息数。
          size: bytes > 0 ? bytes : messages,
          updatedAt: Number(row.updated ?? 0)
        };
      });
      return { ok: true, reason: '', dir: dirname(dbPath), dbPath, sessions };
    } catch (error) {
      return { ok: false, reason: `读取失败：${error?.message ?? error}`, dir: dirname(dbPath), dbPath, sessions: [] };
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  },

  async read(sessionKey, options = {}) {
    const limit = Math.max(1, Math.min(20000, Number(options.limit ?? 4000)));
    const maxChars = Math.max(100, Math.min(4000, Number(options.maxChars ?? 600)));
    // 工具调用默认不导：assistant 里 tool part 占九成以上。
    const includeTools = options.includeTools === true;
    const config = options.config ?? {};
    const detected = await this.detect(config);
    const target = detected.sessions.find((session) => session.key === sessionKey);
    if (target === undefined) {
      throw new Error(detected.ok === true ? `未找到会话：${sessionKey}` : `读取失败：${detected.reason ?? '未知原因'}`);
    }

    const dbPath = typeof config.dbPath === 'string' && config.dbPath.trim().length > 0 ? config.dbPath : DEFAULT_DB;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const events = [];
    let turn = 0;
    let skipped = 0;
    let hostInjected = 0;
    let toolsSkipped = 0;
    let reasoningSkipped = 0;

    try {
      // sequence 是会话内顺序号；理论上唯一，仍按 rowid 兜底，避免同序号乱序。
      const rows = db
        .prepare(
          `SELECT sequence, role, subtype, status, payload_json
             FROM chat_session_messages
            WHERE session_id = ?
            ORDER BY sequence ASC, rowid ASC`
        )
        .all(target.nativeId);

      for (const row of rows) {
        if (events.length >= limit) break;
        const role = String(row.role ?? '');
        const subtype = String(row.subtype ?? '');
        const parts = partsOf(parseJson(row.payload_json));

        // system / hook_activity：hook 执行状态，不是对话内容。
        if (role === 'system' || subtype === 'hook_activity') {
          skipped += 1;
          continue;
        }

        if (role === 'user') {
          turn += 1;
          const text = textOfParts(parts);
          if (text.length > 0 && HOST_INJECTED.test(text)) {
            hostInjected += 1;
            continue;
          }
          const event = normalizeEvent({ kind: 'user', text, turn: Math.max(1, turn) }, { maxChars });
          if (event === null) skipped += 1;
          else events.push(event);
          continue;
        }

        if (role === 'assistant') {
          const currentTurn = Math.max(1, turn);
          let produced = false;
          reasoningSkipped += countThinking(parts);
          const text = textOfParts(parts);
          const textEvent = normalizeEvent({ kind: 'assistant', text, turn: currentTurn }, { maxChars });
          if (textEvent !== null) {
            events.push(textEvent);
            produced = true;
          }
          const toolParts = toolPartsOf(parts);
          if (includeTools) {
            for (const part of toolParts) {
              const name = toolNameOf(part);
              const args = toolArgsOf(part);
              const toolEvent = normalizeEvent(
                { kind: 'tool', tool: name, text: `${name} ${args}`.trim(), turn: currentTurn },
                { maxChars }
              );
              if (toolEvent !== null) {
                events.push(toolEvent);
                produced = true;
              }
            }
          } else {
            toolsSkipped += toolParts.length;
          }
          if (!produced) skipped += 1;
          continue;
        }

        // 未知 role（理论上没有）
        skipped += 1;
      }
    } finally {
      db.close();
    }

    return {
      events,
      skipped,
      hostInjected,
      toolsSkipped,
      reasoningSkipped,
      turns: Math.max(1, turn),
      sessionKey,
      title: target.title,
      path: dbPath
    };
  }
};
