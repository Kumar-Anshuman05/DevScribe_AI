const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

let authValidation;
let profileService;
let workflowMod;
let outboxDispatcherMod;
let jobIdRouteMod;
let articleIdRouteMod;
let prisma;
let apiKeyMod;
let NextRequest;

test.before(async () => {
  authValidation = await import("@/lib/auth/authValidation");
  profileService = await import("@/lib/profile/profileService");
  workflowMod = await import("@/lib/inngest/functions/generationWorkflow");
  outboxDispatcherMod = await import("@/lib/outbox/inngestDispatcher");
  jobIdRouteMod = await import("@/app/api/v1/jobs/[id]/route");
  articleIdRouteMod = await import("@/app/api/v1/articles/[id]/route");
  apiKeyMod = await import("@/lib/auth/apiKey");

  const prismaImport = await import("@/lib/prisma");
  prisma = prismaImport.default || prismaImport;

  const nextServer = await import("next/server.js");
  NextRequest = nextServer.NextRequest;
});

test("Auth validation helpers validate login, signup, open redirects, and auth errors", () => {
  assert.strictEqual(authValidation.validateLoginInput({ email: "", password: "secret" }), "Please enter your email address.");
  assert.strictEqual(authValidation.validateLoginInput({ email: "bad-email", password: "secret" }), "Please enter a valid email address.");
  assert.strictEqual(authValidation.validateLoginInput({ email: "dev@example.com", password: "" }), "Please enter your password.");
  assert.strictEqual(authValidation.validateLoginInput({ email: "dev@example.com", password: "password123" }), null);

  assert.strictEqual(
    authValidation.validateSignupInput({
      fullName: "A",
      email: "dev@example.com",
      password: "password123",
      confirmPassword: "password123",
    }),
    "Full name must be at least 2 characters."
  );
  assert.strictEqual(
    authValidation.validateSignupInput({
      fullName: "Kumar Anshuman",
      email: "dev@example.com",
      password: "password123",
      confirmPassword: "different123",
    }),
    "Passwords do not match."
  );
  assert.strictEqual(
    authValidation.validateSignupInput({
      fullName: "Kumar Anshuman",
      email: "dev@example.com",
      password: "password123",
      confirmPassword: "password123",
    }),
    null
  );

  // Open-redirect hardening
  assert.strictEqual(authValidation.sanitizeRedirectPath("https://evil.example/phish"), "/dashboard");
  assert.strictEqual(authValidation.sanitizeRedirectPath("//evil.example"), "/dashboard");
  assert.strictEqual(authValidation.sanitizeRedirectPath("/dashboard/jobs/123"), "/dashboard/jobs/123");

  // Friendly error formatting
  assert.match(authValidation.formatAuthErrorMessage("Invalid login credentials"), /Invalid email or password/);
});

test("Profile service computes user-scoped stats, preserves saved names, enforces validation, and omits sensitive fields", async () => {
  const userAId = crypto.randomUUID();
  const userBId = crypto.randomUUID();
  const createdAt = new Date("2026-10-01T10:00:00Z");

  const users = new Map([
    [
      userAId,
      {
        id: userAId,
        email: "usera@example.com",
        name: "Custom Saved Name",
        createdAt,
      },
    ],
  ]);

  const jobs = [
    { id: crypto.randomUUID(), userId: userAId, status: "COMPLETED" },
    { id: crypto.randomUUID(), userId: userAId, status: "COMPLETED_WITH_WARNINGS" },
    { id: crypto.randomUUID(), userId: userAId, status: "WRITING" },
    { id: crypto.randomUUID(), userId: userAId, status: "QUEUED" },
    { id: crypto.randomUUID(), userId: userAId, status: "FAILED" },
    // User B jobs MUST NEVER count toward User A profile stats
    { id: crypto.randomUUID(), userId: userBId, status: "COMPLETED" },
    { id: crypto.randomUUID(), userId: userBId, status: "RESEARCHING" },
  ];

  const mockDb = {
    user: {
      findUnique: async ({ where }) => users.get(where.id) || null,
      create: async ({ data }) => {
        const rec = { ...data, createdAt };
        users.set(rec.id, rec);
        return rec;
      },
      update: async ({ where, data }) => {
        const existing = users.get(where.id);
        const updated = { ...existing, ...data };
        users.set(where.id, updated);
        return updated;
      },
    },
    generationJob: {
      count: async ({ where }) => {
        return jobs.filter((job) => {
          if (job.userId !== where.userId) return false;
          if (!where.status) return true;
          if (where.status.in) return where.status.in.includes(job.status);
          return job.status === where.status;
        }).length;
      },
    },
  };

  // Sync must NOT clobber Custom Saved Name with metadata name
  const loadedProfile = await profileService.getAuthenticatedProfile(
    {
      id: userAId,
      email: "usera@example.com",
      created_at: createdAt.toISOString(),
      user_metadata: { full_name: "Old Metadata Name" },
    },
    mockDb
  );

  assert.strictEqual(loadedProfile.displayName, "Custom Saved Name");
  assert.strictEqual(loadedProfile.initials, "CN");
  assert.strictEqual(loadedProfile.email, "usera@example.com");
  assert.deepStrictEqual(loadedProfile.stats, {
    totalJobs: 5,
    completedJobs: 2,
    processingJobs: 2,
  });

  // Sensitive/internal fields MUST NOT be exposed in profile payload
  assert.strictEqual("id" in loadedProfile, false);
  assert.strictEqual("userId" in loadedProfile, false);
  assert.strictEqual("apiKeys" in loadedProfile, false);

  // Invalid display name rejected cleanly
  await assert.rejects(
    () =>
      profileService.updateAuthenticatedProfileName({
        authUser: { id: userAId, email: "usera@example.com" },
        rawBody: { name: " " },
        db: mockDb,
      }),
    (err) => err instanceof profileService.ProfileValidationError
  );

  // Attempting to spoof another userId in PATCH body is ignored; only User A is updated
  let syncedMetadataName = null;
  const updatedProfile = await profileService.updateAuthenticatedProfileName({
    authUser: { id: userAId, email: "usera@example.com", created_at: createdAt.toISOString() },
    rawBody: { name: "  Kumar Anshuman  ", userId: userBId, id: userBId },
    db: mockDb,
    updateAuthMetadata: async (nextName) => {
      syncedMetadataName = nextName;
    },
  });

  assert.strictEqual(updatedProfile.displayName, "Kumar Anshuman");
  assert.strictEqual(updatedProfile.initials, "KA");
  assert.strictEqual(syncedMetadataName, "Kumar Anshuman");
  assert.strictEqual(users.get(userAId).name, "Kumar Anshuman");
  assert.strictEqual(users.has(userBId), false);
});

test("Profile API routes reject unauthenticated requests with 401", async () => {
  const profileRoute = await import("@/app/api/v1/profile/route");
  const getRes = await profileRoute.GET();
  assert.strictEqual(getRes.status, 401);

  const patchRes = await profileRoute.PATCH(
    new NextRequest("http://localhost:3000/api/v1/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Unauthorized Update" }),
    })
  );
  assert.strictEqual(patchRes.status, 401);
});

test("Background generation survives User A sign-out and User B cannot access User A jobs or articles", async () => {
  const userAId = crypto.randomUUID();
  const userBId = crypto.randomUUID();
  const keyA = apiKeyMod.generateApiKey();
  const keyB = apiKeyMod.generateApiKey();
  const jobId = crypto.randomUUID();
  const outboxId = crypto.randomUUID();

  const store = {
    jobs: new Map([
      [
        jobId,
        {
          id: jobId,
          userId: userAId,
          apiKeyId: "key_a",
          threadId: `th_${jobId.slice(0, 8)}`,
          topic: "Durable Execution with Inngest and PostgreSQL",
          contentType: "TUTORIAL",
          targetAudience: "Intermediate",
          tone: "DIDACTIC",
          targetWordCount: 2500,
          primaryLanguage: "TypeScript",
          frameworks: ["Inngest", "Prisma"],
          additionalGuidelines: null,
          status: "QUEUED",
          progress: 0,
          revisionCount: 0,
          errorMessage: null,
          startedAt: null,
          completedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    ]),
    articles: new Map(),
    outbox: new Map([
      [
        outboxId,
        {
          id: outboxId,
          aggregateType: "GenerationJob",
          aggregateId: jobId,
          eventType: "job.created",
          payload: { jobId, userId: userAId },
          status: "PENDING",
          retryCount: 0,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          dispatchedAt: null,
          errorMessage: null,
          createdAt: new Date(),
        },
      ],
    ]),
    events: [],
    dispatchedToInngest: [],
  };

  const prevTransaction = prisma.$transaction;
  const prevGenerationJob = prisma.generationJob;
  const prevArticle = prisma.article;
  const prevApiKey = prisma.apiKey;

  const mockTx = {
    generationJob: {
      updateMany: async ({ where, data }) => {
        const job = store.jobs.get(where.id);
        if (!job) return { count: 0 };
        const excluded = where.status?.notIn || [];
        if (excluded.includes(job.status)) return { count: 0 };
        Object.assign(job, data, { updatedAt: new Date() });
        return { count: 1 };
      },
    },
    article: {
      findUnique: async ({ where }) => {
        for (const article of store.articles.values()) {
          if (where.jobId && article.jobId === where.jobId) return article;
          if (where.id && article.id === where.id) return article;
        }
        return null;
      },
      create: async ({ data }) => {
        const created = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.articles.set(created.id, created);
        return created;
      },
    },
    outboxEvent: {
      findFirst: async ({ where }) => {
        for (const evt of store.outbox.values()) {
          if (evt.aggregateId === where.aggregateId && evt.eventType === where.eventType) {
            return evt;
          }
        }
        return null;
      },
      create: async ({ data }) => {
        const evt = {
          id: crypto.randomUUID(),
          retryCount: 0,
          lockedAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          dispatchedAt: null,
          errorMessage: null,
          createdAt: new Date(),
          ...data,
        };
        store.outbox.set(evt.id, evt);
        return evt;
      },
    },
  };

  prisma.$transaction = async (fn) => fn(mockTx);
  prisma.generationJob = {
    findUnique: async ({ where, include }) => {
      const job = store.jobs.get(where.id);
      if (!job) return null;
      const article = include?.article
        ? Array.from(store.articles.values()).find((a) => a.jobId === job.id) || null
        : undefined;
      return {
        ...job,
        ...(include?.article ? { article } : {}),
        ...(include?.events ? { events: store.events } : {}),
      };
    },
  };
  prisma.article = {
    findFirst: async ({ where }) => {
      for (const article of store.articles.values()) {
        const idMatches = where.id ? article.id === where.id : article.slug === where.slug;
        if (idMatches && article.userId === where.userId) {
          return { ...article, job: store.jobs.get(article.jobId) || null };
        }
      }
      return null;
    },
  };
  prisma.apiKey = {
    findUnique: async ({ where }) => {
      if (where.keyHash === keyA.keyHash) {
        return {
          id: "key_a",
          userId: userAId,
          isActive: true,
          expiresAt: null,
          scopes: ["generate:read", "articles:read"],
        };
      }
      if (where.keyHash === keyB.keyHash) {
        return {
          id: "key_b",
          userId: userBId,
          isActive: true,
          expiresAt: null,
          scopes: ["generate:read", "articles:read"],
        };
      }
      return null;
    },
    update: async () => ({}),
  };

  try {
    // 1. User A signs out while job is still QUEUED -> job & outbox remain intact (NOT cancelled/deleted)
    let sessionSignedOut = false;
    await authValidation.performClientSignOut({
      signOut: async () => ({ error: null }),
      onSuccess: () => {
        sessionSignedOut = true;
      },
    });
    assert.strictEqual(sessionSignedOut, true);
    assert.strictEqual(store.jobs.get(jobId).status, "QUEUED");

    // 2. Outbox dispatcher hands job.created to Inngest independently of user session
    const workerDb = {
      $queryRaw: async (strings) => {
        const sqlText = Array.isArray(strings) ? strings.join(" ") : String(strings);
        // failExhaustedExpiredOutboxEvents queries retryCount >= MAX_ATTEMPTS
        if (sqlText.includes("retryCount") && sqlText.includes(">=")) {
          return [];
        }
        const pending = Array.from(store.outbox.values()).filter(
          (evt) => evt.eventType === "job.created" && evt.status === "PENDING"
        );
        if (pending.length === 0) return [];
        const claimed = pending[0];
        claimed.status = "PROCESSING";
        claimed.retryCount += 1;
        claimed.lockedBy = "worker-test";
        return [claimed];
      },
      $executeRaw: async () => {
        const claimed = store.outbox.get(outboxId);
        if (claimed && claimed.status === "PROCESSING") {
          claimed.status = "DISPATCHED";
          claimed.dispatchedAt = new Date();
          return 1;
        }
        return 0;
      },
      outboxEvent: { findFirst: async () => store.outbox.get(outboxId) || null },
      generationJob: { updateMany: mockTx.generationJob.updateMany },
      generationEvent: { create: async () => ({}) },
    };

    const dispatchedCount = await outboxDispatcherMod.processPendingInngestEvents("worker-test", {
      aggregateId: jobId,
      deps: {
        db: workerDb,
        sendEvent: async (evt) => {
          store.dispatchedToInngest.push(evt);
        },
        markJobFailed: async () => {},
      },
    });
    assert.strictEqual(dispatchedCount, 1);
    assert.strictEqual(store.dispatchedToInngest[0].name, "devscribe/job.created");

    // 3. Server-side Inngest workflow finishes and persists article while user is signed out
    const jobRecord = store.jobs.get(jobId);
    const completion = await workflowMod.persistCompletedJobArticle(jobRecord, {
      draftMarkdown: "# Durable Workflows\n\n```ts\nexport const ok = true;\n```",
      qualityReport: { score: 92, critique: "Strong architecture." },
      outline: {
        title: "Durable Workflows with Inngest",
        summary: "How durable execution survives client disconnects.",
      },
      research: { sources: [{ title: "Inngest Docs", url: "https://www.inngest.com/docs" }] },
      revisionCount: 0,
    });
    assert.strictEqual(completion.persisted, true);
    assert.strictEqual(completion.terminalStatus, "COMPLETED");

    // 4. User A signs back in and retrieves completed job & article
    const userAJobRes = await jobIdRouteMod.GET(
      new NextRequest(`http://localhost:3000/api/v1/jobs/${jobId}`, {
        headers: { authorization: `Bearer ${keyA.plaintextKey}` },
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    assert.strictEqual(userAJobRes.status, 200);
    const userAJobJson = await userAJobRes.json();
    assert.strictEqual(userAJobJson.data.status, "COMPLETED");
    assert.strictEqual(userAJobJson.data.progress, 100);
    assert.ok(userAJobJson.data.article?.id);

    const articleId = userAJobJson.data.article.id;
    const userAArticleRes = await articleIdRouteMod.GET(
      new NextRequest(`http://localhost:3000/api/v1/articles/${articleId}`, {
        headers: { authorization: `Bearer ${keyA.plaintextKey}` },
      }),
      { params: Promise.resolve({ id: articleId }) }
    );
    assert.strictEqual(userAArticleRes.status, 200);
    const userAArticleJson = await userAArticleRes.json();
    assert.strictEqual(userAArticleJson.data.title, "Durable Workflows with Inngest");

    // 5. User B attempts to access User A's job and article -> strictly denied
    const userBJobRes = await jobIdRouteMod.GET(
      new NextRequest(`http://localhost:3000/api/v1/jobs/${jobId}`, {
        headers: { authorization: `Bearer ${keyB.plaintextKey}` },
      }),
      { params: Promise.resolve({ id: jobId }) }
    );
    assert.strictEqual(userBJobRes.status, 403);

    const userBArticleRes = await articleIdRouteMod.GET(
      new NextRequest(`http://localhost:3000/api/v1/articles/${articleId}`, {
        headers: { authorization: `Bearer ${keyB.plaintextKey}` },
      }),
      { params: Promise.resolve({ id: articleId }) }
    );
    assert.strictEqual(userBArticleRes.status, 404);
  } finally {
    prisma.$transaction = prevTransaction;
    prisma.generationJob = prevGenerationJob;
    prisma.article = prevArticle;
    prisma.apiKey = prevApiKey;
  }
});
