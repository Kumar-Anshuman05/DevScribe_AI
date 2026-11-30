const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

let prisma;
let NextRequest;
let MemorySaver;
let progressMod;
let telemetryMod;
let graphMod;
let jobIdRouteMod;
let workflowMod;
let apiKeyMod;

test.before(async () => {
  const prismaImport = await import("@/lib/prisma");
  prisma = prismaImport.default || prismaImport;

  const nextServer = await import("next/server.js");
  NextRequest = nextServer.NextRequest;

  const langgraphMod = await import("@langchain/langgraph");
  MemorySaver = langgraphMod.MemorySaver;

  progressMod = await import("@/lib/agents/progress");
  telemetryMod = await import("@/lib/agents/telemetry");
  graphMod = await import("@/lib/agents/graph");
  jobIdRouteMod = await import("@/app/api/v1/jobs/[id]/route");
  workflowMod = await import("@/lib/inngest/functions/generationWorkflow");
  apiKeyMod = await import("@/lib/auth/apiKey");
});

function createMockTelemetryDb(initialJob) {
  const STAGE_RANK = {
    QUEUED: 0,
    RESEARCHING: 1,
    PLANNING: 2,
    WRITING: 3,
    VALIDATING_CODE: 4,
    REVIEWING: 5,
  };
  const TERMINAL = new Set(["COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED"]);

  const state = {
    job: { ...initialJob },
    events: [],
    executedSqlCount: 0,
  };

  const db = {
    generationJob: {
      findUnique: async ({ where }) => {
        if (where.id !== state.job.id) return null;
        return { ...state.job };
      },
    },
    generationEvent: {
      findMany: async ({ where, take }) => {
        const filtered = state.events.filter(
          (e) => e.jobId === where.jobId && (!where.agentName || e.agentName === where.agentName)
        );
        const reversed = [...filtered].reverse();
        return typeof take === "number" ? reversed.slice(0, take) : reversed;
      },
      create: async ({ data }) => {
        const evt = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(Date.now() + state.events.length),
        };
        state.events.push(evt);
        return evt;
      },
    },
    $executeRaw: async (_strings, ...values) => {
      state.executedSqlCount += 1;
      // Values order in applyMonotonicJobProgress:
      // [0]=safeRevision, [1]=stage, [2]=stage, [3]=targetRank, [4]=stage, ...
      // last 3 values: maxPrePersist, targetProgress, safeRevision, jobId
      const targetStage = values[1];
      const targetRank = values[3];
      const maxProgress = values[values.length - 4];
      const targetProgress = values[values.length - 3];
      const safeRevision = values[values.length - 2];
      const jobId = values[values.length - 1];

      if (jobId !== state.job.id || TERMINAL.has(state.job.status)) {
        return 0;
      }

      const currentRank = STAGE_RANK[state.job.status] ?? 0;
      if (safeRevision > state.job.revisionCount || targetRank >= currentRank) {
        state.job.status = targetStage;
      }
      state.job.progress = Math.min(maxProgress, Math.max(state.job.progress, targetProgress));
      state.job.revisionCount = Math.max(state.job.revisionCount, safeRevision);
      state.job.updatedAt = new Date();
      return 1;
    },
  };

  return { db, state };
}

test("1 & 2. Progress mapping & monotonic initial stage transitions (< 100% until persistence)", async () => {
  const jobId = crypto.randomUUID();
  const { db, state } = createMockTelemetryDb({
    id: jobId,
    status: "RESEARCHING",
    progress: progressMod.INITIAL_JOB_PROGRESS, // 10%
    revisionCount: 0,
  });

  assert.strictEqual(state.job.progress, 10);

  const stages = [
    ["researcher", "RESEARCHING", 15, 25],
    ["planner", "PLANNING", 25, 40],
    ["writer", "WRITING", 40, 60],
    ["code_validator", "VALIDATING_CODE", 60, 75],
    ["reviewer", "REVIEWING", 75, 90],
  ];

  for (const [nodeName, expectedStage, startPct, endPct] of stages) {
    await telemetryMod.recordNodeStart({ jobId, nodeName, revisionCount: 0, db });
    assert.strictEqual(state.job.status, expectedStage);
    assert.strictEqual(state.job.progress, startPct);

    await telemetryMod.recordNodeComplete({
      jobId,
      nodeName,
      revisionCount: 0,
      durationMs: 120,
      db,
    });
    assert.strictEqual(state.job.progress, endPct);
  }

  assert.ok(state.job.progress < 100, "Pre-persistence progress must stay strictly < 100%");
});

test("3 & 4. Revision loops keep progress monotonic, increment revisionCount, and never reach 100%", async () => {
  const jobId = crypto.randomUUID();
  const { db, state } = createMockTelemetryDb({
    id: jobId,
    status: "REVIEWING",
    progress: 90,
    revisionCount: 0,
  });

  // Revision 1 transition via revision_counter
  await telemetryMod.recordNodeStart({ jobId, nodeName: "revision_counter", revisionCount: 1, db });
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "revision_counter", revisionCount: 1, durationMs: 2, db });
  assert.strictEqual(state.job.revisionCount, 1);
  assert.strictEqual(state.job.status, "WRITING");
  assert.strictEqual(state.job.progress, 90);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "writer", revisionCount: 1, db });
  assert.strictEqual(state.job.progress, 91);
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "writer", revisionCount: 1, durationMs: 50, db });
  assert.strictEqual(state.job.progress, 92);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "code_validator", revisionCount: 1, db });
  assert.strictEqual(state.job.status, "VALIDATING_CODE");
  assert.strictEqual(state.job.progress, 92);
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "code_validator", revisionCount: 1, durationMs: 5, db });
  assert.strictEqual(state.job.progress, 93);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "reviewer", revisionCount: 1, db });
  assert.strictEqual(state.job.status, "REVIEWING");
  assert.strictEqual(state.job.progress, 93);
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "reviewer", revisionCount: 1, durationMs: 40, db });
  assert.strictEqual(state.job.progress, 94);

  // Revision 2
  await telemetryMod.recordNodeStart({ jobId, nodeName: "revision_counter", revisionCount: 2, db });
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "revision_counter", revisionCount: 2, durationMs: 2, db });
  assert.strictEqual(state.job.revisionCount, 2);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "writer", revisionCount: 2, db });
  assert.strictEqual(state.job.progress, 95);
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "writer", revisionCount: 2, durationMs: 50, db });
  assert.strictEqual(state.job.progress, 96);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "code_validator", revisionCount: 2, db });
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "code_validator", revisionCount: 2, durationMs: 5, db });
  assert.strictEqual(state.job.progress, 97);

  await telemetryMod.recordNodeStart({ jobId, nodeName: "reviewer", revisionCount: 2, db });
  await telemetryMod.recordNodeComplete({ jobId, nodeName: "reviewer", revisionCount: 2, durationMs: 40, db });
  assert.strictEqual(state.job.progress, 98);
});

test("5 & 6. Duplicate node execution, Inngest retry, and LangGraph checkpoint replay protection", async () => {
  const jobId = crypto.randomUUID();
  const { db, state } = createMockTelemetryDb({
    id: jobId,
    status: "RESEARCHING",
    progress: 10,
    revisionCount: 0,
  });

  // Duplicate recordNodeStart without completion
  const start1 = await telemetryMod.recordNodeStart({ jobId, nodeName: "researcher", revisionCount: 0, db });
  const start2 = await telemetryMod.recordNodeStart({ jobId, nodeName: "researcher", revisionCount: 0, db });
  assert.strictEqual(start1.recorded, true);
  assert.strictEqual(start2.recorded, false);
  assert.strictEqual(start2.skippedReason, "ALREADY_STARTED");

  // Completion + duplicate replay of completed node
  const comp1 = await telemetryMod.recordNodeComplete({
    jobId,
    nodeName: "researcher",
    revisionCount: 0,
    durationMs: 100,
    db,
  });
  const comp2 = await telemetryMod.recordNodeComplete({
    jobId,
    nodeName: "researcher",
    revisionCount: 0,
    durationMs: 100,
    db,
  });
  assert.strictEqual(comp1.recorded, true);
  assert.strictEqual(comp2.recorded, false);
  assert.strictEqual(comp2.skippedReason, "ALREADY_COMPLETED");

  // Replayed earlier stage after planner started must not decrease progress or downgrade status
  await telemetryMod.recordNodeStart({ jobId, nodeName: "planner", revisionCount: 0, db });
  assert.strictEqual(state.job.status, "PLANNING");
  assert.strictEqual(state.job.progress, 25);

  const staleResearchReplay = await telemetryMod.recordNodeStart({
    jobId,
    nodeName: "researcher",
    revisionCount: 0,
    db,
  });
  assert.strictEqual(staleResearchReplay.recorded, false);
  assert.strictEqual(state.job.status, "PLANNING");
  assert.strictEqual(state.job.progress, 25);

  // Real LangGraph checkpoint replay test using MemorySaver: interrupt/fail writer once, resume from checkpoint
  const graphJobId = crypto.randomUUID();
  const { db: graphDb, state: graphState } = createMockTelemetryDb({
    id: graphJobId,
    status: "RESEARCHING",
    progress: 10,
    revisionCount: 0,
  });

  let writerAttempts = 0;
  let researcherCalls = 0;
  const checkpointer = new MemorySaver();
  const graph = await graphMod.createDevScribeAgentGraph({
    checkpointer,
    telemetryDb: graphDb,
    nodes: {
      researcher: async () => {
        researcherCalls += 1;
        return { research: { findings: "Grounded notes on Node.js streams.", libraries: [], sources: [] }, status: "PLANNING" };
      },
      planner: async () => ({
        outline: { title: "Streams Guide", summary: "Guide summary", targetAudience: "Intermediate", sections: [] },
        status: "WRITING",
      }),
      writer: async () => {
        writerAttempts += 1;
        if (writerAttempts === 1) {
          throw new Error("Transient Groq timeout on writer");
        }
        return {
          draftMarkdown: "# Streams\n\n```ts\nconst x: number = 1;\n```\n\nBody text.",
          status: "VALIDATING_CODE",
        };
      },
      code_validator: async () => ({
        codeValidation: { allValid: true, blocksValidated: 1, blocks: [], syntaxErrors: [] },
        status: "VALIDATING_CODE",
      }),
      reviewer: async () => ({
        qualityReport: {
          score: 91,
          technicalAccuracyScore: 28,
          codeCompletenessScore: 27,
          pedagogicalStructureScore: 18,
          formattingAndSeoScore: 18,
          critique: "Great article.",
          revisionRequired: false,
        },
        status: "REVIEWING",
      }),
    },
  });

  const baseState = {
    jobId: graphJobId,
    threadId: "th-replay-test",
    userId: crypto.randomUUID(),
    topic: "Streams",
    contentType: "TUTORIAL",
    targetAudience: "Intermediate",
    tone: "DIDACTIC",
    targetWordCount: 1500,
    primaryLanguage: "TypeScript",
    frameworks: [],
    additionalGuidelines: null,
    revisionCount: 0,
    status: "RESEARCHING",
  };

  await assert.rejects(
    () => graph.invoke(baseState, { configurable: { thread_id: "th-replay-test" } }),
    /Transient Groq timeout on writer/
  );

  assert.strictEqual(graphState.job.status, "WRITING");
  assert.strictEqual(graphState.job.progress, 40);
  const writerFailedEvents = graphState.events.filter(
    (e) => e.agentName === "writer" && e.eventType === "NODE_FAILED"
  );
  assert.strictEqual(writerFailedEvents.length, 1);

  // Resume/retry same thread_id (checkpoint resumes at writer or replays safely)
  const resumed = await graph.invoke(null, { configurable: { thread_id: "th-replay-test" } });
  assert.strictEqual(resumed.status, "COMPLETED");
  assert.strictEqual(researcherCalls, 1, "Completed checkpointed researcher must not rerun on resume");
  assert.strictEqual(graphState.job.progress, 90);
  assert.strictEqual(
    graphState.events.filter((e) => e.agentName === "researcher" && e.eventType === "NODE_STARTED").length,
    1
  );
  assert.strictEqual(
    graphState.events.filter((e) => e.agentName === "writer" && e.eventType === "NODE_COMPLETED").length,
    1
  );

  // Full compiled LangGraph 1-revision loop verification with MemorySaver
  const revJobId = crypto.randomUUID();
  const { db: revDb, state: revState } = createMockTelemetryDb({
    id: revJobId,
    status: "RESEARCHING",
    progress: 10,
    revisionCount: 0,
  });
  let revCheckCalls = 0;
  const revGraph = await graphMod.createDevScribeAgentGraph({
    checkpointer: new MemorySaver(),
    telemetryDb: revDb,
    nodes: {
      researcher: async () => ({
        research: { findings: "Grounded notes on TypeScript enums.", libraries: [], sources: [] },
        status: "PLANNING",
      }),
      planner: async () => ({
        outline: { title: "TS Guide", summary: "Guide summary", targetAudience: "Intermediate", sections: [] },
        status: "WRITING",
      }),
      writer: async (state) => ({
        draftMarkdown: `# TS Revision ${state.revisionCount}\n\nBody text.`,
        status: "VALIDATING_CODE",
      }),
      code_validator: async () => ({
        codeValidation: { allValid: true, blocksValidated: 0, blocks: [], syntaxErrors: [] },
        status: "VALIDATING_CODE",
      }),
      reviewer: async () => {
        revCheckCalls += 1;
        const score = revCheckCalls === 1 ? 72 : 91;
        return {
          qualityReport: {
            score,
            technicalAccuracyScore: score === 91 ? 28 : 20,
            codeCompletenessScore: score === 91 ? 27 : 20,
            pedagogicalStructureScore: 18,
            formattingAndSeoScore: 18,
            critique: score === 91 ? "Approved." : "Needs revision.",
            revisionRequired: score < 85,
          },
          status: "REVIEWING",
        };
      },
    },
  });

  const revFinal = await revGraph.invoke(
    { ...baseState, jobId: revJobId, threadId: "th-rev-loop-test" },
    { configurable: { thread_id: "th-rev-loop-test" } }
  );
  assert.strictEqual(revFinal.status, "COMPLETED");
  assert.strictEqual(revState.job.revisionCount, 1);
  assert.strictEqual(revState.job.progress, 94);
  assert.ok(revState.events.some((e) => e.agentName === "revision_counter" && e.eventType === "NODE_COMPLETED"));
});

test("7. Terminal-state protection blocks delayed updates on COMPLETED, COMPLETED_WITH_WARNINGS, and FAILED", async () => {
  for (const terminalStatus of ["COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED"]) {
    const jobId = crypto.randomUUID();
    const initialProgress = terminalStatus === "FAILED" ? 60 : 100;
    const { db, state } = createMockTelemetryDb({
      id: jobId,
      status: terminalStatus,
      progress: initialProgress,
      revisionCount: 1,
    });

    const sRes = await telemetryMod.recordNodeStart({ jobId, nodeName: "writer", revisionCount: 1, db });
    const cRes = await telemetryMod.recordNodeComplete({
      jobId,
      nodeName: "writer",
      revisionCount: 1,
      durationMs: 10,
      db,
    });
    const fRes = await telemetryMod.recordNodeFailure({
      jobId,
      nodeName: "writer",
      revisionCount: 1,
      error: new Error("Late error"),
      db,
    });

    assert.strictEqual(sRes.recorded, false);
    assert.strictEqual(cRes.recorded, false);
    assert.strictEqual(fRes.recorded, false);
    assert.strictEqual(state.job.status, terminalStatus);
    assert.strictEqual(state.job.progress, initialProgress);
    assert.strictEqual(state.events.length, 0);
  }
});

test("8, 9 & 10. NODE_STARTED, NODE_COMPLETED, NODE_FAILED recording & telemetry DB failures never mask agent behavior", async () => {
  const jobId = crypto.randomUUID();
  const { db, state } = createMockTelemetryDb({
    id: jobId,
    status: "WRITING",
    progress: 40,
    revisionCount: 0,
  });

  const originalError = new TypeError("EXACT_ORIGINAL_AGENT_ERROR");
  const failingWrapped = graphMod.withNodeTelemetry(
    "writer",
    async () => {
      throw originalError;
    },
    db
  );

  await assert.rejects(
    () =>
      failingWrapped({
        jobId,
        revisionCount: 0,
      }),
    (err) => {
      assert.strictEqual(err, originalError, "Wrapped node must rethrow exact original error instance");
      return true;
    }
  );

  assert.strictEqual(state.events.length, 2);
  assert.strictEqual(state.events[0].eventType, "NODE_STARTED");
  assert.strictEqual(state.events[1].eventType, "NODE_FAILED");
  assert.strictEqual(state.events[1].errorMessage, "EXACT_ORIGINAL_AGENT_ERROR");

  // Broken telemetry DB must never mask either successful output or agent error
  const brokenDb = {
    generationJob: {
      findUnique: async () => {
        throw new Error("TELEMETRY_DB_CONN_LOST");
      },
    },
    generationEvent: {
      findMany: async () => {
        throw new Error("TELEMETRY_DB_CONN_LOST");
      },
      create: async () => {
        throw new Error("TELEMETRY_DB_CONN_LOST");
      },
    },
    $executeRaw: async () => {
      throw new Error("TELEMETRY_DB_CONN_LOST");
    },
  };

  const healthyNodeWithBrokenTelemetry = graphMod.withNodeTelemetry(
    "researcher",
    async () => ({ status: "PLANNING", research: { findings: "Resilient success" } }),
    brokenDb
  );
  const out = await healthyNodeWithBrokenTelemetry({ jobId, revisionCount: 0 });
  assert.strictEqual(out.status, "PLANNING");

  const failingNodeWithBrokenTelemetry = graphMod.withNodeTelemetry(
    "planner",
    async () => {
      throw originalError;
    },
    brokenDb
  );
  await assert.rejects(
    () => failingNodeWithBrokenTelemetry({ jobId, revisionCount: 0 }),
    (err) => err === originalError
  );
});

test("11 & 12. Jobs GET API validates UUIDs (400), enforces auth (401) and tenant isolation (403)", async () => {
  const origApiKey = prisma.apiKey;
  const origJob = prisma.generationJob;

  const ownerKey = apiKeyMod.generateApiKey();
  const otherKey = apiKeyMod.generateApiKey();

  const validJobId = crypto.randomUUID();
  const ownerUserId = crypto.randomUUID();
  const otherUserId = crypto.randomUUID();

  prisma.apiKey = {
    findUnique: async ({ where }) => {
      if (where.keyHash === ownerKey.keyHash) {
        return { id: "k1", userId: ownerUserId, isActive: true, expiresAt: null, scopes: ["generate:read"] };
      }
      if (where.keyHash === otherKey.keyHash) {
        return { id: "k2", userId: otherUserId, isActive: true, expiresAt: null, scopes: ["generate:read"] };
      }
      return null;
    },
    update: async () => ({}),
  };

  let capturedTake = null;
  prisma.generationJob = {
    findUnique: async ({ where, include }) => {
      capturedTake = include?.events?.take ?? null;
      if (where.id !== validJobId) return null;
      return {
        id: validJobId,
        userId: ownerUserId,
        threadId: "th_api_test",
        topic: "API Telemetry",
        contentType: "TUTORIAL",
        targetAudience: "Intermediate",
        tone: "DIDACTIC",
        targetWordCount: 2000,
        primaryLanguage: "TypeScript",
        frameworks: ["Next.js"],
        status: "WRITING",
        progress: 91,
        revisionCount: 1,
        errorMessage: null,
        startedAt: new Date("2026-11-30T09:00:00Z"),
        completedAt: null,
        createdAt: new Date("2026-11-30T08:59:00Z"),
        updatedAt: new Date("2026-11-30T09:01:00Z"),
        article: null,
        events: [
          {
            id: crypto.randomUUID(),
            agentName: "writer",
            eventType: "NODE_STARTED",
            stateSnapshot: { stage: "WRITING", progress: 91, revisionCount: 1 },
            createdAt: new Date("2026-11-30T09:01:00Z"),
          },
        ],
      };
    },
  };

  try {
    // Unauthenticated -> 401
    const unauthReq = new NextRequest(`http://localhost:3000/api/v1/jobs/${validJobId}`);
    const unauthRes = await jobIdRouteMod.GET(unauthReq, { params: Promise.resolve({ id: validJobId }) });
    assert.strictEqual(unauthRes.status, 401);

    // Malformed UUID -> 400
    const badIdReq = new NextRequest("http://localhost:3000/api/v1/jobs/not-a-valid-uuid", {
      headers: { authorization: `Bearer ${ownerKey.plaintextKey}` },
    });
    const badIdRes = await jobIdRouteMod.GET(badIdReq, {
      params: Promise.resolve({ id: "not-a-valid-uuid" }),
    });
    assert.strictEqual(badIdRes.status, 400);
    const badIdJson = await badIdRes.json();
    assert.strictEqual(badIdJson.error.code, "INVALID_JOB_ID");

    // Non-owner -> 403
    const otherReq = new NextRequest(`http://localhost:3000/api/v1/jobs/${validJobId}`, {
      headers: { authorization: `Bearer ${otherKey.plaintextKey}` },
    });
    const otherRes = await jobIdRouteMod.GET(otherReq, { params: Promise.resolve({ id: validJobId }) });
    assert.strictEqual(otherRes.status, 403);

    // Owner -> 200 with up to 50 events & updatedAt
    const ownerReq = new NextRequest(`http://localhost:3000/api/v1/jobs/${validJobId}`, {
      headers: { authorization: `Bearer ${ownerKey.plaintextKey}` },
    });
    const ownerRes = await jobIdRouteMod.GET(ownerReq, { params: Promise.resolve({ id: validJobId }) });
    assert.strictEqual(ownerRes.status, 200);
    const ownerJson = await ownerRes.json();
    assert.strictEqual(ownerJson.success, true);
    assert.strictEqual(ownerJson.data.progress, 91);
    assert.strictEqual(ownerJson.data.revisionCount, 1);
    assert.ok(ownerJson.data.updatedAt);
    assert.ok(capturedTake >= 50, "API should fetch enough events (>= 50) for multi-revision loops");
  } finally {
    prisma.apiKey = origApiKey;
    prisma.generationJob = origJob;
  }
});

test("13. Dashboard derivation handles active, revision-loop reset, completed, and failed jobs", () => {
  // Active revision loop: writer re-running in rev 1 must reset code_validator & reviewer to Pending
  const revActive = progressMod.derivePipelineAgentStates({
    status: "WRITING",
    revisionCount: 1,
    events: [
      { agentName: "researcher", eventType: "NODE_COMPLETED", durationMs: 200, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:01Z" },
      { agentName: "planner", eventType: "NODE_COMPLETED", durationMs: 300, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:02Z" },
      { agentName: "writer", eventType: "NODE_COMPLETED", durationMs: 400, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:03Z" },
      { agentName: "code_validator", eventType: "NODE_COMPLETED", durationMs: 12, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:04Z" },
      { agentName: "reviewer", eventType: "NODE_COMPLETED", durationMs: 250, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:05Z" },
      { agentName: "revision_counter", eventType: "NODE_COMPLETED", durationMs: 2, stateSnapshot: { revisionCount: 1 }, createdAt: "2026-11-30T09:00:06Z" },
      { agentName: "writer", eventType: "NODE_STARTED", stateSnapshot: { revisionCount: 1 }, createdAt: "2026-11-30T09:00:07Z" },
    ],
  });

  assert.strictEqual(revActive.agents.length, 5, "revision_counter must never appear as a 6th agent card");
  assert.strictEqual(revActive.agents.find((a) => a.key === "researcher").status, "Completed");
  assert.strictEqual(revActive.agents.find((a) => a.key === "planner").status, "Completed");
  assert.strictEqual(revActive.agents.find((a) => a.key === "writer").status, "Running");
  assert.strictEqual(revActive.agents.find((a) => a.key === "code_validator").status, "Pending");
  assert.strictEqual(revActive.agents.find((a) => a.key === "reviewer").status, "Pending");
  assert.strictEqual(revActive.activeAgentName, "Content Writer");

  // Failed in revision 1 inside code_validator
  const failedState = progressMod.derivePipelineAgentStates({
    status: "FAILED",
    revisionCount: 1,
    errorMessage: "AST syntax check exploded",
    events: [
      { agentName: "researcher", eventType: "NODE_COMPLETED", durationMs: 200, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:01Z" },
      { agentName: "planner", eventType: "NODE_COMPLETED", durationMs: 300, stateSnapshot: { revisionCount: 0 }, createdAt: "2026-11-30T09:00:02Z" },
      { agentName: "writer", eventType: "NODE_COMPLETED", durationMs: 400, stateSnapshot: { revisionCount: 1 }, createdAt: "2026-11-30T09:00:07Z" },
      { agentName: "code_validator", eventType: "NODE_FAILED", errorMessage: "AST syntax check exploded", stateSnapshot: { revisionCount: 1 }, createdAt: "2026-11-30T09:00:08Z" },
      { agentName: "supervisor", eventType: "NODE_FAILED", errorMessage: "AST syntax check exploded", stateSnapshot: { stage: "WORKFLOW_FAILED" }, createdAt: "2026-11-30T09:00:09Z" },
    ],
  });

  assert.strictEqual(failedState.failedAgentKey, "code_validator");
  assert.strictEqual(failedState.failedAgentName, "AST Code Validator");
  assert.strictEqual(failedState.agents.find((a) => a.key === "writer").status, "Completed");
  assert.strictEqual(failedState.agents.find((a) => a.key === "code_validator").status, "Failed");
  assert.strictEqual(failedState.agents.find((a) => a.key === "reviewer").status, "Pending");

  // Completed job
  const completedState = progressMod.derivePipelineAgentStates({
    status: "COMPLETED",
    revisionCount: 1,
    events: [],
  });
  assert.ok(completedState.agents.every((a) => a.status === "Completed"));
});

test("PostgreSQL End-to-End Integration: LangGraph pipeline + real Postgres telemetry + GET /api/v1/jobs/[id] + dashboard derivation", async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (err) {
    console.log("Database unreachable, skipping live PostgreSQL integration test:", err.message);
    return;
  }

  const userId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const threadId = `th_pg_tele_${crypto.randomBytes(6).toString("hex")}`;
  const generatedKey = apiKeyMod.generateApiKey();

  await prisma.user.create({
    data: { id: userId, email: `tele-pg-${Date.now()}@example.com` },
  });

  try {
    await prisma.apiKey.create({
      data: {
        userId,
        name: "Telemetry Integration Key",
        keyPrefix: generatedKey.keyPrefix,
        keyHash: generatedKey.keyHash,
        scopes: ["generate:read"],
      },
    });

    await prisma.generationJob.create({
      data: {
        id: jobId,
        userId,
        threadId,
        topic: "End-to-End Telemetry Integration",
        contentType: "TUTORIAL",
        status: "RESEARCHING",
        progress: progressMod.INITIAL_JOB_PROGRESS,
        startedAt: new Date(),
      },
    });

    await telemetryMod.recordSupervisorStart(jobId);

    const graph = await graphMod.createDevScribeAgentGraph({
      checkpointer: new MemorySaver(),
      telemetryDb: prisma,
      nodes: {
        researcher: async () => ({
          research: { findings: "Real Postgres integration telemetry verification.", libraries: [], sources: [] },
          status: "PLANNING",
        }),
        planner: async () => ({
          outline: { title: "Postgres Telemetry", summary: "Summary", targetAudience: "Intermediate", sections: [] },
          status: "WRITING",
        }),
        writer: async () => ({
          draftMarkdown: `# Telemetry Guide\n\n${"Valid content block. ".repeat(10)}`,
          status: "VALIDATING_CODE",
        }),
        code_validator: async () => ({
          codeValidation: { allValid: true, blocksValidated: 0, blocks: [], syntaxErrors: [] },
          status: "VALIDATING_CODE",
        }),
        reviewer: async () => ({
          qualityReport: {
            score: 92,
            technicalAccuracyScore: 28,
            codeCompletenessScore: 28,
            pedagogicalStructureScore: 18,
            formattingAndSeoScore: 18,
            critique: "Approved for publication.",
            revisionRequired: false,
          },
          status: "REVIEWING",
        }),
      },
    });

    const finalState = await graph.invoke(
      {
        jobId,
        threadId,
        userId,
        topic: "End-to-End Telemetry Integration",
        contentType: "TUTORIAL",
        targetAudience: "Intermediate",
        tone: "DIDACTIC",
        targetWordCount: 1800,
        primaryLanguage: "TypeScript",
        frameworks: ["Next.js"],
        additionalGuidelines: null,
        revisionCount: 0,
        status: "RESEARCHING",
      },
      { configurable: { thread_id: threadId } }
    );

    // Pre-persistence job in PostgreSQL must be REVIEWING at 90% with revisionCount = 0
    const prePersistJob = await prisma.generationJob.findUnique({ where: { id: jobId } });
    assert.strictEqual(prePersistJob.status, "REVIEWING");
    assert.strictEqual(prePersistJob.revisionCount, 0);
    assert.strictEqual(prePersistJob.progress, 90);

    // Persist completed article atomically -> progress reaches 100%
    const persisted = await workflowMod.persistCompletedJobArticle(prePersistJob, finalState);
    assert.strictEqual(persisted.terminalStatus, "COMPLETED");

    // Fetch through actual GET /api/v1/jobs/[id] route with real API key auth
    const apiReq = new NextRequest(`http://localhost:3000/api/v1/jobs/${jobId}`, {
      headers: { authorization: `Bearer ${generatedKey.plaintextKey}` },
    });
    const apiRes = await jobIdRouteMod.GET(apiReq, { params: Promise.resolve({ id: jobId }) });
    assert.strictEqual(apiRes.status, 200);
    const apiBody = await apiRes.json();

    assert.strictEqual(apiBody.data.status, "COMPLETED");
    assert.strictEqual(apiBody.data.progress, 100);
    assert.strictEqual(apiBody.data.revisionCount, 0);
    assert.ok(apiBody.data.article, "Completed job response must include persisted article");
    assert.ok(apiBody.data.events.length >= 11, "Supervisor + all 5 agent NODE_STARTED/NODE_COMPLETED events must be returned");

    const derived = progressMod.derivePipelineAgentStates({
      status: apiBody.data.status,
      revisionCount: apiBody.data.revisionCount,
      errorMessage: apiBody.data.errorMessage,
      events: apiBody.data.events,
    });
    assert.strictEqual(derived.effectiveRevisionCount, 0);
    assert.ok(derived.agents.every((a) => a.status === "Completed"));
  } finally {
    await prisma.outboxEvent.deleteMany({ where: { aggregateId: jobId } }).catch(() => {});
    await prisma.generationJob.delete({ where: { id: jobId } }).catch(() => {});
    await prisma.user.delete({ where: { id: userId } }).catch(() => {});
  }
});
