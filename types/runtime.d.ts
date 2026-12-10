/** 运行时工厂：纯函数与需要注入状态的副作用工厂。 */
import type { MemoryConfig } from './config.js';

export interface SessionState {
  turn: number;
  userTexts: string[];
  tools: Array<{ name: string; ok: boolean }>;
  errors: string[];
  assistantText: string;
  lastUserText: string;
  prevUserText: string;
  lastInjectTurn: number;
  briefed: boolean;
  probeHits: number;
  testSession: boolean;
  compactedPending: boolean;
  lastDigestTurn: number;
  lastSnapshotTurn: number;
  compactionSummary: string;
  compactionTokens: number;
  tier: 'LIGHT' | 'STANDARD' | 'DEEP';
  tierPinned: boolean;
  lastTier: string;
  lastCheckpointTurn: number;
  totalTools: number;
}

export interface TierInfo {
  tier: 'LIGHT' | 'STANDARD' | 'DEEP';
  reason: string;
  explicitRecall: boolean;
  pinned: boolean;
}

export declare function lastUserText(messages: unknown): string;
export declare function suppressedFor(cfg: MemoryConfig, state: Partial<SessionState>): boolean;
export declare function createSuppressed(cfg: MemoryConfig): (state: Partial<SessionState>) => boolean;
export declare function createTierResolver(deps: {
  cfg: MemoryConfig;
  log: (message: string) => void;
  resolveTier: (state: Partial<SessionState>, cfg: MemoryConfig, promptText?: string) => TierInfo;
}): (state: SessionState, promptText: string) => TierInfo;
export declare function createSnapshotWriter(deps: {
  mem: unknown;
  cfg: MemoryConfig;
  log: (message: string) => void;
  captureSnapshot: (args: unknown) => { id: number; tokens: number } | null;
  suppressed: (state: Partial<SessionState>) => boolean;
}): (sessionId: string, project: string, state: SessionState, reason: string) => void;
export declare function createScheduleConsolidation(deps: {
  ctx: unknown;
  mem: unknown;
  cfg: MemoryConfig;
  log: (message: string) => void;
  timers: Set<unknown>;
  inFlight: Set<unknown>;
  consolidate: (args: unknown) => Promise<{ skipped?: string } | null>;
  getDisposed: () => boolean;
  getRoute: () => { provider: string; model: string };
}): (sessionId: string, project: string, effectiveCfg?: MemoryConfig) => void;
