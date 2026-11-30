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
      // Exhausted expired PROCESSING cleanup
      if (sql.includes("SET \"status\" = 'FAILED'")) {
        return [];
      }
      // Atomic claim increments retryCount on claim
      const ev = events[0];
      const workerId = values[1];
      if (ev.status === "PENDING" && ev.retryCount < OUTBOX_MAX_ATTEMPTS) {
        ev.status = "PROCESSING";
        ev.retryCount += 1;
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
        ev.errorMessage = values[0];
        ev.status = "PENDING";
        ev.lockedBy = null;
        ev.leaseExpiresAt = new Date(Date.now() + values[1] * 1000);
        return 1;
      }
      if (sql.includes("SET \"status\" = 'FAILED'")) {
        ev.errorMessage = values[0];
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

  // Final claim reaches OUTBOX_MAX_ATTEMPTS -> transitions to FAILED and marks job failed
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

class RollbackTestTransaction extends Error {
  constructor() {
    super("ROLLBACK_TEST_TRANSACTION");
  }
}

/**
 * Runs a PostgreSQL test callback inside an isolated uncommitted transaction that is
 * unconditionally rolled back at completion. Uncommitted rows are invisible to the
 * production Vercel recovery cron and parallel tests under PostgreSQL MVCC.
 */
async function withRollbackTxDb(fn) {
  try {
    await prisma.$transaction(
      async (tx) => {
        const txDb = {
          $queryRaw: tx.$queryRaw.bind(tx),
          $executeRaw: tx.$executeRaw.bind(tx),
          outboxEvent: tx.outboxEvent,
          generationJob: tx.generationJob,
          generationEvent: tx.generationEvent,
          user: tx.user,
        };
        await fn(txDb, tx);
        throw new RollbackTestTransaction();
      },
      { maxWait: 20000, timeout: 120000 }
    );
  } catch (err) {
    if (err instanceof RollbackTestTransaction) {
      return;
    }
    throw err;
  }
}

test("PostgreSQL Integration (Isolated Rollback Tx): Backoff recovery, duplicate replay, active lease protection, concurrent reclaim, and crash exhaustion", async () => {
  await withRollbackTxDb(async (txDb, tx) => {
    const testUserId = crypto.randomUUID();
    const testEmail = `outbox-tx-${Date.now()}-${crypto.randomBytes(4).toString("hex")}@example.com`;

    await tx.user.create({
      data: { id: testUserId, email: testEmail },
    });

    // --- Part A: PENDING outbox dispatch failure -> backoff -> cron recovery -> duplicate replay ---
    const jobId1 = crypto.randomUUID();
    await tx.generationJob.create({
      data: {
        id: jobId1,
        userId: testUserId,
        threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
        topic: "Outbox PostgreSQL Rollback Tx Recovery",
        contentType: "TUTORIAL",
        status: "QUEUED",
        progress: 0,
      },
    });
    await tx.outboxEvent.create({
      data: {
        aggregateType: "GenerationJob",
        aggregateId: jobId1,
        eventType: "job.created",
        payload: { jobId: jobId1, userId: testUserId, topic: "Outbox PostgreSQL Rollback Tx Recovery" },
        status: "PENDING",
      },
    });

    const sentEvents = [];
    const failDispatch = await dispatchJobOutboxEvent(jobId1, {
      inlineRetries: 0,
      deps: {
        db: txDb,
        sendEvent: async () => {
          throw new Error("Simulated transient network timeout");
        },
      },
    });
    assert.strictEqual(failDispatch.dispatched, false);

    const afterFailOutbox = await tx.outboxEvent.findFirst({
      where: { aggregateId: jobId1, eventType: "job.created" },
    });
    assert.strictEqual(afterFailOutbox.status, "PENDING");
    assert.strictEqual(afterFailOutbox.retryCount, 1);
    assert.ok(afterFailOutbox.leaseExpiresAt > new Date(), "Backoff leaseExpiresAt must be in the future");

    const skippedByBackoff = await processPendingInngestEvents(`cron-${crypto.randomUUID()}`, {
      aggregateId: jobId1,
      ignoreBackoff: false,
      deps: {
        db: txDb,
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(skippedByBackoff, 0, "Cron recovery must respect exponential backoff window");

    await tx.$executeRaw`
      UPDATE outbox_events
      SET "leaseExpiresAt" = clock_timestamp() - INTERVAL '1 second'
      WHERE "aggregateId" = ${jobId1}::uuid AND "eventType" = 'job.created'
    `;
    const recoveredCount = await processPendingInngestEvents(`cron-${crypto.randomUUID()}`, {
      aggregateId: jobId1,
      deps: {
        db: txDb,
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(recoveredCount, 1);
    assert.strictEqual(sentEvents.length, 1);
    assert.strictEqual(sentEvents[0].name, "devscribe/job.created");
    assert.strictEqual(sentEvents[0].id, jobId1);

    const duplicateReplay = await dispatchJobOutboxEvent(jobId1, {
      deps: {
        db: txDb,
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(duplicateReplay.dispatched, true);
    assert.strictEqual(duplicateReplay.alreadyDispatched, true);
    assert.strictEqual(sentEvents.length, 1, "Must not re-send already DISPATCHED event");

    // --- Part B: Active lease protection (non-expired PROCESSING must NOT be reclaimed) ---
    const activeJobId = crypto.randomUUID();
    await tx.generationJob.create({
      data: {
        id: activeJobId,
        userId: testUserId,
        threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
        topic: "Active Lease Protection",
        status: "QUEUED",
      },
    });
    await tx.$executeRaw`
      INSERT INTO outbox_events ("id", "aggregateType", "aggregateId", "eventType", "payload", "status", "retryCount", "lockedAt", "lockedBy", "leaseExpiresAt", "createdAt")
      VALUES (gen_random_uuid(), 'GenerationJob', ${activeJobId}::uuid, 'job.created', ${JSON.stringify({ jobId: activeJobId })}::jsonb, 'PROCESSING', 1, clock_timestamp(), 'live-worker', clock_timestamp() + INTERVAL '5 minutes', clock_timestamp())
    `;

    let activeSendCount = 0;
    const activeClaimed = await processPendingInngestEvents(`recovery-${crypto.randomUUID()}`, {
      aggregateId: activeJobId,
      deps: {
        db: txDb,
        sendEvent: async () => {
          activeSendCount++;
        },
      },
    });
    assert.strictEqual(activeClaimed, 0, "Active non-expired lease must NOT be reclaimed");
    assert.strictEqual(activeSendCount, 0);

    const activeRow = await tx.outboxEvent.findFirst({
      where: { aggregateId: activeJobId, eventType: "job.created" },
    });
    assert.strictEqual(activeRow.status, "PROCESSING");
    assert.strictEqual(activeRow.retryCount, 1);
    assert.strictEqual(activeRow.lockedBy, "live-worker");

    // --- Part C: Expired lease reclaim increments retryCount exactly once ---
    const concurrentJobId = crypto.randomUUID();
    await tx.generationJob.create({
      data: {
        id: concurrentJobId,
        userId: testUserId,
        threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
        topic: "Expired Lease Reclaim",
        status: "QUEUED",
      },
    });
    await tx.$executeRaw`
      INSERT INTO outbox_events ("id", "aggregateType", "aggregateId", "eventType", "payload", "status", "retryCount", "lockedAt", "lockedBy", "leaseExpiresAt", "createdAt")
      VALUES (gen_random_uuid(), 'GenerationJob', ${concurrentJobId}::uuid, 'job.created', ${JSON.stringify({ jobId: concurrentJobId })}::jsonb, 'PROCESSING', 1, clock_timestamp() - INTERVAL '5 minutes', 'crashed-worker-1', clock_timestamp() - INTERVAL '2 minutes', clock_timestamp())
    `;

    const concurrentDispatches = [];
    const [r1, r2] = await Promise.all([
      processPendingInngestEvents(`recovery-a-${crypto.randomUUID()}`, {
        aggregateId: concurrentJobId,
        deps: { db: txDb, sendEvent: async (evt) => concurrentDispatches.push({ worker: "a", id: evt.id }) },
      }),
      processPendingInngestEvents(`recovery-b-${crypto.randomUUID()}`, {
        aggregateId: concurrentJobId,
        deps: { db: txDb, sendEvent: async (evt) => concurrentDispatches.push({ worker: "b", id: evt.id }) },
      }),
    ]);

    assert.strictEqual(r1 + r2, 1, "Strictly one recovery worker must claim the expired lease");
    assert.strictEqual(concurrentDispatches.length, 1);

    const reclaimedRow = await tx.outboxEvent.findFirst({
      where: { aggregateId: concurrentJobId, eventType: "job.created" },
    });
    assert.strictEqual(reclaimedRow.status, "DISPATCHED");
    assert.strictEqual(reclaimedRow.retryCount, 2);

    // --- Part D: Repeated worker crashes exhaust OUTBOX_MAX_ATTEMPTS -> outbox & job become FAILED ---
    const crashJobId = crypto.randomUUID();
    await tx.generationJob.create({
      data: {
        id: crashJobId,
        userId: testUserId,
        threadId: `th_${crypto.randomBytes(6).toString("hex")}`,
        topic: "Repeated Crash Exhaustion",
        status: "QUEUED",
      },
    });
    await tx.outboxEvent.create({
      data: {
        aggregateType: "GenerationJob",
        aggregateId: crashJobId,
        eventType: "job.created",
        payload: { jobId: crashJobId },
        status: "PENDING",
      },
    });

    const crashError = new Error("Simulated process crash mid-dispatch");
    for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt++) {
      const claimed = await processPendingInngestEvents(`crash-worker-${attempt}`, {
        aggregateId: crashJobId,
        ignoreBackoff: true,
        deps: {
          sendEvent: async () => {
            throw crashError;
          },
          db: {
            $queryRaw: txDb.$queryRaw,
            $executeRaw: async () => {
              throw crashError;
            },
            outboxEvent: txDb.outboxEvent,
            generationJob: txDb.generationJob,
            generationEvent: txDb.generationEvent,
          },
        },
      });
      assert.strictEqual(claimed, 0);

      const midRow = await tx.outboxEvent.findFirst({
        where: { aggregateId: crashJobId, eventType: "job.created" },
      });
      assert.strictEqual(midRow.status, "PROCESSING");
      assert.strictEqual(midRow.retryCount, attempt, `Crash on attempt ${attempt} must increment retryCount to ${attempt}`);

      await tx.$executeRaw`
        UPDATE outbox_events
        SET "leaseExpiresAt" = clock_timestamp() - INTERVAL '5 seconds'
        WHERE "aggregateId" = ${crashJobId}::uuid AND "eventType" = 'job.created'
      `;
    }

    let postExhaustSendCount = 0;
    const [ex1, ex2] = await Promise.all([
      processPendingInngestEvents(`exhaust-rec-1-${crypto.randomUUID()}`, {
        aggregateId: crashJobId,
        deps: { db: txDb, sendEvent: async () => postExhaustSendCount++ },
      }),
      processPendingInngestEvents(`exhaust-rec-2-${crypto.randomUUID()}`, {
        aggregateId: crashJobId,
        deps: { db: txDb, sendEvent: async () => postExhaustSendCount++ },
      }),
    ]);

    assert.strictEqual(ex1 + ex2, 0, "Exhausted crashed outbox event must not be dispatched");
    assert.strictEqual(postExhaustSendCount, 0);

    const exhaustedRow = await tx.outboxEvent.findFirst({
      where: { aggregateId: crashJobId, eventType: "job.created" },
    });
    assert.strictEqual(exhaustedRow.status, "FAILED");
    assert.strictEqual(exhaustedRow.retryCount, OUTBOX_MAX_ATTEMPTS);

    const failedJob = await tx.generationJob.findUnique({ where: { id: crashJobId } });
    assert.strictEqual(failedJob.status, "FAILED");
    assert.ok(failedJob.errorMessage && failedJob.errorMessage.length > 0);
  });
});

test("PostgreSQL Integration (Non-Claimable Terminal Outbox Records): Duplicate replay protection, concurrent article persistence, and late failure protection", async () => {
  const testUserId = crypto.randomUUID();
  const testEmail = `outbox-terminal-${Date.now()}-${crypto.randomBytes(4).toString("hex")}@example.com`;
  const createdJobIds = [];

  await prisma.user.create({
    data: { id: testUserId, email: testEmail },
  });

  try {
    // 1. Create Job + already-DISPATCHED Outbox directly in PostgreSQL
    // (Terminal DISPATCHED job.created rows are never claimable by the production recovery cron.)
    const jobId1 = crypto.randomUUID();
    createdJobIds.push(jobId1);
    const threadId1 = `th_${crypto.randomBytes(6).toString("hex")}`;

    await prisma.generationJob.create({
      data: {
        id: jobId1,
        userId: testUserId,
        threadId: threadId1,
        topic: "Outbox Terminal Integration",
        contentType: "TUTORIAL",
        status: "QUEUED",
        progress: 0,
      },
    });
    await prisma.outboxEvent.create({
      data: {
        aggregateType: "GenerationJob",
        aggregateId: jobId1,
        eventType: "job.created",
        payload: { jobId: jobId1, threadId: threadId1, userId: testUserId, topic: "Outbox Terminal Integration" },
        status: "DISPATCHED",
        dispatchedAt: new Date(),
      },
    });

    const sentEvents = [];

    // 2. Real Postgres dispatch idempotency guard skips DISPATCHED rows
    const duplicateReplay = await dispatchJobOutboxEvent(jobId1, {
      deps: {
        sendEvent: async (evt) => {
          sentEvents.push(evt);
        },
      },
    });
    assert.strictEqual(duplicateReplay.dispatched, true);
    assert.strictEqual(duplicateReplay.alreadyDispatched, true);
    assert.strictEqual(sentEvents.length, 0);

    // 3. Idempotent article creation under duplicate/concurrent persistCompletedJobArticle calls
    const job1Record = await prisma.generationJob.findUnique({ where: { id: jobId1 } });
    const mockAgentOutput = {
      draftMarkdown: "# Validated Article\n\nDetailed architecture content for concurrency safety.",
      qualityReport: { score: 92, technicalAccuracyScore: 28, codeCompletenessScore: 28, pedagogicalStructureScore: 18, formattingAndSeoScore: 18, critique: "Solid.", revisionRequired: false },
      outline: { title: "Outbox Terminal Integration Guide", summary: "Comprehensive guide on transactional idempotency." },
      research: { findings: "Findings", libraries: [], sources: [] },
      revisionCount: 0,
    };

    const [p1, p2] = await Promise.all([
      persistCompletedJobArticle(job1Record, mockAgentOutput),
      persistCompletedJobArticle(job1Record, mockAgentOutput),
    ]);

    assert.strictEqual(Number(p1.persisted) + Number(p2.persisted), 1, "Exactly one completion call must persist article");

    const articlesForJob1 = await prisma.article.findMany({ where: { jobId: jobId1 } });
    assert.strictEqual(articlesForJob1.length, 1);

    const completedJob1 = await prisma.generationJob.findUnique({ where: { id: jobId1 } });
    assert.strictEqual(completedJob1.status, "COMPLETED");

    // Late failure callback never overwrites COMPLETED
    await handleJobFailure(jobId1, "Late failure callback");
    const afterLateFail = await prisma.generationJob.findUnique({ where: { id: jobId1 } });
    assert.strictEqual(afterLateFail.status, "COMPLETED");
  } finally {
    await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: createdJobIds } } });
    await prisma.user.delete({ where: { id: testUserId } }).catch(() => {});
  }
});
