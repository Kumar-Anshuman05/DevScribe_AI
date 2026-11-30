import { StateGraph, END } from "@langchain/langgraph";
import { ArticleStateAnnotation } from "./state";
import type { ArticleStateType } from "./state";
import { researchAgentNode } from "./researcher";
import { planningAgentNode } from "./planner";
import { contentWriterAgentNode } from "./writer";
import { validateArticleCode } from "./codeValidator";
import { qualityReviewerAgentNode } from "./reviewer";
import { getSafeCheckpointer } from "./checkpointer";
import {
  getActivePipelineWaitBudget,
  runWithLlmTelemetryCollector,
  runWithPipelineWaitBudget,
} from "../groq/config";
import { resolveAgentModelPolicy } from "../groq/models";
import type { InstrumentedNodeKey } from "./progress";
import {
  recordNodeStart,
  recordNodeComplete,
  recordNodeFailure,
  type TelemetryDbClient,
} from "./telemetry";

export type GraphNodeFn = (
  state: ArticleStateType
) => Promise<Partial<ArticleStateType>>;

export interface GraphNodeOverrides {
  researcher?: GraphNodeFn;
  planner?: GraphNodeFn;
  writer?: GraphNodeFn;
  code_validator?: GraphNodeFn;
  reviewer?: GraphNodeFn;
  revision_counter?: GraphNodeFn;
  finalizer?: GraphNodeFn;
}

/**
 * Wraps a LangGraph node function with durable PostgreSQL telemetry.
 * Records NODE_STARTED, NODE_COMPLETED, and NODE_FAILED while preserving errors verbatim.
 */
export function withNodeTelemetry(
  nodeName: InstrumentedNodeKey,
  nodeFn: GraphNodeFn,
  db?: TelemetryDbClient
): GraphNodeFn {
  return async (state: ArticleStateType) => {
    const startRevision = state.revisionCount ?? 0;
    // revision_counter transitions state into the next revision pass
    const startTelemetryRevision =
      nodeName === "revision_counter" ? startRevision + 1 : startRevision;
    const startedAt = Date.now();

    await recordNodeStart({
      jobId: state.jobId,
      nodeName,
      revisionCount: startTelemetryRevision,
      db,
    });

    const execution = await runWithLlmTelemetryCollector(() => nodeFn(state));

    if (execution.error !== undefined) {
      await recordNodeFailure({
        jobId: state.jobId,
        nodeName,
        revisionCount: startTelemetryRevision,
        durationMs: Date.now() - startedAt,
        error: execution.error,
        llmCalls: execution.llmCalls,
        db,
      });
      throw execution.error;
    }

    const result = execution.result!;
    const completedRevision =
      typeof result?.revisionCount === "number"
        ? result.revisionCount
        : startTelemetryRevision;

    await recordNodeComplete({
      jobId: state.jobId,
      nodeName,
      revisionCount: completedRevision,
      durationMs: Date.now() - startedAt,
      llmCalls: execution.llmCalls,
      db,
    });

    return result;
  };
}

/**
 * Code Validation Node: runs deterministic AST syntax checks on the draft markdown.
 * Model registry assignment is retained for future targeted validation without unconditional LLM calls.
 */
async function codeValidationNode(state: ArticleStateType): Promise<Partial<ArticleStateType>> {
  const modelPolicy = resolveAgentModelPolicy("code_validator");
  console.log(
    `[Code Validator Node] Validating code snippets for topic: "${state.topic}" (configuredModel=${modelPolicy.primaryModel}, engine=deterministic-ast)`
  );
  const markdown = state.draftMarkdown || "";
  const validationResult = validateArticleCode(markdown);

  return {
    codeValidation: validationResult,
    status: "VALIDATING_CODE",
  };
}

/**
 * Supervisor Routing Function: Evaluates Quality Review score and loop guard.
 * Strictly requires a valid QualityReport with a numeric score.
 * Rules:
 * - Score >= 85 -> "finalize_completed"
 * - Score < 85 AND revisionCount < 2 -> "revise_draft" (increments revisionCount)
 * - Score < 85 AND revisionCount >= 2 -> "finalize_with_warnings"
 */
function routeAfterReview(state: ArticleStateType): "writer" | "finalize" {
  if (
    state.qualityReport === null ||
    state.qualityReport === undefined ||
    typeof state.qualityReport.score !== "number"
  ) {
    throw new Error("QUALITY_ROUTING_ERROR: Cannot evaluate review routing without a valid numeric quality score.");
  }

  const score = state.qualityReport.score;
  const revisionCount = state.revisionCount ?? 0;

  console.log(`[Supervisor Router] Review score: ${score}/100, Revision count: ${revisionCount}/2`);

  if (score >= 85) {
    console.log("[Supervisor Router] Quality threshold met (>= 85). Finalizing job as COMPLETED.");
    return "finalize";
  }

  if (revisionCount < 2) {
    console.log(`[Supervisor Router] Score below threshold (${score} < 85). Routing to Writer for Revision ${revisionCount + 1}.`);
    return "writer";
  }

  console.log("[Supervisor Router] Maximum revisions reached (2). Finalizing as COMPLETED_WITH_WARNINGS.");
  return "finalize";
}

/**
 * Finalization Node: sets terminal job status based on evaluated score.
 * Never defaults to successful score if qualityReport is missing.
 */
async function finalizeNode(state: ArticleStateType): Promise<Partial<ArticleStateType>> {
  if (
    state.qualityReport === null ||
    state.qualityReport === undefined ||
    typeof state.qualityReport.score !== "number"
  ) {
    throw new Error("FINALIZATION_ERROR: Cannot finalize job without a valid numeric quality score.");
  }

  const score = state.qualityReport.score;
  const terminalStatus = score >= 85 ? "COMPLETED" : "COMPLETED_WITH_WARNINGS";

  return {
    status: terminalStatus,
  };
}

/**
 * Pre-revision state updater to increment revision counter before re-invoking writer.
 */
async function revisionCounterNode(state: ArticleStateType): Promise<Partial<ArticleStateType>> {
  return {
    revisionCount: (state.revisionCount ?? 0) + 1,
    status: "WRITING",
  };
}

/**
 * Constructs and compiles the LangGraph Multi-Agent Workflow.
 * Durable PostgreSQL checkpointer is required; fails fast if not available.
 */
export async function createDevScribeAgentGraph(options?: {
  nodes?: GraphNodeOverrides;
  checkpointer?: Awaited<ReturnType<typeof getSafeCheckpointer>>;
  telemetryDb?: TelemetryDbClient;
}) {
  const nodes = options?.nodes;
  const telemetryDb = options?.telemetryDb;

  const workflow = new StateGraph(ArticleStateAnnotation)
    // 1. Add Instrumented Agent Nodes
    .addNode(
      "researcher",
      withNodeTelemetry("researcher", nodes?.researcher ?? researchAgentNode, telemetryDb)
    )
    .addNode(
      "planner",
      withNodeTelemetry("planner", nodes?.planner ?? planningAgentNode, telemetryDb)
    )
    .addNode(
      "writer",
      withNodeTelemetry("writer", nodes?.writer ?? contentWriterAgentNode, telemetryDb)
    )
    .addNode(
      "code_validator",
      withNodeTelemetry(
        "code_validator",
        nodes?.code_validator ?? codeValidationNode,
        telemetryDb
      )
    )
    .addNode(
      "reviewer",
      withNodeTelemetry("reviewer", nodes?.reviewer ?? qualityReviewerAgentNode, telemetryDb)
    )
    .addNode(
      "revision_counter",
      withNodeTelemetry(
        "revision_counter",
        nodes?.revision_counter ?? revisionCounterNode,
        telemetryDb
      )
    )
    .addNode("finalizer", nodes?.finalizer ?? finalizeNode)

    // 2. Add Fixed Edges
    .addEdge("__start__", "researcher")
    .addEdge("researcher", "planner")
    .addEdge("planner", "writer")
    .addEdge("writer", "code_validator")
    .addEdge("code_validator", "reviewer")

    // 3. Add Conditional Quality Routing Edge
    .addConditionalEdges("reviewer", routeAfterReview, {
      writer: "revision_counter",
      finalize: "finalizer",
    })
    .addEdge("revision_counter", "writer")
    .addEdge("finalizer", END);

  // Enforce durable PostgreSQL checkpointer unconditionally
  const checkpointer = options?.checkpointer ?? (await getSafeCheckpointer());
  const compiled = workflow.compile({ checkpointer });

  // Scope one shared 120s rate-limit wait budget to each full workflow invocation
  // (reusing an outer budget if already active, and never resetting across revision loops)
  const originalInvoke = compiled.invoke.bind(compiled);
  compiled.invoke = ((input: any, config?: any) => {
    if (getActivePipelineWaitBudget()) {
      return originalInvoke(input, config);
    }
    return runWithPipelineWaitBudget(() => originalInvoke(input, config));
  }) as typeof compiled.invoke;

  return compiled;
}
