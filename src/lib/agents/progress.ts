export type AgentCardKey =
  | "researcher"
  | "planner"
  | "writer"
  | "code_validator"
  | "reviewer";

export type InstrumentedNodeKey = AgentCardKey | "revision_counter";

export type AgentCardVisualStatus = "Pending" | "Running" | "Completed" | "Failed";

export type ActiveStageStatus =
  | "RESEARCHING"
  | "PLANNING"
  | "WRITING"
  | "VALIDATING_CODE"
  | "REVIEWING";

export type TerminalJobStatus =
  | "COMPLETED"
  | "COMPLETED_WITH_WARNINGS"
  | "FAILED";

export const INITIAL_JOB_PROGRESS = 10;
export const MAX_PRE_PERSIST_PROGRESS = 98;

export const TERMINAL_JOB_STATUS_LIST = [
  "COMPLETED",
  "COMPLETED_WITH_WARNINGS",
  "FAILED",
] as const;

export const TERMINAL_JOB_STATUSES = new Set<string>(TERMINAL_JOB_STATUS_LIST);

export interface PipelineAgentDefinition {
  key: AgentCardKey;
  name: string;
  stage: ActiveStageStatus;
}

export const PIPELINE_AGENT_STAGES: readonly PipelineAgentDefinition[] = [
  { key: "researcher", name: "Research Agent", stage: "RESEARCHING" },
  { key: "planner", name: "Planning Agent", stage: "PLANNING" },
  { key: "writer", name: "Content Writer", stage: "WRITING" },
  { key: "code_validator", name: "AST Code Validator", stage: "VALIDATING_CODE" },
  { key: "reviewer", name: "Quality Reviewer", stage: "REVIEWING" },
] as const;

const STAGE_TO_INDEX: Record<string, number> = {
  RESEARCHING: 0,
  PLANNING: 1,
  WRITING: 2,
  VALIDATING_CODE: 3,
  REVIEWING: 4,
};

const AGENT_TO_INDEX: Record<string, number> = {
  researcher: 0,
  planner: 1,
  writer: 2,
  code_validator: 3,
  reviewer: 4,
};

export interface StageProgressTarget {
  stage: ActiveStageStatus;
  progress: number;
}

const INITIAL_PASS_TARGETS: Record<
  InstrumentedNodeKey,
  { stage: ActiveStageStatus; start: number; complete: number }
> = {
  researcher: { stage: "RESEARCHING", start: 15, complete: 25 },
  planner: { stage: "PLANNING", start: 25, complete: 40 },
  writer: { stage: "WRITING", start: 40, complete: 60 },
  code_validator: { stage: "VALIDATING_CODE", start: 60, complete: 75 },
  reviewer: { stage: "REVIEWING", start: 75, complete: 90 },
  revision_counter: { stage: "WRITING", start: 90, complete: 90 },
};

const REVISION_ONE_TARGETS: Record<
  InstrumentedNodeKey,
  { stage: ActiveStageStatus; start: number; complete: number }
> = {
  researcher: { stage: "RESEARCHING", start: 15, complete: 25 },
  planner: { stage: "PLANNING", start: 25, complete: 40 },
  revision_counter: { stage: "WRITING", start: 90, complete: 90 },
  writer: { stage: "WRITING", start: 91, complete: 92 },
  code_validator: { stage: "VALIDATING_CODE", start: 92, complete: 93 },
  reviewer: { stage: "REVIEWING", start: 93, complete: 94 },
};

const REVISION_TWO_PLUS_TARGETS: Record<
  InstrumentedNodeKey,
  { stage: ActiveStageStatus; start: number; complete: number }
> = {
  researcher: { stage: "RESEARCHING", start: 15, complete: 25 },
  planner: { stage: "PLANNING", start: 25, complete: 40 },
  revision_counter: { stage: "WRITING", start: 94, complete: 94 },
  writer: { stage: "WRITING", start: 95, complete: 96 },
  code_validator: { stage: "VALIDATING_CODE", start: 96, complete: 97 },
  reviewer: { stage: "REVIEWING", start: 97, complete: 98 },
};

/**
 * Computes the monotonic target job status and progress percentage for a graph node execution.
 * Progress strictly remains below 100% until article persistence commits.
 */
export function getStageProgressTarget(
  nodeKey: InstrumentedNodeKey,
  phase: "start" | "complete",
  revisionCount = 0
): StageProgressTarget {
  const safeRevision = Math.max(0, Math.floor(revisionCount || 0));
  const table =
    safeRevision === 0
      ? INITIAL_PASS_TARGETS
      : safeRevision === 1
      ? REVISION_ONE_TARGETS
      : REVISION_TWO_PLUS_TARGETS;

  const entry = table[nodeKey];
  const rawProgress = phase === "start" ? entry.start : entry.complete;
  return {
    stage: entry.stage,
    progress: Math.min(MAX_PRE_PERSIST_PROGRESS, rawProgress),
  };
}

export interface TelemetryEventSummary {
  id?: string;
  agentName: string;
  eventType: string;
  durationMs?: number | null;
  errorMessage?: string | null;
  stateSnapshot?: Record<string, unknown> | null;
  createdAt: string;
}

export interface PipelineStateInput {
  status: string;
  revisionCount: number;
  errorMessage?: string | null;
  events: TelemetryEventSummary[];
}

export interface DerivedAgentState {
  key: AgentCardKey;
  name: string;
  stage: ActiveStageStatus;
  status: AgentCardVisualStatus;
  lastDurationMs: number | null;
  errorMessage: string | null;
  revision: number | null;
}

export interface DerivedPipelineTelemetry {
  agents: DerivedAgentState[];
  activeAgentName: string | null;
  failedAgentKey: AgentCardKey | null;
  failedAgentName: string | null;
  lastEventAt: string | null;
  effectiveRevisionCount: number;
}

function getEventRevision(event: TelemetryEventSummary): number {
  const rev = event.stateSnapshot?.revisionCount;
  return typeof rev === "number" && Number.isFinite(rev) && rev >= 0 ? Math.floor(rev) : 0;
}

function getEventTypeOrder(eventType: string): number {
  if (eventType === "NODE_STARTED") return 0;
  if (eventType === "NODE_COMPLETED") return 1;
  if (eventType === "NODE_FAILED") return 2;
  return 3;
}

function getAgentSortOrder(agentName: string): number {
  if (agentName === "supervisor") return -1;
  if (agentName in AGENT_TO_INDEX) return AGENT_TO_INDEX[agentName];
  if (agentName === "revision_counter") return 5;
  return 6;
}

/**
 * Sorts telemetry events chronologically while deterministically breaking sub-millisecond ties
 * using revision number, pipeline node order, and lifecycle event order.
 */
export function sortEventsChronologically(
  events: TelemetryEventSummary[]
): TelemetryEventSummary[] {
  return [...events].sort((a, b) => {
    const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (timeDiff !== 0) return timeDiff;

    const revDiff = getEventRevision(a) - getEventRevision(b);
    if (revDiff !== 0) return revDiff;

    const agentDiff = getAgentSortOrder(a.agentName) - getAgentSortOrder(b.agentName);
    if (agentDiff !== 0) return agentDiff;

    return getEventTypeOrder(a.eventType) - getEventTypeOrder(b.eventType);
  });
}

function isFiveAgentKey(name: string): name is AgentCardKey {
  return name in AGENT_TO_INDEX;
}

function getLatestAgentEvent(
  chronologicalEvents: TelemetryEventSummary[],
  agentKey: AgentCardKey,
  revision: number
): TelemetryEventSummary | undefined {
  for (let i = chronologicalEvents.length - 1; i >= 0; i -= 1) {
    const evt = chronologicalEvents[i];
    if (evt.agentName === agentKey && getEventRevision(evt) === revision) {
      return evt;
    }
  }
  return undefined;
}

function getLatestCompletedEvent(
  chronologicalEvents: TelemetryEventSummary[],
  agentKey: AgentCardKey,
  revision?: number
): TelemetryEventSummary | undefined {
  for (let i = chronologicalEvents.length - 1; i >= 0; i -= 1) {
    const evt = chronologicalEvents[i];
    if (evt.agentName !== agentKey || evt.eventType !== "NODE_COMPLETED") {
      continue;
    }
    if (revision === undefined || getEventRevision(evt) === revision) {
      return evt;
    }
  }
  return undefined;
}

/**
 * Derives live UI state for all five agents from authoritative job status and persisted events.
 * During revision loops, loopable downstream agents reset cleanly until re-executed in the active revision.
 */
export function derivePipelineAgentStates(
  input: PipelineStateInput
): DerivedPipelineTelemetry {
  const chronological = sortEventsChronologically(input.events || []);
  const maxEventRevision = chronological.reduce(
    (max, evt) => Math.max(max, getEventRevision(evt)),
    0
  );
  const effectiveRevisionCount = Math.max(
    0,
    Math.floor(input.revisionCount || 0),
    maxEventRevision
  );
  const lastEventAt =
    chronological.length > 0 ? chronological[chronological.length - 1].createdAt : null;

  // Determine identifiable failed agent when the job failed
  let failedAgentKey: AgentCardKey | null = null;
  let failedRevision = effectiveRevisionCount;

  if (input.status === "FAILED") {
    for (let i = chronological.length - 1; i >= 0; i -= 1) {
      const evt = chronological[i];
      if (evt.eventType === "NODE_FAILED" && isFiveAgentKey(evt.agentName)) {
        failedAgentKey = evt.agentName;
        failedRevision = getEventRevision(evt);
        break;
      }
    }

    if (!failedAgentKey) {
      // Fallback: find any 5-agent node with NODE_STARTED lacking completion in the active pass
      for (let i = chronological.length - 1; i >= 0; i -= 1) {
        const evt = chronological[i];
        if (!isFiveAgentKey(evt.agentName)) continue;
        const rev = getEventRevision(evt);
        const applicableRev =
          evt.agentName === "researcher" || evt.agentName === "planner" ? 0 : effectiveRevisionCount;
        if (rev !== applicableRev) continue;
        if (evt.eventType === "NODE_STARTED") {
          failedAgentKey = evt.agentName;
          failedRevision = rev;
          break;
        }
        if (evt.eventType === "NODE_COMPLETED") {
          break;
        }
      }
    }
  }

  const activeStageIndex =
    input.status in STAGE_TO_INDEX ? STAGE_TO_INDEX[input.status] : -1;

  const agents: DerivedAgentState[] = PIPELINE_AGENT_STAGES.map((def, idx) => {
    const isInitialOnlyAgent = def.key === "researcher" || def.key === "planner";
    const targetRevision = isInitialOnlyAgent ? 0 : effectiveRevisionCount;
    const latestInTargetRev = getLatestAgentEvent(
      chronological,
      def.key,
      targetRevision
    );
    const completedEvent =
      getLatestCompletedEvent(chronological, def.key, targetRevision) ??
      (input.status === "COMPLETED" || input.status === "COMPLETED_WITH_WARNINGS"
        ? getLatestCompletedEvent(chronological, def.key)
        : undefined);

    let status: AgentCardVisualStatus = "Pending";
    let errorMessage: string | null = null;

    if (input.status === "COMPLETED" || input.status === "COMPLETED_WITH_WARNINGS") {
      status = "Completed";
    } else if (input.status === "FAILED") {
      if (failedAgentKey === def.key && (isInitialOnlyAgent || targetRevision === failedRevision)) {
        status = "Failed";
        errorMessage = latestInTargetRev?.errorMessage || input.errorMessage || null;
      } else if (latestInTargetRev?.eventType === "NODE_FAILED") {
        status = "Failed";
        errorMessage = latestInTargetRev.errorMessage || input.errorMessage || null;
      } else if (latestInTargetRev?.eventType === "NODE_COMPLETED") {
        status = "Completed";
      } else if (
        failedAgentKey &&
        idx < AGENT_TO_INDEX[failedAgentKey] &&
        (isInitialOnlyAgent || targetRevision <= failedRevision)
      ) {
        status = "Completed";
      } else {
        status = "Pending";
      }
    } else if (input.status === "QUEUED" || activeStageIndex === -1) {
      status = "Pending";
    } else if (idx < activeStageIndex) {
      status = "Completed";
    } else if (idx === activeStageIndex) {
      status = "Running";
    } else {
      status = "Pending";
    }

    return {
      key: def.key,
      name: def.name,
      stage: def.stage,
      status,
      lastDurationMs: completedEvent?.durationMs ?? latestInTargetRev?.durationMs ?? null,
      errorMessage,
      revision: latestInTargetRev ? targetRevision : null,
    };
  });

  const runningAgent = agents.find((a) => a.status === "Running");
  const failedAgent = agents.find((a) => a.status === "Failed");

  let activeAgentName: string | null = null;
  if (input.status === "QUEUED") {
    activeAgentName = "Queued for background worker";
  } else if (runningAgent) {
    activeAgentName = runningAgent.name;
  } else if (input.status === "FAILED") {
    activeAgentName = failedAgent ? `${failedAgent.name} (Failed)` : "Workflow Failed";
  } else if (input.status === "COMPLETED") {
    activeAgentName = "All Agents Completed";
  } else if (input.status === "COMPLETED_WITH_WARNINGS") {
    activeAgentName = "Completed with Quality Warnings";
  }

  return {
    agents,
    activeAgentName,
    failedAgentKey: failedAgent?.key ?? failedAgentKey,
    failedAgentName: failedAgent?.name ?? null,
    lastEventAt,
    effectiveRevisionCount,
  };
}
