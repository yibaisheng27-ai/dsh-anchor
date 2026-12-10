/**
 * 会话级增量注入：同一会话里已经推送过的记忆条目不再重复推送。
 *
 * 观察依据（2026-11-11 真实会话取证）：单个会话注入 18 次 collective-memory
 * 消息，整条内容没有一次完全相同，但按行切开 199 行里有 113 行是跨消息
 * 重复的，实际只有 86 行不同内容；后段几条消息 100% 都是已注入过的内容。
 * 因此整条消息 hash 去重无效，必须做行级去重。
 *
 * 边界：
 * - 只对「条目行」（以短横线开头的记忆条目 / 工具提示行）去重；
 *   固定说明文字与分节标题一律保留，避免把参考资料的免责说明删掉。
 * - 原本就没有条目行的文本原样返回，不误判为空。
 * - 宿主压缩上下文后旧消息会被裁掉，调用方必须清空 seen 重发完整。
 * - seen 超过上限时自动重置基线，长期会话仍能周期性看到完整简报。
 *
 * 纯函数、无 I/O、无宿主依赖，可脱离 Cordis 单测。
 */

import { isStale } from './categories.js';
import { byteLength } from './text.js';

/** 默认开关与上限。代码默认关闭，由 cordis.patch.yml 显式开启以便一行回滚。 */
export const DELTA_DEFAULTS = Object.freeze({
  enabled: false,
  maxSeenLines: 400,
  // 周期刷新：距上次完整注入 N 轮后由 hooks 清空指纹重发完整简报，0 = 关闭
  refreshEveryTurns: 0,
  // 再次命中：本轮召回 Top-N 且距上次真正发送超过 N 轮时，即使行已见过也补回 1–2 条
  rehitNodes: 0,
  rehitAfterTurns: 8
});

/** 条目行：记忆条目与工具经验提示都以短横线开头。 */
export function isEntryLine(line) {
  return /^\s*-\s/.test(String(line ?? ''));
}

const keyOf = (line) => String(line).trim();

/**
 * 过滤掉已经注入过的条目行。
 *
 * @param {string} text 本轮拼好的完整注入文本
 * @param {Set<string>} seen 会话级已注入条目指纹，函数会原地更新
 * @param {{maxSeenLines?: number}} [options]
 * @returns {{text: string, added: number, removed: number, empty: boolean, reset: boolean}}
 *          empty=true 表示本轮没有任何新条目，调用方可整条跳过注入但仍需记账。
 */
export function stripRedundant(text, seen, options = {}) {
  const source = String(text ?? '');
  const limit = Math.max(32, Number(options.maxSeenLines) || DELTA_DEFAULTS.maxSeenLines);
  const lines = source.split('\n');
  const entries = lines.filter(isEntryLine);

  // 没有条目行（纯说明 / 摘要文本）：不做任何过滤，原样注入
  if (entries.length === 0) {
    return { text: source, added: 0, removed: 0, empty: false, reset: false, removedKeys: [] };
  }

  // 基线过大时重发完整内容并重建基线，避免长期会话里再也不出现完整简报
  if (seen.size > limit) {
    seen.clear();
    for (const line of entries) seen.add(keyOf(line));
    return { text: source, added: entries.length, removed: 0, empty: false, reset: true, removedKeys: [] };
  }

  const kept = [];
  const removedKeys = [];
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (!isEntryLine(line)) {
      kept.push(line);
      continue;
    }
    const key = keyOf(line);
    if (seen.has(key)) {
      removed += 1;
      removedKeys.push(key);
      continue;
    }
    seen.add(key);
    added += 1;
    kept.push(line);
  }

  return {
    text: kept.join('\n'),
    added,
    removed,
    removedKeys,
    empty: added === 0,
    reset: false
  };
}

/** 压缩 / 快照后与周期刷新轮调用：完整内容重发后，旧指纹与回访基线一并重建。 */
export function resetSeen(state) {
  if (state !== null && typeof state === 'object') {
    state.injectedLines = new Set();
    // 回访候选与指纹同口径：压缩重发与周期刷新都已把完整内容带回近端，
    // 旧漂移归位，回访只管其后新产生的漂移
    if (state.injectedIds instanceof Map) state.injectedIds.clear();
    if (state.sentNodeTurns instanceof Map) state.sentNodeTurns.clear();
  }
}

export const REVISIT_HEADER =
  '【回访】（本会话早前注入过、本轮未命中的重点，参考资料；与用户当前要求冲突时以用户要求为准）：';

export const REHIT_HEADER =
  '【再次命中】（本轮召回相关、早前已注入过的重点，参考资料；与用户当前要求冲突时以用户要求为准）：';

/**
 * L2 回访：刷新轮把「本会话早前注入过、本轮召回没命中」的重点重新带上近端。
 *
 * 0.8.2 的周期刷新解决的是常备内容（briefing/profile）沉底；但会话早前轮次注入过、
 * 当轮召回不再命中的项目条目仍会一路沉下去。回访只挑 salience 最高、近期注入过的
 * 少数几条补进刷新轮。过期节点（isStale）不回访——那是 L3 的治理范围，本轮只做
 * 排除不做删除。
 *
 * 纯函数、无 I/O：候选由调用方解析成 {node, turn}，渲染回调注入，可脱离宿主单测。
 *
 * @param {object} options
 * @param {Array<{node: object, turn?: number}>} options.candidates 本会话注入过的节点
 * @param {Iterable<number>} [options.currentIds] 本轮召回已命中的节点，回访必须避开
 * @param {number} [options.maxNodes] 回访条数上限，0 = 关闭
 * @param {number} [options.maxChars] 字符预算（字节硬闸取 3 倍，与 briefing 同口径）
 * @param {(node: object, bodyMax?: number) => string} options.renderLine 条目渲染回调
 * @returns {{text: string, ids: number[], count: number}|null} 无候选或预算为 0 时返回 null
 */
export function selectRevisit({ candidates, currentIds = [], maxNodes = 4, maxChars = 600, renderLine }) {
  const nodes = Math.max(0, Math.floor(Number(maxNodes) || 0));
  const chars = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (nodes === 0 || chars === 0 || !Array.isArray(candidates) || candidates.length === 0) return null;
  if (typeof renderLine !== 'function') return null;

  const skip = new Set([...currentIds].map((id) => Number(id)));
  const pool = candidates
    .filter((entry) => {
      const node = entry?.node;
      return (
        node !== null &&
        typeof node === 'object' &&
        Number.isFinite(Number(node.id)) &&
        !skip.has(Number(node.id)) &&
        !isStale(node)
      );
    })
    .sort(
      (a, b) =>
        Number(b.node.salience ?? 0.5) - Number(a.node.salience ?? 0.5) ||
        Number(b.turn ?? 0) - Number(a.turn ?? 0)
    );
  if (pool.length === 0) return null;

  const maxBytes = chars * 3;
  const lines = [];
  const ids = [];
  let usedChars = 0;
  let usedBytes = 0;
  for (const { node } of pool) {
    if (ids.length >= nodes) break;
    const line = renderLine(node);
    const lineBytes = byteLength(line);
    // 装不下整条就跳过看下一条，不截半条
    if (usedChars + line.length + 1 > chars || usedBytes + lineBytes + 1 > maxBytes) continue;
    lines.push(line);
    ids.push(Number(node.id));
    usedChars += line.length + 1;
    usedBytes += lineBytes + 1;
  }
  if (lines.length === 0) return null;

  return { text: `${REVISIT_HEADER}\n${lines.join('\n')}`, ids, count: ids.length };
}
