import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  classifyQuery, dice, estimateTokens, formatApproxTokens, formatBytes, formatConfidence,
  formatCount, formatDuration, formatPercent, intIn, normalizeSpace, queryTokens, truncate
} from './text.js';
import { captureSnapshot } from './snapshot.js';
import { CATEGORIES, CATEGORY_LABEL, DOMAINS, isStale } from './categories.js';
import { mmrSelect, scoreNode, weightsForIntent } from './scoring.js';
import { TEXT_WEIGHTS, hybridOrder } from './hybrid.js';
import { getImporter, listImporters } from './importers/index.js';

const KINDS = ['episodic', 'semantic', 'procedural', 'policy', 'tool'];
const SCOPES = ['global', 'project', 'session'];
// 自动写入的每轮切片标题，见 capture.js buildEpisodic()；
// 会话快照（snapshot.js）正文长、覆盖面广，同样会霸占检索结果，一并降权。
const TURN_DIGEST_TITLE = /^(?:第\s*\d+\s*轮\s*[：:]|会话快照)/;

/**
 * Opposite-polarity pairs whose titles describe the same thing. Uses the same
 * 0.45 Dice threshold as db.contradicts(), so a reported conflict matches what
 * the write path itself considers a contradiction.
 */
export function detectConflicts(picked) {
  const conflicts = [];
  for (let i = 0; i < picked.length; i += 1) {
    for (let j = i + 1; j < picked.length; j += 1) {
      const a = picked[i].row;
      const b = picked[j].row;
      if (Number(a.polarity ?? 1) === Number(b.polarity ?? 1)) continue;
      const sim = dice(queryTokens(String(a.title ?? '')), queryTokens(String(b.title ?? '')));
      if (sim < 0.45) continue;
      conflicts.push([Number(a.id), Number(b.id)]);
    }
  }
  return conflicts;
}
const CATEGORY_HINT = CATEGORIES.map((id) => `${id}(${CATEGORY_LABEL[id]})`).join('|');

function text(value, name, max = 4000) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${name} 必须是非空字符串`);
  return truncate(value.trim(), max);
}

function optionalText(value, max = 2000) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return undefined;
  return truncate(value.trim(), max) || undefined;
}

function optionalEnum(value, allowed, name) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    // kind 与 category 是两套枚举，实测容易被混用（把 preference 当 kind 传）。
    // 报错时点明该用哪个参数，比只列合法值省一轮试错。
    if (name === 'kind' && CATEGORIES.includes(value)) {
      throw new Error(`kind 必须是 ${allowed.join('|')} 之一；"${value}" 属于分类，请改用 category 参数`);
    }
    throw new Error(`${name} 必须是 ${allowed.join('|')} 之一`);
  }
  return value;
}

function contextOf(exec) {
  const session = exec?.agent?.session;
  const project = session?.header?.cwd ?? '';
  return { sessionId: session?.id ?? null, project };
}

export function buildTools({ mem, cfg, logger, vector, rerank }) {
  const toolSearch = {
    name: 'memory_search',
    description:
      '在本地集体记忆库中检索跨会话的知识、用户偏好、历史操作和工具经验。当需要回忆用户以前的要求、项目约定、曾经踩过的坑，或不确定某件事是否之前已经确认过时先调用它。返回带 id 的条目，id 可用于 memory_feedback。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: '自然语言检索词，例如“用户偏好的提交信息格式”' },
        kind: { type: 'string', enum: KINDS, description: '只检索某一类记忆' },
        category: { type: 'string', enum: CATEGORIES, description: `只检索某一分类：${CATEGORY_HINT}` },
        domain: {
          type: 'string',
          enum: DOMAINS,
          description: `只检索某个领域（与分类正交，存在 tags 的 domain:xxx 里）：${DOMAINS.join('|')}`
        },
        scope: { type: 'string', enum: SCOPES, description: '只检索某个作用域' },
        archived: { type: 'boolean', description: '是否把已归档（强度衰减）的条目也纳入检索，默认关闭' },
        limit: { type: 'integer', description: '返回条数，默认 5，最小 1，最大 20' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'results'],
        properties: {
          count: { type: 'integer' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'kind', 'category', 'scope', 'title', 'body', 'confidence', 'ageDays', 'stale'],
              properties: {
                id: { type: 'integer' },
                kind: { type: 'string' },
                category: { type: 'string' },
                scope: { type: 'string' },
                title: { type: 'string' },
                body: { type: 'string' },
                hits: { type: 'array', items: { type: 'string' }, description: '命中的查询词' },
                confidence: { type: 'number' },
                score: { type: 'number' },
                ageDays: { type: 'number' },
                stale: { type: 'boolean' }
              }
            }
          },
          // 2026-12-02：execute 实际会返回这两个字段，但旧 schema 未声明，
          // 宿主按 additionalProperties:false 严格校验时每次调用都被判非法。
          status: { type: 'string', enum: ['found', 'unknown', 'conflict'] },
          hint: { type: 'string', description: 'status=unknown 时的原因说明' },
          // 2026-12-02 二次修正：detectConflicts() 返回的是 [idA, idB] 数组对，
          // 而这里曾声明成 object（{id,title}），宿主严格校验时报
          // "value.conflicts[0] must be an object" 把整个检索判为非法。
          // 现在改成 {a,b} 对象，与实际输出对齐。
          conflicts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['a', 'b'],
              properties: {
                a: { type: 'integer' },
                b: { type: 'integer' }
              }
            }
          }
        }
      },
      render: (_args, value) => {
        // status 是给调用方的显式信号：unknown 表示「命中的东西相关性都不高」，
        // conflict 表示「库里有相反说法」。原来只在返回结构里带，界面看不到。
        const lowConfidence = value.status === 'unknown' && value.count > 0;
        const hasConflict = value.status === 'conflict';
        const header =
          value.count === 0
            ? hasConflict
              ? '记忆库里有互相矛盾的说法，但没有直接匹配的条目。'
              : '记忆库中没有匹配条目。'
            : lowConfidence
              ? // unknown 但仍带回候选：让调用方看到「最接近的是什么」，
                // 措辞必须说清这不是命中，否则「命中 4 条」会被当成找到了。
                `未找到确切匹配；以下 ${value.count} 条最接近（相关性偏低，仅供参考）：`
              : `命中 ${value.count} 条记忆${hasConflict ? '；其中存在互相矛盾的说法，请核对' : ''}：`;
        const hintLine = typeof value.hint === 'string' && value.hint.length > 0 ? `\n${value.hint}` : '';
        return [
          {
            type: 'text',
            text:
              value.count === 0
                ? `${header}${hintLine}`
                : `${header}\n${value.results
                    .map((item) => {
                      // 相关度分数让调用方一眼区分「真命中」和「凑数候选」，
                      // 低分的不必再去 expand 读全文。分类补齐的条目分数是 0，不显示。
                      const score = Number(item.score ?? 0);
                      const scoreText = score > 0 ? `相关 ${score.toFixed(2)} · ` : '';
                      const hitText = Array.isArray(item.hits) && item.hits.length > 0 ? ` \u547d\u4e2d\uff1a${item.hits.join('/')}` : '';
                      return `- #${item.id} [${CATEGORY_LABEL[item.category] ?? item.category}/${item.scope}] ${item.title ?? '（无标题）'}（${scoreText}置信度 ${formatConfidence(item.confidence)}${item.stale ? '，可能已过期' : ''}${hitText}）`;
                    })
                    .join('\n')}${hintLine}`
          }
        ];
      }
    },
    execute: async (args, exec) => {
      const query = text(args?.query, 'query', 500);
      // 单字符查询没有检索意义，还会让 FTS 命中一大片、polarity 误报矛盾。
      if (query.replace(/[\s\p{P}\p{S}]/gu, '').length < 2) {
        throw new Error('query 太短：至少两个有效字符');
      }
      const kind = optionalEnum(args?.kind, KINDS, 'kind');
      const category = optionalEnum(args?.category, CATEGORIES, 'category');
      const domain = optionalEnum(args?.domain, DOMAINS, 'domain');
      const scope = optionalEnum(args?.scope, SCOPES, 'scope');
      // 默认 5 条而非 8：调用方（模型）每条都要读 title + 600 字正文，
      // 8 条里通常只有 2~3 条真命中，剩下的白读。需要更多可以显式传 limit。
      const limit = intIn(args?.limit, 1, 20, 5);
      const { sessionId, project } = contextOf(exec);
      const scopeOptions = {
        project,
        sessionId,
        category,
        domain,
        includeArchived: args?.archived === true
      };
      // kind/scope 是在候选返回之后才过滤的（见下面两行），指定了它们就把候选池放大：
      // 固定 60 条时，命中项会被别的 kind 挤满、筛完一条不剩，变成假阴性。
      const candidateLimit = kind === undefined && scope === undefined ? 60 : 240;
      let rows = mem.searchNodes(query, { limit: candidateLimit, ...scopeOptions });
      if (kind !== undefined) rows = rows.filter((row) => row.kind === kind);
      if (scope !== undefined) rows = rows.filter((row) => row.scope === scope);

      // 语义补充：词法（bigram）在「完全没有字面交集」的提问上会整条漏掉，
      // 这里用向量把这类候选补进来，再与词法做 RRF 融合。
      // 索引不可用（未安装/加载失败/尚未回填）时 fused 保持 null，打分逻辑不变。
      let fused = null;
      if (vector?.enabled === true) {
        const vectorIds = await vector.search(query, Number(cfg?.vector?.topK ?? 60));
        if (vectorIds.length > 0) {
          const extra = mem
            .hydrateCandidates(vectorIds, scopeOptions)
            .filter((node) => kind === undefined || node.kind === kind)
            .filter((node) => scope === undefined || node.scope === scope);
          if (extra.length > 0) {
            const byId = new Map();
            for (const row of rows) byId.set(Number(row.id), row);
            for (const node of extra) if (!byId.has(Number(node.id))) byId.set(Number(node.id), node);
            fused = hybridOrder({
              lexical: rows.map((row) => Number(row.id)),
              vector: extra.map((node) => Number(node.id)),
              k: 60
            })
              .map((entry) => {
                const row = byId.get(entry.id);
                return row === undefined ? null : { row, node: row, score: entry.score };
              })
              .filter((entry) => entry !== null);
          }
        }
      }

      // Same scoring formula as injected recall, plus MMR so a search does not
      // return five paraphrases of one fact.
      let ranked;
      if (fused !== null) {
        ranked = fused;
      } else {
        const intent = cfg?.recall?.intentWeights === false ? null : classifyQuery(query);
        const weights =
          cfg?.recall?.searchWeights === 'text'
            ? TEXT_WEIGHTS
            : intent !== null && (cfg?.recall?.weights === undefined || cfg?.recall?.weights === null)
              ? weightsForIntent(intent)
              : cfg?.recall?.weights;
        ranked = rows
          .map((row) => {
            const scored = scoreNode(row, {
              bm25: row.bm25 ?? row.rank ?? 0,
              coverage: row.coverage ?? 0,
              weights
            });
            return { row, node: row, score: scored.score };
          })
          .sort((a, b) => b.score - a.score);
      }
      // 2026-12-02：每轮自动落的「第 N 轮：<用户首句>」切片与会话快照，正文长、
      // 词面覆盖广，实测能把真正相关的条目全部挤出前 5（如「自签名证书」查询只剩快照）。
      // 它们的作用是回看进度，走 memory_timeline 更合适，这里直接从检索候选里剔除；
      // 若剔除后一条不剩，再整批回退，保证不会因为过滤变成「查不到」。
      if (cfg?.recall?.excludeTurnDigest !== false) {
        const filtered = ranked.filter((entry) => !TURN_DIGEST_TITLE.test(String(entry.row?.title ?? '')));
        if (filtered.length > 0) ranked = filtered;
      }
      // 2026-12-10：按 query coverage 剔除「单词蹭进来」的噪声。
      // 实测（memory.db 515 条）：「BOM 导致插件静默不加载 工具 unknown tool」里真正对口的
      // 条目 coverage 0.97，噪声全在 0.13–0.18；而两组 score 区间重叠（0.38–0.45 都有），
      // 单看分数分不开，coverage 才是干净判据。
      // 阈值自适应：取「绝对下限 0.3」与「第一名的 40%」中较小者——长查询的 coverage
      // 天然偏低（8 个词只命中 2 个是 0.25），用固定阈值会误杀，用相对值才稳。
      const MIN_COVERAGE = Number(cfg?.recall?.minCoverage ?? 0.3);
      if (MIN_COVERAGE > 0 && ranked.length > 1) {
        const topCoverage = Math.max(...ranked.map((entry) => Number(entry.row?.coverage ?? 0)));
        const cut = Math.min(MIN_COVERAGE, topCoverage * 0.4);
        const strong = ranked.filter((entry) => Number(entry.row?.coverage ?? 0) >= cut);
        if (strong.length >= 1) ranked = strong;
      }
      // cross-encoder 精排（2026-12-02）：词法/向量/RRF 是 bi-encoder，query 与文档
      // 从没见过面，分不清「证书怎么修」和「证书不要提交」。这里对粗排前 pool 条
      // 做 (query, doc) 打分并覆盖 score，让后续 MMR 与结果展示都用精排分。
      // 模型未启用/加载失败时静默跳过，检索保持原顺序。
      let rerankApplied = false;
      if (rerank?.enabled === true && cfg?.rerank?.enabled === true) {
        const poolSize = Math.max(1, Math.min(100, Number(cfg.rerank.pool ?? 30)));
        const head = ranked.slice(0, poolSize);
        if (head.length > 1) {
          const scores = await rerank.score(
            query,
            head.map((entry) => `${entry.row?.title ?? ''} ${truncate(String(entry.row?.body ?? ''), 480)}`)
          );
          if (Array.isArray(scores) && scores.length === head.length) {
            head.forEach((entry, index) => {
              entry.score = Number(scores[index] ?? 0);
            });
            head.sort((a, b) => b.score - a.score);
            ranked = [...head, ...ranked.slice(poolSize)];
            rerankApplied = true;
          }
        }
      }
      const picked = rerankApplied === true
        ? // 精排生效时直接按分数取前 limit，不再过 MMR：
          // MMR 为了多样性会打乱分数顺序（实测 0.75 排在 0.74 后面），
          // 调用方就无法把「分数＝相关性」当直觉用。
          ranked.slice(0, Math.min(limit, ranked.length))
        : mmrSelect(ranked, Math.min(limit, ranked.length), 0.9);
      // 命中词：查询 token 与标题/正文的交集，给调用方判断「这条是不是我要的」。
      const queryTokenSet = new Set(queryTokens(query));
      const hitWordsOf = (row) => {
        const words = [];
        const seen = new Set();
        for (const token of new Set([...queryTokens(String(row.title ?? '')), ...queryTokens(String(row.body ?? ''))])) {
          if (queryTokenSet.has(token) && !seen.has(token)) {
            seen.add(token);
            words.push(token);
            if (words.length >= 4) break;
          }
        }
        return words;
      };
      const results = picked.map((entry) => {
        const row = entry.row;
        // body 按精排分动态截断：高分给全文，中分给摘要，低分只给标题。
        // 5 条结果从 ~3000 字降到 ~1200 字，调用方少读一半以上。
        const score = Number(entry.score ?? 0);
        const bodyLimit = score > 0.5 ? 600 : score > 0.2 ? 200 : 0;
        return {
          id: Number(row.id),
          kind: row.kind,
          category: row.category || 'note',
          scope: row.scope,
          title: row.title,
          body: bodyLimit > 0 ? truncate(String(row.body ?? ''), bodyLimit) : '',
          hits: hitWordsOf(row),
          confidence: Number(Number(row.confidence ?? 0).toFixed(3)),
          score: Number(score.toFixed(3)),
          ageDays: Math.round(Math.max(0, (Date.now() - Number(row.updated_at ?? Date.now())) / 86400000) * 10) / 10,
          stale: isStale(row)
        };
      });
      // 2026-12-02：指定了分类却词面无命中时，退回「列出该类最近的条目」。
      // 「我有哪些偏好」这类问题在纯词面检索下永远是空集，因为偏好条目里
      // 本来就不会出现查询词；用户要的是按分类浏览，不是按词匹配。
      if (results.length === 0 && category !== undefined) {
        const rows = mem.all(
          `SELECT * FROM node
            WHERE status = 'active' AND category = ?
              AND (scope = 'global' OR scope_key = ?)
            ORDER BY salience DESC, confidence DESC, updated_at DESC
            LIMIT ?`,
          category,
          project,
          limit
        );
        for (const row of rows) {
          if (domain !== undefined) {
            const nodeTags = Array.isArray(JSON.parse(row.tags ?? '[]')) ? JSON.parse(row.tags ?? '[]') : [];
            const found = nodeTags.find((tag) => typeof tag === 'string' && tag.startsWith('domain:'));
            const value = found === undefined ? 'general' : found.slice('domain:'.length);
            if (value !== domain) continue;
          }
          results.push({
            id: Number(row.id),
            kind: row.kind,
            category: row.category || 'note',
            scope: row.scope,
            title: row.title,
            body: truncate(String(row.body ?? ''), 600),
            confidence: Number(Number(row.confidence ?? 0).toFixed(3)),
            score: 0,
            ageDays: Math.round(Math.max(0, (Date.now() - Number(row.updated_at ?? Date.now())) / 86400000) * 10) / 10,
            stale: isStale(row)
          });
        }
      }
      if (results.length > 0) mem.markUsed(results.map((row) => row.id));
      mem.addActivity('tool-search', { session: sessionId, detail: `${query} -> ${results.length}` });
      // 覆盖缺口：查不到的查询词单独记一条，面板据此统计「库里没有的话题」。
      // 只记短查询（<=60 字），避免把长句原样落库。
      if (results.length === 0 && query.length <= 60) {
        mem.addActivity('search-miss', { session: sessionId, detail: query });
      }
      // 显式状态信号：让调用方区分「库里没有」与「库里有相反说法」。
      // 复用写入侧 polarity 与同一 Dice 阈值，不新增 schema；关掉时不输出这些字段。
      if (cfg?.recall?.searchStatus === false) return { count: results.length, results };
      // [idA, idB] -> {a, b}：schema 声明的是对象，直接传数组会被宿主判非法。
      const conflicts = detectConflicts(picked).map(([a, b]) => ({ a, b }));
      const minScore = Number(cfg?.recall?.minScore ?? 0.08);
      // 覆盖率闸（2026-12-02）：精排分会饱和——「量子纠缠的退相干时间」这种库里
      // 根本没有的查询，FTS 只捞出含「时间」的候选，reranker 照样给 0.95。
      // 但覆盖率也不能当相关性判据：中文 bigram 分词后「插件搬哪去了」只有 5 个
      // token、命中 1 个 → coverage 0.17，可它明明相关（精排 1.00）。
      // 两种信号都不可靠，所以只保留最保守的一档：低于 minCoverage（默认 0.15）
      // 才判 unknown，别替调用方判断「相关性低」——那个误报比漏报更烦人。
      const topCoverage = Number(picked[0]?.row?.coverage ?? 0);
      const minCoverage = Number(cfg?.recall?.minCoverage ?? 0.15);
      // 分类补齐（picked 为空但 results 有值）算 found：用户确实拿到了该类条目。
      const status =
        conflicts.length > 0
          ? 'conflict'
          : results.length === 0 || (picked.length > 0 && (Number(picked[0]?.score ?? 0) < minScore || topCoverage < minCoverage))
            ? 'unknown'
            : 'found';
      // hint 分两种：查不到时说明原因；查到了但覆盖率低时给警告。
      // 「有 67 条未晋升」只在真的空结果时提，不要挂在正常结果后面。
      let hint;
      try {
        if (status === 'unknown') {
          const trial = mem.get("SELECT COUNT(*) AS n FROM node WHERE status = 'provisional'");
          const active = mem.get("SELECT COUNT(*) AS n FROM node WHERE status = 'active'");
          const parts = [];
          if (picked.length > 0 && topCoverage < minCoverage) {
            parts.push(`最相关的候选只命中 ${Math.round(topCoverage * 100)}% 的查询词，库里可能没有这个话题。`);
          }
          if (Number(trial?.n ?? 0) > 0) {
            parts.push(`另有 ${Number(trial.n)} 条试用记忆未晋升（不参与检索），当前可检索 ${Number(active?.n ?? 0)} 条。`);
          }
          if (parts.length > 0) hint = parts.join('');
        }
      } catch {
        /* 统计失败不影响检索结果 */
      }
      return {
        count: results.length,
        results,
        status,
        ...(hint === undefined ? {} : { hint }),
        ...(conflicts.length > 0 ? { conflicts } : {})
      };
    }
  };

  const toolRemember = {
    name: 'memory_remember',
    description:
      '把值得跨会话保留的事实、约定、用户偏好或流程写入本地集体记忆库。适合：用户明确要求记住的内容、项目中的长期约定、被验证过的解决方案。不要写入密码/密钥等敏感信息，也不要写入一次性的临时状态。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'body'],
      properties: {
        title: { type: 'string', description: '一句话标题，便于以后检索' },
        body: { type: 'string', description: '完整内容，写清楚背景、结论和适用范围' },
        kind: { type: 'string', enum: KINDS, description: '默认 semantic；用户偏好用 policy，操作流程用 procedural' },
        category: {
          type: 'string',
          enum: CATEGORIES,
          description: `分类，默认自动判断：${CATEGORY_HINT}。写入前会按同分类近重复标题自动合并更新`
        },
        scope: { type: 'string', enum: SCOPES, description: '默认 project（当前工作目录），跨项目通用用 global' },
        tags: { type: 'array', items: { type: 'string' }, description: '检索标签' },
        confidence: { type: 'number', description: '0～1 置信度，默认 0.7' },
        supersedes: { type: 'integer', description: '被本条取代的旧条目 id' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'created', 'merged', 'title'],
        properties: {
          id: { type: 'integer' },
          created: { type: 'boolean' },
          merged: { type: 'boolean' },
          title: { type: 'string' }
        }
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: value.merged ? `已合并到既有记忆 #${value.id}：${value.title}` : `已写入记忆 #${value.id}：${value.title}`
        }
      ]
    },
    execute: async (args, exec) => {
      const title = text(args?.title, 'title', 160);
      const body = text(args?.body, 'body', 4000);
      const kind = optionalEnum(args?.kind, KINDS, 'kind') ?? 'semantic';
      const scope = optionalEnum(args?.scope, SCOPES, 'scope') ?? 'project';
      const category = optionalEnum(args?.category, CATEGORIES, 'category');
      const tags = Array.isArray(args?.tags) ? args.tags.filter((tag) => typeof tag === 'string').slice(0, 12) : [];
      const { sessionId, project } = contextOf(exec);
      const supersedes = Number.isFinite(Number(args?.supersedes)) ? Number(args.supersedes) : undefined;
      // 2026-12-10：写入时记下来源会话与轮次，让条目能回溯到原文。
      // 体检发现 active 里 55%（125 条）的 source_ref 是空的，其中就包括手写的长条目
      // （#362/#460/#530…）——内容是本模型组织的完整记录，但点不回原始对话，
      // 出现错误时只能靠 event 表按 session/turn 手搜。取法与 memory_snapshot 一致。
      let sourceRef;
      try {
        if (typeof sessionId === 'string' && sessionId.length > 0) {
          const latest = mem.sessionTurns(sessionId, Number.MAX_SAFE_INTEGER, 1);
          const sessionRow = mem.getSession(sessionId);
          const turn = latest.length > 0 ? Number(latest[0].turn) : Number(sessionRow?.turns ?? 0);
          if (Number.isFinite(turn) && turn > 0) sourceRef = `${sessionId}#${turn}`;
        }
      } catch {
        /* 取不到轮次就不写 ref，不能因此让写入失败 */
      }

      const result = mem.upsertNode({
        revive: true,
        kind,
        scope,
        category,
        project,
        scopeKey: scope === 'global' ? '' : scope === 'session' ? sessionId ?? '' : project,
        title,
        body,
        tags,
        confidence: Number.isFinite(Number(args?.confidence)) ? Number(args.confidence) : 0.7,
        salience: 0.6,
        session: sessionId,
        sourceRef,
        supersedes
      });
      mem.addActivity('tool-remember', {
        session: sessionId,
        nodeId: result.id,
        detail: `已${result.merged ? '合并' : '新建'}记忆：${title}`
      });
      return { id: result.id, created: result.created, merged: Boolean(result.merged), title };
    }
  };

  const toolFeedback = {
    name: 'memory_feedback',
    description:
      '对检索到的记忆给出反馈，用于强化或抑制对应的记忆神经元。useful=确实有用；wrong=内容错误；outdated=已经过时。收到用户纠正、或某条记忆明显帮助/误导了回答时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['ids', 'signal'],
      properties: {
        ids: { type: 'array', items: { type: 'integer' }, description: '记忆条目 id 列表' },
        signal: { type: 'string', enum: ['useful', 'wrong', 'outdated'], description: '反馈类型' },
        note: { type: 'string', description: '补充说明，可选' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['updated', 'signal'],
        properties: {
          updated: { type: 'integer' },
          signal: { type: 'string' }
        }
      },
      render: (_args, value) => [{ type: 'text', text: `已更新 ${formatCount(value.updated)} 条记忆的权重（${value.signal ?? '未提供'}）。` }]
    },
    execute: async (args, exec) => {
      const ids = Array.isArray(args?.ids) ? args.ids.map(Number).filter(Number.isFinite) : [];
      if (ids.length === 0) throw new Error('ids 必须是非空的整数数组');
      const signal = optionalEnum(args?.signal, ['useful', 'wrong', 'outdated'], 'signal');
      if (signal === undefined) throw new Error('signal 必须是 useful|wrong|outdated');
      const { sessionId } = contextOf(exec);
      const updated = mem.applyFeedback(ids, signal, optionalText(args?.note, 400), sessionId);
      mem.addActivity('tool-feedback', { session: sessionId, detail: `${signal}:${ids.join(',')}` });
      return { updated, signal };
    }
  };

  const toolForget = {
    name: 'memory_forget',
    description:
      '遗忘记忆。默认 archive（软删除，可被更强的证据重新激活）；只有用户明确要求永久删除时才用 delete。可用 id、检索词或会话 id 指定目标；给 session 时会清掉该会话产生的全部记忆与召回记录，适合清理测试对话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'integer', description: '要遗忘的条目 id' },
        query: { type: 'string', description: '或按检索词遗忘最相关的条目' },
        session: { type: 'string', description: '按会话 id 批量遗忘该会话产生的记忆' },
        mode: { type: 'string', enum: ['archive', 'delete'], description: '默认 archive' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['affected', 'mode'],
        properties: {
          affected: { type: 'integer' },
          mode: { type: 'string' }
        }
      },
      render: (_args, value) => [
        { type: 'text', text: value.affected === 0 ? '没有找到可遗忘的条目。' : `已${value.mode === 'delete' ? '永久删除' : '归档'} ${formatCount(value.affected)} 条记忆。` }
      ]
    },
    execute: async (args, exec) => {
      const mode = optionalEnum(args?.mode, ['archive', 'delete'], 'mode') ?? 'archive';
      const { sessionId, project } = contextOf(exec);
      const targetSession = optionalText(args?.session, 200);
      const affected =
        targetSession !== undefined
          ? mem.forgetSession(targetSession, mode)
          : mem.forget({
              id: Number.isFinite(Number(args?.id)) ? Number(args.id) : undefined,
              query: optionalText(args?.query, 300),
              mode,
              project,
              sessionId
            });
      mem.addActivity('tool-forget', { session: sessionId, detail: `${mode}:${targetSession ?? ''}:${affected}` });
      return { affected, mode };
    }
  };

  const toolExpand = {
    name: 'memory_expand',
    description:
      '展开一条记忆对应的原文片段（用户原话、助手回答、工具结果），用于核对记忆有没有被转述走样。只在需要精确依据时调用；可按记忆 id、event id 或 session+turn 展开。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'integer', description: '记忆条目 id（node id），展开它指向的那一轮原文' },
        event_id: { type: 'integer', description: '直接展开某个 event id' },
        session: { type: 'string', description: '会话 id，可配合 turn 使用' },
        turn: { type: 'integer', description: '轮次，配合 session；省略则取该会话最近若干条' },
        chars: { type: 'integer', description: '返回字符预算，默认 1600，最小 200，最大 8000' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'events'],
        properties: {
          count: { type: 'integer' },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'kind', 'text', 'chars'],
              properties: {
                id: { type: 'integer' },
                kind: { type: 'string' },
                tool: { type: 'string' },
                text: { type: 'string' },
                chars: { type: 'integer' }
              }
            }
          }
        }
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            value.count === 0
              ? '没有找到对应的原文片段。'
              : value.events
                  .map((item) => `- #${item.id} [${item.kind}${item.tool ? `/${item.tool}` : ''}] ${item.text}`)
                  .join('\n')
        }
      ]
    },
    execute: async (args, exec) => {
      const budget = intIn(args?.chars, 200, 8000, 1600);
      const { sessionId } = contextOf(exec);
      let rows = [];
      let fallbackNode;
      // 按 id 自动定位时，一轮通常只差 2~3 条事件就能确认，回 12 条纯属浪费；
      // 显式指定 session+turn 时保持 12 条（调用方明确要看这一轮）。
      let eventCap = 4;
      if (Number.isFinite(Number(args?.event_id))) {
        const row = mem.getEvent(Number(args.event_id));
        if (row !== undefined) rows = [row];
      } else if (typeof args?.session === 'string' && args.session.length > 0) {
        eventCap = 12;
        rows = mem.eventsFor(args.session, Number.isFinite(Number(args?.turn)) ? Number(args.turn) : undefined, 12);
      } else if (Number.isFinite(Number(args?.id))) {
        const node = mem.getNode(Number(args.id));
        if (node !== undefined) fallbackNode = node;
        const parsed = node === undefined ? null : mem.parseRef(node.source_ref);
        if (parsed !== null) rows = mem.eventsFor(parsed.session, parsed.turn, 12);
      }
      const events = [];
      let used = 0;
      for (const row of rows.slice(0, eventCap)) {
        const raw = String(row.text ?? '');
        const room = budget - used;
        if (room <= 40) break;
        const text = truncate(raw, room);
        events.push({
          id: Number(row.id),
          kind: String(row.kind),
          tool: row.tool === null || row.tool === undefined ? undefined : String(row.tool),
          text,
          chars: Number(row.chars ?? text.length)
        });
        used += text.length + 1;
      }
      // 宿主要求无损 JSON，显式去掉 undefined
      const clean = events.map((item) =>
        item.tool === undefined ? { id: item.id, kind: item.kind, text: item.text, chars: item.chars } : item
      );
      // 回退：聚合型条目（kind=tool 的经验、手写的 global 事实）本来就没有单一
      // source_ref；或 ref 指向的会话已被清理。这两种情况下把条目正文当作原文
      // 返回，比直接报「没有找到」有用得多，调用方仍能核对该条记录说了什么。
      if (clean.length === 0 && fallbackNode !== undefined) {
        const body = truncate(String(fallbackNode.body ?? fallbackNode.title ?? ''), budget);
        if (body.length > 0) {
          clean.push({ id: Number(fallbackNode.id), kind: 'node-body', text: body, chars: body.length });
        }
      }
      mem.addActivity('tool-expand', {
        session: sessionId,
        detail: `展开来源 ${args?.id ?? args?.event_id ?? args?.session ?? '未指定'}，共 ${formatCount(clean.length)} 条`
      });
      // 主动展开 = 这条记忆真的被用上了：记一次 use_count（强证据，打分权重是注入的 6 倍多）。
      // 只在按 node id 展开且确实取到内容时记，避免"查了但没内容"也算用过。
      if (fallbackNode !== undefined && clean.length > 0) {
        mem.markReferenced([fallbackNode.id]);
      }
      return { count: clean.length, events: clean };
    }
  };

  const toolTimeline = {
    name: 'memory_timeline',
    description:
      '按轮次回看本会话（或指定会话）聊过什么：每轮一行“用户问 → 助手答”。长对话被压缩、或需要接上之前的主线时调用；只读本地原文摘录，不调用模型。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: '会话 id，默认当前会话' },
        turns: { type: 'integer', description: '回看最近多少轮，默认 8，最小 1，最大 30' },
        chars: { type: 'integer', description: '返回字符预算，默认 1200，最小 100，最大 3000' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['count', 'session', 'entries'],
        properties: {
          count: { type: 'integer' },
          session: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['turn', 'user', 'assistant', 'tools'],
              properties: {
                turn: { type: 'integer' },
                user: { type: 'string' },
                assistant: { type: 'string' },
                tools: { type: 'integer' }
              }
            }
          }
        }
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            value.count === 0
              ? '这个会话还没有可回看的轮次。'
              : `会话时间线（最近 ${value.count} 轮）：\n${value.entries
                  .map(
                    (item) =>
                      `- 第 ${formatCount(item.turn)} 轮 用户：${item.user || '（无）'} → 助手：${item.assistant || '（无）'}${item.tools > 0 ? `（工具 ${formatCount(item.tools)} 次）` : ''}`
                  )
                  .join('\n')}`
        }
      ]
    },
    execute: async (args, exec) => {
      const { sessionId } = contextOf(exec);
      const requested = typeof args?.session === 'string' ? args.session.trim() : '';
      const target = requested.length > 0 ? requested : sessionId;
      if (typeof target !== 'string' || target.length === 0) return { count: 0, session: '', entries: [] };
      const limit = intIn(args?.turns, 1, 30, 8);
      const budget = intIn(args?.chars, 200, 3000, 1200);
      const rows = mem.sessionTurns(target, undefined, limit);
      const entries = [];
      let used = 0;
      // 新到旧装预算，最后翻回时间顺序
      for (const row of [...rows].reverse()) {
        const user = truncate(row.user, 160);
        const assistant = truncate(row.assistant, 220);
        const cost = user.length + assistant.length + 16;
        if (entries.length > 0 && used + cost > budget) break;
        entries.push({ turn: row.turn, user, assistant, tools: row.tools });
        used += cost;
      }
      entries.reverse();
      mem.addActivity('tool-timeline', { session: sessionId, detail: `${target.slice(0, 10)}… -> ${entries.length} turns` });
      return { count: entries.length, session: target, entries };
    }
  };

  const toolStats = {
    name: 'memory_stats',
    description:
      '查看集体记忆库的规模、命中情况、工具使用统计和当天的上下文开销，用于判断记忆库是否健康、是否超出成本预算。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['db', 'nodes', 'edges', 'sessions', 'turns', 'recallCount', 'injectedTokens', 'byKind', 'byCategory', 'health', 'eventsLayer', 'toolTable', 'overheadToday'],
        properties: {
          db: { type: 'string' },
          nodes: { type: 'integer' },
          edges: { type: 'integer' },
          sessions: { type: 'integer' },
          turns: { type: 'integer' },
          recallCount: { type: 'integer' },
          injectedTokens: { type: 'integer' },
          byKind: { type: 'string' },
          byCategory: { type: 'string' },
          health: { type: 'string' },
          eventsLayer: { type: 'string' },
          toolTable: { type: 'string' },
          overheadToday: { type: 'string' },
          dbSize: { type: 'string' }
        }
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: `记忆库：${formatCount(value.nodes)} 条节点（全部状态：${value.byKind}），${formatCount(value.edges)} 条关联；${formatCount(value.sessions)} 个会话、${formatCount(value.turns)} 轮。\n分类（仅 active，与上面的全部状态口径不同，差额是归档/临时/被取代节点，不是未分类）：${value.byCategory}\n健康：${value.health}\n原文层：${value.eventsLayer}\n体积：${value.dbSize}\n召回 ${formatCount(value.recallCount)} 次，累计注入${formatApproxTokens(value.injectedTokens)}。\n工具统计：${value.toolTable}\n当天开销：${value.overheadToday}`
        }
      ]
    },
    execute: async () => {
      const stats = mem.stats();
      // 口径说明（2026-12-02）：byKind 统计全部状态（含归档/临时/被取代），
      // byCategory 只统计 active。两者数字不同是设计如此，不是分类缺失。
      const byKind = Object.entries(stats.nodes.byKind)
        .map(([kind, count]) => `${kind} ${formatCount(count)} 条`)
        .join('、');
      const byCategory = Object.entries(stats.nodes.byCategory ?? {})
        .map(([category, count]) => `${CATEGORY_LABEL[category] ?? category} ${formatCount(count)} 条`)
        .join('、');
      const dups = stats.nodes.duplicates ?? { clusters: 0, nodes: 0 };
      // 语义检索状态折进 health 字符串，避免改动 output schema（additionalProperties: false）。
      const vecStatus = vector?.enabled === true ? vector.status() : null;
      const vecNote =
        vecStatus === null
          ? ''
          : vecStatus.embedder?.state === 'ready'
            ? `，语义索引 ${formatCount(vecStatus.stored)}/${formatCount(vecStatus.indexSize)} 条`
            : `，语义索引未就绪（${vecStatus.embedder?.state ?? 'off'}）`;
      const health = `重复 ${formatCount(dups.clusters)} 簇、${formatCount(dups.nodes)} 条，矛盾关联 ${formatCount(stats.nodes.contradictions)} 条，平均留存 ${formatPercent(stats.nodes.avgRetention)}${vecNote}`;
      const kb = (n) => formatBytes(n);
      const eventsLayer = `${formatCount(stats.events?.count)} 条，原始 ${kb(stats.events?.chars)}，实际存储 ${kb(stats.events?.stored)}`;
      const size = stats.size ?? { db: 0, wal: 0, total: 0 };
      const dbSize = `${kb(size.total)}（主库 ${kb(size.db)} + WAL ${kb(size.wal)}）`;
      const toolTable =
        stats.tools.length === 0
          ? '暂无'
          : stats.tools
              .slice(0, 6)
              .map((tool) => `${tool.tool}：调用 ${formatCount(tool.calls)} 次、成功率 ${formatPercent(tool.successRate)}、平均 ${formatDuration(tool.avgMs)}`)
              .join('；');
      const overhead = stats.overheadToday;
      return {
        db: stats.db,
        nodes: stats.nodes.total,
        edges: stats.edges,
        sessions: stats.sessions.count,
        turns: stats.sessions.turns,
        recallCount: stats.recalls.count,
        injectedTokens: stats.recalls.injectedTokens,
        byKind: byKind || '空',
        byCategory: byCategory || '空',
        health,
        eventsLayer,
        toolTable,
        overheadToday: `摘要 ${formatCount(overhead.summaryCalls)} 次、${formatApproxTokens(overhead.summaryTokens)}，注入${formatApproxTokens(overhead.injectTokens)}`,
        dbSize
      };
    }
  };

  const toolMaintain = {
    name: 'memory_consolidate',
    description:
      '运行一次记忆库整理（冷路径）：合并近义重复条目、按遗忘曲线归档低价值条目、清理过期会话片段和弱关联。用户说“整理/清理一下记忆库”，或检索结果明显重复时调用。只影响本地记忆库，不删除事件原文。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['merged', 'clusters', 'retired', 'archived', 'duplicatesBefore', 'duplicatesAfter', 'message'],
        properties: {
          merged: { type: 'integer' },
          clusters: { type: 'integer' },
          retired: { type: 'integer' },
          archived: { type: 'integer' },
          duplicatesBefore: { type: 'string' },
          duplicatesAfter: { type: 'string' },
          message: { type: 'string' }
        }
      },
      render: (_args, value) => [{ type: 'text', text: value.message }]
    },
    execute: async () => {
      const before = mem.duplicateClusters(400);
      const result = mem.maintain({ force: true }) ?? {};
      const after = mem.duplicateClusters(400);
      mem.addActivity('tool-maintain', {
        detail: `合并 ${formatCount(result.merged)} 条、归档 ${formatCount(result.archived)} 条、清理 ${formatCount(result.retired)} 条`
      });
      return {
        merged: Number(result.merged ?? 0),
        clusters: Number(result.clusters ?? 0),
        retired: Number(result.retired ?? 0),
        archived: Number(result.archived ?? 0),
        duplicatesBefore: `${before.clusters} 簇/${before.nodes} 条`,
        duplicatesAfter: `${after.clusters} 簇/${after.nodes} 条`,
        message: `整理完成：合并 ${Number(result.merged ?? 0)} 条近义记忆（${Number(result.clusters ?? 0)} 簇），归档案 ${Number(result.archived ?? 0)} 条，过期会话片段 ${Number(result.retired ?? 0)} 条；重复从 ${before.clusters} 簇/${before.nodes} 条降到 ${after.clusters} 簇/${after.nodes} 条。`
      };
    }
  };

  const toolSnapshot = {
    name: 'memory_snapshot',
    description:
      '把当前会话到这里为止的进度固化成一条“会话快照”记忆：目标、备注、最近若干轮的用户/助手要点。上下文快写满、准备换一个话题、或用户要求先把进度存下来时调用；之后可以用 memory_search 找回，用 memory_expand 展开对应的原文。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        turns: { type: 'integer', description: '回看最近多少轮，默认按配置（10），最大 30' },
        chars: { type: 'integer', description: '正文预算，默认按配置（2000），最大 4000' },
        note: { type: 'string', description: '可选备注，写在快照开头' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'turn', 'lines', 'tokens'],
        properties: {
          id: { type: 'integer' },
          turn: { type: 'integer' },
          lines: { type: 'integer' },
          tokens: { type: 'integer' }
        }
      },
      render: (_args, value) => [
        { type: 'text', text: `已保存会话快照 #${value.id}：第 ${formatCount(value.turn)} 轮 · 回看 ${formatCount(value.lines)} 轮 · ${formatApproxTokens(value.tokens)}。` }
      ]
    },
    execute: async (args, exec) => {
      const { sessionId, project } = contextOf(exec);
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('当前没有会话，无法保存快照');
      const latest = mem.sessionTurns(sessionId, Number.MAX_SAFE_INTEGER, 1);
      const sessionRow = mem.getSession(sessionId);
      const turn = latest.length > 0 ? Number(latest[0].turn) : Number(sessionRow?.turns ?? 0);
      if (!Number.isFinite(turn) || turn < 1) throw new Error('这个会话还没有可保存的轮次');
      const localCfg = {
        ...cfg,
        capture: {
          ...(cfg?.capture ?? {}),
          snapshotTurns: intIn(args?.turns, 2, 30, Number(cfg?.capture?.snapshotTurns ?? 10)),
          snapshotChars: intIn(args?.chars, 400, 4000, Number(cfg?.capture?.snapshotChars ?? 2000))
        }
      };
      const result = captureSnapshot({
        mem,
        cfg: localCfg,
        sessionId,
        project,
        upToTurn: turn,
        summary: optionalText(args?.note, 200) ?? '',
        tokenCount: 0,
        reason: 'manual'
      });
      if (result === null) throw new Error('这个会话还没有可保存的内容');
      mem.addActivity('tool-snapshot', { session: sessionId, nodeId: result.id, detail: `第${turn}轮/${result.tokens}t` });
      return { id: result.id, turn: result.turn, lines: result.lines, tokens: result.tokens };
    }
  };

  const toolPanel = {
    name: 'memory_panel',
    description:
      '打开记忆库的可视化面板（原生 Windows 窗口，只读）。用户说“打开面板 / 看看记忆库 / 看一下记了些什么”时调用；面板已打开时会自动切到前台。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['opened', 'exe', 'message'],
        properties: {
          opened: { type: 'boolean' },
          exe: { type: 'string' },
          message: { type: 'string' }
        }
      },
      render: (_args, value) => [{ type: 'text', text: value.message }]
    },
    execute: async () => {
      const exe = cfg.panel?.exe ?? '';
      if (exe.length === 0 || !existsSync(exe)) {
        return { opened: false, exe, message: `没有找到面板程序：${exe || '（未配置 panel.exe）'}` };
      }
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(exe, [], { detached: true, stdio: 'ignore', env });
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      child.unref();
      mem.addActivity('panel', { detail: 'open MemoryPanel' });
      return { opened: true, exe, message: '记忆库面板已打开（若已在运行会自动切到前台）。' };
    }
  };

  // ---------------------------------------------------------------- 外部导入
  // 预留接口：只写 event 表，不写 node，不参与检索。默认 dryRun，
  // 想真正写入必须显式 dryRun=false。
  const toolImport = {
    name: 'memory_import',
    description:
      '从本地其它 AI 平台的会话记录里导入原始对话（只进 event 表，不进检索，可在 memory_expand / memory_timeline 里回看）。默认 dryRun=preview。先用 action=list 看有哪些适配器，再用 action=detect 看有哪些会话。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'detect', 'preview', 'run'], description: 'list=适配器清单；detect=会话清单；preview=只读试算；run=写入' },
        platform: { type: 'string', description: '适配器 id，例如 workbuddy' },
        session: { type: 'string', description: 'detect 返回的会话 key' },
        limit: { type: 'integer', description: '单次最多导入多少条事件，默认 500，最大 20000' },
        chars: { type: 'integer', description: '单条文本上限，默认 600' },
        dryRun: { type: 'boolean', description: '默认 true；只有显式 false 才写入' },
        includeTools: { type: 'boolean', description: '是否导入工具调用事件；不传则用各适配器默认值' },
        overwrite: { type: 'boolean', description: '该会话已导入过时，是否删除旧 event 后重导' }
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'action', 'message'],
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          importers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                version: { type: 'integer' },
                description: { type: 'string' }
              }
            }
          },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                key: { type: 'string' },
                sizeMB: { type: 'number' },
                updatedAt: { type: 'integer' }
              }
            }
          },
          preview: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                turn: { type: 'integer' },
                kind: { type: 'string' },
                tool: { type: 'string' },
                text: { type: 'string' }
              }
            }
          },
          written: { type: 'integer' },
          skipped: { type: 'integer' }
        }
      },
      render: (_args, value) => {
        const lines = [value.message];
        if (Array.isArray(value.importers) && value.importers.length > 0) {
          lines.push('\u53ef\u7528\u9002\u914d\u5668\uff1a');
          for (const item of value.importers) lines.push(`- ${item.id} (${item.label}) v${item.version}`);
        }
        if (Array.isArray(value.sessions) && value.sessions.length > 0) {
          lines.push(`\u53ef\u5bfc\u4f1a\u8bdd ${value.sessions.length} \u4e2a\uff08\u6700\u65b0\u5728\u524d\uff09\uff1a`);
          for (const item of value.sessions.slice(0, 8)) {
            lines.push(`- ${item.key}  ${item.sizeMB.toFixed(1)} MB`);
          }
        }
        if (Array.isArray(value.preview) && value.preview.length > 0) {
          lines.push('\u9884\u89c8\uff08\u524d ' + value.preview.length + ' \u6761\uff09\uff1a');
          for (const item of value.preview) {
            lines.push(`- [${item.kind}${item.tool ? `/${item.tool}` : ''}] \u7b2c${item.turn}\u8f6e ${item.text}`);
          }
        }
        return [{ type: 'text', text: lines.join('\n') }];
      }
    },
    execute: async (args) => {
      const action = String(args?.action ?? '');
      // action 白名单：早于任何分支，避免未知 action 落到写入路径（2026-12-05 缺陷审查 1.4）
      const ACTIONS = ['list', 'detect', 'preview', 'run'];
      if (!ACTIONS.includes(action)) {
        return { ok: false, action, message: `未知 action：${action || '(empty)'}。可用：list / detect / preview / run。` };
      }
      const platform = typeof args?.platform === 'string' ? args.platform.trim() : '';
      const session = typeof args?.session === 'string' ? args.session.trim() : '';
      // 非数字入参必须回落到默认值：Math.min(20000, NaN) 仍是 NaN，会让上限保护整段失效（缺陷审查 2.1）
      const limitRaw = Number(args?.limit);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(20000, Math.floor(limitRaw))) : 500;
      const charsRaw = Number(args?.chars);
      const chars = Number.isFinite(charsRaw) ? Math.max(100, Math.min(4000, Math.floor(charsRaw))) : 600;
      const dryRun = args?.dryRun !== false;

      if (action === 'list') {
        const importers = listImporters();
        return {
          ok: true,
          action,
          importers,
          message: `\u5df2\u6ce8\u518c ${importers.length} \u4e2a\u5bfc\u5165\u5668\u3002\u5bfc\u5165\u53ea\u5199 event \u8868\uff0c\u4e0d\u53c2\u4e0e\u68c0\u7d22\u3002`
        };
      }

      const importer = getImporter(platform);
      if (importer === null) {
        return { ok: false, action, message: `\u672a\u77e5\u9002\u914d\u5668\uff1a${platform || '(empty)'}\u3002\u5148\u7528 action=list \u67e5\u770b\u3002` };
      }
      const importerCfg = cfg?.importers?.adapters?.[importer.id] ?? {};

      if (action === 'detect') {
        let detected;
        try {
          detected = await importer.detect(importerCfg);
        } catch (error) {
          return { ok: false, action, message: `detect \u5931\u8d25\uff1a${error?.message ?? error}` };
        }
        if (detected.ok !== true) {
          return { ok: false, action, message: `\u4e0d\u53ef\u7528\uff1a${detected.reason ?? '\u672a\u77e5\u539f\u56e0'}` };
        }
        const sessions = detected.sessions.slice(0, 20).map((item) => {
          const size = Number(item.size);
          return {
            key: item.key,
            // 适配器不返回 size 时不能落成 NaN（JSON 会变 null，违反 type:number）
            sizeMB: Number.isFinite(size) ? Math.round((size / 1048576) * 10) / 10 : 0,
            updatedAt: Number(item.updatedAt ?? 0)
          };
        });
        return {
          ok: true,
          action,
          sessions,
          message: `\u5171 ${detected.sessions.length} \u4e2a\u4f1a\u8bdd\uff0c\u76ee\u5f55\uff1a${detected.dir}`
        };
      }

      if (session.length === 0) {
        return { ok: false, action, message: '\u9700\u8981 session\u3002\u5148\u7528 action=detect \u62ff\u4f1a\u8bdd key\u3002' };
      }
      const willWrite = action === 'run' && !dryRun;
      // 写入开关先判：导入被关掉时应提示「未开启」，而不是先撞「已导入过」（2026-12-05 交接单 4）
      if (willWrite && cfg?.importers?.enabled !== true) {
        return {
          ok: false,
          action: 'run',
          message:
            '\u5bfc\u5165\u5199\u5165\u672a\u5f00\u542f\uff08importers.enabled=false\uff09\u3002\u628a cordis.patch.yml \u91cc importers.enabled \u6539\u4e3a true \u540e\u91cd\u542f\uff1b' +
            '\u73b0\u5728\u4ecd\u53ef\u7528 action=preview \u53ea\u8bfb\u8bd5\u7b97\u3002'
        };
      }
      // 幂等：真写入路径先查标记，已导入过就拒绝，不再读盘（缺陷审查 1.3）
      const doneKey = `import:done:${session}`;
      const doneAt = Number(mem.getMeta(doneKey) ?? 0);
      const overwrite = args?.overwrite === true;
      if (willWrite && doneAt > 0 && !overwrite) {
        return {
          ok: false,
          action: 'run',
          message: `\u8be5\u4f1a\u8bdd\u5df2\u4e8e ${new Date(doneAt).toISOString()} \u5bfc\u5165\u8fc7\u3002\u786e\u8ba4\u91cd\u5bfc\u8bf7\u4f20 overwrite=true\uff08\u4f1a\u5148\u5220\u9664\u8be5 session \u7684\u65e7 event\uff09\u3002`
        };
      }
      let read;
      try {
        // 只在显式传入时透传 includeTools，让各适配器保留自己的默认值（zcode 默认 true，其余 false）
        const readOpts = { limit, maxChars: chars, config: importerCfg };
        if (typeof args?.includeTools === 'boolean') readOpts.includeTools = args.includeTools;
        read = await importer.read(session, readOpts);
      } catch (error) {
        return { ok: false, action, message: `\u8bfb\u53d6\u5931\u8d25\uff1a${error?.message ?? error}` };
      }
      const events = Array.isArray(read.events) ? read.events : [];

      if (action === 'preview' || dryRun) {
        return {
          ok: true,
          action: 'preview',
          skipped: Number(read.skipped ?? 0),
          preview: events.slice(0, 8).map((item) => ({
            turn: item.turn,
            kind: item.kind,
            ...(item.tool === undefined ? {} : { tool: item.tool }),
            text: truncate(item.text, 120)
          })),
          message: `\u8bd5\u7b97\uff1a${events.length} \u6761\u4e8b\u4ef6\uff0c\u8df3\u8fc7 ${Number(read.skipped ?? 0)} \u884c\uff08reasoning/\u5feb\u7167/\u7ed3\u679c\u91cd\u590d\uff09\u3002\u672a\u5199\u5165\uff1bdryRun=false \u624d\u843d\u5e93\u3002`
        };
      }

      // 真正写入：event 表，session 用 import:<platform>:<id> 前缀。
      // importers.enabled 已在读盘前判定，这里不再重复。
      const project = `import:${importer.id}`;
      let written = 0;
      // 事务：中途失败不留半截数据，重跑不会与残留叠加（缺陷审查 2.2）
      mem.tx(() => {
        // 0 条不做任何破坏性操作：overwrite 也不能删掉该会话已有的导入数据，
        // 标记同样保持不变（2026-12-05 复核发现：DELETE 无条件执行会静默删数据）。
        if (events.length === 0) return;
        if (doneAt > 0) mem.run('DELETE FROM event WHERE session = ?', session);
        for (const item of events) {
          mem.addEvent({
            session,
            project,
            turn: item.turn,
            kind: item.kind,
            tool: item.tool,
            text: item.text,
            chars: item.chars
          });
          written += 1;
        }
        // 0 条事件不写标记：源里只有 reasoning/快照时不该把会话永久锁死（交接单 5）
        if (written > 0) mem.setMeta(doneKey, Date.now());
        mem.addActivity('tool-import', { session, detail: `${importer.id} -> ${written} events` });
      });
      return {
        ok: true,
        action: 'run',
        written,
        skipped: Number(read.skipped ?? 0),
        message:
          written > 0
            ? `\u5df2\u5199\u5165 ${written} \u6761\u4e8b\u4ef6\u5230 session ${session}\u3002\u5b83\u4eec\u4e0d\u8fdb\u68c0\u7d22\uff0c\u7528 memory_expand session=${session} \u56de\u770b\u3002`
            : doneAt > 0
              ? `\u672c\u6b21\u89e3\u6790\u51fa 0 \u6761\u4e8b\u4ef6\uff08\u6e90\u91cc\u53ea\u6709 reasoning/\u5feb\u7167/\u88ab\u8fc7\u6ee4\u7684\u884c\uff09\uff1b\u672a\u5199\u5165\uff0c\u4e5f\u672a\u5220\u9664\u8be5\u4f1a\u8bdd\u5df2\u6709\u7684\u5bfc\u5165\u6570\u636e\uff0c\u6807\u8bb0\u4fdd\u6301\u4e0d\u53d8\uff0c\u7a0d\u540e\u53ef\u91cd\u8bd5\u3002`
              : `\u672c\u6b21\u89e3\u6790\u51fa 0 \u6761\u4e8b\u4ef6\uff08\u6e90\u91cc\u53ea\u6709 reasoning/\u5feb\u7167/\u88ab\u8fc7\u6ee4\u7684\u884c\uff09\uff0c\u672a\u5199\u5165\u4e5f\u672a\u6807\u8bb0\u5df2\u5bfc\u5165\uff0c\u7a0d\u540e\u53ef\u91cd\u8bd5\u3002`
      };
    }
  };

  return [toolSearch, toolRemember, toolFeedback, toolForget, toolExpand, toolTimeline, toolSnapshot, toolStats, toolMaintain, toolPanel, toolImport];
}

export { estimateTokens, normalizeSpace };
