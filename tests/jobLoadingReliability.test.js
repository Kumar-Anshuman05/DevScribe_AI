const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

let jobPollingMod;
let jobsRouteMod;
let NextRequest;
let prisma;
let apiKeyMod;
let inngestMod;

test.before(async () => {
  jobPollingMod = await import("@/lib/jobs/jobPolling");
  jobsRouteMod = await import("@/app/api/v1/jobs/route");
  const nextServer = await import("next/server.js");
  NextRequest = nextServer.NextRequest;
  const prismaImport = await import("@/lib/prisma");
  prisma = prismaImport.default || prismaImport;
  apiKeyMod = await import("@/lib/auth/apiKey");
  inngestMod = await import("@/lib/inngest/client");
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createManualTimerHarness() {
  let nextId = 1;
  const scheduled = [];
  return {
    scheduled,
    scheduleTimeout: (fn, ms) => {
      const id = nextId++;
      scheduled.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearScheduledTimeout: (handle) => {
      const entry = scheduled.find((s) => s.id === handle);
      if (entry) entry.cleared = true;
    },
    runNext: async () => {
      const next = scheduled.find((s) => !s.cleared && !s.ran);
      if (!next) return null;
      next.ran = true;
      await next.fn();
      // Allow scheduled async load() microtasks with mock fetchers to settle
      await new Promise((resolve) => setTimeout(resolve, 0));
      return next.ms;
    },
  };
}

test("1. Transient initial 404 recovers within bounded 1s/2s/3s/5s grace window while staying in loading state", async () => {
  const jobId = crypto.randomUUID();
  const states = [];
  const timers = createManualTimerHarness();
  let calls = 0;

  const controller = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: (s) => states.push(s),
    fetcher: async () => {
      calls += 1;
      if (calls <= 2) {
        return jsonResponse({ success: false, error: { code: "NOT_FOUND", message: `Job ${jobId} not found.` } }, 404);
      }
      return jsonResponse({
        success: true,
        data: { id: jobId, status: "PLANNING", progress: 25, revisionCount: 0, events: [] },
      });
    },
  });

  await controller.load();
  assert.strictEqual(calls, 1);
  assert.strictEqual(controller.getState().loading, true, "Must remain loading during initial 404 grace retry");
  assert.strictEqual(controller.getState().error, null);
  assert.strictEqual(controller.getState().initialRetryAttempt, 1);

  const delay1 = await timers.runNext();
  assert.strictEqual(delay1, 1000);
  assert.strictEqual(calls, 2);
  assert.strictEqual(controller.getState().loading, true);
  assert.strictEqual(controller.getState().initialRetryAttempt, 2);

  const delay2 = await timers.runNext();
  assert.strictEqual(delay2, 2000);
  assert.strictEqual(calls, 3);
  assert.strictEqual(controller.getState().loading, false);
  assert.strictEqual(controller.getState().job.id, jobId);
  assert.strictEqual(controller.getState().job.status, "PLANNING");
  assert.strictEqual(controller.getState().error, null);

  controller.dispose();
});

test("2. Genuine missing job stops cleanly after bounded 1s, 2s, 3s, 5s retries and allows manual Retry", async () => {
  const jobId = crypto.randomUUID();
  const timers = createManualTimerHarness();
  let calls = 0;
  let shouldSucceedOnManual = false;

  const controller = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: () => {},
    fetcher: async () => {
      calls += 1;
      if (shouldSucceedOnManual) {
        return jsonResponse({
          success: true,
          data: { id: jobId, status: "RESEARCHING", progress: 15, revisionCount: 0, events: [] },
        });
      }
      return jsonResponse({ success: false, error: { code: "NOT_FOUND", message: `Job ${jobId} not found.` } }, 404);
    },
  });

  await controller.load();
  const observedDelays = [];
  for (let i = 0; i < 4; i++) {
    const d = await timers.runNext();
    if (d !== null) observedDelays.push(d);
  }

  assert.deepStrictEqual(observedDelays, [1000, 2000, 3000, 5000]);
  assert.strictEqual(calls, 5, "Initial attempt + 4 grace retries");
  assert.strictEqual(await timers.runNext(), null, "Must not schedule infinite retries after grace window");
  assert.strictEqual(controller.getState().loading, false);
  assert.strictEqual(controller.getState().errorStatus, 404);
  assert.strictEqual(controller.getState().stopPolling, true);

  // Manual Retry resets state and succeeds cleanly
  shouldSucceedOnManual = true;
  await controller.load({ manual: true });
  assert.strictEqual(calls, 6);
  assert.strictEqual(controller.getState().job.id, jobId);
  assert.strictEqual(controller.getState().error, null);
  assert.strictEqual(controller.getState().stopPolling, false);

  controller.dispose();
});

test("3. 401, 403, and 400 fail immediately without automatic retries", async () => {
  for (const statusCode of [400, 401, 403]) {
    const timers = createManualTimerHarness();
    let calls = 0;
    const controller = new jobPollingMod.JobTelemetryController(crypto.randomUUID(), {
      scheduleTimeout: timers.scheduleTimeout,
      clearScheduledTimeout: timers.clearScheduledTimeout,
      onStateChange: () => {},
      fetcher: async () => {
        calls += 1;
        return jsonResponse({ success: false, error: { message: `HTTP ${statusCode}` } }, statusCode);
      },
    });

    await controller.load();
    assert.strictEqual(calls, 1, `HTTP ${statusCode} must not retry`);
    assert.strictEqual(timers.scheduled.length, 0);
    assert.strictEqual(controller.getState().loading, false);
    assert.strictEqual(controller.getState().errorStatus, statusCode);
    assert.strictEqual(controller.getState().stopPolling, true);

    controller.dispose();
  }
});

test("4. Temporary 500 and network errors preserve an already-loaded job without clearing it", async () => {
  const jobId = crypto.randomUUID();
  const timers = createManualTimerHarness();
  let phase = "ok1";

  const controller = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: () => {},
    fetcher: async () => {
      if (phase === "ok1") {
        return jsonResponse({
          success: true,
          data: { id: jobId, status: "WRITING", progress: 40, revisionCount: 0, events: [] },
        });
      }
      if (phase === "err500") {
        return jsonResponse({ success: false, error: { message: "Temporary gateway 500" } }, 500);
      }
      if (phase === "neterr") {
        throw new Error("ECONNRESET");
      }
      return jsonResponse({
        success: true,
        data: { id: jobId, status: "COMPLETED", progress: 100, revisionCount: 0, events: [] },
      });
    },
  });

  await controller.load();
  assert.strictEqual(controller.getState().job.status, "WRITING");

  phase = "err500";
  await controller.load();
  assert.strictEqual(controller.getState().job.status, "WRITING", "500 must preserve existing loaded job");
  assert.strictEqual(controller.getState().job.progress, 40);
  assert.ok(controller.getState().pollWarning.includes("Temporary gateway 500"));
  assert.strictEqual(controller.getState().stopPolling, false);

  phase = "neterr";
  await controller.load();
  assert.strictEqual(controller.getState().job.status, "WRITING", "Network error must preserve existing loaded job");
  assert.ok(controller.getState().pollWarning.includes("ECONNRESET"));

  phase = "completed";
  await controller.load();
  assert.strictEqual(controller.getState().job.status, "COMPLETED");
  assert.strictEqual(controller.getState().pollWarning, null);
  assert.strictEqual(controller.getState().stopPolling, true);

  controller.dispose();
});

test("5. Overlapping polling requests skip duplicates & stale aborted/late responses never corrupt loading or newer state", async () => {
  const jobId = crypto.randomUUID();
  const timers = createManualTimerHarness();
  let fetchCalls = 0;
  let resolveFirst;
  let resolveSecond;

  const controller = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: () => {},
    fetcher: (_url, init) => {
      fetchCalls += 1;
      const callNum = fetchCalls;
      return new Promise((resolve, reject) => {
        if (callNum === 1) {
          resolveFirst = resolve;
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        } else {
          resolveSecond = resolve;
        }
      });
    },
  });

  // Start initial fetch
  const p1 = controller.load();
  // Background poll while p1 is still in flight MUST be skipped (no overlapping request, no AbortError flash!)
  await controller.load();
  assert.strictEqual(fetchCalls, 1, "Overlapping automatic poll while in-flight must be skipped");
  assert.strictEqual(controller.getState().loading, true);

  // Force manual refresh while p1 is pending -> aborts p1 and starts p2
  const p2 = controller.load({ manual: true });
  assert.strictEqual(fetchCalls, 2);
  await p1;

  // Aborting p1 must NOT drop loading=false or show "Job not found" while p2 is running!
  assert.strictEqual(controller.getState().loading, true);
  assert.strictEqual(controller.getState().error, null);

  // Even if p2 completes, stale responses never overwrite newer state
  resolveSecond(
    jsonResponse({
      success: true,
      data: { id: jobId, status: "REVIEWING", progress: 75, revisionCount: 0, events: [] },
    })
  );
  await p2;
  assert.strictEqual(controller.getState().loading, false);
  assert.strictEqual(controller.getState().job.status, "REVIEWING");
  assert.strictEqual(controller.getState().job.progress, 75);

  controller.dispose();
});

test("6 & 7. Idempotency replay preserves original jobId & dispatch failure retry creates no duplicate jobs", async () => {
  const origApiKey = prisma.apiKey;
  const origExecuteRaw = prisma.$executeRaw;
  const origQueryRaw = prisma.$queryRaw;
  const origTransaction = prisma.$transaction;
  const origIdempotencyRecord = prisma.idempotencyRecord;
  const origOutboxEvent = prisma.outboxEvent;
  const origGenerationJob = prisma.generationJob;
  const origGenerationEvent = prisma.generationEvent;
  const origInngestSend = inngestMod.inngest.send;

  const generatedKey = apiKeyMod.generateApiKey();
  const userId = crypto.randomUUID();

  const dbState = {
    idempotency: new Map(),
    jobs: [],
    outbox: [],
    inngestSends: [],
    failNextSend: true,
  };

  prisma.apiKey = {
    findUnique: async ({ where }) =>
      where.keyHash === generatedKey.keyHash
        ? { id: "key-1", userId, isActive: true, expiresAt: null, scopes: ["generate:write"] }
        : null,
    update: async () => ({}),
  };

  prisma.idempotencyRecord = {
    findUnique: async ({ where }) =>
      dbState.idempotency.get(`${where.userId_key.userId}:${where.userId_key.key}`) || null,
  };

  prisma.outboxEvent = {
    findFirst: async ({ where }) =>
      dbState.outbox.find(
        (o) => o.aggregateId === where.aggregateId && o.eventType === where.eventType
      ) || null,
  };

  prisma.generationJob = {
    updateMany: async () => ({ count: 0 }),
  };
  prisma.generationEvent = {
    create: async () => ({}),
  };

  prisma.$executeRaw = async (strings, ...values) => {
    const sql = strings.join("?");
    if (sql.includes("INSERT INTO idempotency_records")) {
      const [uId, key, requestHash, ownershipToken, leaseExpiresAt] = [
        values[0],
        values[1],
        values[2],
        values[3],
        values[4],
      ];
      const mapKey = `${uId}:${key}`;
      if (dbState.idempotency.has(mapKey)) {
        return 0;
      }
      dbState.idempotency.set(mapKey, {
        userId: uId,
        key,
        requestHash,
        ownershipToken,
        status: "IN_PROGRESS",
        leaseExpiresAt: new Date(Date.now() + 90_000),
        expiresAt: leaseExpiresAt,
        statusCode: null,
        responseBody: null,
      });
      return 1;
    }
    if (sql.includes("UPDATE outbox_events") && sql.includes("DISPATCHED")) {
      const id = values[0];
      const ev = dbState.outbox.find((o) => o.id === id);
      if (ev) {
        ev.status = "DISPATCHED";
        ev.lockedBy = null;
        ev.leaseExpiresAt = null;
      }
      return ev ? 1 : 0;
    }
    if (sql.includes("UPDATE outbox_events") && sql.includes("PENDING")) {
      const [errMsg, backoffSec, id] = [values[0], values[1], values[2]];
      const ev = dbState.outbox.find((o) => o.id === id);
      if (ev) {
        ev.status = "PENDING";
        ev.errorMessage = errMsg;
        ev.lockedBy = null;
        ev.leaseExpiresAt = new Date(Date.now() + backoffSec * 1000);
      }
      return ev ? 1 : 0;
    }
    return 0;
  };

  prisma.$queryRaw = async (strings, ...values) => {
    const sql = strings.join("?");
    if (sql.includes("SET \"status\" = 'FAILED'")) {
      return [];
    }
    if (sql.includes("UPDATE outbox_events") && sql.includes("PROCESSING")) {
      const workerId = values[1];
      const aggregateId = values[2];
      const ev = dbState.outbox.find(
        (o) =>
          o.aggregateId === aggregateId &&
          o.eventType === "job.created" &&
          o.status === "PENDING" &&
          o.retryCount < 5
      );
      if (!ev) return [];
      ev.status = "PROCESSING";
      ev.retryCount += 1;
      ev.lockedBy = workerId;
      ev.leaseExpiresAt = new Date(Date.now() + 30_000);
      return [{ ...ev }];
    }
    return [];
  };

  prisma.$transaction = async (cb) => {
    const tx = {
      generationJob: {
        create: async ({ data }) => {
          const job = { ...data, createdAt: new Date("2026-11-30T22:00:00Z") };
          dbState.jobs.push(job);
          return job;
        },
      },
      outboxEvent: {
        create: async ({ data }) => {
          const ev = { id: crypto.randomUUID(), retryCount: 0, ...data };
          dbState.outbox.push(ev);
          return ev;
        },
      },
      $executeRaw: async (strings, ...values) => {
        const sql = strings.join("?");
        if (sql.includes("UPDATE idempotency_records") && sql.includes("COMPLETED")) {
          const [statusCode, responseBodyJson, uId, key] = [values[0], values[1], values[2], values[3]];
          const rec = dbState.idempotency.get(`${uId}:${key}`);
          if (rec) {
            rec.status = "COMPLETED";
            rec.statusCode = statusCode;
            rec.responseBody = JSON.parse(responseBodyJson);
            return 1;
          }
        }
        return 0;
      },
    };
    return cb(tx);
  };

  inngestMod.inngest.send = async (evt) => {
    if (dbState.failNextSend) {
      throw new Error("Simulated transient Inngest outage");
    }
    dbState.inngestSends.push(evt);
    return { ids: [evt.id] };
  };

  try {
    const idempotencyKey = `idemp_retry_${crypto.randomUUID()}`;
    const body = {
      topic: "Reliable Job Dispatch Test",
      contentType: "TUTORIAL",
      targetAudience: "Intermediate",
      tone: "DIDACTIC",
      targetWordCount: 2000,
      primaryLanguage: "TypeScript",
      frameworks: ["Next.js"],
    };

    // Attempt 1: Inngest dispatch fails -> returns 503 with committed jobId (job IS persisted once)
    const req1 = new NextRequest("http://localhost:3000/api/v1/jobs", {
      method: "POST",
      headers: {
        authorization: `Bearer ${generatedKey.plaintextKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const res1 = await jobsRouteMod.POST(req1);
    assert.strictEqual(res1.status, 503);
    const json1 = await res1.json();
    const firstJobId = json1.error.details.jobId;
    assert.ok(firstJobId);
    assert.strictEqual(dbState.jobs.length, 1);

    // Attempt 2: Retry with SAME Idempotency-Key -> Inngest recovers -> returns 202 with IDENTICAL jobId & NO duplicate job
    dbState.failNextSend = false;
    const req2 = new NextRequest("http://localhost:3000/api/v1/jobs", {
      method: "POST",
      headers: {
        authorization: `Bearer ${generatedKey.plaintextKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const res2 = await jobsRouteMod.POST(req2);
    assert.strictEqual(res2.status, 202);
    assert.strictEqual(res2.headers.get("X-Idempotent-Replay"), "true");
    const json2 = await res2.json();
    assert.strictEqual(json2.data.jobId, firstJobId, "Replay must return exact original jobId");
    assert.strictEqual(dbState.jobs.length, 1, "Retry after dispatch failure must NOT create a duplicate job");
    assert.strictEqual(dbState.inngestSends.length, 1);
    assert.strictEqual(dbState.inngestSends[0].id, firstJobId);

    // Attempt 3: Replay after DISPATCHED -> returns cached 202 & exact jobId without re-sending to Inngest
    const req3 = new NextRequest("http://localhost:3000/api/v1/jobs", {
      method: "POST",
      headers: {
        authorization: `Bearer ${generatedKey.plaintextKey}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    const res3 = await jobsRouteMod.POST(req3);
    assert.strictEqual(res3.status, 202);
    const json3 = await res3.json();
    assert.strictEqual(json3.data.jobId, firstJobId);
    assert.strictEqual(dbState.jobs.length, 1);
    assert.strictEqual(dbState.inngestSends.length, 1);
  } finally {
    prisma.apiKey = origApiKey;
    prisma.$executeRaw = origExecuteRaw;
    prisma.$queryRaw = origQueryRaw;
    prisma.$transaction = origTransaction;
    prisma.idempotencyRecord = origIdempotencyRecord;
    prisma.outboxEvent = origOutboxEvent;
    prisma.generationJob = origGenerationJob;
    prisma.generationEvent = origGenerationEvent;
    inngestMod.inngest.send = origInngestSend;
  }
});


test("8. StrictMode dispose() while initial fetch is pending emits zero state updates and never sets loading=false", async () => {
  const jobId = crypto.randomUUID();
  const timers = createManualTimerHarness();
  const emittedStates = [];

  // Case A: Fetch rejects with AbortError upon dispose()
  const controllerA = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: (s) => emittedStates.push(s),
    fetcher: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });

  const pendingA = controllerA.load();
  controllerA.dispose();
  await pendingA;

  assert.strictEqual(emittedStates.length, 0, "Disposed controller must emit no state changes on AbortError");
  assert.strictEqual(controllerA.getState().loading, true, "dispose() must never flip loading to false");
  assert.strictEqual(controllerA.getState().error, null);

  // Case B: Fetch resolves late after dispose() already ran -> still ignored
  let resolveLate;
  const emittedLate = [];
  const controllerB = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: (s) => emittedLate.push(s),
    fetcher: () =>
      new Promise((resolve) => {
        resolveLate = resolve;
      }),
  });

  const pendingB = controllerB.load();
  controllerB.dispose();
  resolveLate(
    jsonResponse({
      success: true,
      data: { id: jobId, status: "COMPLETED", progress: 100, revisionCount: 0, events: [] },
    })
  );
  await pendingB;

  assert.strictEqual(emittedLate.length, 0, "Late resolved fetch after dispose() must be ignored");
  assert.strictEqual(controllerB.getState().job, null);
});

test("9. Previously loaded job receiving unexpected 404 keeps job and telemetry visible with warning", async () => {
  const jobId = crypto.randomUUID();
  const timers = createManualTimerHarness();
  let returnUnexpected404 = false;

  const controller = new jobPollingMod.JobTelemetryController(jobId, {
    scheduleTimeout: timers.scheduleTimeout,
    clearScheduledTimeout: timers.clearScheduledTimeout,
    onStateChange: () => {},
    fetcher: async () => {
      if (returnUnexpected404) {
        return jsonResponse(
          { success: false, error: { code: "NOT_FOUND", message: "Job transiently missing from lookup." } },
          404
        );
      }
      return jsonResponse({
        success: true,
        data: {
          id: jobId,
          status: "PLANNING",
          progress: 25,
          revisionCount: 0,
          events: [
            {
              id: crypto.randomUUID(),
              agentName: "researcher",
              eventType: "NODE_COMPLETED",
              durationMs: 1200,
              createdAt: "2026-11-30T22:00:00Z",
            },
          ],
        },
      });
    },
  });

  await controller.load();
  assert.strictEqual(controller.getState().job.id, jobId);
  assert.strictEqual(controller.getState().job.status, "PLANNING");
  assert.strictEqual(controller.getState().job.events.length, 1);

  returnUnexpected404 = true;
  await controller.load();

  const after404 = controller.getState();
  assert.ok(after404.job, "Previously loaded job must remain visible on post-load 404");
  assert.strictEqual(after404.job.id, jobId);
  assert.strictEqual(after404.job.status, "PLANNING");
  assert.strictEqual(after404.job.events.length, 1, "Existing telemetry events must remain visible");
  assert.strictEqual(after404.error, null, "Must not replace loaded view with fatal error screen");
  assert.strictEqual(after404.loading, false);
  assert.ok(after404.pollWarning && after404.pollWarning.includes("Job transiently missing from lookup."));
  assert.strictEqual(timers.scheduled.length, 0, "Post-load 404 must not enter initial 404 grace retry loop");

  controller.dispose();
});


test("10. Client submit helper preserves pending Idempotency-Key on malformed/missing jobId 2xx responses and clears only on valid jobId", async () => {
  const pendingRef = { current: null };
  const sentHeaders = [];
  let keyCounter = 0;
  const createKey = () => `idemp_test_${++keyCounter}`;

  const payload = {
    topic: "Safe Idempotency Client Retry",
    contentType: "TUTORIAL",
  };

  let mode = "missing_job_id";
  const fetcher = async (_url, init) => {
    sentHeaders.push(init.headers["Idempotency-Key"]);
    if (mode === "missing_job_id") {
      return jsonResponse({ success: true, data: { status: "QUEUED" } }, 202);
    }
    if (mode === "blank_job_id") {
      return jsonResponse({ success: true, data: { jobId: "   " } }, 200);
    }
    if (mode === "malformed_json") {
      return new Response("not-json", { status: 202 });
    }
    return jsonResponse({ success: true, data: { jobId: "11111111-1111-1111-1111-111111111111" } }, 202);
  };

  // 1. 202 missing jobId -> throws AND preserves pending key
  await assert.rejects(
    () => jobPollingMod.submitGenerationJobRequest({ payload, pendingRef, fetcher, createKey }),
    /without a valid jobId/
  );
  assert.ok(pendingRef.current, "Pending idempotency entry must be preserved when jobId is missing");
  assert.strictEqual(pendingRef.current.idempotencyKey, "idemp_test_1");

  // 2. Retry with blank jobId -> reuses exact same Idempotency-Key & still preserves it
  mode = "blank_job_id";
  await assert.rejects(
    () => jobPollingMod.submitGenerationJobRequest({ payload, pendingRef, fetcher, createKey }),
    /without a valid jobId/
  );
  assert.strictEqual(pendingRef.current.idempotencyKey, "idemp_test_1");

  // 3. Retry with malformed 202 body -> reuses exact same Idempotency-Key & still preserves it
  mode = "malformed_json";
  await assert.rejects(
    () => jobPollingMod.submitGenerationJobRequest({ payload, pendingRef, fetcher, createKey }),
    /without a valid jobId/
  );
  assert.strictEqual(pendingRef.current.idempotencyKey, "idemp_test_1");

  // 4. Retry succeeds with valid jobId -> reuses idemp_test_1, returns jobId, and clears pendingRef
  mode = "valid";
  const returnedJobId = await jobPollingMod.submitGenerationJobRequest({
    payload,
    pendingRef,
    fetcher,
    createKey,
  });
  assert.strictEqual(returnedJobId, "11111111-1111-1111-1111-111111111111");
  assert.strictEqual(pendingRef.current, null, "Pending key must be cleared only after valid jobId");
  assert.deepStrictEqual(sentHeaders, ["idemp_test_1", "idemp_test_1", "idemp_test_1", "idemp_test_1"]);

  // 5. Next distinct submission allocates a fresh Idempotency-Key
  const nextJobId = await jobPollingMod.submitGenerationJobRequest({
    payload: { ...payload, topic: "Modified Topic" },
    pendingRef,
    fetcher,
    createKey,
  });
  assert.strictEqual(nextJobId, "11111111-1111-1111-1111-111111111111");
  assert.strictEqual(sentHeaders[4], "idemp_test_2");
});
