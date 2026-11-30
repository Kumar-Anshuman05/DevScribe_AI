const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

let prisma;
let processPendingInngestEvents;
let dispatchJobOutboxEvent;
let computeOutboxBackoffSeconds;
let OUTBOX_MAX_ATTEMPTS;
let persistCompletedJobArticle;
let handleJobFailure;
let processWithIdempotency;

test.before(async () => {
  const prismaMod = await import("@/lib/prisma");
  prisma = prismaMod.default || prismaMod;

  const dispatcherMod = await import("@/lib/outbox/inngestDispatcher");
  processPendingInngestEvents = dispatcherMod.processPendingInngestEvents;
  dispatchJobOutboxEvent = dispatcherMod.dispatchJobOutboxEvent;
  computeOutboxBackoffSeconds = dispatcherMod.computeOutboxBackoffSeconds;
  OUTBOX_MAX_ATTEMPTS = dispatcherMod.OUTBOX_MAX_ATTEMPTS;

  const workflowMod = await import("@/lib/inngest/functions/generationWorkflow");
  persistCompletedJobArticle = workflowMod.persistCompletedJobArticle;
  handleJobFailure = workflowMod.handleJobFailure;

  const idempMod = await import("@/lib/idempotency/guard");
  processWithIdempotency = idempMod.processWithIdempotency;
});

test("Outbox Backoff Strategy: Computes bounded exponential backoff in seconds", () => {
  assert.strictEqual(computeOutboxBackoffSeconds(1), 15);
  assert.strictEqual(computeOutboxBackoffSeconds(2), 30);
  assert.strictEqual(computeOutboxBackoffSeconds(3), 60);
  assert.strictEqual(computeOutboxBackoffSeconds(4), 120);
  assert.strictEqual(computeOutboxBackoffSeconds(10), 120);
});

test("Outbox Unit Tests: Dispatch failure records retry state, bounded backoff, and terminal FAILED after max attempts", async () => {
  const events = [
    {
      id: "11111111-1111-1111-1111-111111111111",
      aggregateType: "GenerationJob",
      aggregateId: "22222222-2222-2222-2222-222222222222",
      eventType: "job.created",
      payload: { jobId: "22222222-2222-2222-2222-222222222222", topic: "Outbox Resilience" },
      status: "PENDING",
      retryCount: 0,
      lockedAt: null,
      lockedBy: null,
      leaseExpiresAt: null,
      dispatchedAt: null,
      errorMessage: null,
    },
  ];
  const failedJobs = [];
  let sendAttempts = 0;

  const mockDb = {
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join("?");
      // Reclaim expired exhausted PROCESSING events
      if (sql.includes("SET \"status\" = 'FAILED'")) {
        return [];
      }
      // Claim eligible PENDING events
      const ev = events[0];
      const workerId = values[1];
      if (ev.status === "PENDING" && ev.retryCount < OUTBOX_MAX_ATTEMPTS) {
        ev.status = "PROCESSING";
        ev.lockedBy = workerId;
        ev.leaseExpiresAt = new Date(Date.now() + 30000);
        return [{ ...ev }];
      }
      return [];
    },
    $executeRaw: async (strings, ...values) => {
      const sql = strings.join("?");
      const ev = events[0];
      if (sql.includes("SET \"status\" = 'DISPATCHED'")) {
        ev.status = "DISPATCHED";
        ev.dispatchedAt = new Date();
        ev.lockedBy = null;
        ev.leaseExpiresAt = null;
        ev.errorMessage = null;
        return 1;
      }
      if (sql.includes("SET \"status\" = 'PENDING'")) {
        ev.retryCount = values[0];
        ev.errorMessage = values[1];
        ev.status = "PENDING";
        ev.lockedBy = null;
        ev.leaseExpiresAt = new Date(Date.now() + values[2] * 1000);
        return 1;
      }
      if (sql.includes("SET \"status\" = 'FAILED'")) {
        ev.retryCount = values[0];
        ev.errorMessage = values[1];
        ev.status = "FAILED";
        ev.lockedBy = null;
        ev.leaseExpiresAt = null;
        return 1;
      }
      return 0;
    },
    outboxEvent: {
      findFirst: async ({ where }) =>
        events.find((e) => e.aggregateId === where.aggregateId && e.eventType === where.eventType) || null,
    },
    generationJob: {
      updateMany: async () => ({ count: 1 }),
    },
    generationEvent: {
      create: async () => ({}),
    },
  };

  // Failure attempt 1 & 2 via dispatchJobOutboxEvent (inlineRetries: 1)
  const failResult = await dispatchJobOutboxEvent("22222222-2222-2222-2222-222222222222", {
    inlineRetries: 1,
    retryDelayMs: 1,
    deps: {
      db: mockDb,
      sendEvent: async () => {
        sendAttempts++;
        throw new Error("Inngest Cloud 503 Unavailable");
      },
      markJobFailed: async (jobId, errMsg) => {
        failedJobs.push({ jobId, errMsg });
      },
    },
  });

  assert.strictEqual(failResult.dispatched, false);
  assert.strictEqual(failResult.attempts, 2);
  assert.strictEqual(sendAttempts, 2);
  assert.strictEqual(events[0].status, "PENDING");
  assert.strictEqual(events[0].retryCount, 2);
  assert.ok(events[0].errorMessage.includes("503 Unavailable"));
  assert.strictEqual(failedJobs.length, 0);

  // Simulate further failures until max attempts reached -> transitions to FAILED and marks job failed
  events[0].retryCount = OUTBOX_MAX_ATTEMPTS - 1;
  events[0].leaseExpiresAt = null;
  const terminalResult = await dispatchJobOutboxEvent("22222222-2222-2222-2222-222222222222", {
    inlineRetries: 1,
    retryDelayMs: 1,
    deps: {
      db: mockDb,
      sendEvent: async () => {
        throw new Error("Permanent Inngest rejection");
      },
      markJobFailed: async (jobId, errMsg) => {
        failedJobs.push({ jobId, errMsg });
      },
    },
  });

  assert.strictEqual(terminalResult.dispatched, false);
  assert.strictEqual(terminalResult.attempts, 1, "Must stop retrying once status reaches FAILED");
  assert.strictEqual(events[0].status, "FAILED");
  assert.strictEqual(events[0].retryCount, OUTBOX_MAX_ATTEMPTS);
  assert.strictEqual(failedJobs.length, 1);
  assert.strictEqual(failedJobs[0].jobId, "22222222-2222-2222-2222-222222222222");
});

test("Outbox Unit Tests: Duplicate replay skips sendEvent when already DISPATCHED", async () => {
  let sendCount = 0;
  const dispatchedEvent = {
    id: "33333333-3333-3333-3333-333333333333",
    aggregateId: "44444444-4444-4444-4444-444444444444",
    eventType: "job.created",
    status: "DISPATCHED",
  };

  const result = await dispatchJobOutboxEvent("44444444-4444-4444-4444-444444444444", {
    deps: {
      db: {
        $queryRaw: async () => [],
        $executeRaw: async () => 0,
        outboxEvent: { findFirst: async () => dispatchedEvent },
        generationJob: { updateMany: async () => ({ count: 0 }) },
        generationEvent: { create: async () => ({}) },
      },
      sendEvent: async () => {
        sendCount++;
      },
      markJobFailed: async () => {},
    },
  });

  assert.strictEqual(result.dispatched, true);
  assert.strictEqual(result.alreadyDispatched, true);
  assert.strictEqual(result.attempts, 0);
  assert.strictEqual(sendCount, 0);
});

test("PostgreSQL Integration: Job creation, awaited dispatch, expired lease recovery, concurrent worker claiming, and idempotent article creation", async () => {
  const testUserId = crypto.randomUUID();
  const testEmail = `outbox-test-${Date.now()}@example.com`;
  const createdJobIds = [];

  await prisma.user.create({
    data: { id: testUserId, email: testEmail },
  });

  try {
    // 1. Create Job + Outbox via real processWithIdempotency transaction
    const idempKey = `idemp-outbox-${Date.now()}`;
    const body = { topic: "Outbox PostgreSQL Integration", contentType: "TUTORIAL" };

    const idempRes = await processWithIdempotency(testUserId, idempKey, body, async (tx) => {
      const jobId = crypto.randomUUID();
      createdJobIds.push(jobId);
      const job = await tx.generationJob.create({
        data: {
          id: jobId,
          userId: testUserId,
          threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
          topic: body.topic,
          contentType: "TUTORIAL",
          status: "QUEUED",
          progress: 0,
        },
      });
      await tx.outboxEvent.create({
        data: {
          aggregateType: "GenerationJob",
          aggregateId: job.id,
          eventType: "job.created",
          payload: { jobId: job.id, threadId: job.threadId, userId: testUserId, topic: job.topic },
          status: "PENDING",
        },
      });
      return { statusCode: 202, payload: { success: true, data: { jobId: job.id } } };
    });

    const jobId1 = idempRes.payload.data.jobId;
    const sentEvents = [];

    // 2. Dispatch failure records PENDING + backoff, then recovery succeeds
    const failDispatch = await dispatchJobOutboxEvent(jobId1, {
      inlineRetries: 0,
      deps: {
        sendEvent: async () => {
          throw new Error("Simulated transient network timeout");
        },
      },
    });
    assert.strictEqual(failDispatch.dispatched, false);

    const afterFailOutbox = await prisma.outboxEvent.findFirst({
      where: { aggregateId: jobId1, eventType: "job.created" },
    });
    assert.strictEqual(afterFailOutbox.status, "PENDING");
    assert.strictEqual(afterFailOutbox.retryCount, 1);
    assert.ok(afterFailOutbox.leaseExpiresAt > new Date(), "Backoff leaseExpiresAt must be in the future");

    // Backoff window prevents premature cron recovery (ignoreBackoff: false)
    const skippedByBackoff = await processPendingInngestEvents(`cron-${crypto.randomUUID()}`, {
      aggregateId: jobId1,
      ignoreBackoff: false,
      deps: {
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(skippedByBackoff, 0, "Cron recovery must respect exponential backoff window");

    // Once backoff elapses, cron recovery dispatches with deterministic id: jobId1
    await prisma.$executeRaw`
      UPDATE outbox_events
      SET "leaseExpiresAt" = clock_timestamp() - INTERVAL '1 second'
      WHERE "aggregateId" = ${jobId1}::uuid AND "eventType" = 'job.created'
    `;
    const recoveredCount = await processPendingInngestEvents(`cron-${crypto.randomUUID()}`, {
      aggregateId: jobId1,
      deps: {
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(recoveredCount, 1);
    assert.strictEqual(sentEvents.length, 1);
    assert.strictEqual(sentEvents[0].name, "devscribe/job.created");
    assert.strictEqual(sentEvents[0].id, jobId1);

    // 3. Expired PROCESSING lease recovery (without reclaiming active lease)
    const jobId2 = crypto.randomUUID();
    createdJobIds.push(jobId2);
    await prisma.generationJob.create({
      data: {
        id: jobId2,
        userId: testUserId,
        threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
        topic: "Expired Lease Recovery Test",
        status: "QUEUED",
      },
    });
    await prisma.$executeRaw`
      INSERT INTO outbox_events ("id", "aggregateType", "aggregateId", "eventType", "payload", "status", "lockedAt", "lockedBy", "leaseExpiresAt", "createdAt")
      VALUES (gen_random_uuid(), 'GenerationJob', ${jobId2}::uuid, 'job.created', ${JSON.stringify({ jobId: jobId2 })}::jsonb, 'PROCESSING', NOW() - INTERVAL '5 minutes', 'crashed-worker', NOW() - INTERVAL '2 minutes', NOW())
    `;

    // 4. Concurrent workers racing to claim the SAME expired lease -> strictly 1 succeeds via SKIP LOCKED
    const concurrentSends = [];
    const [w1Count, w2Count] = await Promise.all([
      processPendingInngestEvents(`worker-1-${crypto.randomUUID()}`, {
        aggregateId: jobId2,
        deps: { sendEvent: async (evt) => concurrentSends.push({ worker: 1, id: evt.id }) },
      }),
      processPendingInngestEvents(`worker-2-${crypto.randomUUID()}`, {
        aggregateId: jobId2,
        deps: { sendEvent: async (evt) => concurrentSends.push({ worker: 2, id: evt.id }) },
      }),
    ]);

    assert.strictEqual(w1Count + w2Count, 1, "Only one concurrent worker may claim and dispatch the event");
    assert.strictEqual(concurrentSends.length, 1);
    assert.strictEqual(concurrentSends[0].id, jobId2);

    // 5. Idempotent article creation under duplicate/concurrent persistCompletedJobArticle calls
    const job2Record = await prisma.generationJob.findUnique({ where: { id: jobId2 } });
    const mockAgentOutput = {
      draftMarkdown: "# Validated Article\n\nDetailed architecture content for concurrency safety.",
      qualityReport: { score: 92, technicalAccuracyScore: 28, codeCompletenessScore: 28, pedagogicalStructureScore: 18, formattingAndSeoScore: 18, critique: "Solid.", revisionRequired: false },
      outline: { title: "Expired Lease Recovery Guide", summary: "Comprehensive guide on lease recovery." },
      research: { findings: "Findings", libraries: [], sources: [] },
      revisionCount: 0,
    };

    const [p1, p2] = await Promise.all([
      persistCompletedJobArticle(job2Record, mockAgentOutput),
      persistCompletedJobArticle(job2Record, mockAgentOutput),
    ]);

    assert.strictEqual(Number(p1.persisted) + Number(p2.persisted), 1, "Exactly one completion call must persist article");

    const articlesForJob2 = await prisma.article.findMany({ where: { jobId: jobId2 } });
    assert.strictEqual(articlesForJob2.length, 1);

    const completedJob2 = await prisma.generationJob.findUnique({ where: { id: jobId2 } });
    assert.strictEqual(completedJob2.status, "COMPLETED");

    // 6. Workflow failure persistence never overwrites COMPLETED, and handleJobFailure transitions QUEUED job to FAILED
    await handleJobFailure(jobId2, "Late failure callback");
    const afterLateFail = await prisma.generationJob.findUnique({ where: { id: jobId2 } });
    assert.strictEqual(afterLateFail.status, "COMPLETED");

    await handleJobFailure(jobId1, "Permanent workflow error");
    const failedJob1 = await prisma.generationJob.findUnique({ where: { id: jobId1 } });
    assert.strictEqual(failedJob1.status, "FAILED");
    assert.strictEqual(failedJob1.errorMessage, "Permanent workflow error");
  } finally {
    await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: createdJobIds } } });
    await prisma.user.delete({ where: { id: testUserId } }).catch(() => {});
  }
});
