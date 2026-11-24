export interface SessionUsageStats {
  /** User requests (tasks) in this session with at least one completed model step. */
  turns: number;
  /** Completed model requests (runtime turnIds) in this session. */
  steps: number;
  tokens: {
    /** Input tokens not served from or written to cache. */
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    /** input + cacheRead + cacheWrite + output */
    total: number;
  };
  /** cacheRead / (input + cacheRead + cacheWrite), when the denominator is positive. */
  cacheHitRate?: number;
  /** Output tokens per second over steps with measured decode time. */
  outputTokensPerSecond?: number;
  /** Sum of model request durations (request sent to stream end). */
  modelTimeMs?: number;
  /** Sum of top-level tool call durations. */
  toolTimeMs?: number;
  /** Mean time to first output across steps with timing. */
  averageFirstTokenMs?: number;
  /** Latest completed request's prompt size and optional budget estimates. */
  context?: { usedTokens: number; windowTokens: number; breakdown?: { system: number; tools: number; messages: number } };
}
