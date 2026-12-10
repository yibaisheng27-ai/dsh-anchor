import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TTL_DAYS, classify, inferDomain, normalizeCategory } from './categories.js';
import {
  clamp01,
  contentText,
  coverage,
  dayKey,
  dice,
  estimateTokens,
  hasChangeMarker,
  jaccard,
  normalizeSpace,
  polarityOf,
  queryTokens,
  buildIdf,
  weightedCoverage,
  redact,
  sha1,
  tokenize,
  truncate,
  uniqueTokens
} from './text.js';
import { personalizedPageRank } from './graph.js';
import { DAY_MS, defaultStability, retentionOf, similarityFromTokens, similarityOf } from './scoring.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS node (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  hash TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.6,
  salience REAL NOT NULL DEFAULT 0.5,
  evidence INTEGER NOT NULL DEFAULT 1,
  use_count INTEGER NOT NULL DEFAULT 0,
  inject_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by INTEGER,
  source_session TEXT,
  source_seq INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  last_access_at INTEGER,
  stability REAL,
  polarity INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS node_hash ON node(hash);
CREATE INDEX IF NOT EXISTS node_kind ON node(kind, status);
CREATE INDEX IF NOT EXISTS node_scope ON node(scope, scope_key, status);
CREATE INDEX IF NOT EXISTS node_updated ON node(updated_at);

CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(node_id UNINDEXED, tokens);

CREATE TABLE IF NOT EXISTS edge (
  src INTEGER NOT NULL,
  dst INTEGER NOT NULL,
  rel TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0.5,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, rel)
);
CREATE INDEX IF NOT EXISTS edge_dst ON edge(dst);

CREATE TABLE IF NOT EXISTS tool_stat (
  tool TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  calls INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  fail INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  max_ms INTEGER NOT NULL DEFAULT 0,
  last_used INTEGER,
  last_error TEXT,
  PRIMARY KEY (tool, project)
);

CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  turns INTEGER NOT NULL DEFAULT 0,
  user_msgs INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  summarized_upto_turn INTEGER NOT NULL DEFAULT 0,
  last_summary_at INTEGER,
  summary_calls INTEGER NOT NULL DEFAULT 0,
  overhead_in INTEGER NOT NULL DEFAULT 0,
  overhead_out INTEGER NOT NULL DEFAULT 0,
  inject_tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session TEXT,
  type TEXT NOT NULL,
  node_id INTEGER,
  tool TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  session TEXT,
  signal TEXT NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS recall (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session TEXT,
  turn INTEGER,
  node_ids TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  profile_tokens INTEGER NOT NULL DEFAULT 0,
  digest_tokens INTEGER NOT NULL DEFAULT 0,
  candidates INTEGER NOT NULL DEFAULT 0,
  avg_score REAL NOT NULL DEFAULT 0,
  coverage REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  turn INTEGER,
  kind TEXT NOT NULL,
  tool TEXT,
  text TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  ref TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS event_session ON event(session, turn);
CREATE INDEX IF NOT EXISTS event_created ON event(created_at);

CREATE TABLE IF NOT EXISTS budget (
  day TEXT PRIMARY KEY,
  summary_calls INTEGER NOT NULL DEFAULT 0,
  overhead_in INTEGER NOT NULL DEFAULT 0,
  overhead_out INTEGER NOT NULL DEFAULT 0,
  inject_tokens INTEGER NOT NULL DEFAULT 0
);

-- 语义向量（可选组件 lib/embed.js 产出）。表为空时检索自动退回纯词法。
CREATE TABLE IF NOT EXISTS node_vec (
  node_id INTEGER PRIMARY KEY REFERENCES node(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  dim INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  vec BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS node_vec_model ON node_vec(model);
`;

const ACTIVE = 'active';

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * 作用域键规范化：Windows 路径大小写不敏感、斜杠写法多样、尾部斜杠多余。
 * 不统一的话，同一条记忆会因为 `D:\A` 与 `d:/a/` 两种写法被当成两个项目。
 */
export function normalizeScopeKey(key) {
  return String(key ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * 两个 project 键是否指同一个工作区：完全相等，或一方是另一方的子目录。
 * 在 workspace/sub 里接着干活不该失忆；但要求至少三层路径，
 * 免得 `c:/` 或 `c:/users` 把整台机器的记忆都算成同项目。
 */
export function sameProjectKey(left, right) {
  const a = normalizeScopeKey(left);
  const b = normalizeScopeKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if ((short.match(/\//g) ?? []).length < 2) return false;
  return long.startsWith(`${short}/`);
}

const BARE_ASCII_TERM = /^[a-z0-9_]{3,40}$/;

/**
 * 生成一个 FTS5 匹配项。中文 bigram 用精确短语（bigram 本身就是滑动窗口，
 * 天然等价于子串匹配）；ASCII 标识符加前缀通配，让 ops 命中 ops_bash、
 * agen 命中 agents —— 否则代码类记忆只有整词完全一致才搜得到。
 * 只有 [a-z0-9_] 组成的裸词才用通配语法，其余一律引号包裹防语法注入。
 */
export function ftsTerm(token) {
  const raw = String(token ?? '');
  if (raw.length === 0) return '""';
  return BARE_ASCII_TERM.test(raw) ? `${raw}*` : `"${raw.replace(/"/g, '')}"`;
}

export class Memory {
  constructor(cfg, logger = () => {}) {
    this.cfg = cfg;
    this.log = logger;
    this.dbPath = cfg.dbPath;
    this.statements = new Map();
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);
    this.txDepth = 0;
    this.sessionProjectCache = new Map();
    this.idfCache = null;
    this.idfCacheAt = 0;
    this.migrate();
    this.setMeta('schema_version', '6');
  }

  /** Additive migrations: existing databases keep their rows. */
  migrate() {
    const previousVersion = Number(this.getMeta('schema_version') ?? 0);
    const columns = new Set(this.all('PRAGMA table_info(node)').map((row) => row.name));
    if (!columns.has('category')) this.db.exec("ALTER TABLE node ADD COLUMN category TEXT NOT NULL DEFAULT ''");
    if (!columns.has('last_verified_at')) this.db.exec('ALTER TABLE node ADD COLUMN last_verified_at INTEGER');
    if (!columns.has('source_ref')) this.db.exec('ALTER TABLE node ADD COLUMN source_ref TEXT');
    if (!columns.has('valid_from')) this.db.exec('ALTER TABLE node ADD COLUMN valid_from INTEGER');
    if (!columns.has('valid_to')) this.db.exec('ALTER TABLE node ADD COLUMN valid_to INTEGER');
    if (!columns.has('last_access_at')) this.db.exec('ALTER TABLE node ADD COLUMN last_access_at INTEGER');
    if (!columns.has('stability')) this.db.exec('ALTER TABLE node ADD COLUMN stability REAL');
    if (!columns.has('polarity')) this.db.exec('ALTER TABLE node ADD COLUMN polarity INTEGER NOT NULL DEFAULT 1');
    this.db.exec('CREATE INDEX IF NOT EXISTS node_category ON node(category, status)');
    this.db.exec('CREATE INDEX IF NOT EXISTS node_valid ON node(status, valid_to)');

    const recallColumns = new Set(this.all('PRAGMA table_info(recall)').map((row) => row.name));
    if (!recallColumns.has('candidates')) this.db.exec('ALTER TABLE recall ADD COLUMN candidates INTEGER NOT NULL DEFAULT 0');
    if (!recallColumns.has('avg_score')) this.db.exec('ALTER TABLE recall ADD COLUMN avg_score REAL NOT NULL DEFAULT 0');
    if (!recallColumns.has('coverage')) this.db.exec('ALTER TABLE recall ADD COLUMN coverage REAL NOT NULL DEFAULT 0');
    if (!recallColumns.has('profile_tokens')) this.db.exec('ALTER TABLE recall ADD COLUMN profile_tokens INTEGER NOT NULL DEFAULT 0');
    if (!recallColumns.has('digest_tokens')) this.db.exec('ALTER TABLE recall ADD COLUMN digest_tokens INTEGER NOT NULL DEFAULT 0');

    // Bi-temporal backfill: existing rows become valid from creation time.
    this.run('UPDATE node SET valid_from = COALESCE(valid_from, created_at) WHERE valid_from IS NULL');
    this.run('UPDATE node SET last_access_at = COALESCE(last_access_at, last_used_at, updated_at) WHERE last_access_at IS NULL');

    const pending = this.all("SELECT id, kind, scope, tags, title, body, category, confidence, evidence, polarity FROM node WHERE category = '' OR stability IS NULL");
    for (const row of pending) {
      const category =
        row.category ||
        classify({
          kind: row.kind,
          scope: row.scope,
          tags: safeTags(row.tags),
          title: row.title,
          body: row.body
        });
      const stability = defaultStability({ category }) * (0.8 + 0.4 * clamp01(row.confidence ?? 0.6));
      const policyLike = category === 'preference' || row.kind === 'policy';
      this.run(
        `UPDATE node SET category = ?, last_verified_at = COALESCE(last_verified_at, updated_at),
           stability = COALESCE(stability, ?), polarity = ? WHERE id = ?`,
        category,
        stability,
        previousVersion < 4 && policyLike ? polarityOf(`${row.title} ${row.body}`) : row.polarity ?? 1,
        row.id
      );
    }

    // Repair the lexical index if a database was copied without its FTS shadow
    // tables or if a previous run crashed between a write and an index update.
    const nodeCount = Number(this.get('SELECT COUNT(*) AS c FROM node')?.c ?? 0);
    const ftsCount = Number(this.get('SELECT COUNT(*) AS c FROM node_fts')?.c ?? 0);
    // v6：索引从「去重词集」改为「保留词频」，旧库即使条数一致也必须重建。
    if (nodeCount !== ftsCount || previousVersion < 6) {
      this.db.exec('DELETE FROM node_fts');
      for (const row of this.all('SELECT id, title, body, tags FROM node')) {
        this.writeFts(row.id, row.title, row.body, safeTags(row.tags));
      }
    }
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  stmt(sql) {
    let prepared = this.statements.get(sql);
    if (prepared === undefined) {
      prepared = this.db.prepare(sql);
      this.statements.set(sql, prepared);
    }
    return prepared;
  }

  run(sql, ...params) {
    return this.stmt(sql).run(...params);
  }

  all(sql, ...params) {
    return this.stmt(sql).all(...params);
  }

  get(sql, ...params) {
    return this.stmt(sql).get(...params);
  }

  tx(fn) {
    // 嵌套调用复用外层事务，避免 "cannot start a transaction within a transaction"
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  getMeta(key) {
    const row = this.get('SELECT v FROM meta WHERE k = ?', key);
    return row === undefined ? undefined : row.v;
  }

  setMeta(key, value) {
    this.run('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, String(value));
  }

  // ---------------------------------------------------------------- nodes

  ftsTokens(title, body, tags) {
    const text = [title, body, Array.isArray(tags) ? tags.join(' ') : ''].join(' ');
    const tokens = tokenize(text).slice(0, 600);
    // v5 用 new Set 去重，bm25 的词频恒为 1：长文里出现十次的关键词和出现一次
    // 同权，短小的关键词堆砌条目反而容易压过真正详实的记忆。v6 保留词频，
    // 但单个 token 最多留 8 次，免得一篇文档靠刷词淹没整个索引。
    const MAX_TF = 8;
    const counts = new Map();
    const order = [];
    for (const token of tokens) {
      const count = counts.get(token) ?? 0;
      if (count === 0) order.push(token);
      if (count < MAX_TF) counts.set(token, count + 1);
    }
    const out = [];
    for (const token of order) {
      for (let i = 0; i < counts.get(token); i += 1) out.push(token);
    }
    return out.join(' ');
  }

  writeFts(id, title, body, tags) {
    this.run('DELETE FROM node_fts WHERE node_id = ?', id);
    this.run('INSERT INTO node_fts(node_id, tokens) VALUES(?, ?)', id, this.ftsTokens(title, body, tags));
  }

  /**
   * Insert or reconcile one memory node.
   *
   * Reconciliation follows the Mem0 add/update/delete loop, implemented
   * locally and deterministically: exact hash first, then a similarity search
   * within the same scope. Near-duplicates update the existing row (evidence
   * grows), explicit changes supersede the old row, and anything else becomes
   * a new node linked to its nearest neighbours (A-MEM style Zettelkasten
   * links, which later feed the PageRank recall step).
   */
  upsertNode(input) {
    // 节点写入、FTS 索引、边与 supersede 必须同进同退，避免留下半条记录
    return this.tx(() => this.upsertNodeTx(input));
  }

  upsertNodeTx(input) {
    const now = Date.now();
    const kind = input.kind ?? 'semantic';
    const scope = input.scope ?? 'project';
    const scopeKey = input.scopeKey ?? (scope === 'global' ? '' : input.project ?? '');
    const title = truncate(normalizeSpace(redact(input.title ?? '')), 160) || '(untitled)';
    const body = truncate(normalizeSpace(redact(input.body ?? '')), 4000);
    const baseTags = Array.isArray(input.tags)
      ? [...new Set(input.tags.map((tag) => truncate(normalizeSpace(String(tag)), 40)).filter(Boolean))]
      : [];
    // 领域标签：与 category 正交，用 tags 承载，不新增表字段。
    // 放在最前面，避免被 tags 的 12 条上限从尾部截掉。
    const domain = inferDomain({ title, body, existing: baseTags });
    const tags = [`domain:${domain}`, ...baseTags.filter((tag) => !tag.startsWith('domain:'))].slice(0, 12);
    const category = normalizeCategory(input.category) ?? classify({ kind, scope, tags, title, body });
    const sourceRef = typeof input.sourceRef === 'string' ? truncate(input.sourceRef, 120) : null;
    const hash = input.hash ?? sha1([kind, scope, scopeKey, title.toLowerCase()].join('|'));
    const confidence = clamp(num(input.confidence, 0.6), 0, 1);
    const salience = clamp(num(input.salience, 0.5), 0, 1);
    const policyLike = category === 'preference' || kind === 'policy';
    const polarity = Number.isFinite(Number(input.polarity))
      ? Number(input.polarity) < 0
        ? -1
        : 1
      : policyLike
        ? polarityOf(`${title} ${body}`)
        : 1;
    const existing = this.get('SELECT * FROM node WHERE hash = ?', hash);
    const trial = input.trial === true;
    // 墓碑：归档/被取代的节点不允许被归纳路径的重导入复活；只有用户原话
    // capture 或显式工具写入（revive: true）可以复活。
    const reviveAllowed = input.revive === true;

    if (existing !== undefined && existing.status !== 'forgotten') {
      if (trial) return { id: Number(existing.id), created: false, merged: false, blocked: 'trial-existing' };
      if ((existing.status === 'archived' || existing.status === 'superseded') && !reviveAllowed) {
        return { id: Number(existing.id), created: false, merged: false, blocked: 'tombstoned' };
      }
      this.mergeNode(existing, { title, body, tags, category, confidence, salience, sourceRef, polarity, evidence: 1 }, now);
      if (Number.isFinite(input.supersedes) && input.supersedes > 0 && Number(input.supersedes) !== Number(existing.id)) {
        this.supersede(Number(input.supersedes), Number(existing.id), 'supersedes');
      }
      return { id: Number(existing.id), created: false, merged: true, updated: true };
    }

    if (existing !== undefined) {
      // A previously forgotten row: revive it with the new content.
      const stability = this.stabilityFor(category, confidence, 1);
      this.run(
        `UPDATE node SET title = ?, body = ?, tags = ?, category = ?, confidence = ?, salience = ?, evidence = 1,
           updated_at = ?, last_verified_at = ?, last_access_at = ?, status = ?, superseded_by = NULL,
           valid_from = ?, valid_to = NULL, stability = ?, polarity = ?, source_ref = COALESCE(?, source_ref)
         WHERE id = ?`,
        title,
        body,
        JSON.stringify(tags),
        category,
        confidence,
        salience,
        now,
        now,
        now,
        ACTIVE,
        now,
        stability,
        polarity,
        sourceRef,
        existing.id
      );
      this.writeFts(existing.id, title, body, tags);
      return { id: Number(existing.id), created: true, merged: false };
    }

    let supersedesId = Number.isFinite(input.supersedes) && input.supersedes > 0 ? Number(input.supersedes) : null;
    let related = [];
    const dedupe = this.cfg?.dedupe ?? {};
    if (!trial && input.reconcile !== false && dedupe.enabled !== false) {
      const near = this.findNear({ kind, scope, scopeKey, category, title, body, polarity }, 8);
      const best = near[0];
      const mergeThreshold = clamp(num(dedupe.mergeThreshold, 0.82), 0.5, 1);
      const strongTitle =
        best !== undefined &&
        Number(best.similarity?.title ?? 0) >= 0.85 &&
        Number(best.similarity?.body ?? 0) >= 0.3 &&
        Number(best.similarity?.covered ?? 0) >= 0.5;
      if (
        best !== undefined &&
        Number(best.polarity ?? 1) === polarity &&
        (Number(best.similarity?.combined ?? 0) >= mergeThreshold || strongTitle)
      ) {
        this.mergeNode(
          best,
          { title, body, tags, category, confidence, salience, sourceRef, polarity, evidence: 1 },
          now
        );
        if (supersedesId !== null && supersedesId !== Number(best.id)) {
          const old = this.getNode(supersedesId);
          if (old !== undefined && old.status === ACTIVE) this.supersede(supersedesId, Number(best.id), 'supersedes');
        }
        return { id: Number(best.id), created: false, merged: true, updated: true, similarity: best.similarity };
      }
      if (
        supersedesId === null &&
        best !== undefined &&
        this.contradicts(best, { title, body, polarity }) &&
        Number(best.similarity?.title ?? 0) >= 0.5
      ) {
        supersedesId = Number(best.id);
      }
      related = near.filter((node) => node.id !== supersedesId).slice(0, 3);
    }
    // 试用条目不得取代常备节点：取代关系只在晋升后由每日整理建立。
    if (trial) supersedesId = null;

    const stability = this.stabilityFor(category, confidence, 1);
    const result = this.run(
      `INSERT INTO node(kind, scope, scope_key, title, body, tags, category, hash, confidence, salience, evidence,
         status, source_session, source_seq, source_ref, last_verified_at, created_at, updated_at,
         valid_from, valid_to, last_access_at, stability, polarity)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      kind,
      scope,
      scopeKey,
      title,
      body,
      JSON.stringify(tags),
      category,
      hash,
      confidence,
      salience,
      trial ? 'provisional' : ACTIVE,
      input.session ?? null,
      input.seq ?? null,
      sourceRef,
      now,
      now,
      now,
      now,
      now,
      stability,
      polarity
    );
    const id = Number(result.lastInsertRowid);
    this.writeFts(id, title, body, tags);
    if (supersedesId !== null && supersedesId !== id) this.supersede(supersedesId, id, 'supersedes');
    this.linkRelated(id, related);
    return { id, created: true, merged: false };
  }

  /** Half-life in days for a new node. More confident / more repeated = longer. */
  stabilityFor(category, confidence = 0.6, evidence = 1) {
    const base = defaultStability({ category });
    const confidenceFactor = 0.8 + 0.4 * clamp01(confidence);
    const evidenceFactor = 1 + Math.min(1, Math.log1p(Math.max(0, Number(evidence) || 1)) / 3);
    return Math.min(1080, Math.round(base * confidenceFactor * evidenceFactor * 10) / 10);
  }

  /** Nearest active nodes in the same scope, by graph similarity (internal). */
  findNear(input, limit = 8) {
    const text = `${input.title ?? ''} ${truncate(input.body ?? '', 260)}`;
    const tokens = queryTokens(text, 24);
    if (tokens.length === 0) return [];
    const match = tokens.map((token) => `"${token.replace(/"/g, '')}"`).join(' OR ');
    const rows = this.all(
      'SELECT node_id, bm25(node_fts) AS rank FROM node_fts WHERE node_fts MATCH ? ORDER BY rank LIMIT ?',
      match,
      Math.max(12, limit * 3)
    );
    const out = [];
    for (const row of rows) {
      const node = this.getNode(Number(row.node_id));
      if (node === undefined || node.status !== ACTIVE) continue;
      if (node.scope !== input.scope || node.scope_key !== input.scopeKey) continue;
      // 快照是压缩现场的副本，标题都来自首句；并进来会把真实事实染成 snapshot
      if (safeTags(node.tags).includes('snapshot')) continue;
      const sameKind = node.kind === input.kind;
      const policyPair = node.kind === 'policy' && (input.kind === 'policy' || input.category === 'preference');
      if (!sameKind && !policyPair) continue;
      const similarity = similarityOf(input, node);
      if (similarity.combined < clamp(num(input.minSimilarity, 0.35), 0.1, 0.9)) continue;
      out.push({ ...node, similarity, rank: -num(row.rank, 0) });
    }
    out.sort((a, b) => b.similarity.combined - a.similarity.combined);
    return out.slice(0, limit);
  }

  /** Merge a new observation into an existing row without letting stale text win. */
  mergeNode(existing, input, now = Date.now()) {
    const nextTitle = normalizeSpace(input.title ?? '') || existing.title;
    const nextBody = mergeBody(existing.body, input.body);
    const nextTags = [...new Set([...safeTags(existing.tags), ...(input.tags ?? [])])].slice(0, 12);
    const confidence = clamp(Math.min(1, Math.max(num(existing.confidence, 0.6), num(input.confidence, 0.6)) + 0.02), 0, 1);
    const salience = clamp(Math.min(1, Math.max(num(existing.salience, 0.5), num(input.salience, 0.5)) + 0.02), 0, 1);
    const evidence = Math.max(1, Number(existing.evidence ?? 1) + Number(input.evidence ?? 1));
    const stability = Math.min(
      1080,
      Math.round(Math.max(num(existing.stability, 0), this.stabilityFor(input.category ?? existing.category, confidence, evidence)) * 1.15 * 10) / 10
    );
    const polarity = input.polarity ?? existing.polarity ?? 1;
    this.run(
      `UPDATE node SET title = ?, body = ?, tags = ?, category = ?, confidence = ?, salience = ?, evidence = ?,
         updated_at = ?, last_verified_at = ?, last_access_at = COALESCE(last_access_at, ?), status = ?,
         valid_to = NULL, stability = ?, polarity = ?, source_ref = COALESCE(?, source_ref)
       WHERE id = ?`,
      nextTitle,
      nextBody,
      JSON.stringify(nextTags),
      input.category ?? existing.category,
      confidence,
      salience,
      evidence,
      now,
      now,
      now,
      ACTIVE,
      stability,
      polarity,
      input.sourceRef ?? null,
      existing.id
    );
    this.writeFts(existing.id, nextTitle, nextBody, nextTags);
    return {
      id: Number(existing.id),
      created: false,
      merged: true,
      updated: true
    };
  }

  /** True when a new statement explicitly replaces an old one with opposite polarity. */
  contradicts(oldNode, input) {
    const oldPolarity = Number(oldNode.polarity ?? 1);
    const newPolarity = Number(input.polarity ?? 1);
    if (oldPolarity === newPolarity) return false;
    const similarity = similarityOf(input, oldNode);
    if (similarity.title < 0.45 && similarity.combined < 0.42) return false;
    return hasChangeMarker(`${input.title ?? ''} ${input.body ?? ''}`) || input.contradicts === true;
  }

  /** A-MEM style links to the nearest neighbours. */
  linkRelated(id, nodes) {
    for (const node of nodes) {
      const weight = clamp(0.3 + 0.6 * Number(node.similarity?.combined ?? 0), 0.3, 0.9);
      this.addEdge(Number(id), Number(node.id), 'related', weight);
    }
  }

  supersede(oldId, newId, rel = 'supersedes') {
    const old = this.get('SELECT id, status, valid_to FROM node WHERE id = ?', oldId);
    if (old === undefined) return false;
    const now = Date.now();
    this.run(
      'UPDATE node SET status = ?, superseded_by = ?, valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?',
      'superseded',
      newId,
      now,
      now,
      oldId
    );
    this.addEdge(newId, oldId, rel, rel === 'contradicts' ? 0.85 : 0.9);
    return true;
  }

  getNode(id) {
    return this.get('SELECT * FROM node WHERE id = ?', Number(id));
  }

  /**
   * 把外部候选 id（例如向量召回结果）补成节点行，并套用与 searchNodes
   * 完全相同的可见性规则。词法与向量两路必须共享这套过滤，
   * 否则向量会把别的项目/别的会话的记忆带进结果。
   */
  hydrateCandidates(ids, options = {}) {
    const includeArchived = options.includeArchived === true;
    const trialOn = this.cfg?.consolidate?.provisional?.enabled === true;
    const wanted = [];
    const seen = new Set();
    for (const raw of ids ?? []) {
      const id = Number(raw);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      wanted.push(id);
    }
    if (wanted.length === 0) return [];
    // 一条 IN 查询取回，避免逐 id 往返（60 条候选就是 60 次查询）。
    const placeholders = wanted.map(() => '?').join(',');
    const rows = this.all(`SELECT * FROM node WHERE id IN (${placeholders})`, ...wanted);
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    const out = [];
    for (const id of wanted) {
      const node = byId.get(id);
      if (node === undefined) continue;
      if (
        node.status !== ACTIVE &&
        !(trialOn && node.status === 'provisional') &&
        !(includeArchived && node.status === 'archived')
      )
        continue;
      if (node.valid_to != null && !includeArchived) continue;
      if (!this.readable(node, options)) continue;
      if (options.category !== undefined && node.category !== options.category) continue;
      if (options.domain !== undefined) {
        const nodeTags = safeTags(node.tags);
        const found = nodeTags.find((tag) => typeof tag === 'string' && tag.startsWith('domain:'));
        const value = found === undefined ? 'general' : found.slice('domain:'.length);
        if (value !== options.domain) continue;
      }
      out.push(node);
    }
    return out;
  }

  addEdge(src, dst, rel, weight = 0.5) {
    if (src === dst) return;
    const now = Date.now();
    this.run(
      `INSERT INTO edge(src, dst, rel, weight, updated_at) VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(src, dst, rel) DO UPDATE SET weight = MIN(1.0, edge.weight + ?), updated_at = excluded.updated_at`,
      src,
      dst,
      rel,
      clamp(weight, 0, 1),
      now,
      rel === 'co_recall' ? 0.04 : 0.02
    );
  }

  edgesOf(id) {
    return this.all(
      'SELECT src, dst, rel, weight FROM edge WHERE (src = ? OR dst = ?) ORDER BY weight DESC LIMIT 40',
      id,
      id
    );
  }

  /**
   * Retrieve by full-text relevance, filtered to the scopes this session may
   * read. Each hit carries its bm25 score and the fraction of the query it
   * actually covers; ranking itself happens in recall/tools so that injected
   * memories and explicit searches share one formula.
   */
  searchNodes(queryText, options = {}) {
    const limit = clamp(num(options.limit, 40), 1, 120);
    const tokens = queryTokens(queryText);
    if (tokens.length === 0) return [];
    const match = tokens.map(ftsTerm).join(' OR ');
    const rows = this.all(
      'SELECT node_id, bm25(node_fts) AS rank FROM node_fts WHERE node_fts MATCH ? ORDER BY rank LIMIT ?',
      match,
      // 预取窗口要比最终 limit 宽：可见性/状态过滤发生在 SQL 之后，
      // 多项目共用一个大库时，窄窗口会把本该召回的条目挤出去。
      Math.max(limit * 3, 60)
    );
    const querySet = [...new Set(tokens)];
    // IDF 表按缓存复用（最多 5 分钟），让罕见词命中比常见词更值钱。
    // 缓存失效只影响覆盖率的权重，不影响 FTS 命中本身。
    if (this.idfCache === null || Date.now() - this.idfCacheAt > 300000) {
      const docs = this.all("SELECT title, body, tags FROM node WHERE status = 'active' AND valid_to IS NULL");
      this.idfCache = buildIdf(docs.map((row) => uniqueTokens(`${row.title} ${row.body} ${safeTags(row.tags).join(' ')}`, 500)));
      this.idfCacheAt = Date.now();
    }
    const idf = this.idfCache;
    const includeArchived = options.includeArchived === true;
    const trialOn = this.cfg?.consolidate?.provisional?.enabled === true;
    const nodes = [];
    for (const row of rows) {
      const id = Number(row.node_id);
      if (!Number.isFinite(id)) continue;
      const node = this.getNode(id);
      if (node === undefined) continue;
      if (
        node.status !== ACTIVE &&
        !(trialOn && node.status === 'provisional') &&
        !(includeArchived && node.status === 'archived')
      )
        continue;
      if (node.valid_to != null && !includeArchived) continue;
      if (!this.readable(node, options)) continue;
      if (options.category !== undefined && node.category !== options.category) continue;
      // 领域过滤：tags 里带 domain:xxx。历史节点没有该标签时按 general 处理，
      // 否则写入时还没这个维度的条目在 domain=dsh 下会全部消失。
      if (options.domain !== undefined) {
        const nodeTags = safeTags(node.tags);
        const found = nodeTags.find((tag) => typeof tag === 'string' && tag.startsWith('domain:'));
        const value = found === undefined ? 'general' : found.slice('domain:'.length);
        if (value !== options.domain) continue;
      }
      let bm25 = -num(row.rank, 0);
      // 标题原样命中加成（2026-12-02）：用户常把记忆标题整句贴回来搜，
      // 但长查询会带进更多 token，命中「自检/环自」的噪声条目把排名稀释掉，
      // 实测贴完整标题反而搜不到自己。标题字符有 80% 以上出现在查询里就加权。
      const titleChars = String(node.title ?? '').replace(/\s+/g, '');
      if (titleChars.length >= 4) {
        const queryChars = String(queryText ?? '').replace(/\s+/g, '');
        let overlap = 0;
        for (const ch of titleChars) if (queryChars.includes(ch)) overlap += 1;
        if (overlap / titleChars.length >= 0.8) bm25 += 20;
      }
      const covered = weightedCoverage(querySet, uniqueTokens(`${node.title} ${node.body} ${safeTags(node.tags).join(' ')}`, 500), idf);
      nodes.push({ ...node, rank: bm25, bm25, coverage: covered });
    }
    nodes.sort((a, b) => b.bm25 - a.bm25);
    return nodes.slice(0, limit);
  }

  /**
   * 确定性直查（Engram 式静态记忆层）。
   *
   * node_hash 唯一索引 + sha1(kind|scope|scopeKey|title) 一直用于写入去重；
   * 这里在召回侧补上对称的「静态键 → 节点」通道：当提问里明确出现某条
   * 常备偏好/约定的标题时直接命中，跳过 FTS5 / PPR / MMR 整条动态链路。
   * 一条 SQL、不改 schema、未命中自动回退原链路。
   */
  staticLookup(promptText, options = {}) {
    const text = String(promptText ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (text.length < 2) return [];
    const minTitle = clamp(num(options.minTitleChars, 4), 2, 20);
    const limit = clamp(num(options.maxNodes, 2), 1, 8);
    const categories =
      Array.isArray(options.categories) && options.categories.length > 0
        ? options.categories.map(String).slice(0, 8)
        : ['preference'];
    const kinds =
      Array.isArray(options.kinds) && options.kinds.length > 0
        ? options.kinds.map(String).slice(0, 8)
        : ['policy'];
    const catPh = categories.map(() => '?').join(',');
    const kindPh = kinds.map(() => '?').join(',');
    const rows = this.all(
      `SELECT * FROM node
       WHERE status = ? AND valid_to IS NULL AND length(title) >= ?
         AND (category IN (${catPh}) OR kind IN (${kindPh}))
         AND (instr(?, lower(title)) > 0 OR instr(lower(title), ?) > 0)
       ORDER BY salience DESC, confidence DESC, updated_at DESC LIMIT ?`,
      ACTIVE,
      minTitle,
      ...categories,
      ...kinds,
      text,
      text,
      limit * 3
    );
    const out = [];
    for (const node of rows) {
      if (node.status !== ACTIVE || node.valid_to != null) continue;
      if (!this.readable(node, options)) continue;
      if (out.length >= limit) break;
      out.push({ ...node, rank: 12, bm25: 12, coverage: 1, staticHit: true });
    }
    return out;
  }

  /** 常备条目：全局偏好/约定 + 当前项目的环境事实，用于会话起始简报。 */
  baseNodes(project, limit = 8) {
    // L1 成员判定：全局常备与项目环境事实之外，项目级长期约定（preference）
    // 同属常备层；preference 优先于 env，避免环境事实把约定挤出简报。
    return this.all(
      `SELECT * FROM node
       WHERE status = ? AND (scope = 'global' OR (scope = 'project' AND scope_key = ? AND category IN ('env', 'preference')))
       ORDER BY CASE WHEN category = 'preference' THEN 0 ELSE 1 END, salience DESC, confidence DESC, updated_at DESC LIMIT ?`,
      ACTIVE,
      project ?? '',
      Math.max(1, limit)
    );
  }

  markVerified(ids) {
    const now = Date.now();
    for (const id of ids) this.run('UPDATE node SET last_verified_at = ? WHERE id = ?', now, id);
  }

  /**
   * 可见性判定。
   *
   * project：路径写法差异（大小写、斜杠、尾斜杠）和子目录都算同一工作区，
   *   否则换个目录打开就等于失忆。
   * session：除了自己的会话，同一工作区的历史会话记忆也放行 —— 会话级记忆
   *   过去只有产生它的那个会话读得到，consolidate 没跑就永远沉在库里。
   *   该放宽由 cfg.recall.sessionFallback 控制，默认开，置 false 可回到旧语义。
   */
  readable(node, options = {}) {
    if (node.scope === 'global') return true;
    if (node.scope === 'project') {
      if (options.project === undefined) return true;
      if (normalizeScopeKey(options.project) === '') return normalizeScopeKey(node.scope_key) === '';
      return sameProjectKey(node.scope_key, options.project);
    }
    if (node.scope === 'session') {
      if (options.sessionId === undefined) return true;
      if (node.scope_key === options.sessionId) return true;
      if (this.cfg?.recall?.sessionFallback === false) return false;
      if (!options.project) return false;
      const owner = this.sessionProjectOf(node.scope_key);
      return owner !== '' && sameProjectKey(owner, options.project);
    }
    if (node.scope === 'agent') return options.agentKey === undefined || node.scope_key === options.agentKey;
    return false;
  }

  // ---------------------------------------------------------- activation

  /**
   * Graph recall as a Personalized PageRank random walk with restart.
   * Seeds are the lexical hits; energy flows over weighted edges for a few
   * iterations, so multi-hop neighbours can surface without a hub winning just
   * because it has the most edges. Returns activation normalized to [0,1].
   */
  spreadActivation(seeds, hops = 2) {
    const seedMap = new Map();
    const seedIds = new Set();
    for (const seed of seeds) {
      const id = Number(seed.id);
      const score = Number(seed.score);
      if (!Number.isFinite(id) || !Number.isFinite(score) || score <= 0) continue;
      seedMap.set(id, score);
      seedIds.add(id);
    }
    if (seedMap.size === 0) return { activation: new Map(), seedIds };

    const maxSeed = Math.max(...seedMap.values());
    // 墓碑节点不得充当扩散桥梁：被取代/归档的记忆不能借 PPR 复活邻域。
    const aliveCache = new Map();
    const alive = (id) => {
      let ok = aliveCache.get(id);
      if (ok === undefined) {
        const node = this.getNode(id);
        ok = node !== undefined && node.status === ACTIVE && node.valid_to == null;
        aliveCache.set(id, ok);
      }
      return ok;
    };
    const neighbors = (id) =>
      this.edgesOf(id)
        .filter((edge) => edge.rel !== 'contradicts' && edge.rel !== 'merged_into')
        .map((edge) => ({
          id: Number(edge.src) === Number(id) ? Number(edge.dst) : Number(edge.src),
          // co_recall 只是「常被一起召回」的共现统计，且每次召回都会 +0.04，
          // 久了会压过真正的语义 related 边。扩散时按 rel 降权，别让共现
          // 网络伪装成概念关联。
          weight: Math.max(0, Number(edge.weight) || 0) * (edge.rel === 'co_recall' ? 0.45 : 1)
        }))
        .filter((entry) => alive(entry.id));

    const walk = personalizedPageRank(seedMap, neighbors, {
      restart: Number(this.cfg?.recall?.restart ?? 0.35),
      iterations: Math.max(4, Number(this.cfg?.recall?.pprIterations ?? 8)),
      maxNodes: Math.max(40, Number(this.cfg?.recall?.maxCandidates ?? 64) * 6)
    });

    const activation = new Map();
    for (const [id, value] of walk) {
      if (seedIds.has(id)) {
        activation.set(id, seedMap.get(id));
        continue;
      }
      const energy = maxSeed * value * 0.9;
      if (energy >= 0.02) activation.set(id, energy);
    }
    return { activation, seedIds };
  }

  /**
   * 给完全孤立的活跃节点补语义近邻。写入时如果调用方没传 related 列表，
   * 节点就只有 co_recall 共现边（甚至一条边都没有），图扩散对它们完全失效。
   * 每天维护时低阈值找同 scope 的近邻补边，只补完全孤立的节点，
   * 不改已有边、不跨作用域连边。
   */
  repairIsolatedEdges() {
    const cfg = this.cfg?.recall?.graphRepair ?? {};
    if (cfg.enabled === false) return 0;
    const minSimilarity = clamp(num(cfg.minSimilarity, 0.25), 0.1, 0.8);
    const maxNeighbors = clamp(num(cfg.maxNeighbors, 2), 1, 5);
    const isolated = this.all(
      `SELECT id, kind, scope, scope_key, title, body, category FROM node n
       WHERE n.status = ? AND n.valid_to IS NULL
         AND NOT EXISTS (SELECT 1 FROM edge e WHERE e.src = n.id OR e.dst = n.id)`,
      ACTIVE
    );
    let repaired = 0;
    for (const node of isolated) {
      // findNear 读的是驼峰 scopeKey，DB 行是 snake_case scope_key，必须显式映射
      const near = this.findNear({ ...node, scopeKey: node.scope_key, minSimilarity }, maxNeighbors);
      if (near.length === 0) continue;
      this.linkRelated(node.id, near);
      repaired += 1;
    }
    return repaired;
  }

  reinforceCoRecall(ids) {
    const list = ids.slice(0, 6);
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) this.addEdge(list[i], list[j], 'co_recall', 0.45);
    }
  }

  markUsed(ids) {
    const now = Date.now();
    for (const id of ids) {
      // Merely being injected is weak evidence: grow stability slowly, never
      // as much as explicit "useful" feedback.
      this.run(
        `UPDATE node SET inject_count = inject_count + 1, last_used_at = ?, last_access_at = ?,
           stability = MIN(1080, COALESCE(stability, 30) * 1.05) WHERE id = ?`,
        now,
        now,
        id
      );
      // 试用晋升：反复被注入是归纳猜测赢得常备资格的唯一自动证据。
      this.run(
        `UPDATE node SET status = ?, updated_at = ? WHERE id = ? AND status = 'provisional' AND inject_count >= ?`,
        ACTIVE,
        now,
        id,
        Math.max(1, Number(this.cfg?.consolidate?.provisional?.promoteAfterInjections ?? 3))
      );
    }
  }

  // ------------------------------------------------------------ feedback

  /**
   * 「真被读过」的强证据：调用方主动展开某条记忆去核对原文时才记一次。
   * 与 markUsed 严格分开——那只是被塞进上下文（弱证据，只涨 inject_count）。
   * 2026-12-09 起：use_count 此前只有 memory_feedback(useful) 能写，实测全库为 0，
   * 导致打分里"使用强化"整条通道是死的，只剩 inject_count 顶替并被自我强化。
   */
  markReferenced(ids) {
    const now = Date.now();
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isFinite(id)) continue;
      this.run('UPDATE node SET use_count = use_count + 1, last_access_at = ? WHERE id = ?', now, id);
    }
  }

  applyFeedback(ids, signal, note, sessionId) {
    return this.tx(() => this.applyFeedbackTx(ids, signal, note, sessionId));
  }

  applyFeedbackTx(ids, signal, note, sessionId) {
    const now = Date.now();
    let updated = 0;
    for (const raw of ids) {
      const id = Number(raw);
      if (!Number.isFinite(id)) continue;
      const node = this.getNode(id);
      if (node === undefined) continue;
      let confidence = num(node.confidence, 0.6);
      let salience = num(node.salience, 0.5);
      let stability = Math.max(1, num(node.stability, 30));
      let status = node.status;
      let validTo = node.valid_to ?? null;
      if (signal === 'useful') {
        confidence = Math.min(1, confidence + 0.08);
        salience = Math.min(1, salience + 0.08);
        stability = Math.min(1080, stability * 1.6);
        this.run('UPDATE node SET use_count = use_count + 1 WHERE id = ?', id);
      } else if (signal === 'wrong') {
        confidence = Math.max(0, confidence - 0.25);
        salience = Math.max(0, salience - 0.15);
        stability = Math.max(1, stability * 0.5);
        // 2026-12-09：错误记忆必须立刻退出注入池，不能只降权。
        // 旧行为只把 confidence 减到 0.47 就完事，节点仍 active，recall 照样每轮把
        // 错内容复述一遍（#501 实测 conf=0.47 / inject_count=2 / 仍 active）。
        // 归档是可逆的：后续 useful 反馈会按下面 1090 行那段逻辑把节点复活。
        status = 'archived';
        validTo = validTo ?? now;
      } else {
        confidence = Math.max(0, confidence - 0.2);
        salience = Math.max(0, salience - 0.1);
        stability = Math.max(1, stability * 0.4);
        status = 'archived';
        validTo = validTo ?? now;
      }
      if (confidence <= 0.1 && signal !== 'useful') status = 'archived';
      // 试用条目是未证实的归纳猜测：一旦收到 wrong 就淘汰，不留在动态召回里
      // 继续占位（0.9.8 修复）。单次 wrong 只降 0.25 置信度，到不了 0.1 的
      // 通用归档线，若不单独处理会永久停在 provisional。
      if (node.status === 'provisional' && signal === 'wrong') {
        status = 'archived';
        validTo = validTo ?? now;
      }
      if ((node.status === 'archived' || node.status === 'provisional') && signal === 'useful') {
        status = ACTIVE;
        // 复活必须清 valid_to，否则召回侧仍按过期过滤，节点「复活但不可见」。
        validTo = null;
      }
      this.run(
        `UPDATE node SET confidence = ?, salience = ?, stability = ?, status = ?, valid_to = ?,
           last_verified_at = COALESCE(?, last_verified_at), updated_at = ? WHERE id = ?`,
        confidence,
        salience,
        stability,
        status,
        validTo,
        signal === 'useful' ? now : null,
        now,
        id
      );
      this.run('INSERT INTO feedback(ts, node_id, session, signal, note) VALUES(?, ?, ?, ?, ?)', now, id, sessionId ?? null, signal, truncate(normalizeSpace(redact(note ?? '')), 400));
      updated += 1;
    }
    return updated;
  }

  forget({ id, query, mode = 'archive', project, sessionId }) {
    return this.tx(() => this.forgetTx({ id, query, mode, project, sessionId }));
  }

  forgetTx({ id, query, mode = 'archive', project, sessionId }) {
    const targets = [];
    if (Number.isFinite(id) && id > 0) {
      const node = this.getNode(id);
      if (node !== undefined) targets.push(node);
    } else if (typeof query === 'string' && query.trim().length > 0) {
      const found = this.searchNodes(query, { limit: 5, project, sessionId });
      for (const node of found.slice(0, 3)) targets.push(node);
    }
    let affected = 0;
    for (const node of targets) {
      const nodeId = Number(node.id);
      if (mode === 'delete') {
        this.run('DELETE FROM node_fts WHERE node_id = ?', nodeId);
        this.run('DELETE FROM edge WHERE src = ? OR dst = ?', nodeId, nodeId);
        this.run('DELETE FROM node WHERE id = ?', nodeId);
        this.run('DELETE FROM feedback WHERE node_id = ?', nodeId);
        this.run('DELETE FROM activity WHERE node_id = ?', nodeId);
      } else {
        this.run(
          'UPDATE node SET status = ?, valid_to = COALESCE(valid_to, ?), updated_at = ? WHERE id = ?',
          'archived',
          Date.now(),
          Date.now(),
          nodeId
        );
      }
      this.run('INSERT INTO activity(ts, session, type, node_id, detail) VALUES(?, ?, ?, ?, ?)', Date.now(), sessionId ?? null, mode === 'delete' ? 'forget-delete' : 'forget-archive', nodeId, truncate(node.title, 120));
      affected += 1;
    }
    return affected;
  }

  /** Purge everything one session produced; used for test/throwaway conversations. */
  forgetSession(sessionId, mode = 'delete', options = {}) {
    return this.tx(() => this.forgetSessionTx(sessionId, mode, options));
  }

  forgetSessionTx(sessionId, mode = 'delete', options = {}) {
    const key = String(sessionId ?? '');
    if (key.length === 0) return 0;
    // 传 scopes 时只回收指定层级：探针会话只清 session 级产物，
    // 不把从用户原话里提取的全局偏好一并归档（误判时那是真实数据）。
    const scopes = Array.isArray(options.scopes)
      ? options.scopes.filter((scope) => typeof scope === 'string' && scope.length > 0)
      : [];
    const rows = scopes.length > 0
      ? this.all(
          `SELECT id FROM node WHERE source_session = ? AND scope IN (${scopes.map(() => '?').join(',')})`,
          key,
          ...scopes
        )
      : this.all('SELECT id FROM node WHERE source_session = ?', key);
    let affected = 0;
    for (const row of rows) {
      if (this.forget({ id: Number(row.id), mode }) > 0) affected += 1;
    }
    this.run('DELETE FROM recall WHERE session = ?', key);
    this.run('DELETE FROM event WHERE session = ?', key);
    return affected;
  }

  // -------------------------------------------------------------- events

  /**
   * Raw layer: bounded verbatim excerpts per turn. Full transcripts already
   * live in the host's session files; here we keep enough to re-read the
   * original wording without duplicating gigabytes.
   */
  addEvent({ session, project, turn, kind, tool, text, chars, ref, maxChars = 600 } = {}) {
    if (typeof session !== 'string' || session.length === 0) return 0;
    if (typeof text !== 'string') return 0;
    const clean = normalizeSpace(redact(text));
    if (clean.length === 0) return 0;
    const stored = truncate(clean, Math.max(80, Number(maxChars) || 600));
    const result = this.run(
      `INSERT INTO event(session, project, turn, kind, tool, text, chars, ref, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      session,
      project ?? '',
      Number.isFinite(Number(turn)) ? Number(turn) : null,
      String(kind ?? 'note'),
      tool === undefined || tool === null ? null : truncate(String(tool), 60),
      stored,
      Number.isFinite(Number(chars)) ? Number(chars) : clean.length,
      ref ?? null,
      Date.now()
    );
    return Number(result.lastInsertRowid);
  }

  getEvent(id) {
    return this.get('SELECT * FROM event WHERE id = ?', Number(id));
  }

  eventsFor(session, turn, limit = 12) {
    if (typeof session !== 'string' || session.length === 0) return [];
    const cap = Math.max(1, Math.min(50, Number(limit) || 12));
    if (turn !== undefined && turn !== null && Number.isFinite(Number(turn))) {
      return this.all('SELECT * FROM event WHERE session = ? AND turn = ? ORDER BY id LIMIT ?', session, Number(turn), cap);
    }
    return this.all('SELECT * FROM event WHERE session = ? ORDER BY id DESC LIMIT ?', session, cap);
  }

  /**
   * Per-turn view of one session for the progress digest and the timeline
   * tool: user ask, assistant answer, tool count. `beforeTurn` keeps the
   * turn being answered out of its own digest.
   */
  sessionTurns(session, beforeTurn, limit = 3) {
    if (typeof session !== 'string' || session.length === 0) return [];
    const cap = Math.max(1, Math.min(40, Number(limit) || 3));
    const current = Number(beforeTurn);
    const bound = Number.isFinite(current) ? current : Number.MAX_SAFE_INTEGER;
    const rows = this.all(
      `SELECT turn, kind, tool, text FROM event
       WHERE session = ? AND turn IS NOT NULL AND turn < ?
       ORDER BY turn DESC, id ASC`,
      session,
      bound
    );
    const groups = [];
    let last = null;
    for (const row of rows) {
      const turn = Number(row.turn);
      if (last === null || turn !== last.turn) {
        if (groups.length >= cap) break;
        last = { turn, user: '', assistant: '', tools: 0 };
        groups.push(last);
      }
      if (row.kind === 'user') {
        if (last.user === '') last.user = String(row.text ?? '');
      } else if (row.kind === 'assistant') {
        // 一次回答可能被拆成多条消息，取最长的一段而不是最后一条
        const text = String(row.text ?? '');
        if (text.length > last.assistant.length) last.assistant = text;
      } else if (row.kind === 'tool') {
        last.tools += 1;
      }
    }
    return groups.reverse();
  }

  firstUserEvent(session) {
    if (typeof session !== 'string' || session.length === 0) return null;
    return (
      this.get(
        `SELECT turn, text FROM event
         WHERE session = ? AND kind = 'user' AND turn IS NOT NULL
         ORDER BY turn ASC, id ASC LIMIT 1`,
        session
      ) ?? null
    );
  }

  /** Undo `${sessionId}#${turn}`, the reference format nodes store. */
  parseRef(ref) {
    if (typeof ref !== 'string' || ref.length < 3) return null;
    // 参考格式有三种实际形态：
    //   session-abc#12            → 正常
    //   session-abc#12#reasoning  → 思考教训条目，第三段是来源标签
    //   session-abc               → 只存会话
    // 旧实现用 lastIndexOf('#') 切分，遇到第三段会把 "reasoning" 当轮次解析，
    // Number('reasoning') 是 NaN，于是整条退化成「找不到原文」。
    const parts = ref.split('#');
    const session = parts[0];
    if (session.length === 0) return null;
    if (parts.length === 1) return { session, turn: undefined };
    const turn = Number(parts[1]);
    if (!Number.isFinite(turn)) return { session, turn: undefined };
    return { session, turn };
  }

  excerptForNode(node, maxChars = 360) {
    const parsed = this.parseRef(node?.source_ref);
    if (parsed === null) return null;
    const rows = this.eventsFor(parsed.session, parsed.turn, 8);
    if (rows.length === 0) return null;
    const rank = { assistant: 0, tool: 1, user: 2 };
    const picked = [];
    const seen = new Set();
    let used = 0;
    for (const row of [...rows].sort((a, b) => (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3))) {
      // 每类只取一段：同一类塞多段会把预算耗在重复内容上
      if (seen.has(row.kind)) continue;
      const label = row.kind === 'tool' ? `工具${row.tool ? ` ${row.tool}` : ''}` : row.kind === 'user' ? '用户' : '助手';
      const room = maxChars - used - label.length - 3;
      if (room < 40) break;
      seen.add(row.kind);
      picked.push({ id: row.id, label, text: truncate(row.text, room) });
      used += Math.min(row.text.length, room) + label.length + 3;
    }
    if (picked.length === 0) return null;
    picked.sort((a, b) => a.id - b.id);
    return { text: picked.map((p) => `（${p.label}）${p.text}`).join('\n'), ref: node.source_ref };
  }

  // --------------------------------------------------------- tool stats

  recordTool(tool, project, ok, ms, errorText) {
    const now = Date.now();
    const duration = Math.max(0, Math.round(num(ms, 0)));
    this.run(
      `INSERT INTO tool_stat(tool, project, calls, ok, fail, total_ms, max_ms, last_used, last_error)
       VALUES(?, ?, 1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tool, project) DO UPDATE SET
         calls = tool_stat.calls + 1,
         ok = tool_stat.ok + excluded.ok,
         fail = tool_stat.fail + excluded.fail,
         total_ms = tool_stat.total_ms + excluded.total_ms,
         max_ms = MAX(tool_stat.max_ms, excluded.max_ms),
         last_used = excluded.last_used,
         last_error = COALESCE(excluded.last_error, tool_stat.last_error)`,
      String(tool),
      project ?? '',
      ok ? 1 : 0,
      ok ? 0 : 1,
      duration,
      duration,
      now,
      ok ? null : truncate(normalizeSpace(redact(errorText ?? '')), 300)
    );
  }

  toolHints(project, limit = 3) {
    const rows = this.all(
      `SELECT tool, calls, ok, fail, total_ms FROM tool_stat
       WHERE project = ? AND calls >= 4 ORDER BY calls DESC LIMIT ?`,
      project ?? '',
      limit
    );
    if (rows.length === 0) {
      const global = this.all(
        `SELECT tool, SUM(calls) AS calls, SUM(ok) AS ok, SUM(fail) AS fail, SUM(total_ms) AS total_ms
         FROM tool_stat GROUP BY tool HAVING calls >= 6 ORDER BY calls DESC LIMIT ?`,
        limit
      );
      return global.map(shapeToolRow);
    }
    return rows.map(shapeToolRow);
  }

  // ------------------------------------------------------------- profile

  /**
   * Aggregate raw signals for the user profile: where this machine actually
   * spends sessions, which tools get used, how long the user's asks are.
   * Pure reads; profile.js decides what is worth a line.
   */
  profileFacts(project) {
    const projects = this.all(
      `SELECT project, COUNT(*) AS sessions, COALESCE(SUM(turns), 0) AS turns, MAX(last_at) AS last_at
       FROM session WHERE project != '' GROUP BY project ORDER BY last_at DESC LIMIT 8`
    );
    const projectTools = this.all(
      `SELECT tool, SUM(calls) AS calls, SUM(fail) AS fail FROM tool_stat
       WHERE project = ? GROUP BY tool ORDER BY calls DESC, fail ASC, tool ASC LIMIT 8`,
      project ?? ''
    );
    const projectCalls = projectTools.reduce((sum, row) => sum + num(row.calls), 0);
    const tools =
      projectCalls >= 3
        ? projectTools
        : this.all(
            `SELECT tool, SUM(calls) AS calls, SUM(fail) AS fail FROM tool_stat
             GROUP BY tool ORDER BY calls DESC, fail ASC, tool ASC LIMIT 8`
          );
    const ask = this.get(
      "SELECT COUNT(*) AS samples, COALESCE(AVG(chars), 0) AS avg_chars FROM event WHERE kind = 'user' AND chars > 0"
    );
    return {
      projects: projects.map((row) => ({
        path: row.project,
        sessions: num(row.sessions),
        turns: num(row.turns)
      })),
      tools: tools.map((row) => ({ tool: row.tool, calls: num(row.calls), fail: num(row.fail) })),
      toolsScope: projectCalls >= 3 ? 'project' : 'global',
      ask: { samples: num(ask?.samples), avgChars: Math.round(num(ask?.avg_chars)) }
    };
  }

  // ------------------------------------------------------------ sessions

  ensureSession(id, project) {
    const now = Date.now();
    this.run(
      `INSERT INTO session(id, project, started_at, last_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET last_at = excluded.last_at,
         project = CASE WHEN session.project = '' THEN excluded.project ELSE session.project END`,
      id,
      project ?? '',
      now,
      now
    );
    this.sessionProjectCache.delete(String(id));
  }

  bumpSession(id, field, amount = 1) {
    const allowed = new Set(['turns', 'user_msgs', 'tool_calls', 'overhead_in', 'overhead_out', 'inject_tokens', 'summary_calls']);
    if (!allowed.has(field)) return;
    this.run(`UPDATE session SET ${field} = ${field} + ?, last_at = ? WHERE id = ?`, amount, Date.now(), id);
  }

  setSession(id, fields) {
    const allowed = new Set(['summarized_upto_turn', 'last_summary_at', 'project', 'overhead_in', 'overhead_out']);
    const entries = Object.entries(fields).filter(([key]) => allowed.has(key));
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
    this.run(`UPDATE session SET ${assignments}, last_at = ? WHERE id = ?`, ...entries.map(([, value]) => value), Date.now(), id);
    this.sessionProjectCache.delete(String(id));
  }

  getSession(id) {
    return this.get('SELECT * FROM session WHERE id = ?', id);
  }

  /**
   * 会话所属工作区（带缓存）。可见性判定会对每条候选节点调用一次，
   * 不缓存的话一次召回要多打几十次 session 查询。
   */
  sessionProjectOf(sessionId) {
    const key = String(sessionId ?? '');
    if (key === '') return '';
    let cached = this.sessionProjectCache.get(key);
    if (cached === undefined) {
      cached = String(this.get('SELECT project FROM session WHERE id = ?', key)?.project ?? '');
      this.sessionProjectCache.set(key, cached);
    }
    return cached;
  }

  // --------------------------------------------------------------- budget

  budget(day = dayKey()) {
    this.run('INSERT INTO budget(day) VALUES(?) ON CONFLICT(day) DO NOTHING', day);
    const row = this.get('SELECT * FROM budget WHERE day = ?', day);
    return row ?? { day, summary_calls: 0, overhead_in: 0, overhead_out: 0, inject_tokens: 0 };
  }

  addBudget(fields) {
    const day = dayKey();
    this.run('INSERT INTO budget(day) VALUES(?) ON CONFLICT(day) DO NOTHING', day);
    const allowed = new Set(['summary_calls', 'overhead_in', 'overhead_out', 'inject_tokens']);
    const entries = Object.entries(fields).filter(([key]) => allowed.has(key));
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${key} = ${key} + ?`).join(', ');
    this.run(`UPDATE budget SET ${assignments} WHERE day = ?`, ...entries.map(([, value]) => value), day);
  }

  // ------------------------------------------------------------- telemetry

  addActivity(type, { session, nodeId, tool, detail } = {}) {
    this.run(
      'INSERT INTO activity(ts, session, type, node_id, tool, detail) VALUES(?, ?, ?, ?, ?, ?)',
      Date.now(),
      session ?? null,
      String(type),
      nodeId ?? null,
      tool === undefined || tool === null ? null : String(tool).slice(0, 60),
      // detail 常带工具参数或用户原话，入库前同样要过脱敏
      detail === undefined || detail === null ? null : truncate(normalizeSpace(redact(String(detail))), 500)
    );
  }

  logRecall(sessionId, turn, ids, tokens, extra = {}) {
    this.tx(() => {
      this.run(
        `INSERT INTO recall(ts, session, turn, node_ids, tokens, profile_tokens, digest_tokens, candidates, avg_score, coverage)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        Date.now(),
        sessionId ?? null,
        turn ?? null,
        JSON.stringify(ids),
        tokens,
        Math.max(0, Number(extra.profileTokens ?? 0)),
        Math.max(0, Number(extra.digestTokens ?? 0)),
        Math.max(0, Number(extra.candidates ?? 0)),
        Math.max(0, Number(extra.avgScore ?? 0)),
        Math.max(0, Math.min(1, Number(extra.coverage ?? 0)))
      );
      this.addBudget({ inject_tokens: tokens });
      if (sessionId) this.bumpSession(sessionId, 'inject_tokens', tokens);
    });
  }

  /**
   * 记一次注入：召回日志、节点强化、共现边一次提交，失败不留半套。
   * `ids` 是本轮召回命中的全部节点（进召回日志）；`usedIds` 是真正发到上下文、
   * 用户实际看到的节点（进 markUsed / 共现边）。缺省时 usedIds = ids，兼容旧调用。
   * 增量注入去重跳过的轮次必须传 usedIds=[]，否则「没被看到」的节点也会涨
   * inject_count 并把试用条目假晋升为 active（0.9.8 修复）。
   */
  applyRecall({ sessionId, turn, ids, usedIds, tokens, extra = {} }) {
    const reallyUsed = Array.isArray(usedIds) ? usedIds : ids;
    return this.tx(() => {
      this.logRecall(sessionId, turn, ids, tokens, extra);
      this.markUsed(reallyUsed);
      this.reinforceCoRecall(reallyUsed);
    });
  }

  /** 本会话已存储原文的粗略 token 量，用于判断整理调用的成本占比。 */
  sessionTrafficTokens(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return 0;
    const row = this.get('SELECT COALESCE(SUM(chars), 0) AS c FROM event WHERE session = ?', sessionId);
    const chars = Number(row?.c ?? 0);
    // 与 estimateTokens 同口径：ASCII 约 4 字符 1 token，非 ASCII 约 0.9 token/字符
    return Math.round(chars * 0.45);
  }

  // ------------------------------------------------------------ lifecycle

  /**
   * Daily homeostasis, three cold-path jobs:
   *   1) raw session episodes older than the TTL are archived (facts survive);
   *   2) edge weights and node stability follow a half-life curve, and nodes
   *      whose retention has collapsed are archived (Ebbinghaus forgetting);
   *   3) near-duplicate nodes are merged deterministically, so the lexical
   *      index does not fill up with paraphrases between LLM consolidations.
   */
  /**
   * 规则式会话记忆晋升（在 maintain 的事务内调用）。
   *
   * 只有「被真正注入过 minInjections 次 + 置信度够高 + 不是探针/快照」的
   * 会话流水才升级到它所属的项目作用域；正文一字不改，因此不会像模型归纳
   * 那样把一次性指令误提成常备偏好。hash 含 scopeKey，必须同步重算，
   * 否则同一条记忆下次写入会被当成另一条新节点。
   */
  promoteSessionMemoriesTx(now, options = {}) {
    const cfg = { ...(this.cfg?.consolidate?.sessionPromotion ?? {}), ...options };
    if (cfg.enabled === false) return 0;
    const minInjections = clamp(num(cfg.minInjections, 2), 1, 20);
    const minConfidence = clamp(num(cfg.minConfidence, 0.7), 0.1, 1);
    const rows = this.all(
      `SELECT n.id, n.kind, n.title, n.tags, s.project AS owner
       FROM node n JOIN session s ON s.id = n.scope_key
       WHERE n.scope = 'session' AND n.kind = 'episodic' AND n.status = ?
         AND n.inject_count >= ? AND n.confidence >= ? AND n.valid_to IS NULL`,
      ACTIVE,
      minInjections,
      minConfidence
    );
    let promoted = 0;
    for (const row of rows) {
      const target = String(row.owner ?? '');
      if (target.length === 0) continue;
      const tags = safeTags(row.tags);
      if (tags.some((tag) => ['probe', 'snapshot', 'test'].includes(tag.toLowerCase()))) continue;
      const nextHash = sha1([row.kind, 'project', target, String(row.title).toLowerCase()].join('|'));
      if (this.get('SELECT id FROM node WHERE hash = ? AND id <> ?', nextHash, row.id) !== undefined) continue;
      this.run(
        "UPDATE node SET scope = 'project', scope_key = ?, hash = ?, updated_at = ? WHERE id = ?",
        target,
        nextHash,
        now,
        row.id
      );
      promoted += 1;
    }
    return promoted;
  }

  maintain(options = {}) {
    const force = options.force === true;
    const now = Date.now();
    const retentionDays = Number(this.cfg?.events?.retentionDays ?? 0);
    if (Number.isFinite(retentionDays) && retentionDays > 0) {
      this.run('DELETE FROM event WHERE created_at < ?', now - retentionDays * DAY_MS);
    }

    // WAL 回收：放在 skipped 判断之前。旧实现只在真正跑完一日一次的衰减后才
    // checkpoint，一天内多次调用（或当天已跑过）时 WAL 会一直涨到自动阈值。
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      /* panel or another reader may hold the WAL */
    }

    const last = Number(this.getMeta('last_decay') ?? 0);
    if (!force && Number.isFinite(last) && now - last < DAY_MS) return { skipped: true };
    this.setMeta('last_decay', String(now));

    const week = now - 7 * DAY_MS;
    const quarter = now - 90 * DAY_MS;

    // 1)+2) 归档与遗忘曲线一次提交，避免只跑了一半留下不一致的留存状态
    const { retired, archived, promoted } = this.tx(() => {
      // 0) 规则式晋升：consolidate 依赖模型调用，没配模型或没到轮次阈值时，
      //    反复被证明有用的会话记忆会永远卡在 session scope。这里用纯规则
      //    （被注入次数 + 置信度 + 非探针）把它们升到所属项目，不调模型、不改正文。
      //    必须放在会话归档之前，否则老条目会先被归档掉。
      const promotedCount = this.promoteSessionMemoriesTx(now);

      // 1) session episodes: keep recent turns for consolidation, retire the rest
      const episodeDays = Number(this.cfg?.capture?.episodeTtlDays ?? 14);
      let retiredCount = 0;
      if (Number.isFinite(episodeDays) && episodeDays > 0) {
        const cutoff = now - episodeDays * DAY_MS;
        // 归档不能只看 use_count：markUsed() 只涨 inject_count，
        // applyFeedback('useful') 才涨 use_count，而后者在真实会话里可能一次
        // 都没发生（实测 103/103 节点 use_count=0）。只看 use_count 会把反复
        // 被注入的会话记忆当作「从未用过」归档。与下方遗忘曲线保持同一口径，
        // 同时用 last_access_at 兜底：久未访问的旧节点仍可归档，避免无限堆积。
        const rows = this.all(
          `SELECT id FROM node WHERE scope = 'session' AND status = ? AND created_at < ?
             AND use_count = 0
             AND (inject_count = 0 OR COALESCE(last_access_at, created_at) < ?)`,
          ACTIVE,
          cutoff,
          cutoff
        );
        for (const row of rows) {
          this.run('UPDATE node SET status = ?, valid_to = ?, updated_at = ? WHERE id = ?', 'archived', now, now, row.id);
          retiredCount += 1;
        }
      }

      // 2) forgetting curve
      this.run("UPDATE edge SET weight = MAX(0.02, weight * 0.97) WHERE rel IN ('co_recall', 'related') AND updated_at < ?", week);
      // 遗忘曲线候选含 provisional：过期且从未被注入/反馈的试用猜测也要归档，
      // 否则它会永远停在试用态占位（0.9.8 修复）。阈值与 active 完全一致，
      // 刚写入的条目不会命中（ageDays > 60 且 retention < 0.12）。
      const candidates = this.all(
        `SELECT id, category, confidence, salience, evidence, use_count, inject_count, created_at, updated_at,
                last_verified_at, stability, scope
         FROM node WHERE status IN (?, 'provisional') AND scope != 'session'`,
        ACTIVE
      );
      let archivedCount = 0;
      for (const row of candidates) {
        const retention = retentionOf(row, now);
        const stamp = Number(row.last_verified_at ?? row.updated_at ?? row.created_at ?? now);
        const ageDays = (now - stamp) / DAY_MS;
        const untouched = Number(row.use_count ?? 0) === 0 && Number(row.inject_count ?? 0) === 0;
        if (retention < 0.12 && untouched && ageDays > 60) {
          this.run('UPDATE node SET status = ?, valid_to = ?, updated_at = ? WHERE id = ?', 'archived', now, now, row.id);
          archivedCount += 1;
        }
      }
      this.run("DELETE FROM edge WHERE weight < 0.05 AND updated_at < ? AND rel IN ('co_recall', 'related')", quarter);
      // 2b) 试用条目独立老化（2026-12-02）：provisional 只是归纳猜测，通用遗忘
      //     曲线要等 60 天，实测有 21 条 8 天前产出、inject_count 仍为 0——它们
      //     说明该话题与日常查询无关。14 天没被任何路径命中就归档，别占着 61 条
      //     里的大半位置。阈值可用 consolidate.provisional.staleDays 覆盖。
      const trialStaleDays = Number(this.cfg?.consolidate?.provisional?.staleDays ?? 14);
      if (Number.isFinite(trialStaleDays) && trialStaleDays > 0) {
        const trialCutoff = now - trialStaleDays * DAY_MS;
        const staleTrials = this.all(
          `SELECT id FROM node
            WHERE status = 'provisional' AND created_at < ?
              AND use_count = 0 AND inject_count = 0`,
          trialCutoff
        );
        for (const row of staleTrials) {
          this.run('UPDATE node SET status = ?, valid_to = ?, updated_at = ? WHERE id = ?', 'archived', now, now, row.id);
          archivedCount += 1;
        }
      }
      return { retired: retiredCount, archived: archivedCount, promoted: promotedCount };
    });

    // 3) deterministic consolidation of near-duplicates
    const dedupe = this.cfg?.dedupe?.enabled === false ? { clusters: 0, merged: 0 } : this.dedupeNodes({ limit: 320 });
    // 3b) 给孤立节点补 related 边（低阈值，只在每日维护时跑）
    const graph = this.repairIsolatedEdges();
    // 4) housekeeping: refresh planner stats and return WAL pages after the
    //    rewrite-heavy jobs above, so the file does not creep between runs.
    try {
      this.db.exec('PRAGMA optimize');
    } catch {
      /* optional */
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* panel or another reader may hold the WAL */
    }
    return { at: now, retired, archived, promoted, graph, merged: dedupe.merged, clusters: dedupe.clusters, size: this.dbSize() };
  }

  dbSize() {
    const sizeOf = (file) => {
      try {
        return fs.statSync(file).size;
      } catch {
        return 0;
      }
    };
    const main = sizeOf(this.dbPath);
    const wal = sizeOf(`${this.dbPath}-wal`);
    return { db: main, wal, total: main + wal };
  }

  /**
   * Merge near-duplicate active nodes inside the same (kind, scope, polarity)
   * bucket. O(n²) is deliberate: n is capped, and this runs at most daily.
   */
  dedupeNodes(options = {}) {
    return this.tx(() => this.dedupeNodesTx(options));
  }

  dedupeNodesTx(options = {}) {
    const now = Date.now();
    const limit = clamp(num(options.limit, 320), 1, 2000);
    const threshold = clamp(num(options.threshold ?? this.cfg?.dedupe?.threshold, 0.82), 0.6, 1);
    const rows = this.all(
      `SELECT id, kind, scope, scope_key, category, title, body, tags, confidence, salience, evidence,
              use_count, inject_count, updated_at, last_verified_at, created_at, stability, polarity
       FROM node WHERE status = ? AND scope != 'session' AND tags NOT LIKE '%"snapshot"%'
       ORDER BY updated_at DESC LIMIT ?`,
      ACTIVE,
      limit
    );
    const parent = new Map();
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      while (parent.get(id) !== root) {
        const next = parent.get(id);
        parent.set(id, root);
        id = next;
      }
      return root;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };
    for (const row of rows) parent.set(row.id, row.id);

    const tokens = new Map();
    const tokensOf = (row) => {
      let entry = tokens.get(row.id);
      if (entry === undefined) {
        entry = { titleTokens: uniqueTokens(row.title, 160), bodyTokens: uniqueTokens(row.body, 300) };
        tokens.set(row.id, entry);
      }
      return entry;
    };

    const buckets = new Map();
    for (const row of rows) {
      const key = [row.kind, row.scope, row.scope_key, row.category, row.polarity ?? 1].join('|');
      const list = buckets.get(key) ?? [];
      list.push(row);
      buckets.set(key, list);
    }
    for (const list of buckets.values()) {
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          const similarity = similarityFromTokens(tokensOf(list[i]), tokensOf(list[j]));
          if (!isNearDuplicate(similarity, threshold)) continue;
          union(list[i].id, list[j].id);
        }
      }
    }

    const clusters = new Map();
    for (const row of rows) {
      const root = find(row.id);
      const list = clusters.get(root) ?? [];
      list.push(row);
      clusters.set(root, list);
    }

    let mergedClusters = 0;
    let mergedNodes = 0;
    for (const list of clusters.values()) {
      if (list.length < 2) continue;
      list.sort((a, b) => Number(a.updated_at) - Number(b.updated_at));
      const keeper = list[list.length - 1];
      let body = keeper.body;
      const tags = new Set(safeTags(keeper.tags));
      let evidence = Number(keeper.evidence ?? 1);
      let salience = Number(keeper.salience ?? 0.5);
      let confidence = Number(keeper.confidence ?? 0.6);
      let stability = Number(keeper.stability ?? 0) || defaultStability(keeper);
      const absorbed = [];
      for (const row of list.slice(0, -1)) {
        body = mergeBody(body, row.body);
        for (const tag of safeTags(row.tags)) tags.add(tag);
        evidence += Number(row.evidence ?? 1);
        salience = Math.max(salience, Number(row.salience ?? 0));
        confidence = Math.max(confidence, Number(row.confidence ?? 0));
        stability = Math.max(stability, Number(row.stability ?? 0) || defaultStability(row));
        absorbed.push(row);
      }
      this.run(
        `UPDATE node SET body = ?, tags = ?, evidence = ?, salience = ?, confidence = ?, stability = ?,
           updated_at = ?, last_verified_at = ? WHERE id = ?`,
        truncate(body, 4000),
        JSON.stringify([...tags].slice(0, 12)),
        evidence,
        salience,
        confidence,
        Math.min(1080, stability * 1.1),
        now,
        now,
        keeper.id
      );
      this.writeFts(keeper.id, keeper.title, body, [...tags]);
      for (const row of absorbed) {
        this.run(
          'UPDATE node SET status = ?, superseded_by = ?, valid_to = ?, updated_at = ? WHERE id = ?',
          'merged',
          keeper.id,
          now,
          now,
          row.id
        );
        this.run('DELETE FROM node_fts WHERE node_id = ?', row.id);
        this.addEdge(keeper.id, row.id, 'merged_into', 0.6);
      }
      this.addActivity('dedupe', { detail: `#${keeper.id} <- ${absorbed.map((row) => `#${row.id}`).join(',')}` });
      mergedClusters += 1;
      mergedNodes += absorbed.length;
    }
    return { clusters: mergedClusters, merged: mergedNodes };
  }

  /** Read-only duplicate diagnostics (used by stats and the panel). */
  duplicateClusters(limit = 400, threshold = undefined) {
    const clusterThreshold = clamp(num(threshold ?? this.cfg?.dedupe?.threshold, 0.82), 0.6, 1);
    const rows = this.all(
      `SELECT id, kind, scope, scope_key, category, title, body, polarity
       FROM node WHERE status = ? AND scope != 'session' AND tags NOT LIKE '%"snapshot"%'
       ORDER BY updated_at DESC LIMIT ?`,
      ACTIVE,
      clamp(num(limit, 400), 1, 2000)
    );
    const parent = new Map(rows.map((row) => [row.id, row.id]));
    const find = (id) => (parent.get(id) === id ? id : (parent.set(id, find(parent.get(id))), parent.get(id)));
    const tokens = new Map();
    const tokensOf = (row) => {
      let entry = tokens.get(row.id);
      if (entry === undefined) {
        entry = { titleTokens: uniqueTokens(row.title, 160), bodyTokens: uniqueTokens(row.body, 300) };
        tokens.set(row.id, entry);
      }
      return entry;
    };
    for (let i = 0; i < rows.length; i += 1) {
      for (let j = i + 1; j < rows.length; j += 1) {
        if (rows[i].kind !== rows[j].kind || rows[i].scope !== rows[j].scope) continue;
        if (rows[i].scope_key !== rows[j].scope_key) continue;
        if (rows[i].category !== rows[j].category) continue;
        if ((rows[i].polarity ?? 1) !== (rows[j].polarity ?? 1)) continue;
        // 2026-12-02：这里原先硬编码 0.75，而 dedupeNodes 用 cfg.dedupe.threshold
        //（默认 0.82）。结果是一簇相似度 0.796 的重复，统计说「有 1 簇」，
        // 用默认参数合并却是 0 条，复查永远不归零。现在默认跟随同一阈值。
        if (!isNearDuplicate(similarityFromTokens(tokensOf(rows[i]), tokensOf(rows[j])), clusterThreshold)) continue;
        const a = find(rows[i].id);
        const b = find(rows[j].id);
        if (a !== b) parent.set(b, a);
      }
    }
    const sizes = new Map();
    for (const row of rows) {
      const root = find(row.id);
      sizes.set(root, (sizes.get(root) ?? 0) + 1);
    }
    let clusters = 0;
    let nodes = 0;
    for (const size of sizes.values()) {
      if (size > 1) {
        clusters += 1;
        nodes += size;
      }
    }
    return { clusters, nodes };
  }

  stats() {
    const counts = this.all('SELECT kind, status, COUNT(*) AS n FROM node GROUP BY kind, status');
    const nodesByKind = {};
    const nodesByStatus = {};
    let total = 0;
    let active = 0;
    for (const row of counts) {
      nodesByKind[row.kind] = (nodesByKind[row.kind] ?? 0) + Number(row.n);
      nodesByStatus[row.status] = (nodesByStatus[row.status] ?? 0) + Number(row.n);
      total += Number(row.n);
      if (row.status === ACTIVE) active += Number(row.n);
    }
    const edges = this.get('SELECT COUNT(*) AS n FROM edge');
    const contradictions = this.get("SELECT COUNT(*) AS n FROM edge WHERE rel = 'contradicts'");
    const categoryRows = this.all("SELECT category, COUNT(*) AS n FROM node WHERE status = 'active' GROUP BY category");
    const nodesByCategory = {};
    for (const row of categoryRows) nodesByCategory[row.category || 'note'] = Number(row.n);
    const sessions = this.get('SELECT COUNT(*) AS n, COALESCE(SUM(turns), 0) AS turns FROM session');
    const recalls = this.get(
      'SELECT COUNT(*) AS n, COALESCE(SUM(tokens), 0) AS tokens, COALESCE(AVG(tokens), 0) AS avg_tokens, COALESCE(AVG(candidates), 0) AS avg_candidates, COALESCE(AVG(coverage), 0) AS avg_coverage FROM recall'
    );
    const events = this.get('SELECT COUNT(*) AS n, COALESCE(SUM(chars), 0) AS chars, COALESCE(SUM(LENGTH(text)), 0) AS stored FROM event');
    const tools = this.all(
      `SELECT tool, SUM(calls) AS calls, SUM(ok) AS ok, SUM(fail) AS fail, SUM(total_ms) AS total_ms
       FROM tool_stat GROUP BY tool ORDER BY calls DESC LIMIT 12`
    );
    const top = this.all(
      'SELECT id, kind, title, inject_count, use_count, confidence FROM node WHERE inject_count > 0 ORDER BY inject_count DESC LIMIT 8'
    );
    const budget = this.budget();
    const dups = this.duplicateClusters(300);
    const sample = this.all(
      `SELECT id, category, confidence, salience, evidence, use_count, inject_count, created_at, updated_at,
              last_verified_at, stability FROM node WHERE status = ? LIMIT 500`,
      ACTIVE
    );
    const avgRetention = sample.length === 0 ? 0 : sample.reduce((sum, row) => sum + retentionOf(row), 0) / sample.length;
    return {
      db: this.dbPath,
      nodes: {
        total,
        active,
        byKind: nodesByKind,
        byStatus: nodesByStatus,
        byCategory: nodesByCategory,
        duplicates: dups,
        contradictions: Number(contradictions?.n ?? 0),
        avgRetention: Math.round(avgRetention * 1000) / 1000
      },
      edges: Number(edges?.n ?? 0),
      sessions: { count: Number(sessions?.n ?? 0), turns: Number(sessions?.turns ?? 0) },
      recalls: {
        count: Number(recalls?.n ?? 0),
        injectedTokens: Number(recalls?.tokens ?? 0),
        avgTokens: Math.round(Number(recalls?.avg_tokens ?? 0)),
        avgCandidates: Math.round(Number(recalls?.avg_candidates ?? 0)),
        avgCoverage: Math.round(Number(recalls?.avg_coverage ?? 0) * 1000) / 1000
      },
      events: { count: Number(events?.n ?? 0), chars: Number(events?.chars ?? 0), stored: Number(events?.stored ?? 0) },
      size: this.dbSize(),
      tools: tools.map(shapeToolRow),
      topNodes: top.map((row) => ({
        id: Number(row.id),
        kind: row.kind,
        title: row.title,
        injected: Number(row.inject_count),
        used: Number(row.use_count),
        confidence: Number(row.confidence)
      })),
      overheadToday: {
        day: budget.day,
        summaryCalls: Number(budget.summary_calls),
        injectTokens: Number(budget.inject_tokens),
        summaryTokens: Number(budget.overhead_in) + Number(budget.overhead_out)
      }
    };
  }
}

function shapeToolRow(row) {
  const calls = Number(row.calls ?? 0);
  const fail = Number(row.fail ?? 0);
  const totalMs = Number(row.total_ms ?? 0);
  return {
    tool: row.tool,
    calls,
    ok: Number(row.ok ?? 0),
    fail,
    successRate: calls === 0 ? 0 : Math.round(((calls - fail) / calls) * 100) / 100,
    avgMs: calls === 0 ? 0 : Math.round(totalMs / calls)
  };
}

function isNearDuplicate(similarity, threshold) {
  return (
    Number(similarity?.combined ?? 0) >= threshold ||
    (Number(similarity?.title ?? 0) >= 0.85 &&
      Number(similarity?.body ?? 0) >= 0.3 &&
      Number(similarity?.covered ?? 0) >= 0.5)
  );
}

function mergeBody(oldBody, newBody) {
  const oldText = normalizeSpace(oldBody ?? '');
  const newText = normalizeSpace(newBody ?? '');
  if (newText.length === 0) return oldText;
  if (oldText.length === 0) return newText;
  if (oldText === newText) return newText;
  const oldTokens = uniqueTokens(oldText, 260);
  const newTokens = uniqueTokens(newText, 260);
  // If the new body already explains everything the old one said, prefer it.
  if (coverage(oldTokens, newTokens) >= 0.9) return newText;
  // If it adds nothing, keep the existing wording.
  if (coverage(newTokens, oldTokens) >= 0.95) return oldText;
  return truncate(`${newText}\n（此前记录：${oldText}）`, 4000);
}

function safeTags(raw) {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

export function openMemory(cfg, logger) {
  const memory = new Memory(cfg, logger);
  memory.maintain();
  return memory;
}

export { estimateTokens, contentText, jaccard, truncate, normalizeSpace, redact };
