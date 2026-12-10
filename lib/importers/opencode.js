/**
 * opencode 会话导入器。
 *
 * 数据源：`~/.local/share/opencode/opencode.db`（SQLite，只读打开）
 *   session_v2      (2 行): id, title, directory, ...
 *   session_message (3394 行): id, session_id, type, seq, time_created, data(JSON)
 *
 * type 实测分布：assistant 3247 / user 37 / compaction 40 / idle 32 /
 *                synthetic 25 / system 9 / model-switched 4
 *
 * data 结构：
 *   user      → {"text":"测试一下前端动画效果","time":{...},"metadata":{...}}
 *   assistant → {"content":[{"type":"text","text":"..."},{"type":"reasoning","text":"..."},{"type":"tool",...}]}
 *
 * 只取 user.text 与 assistant 里 type=text 的片段；reasoning 体积最大且是
 * 中间过程，tool 默认不导。
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { makeSessionKey, normalizeEvent } from './contract.js';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

const HOST_INJECTED = /^(?:<system-reminder|<user_info|<environment_context|OS Version:|Current runtime context)/i;

function parseJson(raw) {
  try {
    return JSON.parse(String(raw ?? ''));
  } catch {
    return null;
  }
}

/** 从 assistant 的 content 数组里挑出纯文本片段。 */
function textFromContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** 从 assistant 的 content 里挑出工具调用（只在 includeTools 时用）。 */
function toolFromContent(content) {
  if (!Array.isArray(content)) return null;
  const part = content.find((item) => item !== null && typeof item === 'object' && item.type === 'tool');
  if (part === undefined) return null;
  const name = String(part.name ?? part.tool ?? 'tool');
  let args = '';
  try {
    args = JSON.stringify(part.state?.input ?? part.input ?? {});
  } catch {
    args = '';
  }
  return { name, text: `${name} ${args}` };
}

export const opencodeImporter = {
  id: 'opencode',
  label: 'opencode 会话',
  version: 1,
  description: '读取 opencode 的 opencode.db：会话表 + 消息表，只取 user/assistant 的文本片段。',

  async detect(config = {}) {
    const dbPath = typeof config.dbPath === 'string' && config.dbPath.trim().length > 0 ? config.dbPath : DEFAULT_DB;
    if (!existsSync(dbPath)) return { ok: false, reason: `数据库不存在：${dbPath}`, dir: dbPath, sessions: [] };
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT s.id AS id, s.title AS title, s.directory AS directory,
                  COUNT(m.id) AS n, COALESCE(MAX(m.time_updated), 0) AS updated
             FROM session_v2 s LEFT JOIN session_message m ON m.session_id = s.id
            GROUP BY s.id ORDER BY updated DESC`
        )
        .all();
      const sessions = rows.map((row) => ({
        key: makeSessionKey('opencode', row.id),
        nativeId: String(row.id),
        title: String(row.title ?? '') || String(row.directory ?? ''),
        size: Number(row.n ?? 0),
        updatedAt: Number(row.updated ?? 0)
      }));
      return { ok: true, reason: '', dir: dbPath, sessions };
    } catch (error) {
      return { ok: false, reason: `读取失败：${error?.message ?? error}`, dir: dbPath, sessions: [] };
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
    const includeTools = options.includeTools === true;
    const detected = await this.detect(options.config ?? {});
    const target = detected.sessions.find((session) => session.key === sessionKey);
    if (target === undefined) throw new Error(`未找到会话：${sessionKey}`);

    const dbPath = (options.config ?? {}).dbPath ?? DEFAULT_DB;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const events = [];
    let turn = 0;
    let skipped = 0;
    let hostInjected = 0;
    let toolsSkipped = 0;

    try {
      // seq 是会话内顺序号；同一 seq 可能有多条（流式增量），按 rowid 兜底。
      const rows = db
        .prepare(
          `SELECT id, type, seq, data FROM session_message
            WHERE session_id = ? ORDER BY seq ASC, rowid ASC`
        )
        .all(target.nativeId);

      for (const row of rows) {
        if (events.length >= limit) break;
        const type = String(row.type ?? '');
        if (type === 'user') {
          turn += 1;
          const data = parseJson(row.data);
          const text = String(data?.text ?? data?.metadata?.displayText ?? '');
          if (HOST_INJECTED.test(text.trim())) {
            hostInjected += 1;
            continue;
          }
          const event = normalizeEvent({ kind: 'user', text, turn: Math.max(1, turn) }, { maxChars });
          if (event === null) skipped += 1;
          else events.push(event);
          continue;
        }
        if (type === 'assistant') {
          const data = parseJson(row.data);
          const text = textFromContent(data?.content);
          const event = normalizeEvent({ kind: 'assistant', text, turn: Math.max(1, turn) }, { maxChars });
          if (event !== null) {
            events.push(event);
          } else {
            skipped += 1;
          }
          if (includeTools) {
            const tool = toolFromContent(data?.content);
            if (tool !== null) {
              const toolEvent = normalizeEvent(
                { kind: 'tool', tool: tool.name, text: tool.text, turn: Math.max(1, turn) },
                { maxChars }
              );
              if (toolEvent !== null) events.push(toolEvent);
            }
          } else {
            toolsSkipped += 1;
          }
          continue;
        }
        // compaction / idle / model-switched / synthetic / system
        skipped += 1;
      }
    } finally {
      db.close();
    }

    return { events, skipped, hostInjected, toolsSkipped };
  }
};
