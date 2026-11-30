import { getGroqClient } from "./config";
import { resolveAgentModelPolicy } from "./models";
import { sharedGroqRateLimiter } from "./rateLimiter";

export interface GroqHealthStatus {
  isHealthy: boolean;
  latencyMs: number;
  model: string;
  errorMessage?: string;
}

/**
 * Sends a minimal probe request to verify Groq API key validity and model responsiveness.
 */
export async function checkGroqHealth(): Promise<GroqHealthStatus> {
  const start = Date.now();
  const model = resolveAgentModelPolicy("researcher").primaryModel;
  const apiKey = process.env.GROQ_API_KEY || "";

  if (!apiKey) {
    return {
      isHealthy: false,
      latencyMs: 0,
      model,
      errorMessage: "GROQ_API_KEY is not configured.",
    };
  }

  try {
    const groq = getGroqClient();
    const call = groq.chat.completions.create(
      {
        model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 10,
      },
      { timeout: 15_000 }
    );

    if (call && typeof (call as any).withResponse === "function") {
      const { response } = await (call as any).withResponse();
      sharedGroqRateLimiter.recordResponseHeaders(model, response?.headers ?? null);
    } else {
      await call;
    }

    return {
      isHealthy: true,
      latencyMs: Date.now() - start,
      model,
    };
  } catch (err: any) {
    return {
      isHealthy: false,
      latencyMs: Date.now() - start,
      model,
      errorMessage: err.message || "Failed to communicate with Groq API",
    };
  }
}
