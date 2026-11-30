const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

let modelsMod;
let rateLimiterMod;
let configMod;
let searchMod;
let reviewerMod;
let graphMod;
let MemorySaver;

test.before(async () => {
  modelsMod = await import("@/lib/groq/models");
  rateLimiterMod = await import("@/lib/groq/rateLimiter");
  configMod = await import("@/lib/groq/config");
  searchMod = await import("@/lib/search/search");
  reviewerMod = await import("@/lib/agents/reviewer");
  graphMod = await import("@/lib/agents/graph");
  const langgraph = await import("@langchain/langgraph");
  MemorySaver = langgraph.MemorySaver;
});

function withHeaders(completion, headersMap) {
  const headers = new Headers(headersMap);
  return Object.assign(Promise.resolve(completion), {
    withResponse: async () => ({
      data: completion,
      response: { headers },
    }),
  });
}

test("1 & 6. Model Registry & Preview Gating: Resolves approved defaults, env overrides, and gates Qwen preview off by default", () => {
  const registry = modelsMod.getModelRegistry({});

  assert.strictEqual(registry.researcher.primaryModel, "openai/gpt-oss-20b");
  assert.strictEqual(registry.planner.primaryModel, "openai/gpt-oss-20b");
  assert.strictEqual(registry.writer.primaryModel, "openai/gpt-oss-120b");
  assert.strictEqual(registry.code_validator.primaryModel, "openai/gpt-oss-120b");
  assert.strictEqual(registry.reviewer.primaryModel, "openai/gpt-oss-20b");

  // Bounded production fallback without preview Qwen by default
  assert.deepStrictEqual(registry.researcher.fallbackModels, ["openai/gpt-oss-120b"]);
  assert.deepStrictEqual(registry.writer.fallbackModels, ["openai/gpt-oss-20b"]);
  assert.strictEqual(registry.researcher.fallbackModels.includes("qwen/qwen3.8-27b"), false);

  // Explicit env override + preview opt-in
  const overridden = modelsMod.getModelRegistry({
    GROQ_MODEL_WRITER: "custom/writer-model",
    GROQ_ENABLE_PREVIEW_FALLBACK: "true",
  });
  assert.strictEqual(overridden.writer.primaryModel, "custom/writer-model");
  assert.ok(overridden.writer.fallbackModels.includes("openai/gpt-oss-20b"));
  assert.ok(overridden.writer.fallbackModels.includes("openai/gpt-oss-120b"));
  assert.strictEqual(overridden.researcher.fallbackModels.includes("qwen/qwen3.8-27b"), true);
});

test("2. Model-Specific Routing: Agent calls use their role's assigned model and policy bounds", async () => {
  const seenModels = [];
  const limiter = new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} });
  const mockClient = {
    chat: {
      completions: {
        create: async (params) => {
          seenModels.push({ model: params.model, maxTokens: params.max_tokens });
          return withHeaders(
            {
              choices: [{ message: { content: '{"ok":true}' } }],
              usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
            },
            { "x-ratelimit-remaining-tokens": "7800", "x-ratelimit-reset-tokens": "1.2s" }
          );
        },
      },
    },
  };

  await configMod.executeGroqForAgent(
    "researcher",
    { messages: [{ role: "user", content: "Research JSON" }] },
    { client: mockClient, rateLimiter: limiter, envSource: {} }
  );
  await configMod.executeGroqForAgent(
    "writer",
    { messages: [{ role: "user", content: "Write markdown" }] },
    { client: mockClient, rateLimiter: limiter, envSource: {} }
  );
  await configMod.executeGroqForAgent(
    "reviewer",
    { messages: [{ role: "user", content: "Review JSON" }] },
    { client: mockClient, rateLimiter: limiter, envSource: {} }
  );

  assert.strictEqual(seenModels[0].model, "openai/gpt-oss-20b");
  assert.strictEqual(seenModels[0].maxTokens, 1600);
  assert.strictEqual(seenModels[1].model, "openai/gpt-oss-120b");
  assert.strictEqual(seenModels[1].maxTokens, 3000);
  assert.strictEqual(seenModels[2].model, "openai/gpt-oss-20b");
  assert.strictEqual(seenModels[2].maxTokens, 1100);
});

test("3 & 4. Rate-Limit Header Parsing & Retry-After Handling: Parses Groq Go durations, headers, and sleeps bounded duration on 429", async () => {
  assert.strictEqual(rateLimiterMod.parseGroqDurationMs("1.68s"), 1680);
  assert.strictEqual(rateLimiterMod.parseGroqDurationMs("500ms"), 500);
  assert.strictEqual(rateLimiterMod.parseGroqDurationMs("1m5s"), 65000);
  assert.strictEqual(rateLimiterMod.parseGroqDurationMs("12"), 12000);

  const snapshot = rateLimiterMod.extractRateLimitSnapshot(
    new Headers({
      "retry-after": "3",
      "x-ratelimit-remaining-tokens": "120",
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-reset-tokens": "2.5s",
      "x-ratelimit-remaining-requests": "29",
    }),
    null
  );
  assert.strictEqual(snapshot.retryAfterMs, 3000);
  assert.strictEqual(snapshot.remainingTokens, 120);
  assert.strictEqual(snapshot.resetTokensMs, 2500);
  assert.strictEqual(snapshot.remainingRequests, 29);

  const slept = [];
  const limiter = new rateLimiterMod.GroqModelRateLimiter({
    sleep: async (ms) => slept.push(ms),
  });

  let attempts = 0;
  const mockClient = {
    chat: {
      completions: {
        create: async () => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error("Rate limit reached");
            err.status = 429;
            err.headers = new Headers({ "retry-after": "2" });
            throw err;
          }
          return withHeaders(
            {
              choices: [{ message: { content: "Recovered output" } }],
              usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
            },
            { "x-ratelimit-remaining-tokens": "7500", "x-ratelimit-reset-tokens": "1s" }
          );
        },
      },
    },
  };

  const res = await configMod.executeGroqForAgent(
    "writer",
    { messages: [{ role: "user", content: "Draft" }] },
    {
      client: mockClient,
      rateLimiter: limiter,
      sleep: async (ms) => slept.push(ms),
      envSource: {},
    }
  );

  assert.strictEqual(attempts, 2);
  assert.strictEqual(slept[0], 2400, "Must sleep header retry-after (2s) + cushion");
  assert.strictEqual(res.telemetry.actualModel, "openai/gpt-oss-120b");
  assert.strictEqual(res.telemetry.fallbackUsed, false);
  assert.strictEqual(res.telemetry.retryCount, 1);
  assert.strictEqual(res.telemetry.rateLimitErrors, 1);
});

test("5. Bounded Fallback: Exhausted primary 429 switches cleanly once to fallback without recursion", async () => {
  const slept = [];
  const calledModels = [];
  const limiter = new rateLimiterMod.GroqModelRateLimiter({
    sleep: async (ms) => slept.push(ms),
  });

  const mockClient = {
    chat: {
      completions: {
        create: async (params) => {
          calledModels.push(params.model);
          if (params.model === "openai/gpt-oss-120b") {
            const err = new Error("Rate limit reached for 120b");
            err.status = 429;
            err.headers = new Headers({ "retry-after": "1" });
            throw err;
          }
          return withHeaders(
            {
              choices: [{ message: { content: "Fallback 20b article draft." } }],
              usage: {
                prompt_tokens: 300,
                completion_tokens: 200,
                total_tokens: 500,
                completion_tokens_details: { reasoning_tokens: 40 },
              },
            },
            { "x-ratelimit-remaining-tokens": "7400", "x-ratelimit-reset-tokens": "1.5s" }
          );
        },
      },
    },
  };

  const res = await configMod.executeGroqForAgent(
    "writer",
    { messages: [{ role: "user", content: "Write post" }] },
    {
      client: mockClient,
      rateLimiter: limiter,
      sleep: async (ms) => slept.push(ms),
      maxAttemptsPerModel: 2,
      envSource: {},
    }
  );

  assert.deepStrictEqual(calledModels, [
    "openai/gpt-oss-120b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
  ]);
  assert.strictEqual(res.telemetry.configuredModel, "openai/gpt-oss-120b");
  assert.strictEqual(res.telemetry.actualModel, "openai/gpt-oss-20b");
  assert.strictEqual(res.telemetry.fallbackUsed, true);
  assert.deepStrictEqual(res.telemetry.fallbackAttempts, ["openai/gpt-oss-20b"]);
  assert.strictEqual(res.telemetry.promptTokens, 300);
  assert.strictEqual(res.telemetry.completionTokens, 200);
  assert.strictEqual(res.telemetry.reasoningTokens, 40);
  assert.strictEqual(res.telemetry.rateLimitErrors, 2);

  // If ALL bounded candidates fail, terminates cleanly without infinite loops
  const alwaysFailCalls = [];
  const failClient = {
    chat: {
      completions: {
        create: async (params) => {
          alwaysFailCalls.push(params.model);
          const err = new Error("Model down");
          err.status = 503;
          throw err;
        },
      },
    },
  };
  await assert.rejects(
    () =>
      configMod.executeGroqForAgent(
        "researcher",
        { messages: [{ role: "user", content: "Research" }] },
        {
          client: failClient,
          rateLimiter: new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} }),
          sleep: async () => {},
          maxAttemptsPerModel: 1,
          envSource: {},
        }
      ),
    /Model down/
  );
  assert.deepStrictEqual(alwaysFailCalls, ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
});

test("7. Fail-Fast Non-Fallback Errors: Auth errors (401/403), malformed requests (400), and 413 never trigger fallback", async () => {
  for (const statusCode of [401, 403, 400, 413]) {
    const calledModels = [];
    const mockClient = {
      chat: {
        completions: {
          create: async (params) => {
            calledModels.push(params.model);
            const err = new Error(`HTTP ${statusCode} failure`);
            err.status = statusCode;
            throw err;
          },
        },
      },
    };

    await assert.rejects(() =>
      configMod.executeGroqForAgent(
        "writer",
        { messages: [{ role: "user", content: "Write" }] },
        {
          client: mockClient,
          rateLimiter: new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} }),
          sleep: async () => {},
          envSource: {},
        }
      )
    );

    assert.strictEqual(
      calledModels.length,
      1,
      `Status ${statusCode} must fail fast without retrying or calling fallback models`
    );
  }

  // Verify strict json_validate_failed DOES still use non-json_object repair attempt cleanly
  let jsonCalls = 0;
  const jsonClient = {
    chat: {
      completions: {
        create: async () => {
          jsonCalls += 1;
          if (jsonCalls === 1) {
            const err = new Error("json_validate_failed");
            err.status = 400;
            err.error = { code: "json_validate_failed" };
            throw err;
          }
          return withHeaders(
            {
              choices: [{ message: { content: '```json\n{"findings":"Repaired output."}\n```' } }],
              usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
            },
            {}
          );
        },
      },
    },
  };

  const parsed = await configMod.callGroqAgentJson("researcher", {
    systemPrompt: "System JSON",
    userPrompt: "User",
    client: jsonClient,
    rateLimiter: new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} }),
    envSource: {},
  });
  assert.strictEqual(jsonCalls, 2);
  assert.strictEqual(parsed.findings, "Repaired output.");
});

test("8. Token Budget Enforcement: Serializer, pre-flight pacing, budget-exceeded fallback, and payload bounds", async () => {
  // Concurrent serialization against same model bucket
  let activeFor20b = 0;
  let maxConcurrent20b = 0;
  const limiter = new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} });

  await Promise.all([
    limiter.runSerialized("openai/gpt-oss-20b", async () => {
      activeFor20b += 1;
      maxConcurrent20b = Math.max(maxConcurrent20b, activeFor20b);
      await new Promise((r) => setTimeout(r, 15));
      activeFor20b -= 1;
    }),
    limiter.runSerialized("openai/gpt-oss-20b", async () => {
      activeFor20b += 1;
      maxConcurrent20b = Math.max(maxConcurrent20b, activeFor20b);
      await new Promise((r) => setTimeout(r, 15));
      activeFor20b -= 1;
    }),
  ]);
  assert.strictEqual(maxConcurrent20b, 1, "Same-model requests must serialize inside isolate");

  // Pre-flight pacing sees low remaining tokens on 20b -> waits exceeding tiny budget -> switches to 120b
  let nowMs = 1_000_000;
  const pacer = new rateLimiterMod.GroqModelRateLimiter({
    now: () => nowMs,
    sleep: async () => {},
  });
  pacer.recordResponseHeaders(
    "openai/gpt-oss-20b",
    new Headers({
      "x-ratelimit-remaining-tokens": "200",
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-reset-tokens": "20s",
    })
  );

  const called = [];
  const res = await configMod.executeGroqForAgent(
    "reviewer",
    { messages: [{ role: "user", content: "Review draft JSON" }] },
    {
      maxTotalWaitMs: 5_000, // 20s reset exceeds 5s budget -> skips directly to 120b fallback
      rateLimiter: pacer,
      envSource: {},
      client: {
        chat: {
          completions: {
            create: async (params) => {
              called.push(params.model);
              return withHeaders(
                { choices: [{ message: { content: '{"score":90}' } }], usage: { prompt_tokens: 100, completion_tokens: 20 } },
                {}
              );
            },
          },
        },
      },
    }
  );
  assert.deepStrictEqual(called, ["openai/gpt-oss-120b"]);
  assert.strictEqual(res.telemetry.fallbackUsed, true);

  // Search findings & reviewer draft payload bounding
  const hugeSources = Array.from({ length: 5 }, (_, i) => ({
    title: `Doc ${i}`,
    url: `https://example.com/${i}`,
    snippet: "x".repeat(5000),
    retrievedAt: new Date().toISOString(),
  }));
  const boundedSummary = searchMod.buildBoundedFindingsSummary(hugeSources);
  assert.ok(boundedSummary.length <= 4200, "Search findings summary must fit 8K TPM budget");

  const hugeDraft = "A".repeat(20_000);
  const boundedDraft = reviewerMod.boundDraftForReview(hugeDraft, 11_000);
  assert.ok(boundedDraft.length <= 11_000);
  assert.ok(boundedDraft.includes("omitted for 8K TPM budget"));
});

test("9 & 10. Usage Telemetry Persistence + Deterministic Code Validator + Revision Loop Preservation", async () => {
  const jobId = crypto.randomUUID();
  const events = [];
  const mockDb = {
    generationJob: {
      findUnique: async () => ({ id: jobId, status: "WRITING", progress: 40, revisionCount: 0 }),
    },
    generationEvent: {
      findMany: async () => events.slice().reverse(),
      create: async ({ data }) => {
        const evt = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        events.push(evt);
        return evt;
      },
    },
    $executeRaw: async () => 1,
  };

  // Instrument an agent node calling executeGroqForAgent inside AsyncLocalStorage collector
  const wrappedWriter = graphMod.withNodeTelemetry(
    "writer",
    async () => {
      const { completion } = await configMod.executeGroqForAgent(
        "writer",
        { messages: [{ role: "user", content: "Generate article" }] },
        {
          rateLimiter: new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} }),
          envSource: {},
          client: {
            chat: {
              completions: {
                create: async () =>
                  withHeaders(
                    {
                      choices: [{ message: { content: "# Guide\n\n" + "Valid content. ".repeat(10) } }],
                      usage: {
                        prompt_tokens: 420,
                        completion_tokens: 880,
                        total_tokens: 1300,
                        completion_tokens_details: { reasoning_tokens: 110 },
                      },
                    },
                    { "x-ratelimit-remaining-tokens": "6700", "x-ratelimit-reset-tokens": "2s" }
                  ),
              },
            },
          },
        }
      );
      return {
        draftMarkdown: completion.choices[0].message.content,
        status: "VALIDATING_CODE",
      };
    },
    mockDb
  );

  const out = await wrappedWriter({ jobId, revisionCount: 0 });
  assert.strictEqual(out.status, "VALIDATING_CODE");

  const completedEvt = events.find((e) => e.eventType === "NODE_COMPLETED");
  assert.ok(completedEvt);
  assert.strictEqual(completedEvt.inputTokens, 420);
  assert.strictEqual(completedEvt.outputTokens, 880);
  assert.strictEqual(completedEvt.stateSnapshot.llmCalls[0].agentRole, "writer");
  assert.strictEqual(completedEvt.stateSnapshot.llmCalls[0].configuredModel, "openai/gpt-oss-120b");
  assert.strictEqual(completedEvt.stateSnapshot.llmCalls[0].actualModel, "openai/gpt-oss-120b");
  assert.strictEqual(completedEvt.stateSnapshot.llmCalls[0].fallbackUsed, false);

  // Verify default code_validator node in graph runs deterministically with 0 Groq calls & preserves 1-revision loop
  let groqCallsDuringValidation = 0;
  let reviewCalls = 0;
  const graph = await graphMod.createDevScribeAgentGraph({
    checkpointer: new MemorySaver(),
    telemetryDb: mockDb,
    nodes: {
      researcher: async () => ({
        research: { findings: "Node.js async hooks notes.", libraries: [], sources: [] },
        status: "PLANNING",
      }),
      planner: async () => ({
        outline: { title: "Async Hooks", summary: "Summary", targetAudience: "Intermediate", sections: [] },
        status: "WRITING",
      }),
      writer: async (s) => ({
        draftMarkdown: `# Async Hooks Rev ${s.revisionCount}\n\n\`\`\`ts\nconst ok: number = 1;\n\`\`\`\n`,
        status: "VALIDATING_CODE",
      }),
      reviewer: async () => {
        reviewCalls += 1;
        return {
          qualityReport: {
            score: reviewCalls === 1 ? 75 : 92,
            technicalAccuracyScore: 27,
            codeCompletenessScore: 27,
            pedagogicalStructureScore: 18,
            formattingAndSeoScore: 18,
            critique: reviewCalls === 1 ? "Needs revision." : "Approved.",
            revisionRequired: reviewCalls === 1,
          },
          status: "REVIEWING",
        };
      },
    },
  });

  const finalState = await graph.invoke(
    {
      jobId,
      threadId: "th-multi-model-rev",
      userId: crypto.randomUUID(),
      topic: "Async Hooks",
      contentType: "TUTORIAL",
      targetAudience: "Intermediate",
      tone: "DIDACTIC",
      targetWordCount: 1500,
      primaryLanguage: "TypeScript",
      frameworks: [],
      additionalGuidelines: null,
      revisionCount: 0,
      status: "RESEARCHING",
    },
    { configurable: { thread_id: "th-multi-model-rev" } }
  );

  assert.strictEqual(groqCallsDuringValidation, 0);
  assert.strictEqual(finalState.codeValidation.allValid, true);
  assert.strictEqual(finalState.codeValidation.blocksValidated, 1);
  assert.strictEqual(finalState.revisionCount, 1);
  assert.strictEqual(finalState.status, "COMPLETED");
});


test("11. Cumulative Pipeline Wait Budget: All LLM agents consume from one 120s shared budget & fall back when remaining budget is insufficient", async () => {
  assert.strictEqual(rateLimiterMod.PIPELINE_MAX_WAIT_BUDGET_MS, 120_000);

  const slept = [];
  const calls = [];
  let fakeNowMs = 1_000_000;
  const budget = new rateLimiterMod.PipelineWaitBudget(rateLimiterMod.PIPELINE_MAX_WAIT_BUDGET_MS); // 120,000ms
  const advanceSleep = async (ms) => {
    slept.push(ms);
    fakeNowMs += ms;
  };
  const limiter = new rateLimiterMod.GroqModelRateLimiter({
    now: () => fakeNowMs,
    sleep: advanceSleep,
  });

  // Simulate realistic retry-after delays consumed cumulatively across researcher, planner, writer, and reviewer:
  // researcher: 35s + 400ms = 35,400ms
  // planner:    35s + 400ms = 35,400ms (total 70,800ms)
  // writer:     35s + 400ms = 35,400ms (total 106,200ms, remaining 13,800ms)
  // reviewer:   requests 20s + 400ms = 20,400ms (> 13,800ms remaining!) -> skips prolonged wait & falls back to 120b!
  const stepPlans = [
    { role: "researcher", failRetrySec: "35" },
    { role: "planner", failRetrySec: "35" },
    { role: "writer", failRetrySec: "35" },
    { role: "reviewer", failRetrySec: "20" },
  ];

  await configMod.runWithPipelineWaitBudget(async () => {
    for (const plan of stepPlans) {
      let attemptForRole = 0;
      const client = {
        chat: {
          completions: {
            create: async (params) => {
              calls.push({ role: plan.role, model: params.model });
              attemptForRole += 1;
              if (attemptForRole === 1 && params.model === modelsMod.resolveAgentModelPolicy(plan.role, {}).primaryModel) {
                const err = new Error(`429 on ${plan.role}`);
                err.status = 429;
                err.headers = new Headers({ "retry-after": plan.failRetrySec });
                throw err;
              }
              return withHeaders(
                {
                  choices: [{ message: { content: '{"ok":true}' } }],
                  usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
                },
                { "x-ratelimit-remaining-tokens": "7500", "x-ratelimit-reset-tokens": "1s" }
              );
            },
          },
        },
      };

      const res = await configMod.executeGroqForAgent(
        plan.role,
        { messages: [{ role: "user", content: `Op for ${plan.role} JSON` }] },
        {
          client,
          rateLimiter: limiter,
          sleep: advanceSleep,
          envSource: {},
        }
      );

      if (plan.role === "reviewer") {
        assert.strictEqual(res.telemetry.configuredModel, "openai/gpt-oss-20b");
        assert.strictEqual(res.telemetry.actualModel, "openai/gpt-oss-120b");
        assert.strictEqual(res.telemetry.fallbackUsed, true);
      } else {
        assert.strictEqual(res.telemetry.fallbackUsed, false);
      }
    }
  }, budget);

  // Cumulative sleep across researcher + planner + writer consumed 106,200ms; reviewer did NOT sleep 20,400ms
  assert.deepStrictEqual(slept, [35_400, 35_400, 35_400]);
  assert.strictEqual(budget.getUsedMs(), 106_200);
  assert.strictEqual(budget.getRemainingMs(), 13_800);
  assert.ok(
    calls.some((c) => c.role === "reviewer" && c.model === "openai/gpt-oss-120b"),
    "Reviewer must skip 20.4s sleep and fall back cleanly to 120b"
  );
});

test("12. Revision Loops & Exhaustion: LangGraph revision loop shares single budget without resetting & fails cleanly when all models exhaust", async () => {
  const jobId = crypto.randomUUID();
  const events = [];
  const mockDb = {
    generationJob: {
      findUnique: async () => ({ id: jobId, status: "RESEARCHING", progress: 10, revisionCount: 0 }),
    },
    generationEvent: {
      findMany: async () => events.slice().reverse(),
      create: async ({ data }) => {
        const evt = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        events.push(evt);
        return evt;
      },
    },
    $executeRaw: async () => 1,
  };

  // Scenario A: Full LangGraph 1-revision loop reuses a single PipelineWaitBudget across pass 0 & pass 1
  const budgetA = new rateLimiterMod.PipelineWaitBudget(10_000);
  let revNowMs = 2_000_000;
  const revSlept = [];
  const advanceRevSleep = async (ms) => {
    revSlept.push(ms);
    revNowMs += ms;
  };
  const limiterA = new rateLimiterMod.GroqModelRateLimiter({
    now: () => revNowMs,
    sleep: advanceRevSleep,
  });
  let writerPass = 0;
  let reviewPass = 0;

  const makeMockClient = (onCreate) => ({
    chat: {
      completions: {
        create: async (params) => onCreate(params),
      },
    },
  });

  const graphA = await graphMod.createDevScribeAgentGraph({
    checkpointer: new MemorySaver(),
    telemetryDb: mockDb,
    nodes: {
      researcher: async () => {
        await configMod.executeGroqForAgent(
          "researcher",
          { messages: [{ role: "user", content: "Research JSON" }] },
          {
            client: makeMockClient(async () =>
              withHeaders({ choices: [{ message: { content: '{"findings":"ok"}' } }], usage: { prompt_tokens: 50, completion_tokens: 10 } }, {})
            ),
            rateLimiter: limiterA,
            sleep: advanceRevSleep,
            envSource: {},
          }
        );
        return { research: { findings: "Findings.", libraries: [], sources: [] }, status: "PLANNING" };
      },
      planner: async () => ({
        outline: { title: "Guide", summary: "Summary", targetAudience: "Intermediate", sections: [] },
        status: "WRITING",
      }),
      writer: async (state) => {
        writerPass += 1;
        let attempts = 0;
        const client = makeMockClient(async () => {
          attempts += 1;
          // Consume 4,400ms on rev 0 writer and another 4,400ms on rev 1 writer (= 8,800ms cumulative < 10,000ms)
          if (attempts === 1) {
            const err = new Error("429 writer");
            err.status = 429;
            err.headers = new Headers({ "retry-after": "4" });
            throw err;
          }
          return withHeaders(
            { choices: [{ message: { content: `# Draft rev ${state.revisionCount}\n\nBody` } }], usage: { prompt_tokens: 80, completion_tokens: 40 } },
            {}
          );
        });

        await configMod.executeGroqForAgent(
          "writer",
          { messages: [{ role: "user", content: "Draft" }] },
          { client, rateLimiter: limiterA, sleep: advanceRevSleep, envSource: {} }
        );
        return { draftMarkdown: `# Draft rev ${state.revisionCount}\n\nBody`, status: "VALIDATING_CODE" };
      },
      reviewer: async () => {
        reviewPass += 1;
        // On revision 0 reviewer needs 2,400ms -> OK? wait 10,000 - 4,400 = 5,600ms left! Wait: if rev 1 reviewer asks 3s (=3,400ms) when only 1,200ms left -> falls back cleanly!
        let revAttempt = 0;
        const client = makeMockClient(async (params) => {
          revAttempt += 1;
          if (reviewPass === 2 && revAttempt === 1 && params.model === "openai/gpt-oss-20b") {
            const err = new Error("429 reviewer rev 1");
            err.status = 429;
            err.headers = new Headers({ "retry-after": "3" });
            throw err;
          }
          return withHeaders({ choices: [{ message: { content: '{"score":90}' } }], usage: { prompt_tokens: 60, completion_tokens: 20 } }, {});
        });
        const res = await configMod.executeGroqForAgent(
          "reviewer",
          { messages: [{ role: "user", content: "Review JSON" }] },
          { client, rateLimiter: limiterA, sleep: advanceRevSleep, envSource: {} }
        );
        if (reviewPass === 2) {
          assert.strictEqual(res.telemetry.actualModel, "openai/gpt-oss-120b", "Rev 1 reviewer must fall back cleanly instead of exceeding shared budget");
        }
        return {
          qualityReport: {
            score: reviewPass === 1 ? 70 : 92,
            technicalAccuracyScore: 27,
            codeCompletenessScore: 27,
            pedagogicalStructureScore: 18,
            formattingAndSeoScore: 18,
            critique: "Ok",
            revisionRequired: reviewPass === 1,
          },
          status: "REVIEWING",
        };
      },
    },
  });

  const resultState = await configMod.runWithPipelineWaitBudget(
    () =>
      graphA.invoke(
        {
          jobId,
          threadId: "th-shared-budget-rev",
          userId: crypto.randomUUID(),
          topic: "Shared Wait Budget",
          contentType: "TUTORIAL",
          targetAudience: "Intermediate",
          tone: "DIDACTIC",
          targetWordCount: 1500,
          primaryLanguage: "TypeScript",
          frameworks: [],
          additionalGuidelines: null,
          revisionCount: 0,
          status: "RESEARCHING",
        },
        { configurable: { thread_id: "th-shared-budget-rev" } }
      ),
    budgetA
  );

  assert.strictEqual(resultState.status, "COMPLETED");
  assert.strictEqual(writerPass, 2);
  assert.strictEqual(reviewPass, 2);
  assert.deepStrictEqual(revSlept, [4_400, 4_400]);
  assert.strictEqual(budgetA.getUsedMs(), 8_800, "Revision loop must reuse shared budget without resetting");
  assert.strictEqual(budgetA.getRemainingMs(), 1_200);

  // Scenario B: Clean controlled failure when ALL permitted models exhaust budget / fail with 429
  const exhaustedBudget = new rateLimiterMod.PipelineWaitBudget(1_000);
  const limiterB = new rateLimiterMod.GroqModelRateLimiter({ sleep: async () => {} });
  const exhaustedCalls = [];
  const always429Client = makeMockClient(async (params) => {
    exhaustedCalls.push(params.model);
    const err = new Error(`429 TPM exhausted on ${params.model}`);
    err.status = 429;
    err.headers = new Headers({ "retry-after": "15" }); // > 1,000ms budget -> no prolonged wait on either model
    throw err;
  });

  const failingWrappedNode = graphMod.withNodeTelemetry(
    "writer",
    async () => {
      await configMod.executeGroqForAgent(
        "writer",
        { messages: [{ role: "user", content: "Draft" }] },
        {
          client: always429Client,
          rateLimiter: limiterB,
          sleep: async () => {
            throw new Error("Should never sleep beyond budget");
          },
          envSource: {},
        }
      );
      return {};
    },
    mockDb
  );

  await assert.rejects(
    () =>
      configMod.runWithPipelineWaitBudget(
        () => failingWrappedNode({ jobId, revisionCount: 0 }),
        exhaustedBudget
      ),
    /429 TPM exhausted/
  );
  assert.deepStrictEqual(exhaustedCalls, ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
  assert.strictEqual(exhaustedBudget.getUsedMs(), 0);
  assert.ok(events.some((e) => e.agentName === "writer" && e.eventType === "NODE_FAILED"));
});
