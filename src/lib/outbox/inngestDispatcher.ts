import crypto from "crypto";
import prisma from "@/lib/prisma";
import { inngest } from "@/lib/inngest/client";
import type { OutboxEvent } from "@prisma/client";

export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_LEASE_SECONDS = 30;

export function computeOutboxBackoffSeconds(attemptNumber: number): number {
  return Math.min(120, 15 * Math.pow(2, Math.max(0, attemptNumber - 1)));
}

export interface InngestDispatcherDeps {
  db: {
    $queryRaw: typeof prisma.$queryRaw;
    $executeRaw: typeof prisma.$executeRaw;
    outboxEvent: {
      findFirst: typeof prisma.outboxEvent.findFirst;
    };
    generationJob: {
      updateMany: typeof prisma.generationJob.updateMany;
    };
    generationEvent: {
      create: typeof prisma.generationEvent.create;
    };
  };
  sendEvent: (event: {
    name: "devscribe/job.created";
    id: string;
    data: Record<string, unknown>;
  }) => Promise<unknown>;
  markJobFailed: (jobId: string, errorMessage: string) => Promise<void>;
}

async function defaultMarkJobFailed(
  db: InngestDispatcherDeps["db"],
  jobId: string,
  errorMessage: string
): Promise<void> {
  const result = await db.generationJob.updateMany({
    where: {
      id: jobId,
      status: {
        notIn: ["COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED"],
      },
    },
    data: {
      status: "FAILED",
      errorMessage,
      completedAt: new Date(),
    },
  });

  if (result.count > 0) {
    await db.generationEvent
      .create({
        data: {
          jobId,
          agentName: "outbox_dispatcher",
          eventType: "NODE_FAILED",
          errorMessage,
          stateSnapshot: { stage: "OUTBOX_DISPATCH_EXHAUSTED" },
        },
      })
      .catch(() => {});
  }
}

function resolveDeps(overrides?: Partial<InngestDispatcherDeps>): InngestDispatcherDeps {
  const db = overrides?.db ?? prisma;
  return {
    db,
    sendEvent: overrides?.sendEvent ?? ((event) => inngest.send(event)),
    markJobFailed:
      overrides?.markJobFailed ??
      ((jobId, errorMessage) => defaultMarkJobFailed(db, jobId, errorMessage)),
  };
}

/**
 * Reclaims expired PROCESSING job.created outbox leases that have already exhausted all attempts.
 * Uses FOR UPDATE SKIP LOCKED so concurrent recovery workers never double-process an exhausted event.
 */
async function failExhaustedExpiredOutboxEvents(deps: InngestDispatcherDeps): Promise<void> {
  const exhaustedEvents = await deps.db.$queryRaw<OutboxEvent[]>`
    UPDATE outbox_events
    SET "status" = 'FAILED'::"OutboxStatus",
        "lockedAt" = NULL,
        "lockedBy" = NULL,
        "leaseExpiresAt" = NULL,
        "errorMessage" = COALESCE("errorMessage", 'Outbox dispatch worker crashed or timed out after maximum attempts.')
    WHERE id IN (
      SELECT id FROM outbox_events
      WHERE "eventType" = 'job.created'
        AND "status" = 'PROCESSING'
        AND "leaseExpiresAt" < clock_timestamp()
        AND "retryCount" >= ${OUTBOX_MAX_ATTEMPTS}
      FOR UPDATE SKIP LOCKED
      LIMIT 10
    )
    RETURNING *;
  `;

  for (const event of exhaustedEvents) {
    await deps.markJobFailed(
      event.aggregateId,
      event.errorMessage || `Outbox dispatch exhausted (${event.retryCount} attempts).`
    );
  }
}

/**
 * Inngest Outbox Dispatcher
 * Subscribes strictly to eventType = 'job.created'.
 * - Atomically claims PENDING events (respecting backoff) and expired PROCESSING leases via SKIP LOCKED.
 * - Increments retryCount atomically on every claim so abandoned/crashed attempts always consume a retry.
 * - Enforces worker lease fencing on DISPATCHED completion and failure updates.
 * - Applies bounded exponential backoff on transient failures and terminal FAILED state after max attempts.
 */
export async function processPendingInngestEvents(
  workerId: string,
  options?: {
    aggregateId?: string;
    ignoreBackoff?: boolean;
    deps?: Partial<InngestDispatcherDeps>;
  }
): Promise<number> {
  const deps = resolveDeps(options?.deps);
  await failExhaustedExpiredOutboxEvents(deps);

  const aggregateId = options?.aggregateId;
  const ignoreBackoff = options?.ignoreBackoff ?? false;

  // Atomic claim of eligible job.created events ONLY (SKIP LOCKED).
  // Increments retryCount on claim so crashed/timed-out workers cannot bypass OUTBOX_MAX_ATTEMPTS.
  const events = aggregateId
    ? await deps.db.$queryRaw<OutboxEvent[]>`
        UPDATE outbox_events
        SET "status" = 'PROCESSING',
            "retryCount" = "retryCount" + 1,
            "lockedAt" = clock_timestamp(),
            "lockedBy" = ${workerId},
            "leaseExpiresAt" = clock_timestamp() + (${OUTBOX_LEASE_SECONDS} * INTERVAL '1 second')
        WHERE id IN (
          SELECT id FROM outbox_events
          WHERE "eventType" = 'job.created'
            AND "aggregateId" = ${aggregateId}::uuid
            AND "retryCount" < ${OUTBOX_MAX_ATTEMPTS}
            AND (
              ("status" = 'PENDING' AND (${ignoreBackoff} OR "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= clock_timestamp()))
              OR ("status" = 'PROCESSING' AND "leaseExpiresAt" < clock_timestamp())
            )
          ORDER BY "createdAt" ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        RETURNING *;
      `
    : await deps.db.$queryRaw<OutboxEvent[]>`
        UPDATE outbox_events
        SET "status" = 'PROCESSING',
            "retryCount" = "retryCount" + 1,
            "lockedAt" = clock_timestamp(),
            "lockedBy" = ${workerId},
            "leaseExpiresAt" = clock_timestamp() + (${OUTBOX_LEASE_SECONDS} * INTERVAL '1 second')
        WHERE id IN (
          SELECT id FROM outbox_events
          WHERE "eventType" = 'job.created'
            AND "retryCount" < ${OUTBOX_MAX_ATTEMPTS}
            AND (
              ("status" = 'PENDING' AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= clock_timestamp()))
              OR ("status" = 'PROCESSING' AND "leaseExpiresAt" < clock_timestamp())
            )
          ORDER BY "createdAt" ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 10
        )
        RETURNING *;
      `;

  let dispatchedCount = 0;

  for (const event of events) {
    try {
      await deps.sendEvent({
        name: "devscribe/job.created",
        id: event.aggregateId, // Inngest-level deterministic deduplication key
        data: (event.payload as Record<string, unknown>) || {},
      });

      // Fenced completion update: strictly scoped to job.created, lockedBy, and active lease
      const result = await deps.db.$executeRaw`
        UPDATE outbox_events
        SET "status" = 'DISPATCHED',
            "dispatchedAt" = clock_timestamp(),
            "lockedAt" = NULL,
            "lockedBy" = NULL,
            "leaseExpiresAt" = NULL,
            "errorMessage" = NULL
        WHERE id = ${event.id}::uuid
          AND "eventType" = 'job.created'
          AND "lockedBy" = ${workerId}
          AND "leaseExpiresAt" > clock_timestamp()
      `;

      if (result > 0) {
        dispatchedCount++;
      } else {
        console.warn(
          `[Inngest Dispatcher] Event ${event.id} sent to Inngest, but lease expired before DISPATCHED ack.`
        );
      }
    } catch (err: any) {
      const errorMsg = err?.message || "Failed to dispatch to Inngest";
      const attemptsUsed = event.retryCount ?? 1;
      console.error(
        `[Inngest Dispatcher] Error dispatching event ${event.id} (attempt ${attemptsUsed}/${OUTBOX_MAX_ATTEMPTS}):`,
        err
      );

      if (attemptsUsed >= OUTBOX_MAX_ATTEMPTS) {
        const failedRows = await deps.db.$executeRaw`
          UPDATE outbox_events
          SET "status" = 'FAILED'::"OutboxStatus",
              "errorMessage" = ${errorMsg},
              "lockedAt" = NULL,
              "lockedBy" = NULL,
              "leaseExpiresAt" = NULL
          WHERE id = ${event.id}::uuid
            AND "eventType" = 'job.created'
            AND "status" = 'PROCESSING'
            AND "lockedBy" = ${workerId}
        `.catch(() => 0);

        if (failedRows > 0) {
          await deps.markJobFailed(
            event.aggregateId,
            `Outbox dispatch exhausted (${attemptsUsed} attempts): ${errorMsg}`
          );
        }
      } else {
        const backoffSeconds = computeOutboxBackoffSeconds(attemptsUsed);
        await deps.db.$executeRaw`
          UPDATE outbox_events
          SET "status" = 'PENDING',
              "errorMessage" = ${errorMsg},
              "lockedAt" = NULL,
              "lockedBy" = NULL,
              "leaseExpiresAt" = clock_timestamp() + (${backoffSeconds} * INTERVAL '1 second')
          WHERE id = ${event.id}::uuid
            AND "eventType" = 'job.created'
            AND "status" = 'PROCESSING'
            AND "lockedBy" = ${workerId}
        `.catch(() => {});
      }
    }
  }

  return dispatchedCount;
}

/**
 * Awaited, bounded-retry dispatcher for a specific committed GenerationJob.
 * Ensures the event is durably handed off to Inngest before returning 202,
 * without duplicating already-dispatched events on idempotent API replays.
 */
export async function dispatchJobOutboxEvent(
  jobId: string,
  options?: {
    inlineRetries?: number;
    retryDelayMs?: number;
    deps?: Partial<InngestDispatcherDeps>;
  }
): Promise<{
  dispatched: boolean;
  alreadyDispatched: boolean;
  attempts: number;
  errorMessage?: string;
}> {
  const deps = resolveDeps(options?.deps);
  const inlineRetries = options?.inlineRetries ?? 1;
  const retryDelayMs = options?.retryDelayMs ?? 500;

  const existing = await deps.db.outboxEvent.findFirst({
    where: { aggregateId: jobId, eventType: "job.created" },
  });

  if (existing?.status === "DISPATCHED") {
    return { dispatched: true, alreadyDispatched: true, attempts: 0 };
  }

  let attempts = 0;
  let lastError: string | undefined;

  for (let i = 0; i <= inlineRetries; i++) {
    attempts++;
    const workerId = `api-dispatch-${crypto.randomUUID()}`;
    const dispatchedCount = await processPendingInngestEvents(workerId, {
      aggregateId: jobId,
      ignoreBackoff: true,
      deps,
    });

    if (dispatchedCount > 0) {
      return { dispatched: true, alreadyDispatched: false, attempts };
    }

    const updated = await deps.db.outboxEvent.findFirst({
      where: { aggregateId: jobId, eventType: "job.created" },
    });

    if (updated?.status === "DISPATCHED") {
      return { dispatched: true, alreadyDispatched: false, attempts };
    }

    lastError = updated?.errorMessage || undefined;

    if (updated?.status === "FAILED") {
      return {
        dispatched: false,
        alreadyDispatched: false,
        attempts,
        errorMessage: lastError || "Outbox event reached terminal FAILED state.",
      };
    }

    if (i < inlineRetries && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  return {
    dispatched: false,
    alreadyDispatched: false,
    attempts,
    errorMessage: lastError || "Timed out waiting to dispatch job event to Inngest.",
  };
}
