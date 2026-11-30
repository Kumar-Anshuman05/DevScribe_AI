import prisma from "@/lib/prisma";
import type { GroqCallTelemetry } from "../groq/config";
import {
  type InstrumentedNodeKey,
  MAX_PRE_PERSIST_PROGRESS,
  TERMINAL_JOB_STATUSES,
  getStageProgressTarget,
} from "./progress";

export interface TelemetryDbClient {
  generationJob: {
    findUnique: (args: any) => Promise<any>;
  };
  generationEvent: {
    findMany: (args: any) => Promise<any[]>;
    create: (args: any) => Promise<any>;
  };
  $executeRaw: (strings: TemplateStringsArray, ...values: any[]) => Promise<number>;
}

export interface NodeTelemetryContext {
  jobId?: string | null;
  nodeName: InstrumentedNodeKey;
  revisionCount?: number;
  durationMs?: number;
  error?: unknown;
  llmCalls?: GroqCallTelemetry[];
  db?: TelemetryDbClient;
}

function summarizeLlmTelemetry(llmCalls?: GroqCallTelemetry[]) {
  if (!llmCalls || llmCalls.length === 0) {
    return { inputTokens: null, outputTokens: null, llmCalls: undefined };
  }

  let inputSum = 0;
  let outputSum = 0;
  let hasInput = false;
  let hasOutput = false;

  for (const call of llmCalls) {
    if (typeof call.promptTokens === "number") {
      inputSum += call.promptTokens;
      hasInput = true;
    }
    if (typeof call.completionTokens === "number") {
      outputSum += call.completionTokens;
      hasOutput = true;
    }
  }

  return {
    inputTokens: hasInput ? inputSum : null,
    outputTokens: hasOutput ? outputSum : null,
    llmCalls,
  };
}

export interface TelemetryOutcome {
  recorded: boolean;
  jobUpdated: boolean;
  skippedReason?: string;
}

const STAGE_RANK: Record<string, number> = {
  QUEUED: 0,
  RESEARCHING: 1,
  PLANNING: 2,
  WRITING: 3,
  VALIDATING_CODE: 4,
  REVIEWING: 5,
};

function getSafeRevision(revisionCount?: number): number {
  return Math.max(0, Math.floor(revisionCount ?? 0));
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error || "Unknown node execution error");
}

function getEventRevision(evt: any): number {
  const rev = evt?.stateSnapshot?.revisionCount;
  return typeof rev === "number" && Number.isFinite(rev) && rev >= 0 ? Math.floor(rev) : 0;
}

async function applyMonotonicJobProgress(
  db: TelemetryDbClient,
  jobId: string,
  stage: string,
  targetProgress: number,
  safeRevision: number
): Promise<boolean> {
  const targetRank = STAGE_RANK[stage] ?? 1;
  const affectedRows = await db.$executeRaw`
    UPDATE "generation_jobs"
    SET
      "status" = CASE
        WHEN ${safeRevision} > "revisionCount" THEN ${stage}::"JobStatus"
        WHEN "status" = 'QUEUED'::"JobStatus" THEN ${stage}::"JobStatus"
        WHEN "status" = 'RESEARCHING'::"JobStatus" AND ${targetRank} >= 1 THEN ${stage}::"JobStatus"
        WHEN "status" = 'PLANNING'::"JobStatus" AND ${targetRank} >= 2 THEN ${stage}::"JobStatus"
        WHEN "status" = 'WRITING'::"JobStatus" AND ${targetRank} >= 3 THEN ${stage}::"JobStatus"
        WHEN "status" = 'VALIDATING_CODE'::"JobStatus" AND ${targetRank} >= 4 THEN ${stage}::"JobStatus"
        WHEN "status" = 'REVIEWING'::"JobStatus" AND ${targetRank} >= 5 THEN ${stage}::"JobStatus"
        ELSE "status"
      END,
      "progress" = LEAST(${MAX_PRE_PERSIST_PROGRESS}, GREATEST("progress", ${targetProgress})),
      "revisionCount" = GREATEST("revisionCount", ${safeRevision}),
      "updatedAt" = NOW()
    WHERE "id" = ${jobId}::uuid
      AND "status" NOT IN ('COMPLETED'::"JobStatus", 'COMPLETED_WITH_WARNINGS'::"JobStatus", 'FAILED'::"JobStatus")
  `;

  return Number(affectedRows) > 0;
}

async function getJobAndRecentNodeEvents(
  db: TelemetryDbClient,
  jobId: string,
  agentName: string
) {
  const [job, events] = await Promise.all([
    db.generationJob.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        status: true,
        progress: true,
        revisionCount: true,
      },
    }),
    db.generationEvent.findMany({
      where: { jobId, agentName },
      orderBy: { createdAt: "desc" },
      take: 25,
    }),
  ]);

  if (!job) {
    return { job: null, events: [] as any[] };
  }

  return { job, events };
}

/**
 * Records node entry idempotently per (jobId, nodeName, revisionCount) and advances job progress monotonically.
 * Telemetry failures are isolated so they never mask or interrupt generation execution.
 */
export async function recordNodeStart(
  ctx: NodeTelemetryContext
): Promise<TelemetryOutcome> {
  if (!ctx.jobId) {
    return { recorded: false, jobUpdated: false, skippedReason: "MISSING_JOB_ID" };
  }

  const db = ctx.db ?? (prisma as unknown as TelemetryDbClient);
  const safeRevision = getSafeRevision(ctx.revisionCount);
  const target = getStageProgressTarget(ctx.nodeName, "start", safeRevision);

  try {
    const { job, events } = await getJobAndRecentNodeEvents(db, ctx.jobId, ctx.nodeName);
    if (!job) {
      return { recorded: false, jobUpdated: false, skippedReason: "JOB_NOT_FOUND" };
    }

    if (TERMINAL_JOB_STATUSES.has(job.status)) {
      return { recorded: false, jobUpdated: false, skippedReason: "TERMINAL_JOB" };
    }

    // Never allow a replayed earlier revision to downgrade job progress/events after a higher revision started
    if (safeRevision < (job.revisionCount ?? 0)) {
      return { recorded: false, jobUpdated: false, skippedReason: "STALE_REVISION" };
    }

    const passEvents = events.filter((e) => getEventRevision(e) === safeRevision);
    const hasCompleted = passEvents.some((e) => e.eventType === "NODE_COMPLETED");
    if (hasCompleted) {
      return { recorded: false, jobUpdated: false, skippedReason: "ALREADY_COMPLETED" };
    }

    // Do not update status back to an earlier stage in the same revision
    const currentRank = STAGE_RANK[job.status] ?? 0;
    const targetRank = STAGE_RANK[target.stage] ?? 0;
    if (safeRevision === (job.revisionCount ?? 0) && currentRank > targetRank) {
      return { recorded: false, jobUpdated: false, skippedReason: "STAGE_ALREADY_PASSED" };
    }

    const jobUpdated = await applyMonotonicJobProgress(
      db,
      ctx.jobId,
      target.stage,
      target.progress,
      safeRevision
    );

    if (!jobUpdated) {
      return { recorded: false, jobUpdated: false, skippedReason: "TERMINAL_OR_MISSING_RACE" };
    }

    const latestPassEvent = passEvents[0];
    if (latestPassEvent?.eventType === "NODE_STARTED") {
      return { recorded: false, jobUpdated, skippedReason: "ALREADY_STARTED" };
    }

    await db.generationEvent.create({
      data: {
        jobId: ctx.jobId,
        agentName: ctx.nodeName,
        eventType: "NODE_STARTED",
        stateSnapshot: {
          stage: target.stage,
          progress: Math.max(job.progress ?? 0, target.progress),
          revisionCount: safeRevision,
        },
      },
    });

    return { recorded: true, jobUpdated };
  } catch (err: any) {
    console.warn(`[Agent Telemetry] Non-fatal error in recordNodeStart(${ctx.nodeName}): ${err?.message || err}`);
    return { recorded: false, jobUpdated: false, skippedReason: "TELEMETRY_ERROR" };
  }
}

/**
 * Records successful node completion idempotently per (jobId, nodeName, revisionCount)
 * and advances monotonic job progress without ever touching 100%.
 */
export async function recordNodeComplete(
  ctx: NodeTelemetryContext
): Promise<TelemetryOutcome> {
  if (!ctx.jobId) {
    return { recorded: false, jobUpdated: false, skippedReason: "MISSING_JOB_ID" };
  }

  const db = ctx.db ?? (prisma as unknown as TelemetryDbClient);
  const safeRevision = getSafeRevision(ctx.revisionCount);
  const target = getStageProgressTarget(ctx.nodeName, "complete", safeRevision);

  try {
    const { job, events } = await getJobAndRecentNodeEvents(db, ctx.jobId, ctx.nodeName);
    if (!job) {
      return { recorded: false, jobUpdated: false, skippedReason: "JOB_NOT_FOUND" };
    }

    if (TERMINAL_JOB_STATUSES.has(job.status)) {
      return { recorded: false, jobUpdated: false, skippedReason: "TERMINAL_JOB" };
    }

    if (safeRevision < (job.revisionCount ?? 0)) {
      return { recorded: false, jobUpdated: false, skippedReason: "STALE_REVISION" };
    }

    const passEvents = events.filter((e) => getEventRevision(e) === safeRevision);
    const hasCompleted = passEvents.some((e) => e.eventType === "NODE_COMPLETED");
    if (hasCompleted) {
      return { recorded: false, jobUpdated: false, skippedReason: "ALREADY_COMPLETED" };
    }

    const jobUpdated = await applyMonotonicJobProgress(
      db,
      ctx.jobId,
      target.stage,
      target.progress,
      safeRevision
    );

    if (!jobUpdated) {
      return { recorded: false, jobUpdated: false, skippedReason: "TERMINAL_OR_MISSING_RACE" };
    }

    const safeDurationMs =
      typeof ctx.durationMs === "number" && Number.isFinite(ctx.durationMs)
        ? Math.max(0, Math.round(ctx.durationMs))
        : null;
    const tokenSummary = summarizeLlmTelemetry(ctx.llmCalls);

    await db.generationEvent.create({
      data: {
        jobId: ctx.jobId,
        agentName: ctx.nodeName,
        eventType: "NODE_COMPLETED",
        inputTokens: tokenSummary.inputTokens,
        outputTokens: tokenSummary.outputTokens,
        durationMs: safeDurationMs,
        stateSnapshot: {
          stage: target.stage,
          progress: Math.max(job.progress ?? 0, target.progress),
          revisionCount: safeRevision,
          ...(tokenSummary.llmCalls ? { llmCalls: tokenSummary.llmCalls } : {}),
        },
      },
    });

    return { recorded: true, jobUpdated };
  } catch (err: any) {
    console.warn(`[Agent Telemetry] Non-fatal error in recordNodeComplete(${ctx.nodeName}): ${err?.message || err}`);
    return { recorded: false, jobUpdated: false, skippedReason: "TELEMETRY_ERROR" };
  }
}

/**
 * Records node failure event for observability without prematurely flipping GenerationJob.status to FAILED
 * (allowing Inngest retries to execute before onFailure commits terminal failure).
 */
export async function recordNodeFailure(
  ctx: NodeTelemetryContext
): Promise<TelemetryOutcome> {
  if (!ctx.jobId) {
    return { recorded: false, jobUpdated: false, skippedReason: "MISSING_JOB_ID" };
  }

  const db = ctx.db ?? (prisma as unknown as TelemetryDbClient);
  const safeRevision = getSafeRevision(ctx.revisionCount);
  const target = getStageProgressTarget(ctx.nodeName, "start", safeRevision);
  const errorMessage = getErrorMessage(ctx.error);

  try {
    const { job, events } = await getJobAndRecentNodeEvents(db, ctx.jobId, ctx.nodeName);
    if (!job) {
      return { recorded: false, jobUpdated: false, skippedReason: "JOB_NOT_FOUND" };
    }

    if (TERMINAL_JOB_STATUSES.has(job.status)) {
      return { recorded: false, jobUpdated: false, skippedReason: "TERMINAL_JOB" };
    }

    const passEvents = events.filter((e) => getEventRevision(e) === safeRevision);
    const latestPassEvent = passEvents[0];
    if (
      latestPassEvent?.eventType === "NODE_FAILED" &&
      latestPassEvent?.errorMessage === errorMessage
    ) {
      return { recorded: false, jobUpdated: false, skippedReason: "ALREADY_FAILED" };
    }

    const safeDurationMs =
      typeof ctx.durationMs === "number" && Number.isFinite(ctx.durationMs)
        ? Math.max(0, Math.round(ctx.durationMs))
        : null;
    const tokenSummary = summarizeLlmTelemetry(ctx.llmCalls);

    await db.generationEvent.create({
      data: {
        jobId: ctx.jobId,
        agentName: ctx.nodeName,
        eventType: "NODE_FAILED",
        inputTokens: tokenSummary.inputTokens,
        outputTokens: tokenSummary.outputTokens,
        durationMs: safeDurationMs,
        errorMessage,
        stateSnapshot: {
          stage: target.stage,
          progress: job.progress ?? target.progress,
          revisionCount: safeRevision,
          ...(tokenSummary.llmCalls ? { llmCalls: tokenSummary.llmCalls } : {}),
        },
      },
    });

    return { recorded: true, jobUpdated: false };
  } catch (err: any) {
    console.warn(`[Agent Telemetry] Non-fatal error in recordNodeFailure(${ctx.nodeName}): ${err?.message || err}`);
    return { recorded: false, jobUpdated: false, skippedReason: "TELEMETRY_ERROR" };
  }
}

/**
 * Records pipeline initialization supervisor event idempotently once per job.
 * Preserves P2003 foreign key check for missing parent job integrity.
 */
export async function recordSupervisorStart(
  jobId: string,
  db: TelemetryDbClient = prisma as unknown as TelemetryDbClient
): Promise<boolean> {
  const existing = await db.generationEvent.findMany({
    where: {
      jobId,
      agentName: "supervisor",
    },
    orderBy: { createdAt: "desc" },
    take: 5,
  });

  if (existing.some((e) => e.eventType === "NODE_STARTED")) {
    return false;
  }

  await db.generationEvent.create({
    data: {
      jobId,
      agentName: "supervisor",
      eventType: "NODE_STARTED",
      stateSnapshot: { stage: "PIPELINE_START", revisionCount: 0 },
    },
  });

  return true;
}
