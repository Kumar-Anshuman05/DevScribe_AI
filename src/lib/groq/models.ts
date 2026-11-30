export const GROQ_MODEL_IDS = {
  GPT_OSS_20B: "openai/gpt-oss-20b",
  GPT_OSS_120B: "openai/gpt-oss-120b",
  QWEN_3_8_27B: "qwen/qwen3.8-27b",
} as const;

export type AgentRole =
  | "researcher"
  | "planner"
  | "writer"
  | "code_validator"
  | "reviewer";

export interface AgentModelPolicy {
  role: AgentRole;
  primaryModel: string;
  fallbackModels: readonly string[];
  maxTokens: number;
  temperature: number;
  maxDraftChars?: number;
  estimatedPromptCeilingTokens: number;
}

const DEFAULT_ROLE_CONFIG: Record<
  AgentRole,
  {
    primaryModel: string;
    fallbackModel: string;
    maxTokens: number;
    temperature: number;
    maxDraftChars?: number;
    estimatedPromptCeilingTokens: number;
    envOverrideKey: string;
  }
> = {
  researcher: {
    primaryModel: GROQ_MODEL_IDS.GPT_OSS_20B,
    fallbackModel: GROQ_MODEL_IDS.GPT_OSS_120B,
    maxTokens: 1600,
    temperature: 0.2,
    estimatedPromptCeilingTokens: 2500,
    envOverrideKey: "GROQ_MODEL_RESEARCHER",
  },
  planner: {
    primaryModel: GROQ_MODEL_IDS.GPT_OSS_20B,
    fallbackModel: GROQ_MODEL_IDS.GPT_OSS_120B,
    maxTokens: 1800,
    temperature: 0.3,
    estimatedPromptCeilingTokens: 2200,
    envOverrideKey: "GROQ_MODEL_PLANNER",
  },
  writer: {
    primaryModel: GROQ_MODEL_IDS.GPT_OSS_120B,
    fallbackModel: GROQ_MODEL_IDS.GPT_OSS_20B,
    maxTokens: 3000,
    temperature: 0.4,
    estimatedPromptCeilingTokens: 3000,
    envOverrideKey: "GROQ_MODEL_WRITER",
  },
  code_validator: {
    // Registry assignment only; deterministic AST validation remains authoritative
    primaryModel: GROQ_MODEL_IDS.GPT_OSS_120B,
    fallbackModel: GROQ_MODEL_IDS.GPT_OSS_20B,
    maxTokens: 1000,
    temperature: 0.1,
    estimatedPromptCeilingTokens: 2000,
    envOverrideKey: "GROQ_MODEL_CODE_VALIDATOR",
  },
  reviewer: {
    primaryModel: GROQ_MODEL_IDS.GPT_OSS_20B,
    fallbackModel: GROQ_MODEL_IDS.GPT_OSS_120B,
    maxTokens: 1100,
    temperature: 0.2,
    maxDraftChars: 11000,
    estimatedPromptCeilingTokens: 3500,
    envOverrideKey: "GROQ_MODEL_REVIEWER",
  },
};

export const MAX_FALLBACK_HOPS = 2;

export function isPreviewFallbackEnabled(
  envSource: Record<string, string | undefined> = process.env
): boolean {
  return envSource.GROQ_ENABLE_PREVIEW_FALLBACK === "true";
}

/**
 * Resolves the active model and bounded fallback policy for a given agent role.
 * Supports optional per-agent env overrides while preserving approved defaults
 * and gating preview models off unless explicitly opted in.
 */
export function resolveAgentModelPolicy(
  role: AgentRole,
  envSource: Record<string, string | undefined> = process.env
): AgentModelPolicy {
  const base = DEFAULT_ROLE_CONFIG[role];
  const explicitOverride = envSource[base.envOverrideKey]?.trim();
  const primaryModel = explicitOverride || base.primaryModel;

  const candidates: string[] = [];
  const addCandidate = (modelId: string | undefined) => {
    const trimmed = modelId?.trim();
    if (!trimmed || trimmed === primaryModel || candidates.includes(trimmed)) {
      return;
    }
    if (candidates.length < MAX_FALLBACK_HOPS) {
      candidates.push(trimmed);
    }
  };

  addCandidate(base.fallbackModel);
  if (base.primaryModel !== primaryModel) {
    addCandidate(base.primaryModel);
  }
  if (isPreviewFallbackEnabled(envSource)) {
    addCandidate(GROQ_MODEL_IDS.QWEN_3_8_27B);
  }

  return {
    role,
    primaryModel,
    fallbackModels: candidates,
    maxTokens: base.maxTokens,
    temperature: base.temperature,
    maxDraftChars: base.maxDraftChars,
    estimatedPromptCeilingTokens: base.estimatedPromptCeilingTokens,
  };
}

/**
 * Returns the full static registry snapshot for all five agents using the supplied environment.
 */
export function getModelRegistry(
  envSource: Record<string, string | undefined> = process.env
): Record<AgentRole, AgentModelPolicy> {
  return {
    researcher: resolveAgentModelPolicy("researcher", envSource),
    planner: resolveAgentModelPolicy("planner", envSource),
    writer: resolveAgentModelPolicy("writer", envSource),
    code_validator: resolveAgentModelPolicy("code_validator", envSource),
    reviewer: resolveAgentModelPolicy("reviewer", envSource),
  };
}
