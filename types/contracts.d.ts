/** 纯常量契约层类型。零函数、零副作用。 */

export declare const PLUGIN_NAME: 'collective-memory';
export declare const SOURCE_KIND: typeof PLUGIN_NAME;
export declare const DEFAULT_DB_PATH: string;
export declare const DEFAULT_PANEL_EXE: string;
export declare const DB_PATH_ENV: 'DSH_MEMORY_DB';
export declare const TUNING_FILE: 'tuning.json';
export declare const SCHEMA_VERSION: '5';

export declare const HOST_EVENTS: Readonly<{
  LLM_STREAM: 'llm/stream';
  TOOLS_PRE_EXECUTE: 'tools/pre-execute';
  SESSION_EVENT: 'session/event';
  TOOLS_RESULT: 'tools/result';
  AGENT_PRE_STEP: 'agent/pre-step';
}>;

export declare const SESSION_EVENTS: Readonly<{
  COMPACTION_START: 'compaction/start';
  COMPACTION_SUMMARY: 'compaction/summary';
  COMPACTION_END: 'compaction/end';
  COMPACTION_PRUNE: 'compaction/prune';
  TURN_START: 'turn/start';
  USER_MESSAGE: 'user/message';
  ASSISTANT_MESSAGE: 'assistant/message';
  TURN_END: 'turn/end';
}>;

export declare const ACTIVITIES: Readonly<Record<string, string>>;
export declare const ACTIVITY_VALUES: readonly string[];
export declare const TIERS: Readonly<{ LIGHT: 'LIGHT'; STANDARD: 'STANDARD'; DEEP: 'DEEP' }>;
export declare const TOOL_NAMES: Readonly<Record<string, string>>;
export declare const TOOL_NAME_LIST: readonly string[];
export declare const EVENT_KINDS: Readonly<{ USER: 'user'; ASSISTANT: 'assistant'; TOOL: 'tool' }>;
export declare const DEFAULT_SOURCE_KIND: 'user';
export declare const ENUMS: Readonly<{
  EPISODIC_MODES: readonly string[];
  RECALL_WEIGHT_KEYS: readonly string[];
  DIGEST_MODES: readonly string[];
  DETERMINISTIC_CATEGORIES: readonly string[];
  DETERMINISTIC_KINDS: readonly string[];
}>;
export declare const PROMPT_SECTION: string;
export declare const SYSTEM_PROMPT_ORDER: 1150;
export declare const MAX_STATES: 64;
export declare const MAX_TOOL_STARTS: 500;
export declare const PROBE_HITS_THRESHOLD: 3;
export declare const PROBE_TEXT_MAX: 120;
export declare const CONSOLIDATE_DELAY_MS: 1500;
export declare const LOG_ROTATE_BYTES: number;
export declare const LOG_DIR: 'logs';
export declare const LOG_FILE: 'plugin.log';
export declare const LOG_PREFIX: '[collective-memory]';
