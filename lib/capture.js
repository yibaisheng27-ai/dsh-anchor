import { dice, normalizeSpace, polarityOf, redact, truncate, uniqueTokens } from './text.js';

const PREFERENCE_MARKERS = [
  /(?:以后|今后|从今往后|之后都|接下来都|默认(?:都|用|按)|一律|统一用|每次都)/,
  /(?:不要|别再|别用|禁止|不允许|禁止使用)/,
  /(?:我喜欢|我习惯|我偏好|我倾向|我通常|请始终|请一直)/,
  /(?:记住|记一下|记录下来|remember that|keep in mind|note that)/,
  /(?:我用|我在用|我的环境|我的项目|我的机器|我是做)/,
  /(?:只用|只准|只使用|请使用|请用|都要用|都不要|必须用)/,
  /\b(?:always|never|from now on|prefer|i like|i usually|default to)\b/i
];

const NEGATIVE_MARKERS = [/(?:不要|别再|别用|禁止|不允许|避免)/];

const EXPLICIT_MARKERS = /(?:记住|记一下|记录下来|remember|keep in mind|note that)/i;

const DURABLE_MARKERS = [/(?:以后|之后|下次|统一|默认|始终|一直|from now on|always|never)/];

// 宿主注入的通知（审批策略变更、会话提示等）不是用户偏好
const HOST_NOTICE_MARKERS = [
  /(?:approval policy|permission mode|sandbox policy|permission preset)/i,
  /^the .{0,60}(?:changed|was (?:set|changed)|has been)/i,
  /\byou are now\b/i,
  /<\/?[a-z][a-z0-9_-]*>/
];

// 一次性任务指令：带参数、要求执行工具、限定输出格式
const TASK_SHAPE_MARKERS = [
  /\bargs?\s*[.=]/i,
  /\b(?:path|file|url|cmd|command)\s*=/i,
  /(?:参数|指令)\s*[:=]/,
  /(?:调用|执行|运行)(?:一下|一遍|它|这个|该|工具|脚本|命令|程序|代码)/,
  /(?:帮我查|帮我看看|分析一下|解析一下|查一下|看一下)/
];

// 单轮指令：限制本轮输出或工具使用，不构成跨会话偏好。
// 与探针话术分开判断——这里只拦偏好抽取，不改变探针会话的识别口径。
const TURN_SCOPED_MARKERS = [
  /(?:只|仅)(?:回复|回|回答|答|输出|给出|返回|打印)/,
  /(?:不要|别|无需|不用)(?:调用|使用|用|运行|执行)(?:任何|其他|额外)?(?:工具|命令|脚本|程序|代码)/,
  /(?:本轮|这一轮|这次|此次|本次)[^。！？\n]{0,12}(?:只|仅|不要|别)/
];

// 探针/测试话术
const PROBE_MARKERS = [
  /(?:只回答|只输出|只报告|只列出|不要展开|不要解释|不要复述)/,
  /(?:测试一下|测一下|试一下|验证一下|联调|回归测试|冒烟测试|压测)/,
  /\b(?:probe|smoke test|sanity check|dry run)\b/i
];

// 明确的探针话术：只用来判断「这一轮是不是纯测试」，宁可漏掉也不能误伤
const PROBE_TURN_MARKERS = [
  /(?:只回答|只输出|只报告|只列出|不要展开|不要解释|不要复述)/,
  /(?:冒烟测试|压测|回归测试|探针测试)/,
  /\b(?:probe|smoke test|sanity check|dry run)\b/i
];

export function looksLikeProbe(text) {
  const value = normalizeSpace(redact(text ?? ''));
  if (value.length === 0) return false;
  return PROBE_MARKERS.some((pattern) => pattern.test(value));
}

/** Narrower than looksLikeProbe: "联调/验证一下" is real work, not a probe. */
export function looksLikeProbeTurn(text) {
  const value = normalizeSpace(redact(text ?? ''));
  if (value.length === 0) return false;
  return PROBE_TURN_MARKERS.some((pattern) => pattern.test(value));
}

/** Condense one user sentence into a durable policy node, or return null. */
export function extractPolicy(text) {
  const raw = normalizeSpace(text ?? '');
  const value = normalizeSpace(redact(raw));
  if (value.length < 4 || value.length > 500) return null;
  // 含密钥/令牌的句子不进长期偏好：脱敏后只剩一句没有意义的“要求”，
  // 而且会被当作全局偏好在每次首轮注入
  if (raw !== value) return null;
  if (HOST_NOTICE_MARKERS.some((pattern) => pattern.test(value))) return null;
  const explicit = EXPLICIT_MARKERS.test(value);
  const durable = DURABLE_MARKERS.some((pattern) => pattern.test(value));
  // 2026-11-15 实机样本：「记忆注入测试：请只回复「收到」，不要调用任何工具。」
  // 曾因短句否定被写成全局 policy。本轮限制输出/工具的话默认只作用于当前轮；
  // 只有出现「以后/统一/始终」等持久化措辞时才按偏好处理。
  if (!explicit && !durable && TURN_SCOPED_MARKERS.some((pattern) => pattern.test(value))) return null;
  if (!explicit && (looksLikeProbe(value) || TASK_SHAPE_MARKERS.some((pattern) => pattern.test(value)))) return null;
  const isPreference = PREFERENCE_MARKERS.some((pattern) => pattern.test(value));
  if (!isPreference) return null;
  const shortNegative = value.length <= 60 && NEGATIVE_MARKERS.some((pattern) => pattern.test(value));
  if (!explicit && !durable && !shortNegative) return null;
  return {
    kind: 'policy',
    scope: 'global',
    title: `用户要求：${truncate(value, 60)}`,
    body: value,
    tags: ['user-preference'],
    polarity: polarityOf(value),
    confidence: explicit ? 0.78 : 0.64,
    salience: explicit ? 0.72 : 0.6
  };
}

/**
 * One compact turn record; the raw material for later consolidation.
 * mode=smart 只保留带工具动作、报错或实质回答的轮次，闲聊与探针不入库。
 */
// 纯寒暄 / 催促 / 单字确认：没有工具动作的轮次里，这些不入库。
// 只匹配「整句就是这类话」的情形，避免把「继续迁移插件」这种真任务误伤。
const CASUAL_TURN = /^(?:1|2|ok|okay|yes|no|\u597d|\u597d\u7684|\u55ef|\u55ef\u55ef|\u884c|\u53ef\u4ee5|\u7ee7\u7eed|\u7ee7\u7eed\u5427|\u5e72\u5427|\u5728\u5417|\u4f60\u597d|\u5e2e\u6211|\u5feb\u70b9|\u600e\u4e48\u6837\u4e86?|\u600e\u4e48\u6837|\u597d\u4e86\u5417|\u4fee\u597d\u4e86\u5417|\u5ef6\u8fdf\u600e\u4e48\u8fd9\u4e48\u9ad8|\u5eff\u4e48\u4e86|\u5e72\u561b)[\s\p{P}]*$/iu;

export function buildEpisodic(state, options = {}) {
  if (state.userTexts.length === 0) return null;
  const mode = options.mode ?? 'smart';
  if (mode === 'off') return null;
  if (mode === 'smart') {
    const probeText = state.userTexts.join(' ');
    // 探针是短句；长任务里出现「只回答/不要展开」不能整轮丢弃
    if (probeText.length <= 120 && looksLikeProbeTurn(probeText)) return null;
    const substantive = String(state.assistantText ?? '').length >= 160;
    if (state.tools.length === 0 && state.errors.length === 0) {
      if (!substantive) return null;
      // 2026-12-02：没有工具动作的轮次里，纯寒暄/催促/单字回复被助手的千字回答
      // 顺带「抬」进库（实测有「第 24 轮：1」「第 2 轮：延迟怎么这么高？」这类）。
      // 它们对跨会话没有任何价值，还会挤占 consolidate 的整理预算。
      const joined = normalizeSpace(state.userTexts.join(' '));
      if (joined.length < 6) return null;
      if (CASUAL_TURN.test(joined)) return null;
    }
  }
  const lines = [];
  const userText = state.userTexts.join(' / ');
  lines.push(`用户: ${truncate(userText, 600)}`);
  if (state.assistantText) lines.push(`助手: ${truncate(state.assistantText, 400)}`);
  if (state.tools.length > 0) {
    const counts = new Map();
    for (const entry of state.tools) {
      const key = `${entry.name}${entry.ok ? '' : '(失败)'}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    lines.push(`工具: ${[...counts].map(([name, count]) => (count > 1 ? `${name}×${count}` : name)).join(', ')}`);
  }
  if (state.errors.length > 0) lines.push(`错误: ${truncate(state.errors.slice(0, 3).join(' | '), 320)}`);
  return {
    title: `第 ${state.turn} 轮：${truncate(state.userTexts[0], 50)}`,
    body: truncate(lines.join('\n'), 2000),
    tags: [...new Set(state.tools.map((entry) => entry.name))].slice(0, 8)
  };
}

// 只有带诊断/修正措辞的思考片段才可能是「失败原因」，其余一概不算教训。
const DIAGNOSTIC_MARKERS =
  /(?:失败|错误|报错|原因|因为|问题在|改为|改成|换用|改用|重试|修复|根因|不可用|不存在|权限不足|超时|failed|error|because|instead|retry|fix|root cause)/i;

/**
 * 强修复信号：这段思考不只是「描述了错误」，而是明确说出了怎么改。
 *
 * 中文思考 + 英文报错是最常见的组合（例如思考「自签名证书的根因是代理中间人，
 * 改用 NODE_EXTRA_CA_CERTS 之后就通了」，报错却是 self signed certificate in
 * certificate chain）。两边分词后零重合，单靠 dice 会把这类最有用的教训丢掉。
 */
const STRONG_REPAIR_MARKERS =
  /(?:根因是|原因是|问题在|改成|改为|换成|改用|换用|重试后|重试.*成功|之后就通|之后就好|修好了|解决了|不再需要|不要再用|instead of|switch(?:ed)? to|fixed by)/i;

/**
 * 从本轮思考片段里提炼一条「失败→修复」教训；纯函数，不落盘。
 *
 * 只在同一轮已经出现修复信号（同名工具重试成功，或失败后给出了实质回答）时
 * 才取与错误信息重合度最高的一段诊断思考。原始思考流不保存、不进 event 表。
 */
export function buildReasoningLesson(state, options = {}) {
  if (options.enabled !== true) return null;
  const failures = Array.isArray(state?.failures) ? state.failures : [];
  const parts = Array.isArray(state?.reasoningParts) ? state.reasoningParts : [];
  if (failures.length === 0 || parts.length === 0) return null;
  const failure = failures[failures.length - 1];
  if (typeof failure?.tool !== 'string' || failure.tool.length === 0) return null;
  // 注意：这里不对 failure.message 套 toolFailures 的噪声正则。
  // 「Unauthorized token…凭证过期→改用环境变量」这类教训有真实复用价值，
  // 而教训提炼本身已有「必须找到修复信号 + 重合度阈值」的硬门槛。

  const tools = Array.isArray(state?.tools) ? state.tools : [];
  const fixed = tools.some(
    (entry, index) => index > Number(failure.index ?? -1) && entry?.ok === true && entry?.name === failure.tool
  );
  const answered = state?.assistantAfterFailure === true;
  if (!fixed && !answered) return null;

  const target = uniqueTokens(`${failure.tool} ${failure.message ?? ''}`, 200);
  if (target.length === 0) return null;
  const minOverlap = Math.min(0.5, Math.max(0.01, Number(options.minOverlap ?? 0.08)));
  let best = null;
  for (const part of parts) {
    const text = normalizeSpace(part);
    if (text.length < 40 || !DIAGNOSTIC_MARKERS.test(text)) continue;
    const overlap = dice(uniqueTokens(text, 400), target);
    const strong = STRONG_REPAIR_MARKERS.test(text);
    const score = overlap + (strong ? 0.05 : 0);
    if (best === null || score > best.score) best = { text, overlap, score, strong };
  }
  if (best === null) return null;
  // 有明确修复措辞时允许跨语言/跨术语的低重合：阈值降到 0.02，
  // 否则沿用配置的 minOverlap。没有修复措辞的「纯描述」仍必须真的与错误重合。
  const floor = best.strong ? Math.min(minOverlap, 0.02) : minOverlap;
  if (best.score < floor) return null;

  const limit = Math.max(200, Number(options.maxChars ?? 900));
  const error = truncate(normalizeSpace(redact(failure.message ?? '')), Math.min(200, Math.floor(limit * 0.4)));
  const excerpt = truncate(normalizeSpace(redact(best.text)), Math.max(80, limit - error.length - 12));
  if (excerpt.length < 40) return null;
  const body = truncate(`失败：${truncate(failure.tool, 40)} — ${error}\n修正思路：${excerpt}`, limit);
  return {
    kind: 'episodic',
    scope: 'session',
    title: `第 ${Math.max(1, Number(state?.turn) || 1)} 轮 ${truncate(failure.tool, 40)} 失败后修正`,
    body,
    tags: [truncate(failure.tool, 40), 'reasoning-lesson'],
    confidence: 0.55,
    salience: 0.4
  };
}

/**
 * 环境/权限类失败不是知识，是过程噪声：每次调用都会产生，跨会话复现价值为零，
 * 却占注入预算、把真正有用的偏好条目挤到后面。2026-12-02 起直接不入库。
 * 判据只覆盖「明确是环境拒绝」的形态，不误伤包含可复用原因的实质执行失败。
 */
const TOOL_FAILURE_NOISE = [
  /user rejected/i,
  /user denied/i,
  /拒绝(访问|执行|授权)?/,
  /sandbox[^\n]*(denied|read-only|access denied)/i,
  /file access denied/i,
  /permission denied/i,
  /operation (was )?cancelled/i,
  /aborted by user/i,
  /not authorized/i,
  /unauthorized/i,
  /tool .* not (found|available)/i,
  // 2026-12-09 补：中断与参数校验类。实测 12-02 之后新增 22 条「工具 X 失败」里 14 条是
  // 这类——枚举值写错、必填缺失、old_string 没匹配上、offset 越界、调用被中断。它们
  // 全是调用方自己写错，跨会话零复用价值，却会进 project 级注入池。
  /tool call (was )?aborted/i,
  /\bquery 太短\b/,
  /至少[^\n]{0,8}个?有效字符/,
  /必须是/,
  /\bout of range\b/i,
  /old_string (was not found|matched)/i,
  /binary file/i,
  // 2026-12-10 补：dsh-guard 的护栏拒绝。它返回的是「策略阻止」而不是「工具出错」，
  // 但形态上和工具失败一样（isError + message），于是被落成
  // 「工具 pwsh 失败：PowerShell 不支持 bash 的 heredoc…」这种条目——纯噪声：
  // 规则本身已经写在护栏里，会话结束后不会有人需要从记忆里再读一遍自己刚被拦了什么。
  // 统一前缀由护栏加上（见 dsh-guard 的 apply）。
  /^\[护栏\]/
];

/** 环境/权限类错误是噪声，不作为可复用教训的素材。 */
export function isNoisyFailure(message) {
  const text = normalizeSpace(String(message ?? ''));
  return TOOL_FAILURE_NOISE.some((re) => re.test(text));
}

/** A failure observation worth remembering across sessions. */
export function buildToolFailure(tool, message, project) {
  const clean = normalizeSpace(redact(message ?? ''));
  if (clean.length === 0) return null;
  // 噪声失败不写长期库：调用方会照常收到工具错误，只是不污染记忆。
  if (isNoisyFailure(clean)) return null;
  return {
    kind: 'episodic',
    scope: 'project',
    project,
    title: `工具 ${tool} 失败：${truncate(clean, 64)}`,
    body: truncate(`${tool} 在 ${project || '未知项目'} 中失败：${clean}`, 500),
    tags: [tool, 'tool-error'],
    confidence: 0.8,
    salience: 0.45
  };
}
