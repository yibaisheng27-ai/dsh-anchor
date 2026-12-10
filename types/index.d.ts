/** 插件入口公开面：与优化前完全一致，仍是 4 个导出。 */
import type { MemoryConfig } from './config.js';

export interface PluginContext {
  logger?: {
    debug?: (message: string) => void;
    info?: (message: string) => void;
    warn?: (message: string) => void;
  };
  effect(register: () => () => void): void;
  on(event: string, handler: (...args: unknown[]) => unknown, options?: Record<string, unknown>): void;
  systemPrompt: { section(spec: { name: string; order: number; text: string }): void };
  tools: { register(tool: unknown): void };
}

export declare const name: 'collective-memory';
export declare const inject: readonly ['tools', 'systemPrompt', 'agents', 'sessions'];
export declare function normalizeConfig(raw?: unknown): MemoryConfig;
export declare function apply(ctx: PluginContext, rawConfig?: unknown): void;
export type { MemoryConfig } from './config.js';
