/**
 * 宿主接入层：只负责把 6 个事件监听、systemPrompt 段与工具表注册到 ctx。
 *
 * 参照 dsh-as-mcp-server/dsh/index.js（宿主接入层与核心状态机分离、每个监听器独立
 * try/catch、异常不外抛）、dsh-proactive/lib/index.js（apply 只做 wire-up）以及
 * dsh-genui/lib/index.js（注册层与运行时 chunk 分离）。
 *
 * 所有运行时状态由调用方注入；核心算法仍来自 lib/*。本文件不含任何业务算法。
 * 注册顺序、事件名、{global:true}/{prepend:true} 选项、日志文案均与优化前一致。
 */

import { buildEpisodic, buildReasoningLesson, buildToolFailure, extractPolicy, looksLikeProbe } from './capture.js';
import { briefing, contextCue, recall, recallSource, renderLine, textOnlyRecallCfg } from './recall.js';
import { sessionDigest } from './digest.js';
import { profile } from './profile.js';
import { buildTools } from './tools.js';
import { contentText, createUserMessage, estimateTokens, formatApproxTokens, normalizeSpace, redact, truncate } from './text.js';
import { effectiveConfig } from './task-profile.js';
import { lastUserText } from './runtime.js';
import { REHIT_HEADER, resetSeen, selectRevisit, stripRedundant } from './delta-injection.js';

/**
 * LIGHT 档的「这句话跟库有关吗」判断（2026-12-02）。
 *
 * 原来这道门只看 7 个显式记忆词（之前/上次/记得…），结果是「继续」这种废话
 * 会触发、而「证书那个错误又出来了」这种具体问题反而被跳过。改成向量预筛：
 * 当前这句话与库内条目的余弦相似度够高就放行，不够才静默。
 *
 * 返回 { pass, matched, topScore }：
 *  - pass=false：不相关，调用方直接返回、不注入
 *  - pass=true, matched=true：向量命中，放行（后续 recall 仍按 promptText 检索）
 *  - 向量不可用 / 索引为空 / 显式关闭时一律 pass=true：宁可多注入，
 *    也不要因为索引还没回填完就让记忆库「失忆」。
 */
export async function semanticGate({ vector, cfg, promptText, log = () => {} } = {}) {
  const gateCfg = cfg?.recall?.semanticGate ?? {};
  if (gateCfg.enabled === false) return { pass: true, matched: false, topScore: 0 };
  if (vector?.enabled !== true || typeof vector.searchScored !== 'function') {
    return { pass: true, matched: false, topScore: 0 };
  }
  const threshold = Math.min(1, Math.max(0.1, Number(gateCfg.threshold ?? 0.55)));
  let hits = [];
  try {
    hits = await vector.searchScored(promptText, Math.max(1, Math.min(40, Number(gateCfg.topK ?? 8))));
  } catch (error) {
    log(`semantic-gate: ${error?.message ?? error}`);
    return { pass: true, matched: false, topScore: 0 };
  }
  if (!Array.isArray(hits) || hits.length === 0) return { pass: true, matched: false, topScore: 0 };
  const topScore = Number(hits[0]?.score ?? 0);
  return { pass: topScore >= threshold, matched: topScore >= threshold, topScore };
}
import { checkExec } from './guard.js';
import {
  ACTIVITIES,
  DEFAULT_SOURCE_KIND,
  EVENT_KINDS,
  HOST_EVENTS,
  MAX_TOOL_STARTS,
  PLUGIN_NAME,
  PROBE_HITS_THRESHOLD,
  PROBE_TEXT_MAX,
  PROMPT_SECTION,
  SESSION_EVENTS,
  SOURCE_KIND,
  SYSTEM_PROMPT_ORDER,
  TIERS
} from './contracts.js';

/** 请求级可见工具数；-1 表示宿主接口不可用（不当作纯文本回合）。 */
function visibleToolCount(payload) {
  try {
    const tools = payload?.agent?.ctx?.tools;
    if (tools === null || typeof tools !== 'object' || typeof tools.definitions !== 'function') return -1;
    const defs = tools.definitions();
    return Array.isArray(defs) ? defs.length : -1;
  } catch {
    return -1;
  }
}

/**
 * @param {object} deps 运行时依赖（由 apply 装配）
 * @param {object} deps.ctx Cordis 上下文
 * @param {object} deps.cfg 归一化后的配置
 * @param {(message:string)=>void} deps.log 日志函数
 * @param {object} deps.mem Memory 实例
 * @param {Map<string, number>} deps.starts 工具调用起始时间戳
 * @param {(sessionId:string)=>object} deps.stateFor 会话状态机
 * @param {(state:object)=>boolean} deps.suppressed 写入抑制判定
 * @param {(state:object, promptText:string)=>object} deps.currentTier 档位判定
 * @param {(sessionId:string, project:string, state:object, reason:string)=>void} deps.writeSnapshot
 * @param {(sessionId:string, project:string, cfg?:object)=>void} deps.scheduleConsolidation
 * @param {()=>void} deps.bumpIdle 任务结束时重置闲置分类计时器（可选）
 * @param {()=>boolean} deps.getDisposed 实时读取销毁状态（不可用值捕获）
 * @param {(route:{provider:string, model:string})=>void} deps.setRoute 记录当前模型路由
 */
export function registerHooks({
  ctx,
  cfg,
  log,
  mem,
  starts,
  stateFor,
  suppressed,
  currentTier,
  writeSnapshot,
  scheduleConsolidation,
  bumpIdle,
  vector,
  rerank,
    guard,
  getDisposed,
  setRoute
}) {
  // ------------------------------------------------------------- model route

  try {
    ctx.on(
      HOST_EVENTS.LLM_STREAM,
      (options, next) => {
        if (getDisposed()) return next();
        try {
          if (options !== null && typeof options === 'object') {
            if (typeof options.provider === 'string' && typeof options.model === 'string') {
              setRoute({ provider: options.provider, model: options.model });
            }
          }
        } catch {
          /* never interfere with a model call */
        }
        return next();
      },
      { global: true }
    );
  } catch (error) {
    log(`llm/stream hook failed: ${error?.message ?? error}`);
  }

  // ------------------------------------------------------------- tool timing

  try {
    ctx.on(
      HOST_EVENTS.TOOLS_PRE_EXECUTE,
      (exec, next) => {
        if (getDisposed()) return next();
        try {
          if (exec !== null && typeof exec === 'object' && typeof exec.callId === 'string') {
            starts.set(exec.callId, Date.now());
            if (starts.size > MAX_TOOL_STARTS) {
              const oldest = starts.keys().next().value;
              if (oldest !== undefined) starts.delete(oldest);
            }
          }
        } catch {
          /* timing is best effort */
        }
        // 执行护栏（2026-12-10 并入）：与计时共用同一个 pre-execute 监听器，
        // 不额外注册。返回带 reason 的对象即变成 `Error: <reason>`，工具不会执行；
        // 判定抛错时放行——护栏不能反过来挡住正常工作。
        try {
          const denial = checkExec(exec, guard ?? {});
          if (denial !== null) return { kind: 'deny', reason: denial };
        } catch {
          /* guard is best effort */
        }
        return next();
      },
      { global: true }
    );
  } catch (error) {
    log(`tools/pre-execute hook failed: ${error?.message ?? error}`);
  }

  // ----------------------------------------------------------------- capture

  try {
    ctx.on(
      HOST_EVENTS.SESSION_EVENT,
      (session, event) => {
        if (getDisposed()) return;
        try {
          if (event === null || typeof event !== 'object') return;
          const sessionId = session?.id;
          if (typeof sessionId !== 'string') return;
          const project = typeof session?.header?.cwd === 'string' ? session.header.cwd : '';
          const state = stateFor(sessionId);

          if (
            event.type === SESSION_EVENTS.COMPACTION_START ||
            event.type === SESSION_EVENTS.COMPACTION_SUMMARY ||
            event.type === SESSION_EVENTS.COMPACTION_END ||
            event.type === SESSION_EVENTS.COMPACTION_PRUNE
          ) {
            // 宿主裁剪过上下文，之前注入的简报可能已被删掉。清空条目指纹，
            // 下一轮重发完整内容，避免增量注入在压缩后只剩残缺片段。
            resetSeen(state);
            state.rebriefDue = true;
            const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
            const tokens = Number(data.shadowedTokenCount);
            if (Number.isFinite(tokens) && tokens > 0) state.compactionTokens = tokens;
            if (event.type === SESSION_EVENTS.COMPACTION_START) {
              state.compactionSummary = '';
              return;
            }
            if (event.type === SESSION_EVENTS.COMPACTION_SUMMARY) {
              // 宿主自己生成的压缩摘要，比本地回看信息更全，优先保留
              state.compactionSummary = contentText(data.summary).trim();
              return;
            }
            if (event.type === SESSION_EVENTS.COMPACTION_PRUNE) {
              writeSnapshot(sessionId, project, state, 'prune');
              return;
            }
            // compaction/end：压缩失败说明摘要不可信，只补进度摘要、不落快照
            state.compactedPending = true;
            if (typeof data.error === 'string' && data.error.length > 0) return;
            writeSnapshot(sessionId, project, state, 'compaction');
            return;
          }

          if (event.type === SESSION_EVENTS.TURN_START) {
            state.turn = Number(event.data?.turn ?? state.turn + 1);
            // 此刻 lastUserText 还是上一轮的话，留给接续型提问做情境线索
            state.prevUserText = state.lastUserText;
            state.userTexts = [];
            state.tools = [];
            state.errors = [];
            state.reasoningParts = [];
            state.failures = [];
            state.assistantAfterFailure = false;
            state.assistantText = '';
            mem.ensureSession(sessionId, project);
            return;
          }

          if (event.type === SESSION_EVENTS.USER_MESSAGE) {
            const source = event.data?.source;
            if (source !== undefined && source?.kind === SOURCE_KIND) return;
            const kind = typeof source?.kind === 'string' ? source.kind : DEFAULT_SOURCE_KIND;
            if (kind !== DEFAULT_SOURCE_KIND) return;
            const text = contentText(event.data?.content).trim();
            if (text.length === 0) return;
            state.userTexts.push(truncate(text, 600));
            state.lastUserText = truncate(text, 1200);
            mem.ensureSession(sessionId, project);
            mem.bumpSession(sessionId, 'user_msgs', 1);
            if (cfg.capture.events && !suppressed(state)) {
              mem.addEvent({
                session: sessionId,
                project,
                turn: state.turn,
                kind: EVENT_KINDS.USER,
                text,
                chars: text.length,
                ref: `${sessionId}#${state.turn}`,
                maxChars: 1200
              });
            }
            // 探针识别只看短句：长任务描述里出现“验证一下”很常见，不能整段误判。
            // 长消息同时清零累计命中：三次探针散落在长会话里不该算「测试会话」，
            // 只有连续短探针才触发。
            if (text.length > PROBE_TEXT_MAX) {
              state.probeHits = 0;
            } else if (!state.testSession && looksLikeProbe(text)) {
              state.probeHits += 1;
              if (state.probeHits >= PROBE_HITS_THRESHOLD) {
                state.testSession = true;
                // 前几句探针在识别之前已经落了原文，整段会话按测试处理：清掉原始事件，
                // 会话级节点只归档不删除。全局/项目偏好保留——万一误判，
                // 真实偏好不会因为三条短句被永久归档。
                try {
                  mem.forgetSession(sessionId, 'archive', { scopes: ['session'] });
                } catch (error) {
                  log(`probe purge: ${error?.message ?? error}`);
                }
                log(`test session detected: ${sessionId}`);
              }
            }
            if (suppressed(state)) return;
            const policy = extractPolicy(text);
            if (policy !== null) {
              const result = mem.upsertNode({
                ...policy,
                revive: true,
                project,
                scopeKey: '',
                session: sessionId,
                seq: event.seq
              });
              mem.addActivity(ACTIVITIES.PREFERENCE, { session: sessionId, nodeId: result.id, detail: policy.title });
            }
            return;
          }

          if (event.type === SESSION_EVENTS.ASSISTANT_MESSAGE) {
            const content = event.data?.message?.content ?? event.data?.content;
            const lessonCfg = cfg.capture.reasoningLessons;
            // 思考块只在内存里暂存本轮片段：原文不落盘，turn/end 提炼后即清空。
            if (lessonCfg?.enabled && !suppressed(state) && Array.isArray(content)) {
              for (const block of content) {
                if (block?.type !== 'reasoning' || typeof block.text !== 'string') continue;
                const part = truncate(normalizeSpace(redact(block.text)), lessonCfg.partChars);
                if (part.length < 40) continue;
                state.reasoningParts.push(part);
                while (state.reasoningParts.length > lessonCfg.maxParts) state.reasoningParts.shift();
              }
            }
            const text = contentText(content).trim();
            if (text.length >= 80 && state.failures.length > 0) state.assistantAfterFailure = true;
            if (text.length > 0) {
              // 一次回答可能分多条消息（正文 + 工具前后语），只留最长的一段
              if (text.length > state.assistantText.length) state.assistantText = truncate(text, 4000);
              if (cfg.capture.events && !suppressed(state)) {
                mem.addEvent({
                  session: sessionId,
                  project,
                  turn: state.turn,
                  kind: EVENT_KINDS.ASSISTANT,
                  text,
                  chars: text.length,
                  ref: `${sessionId}#${state.turn}`,
                  maxChars: 2400
                });
              }
            }
            return;
          }

          if (event.type === SESSION_EVENTS.TURN_END) {
            // 任务结束：重置闲置分类计时器。只在 END 触发，输出阶段（LLM_STREAM /
            // AGENT_PRE_STEP）永不调用，确保 DSH 正在输出时不做任何 Laya 判断。
            // 传入会话与测试标记：测试会话不排后台任务；跨会话活动取消老会话的排队任务。
            bumpIdle?.(sessionId, state.testSession === true);
            mem.bumpSession(sessionId, 'turns', 1);
            // state.tools 每轮 turn/start 清空，累计值留给下一轮判定长任务
            state.totalTools = (Number(state.totalTools) || 0) + state.tools.length;
            const tierInfo = currentTier(state, state.lastUserText);
            const tierCfg = effectiveConfig(cfg, tierInfo.tier);
            const light = cfg.taskProfile.enabled && tierInfo.tier === TIERS.LIGHT && !tierInfo.explicitRecall;
            const skipEpisodic = light && !cfg.taskProfile.light.episodic;
            const episodic =
              suppressed(state) || skipEpisodic ? null : buildEpisodic(state, { mode: cfg.capture.episodic });
            if (episodic !== null) {
              mem.upsertNode({
                kind: 'episodic',
                scope: 'session',
                scopeKey: sessionId,
                project,
                title: episodic.title,
                body: episodic.body,
                tags: episodic.tags,
                confidence: 0.9,
                salience: 0.35,
                session: sessionId,
                seq: event.seq,
                sourceRef: `${sessionId}#${state.turn}`
              });
            }
            // 思考过程只留「失败→修复」教训：没有修复信号或重合度不足时不写。
            if (cfg.capture.reasoningLessons?.enabled && !suppressed(state)) {
              const lesson = buildReasoningLesson(state, cfg.capture.reasoningLessons);
              if (lesson !== null) {
                const written = mem.upsertNode({
                  ...lesson,
                  scopeKey: sessionId,
                  project,
                  session: sessionId,
                  sourceRef: `${sessionId}#${state.turn}#reasoning`
                });
                if (written.created) {
                  mem.addActivity(ACTIVITIES.REASONING, {
                    session: sessionId,
                    nodeId: written.id,
                    tool: lesson.tags[0]
                  });
                }
              }
            }
            state.userTexts = [];
            state.tools = [];
            state.errors = [];
            state.reasoningParts = [];
            state.failures = [];
            state.assistantAfterFailure = false;
            state.assistantText = '';
            // 测试会话永不排后台整理（与 skipTestSessions 配置无关）；
            // 正常会话也仅在本轮真实任务结束时排，且由调度器按 session 去重。
            if (!state.testSession && !suppressed(state) && !(light && !cfg.taskProfile.light.consolidate)) {
              scheduleConsolidation(sessionId, project, tierCfg);
            }
            // DEEP 周期性写进度快照，不等上下文被压缩才抢救；压缩快照三档都保留。
            if (
              cfg.taskProfile.enabled &&
              tierInfo.tier === TIERS.DEEP &&
              state.turn > 0 &&
              state.turn % cfg.taskProfile.deep.checkpointEveryTurns === 0 &&
              state.lastCheckpointTurn !== state.turn
            ) {
              state.lastCheckpointTurn = state.turn;
              writeSnapshot(sessionId, project, state, 'periodic');
            }
          }
        } catch (error) {
          log(`session/event ${event?.type ?? '?'}: ${error?.message ?? error}`);
        }
      },
      { global: true }
    );
  } catch (error) {
    log(`session/event hook failed: ${error?.message ?? error}`);
  }

  // ------------------------------------------------------------ tool outcomes

  try {
    ctx.on(
      HOST_EVENTS.TOOLS_RESULT,
      (exec, result) => {
        if (getDisposed()) return;
        try {
          if (exec === null || typeof exec !== 'object') return;
          const toolName = typeof exec.name === 'string' ? exec.name : 'unknown';
          const session = exec.agent?.session;
          const sessionId = typeof session?.id === 'string' ? session.id : null;
          const project = typeof session?.header?.cwd === 'string' ? session.header.cwd : '';
          // 工具活动重置闲置计时，但必须绑定会话：老会话的工具结果不得为当前会话排任务。
          // 测试会话（session id 含 -test-）不排任何后台任务。
          if (sessionId) {
            const isTest = /-test-|test-session|session-test/i.test(sessionId);
            bumpIdle?.(sessionId, isTest);
          }
          const ok = result?.isError !== true;
          const message = ok ? undefined : String(result?.error?.message ?? contentText(result?.content) ?? '').slice(0, 400);
          const startedAt = typeof exec.callId === 'string' ? starts.get(exec.callId) : undefined;
          if (typeof exec.callId === 'string') starts.delete(exec.callId);
          const duration = startedAt === undefined ? 0 : Math.max(0, Date.now() - startedAt);
          mem.recordTool(toolName, project, ok, duration, message);
          const sessionState = sessionId === null ? undefined : stateFor(sessionId);
          if (sessionState !== undefined) {
            sessionState.tools.push({ name: toolName, ok });
            if (!ok) {
              sessionState.failures.push({
                tool: toolName,
                message: truncate(message ?? '', 300),
                index: sessionState.tools.length - 1
              });
              while (sessionState.failures.length > 4) sessionState.failures.shift();
            }
            if (!ok && message) sessionState.errors.push(`${toolName}: ${truncate(message, 160)}`);
            mem.bumpSession(sessionId, 'tool_calls', 1);
            if (cfg.capture.events && !suppressed(sessionState)) {
              const resultText = ok ? contentText(result?.content) : message ?? '';
              if (typeof resultText === 'string' && resultText.length > 0) {
                mem.addEvent({
                  session: sessionId,
                  project,
                  turn: sessionState.turn,
                  kind: EVENT_KINDS.TOOL,
                  tool: toolName,
                  text: resultText,
                  chars: resultText.length,
                  ref: `${sessionId}#${sessionState.turn}`,
                  maxChars: 800
                });
              }
            }
          }
          if (!ok && cfg.capture.toolFailures && !(sessionId !== null && suppressed(stateFor(sessionId)))) {
            const failure = buildToolFailure(toolName, message, project);
            if (failure !== null) {
              const written = mem.upsertNode({
                ...failure,
                session: sessionId,
                sourceRef: sessionId === null ? undefined : `${sessionId}#${stateFor(sessionId).turn}`
              });
              if (written.created) mem.addActivity(ACTIVITIES.TOOL_ERROR, { session: sessionId, nodeId: written.id, tool: toolName });
            }
          }
        } catch (error) {
          log(`tools/result: ${error?.message ?? error}`);
        }
      },
      { global: true }
    );
  } catch (error) {
    log(`tools/result hook failed: ${error?.message ?? error}`);
  }

  // ------------------------------------------------------------- recall step

  try {
    ctx.on(
      HOST_EVENTS.AGENT_PRE_STEP,
      async (payload, next) => {
        const decision = await next();
        if (getDisposed()) return decision;
        try {
          if (!cfg.recall.enabled) return decision;
          if (decision === null || typeof decision !== 'object' || decision.kind === 'reject') return decision;
          if (!Array.isArray(decision.messages)) return decision;
          if (payload?.signal?.aborted) return decision;
          if (Number(payload?.step) !== 1) return decision;
          const session = payload?.agent?.session;
          const sessionId = typeof session?.id === 'string' ? session.id : '';
          if (sessionId.length === 0) return decision;
          const project = typeof session?.header?.cwd === 'string' ? session.header.cwd : '';
          const state = stateFor(sessionId);
          const turn = Number(payload?.turn ?? state.turn);
          if (state.lastInjectTurn === turn) return decision;
          const promptText = lastUserText(decision.messages) || state.lastUserText;
          if (promptText.replace(/[\s\p{P}\p{S}]/gu, '').length < 2) return decision;

          const tierInfo = currentTier(state, promptText);
          let tierCfg = effectiveConfig(cfg, tierInfo.tier);
          tierCfg = {
            ...tierCfg,
            recall: textOnlyRecallCfg(tierCfg.recall, visibleToolCount(payload), cfg.recall?.textOnlyBudget)
          };
          // LIGHT 且非首轮、且没出现显式记忆词：默认跳过整段注入。首轮仍给一份精简
          // briefing，避免新会话完全没有背景；压缩快照在 session/event 侧，不受影响。
          // 2026-12-02：这道门不再只看关键词，先过一遍向量预筛（见 semanticGate）。
          if (cfg.taskProfile.enabled && tierInfo.tier === TIERS.LIGHT && turn > 1 && !tierInfo.explicitRecall) {
            const gate = await semanticGate({ vector, cfg, promptText, log });
            if (!gate.pass) return decision;
            if (gate.matched) log(`semantic-gate: ${gate.topScore.toFixed(3)} \u2192 \u653e\u884c`);
          }

          // 周期刷新：距上次完整注入满 N 轮时，本轮清空条目指纹并重发完整简报，
          // 把常备记忆拉回当前轮附近，缓解 lost-in-the-middle。刷新只对过了上面
          // LIGHT 门的 STANDARD/DEEP 会话生效；未配置或 0 = 完全关闭。
          const deltaCfg = tierCfg.recall.deltaInjection;
          const refreshEvery = deltaCfg?.enabled === true ? Number(deltaCfg.refreshEveryTurns) : Number.NaN;
          const refreshDue =
            Number.isFinite(refreshEvery) &&
            refreshEvery > 0 &&
            (state.lastFullInjectTurn < 0
              ? turn >= refreshEvery
              : turn - state.lastFullInjectTurn >= refreshEvery);

          let brief = null;
          let portrait = null;
          let baseHandled = state.briefed;
          const firstBriefing = state.rebriefDue || (!state.briefed && turn <= 1);
          if ((firstBriefing || refreshDue) && (tierCfg.recall.briefing || tierCfg.recall.profile)) {
            if (tierCfg.recall.briefing) brief = briefing({ mem, cfg: tierCfg, project });
            if (tierCfg.recall.profile) {
              try {
                portrait = profile({ mem, cfg: tierCfg, project });
              } catch (error) {
                log(`profile: ${error?.message ?? error}`);
              }
            }
            state.briefed = true;
            state.rebriefDue = false;
            baseHandled = true;
          }

          let digest = null;
          if (tierCfg.recall.digest) {
            const mode = tierCfg.recall.digestMode;
            const every = tierCfg.recall.digestEveryTurns;
            const firstTime = state.lastDigestTurn < 0;
            const due =
              turn >= 3 &&
              (mode === 'always' ||
                (mode === 'compaction'
                  ? state.compactedPending
                  : state.compactedPending || firstTime || turn - state.lastDigestTurn >= every));
            if (due) {
              try {
                digest = sessionDigest({ mem, cfg: tierCfg, sessionId, turn });
                if (digest !== null) {
                  state.lastDigestTurn = turn;
                  state.compactedPending = false;
                }
              } catch (error) {
                log(`digest: ${error?.message ?? error}`);
              }
            }
          }

          const result = recall({
            mem,
            cfg: tierCfg,
            sessionId,
            project,
            promptText,
            contextText: contextCue(promptText, state.prevUserText),
            recentTools: state.tools.slice(-5).map((entry) => entry.name),
            turn,
            // 显式记忆词（之前/上次/记得…）常开基础层：用户明确要历史时，
            // 不能因为首轮 briefing 给过就再把常备偏好过滤掉。
            includeBase: !baseHandled || tierInfo.explicitRecall
          });

          if (portrait === null && brief === null && digest === null && result === null) return decision;
          const ids = [...(portrait?.ids ?? []), ...(brief?.ids ?? []), ...(result?.ids ?? [])];
          const blocks = [
            { kind: 'portrait', text: portrait?.text },
            { kind: 'brief', text: brief?.text },
            { kind: 'digest', text: digest?.text },
            { kind: 'recall', text: result?.text }
          ].filter((block) => typeof block.text === 'string' && block.text.length > 0);
          let text = blocks.map((block) => block.text).join('\n\n');
          let deltaNote = '';
          let skipInjection = false;
          // L2 回访：刷新轮把「本会话注入过、本轮没命中」的重点带回近端；过期节点
          // 不回访（isStale 在 selectRevisit 内排除）。候选池与指纹同口径：压缩与
          // 刷新都会清空 injectedIds（重发已把旧内容带回近端），回访只管其后的漂移。
          let revisitCount = 0;
          let revisitTokens = 0;
          if (refreshDue && Number(deltaCfg?.revisitNodes) > 0) {
            const candidates = [];
            if (state.injectedIds instanceof Map) {
              for (const [injectedId, injectedTurn] of state.injectedIds) {
                const node = mem.getNode(injectedId);
                if (node !== undefined && node.status === 'active') candidates.push({ node, turn: injectedTurn });
              }
            }
            const revisit = selectRevisit({
              candidates,
              currentIds: ids,
              maxNodes: deltaCfg.revisitNodes,
              maxChars: deltaCfg.revisitChars,
              renderLine
            });
            if (revisit !== null) {
              text = `${text}\n\n${revisit.text}`;
              blocks.push({ kind: 'revisit', text: revisit.text });
              revisitCount = revisit.count;
              revisitTokens = estimateTokens(revisit.text);
              for (const revisitId of revisit.ids) {
                state.injectedIds.set(revisitId, turn);
                if (state.sentNodeTurns instanceof Map) state.sentNodeTurns.set(revisitId, turn);
              }
            }
          }
          // 单轮总预算：各块自带上限，叠加后仍可能超出预期。开启后按
          // recall > revisit > brief > portrait > digest 的优先级装入，
          // 落选块整块丢弃（保持剩余块原有先后顺序）。
          const budgetCfg = tierCfg.recall.injectBudget;
          if (budgetCfg?.enabled === true && blocks.length > 0) {
            const maxChars = Math.max(200, Number(budgetCfg.maxChars ?? 3000));
            const priority = ['recall', 'revisit', 'brief', 'portrait', 'digest'];
            const kept = new Set();
            let used = 0;
            for (const kind of priority) {
              const block = blocks.find((entry) => entry.kind === kind);
              if (block === undefined || kept.has(kind)) continue;
              const cost = block.text.length + (kept.size > 0 ? 2 : 0);
              if (used + cost > maxChars) continue;
              kept.add(kind);
              used += cost;
            }
            if (kept.size < blocks.length) {
              const dropped = blocks.length - kept.size;
              const keptBlocks = blocks.filter((block) => kept.has(block.kind));
              blocks.length = 0;
              blocks.push(...keptBlocks);
              text = keptBlocks.map((block) => block.text).join('\n\n');
              deltaNote += ` +budget-${dropped}`;
            }
            if (text.length === 0) {
              skipInjection = true;
              deltaNote += ' +budget-empty';
            }
          }
          // 注入记账：本轮所有进过上下文的节点（含回访）都刷新「最近注入轮」
          for (const id of ids) state.injectedIds.set(id, turn);
          let tokens =
            (portrait?.tokens ?? 0) +
            (brief?.tokens ?? 0) +
            (digest?.tokens ?? 0) +
            (result?.tokens ?? 0) +
            revisitTokens;
          // 会话级增量注入：只推本轮新增的记忆条目行，重复行不再重复占用上下文。
          // 默认关闭（配置未提供时 deltaCfg 为 undefined），一行配置即可回滚。
          let finalText = text;
          if (deltaCfg?.enabled === true) {
            if (!(state.injectedLines instanceof Set)) state.injectedLines = new Set();
            const wasEmpty = state.injectedLines.size === 0;
            // 刷新到期：清空指纹，本轮整条重发，常备内容重新贴到当前轮附近
            if (refreshDue) resetSeen(state);
            const delta = stripRedundant(text, state.injectedLines, {
              maxSeenLines: deltaCfg.maxSeenLines
            });
            finalText = delta.text;
            if (delta.removed > 0) deltaNote += ` +delta-${delta.removed}`;
            if (delta.reset) deltaNote += ' +delta-reset';
            if (refreshDue) deltaNote += ' +delta-refresh';
            if (revisitCount > 0) deltaNote += ` +revisit-${revisitCount}`;
            // 再次命中：本轮 Top-N 相关、但早前注入后一直沉在远处的条目，即使行已
            // 见过也补回一小块；只补本轮确实被去重掉的行，避免与 finalText 重复。
            let rehitCount = 0;
            if (!refreshDue && Number(deltaCfg.rehitNodes) > 0 && !skipInjection && Array.isArray(delta.removedKeys)) {
              const removed = new Set(delta.removedKeys);
              const after = Math.max(1, Number(deltaCfg.rehitAfterTurns ?? 8));
              const limit = Math.max(0, Math.floor(Number(deltaCfg.rehitNodes)));
              const sentTurns = state.sentNodeTurns instanceof Map ? state.sentNodeTurns : null;
              const rehitLines = [];
              if (sentTurns !== null && removed.size > 0 && Array.isArray(result?.ids)) {
                for (let index = 0; index < result.ids.length; index += 1) {
                  if (rehitLines.length >= limit) break;
                  const nodeId = Number(result.ids[index]);
                  const lastSent = Number(sentTurns.get(nodeId) ?? 0);
                  if (lastSent <= 0 || turn - lastSent < after) continue;
                  const node = mem.getNode(nodeId);
                  if (node === undefined || node.status !== 'active') continue;
                  const line = renderLine(node, index < 2 ? 320 : 240);
                  if (!removed.has(line.trim())) continue;
                  rehitLines.push({ id: nodeId, line });
                }
              }
              if (rehitLines.length > 0) {
                const block = `${REHIT_HEADER}\n${rehitLines.map((entry) => entry.line).join('\n')}`;
                finalText = `${finalText}\n\n${block}`;
                rehitCount = rehitLines.length;
                tokens += estimateTokens(block);
                for (const entry of rehitLines) sentTurns.set(entry.id, turn);
                deltaNote += ` +rehit-${rehitCount}`;
              }
            }
            // 首轮 / 刷新到期 / 超限重置都是完整注入，构成新的刷新基线；
            // 压缩清空指纹后，下一轮注入也经 wasEmpty 落到这里的同一条基线
            if (refreshDue || delta.reset || wasEmpty) state.lastFullInjectTurn = turn;
            // 本轮召回全是已经注入过的条目：召回照常记账，但不追加重复消息
            if (delta.empty && rehitCount === 0) {
              skipInjection = true;
              deltaNote += ' +delta-skip';
            }
          }
          // 真正发送的节点才更新「最近发送轮」；被去重/跳过的轮次不算，否则
          // 再次命中永远等不到阈值。
          if (
            deltaCfg?.enabled === true &&
            !skipInjection &&
            Array.isArray(result?.ids) &&
            state.sentNodeTurns instanceof Map
          ) {
            for (let index = 0; index < result.ids.length; index += 1) {
              const node = mem.getNode(result.ids[index]);
              if (node === undefined || node.status !== 'active') continue;
              const line = renderLine(node, index < 2 ? 320 : 240);
              if (finalText.includes(line)) state.sentNodeTurns.set(Number(result.ids[index]), turn);
            }
          }
          // 真正被用户看到的节点才计入 inject_count / 试用晋升 / 共现边。
          // 增量去重跳过的轮次（+delta-skip）整轮没发上下文，传空数组；
          // delta 关闭时等于全部 ids，保持旧行为逐字段不变。
          let sentIds = ids;
          if (skipInjection) {
            sentIds = [];
          } else if (deltaCfg?.enabled === true && Array.isArray(ids)) {
            sentIds = ids.filter((rawId) => {
              const node = mem.getNode(rawId);
              if (node === undefined) return false;
              const titleKey = String(node.title ?? '').trim().slice(0, 40);
              return titleKey.length > 0 && finalText.includes(titleKey);
            });
          }
          state.lastInjectTurn = turn;
          mem.applyRecall({
            sessionId,
            turn,
            ids,
            usedIds: sentIds,
            tokens,
            extra: {
              profileTokens: portrait?.tokens ?? 0,
              digestTokens: digest?.tokens ?? 0,
              candidates: result?.candidates ?? 0,
              avgScore: result?.avgScore ?? 0,
              coverage: result?.coverage ?? 0
            }
          });
          mem.addActivity(ACTIVITIES.RECALL, {
            session: sessionId,
            // 说明文字用中文；+xxx 与 tier= 是历史约定的可检索标记，原样保留。
            detail: `注入 ${ids.length} 条记忆，${formatApproxTokens(tokens)}${brief !== null ? ' +briefing' : ''}${portrait !== null ? ' +profile' : ''}${digest !== null ? ' +digest' : ''}${result?.contextHits ? ` +cue${result.contextHits}` : ''}${result?.deterministic ? ' +static' : ''}${cfg.taskProfile.enabled ? ` tier=${tierInfo.tier}` : ''}${deltaNote}`
          });
          if (skipInjection) return decision;
          return {
            ...decision,
            messages: [
              ...decision.messages,
              createUserMessage({
                content: [{ type: 'text', text: finalText }],
                source: recallSource(finalText)
              })
            ]
          };
        } catch (error) {
          log(`pre-step recall: ${error?.message ?? error}`);
          return decision;
        }
      },
      { prepend: true }
    );
  } catch (error) {
    log(`agent/pre-step hook failed: ${error?.message ?? error}`);
  }

  // ---------------------------------------------------------- prompt + tools

  try {
    ctx.systemPrompt.section({ name: PLUGIN_NAME, order: SYSTEM_PROMPT_ORDER, text: PROMPT_SECTION });
  } catch (error) {
    log(`systemPrompt.section failed: ${error?.message ?? error}`);
  }

  try {
    for (const tool of buildTools({ mem, cfg, logger: log, vector, rerank })) {
      try {
        ctx.tools.register(tool);
      } catch (error) {
        log(`register ${tool.name} failed: ${error?.message ?? error}`);
      }
    }
    log('tools registered');
  } catch (error) {
    log(`tool registration failed: ${error?.message ?? error}`);
  }
}
