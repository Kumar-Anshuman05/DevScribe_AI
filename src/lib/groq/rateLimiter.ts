export const DEFAULT_TPM_LIMIT = 8_000;
export const MAX_RATE_LIMIT_WAIT_MS = 45_000;
export const DEFAULT_TOTAL_WAIT_BUDGET_MS = 65_000;
export const PIPELINE_MAX_WAIT_BUDGET_MS = 120_000; // 120s cumulative wait cap per generation pipeline
const DEFAULT_FALLBACK_BACKOFF_MS = 12_000;

/**
 * Tracks cumulative rate-limit and transient backoff sleep time across an entire
 * multi-agent pipeline execution (including all revision loops).
 */
export class PipelineWaitBudget {
  private readonly maxBudgetMs: number;
  private usedMs = 0;

  constructor(maxBudgetMs = PIPELINE_MAX_WAIT_BUDGET_MS) {
    this.maxBudgetMs = Math.max(0, Math.floor(maxBudgetMs));
  }

  getMaxBudgetMs(): number {
    return this.maxBudgetMs;
  }

  getUsedMs(): number {
    return this.usedMs;
  }

  getRemainingMs(): number {
    return Math.max(0, this.maxBudgetMs - this.usedMs);
  }

  canConsume(ms: number): boolean {
    if (ms <= 0) return true;
    return ms <= this.getRemainingMs();
  }

  consume(ms: number): number {
    if (ms > 0) {
      this.usedMs = Math.min(this.maxBudgetMs, this.usedMs + Math.ceil(ms));
    }
    return this.getRemainingMs();
  }
}

export type HeaderLike =
  | Headers
  | Record<string, string | string[] | undefined>
  | { get?: (name: string) => string | null }
  | null
  | undefined;

export interface RateLimitSnapshot {
  retryAfterMs: number | null;
  remainingTokens: number | null;
  limitTokens: number | null;
  resetTokensMs: number | null;
  remainingRequests: number | null;
  limitRequests: number | null;
  resetRequestsMs: number | null;
}

export interface ModelRateState {
  remainingTokens: number | null;
  limitTokens: number | null;
  tokenResetAtMs: number;
  remainingRequests: number | null;
  limitRequests: number | null;
  requestResetAtMs: number;
  cooldownUntilMs: number;
  updatedAtMs: number;
}

function readHeader(headers: HeaderLike, name: string): string | null {
  if (!headers) return null;
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const target = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === target) {
      const val = record[key];
      if (Array.isArray(val)) return val[0] ?? null;
      return val ?? null;
    }
  }
  return null;
}

/**
 * Parses Groq Go-style durations ("1.68s", "500ms", "1m5s", "1m2.5s") or plain seconds ("12").
 */
export function parseGroqDurationMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = parseFloat(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs * 1000) : null;
  }

  const compoundPattern = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
  let totalMs = 0;
  let matchedAny = false;
  let match: RegExpExecArray | null;

  while ((match = compoundPattern.exec(trimmed)) !== null) {
    matchedAny = true;
    const value = parseFloat(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(value)) continue;
    if (unit === "ms") totalMs += value;
    else if (unit === "s") totalMs += value * 1000;
    else if (unit === "m") totalMs += value * 60_000;
    else if (unit === "h") totalMs += value * 3_600_000;
  }

  if (matchedAny) {
    return Math.ceil(totalMs);
  }

  // HTTP-date format fallback for standard retry-after
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }

  return null;
}

function parseNonNegInt(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Extracts normalized rate-limit telemetry from HTTP response or SDK error headers and error message.
 */
export function extractRateLimitSnapshot(
  headers: HeaderLike,
  errorMessage?: string | null
): RateLimitSnapshot {
  const retryAfterRaw = readHeader(headers, "retry-after");
  let retryAfterMs = parseGroqDurationMs(retryAfterRaw);

  if (retryAfterMs === null && errorMessage) {
    const msgMatch = errorMessage.match(/try again in\s+([0-9]+(?:\.[0-9]+)?(?:ms|s|m))/i);
    if (msgMatch?.[1]) {
      retryAfterMs = parseGroqDurationMs(msgMatch[1]);
    }
  }

  return {
    retryAfterMs,
    remainingTokens: parseNonNegInt(readHeader(headers, "x-ratelimit-remaining-tokens")),
    limitTokens: parseNonNegInt(readHeader(headers, "x-ratelimit-limit-tokens")),
    resetTokensMs: parseGroqDurationMs(readHeader(headers, "x-ratelimit-reset-tokens")),
    remainingRequests: parseNonNegInt(readHeader(headers, "x-ratelimit-remaining-requests")),
    limitRequests: parseNonNegInt(readHeader(headers, "x-ratelimit-limit-requests")),
    resetRequestsMs: parseGroqDurationMs(readHeader(headers, "x-ratelimit-reset-requests")),
  };
}

/**
 * Computes conservative retry-after wait duration in milliseconds using headers first,
 * then error message text, then a bounded default backoff.
 */
export function resolveRetryAfterWaitMs(
  headers: HeaderLike,
  errorMessage?: string | null,
  attemptNumber = 1,
  maxWaitMs = MAX_RATE_LIMIT_WAIT_MS
): number {
  const snapshot = extractRateLimitSnapshot(headers, errorMessage);
  const baseMs =
    snapshot.retryAfterMs ??
    snapshot.resetTokensMs ??
    snapshot.resetRequestsMs ??
    DEFAULT_FALLBACK_BACKOFF_MS * Math.max(1, attemptNumber);

  // Add small jitter/cushion (400ms) so the window has rolled cleanly when retrying
  const cushioned = Math.max(500, baseMs + 400);
  return Math.min(cushioned, maxWaitMs);
}

/**
 * Fast, conservative character-to-token estimator used for pre-flight 8K TPM pacing.
 */
export function estimateMessagesTokens(
  messages: Array<{ content?: unknown }>
): number {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      chars += JSON.stringify(msg.content).length;
    }
  }
  return Math.ceil(chars / 3.5) + messages.length * 8 + 32;
}

export interface RateLimiterDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Best-effort per-process, per-model rate limiter and concurrency serializer.
 * Does not assume persistence across serverless cold starts and has zero external dependencies.
 */
export class GroqModelRateLimiter {
  private states = new Map<string, ModelRateState>();
  private queues = new Map<string, Promise<void>>();
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;

  constructor(deps?: RateLimiterDeps) {
    this.now = deps?.now ?? (() => Date.now());
    this.sleep = deps?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  getModelState(model: string): ModelRateState | undefined {
    return this.states.get(model);
  }

  /**
   * Serializes concurrent in-process calls targeting the same model bucket so two requests
   * do not simultaneously race the same 8K TPM allocation.
   */
  async runSerialized<T>(model: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(model) ?? Promise.resolve();
    let release!: () => void;
    const currentLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => currentLock);
    this.queues.set(model, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(model) === tail) {
        this.queues.delete(model);
      }
    }
  }

  recordResponseHeaders(model: string, headers: HeaderLike, errorMessage?: string | null): RateLimitSnapshot {
    const snapshot = extractRateLimitSnapshot(headers, errorMessage);
    const ts = this.now();
    const prev = this.states.get(model);

    const tokenResetAtMs =
      snapshot.resetTokensMs !== null ? ts + snapshot.resetTokensMs : prev?.tokenResetAtMs ?? 0;
    const requestResetAtMs =
      snapshot.resetRequestsMs !== null ? ts + snapshot.resetRequestsMs : prev?.requestResetAtMs ?? 0;
    // Clear prior 429 cooldown when a successful response completes without retry-after
    const cooldownUntilMs =
      snapshot.retryAfterMs !== null
        ? ts + snapshot.retryAfterMs
        : errorMessage
        ? prev?.cooldownUntilMs ?? 0
        : 0;

    this.states.set(model, {
      remainingTokens: snapshot.remainingTokens ?? prev?.remainingTokens ?? null,
      limitTokens: snapshot.limitTokens ?? prev?.limitTokens ?? null,
      tokenResetAtMs,
      remainingRequests: snapshot.remainingRequests ?? prev?.remainingRequests ?? null,
      limitRequests: snapshot.limitRequests ?? prev?.limitRequests ?? null,
      requestResetAtMs,
      cooldownUntilMs,
      updatedAtMs: ts,
    });

    return snapshot;
  }

  recordRateLimitError(
    model: string,
    headers: HeaderLike,
    errorMessage?: string | null,
    attemptNumber = 1,
    maxWaitMs = MAX_RATE_LIMIT_WAIT_MS
  ): number {
    const waitMs = resolveRetryAfterWaitMs(headers, errorMessage, attemptNumber, maxWaitMs);
    const snapshot = this.recordResponseHeaders(model, headers, errorMessage);
    const ts = this.now();
    const state = this.states.get(model);
    if (state) {
      state.cooldownUntilMs = Math.max(state.cooldownUntilMs, ts + waitMs);
      if (snapshot.remainingTokens === null) {
        state.remainingTokens = 0;
      }
    }
    return waitMs;
  }

  /**
   * Checks cached per-model headers and sleeps up to remainingWaitBudgetMs if the bucket
   * needs reset time. Returns whether execution can proceed within budget.
   */
  async waitForCapacity(
    model: string,
    estimatedRequiredTokens: number,
    remainingWaitBudgetMs: number
  ): Promise<{ canProceed: boolean; waitedMs: number; neededWaitMs: number }> {
    const state = this.states.get(model);
    if (!state) {
      return { canProceed: true, waitedMs: 0, neededWaitMs: 0 };
    }

    const ts = this.now();
    let neededWaitMs = 0;

    if (state.cooldownUntilMs > ts) {
      neededWaitMs = Math.max(neededWaitMs, state.cooldownUntilMs - ts);
    }
    if (state.remainingRequests === 0 && state.requestResetAtMs > ts) {
      neededWaitMs = Math.max(neededWaitMs, state.requestResetAtMs - ts + 250);
    }
    if (
      state.remainingTokens !== null &&
      state.remainingTokens < estimatedRequiredTokens &&
      state.tokenResetAtMs > ts
    ) {
      neededWaitMs = Math.max(neededWaitMs, state.tokenResetAtMs - ts + 300);
    }

    if (neededWaitMs <= 0) {
      return { canProceed: true, waitedMs: 0, neededWaitMs: 0 };
    }

    const cappedWaitMs = Math.min(neededWaitMs, MAX_RATE_LIMIT_WAIT_MS);
    if (cappedWaitMs > remainingWaitBudgetMs) {
      return { canProceed: false, waitedMs: 0, neededWaitMs: cappedWaitMs };
    }

    await this.sleep(cappedWaitMs);

    // Clear stale exhausted bucket counters once reset period has elapsed
    const afterTs = this.now();
    if (afterTs >= state.tokenResetAtMs) {
      state.remainingTokens = state.limitTokens ?? DEFAULT_TPM_LIMIT;
    }
    if (afterTs >= state.requestResetAtMs && state.remainingRequests === 0) {
      state.remainingRequests = state.limitRequests ?? 30;
    }
    if (afterTs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = 0;
    }

    return { canProceed: true, waitedMs: cappedWaitMs, neededWaitMs: cappedWaitMs };
  }

  reset(): void {
    this.states.clear();
    this.queues.clear();
  }
}

export const sharedGroqRateLimiter = new GroqModelRateLimiter();
