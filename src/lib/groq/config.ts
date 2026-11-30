import { AsyncLocalStorage } from "node:async_hooks";
import { Groq } from "groq-sdk";
import {
  GROQ_MODEL_IDS,
  type AgentRole,
  type AgentModelPolicy,
  resolveAgentModelPolicy,
} from "./models";
import {
  DEFAULT_TOTAL_WAIT_BUDGET_MS,
  GroqModelRateLimiter,
  type HeaderLike,
  PIPELINE_MAX_WAIT_BUDGET_MS,
  PipelineWaitBudget,
  estimateMessagesTokens,
  resolveRetryAfterWaitMs,
  sharedGroqRateLimiter,
} from "./rateLimiter";

export const GROQ_REQUEST_TIMEOUT_MS = 75_000; // 75s bounded timeout
export const GROQ_MAX_RATE_LIMIT_BACKOFF_MS = 65_000;

export const groqConfig = {
  apiKey: process.env.GROQ_API_KEY || "",
  fastModel: process.env.GROQ_MODEL_FAST || GROQ_MODEL_IDS.GPT_OSS_20B,
  reasoningModel: process.env.GROQ_MODEL_REASONING || GROQ_MODEL_IDS.GPT_OSS_120B,
  searchProvider: process.env.RESEARCH_SEARCH_PROVIDER || "duckduckgo",
  requestTimeoutMs: GROQ_REQUEST_TIMEOUT_MS,
};

let groqClientInstance: Groq | null = null;

export function getGroqClient(): Groq {
  if (!groqClientInstance) {
    const apiKey = groqConfig.apiKey || process.env.GROQ_API_KEY || "";
    if (!apiKey) {
      console.warn("⚠️ Warning: GROQ_API_KEY environment variable is missing.");
    }
    groqClientInstance = new Groq({
      apiKey,
      timeout: GROQ_REQUEST_TIMEOUT_MS,
      maxRetries: 0, // Retries are explicitly bounded in Groq execution helpers
    });
  }
  return groqClientInstance;
}

export const groqClient = getGroqClient();

export interface GroqCallTelemetry {
  agentRole: AgentRole | "health" | "legacy";
  configuredModel: string;
  actualModel: string;
  fallbackUsed: boolean;
  fallbackAttempts: string[];
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  latencyMs: number;
  retryCount: number;
  rateLimitErrors: number;
  waitBudgetUsedMs?: number;
  waitBudgetRemainingMs?: number;
  error?: string;
}

const llmTelemetryStorage = new AsyncLocalStorage<GroqCallTelemetry[]>();
const pipelineWaitBudgetStorage = new AsyncLocalStorage<PipelineWaitBudget>();

export function getActivePipelineWaitBudget(): PipelineWaitBudget | undefined {
  return pipelineWaitBudgetStorage.getStore();
}

/**
 * Executes fn inside a single shared PipelineWaitBudget across all agent calls
 * and revision loops within one generation workflow execution.
 */
export async function runWithPipelineWaitBudget<T>(
  fn: () => Promise<T>,
  budget: PipelineWaitBudget = new PipelineWaitBudget(PIPELINE_MAX_WAIT_BUDGET_MS)
): Promise<T> {
  return pipelineWaitBudgetStorage.run(budget, fn);
}

/**
 * Runs an async operation within an isolated LLM telemetry collector so node instrumentation
 * captures exact model, fallback, and token metrics without altering agent return signatures.
 */
export async function runWithLlmTelemetryCollector<T>(
  fn: () => Promise<T>
): Promise<{ result?: T; error?: unknown; llmCalls: GroqCallTelemetry[] }> {
  const collector: GroqCallTelemetry[] = [];
  return llmTelemetryStorage.run(collector, async () => {
    try {
      const result = await fn();
      return { result, llmCalls: collector };
    } catch (error) {
      return { error, llmCalls: collector };
    }
  });
}

function recordUsageTelemetry(telemetry: GroqCallTelemetry): void {
  const collector = llmTelemetryStorage.getStore();
  if (collector) {
    collector.push(telemetry);
  }

  // Strictly log non-sensitive operational metrics only (never API keys, env, or prompts)
  console.log(
    `[Groq Usage Telemetry] ${JSON.stringify({
      agentRole: telemetry.agentRole,
      configuredModel: telemetry.configuredModel,
      actualModel: telemetry.actualModel,
      fallbackUsed: telemetry.fallbackUsed,
      fallbackAttempts: telemetry.fallbackAttempts,
      promptTokens: telemetry.promptTokens,
      completionTokens: telemetry.completionTokens,
      totalTokens: telemetry.totalTokens,
      reasoningTokens: telemetry.reasoningTokens,
      latencyMs: telemetry.latencyMs,
      retryCount: telemetry.retryCount,
      rateLimitErrors: telemetry.rateLimitErrors,
      ...(typeof telemetry.waitBudgetUsedMs === "number"
        ? { waitBudgetUsedMs: telemetry.waitBudgetUsedMs }
        : {}),
      ...(typeof telemetry.waitBudgetRemainingMs === "number"
        ? { waitBudgetRemainingMs: telemetry.waitBudgetRemainingMs }
        : {}),
      ...(telemetry.error ? { error: telemetry.error } : {}),
    })}`
  );
}

export type GroqChatCompletionParams = Parameters<Groq["chat"]["completions"]["create"]>[0];

export interface GroqClientLike {
  chat: {
    completions: {
      create: (
        params: any,
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<any>;
    };
  };
}

export interface GroqExecutionOptions {
  requestName?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  agentRole?: AgentRole | "health" | "legacy";
  rateLimiter?: GroqModelRateLimiter;
  client?: GroqClientLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface GroqAgentExecutionOptions {
  requestName?: string;
  timeoutMs?: number;
  maxAttemptsPerModel?: number;
  maxTotalWaitMs?: number;
  waitBudget?: PipelineWaitBudget;
  allowFallback?: boolean;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: GroqModelRateLimiter;
  client?: GroqClientLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface GroqExecutionResult {
  completion: Groq.Chat.ChatCompletion;
  telemetry: GroqCallTelemetry;
}

type GroqErrorKind =
  | "AUTH_ERROR"
  | "BAD_REQUEST"
  | "JSON_VALIDATE_FAILED"
  | "PAYLOAD_TOO_LARGE"
  | "RATE_LIMIT"
  | "MODEL_UNAVAILABLE"
  | "TIMEOUT"
  | "TRANSIENT";

export function classifyGroqError(err: any): {
  kind: GroqErrorKind;
  status: number | string;
  isTimeout: boolean;
  eligibleForFallback: boolean;
} {
  const msg = String(err?.error?.message || err?.message || err || "");
  const code = String(err?.error?.code || err?.code || "");
  const isTimeout =
    err?.name === "AbortError" ||
    err?.name === "APIConnectionTimeoutError" ||
    /aborted|timeout/i.test(msg);

  const status: number | string = err?.status ?? (isTimeout ? "TIMEOUT" : "UNKNOWN");

  if (status === 401 || status === 403) {
    return { kind: "AUTH_ERROR", status, isTimeout: false, eligibleForFallback: false };
  }

  if (status === 400) {
    const isJsonValidate =
      code === "json_validate_failed" || msg.includes("json_validate_failed");
    return {
      kind: isJsonValidate ? "JSON_VALIDATE_FAILED" : "BAD_REQUEST",
      status,
      isTimeout: false,
      eligibleForFallback: false,
    };
  }

  if (status === 413) {
    return { kind: "PAYLOAD_TOO_LARGE", status, isTimeout: false, eligibleForFallback: false };
  }

  if (status === 429) {
    return { kind: "RATE_LIMIT", status, isTimeout: false, eligibleForFallback: true };
  }

  if (
    status === 404 ||
    code === "model_not_found" ||
    code === "model_decommissioned" ||
    /model_not_found|does not exist|decommissioned/i.test(msg)
  ) {
    return { kind: "MODEL_UNAVAILABLE", status, isTimeout: false, eligibleForFallback: true };
  }

  if (isTimeout) {
    return { kind: "TIMEOUT", status: "TIMEOUT", isTimeout: true, eligibleForFallback: true };
  }

  return { kind: "TRANSIENT", status, isTimeout: false, eligibleForFallback: true };
}

function getErrorHeaders(err: any): HeaderLike {
  return err?.headers ?? err?.response?.headers ?? null;
}

async function invokeSingleModelCompletion(
  client: GroqClientLike,
  params: GroqChatCompletionParams,
  timeoutMs: number
): Promise<{ completion: Groq.Chat.ChatCompletion; headers: HeaderLike }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const call = client.chat.completions.create(params, {
      timeout: timeoutMs,
      signal: controller.signal,
    }) as any;

    if (call && typeof call.withResponse === "function") {
      const { data, response } = await call.withResponse();
      return {
        completion: data as Groq.Chat.ChatCompletion,
        headers: response?.headers ?? null,
      };
    }

    const resolved = (await call) as any;
    if (resolved && typeof resolved.withResponse === "function") {
      const { data, response } = await resolved.withResponse();
      return {
        completion: data as Groq.Chat.ChatCompletion,
        headers: response?.headers ?? null,
      };
    }

    return { completion: resolved as Groq.Chat.ChatCompletion, headers: null };
  } finally {
    clearTimeout(timer);
  }
}

function extractUsageTokens(completion: Groq.Chat.ChatCompletion) {
  const usage = completion.usage as any;
  return {
    promptTokens: typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : null,
    completionTokens: typeof usage?.completion_tokens === "number" ? usage.completion_tokens : null,
    totalTokens: typeof usage?.total_tokens === "number" ? usage.total_tokens : null,
    reasoningTokens:
      typeof usage?.completion_tokens_details?.reasoning_tokens === "number"
        ? usage.completion_tokens_details.reasoning_tokens
        : null,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes a Groq completion for an assigned AgentRole using the centralized model registry,
 * per-model concurrency serialization, header-driven pacing/retry-after backoff, and
 * strictly bounded non-recursive fallback chains.
 */
export async function executeGroqForAgent(
  role: AgentRole,
  params: Omit<GroqChatCompletionParams, "model"> & { model?: string },
  options: GroqAgentExecutionOptions = {}
): Promise<GroqExecutionResult> {
  const policy: AgentModelPolicy = resolveAgentModelPolicy(role, options.envSource);
  const configuredModel = params.model || policy.primaryModel;
  const candidateModels = [
    configuredModel,
    ...(options.allowFallback === false ? [] : policy.fallbackModels),
  ];

  const client = options.client ?? (getGroqClient() as unknown as GroqClientLike);
  const rateLimiter = options.rateLimiter ?? sharedGroqRateLimiter;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? GROQ_REQUEST_TIMEOUT_MS;
  const maxAttemptsPerModel = options.maxAttemptsPerModel ?? 2;
  const requestName = options.requestName || `${role}_completion`;

  const sharedBudget = options.waitBudget ?? getActivePipelineWaitBudget();
  const localCapBudget =
    options.maxTotalWaitMs !== undefined
      ? new PipelineWaitBudget(options.maxTotalWaitMs)
      : sharedBudget
      ? null
      : new PipelineWaitBudget(DEFAULT_TOTAL_WAIT_BUDGET_MS);

  const getRemainingWaitMs = (): number => {
    if (sharedBudget && localCapBudget) {
      return Math.min(sharedBudget.getRemainingMs(), localCapBudget.getRemainingMs());
    }
    if (sharedBudget) {
      return sharedBudget.getRemainingMs();
    }
    return localCapBudget!.getRemainingMs();
  };

  const consumeWaitMs = (ms: number): void => {
    if (sharedBudget) {
      sharedBudget.consume(ms);
    }
    if (localCapBudget) {
      localCapBudget.consume(ms);
    }
  };

  const getUsedWaitMs = (): number => {
    if (sharedBudget) {
      return sharedBudget.getUsedMs();
    }
    return localCapBudget!.getUsedMs();
  };

  const overallStart = Date.now();
  const attemptedModels = new Set<string>();
  const fallbackAttempts: string[] = [];

  let retryCount = 0;
  let rateLimitErrors = 0;
  let lastError: any = null;
  let lastAttemptedModel = configuredModel;

  for (const model of candidateModels) {
    if (attemptedModels.has(model)) {
      continue;
    }
    attemptedModels.add(model);
    lastAttemptedModel = model;

    if (model !== configuredModel) {
      fallbackAttempts.push(model);
    }

    const maxTokens = (params.max_tokens as number | undefined) ?? policy.maxTokens;
    const estimatedRequiredTokens =
      estimateMessagesTokens(params.messages as Array<{ content?: unknown }>) + maxTokens;

    const outcome = await rateLimiter.runSerialized(model, async () => {
      const remainingBeforePacing = getRemainingWaitMs();
      const pacing = await rateLimiter.waitForCapacity(
        model,
        estimatedRequiredTokens,
        remainingBeforePacing
      );
      if (!pacing.canProceed) {
        console.warn(
          `[Groq Rate Limit] role=${role} op=${requestName} model=${model} pre-flight wait (${pacing.neededWaitMs}ms) exceeds remaining wait budget (${remainingBeforePacing}ms). Skipping wait to fallback.`
        );
        return {
          ok: false as const,
          error: new Error(
            `GROQ_RATE_LIMIT_BUDGET_EXCEEDED: Model ${model} requires ${pacing.neededWaitMs}ms reset exceeding remaining wait budget (${remainingBeforePacing}ms).`
          ),
          skipToFallback: true,
        };
      }
      if (pacing.waitedMs > 0) {
        consumeWaitMs(pacing.waitedMs);
      }

      for (let attempt = 1; attempt <= maxAttemptsPerModel; attempt++) {
        const attemptStart = Date.now();
        console.log(
          `[Groq Request Start] role=${role} op=${requestName} model=${model} attempt=${attempt}/${maxAttemptsPerModel} max_tokens=${maxTokens}`
        );

        try {
          const { completion, headers } = await invokeSingleModelCompletion(
            client,
            {
              ...params,
              model,
              max_tokens: maxTokens,
              temperature: params.temperature ?? policy.temperature,
            } as GroqChatCompletionParams,
            timeoutMs
          );

          rateLimiter.recordResponseHeaders(model, headers);
          const usage = extractUsageTokens(completion);
          const latencyMs = Date.now() - overallStart;

          const telemetry: GroqCallTelemetry = {
            agentRole: role,
            configuredModel,
            actualModel: model,
            fallbackUsed: model !== configuredModel,
            fallbackAttempts: [...fallbackAttempts],
            ...usage,
            latencyMs,
            retryCount,
            rateLimitErrors,
            waitBudgetUsedMs: getUsedWaitMs(),
            waitBudgetRemainingMs: getRemainingWaitMs(),
          };

          recordUsageTelemetry(telemetry);
          return { ok: true as const, completion, telemetry };
        } catch (err: any) {
          const durationMs = Date.now() - attemptStart;
          const classification = classifyGroqError(err);

          console.error(
            `[Groq Request Error] role=${role} op=${requestName} model=${model} attempt=${attempt}/${maxAttemptsPerModel} durationMs=${durationMs} status=${classification.status} kind=${classification.kind}`
          );

          if (!classification.eligibleForFallback) {
            if (classification.kind === "AUTH_ERROR") {
              return {
                ok: false as const,
                fatal: true,
                error: new Error(
                  `GROQ_AUTH_ERROR: Authentication/authorization failed (${classification.status}): ${err?.message || "Unauthorized"}`
                ),
              };
            }
            if (classification.kind === "PAYLOAD_TOO_LARGE") {
              return {
                ok: false as const,
                fatal: true,
                error: new Error(
                  `GROQ_PAYLOAD_TOO_LARGE: Request exceeded Groq model TPM/payload limit (${err?.message || statusErrorText(classification.status)})`
                ),
              };
            }
            return { ok: false as const, fatal: true, error: err };
          }

          if (classification.kind === "RATE_LIMIT") {
            rateLimitErrors += 1;
            const waitMs = rateLimiter.recordRateLimitError(
              model,
              getErrorHeaders(err),
              err?.message,
              attempt
            );
            const remainingBudgetMs = getRemainingWaitMs();

            if (attempt < maxAttemptsPerModel && waitMs <= remainingBudgetMs) {
              consumeWaitMs(waitMs);
              retryCount += 1;
              console.warn(
                `[Groq Rate Limit] role=${role} op=${requestName} model=${model} waiting ${waitMs}ms before retry (${attempt}/${maxAttemptsPerModel}, remainingWaitBudget=${getRemainingWaitMs()}ms).`
              );
              await sleep(waitMs);
              continue;
            }

            if (waitMs > remainingBudgetMs) {
              console.warn(
                `[Groq Rate Limit] role=${role} op=${requestName} model=${model} required wait (${waitMs}ms) exceeds remaining wait budget (${remainingBudgetMs}ms). Skipping wait to fallback.`
              );
            }
            return { ok: false as const, error: err, skipToFallback: true };
          }

          if (classification.kind === "MODEL_UNAVAILABLE") {
            return { ok: false as const, error: err, skipToFallback: true };
          }

          // Transient 5xx / timeout / network error: brief bounded retry if budget allows
          const transientBackoffMs = 1_500;
          if (attempt < maxAttemptsPerModel && transientBackoffMs <= getRemainingWaitMs()) {
            consumeWaitMs(transientBackoffMs);
            retryCount += 1;
            await sleep(transientBackoffMs);
            continue;
          }

          const finalErr =
            classification.kind === "TIMEOUT"
              ? new Error(`GROQ_TIMEOUT: op=${requestName} model=${model} timed out after ${timeoutMs}ms`)
              : err;
          return { ok: false as const, error: finalErr, skipToFallback: true };
        }
      }

      return {
        ok: false as const,
        error: new Error(`Groq (${requestName}) exhausted attempts on model ${model}.`),
        skipToFallback: true,
      };
    });

    if (outcome.ok) {
      return {
        completion: outcome.completion,
        telemetry: outcome.telemetry,
      };
    }

    lastError = outcome.error;

    if (outcome.fatal) {
      recordUsageTelemetry({
        agentRole: role,
        configuredModel,
        actualModel: model,
        fallbackUsed: model !== configuredModel,
        fallbackAttempts: [...fallbackAttempts],
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        reasoningTokens: null,
        latencyMs: Date.now() - overallStart,
        retryCount,
        rateLimitErrors,
        waitBudgetUsedMs: getUsedWaitMs(),
        waitBudgetRemainingMs: getRemainingWaitMs(),
        error: lastError?.message || String(lastError),
      });
      throw lastError;
    }
  }

  recordUsageTelemetry({
    agentRole: role,
    configuredModel,
    actualModel: lastAttemptedModel,
    fallbackUsed: fallbackAttempts.length > 0,
    fallbackAttempts: [...fallbackAttempts],
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    latencyMs: Date.now() - overallStart,
    retryCount,
    rateLimitErrors,
    waitBudgetUsedMs: getUsedWaitMs(),
    waitBudgetRemainingMs: getRemainingWaitMs(),
    error: lastError?.message || "All configured Groq model candidates failed",
  });

  throw (
    lastError ||
    new Error(`Groq (${requestName}) failed after exhausting primary and fallback models.`)
  );
}

function statusErrorText(status: number | string): string {
  return `status ${status}`;
}

/**
 * Legacy-compatible Groq Chat Completion wrapper with bounded timeouts,
 * header-aware 429 retry-after backoff, and usage telemetry.
 */
export async function executeGroqCompletion(
  params: GroqChatCompletionParams,
  options: GroqExecutionOptions = {}
): Promise<Groq.Chat.ChatCompletion> {
  const client = options.client ?? (getGroqClient() as unknown as GroqClientLike);
  const rateLimiter = options.rateLimiter ?? sharedGroqRateLimiter;
  const sleep = options.sleep ?? defaultSleep;
  const maxAttempts = options.maxAttempts ?? 2;
  const timeoutMs = options.timeoutMs ?? GROQ_REQUEST_TIMEOUT_MS;
  const requestName = options.requestName || "groq_completion";
  const agentRole = options.agentRole ?? "legacy";
  const model = String(params.model);
  const start = Date.now();

  let retryCount = 0;
  let rateLimitErrors = 0;

  return rateLimiter.runSerialized(model, async () => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const { completion, headers } = await invokeSingleModelCompletion(client, params, timeoutMs);
        rateLimiter.recordResponseHeaders(model, headers);
        const usage = extractUsageTokens(completion);

        recordUsageTelemetry({
          agentRole,
          configuredModel: model,
          actualModel: model,
          fallbackUsed: false,
          fallbackAttempts: [],
          ...usage,
          latencyMs: Date.now() - start,
          retryCount,
          rateLimitErrors,
        });
        return completion;
      } catch (err: any) {
        const classification = classifyGroqError(err);

        if (classification.kind === "PAYLOAD_TOO_LARGE") {
          throw new Error(
            `GROQ_PAYLOAD_TOO_LARGE: Request exceeded Groq model TPM/payload limit (${err.message})`
          );
        }

        if (classification.kind === "RATE_LIMIT") {
          rateLimitErrors += 1;
          const waitMs = rateLimiter.recordRateLimitError(
            model,
            getErrorHeaders(err),
            err?.message,
            attempt
          );
          if (attempt < maxAttempts) {
            retryCount += 1;
            console.warn(
              `[Groq Rate Limit] op=${requestName} 429 TPM limit reached. Backing off for ${waitMs / 1000}s (Attempt ${attempt}/${maxAttempts})...`
            );
            await sleep(waitMs);
            continue;
          }
        }

        if (classification.kind === "TIMEOUT") {
          throw new Error(`GROQ_TIMEOUT: op=${requestName} timed out after ${timeoutMs}ms`);
        }

        throw err;
      }
    }

    throw new Error(`Groq completion (${requestName}) failed after ${maxAttempts} bounded attempts.`);
  });
}

/**
 * Attempts to repair truncated JSON strings where tokens ran out before closing quotes or brackets.
 */
function tryRepairTruncatedJson(raw: string): any {
  let text = raw.trim();
  const firstBrace = text.indexOf("{");
  if (firstBrace === -1) return null;
  text = text.slice(firstBrace);

  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escape) {
      escape = false;
    } else if (c === "\\") {
      escape = true;
    } else if (c === '"') {
      inString = !inString;
    }
  }

  let repaired = text;
  if (inString) {
    repaired += '"';
  }

  let openBraces = 0;
  let openBrackets = 0;
  inString = false;
  escape = false;
  for (let i = 0; i < repaired.length; i++) {
    const c = repaired[i];
    if (escape) {
      escape = false;
    } else if (c === "\\") {
      escape = true;
    } else if (c === '"') {
      inString = !inString;
    } else if (!inString) {
      if (c === "{") openBraces++;
      else if (c === "}") openBraces--;
      else if (c === "[") openBrackets++;
      else if (c === "]") openBrackets--;
    }
  }

  while (openBrackets > 0) {
    repaired += "]";
    openBrackets--;
  }
  while (openBraces > 0) {
    repaired += "}";
    openBraces--;
  }

  try {
    return JSON.parse(repaired);
  } catch {
    return null;
  }
}

/**
 * Robust JSON extraction helper that parses raw text or fenced ```json blocks.
 */
export function extractAndParseJson(text: string): any {
  if (!text || !text.trim()) {
    throw new Error("Empty text received for JSON parsing");
  }

  try {
    return JSON.parse(text.trim());
  } catch {
    // continue
  }

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    const jsonCandidate = text.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(jsonCandidate);
    } catch {
      // continue
    }
  }

  const repaired = tryRepairTruncatedJson(text);
  if (repaired) {
    return repaired;
  }

  throw new Error(`Failed to extract valid JSON from LLM output. Raw snippet: ${text.slice(0, 200)}`);
}

export interface CallGroqJsonOptions {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  requestName?: string;
  timeoutMs?: number;
}

export interface CallGroqAgentJsonOptions extends Omit<CallGroqJsonOptions, "model"> {
  model?: string;
  waitBudget?: PipelineWaitBudget;
  maxTotalWaitMs?: number;
  allowFallback?: boolean;
  envSource?: Record<string, string | undefined>;
  rateLimiter?: GroqModelRateLimiter;
  client?: GroqClientLike;
  sleep?: (ms: number) => Promise<void>;
}

async function runJsonWithStrictFallback(
  runner: (
    messages: Groq.Chat.ChatCompletionMessageParam[],
    useStrictJsonFormat: boolean,
    suffix: string
  ) => Promise<Groq.Chat.ChatCompletion>,
  systemPrompt: string,
  userPrompt: string,
  requestName: string
): Promise<any> {
  try {
    const completion = await runner(
      [
        {
          role: "system",
          content: `${systemPrompt}\n\nCRITICAL: Respond ONLY with a valid JSON object. Do not wrap in markdown or backticks.`,
        },
        { role: "user", content: userPrompt },
      ],
      true,
      `${requestName}_strict`
    );

    const content = completion.choices[0]?.message?.content?.trim();
    if (content) {
      return extractAndParseJson(content);
    }
  } catch (err: any) {
    const classification = classifyGroqError(err);
    if (classification.kind !== "JSON_VALIDATE_FAILED") {
      throw err;
    }

    console.warn(
      `[Groq JSON Caller] op=${requestName} strict JSON validation failed (${err.message}). Retrying once without response_format constraint...`
    );

    const fallbackCompletion = await runner(
      [
        {
          role: "system",
          content: `${systemPrompt}\n\nIMPORTANT: Return ONLY the JSON object. Do not include introductory or concluding commentary.`,
        },
        { role: "user", content: userPrompt },
      ],
      false,
      `${requestName}_json_fallback`
    );

    const fallbackContent = fallbackCompletion.choices[0]?.message?.content?.trim();
    if (fallbackContent) {
      return extractAndParseJson(fallbackContent);
    }
  }

  throw new Error(`Groq (${requestName}) failed to return a valid JSON response.`);
}

/**
 * Agent-aware resilient Groq JSON caller using the centralized model registry and bounded fallback.
 */
export async function callGroqAgentJson(
  role: AgentRole,
  options: CallGroqAgentJsonOptions
): Promise<any> {
  const policy = resolveAgentModelPolicy(role, options.envSource);
  const maxTokens = options.maxTokens ?? policy.maxTokens;
  const temperature = options.temperature ?? policy.temperature;
  const requestName = options.requestName || `${role}_json`;
  const timeoutMs = options.timeoutMs ?? GROQ_REQUEST_TIMEOUT_MS;

  return runJsonWithStrictFallback(
    async (messages, useStrictJsonFormat, opName) => {
      const { completion } = await executeGroqForAgent(
        role,
        {
          model: options.model,
          messages,
          ...(useStrictJsonFormat ? { response_format: { type: "json_object" } } : {}),
          temperature,
          max_tokens: maxTokens,
        },
        {
          requestName: opName,
          timeoutMs,
          waitBudget: options.waitBudget,
          maxTotalWaitMs: options.maxTotalWaitMs,
          allowFallback: options.allowFallback,
          envSource: options.envSource,
          rateLimiter: options.rateLimiter,
          client: options.client,
          sleep: options.sleep,
        }
      );
      return completion;
    },
    options.systemPrompt,
    options.userPrompt,
    requestName
  );
}

/**
 * Legacy-compatible Resilient Groq JSON completion caller.
 */
export async function callGroqJson(options: CallGroqJsonOptions): Promise<any> {
  const maxTokens = options.maxTokens || 2500;
  const temperature = options.temperature ?? 0.2;
  const requestName = options.requestName || "groq_json";
  const timeoutMs = options.timeoutMs ?? GROQ_REQUEST_TIMEOUT_MS;

  return runJsonWithStrictFallback(
    (messages, useStrictJsonFormat, opName) =>
      executeGroqCompletion(
        {
          model: options.model,
          messages,
          ...(useStrictJsonFormat ? { response_format: { type: "json_object" } } : {}),
          temperature,
          max_tokens: maxTokens,
        },
        { requestName: opName, timeoutMs }
      ),
    options.systemPrompt,
    options.userPrompt,
    requestName
  );
}
