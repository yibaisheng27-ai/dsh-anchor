/**
 * WorkBuddy 会话导入器（参考实现）。
 *
 * 实测格式（2026-12-02，单个项目文件 33,649 行）：
 *   {"type":"message","role":"user|assistant","content":...}
 *   {"type":"function_call","name":"...","arguments":...}
 *   {"type":"function_call_result", ...}
 *   {"type":"reasoning", ...}         ← 思考流，体积最大，不导入
 *   {"type":"file-history-snapshot"}  ← 文件快照，不导入
 *   {"type":"session-meta"} / {"type":"ai-title"}
 *
 * 只保留 user / assistant / tool 三种事件；reasoning 与快照一律跳过，
 * 否则一个项目就能把 event 表灌爆，且里面全是重复的推理文本。
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { makeSessionKey, normalizeEvent } from './contract.js';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DIR = path.join(os.homedir(), '.workbuddy', 'projects');

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part !== null && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

/**
 * 宿主注入的「伪用户消息」：system-reminder、user_info、环境快照。
 * 它们在 jsonl 里也是 role=user，但内容不是人说的话，导进来只会污染原文层。
 */
const HOST_INJECTED = /^(?:<system-reminder|<user_info|<environment_context|OS Version:|Current runtime context)/i;

function looksHostInjected(text) {
  return HOST_INJECTED.test(String(text ?? '').trim());
}

/** 递归找 *.jsonl，只取大于 minBytes 的（小文件基本是配置碎片）。 */
function scanJsonl(dir, out, depth = 0, minBytes = 20 * 1024) {
  if (depth > 3) return out;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      scanJsonl(full, out, depth + 1, minBytes);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
      try {
        const info = statSync(full);
        if (info.size >= minBytes) out.push({ path: full, size: info.size, mtime: info.mtimeMs });
      } catch {
        /* 读不到就跳过 */
      }
    }
  }
  return out;
}

export const workbuddyImporter = {
  id: 'workbuddy',
  label: 'WorkBuddy 会话',
  version: 1,
  description: '扫描 WorkBuddy projects/*.jsonl，只取 user / assistant / function_call 三类事件。',

  async detect(config = {}) {
    const dir = typeof config.dir === 'string' && config.dir.trim().length > 0 ? config.dir : DEFAULT_DIR;
    if (!existsSync(dir)) return { ok: false, reason: `目录不存在：${dir}`, dir, sessions: [] };
    const files = scanJsonl(dir, []);
    const sessions = files
      .sort((a, b) => b.mtime - a.mtime)
      .map((file) => {
        const nativeId = file.path.split(/[\\/]/).pop().replace(/\.jsonl$/i, '');
        return {
          key: makeSessionKey('workbuddy', nativeId),
          nativeId,
          path: file.path,
          size: file.size,
          updatedAt: Math.round(file.mtime)
        };
      });
    return { ok: true, reason: '', dir, sessions };
  },

  async read(sessionKey, options = {}) {
    const limit = Math.max(1, Math.min(20000, Number(options.limit ?? 4000)));
    const maxChars = Math.max(100, Math.min(4000, Number(options.maxChars ?? 600)));
    // 工具调用默认不导：一个项目里 tool 事件占九成以上，体积大、复用价值低。
    const includeTools = options.includeTools === true;
    const detected = await this.detect(options.config ?? {});
    const target = detected.sessions.find((session) => session.key === sessionKey);
    if (target === undefined) throw new Error(`未找到会话：${sessionKey}`);

    const events = [];
    let turn = 0;
    let skipped = 0;
    let hostInjected = 0;
    let toolsSkipped = 0;
    const stream = createReadStream(target.path, { encoding: 'utf8' });
    const reader = createInterface({ input: stream, crlfDelay: Infinity });

    try {
      for await (const line of reader) {
        if (events.length >= limit) break;
        if (line.length === 0) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          skipped += 1;
          continue;
        }
        const type = String(record.type ?? '');
        if (type === 'message') {
          const role = String(record.role ?? record.message?.role ?? '');
          if (role !== 'user' && role !== 'assistant') {
            skipped += 1;
            continue;
          }
          if (role === 'user') turn += 1;
          const text = textOfContent(record.content ?? record.message?.content);
          // 宿主注入的伪用户消息不算对话
          if (role === 'user' && looksHostInjected(text)) {
            hostInjected += 1;
            continue;
          }
          const event = normalizeEvent({ kind: role, text, turn: Math.max(1, turn) }, { maxChars });
          if (event === null) skipped += 1;
          else events.push(event);
        } else if (type === 'function_call') {
          if (!includeTools) {
            toolsSkipped += 1;
            continue;
          }
          const name = String(record.name ?? record.tool ?? 'tool');
          let args = '';
          try {
            args = typeof record.arguments === 'string' ? record.arguments : JSON.stringify(record.arguments ?? {});
          } catch {
            args = '';
          }
          const event = normalizeEvent(
            { kind: 'tool', tool: name, text: `${name} ${args}`, turn: Math.max(1, turn) },
            { maxChars }
          );
          if (event === null) skipped += 1;
          else events.push(event);
        } else {
          // reasoning / function_call_result / file-history-snapshot / session-meta …
          skipped += 1;
        }
      }
    } finally {
      reader.close();
      stream.destroy();
    }

    return { events, skipped, hostInjected, toolsSkipped, path: target.path };
  }
};
