import { inngest } from "../client";
import { NonRetriableError } from "inngest";
import prisma from "@/lib/prisma";
import { createDevScribeAgentGraph } from "@/lib/agents/graph";
import { runWithPipelineWaitBudget } from "@/lib/groq/config";
import { INITIAL_JOB_PROGRESS } from "@/lib/agents/progress";
import { recordSupervisorStart } from "@/lib/agents/telemetry";
import { processPendingWebhookDeliveries } from "@/lib/webhooks/dispatcher";

/**
 * Persists terminal failure state atomically and generates outbox event for webhook dispatch.
 * Fully idempotent and safe under repeated or concurrent invocations.
 * Guards against overwriting already completed jobs.
 * Ensures failure outbox event deduplication.
 * Does not swallow persistence errors so Inngest retry/recovery can observe them.
 */
export async function handleJobFailure(jobId: string, errorMsg: string) {
  let shouldDispatchWebhooks = false;

  await prisma.$transaction(async (tx) => {
    // 1. Atomic conditional update: only transition if not already terminal (COMPLETED, COMPLETED_WITH_WARNINGS, FAILED)
    const updateResult = await tx.generationJob.updateMany({
      where: {
        id: jobId,
        status: {
          notIn: ["COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED"],
        },
      },
      data: {
        status: "FAILED",
        errorMessage: errorMsg,
        completedAt: new Date(),
      },
    });

    if (updateResult.count === 0) {
      // Job was not updated; inspect current state
      const existingJob = await tx.generationJob.findUnique({
        where: { id: jobId },
      });

      if (!existingJob) {
        console.warn(`[Inngest Failure Handler] Job ${jobId} not found, skipping failure persistence.`);
        return;
      }

      // Guard: Late failure MUST NEVER overwrite an already completed job
      if (existingJob.status === "COMPLETED" || existingJob.status === "COMPLETED_WITH_WARNINGS") {
        console.warn(`[Inngest Failure Handler] Ignored late failure callback for already completed job ${jobId}.`);
        return;
      }

      // Genuine idempotency: Job is already FAILED. Verify outbox event and repair if missing
      if (existingJob.status === "FAILED") {
        const existingOutbox = await tx.outboxEvent.findFirst({
          where: {
            aggregateType: "GenerationJob",
            aggregateId: jobId,
            eventType: "job.failed",
          },
        });

        if (!existingOutbox) {
          console.log(`[Inngest Failure Handler] Repairing missing job.failed outbox event for job ${jobId}.`);
          try {
            await tx.outboxEvent.create({
              data: {
                aggregateType: "GenerationJob",
                aggregateId: jobId,
                eventType: "job.failed",
                payload: {
                  jobId,
                  error: existingJob.errorMessage || errorMsg,
                  status: "FAILED",
                  failedAt: (existingJob.completedAt || new Date()).toISOString(),
                },
                status: "PENDING",
              },
            });
            shouldDispatchWebhooks = true;
          } catch (err: any) {
            if (err.code !== "P2002") {
              throw err;
            }
          }
        }
        // Strictly avoid duplicate telemetry (NODE_FAILED generationEvent)
        return;
      }
    }

    // Successfully transitioned to FAILED
    // 2. Atomically insert deduplicated Webhook OutboxEvent
    const existingOutbox = await tx.outboxEvent.findFirst({
      where: {
        aggregateType: "GenerationJob",
        aggregateId: jobId,
        eventType: "job.failed",
      },
    });

    if (!existingOutbox) {
      try {
        await tx.outboxEvent.create({
          data: {
            aggregateType: "GenerationJob",
            aggregateId: jobId,
            eventType: "job.failed",
            payload: {
              jobId,
              error: errorMsg,
              status: "FAILED",
              failedAt: new Date().toISOString(),
            },
            status: "PENDING",
          },
        });
        shouldDispatchWebhooks = true;
      } catch (err: any) {
        if (err.code !== "P2002") {
          throw err;
        }
      }
    }

    // 3. Atomically record NODE_FAILED generation event for telemetry
    await tx.generationEvent.create({
      data: {
        jobId,
        agentName: "supervisor",
        eventType: "NODE_FAILED",
        errorMessage: errorMsg,
        stateSnapshot: { stage: "WORKFLOW_FAILED" },
      },
    });
    // 4. Trigger Webhook Dispatcher if outbox event was created or repaired
    shouldDispatchWebhooks = true;
  }, { maxWait: 15000, timeout: 30000 });

  // 4. Trigger Webhook Dispatcher if outbox event was created or repaired
  if (shouldDispatchWebhooks) {
    const workerId = `inngest-failure-worker-${Date.now()}`;
    await processPendingWebhookDeliveries(workerId);
  }
}

/**
 * Atomically transitions a non-terminal job to COMPLETED / COMPLETED_WITH_WARNINGS,
 * inserts at most one Article, and commits the deduplicated job.completed OutboxEvent.
 */
export async function persistCompletedJobArticle(
  job: {
    id: string;
    userId: string;
    topic: string;
    contentType: any;
    primaryLanguage: string | null;
    frameworks: string[];
  },
  agentOutput: {
    draftMarkdown?: string | null;
    qualityReport?: { score: number; [key: string]: any } | null;
    outline?: { title?: string; summary?: string } | null;
    research?: any;
    revisionCount?: number;
  }
): Promise<{ persisted: boolean; terminalStatus: "COMPLETED" | "COMPLETED_WITH_WARNINGS" }> {
  const markdown = agentOutput.draftMarkdown;
  if (!markdown || !markdown.trim()) {
    throw new Error("WORKFLOW_EXECUTION_ERROR: Pipeline generated an empty draft article.");
  }

  if (!agentOutput.qualityReport || typeof agentOutput.qualityReport.score !== "number") {
    throw new Error("WORKFLOW_EXECUTION_ERROR: Pipeline completed without a valid QualityReport.");
  }

  const qualityScore = agentOutput.qualityReport.score;
  const terminalStatus = qualityScore >= 85 ? "COMPLETED" : "COMPLETED_WITH_WARNINGS";
  const wordCount = markdown.split(/\s+/).filter(Boolean).length;
  const readingTimeMinutes = Math.max(1, Math.round(wordCount / 200));

  const slugBase = job.topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "");
  const slug = `${slugBase}-${job.id.slice(0, 8)}`;

  let persisted = false;

  await prisma.$transaction(async (tx) => {
    // Atomic conditional transition: only transition if not already terminal (COMPLETED, COMPLETED_WITH_WARNINGS, FAILED)
    const updateResult = await tx.generationJob.updateMany({
      where: {
        id: job.id,
        status: {
          notIn: ["COMPLETED", "COMPLETED_WITH_WARNINGS", "FAILED"],
        },
      },
      data: {
        status: terminalStatus,
        progress: 100,
        revisionCount: agentOutput.revisionCount || 0,
        completedAt: new Date(),
      },
    });

    if (updateResult.count === 0) {
      // Late completion: Job is already FAILED, or already COMPLETED by another execution.
      // A late completion must NEVER overwrite a failed job or duplicate the article!
      console.warn(
        `[Inngest Generation Workflow] Ignored late completion for job ${job.id}; job is already terminal.`
      );
      return;
    }

    // 2. Insert Article (idempotent guard on unique jobId)
    let article = await tx.article.findUnique({
      where: { jobId: job.id },
    });

    if (!article) {
      article = await tx.article.create({
        data: {
          jobId: job.id,
          userId: job.userId,
          title: agentOutput.outline?.title || job.topic,
          slug,
          summary: agentOutput.outline?.summary || `Technical deep dive into ${job.topic}`,
          metaDescription: (agentOutput.outline?.summary || `Technical guide on ${job.topic}`).slice(0, 160),
          contentMarkdown: markdown,
          tags: [job.contentType, job.primaryLanguage, ...(job.frameworks || [])].filter(Boolean) as string[],
          qualityScore,
          qualityReport: (agentOutput.qualityReport as any) || {},
          groundingMetadata: (agentOutput.research as any) || {},
          wordCount,
          readingTimeMinutes,
        },
      });
    }

    // 3. Atomically commit Webhook OutboxEvent (idempotent with P2002 handling)
    const existingOutbox = await tx.outboxEvent.findFirst({
      where: {
        aggregateType: "GenerationJob",
        aggregateId: job.id,
        eventType: "job.completed",
      },
    });

    if (!existingOutbox) {
      try {
        await tx.outboxEvent.create({
          data: {
            aggregateType: "GenerationJob",
            aggregateId: job.id,
            eventType: "job.completed",
            payload: {
              jobId: job.id,
              articleId: article.id,
              slug: article.slug,
              title: article.title,
              qualityScore: article.qualityScore,
              status: terminalStatus,
              wordCount: article.wordCount,
              completedAt: new Date().toISOString(),
            },
            status: "PENDING",
          },
        });
      } catch (err: any) {
        if (err.code !== "P2002") {
          throw err;
        }
      }
    }

    persisted = true;
  }, { maxWait: 15000, timeout: 30000 });

  return { persisted, terminalStatus };
}

export const generationWorkflow = inngest.createFunction(
  {
    id: "generate-technical-article",
    name: "Generate Technical Article or Tutorial",
    concurrency: {
      limit: 1, // Serialize pipeline execution to respect Groq TPM quota
    },
    retries: 2,
    onFailure: async ({ event, error }) => {
      const originalEvent = (event.data as any)?.event;
      const jobId = originalEvent?.data?.jobId;
      const errorMsg = error?.message || (event.data as any)?.error?.message || "Generation workflow execution failed.";

      if (jobId) {
        console.error(`[Inngest Workflow] Permanent failure triggered for job ${jobId}: ${errorMsg}`);
        await handleJobFailure(jobId, errorMsg);
      }
    },
  },
  { event: "devscribe/job.created" },
  async ({ event, step }) => {
    const { jobId, threadId, userId } = event.data || {};

    if (!jobId) {
      throw new NonRetriableError("Generation workflow aborted: Event payload is missing mandatory 'jobId'.");
    }

    // Step 1: Verify Job & Update Status to RESEARCHING
    const job = await step.run("initialize-job-state", async () => {
      const existingJob = await prisma.generationJob.findUnique({
        where: { id: jobId },
      });

      if (!existingJob) {
        throw new NonRetriableError(`GenerationJob ${jobId} not found in database.`);
      }

      if (
        existingJob.status === "COMPLETED" ||
        existingJob.status === "COMPLETED_WITH_WARNINGS" ||
        existingJob.status === "FAILED"
      ) {
        return existingJob;
      }

      return await prisma.generationJob.update({
        where: { id: jobId },
        data: {
          status: existingJob.status === "QUEUED" ? "RESEARCHING" : existingJob.status,
          startedAt: existingJob.startedAt || new Date(),
          progress: Math.max(existingJob.progress ?? 0, INITIAL_JOB_PROGRESS),
        },
      });
    });

    if (
      job.status === "COMPLETED" ||
      job.status === "COMPLETED_WITH_WARNINGS" ||
      job.status === "FAILED"
    ) {
      return { status: "ALREADY_TERMINAL", terminalStatus: job.status, jobId: job.id };
    }

    // Step 2: Execute LangGraph Multi-Agent Workflow
    const agentOutput = await step.run("execute-multi-agent-pipeline", async () => {
      // Strictly verify that the parent GenerationJob still exists before recording telemetry
      const currentJob = await prisma.generationJob.findUnique({
        where: { id: job.id },
      });

      if (!currentJob) {
        throw new NonRetriableError(
          `GenerationJob ${job.id} no longer exists in database. Aborting pipeline execution.`
        );
      }

      // Record NODE_STARTED generation event idempotently with verified foreign key job.id
      try {
        await recordSupervisorStart(job.id);
      } catch (err: any) {
        if (err.code === "P2003") {
          throw new NonRetriableError(
            `Foreign key constraint violated on generationEvent: Job ${job.id} does not exist in generation_jobs.`
          );
        }
        throw err;
      }

      const graph = await createDevScribeAgentGraph();

      const initialState = {
        jobId: job.id,
        threadId: currentJob.threadId || threadId,
        userId: currentJob.userId,
        topic: currentJob.topic,
        contentType: currentJob.contentType,
        targetAudience: currentJob.targetAudience,
        tone: currentJob.tone,
        targetWordCount: currentJob.targetWordCount,
        primaryLanguage: currentJob.primaryLanguage,
        frameworks: currentJob.frameworks,
        additionalGuidelines: currentJob.additionalGuidelines,
        revisionCount: 0,
        status: "RESEARCHING" as const,
      };

      const finalState = await runWithPipelineWaitBudget(() =>
        graph.invoke(initialState, {
          configurable: { thread_id: currentJob.threadId || threadId },
        })
      );

      return finalState;
    });

    // Step 3: Atomic Transaction — Insert Article + Update Job + Commit Webhook OutboxEvent
    const persistenceResult = await step.run("persist-article-and-outbox", async () => {
      return persistCompletedJobArticle(job, agentOutput);
    });

    // Step 4: Trigger Outbound Webhook Delivery Dispatcher
    await step.run("trigger-webhook-dispatch", async () => {
      const workerId = `inngest-worker-${Date.now()}`;
      await processPendingWebhookDeliveries(workerId);
    });

    return { success: true, jobId: job.id, status: persistenceResult.terminalStatus };
  }
);
