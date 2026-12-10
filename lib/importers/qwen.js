/**
 * 千问（Qianwen / qwen-agent）会话导入器。
 *
 * 数据源（实测 2026-12-02）：
 *   <USER_DATA>\\Qianwen\\User Data\\qwen-agent\\<用户ID>\\projects\\<hash>\\sessions\\<threadId>\\thread-events.jsonl
 *
 * 一行一个 JSON 信封：
 *   { schemaVersion, eventId, timestamp, threadId, seq, type, payload }
 *
 * type 分布（实测 1244 行）：canonical_item 1037 / session_meta 48 /
 *   tool_execution_started|decided|routed|finished 各 33 / turn_started|turn_completed 各 13 /
 *   history_replacement 1
 *
 * canonical_item 的真实结构是 `payload.item`，靠 `item.kind` 分辨内容：
 *   user-input    → item.input.content[]（{type:'text',text} 或 {type:'mention',label,ref}）
 *   message       → item.role=assistant + item.text（一段一条，流式增量，非累积覆盖）
 *   tool-call     → item.toolName + item.input，同一 item.id 会以 revision 0→1 重复出现
 *   tool-output   → item.callId + item.result.content + item.isError
 *   reasoning     → item.text（思考流，体积大，不导入）
 *   usage         → token 计费
 *   diagnostic    → PROVIDER_ERROR 之类提示
 *   multiload    → 会员/额度卡片
 *   system        → item.subtype=user_interrupt + item.data.text
 *
 * 只保留 user / assistant / tool 三种事件，另把 user_interrupt 记成 system。
 * reasoning / usage / diagnostic / multiload 一律跳过，否则 event 表会被推理文本灌满。
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, join } from 'node:path';
import { makeSessionKey, normalizeEvent } from './contract.js';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DIR = path.join(os.homedir(), 'AppData', 'Local', 'Qianwen', 'User Data', 'qwen-agent');
const SESSION_FILE = 'thread-events.jsonl';
/** 千问自己没起标题时写的就是这个。 */
const GENERIC_TITLES = new Set(['', 'untitled chat', 'untitled', '新会话', '未命名会话', 'untitled conversation']);
/** 这些目录不会放 thread-events.jsonl，遍历时直接剪掉，省 IO。 */
const SKIP_DIRS = new Set(['cache', 'runtime', 'resources', 'sandbox', 'observability', 'state', 'cua', 'node_modules', 'logs']);
/** detect 时为了让标题/首条用户消息取样，单个文件最多扫这么多行。 */
const TITLE_SCAN_LINES = 3000;
/** 标题和首条用户消息都拿到后，最多再往下扫这么多行等自动标题。 */
const TITLE_EARLY_EXIT = 1200;

/**
 * 宿主注入的「伪用户消息」：system-reminder、user_info、环境快照。
 * 它们在 jsonl 里也是 user，但内容不是人说的话，导进来只会污染原文层。
 */
const HOST_INJECTED = /^(?:<system-reminder|<user_info|<environment_context|OS Version:|Current runtime context)/i;

function looksHostInjected(text) {
  return HOST_INJECTED.test(String(text ?? '').trim());
}

/**
 * 去掉正文里夹带的注入块（有的宿主把 <system-reminder> 追加在用户消息尾部）。
 * 返回清干净的文本；全部被清空说明整条都是注入内容。
 */
function stripInjectedBlocks(text) {
  return String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, ' ')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, ' ')
    .trim();
}

/** 只剩流式残留标签的消息（实测有单独一条 `</think>`），没有信息量。 */
function isStrayTagOnly(text) {
  const flat = String(text ?? '').replace(/\s+/g, '');
  if (flat.length === 0) return true;
  return /^(?:<\/?(?:think|analysis|reasoning|tool_call|tool_result)\/?>)+$/i.test(flat);
}

/** 把 user-input 的 content[] 拍成纯文本；mention 段取 label/文件名，别丢上下文。 */
function textOfParts(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part === null || typeof part !== 'object') return '';
        if (typeof part.text === 'string') return part.text;
        if (part.type === 'mention') {
          const label = part.label ?? part.ref?.name ?? part.ref?.path;
          return typeof label === 'string' && label.length > 0 ? `@${label}` : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

/** 取 user-input item 的文本（content[] 优先，退到 input.text / item.text）。 */
function userInputText(item) {
  const input = item.input;
  if (input !== null && typeof input === 'object') {
    if (input.content !== undefined) return textOfParts(input.content);
    if (typeof input.text === 'string') return input.text;
  }
  return typeof item.text === 'string' ? item.text : '';
}

/** tool-output 的 result 结构：{type:'tool_result', content} 或裸字符串。 */
function toolResultText(item) {
  const result = item.result;
  if (typeof result === 'string') return result;
  if (result !== null && typeof result === 'object') {
    if (typeof result.content === 'string') return result.content;
    if (result.content !== undefined) return textOfParts(result.content);
    if (typeof result.text === 'string') return result.text;
  }
  return '';
}

function safeJson(value) {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value ?? {});
  } catch {
    return '';
  }
}

/** 标题清洗：把 markdown 链接的本地路径削掉，避免标题长得像一行路径。 */
function cleanTitle(text) {
  const flat = String(text ?? '')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}\u2026` : flat;
}

/** 递归找 thread-events.jsonl，一个文件就是一个会话。 */
function scanSessionFiles(dir, out, depth = 0) {
  if (depth > 8) return out;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
      scanSessionFiles(full, out, depth + 1);
    } else if (entry.isFile() && entry.name.toLowerCase() === SESSION_FILE) {
      try {
        const info = statSync(full);
        if (info.size > 0) out.push({ path: full, size: info.size, mtime: info.mtimeMs });
      } catch {
        /* 读不到就跳过 */
      }
    }
  }
  return out;
}

/**
 * 给一个 jsonl 文件取样：threadId、标题、首条用户消息。
 * 只扫前 TITLE_SCAN_LINES 行；标题取「最后一个非默认标题」（千问会在首轮结束后自动起名），
 * 没有像样标题就退回首条用户消息前 40 字。
 */
async function describeSession(file) {
  const stream = createReadStream(file, { encoding: 'utf8' });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  let lines = 0;
  let threadId = '';
  let title = '';
  let firstUserText = '';
  try {
    for await (const line of reader) {
      if (line.length === 0) continue;
      if (++lines > TITLE_SCAN_LINES) break;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === 'session_meta') {
        const session = record.payload?.session ?? {};
        if (threadId.length === 0) {
          threadId = String(session.id ?? record.threadId ?? '').trim();
        }
        const candidate = String(session.title ?? '').trim();
        if (!GENERIC_TITLES.has(candidate.toLowerCase())) title = candidate;
      } else if (firstUserText.length === 0 && record.type === 'canonical_item') {
        const item = record.payload?.item ?? {};
        if (item.kind === 'user-input') {
          const text = userInputText(item).trim();
          if (text.length > 0 && !looksHostInjected(text)) firstUserText = text;
        }
      }
      // 两个都拿到了还往下扫，只为了等更晚的自动标题（千问会在首轮结束后改名）；
      // 超过 TITLE_EARLY_EXIT 行就不再等了，避免 detect 在大文件上白跑。
      if (title.length > 0 && firstUserText.length > 0 && lines > TITLE_EARLY_EXIT) break;
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  if (threadId.length === 0) threadId = basename(dirname(file));
  const fromMessage = cleanTitle(firstUserText).slice(0, 40);
  return { threadId, title: cleanTitle(title) || fromMessage || '未命名会话' };
}

export const qwenImporter = {
  id: 'qwen',
  label: '千问会话',
  version: 1,
  description: '扫描 Qianwen qwen-agent 的 sessions/*/thread-events.jsonl，取 canonical_item 里的 user / assistant，工具调用按需导入。',

  async detect(config = {}) {
    const dir = typeof config.dir === 'string' && config.dir.trim().length > 0 ? config.dir : DEFAULT_DIR;
    if (!existsSync(dir)) return { ok: false, reason: `目录不存在：${dir}`, dir, sessions: [] };
    const files = scanSessionFiles(dir, []);
    const sessions = [];
    for (const file of files) {
      const info = await describeSession(file.path);
      sessions.push({
        key: makeSessionKey('qwen', info.threadId),
        nativeId: info.threadId,
        title: info.title,
        path: file.path,
        size: file.size,
        updatedAt: Math.round(file.mtime)
      });
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return { ok: true, reason: '', dir, sessions };
  },

  async read(sessionKey, options = {}) {
    const limit = Math.max(1, Math.min(20000, Number(options.limit ?? 4000)));
    const maxChars = Math.max(100, Math.min(4000, Number(options.maxChars ?? 600)));
    // 工具调用默认不导：实测单会话 tool-call+tool-output 就有 542 条，体积大、复用价值低。
    const includeTools = options.includeTools === true;
    const detected = await this.detect(options.config ?? {});
    const target = detected.sessions.find((session) => session.key === sessionKey);
    if (target === undefined) throw new Error(`未找到会话：${sessionKey}`);

    const events = [];
    let turn = 0;
    let skipped = 0;
    let hostInjected = 0;
    let toolsSkipped = 0;
    let reasoningSkipped = 0;
    /** callId → events 下标（同一次调用会拆成 tool-call / tool-output / tool_execution_started，就地更新而非重复入表）。 */
    const toolIndex = new Map();
    /** callId → 已计入 toolsSkipped，保证一次工具调用只算一条。 */
    const toolSeen = new Set();
    /** callId → toolName，给 tool-output 补工具名。 */
    const callNames = new Map();

    const pushEvent = (event) => {
      if (event === null) skipped += 1;
      else events.push(event);
    };

    /** callId → { name, args, result }：一次调用的参数与结果可能分散在 3 种记录里，先攒再渲染。 */
    const toolState = new Map();
    const renderTool = (key) => {
      const state = toolState.get(key);
      if (state === undefined || state.dead === true) return;
      const body = [state.name];
      if (state.args.length > 0) body.push(state.args);
      if (typeof state.result === 'string' && state.result.length > 0) body.push(`\u2192 ${state.result}`);
      const event = normalizeEvent({ kind: 'tool', tool: state.name, text: body.join(' '), turn: Math.max(1, turn) }, { maxChars });
      if (event === null) {
        if (toolIndex.get(key) === undefined) {
          state.dead = true;
          skipped += 1;
        }
        return;
      }
      const at = toolIndex.get(key);
      if (at === undefined) {
        toolIndex.set(key, events.length);
        events.push(event);
      } else {
        // 同一次调用的后续记录（revision / 结果）就地更新，不重复入表
        events[at] = event;
      }
    };

    const pushTool = (id, callId, name, body, phase = 'call') => {
      // callId 才是工具调用的唯一身份：canonical_item(tool-call/tool-output) 与
      // tool_execution_* 都指向它，只有按 callId 去重才不会把一次调用算两遍。
      const key = callId || id || name;
      if (!includeTools) {
        if (!toolSeen.has(key)) {
          toolSeen.add(key);
          toolsSkipped += 1;
        }
        return;
      }
      const state = toolState.get(key) ?? { name, args: '', result: '', dead: false };
      state.name = name || state.name;
      if (phase === 'call') state.args = body;
      else state.result = body;
      toolState.set(key, state);
      renderTool(key);
    };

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

        if (type === 'canonical_item') {
          const item = record.payload?.item;
          if (item === null || typeof item !== 'object') {
            skipped += 1;
            continue;
          }
          const kind = String(item.kind ?? '');
          if (kind === 'user-input') {
            const text = stripInjectedBlocks(userInputText(item));
            if (text.length === 0 || looksHostInjected(text)) {
              hostInjected += 1;
              continue;
            }
            turn += 1;
            pushEvent(normalizeEvent({ kind: 'user', text, turn }, { maxChars }));
          } else if (kind === 'message') {
            const role = String(item.role ?? 'assistant');
            if (role !== 'user' && role !== 'assistant') {
              skipped += 1;
              continue;
            }
            const text = stripInjectedBlocks(
              typeof item.text === 'string' ? item.text : textOfParts(item.content)
            );
            if (isStrayTagOnly(text)) {
              skipped += 1;
              continue;
            }
            if (role === 'user') {
              if (looksHostInjected(text)) {
                hostInjected += 1;
                continue;
              }
              turn += 1;
            }
            pushEvent(normalizeEvent({ kind: role, text, turn: Math.max(1, turn) }, { maxChars }));
          } else if (kind === 'tool-call') {
            const name = String(item.toolName ?? 'tool');
            if (typeof item.callId === 'string') callNames.set(item.callId, name);
            pushTool(String(item.id ?? ''), String(item.callId ?? ''), name, safeJson(item.input));
          } else if (kind === 'tool-output') {
            const callId = String(item.callId ?? '');
            const name = callNames.get(callId) ?? 'tool';
            const errorFlag = item.isError === true ? ' [error]' : '';
            pushTool(String(item.id ?? ''), callId, name, `${errorFlag}${toolResultText(item)}`.trim(), 'result');
          } else if (kind === 'system') {
            // user_interrupt（用户点了停止）是真实对话内容；date_change 之类是宿主注入提醒，丢掉
            const text = stripInjectedBlocks(typeof item.data?.text === 'string' ? item.data.text : '');
            if (text.length === 0 || looksHostInjected(text)) {
              hostInjected += 1;
              continue;
            }
            pushEvent(normalizeEvent({ kind: 'system', text, turn: Math.max(1, turn) }, { maxChars }));
          } else if (kind === 'reasoning') {
            // 思考流：实测单会话 175 条、体积最大，复用价值最低，单独计数便于上层展示
            reasoningSkipped += 1;
          } else {
            // usage / diagnostic / multiload / 未知 kind
            skipped += 1;
          }
          continue;
        }

        if (type === 'tool_execution_started') {
          const payload = record.payload ?? {};
          const name = String(payload.toolName ?? 'tool');
          const callId = String(payload.callId ?? '');
          if (callId.length > 0) callNames.set(callId, name);
          pushTool('', callId, name, safeJson(payload.input));
          continue;
        }
        if (
          type === 'tool_execution_decided' ||
          type === 'tool_execution_routed' ||
          type === 'tool_execution_finished'
        ) {
          // 审批 / 路由 / 结束是流水线记账：参数在 tool-call、结果在 tool-output，
          // 这里既不重复入表也不重复计数（toolsSkipped 按「一次调用」算，不按 4 条事件算）。
          continue;
        }

        // session_meta / turn_started / turn_completed / history_replacement / 其他
        skipped += 1;
      }
    } finally {
      reader.close();
      stream.destroy();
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
      path: target.path
    };
  }
};

export default qwenImporter;
