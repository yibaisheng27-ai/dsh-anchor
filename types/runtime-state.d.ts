/** 会话状态机：纯状态容器，无 I/O、无定时器、无 Cordis。 */
import type { SessionState } from './runtime.js';

export declare function createStateFor(
  states: Map<string, SessionState>,
  maxStates?: number
): (sessionId: string) => SessionState;
