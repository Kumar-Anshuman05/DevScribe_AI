"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState, use } from "react";
import Link from "next/link";
import { Card, Badge, Button } from "@/components/ui";
import {
  CheckCircle2,
  Clock,
  AlertCircle,
  XCircle,
  ArrowRight,
  RefreshCw,
  Search,
  BookOpen,
  PenTool,
  CheckSquare,
  Award,
  Activity,
} from "lucide-react";
import {
  type AgentCardKey,
  TERMINAL_JOB_STATUSES,
  derivePipelineAgentStates,
} from "@/lib/agents/progress";

interface JobData {
  id: string;
  threadId: string;
  topic: string;
  contentType: string;
  targetAudience: string;
  tone: string;
  targetWordCount: number;
  primaryLanguage?: string | null;
  frameworks: string[];
  status: string;
  progress: number;
  revisionCount: number;
  errorMessage?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt?: string;
  article?: {
    id: string;
    title: string;
    slug: string;
    qualityScore: number;
    wordCount: number;
  } | null;
  events: Array<{
    id: string;
    agentName: string;
    eventType: string;
    durationMs?: number | null;
    errorMessage?: string | null;
    stateSnapshot?: Record<string, unknown> | null;
    createdAt: string;
  }>;
}

const AGENT_ICONS: Record<AgentCardKey, React.ComponentType<{ className?: string }>> = {
  researcher: Search,
  planner: BookOpen,
  writer: PenTool,
  code_validator: CheckSquare,
  reviewer: Award,
};

const STAGE_LABELS: Record<string, string> = {
  QUEUED: "Queued",
  RESEARCHING: "Researching",
  PLANNING: "Planning",
  WRITING: "Writing",
  VALIDATING_CODE: "Validating Code",
  REVIEWING: "Reviewing",
  COMPLETED: "Completed",
  COMPLETED_WITH_WARNINGS: "Completed with Warnings",
  FAILED: "Failed",
};

function formatDuration(ms?: number | null): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export default function JobTelemetryPage({ params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = use(params);
  const jobId = resolvedParams.id;

  const [job, setJob] = useState<JobData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const jobRef = useRef<JobData | null>(null);
  const stopPollingRef = useRef(false);

  useEffect(() => {
    jobRef.current = job;
  }, [job]);

  const fetchJob = useCallback(
    async (options?: { manual?: boolean }) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      if (options?.manual) {
        setIsRefreshing(true);
      }

      try {
        const res = await fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
          signal: controller.signal,
          cache: "no-store",
        });

        let payload: any = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }

        if (!res.ok) {
          const message =
            payload?.error?.message ||
            (res.status === 401
              ? "Your session has expired. Please sign in again."
              : res.status === 403
              ? "You do not have permission to view this job."
              : res.status === 404
              ? "Generation job not found."
              : res.status === 400
              ? "Invalid generation job identifier."
              : `Failed to load job (HTTP ${res.status}).`);

          // Permanent client errors should immediately stop background polling
          if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404) {
            stopPollingRef.current = true;
            setErrorStatus(res.status);
            setError(message);
            setPollWarning(null);
          } else if (jobRef.current) {
            setPollWarning(message);
          } else {
            setErrorStatus(res.status);
            setError(message);
          }
          return;
        }

        if (!payload?.data) {
          throw new Error("Malformed telemetry payload received from server.");
        }

        setError(null);
        setErrorStatus(null);
        setPollWarning(null);
        setJob(payload.data);

        if (TERMINAL_JOB_STATUSES.has(payload.data.status)) {
          stopPollingRef.current = true;
        }
      } catch (err: any) {
        if (err?.name === "AbortError") {
          return;
        }
        const message = err?.message || "Network error while fetching job telemetry.";
        if (jobRef.current) {
          setPollWarning(`Telemetry refresh paused: ${message}`);
        } else {
          setError(message);
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setLoading(false);
        setIsRefreshing(false);
      }
    },
    [jobId]
  );

  useEffect(() => {
    stopPollingRef.current = false;
    setLoading(true);
    setError(null);
    setErrorStatus(null);
    setPollWarning(null);
    setJob(null);

    fetchJob();

    return () => {
      abortControllerRef.current?.abort();
    };
  }, [jobId, fetchJob]);

  const isTerminal = job ? TERMINAL_JOB_STATUSES.has(job.status) : false;

  useEffect(() => {
    if (isTerminal || errorStatus === 400 || errorStatus === 401 || errorStatus === 403 || errorStatus === 404) {
      return;
    }

    const interval = setInterval(() => {
      if (stopPollingRef.current) {
        clearInterval(interval);
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      fetchJob();
    }, 3000);

    const handleVisibilityChange = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        !stopPollingRef.current
      ) {
        fetchJob();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    return () => {
      clearInterval(interval);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [isTerminal, errorStatus, fetchJob]);

  const telemetry = useMemo(() => {
    if (!job) return null;
    return derivePipelineAgentStates({
      status: job.status,
      revisionCount: job.revisionCount,
      errorMessage: job.errorMessage,
      events: job.events || [],
    });
  }, [job]);

  if (loading) {
    return (
      <div className="py-20 text-center space-y-3">
        <RefreshCw className="h-8 w-8 animate-spin text-primary mx-auto" />
        <p className="text-sm text-muted-foreground">Loading job telemetry...</p>
      </div>
    );
  }

  if (error || !job || !telemetry) {
    return (
      <Card className="p-8 text-center max-w-lg mx-auto">
        <AlertCircle className="h-10 w-10 text-destructive mx-auto mb-3" />
        <h2 className="text-lg font-bold">
          {errorStatus === 401
            ? "Authentication Required"
            : errorStatus === 403
            ? "Access Prohibited"
            : errorStatus === 404
            ? "Job Not Found"
            : "Failed to Load Job"}
        </h2>
        <p className="text-sm text-muted-foreground mt-1 mb-5">{error || "Job not found."}</p>
        <div className="flex items-center justify-center gap-3">
          {errorStatus === 401 ? (
            <Link href="/login">
              <Button>Sign In</Button>
            </Link>
          ) : (
            <Link href="/dashboard">
              <Button variant="outline">Return to Dashboard</Button>
            </Link>
          )}
          {(!errorStatus || errorStatus >= 500) && (
            <Button onClick={() => fetchJob({ manual: true })}>Retry</Button>
          )}
        </div>
      </Card>
    );
  }

  const safeProgress = Math.max(0, Math.min(100, job.progress ?? 0));
  const lastUpdatedIso = job.updatedAt || telemetry.lastEventAt || job.createdAt;
  const stageLabel = STAGE_LABELS[job.status] || job.status;

  const progressBarClass =
    job.status === "FAILED"
      ? "bg-destructive"
      : job.status === "COMPLETED"
      ? "bg-emerald-500"
      : job.status === "COMPLETED_WITH_WARNINGS"
      ? "bg-amber-500"
      : "bg-primary";

  return (
    <div className="space-y-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border pb-6">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-xs font-mono text-muted-foreground">ID: {job.id.slice(0, 8)}...</span>
            <Badge variant="outline" className="text-[10px]">
              {job.contentType}
            </Badge>
            {job.primaryLanguage && (
              <Badge variant="default" className="text-[10px]">
                {job.primaryLanguage}
              </Badge>
            )}
          </div>
          <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight">{job.topic}</h1>
        </div>

        <div className="flex items-center gap-3">
          {job.article && job.status !== "FAILED" && (
            <Link href={`/dashboard/articles/${job.article.id}`}>
              <Button className="gap-2">
                <BookOpen className="h-4 w-4" />
                Read Article
                <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => fetchJob({ manual: true })}
            disabled={isRefreshing}
            className="gap-1.5"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {pollWarning && (
        <Card className="p-4 border-amber-500/40 bg-amber-500/5 text-amber-200 flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 text-amber-400 shrink-0" />
            <span>{pollWarning}</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => fetchJob({ manual: true })}>
            Retry Now
          </Button>
        </Card>
      )}

      {/* Failure Banner */}
      {job.status === "FAILED" && (
        <Card className="p-5 border-destructive/50 bg-destructive/10 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-destructive font-semibold text-sm">
              <XCircle className="h-5 w-5 shrink-0" />
              <span>Generation Workflow Failed</span>
            </div>
            {telemetry.failedAgentName && (
              <Badge variant="destructive" className="text-xs">
                Failed Agent: {telemetry.failedAgentName}
              </Badge>
            )}
          </div>
          <p className="text-sm text-foreground/90 font-mono break-words">
            {job.errorMessage || "An unexpected error occurred during background execution."}
          </p>
        </Card>
      )}

      {/* Progress Bar & Status */}
      <Card className="p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">Stage:</span>
            {job.status === "COMPLETED" && (
              <Badge variant="success" className="gap-1">
                <CheckCircle2 className="h-3 w-3" /> {stageLabel}
              </Badge>
            )}
            {job.status === "COMPLETED_WITH_WARNINGS" && (
              <Badge variant="warning" className="gap-1">
                <AlertCircle className="h-3 w-3" /> {stageLabel}
              </Badge>
            )}
            {job.status === "FAILED" && (
              <Badge variant="destructive" className="gap-1">
                <XCircle className="h-3 w-3" /> {stageLabel}
              </Badge>
            )}
            {!isTerminal && (
              <Badge variant="default" className="gap-1 animate-pulse">
                <Activity className="h-3 w-3" /> {stageLabel}
              </Badge>
            )}
            {telemetry.activeAgentName && (
              <span className="text-xs text-muted-foreground">
                • {telemetry.activeAgentName}
              </span>
            )}
          </div>

          <div className="font-mono text-xs text-muted-foreground flex flex-wrap items-center gap-3">
            <span>Progress: {safeProgress}%</span>
            <span>•</span>
            <span>Revisions: {telemetry.effectiveRevisionCount}/2</span>
            <span>•</span>
            <span>Updated: {new Date(lastUpdatedIso).toLocaleTimeString()}</span>
          </div>
        </div>

        {/* Progress Bar */}
        <div className="w-full bg-secondary rounded-full h-2.5 overflow-hidden">
          <div
            className={`${progressBarClass} h-2.5 rounded-full transition-all duration-500 ease-out`}
            style={{ width: `${safeProgress}%` }}
          />
        </div>
      </Card>

      {/* 5-Agent Pipeline Nodes */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold">Multi-Agent Cognitive Pipeline</h2>
          {telemetry.effectiveRevisionCount > 0 && (
            <span className="text-xs font-mono text-muted-foreground">
              Revision Pass {telemetry.effectiveRevisionCount}
            </span>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
          {telemetry.agents.map((agent) => {
            const Icon = AGENT_ICONS[agent.key];
            const isRunning = agent.status === "Running";
            const isCompleted = agent.status === "Completed";
            const isFailed = agent.status === "Failed";
            const durationText = formatDuration(agent.lastDurationMs);

            const cardClass = isFailed
              ? "border-destructive bg-destructive/10 ring-1 ring-destructive/60"
              : isRunning
              ? "border-primary bg-primary/5 ring-1 ring-primary"
              : isCompleted
              ? "border-emerald-500/30 bg-emerald-500/5"
              : "border-border bg-card opacity-70";

            const iconClass = isFailed
              ? "text-destructive"
              : isRunning
              ? "text-primary animate-pulse"
              : isCompleted
              ? "text-emerald-400"
              : "text-muted-foreground";

            return (
              <Card key={agent.key} className={`p-4 transition-all ${cardClass}`}>
                <div className="flex items-center justify-between mb-2">
                  <Icon className={`h-5 w-5 ${iconClass}`} />
                  {isFailed ? (
                    <XCircle className="h-4 w-4 text-destructive" />
                  ) : isCompleted ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : isRunning ? (
                    <RefreshCw className="h-3.5 w-3.5 text-primary animate-spin" />
                  ) : (
                    <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                </div>
                <div className="text-xs font-semibold">{agent.name}</div>
                <div className="flex items-center justify-between text-[11px] text-muted-foreground mt-1">
                  <span className={isFailed ? "text-destructive font-medium" : ""}>
                    {agent.status}
                  </span>
                  {durationText && <span className="font-mono">{durationText}</span>}
                </div>
              </Card>
            );
          })}
        </div>
      </div>

      {/* Generation Events Log */}
      <div className="space-y-3">
        <h2 className="text-base font-bold">Execution Telemetry Events</h2>
        {job.events.length === 0 ? (
          <Card className="p-6 text-center text-xs text-muted-foreground">
            No events logged yet. Inngest durable workflow is executing background steps.
          </Card>
        ) : (
          <div className="space-y-2">
            {job.events.map((evt) => {
              const rev = evt.stateSnapshot?.revisionCount;
              const isFailureEvent = evt.eventType === "NODE_FAILED";
              return (
                <Card
                  key={evt.id}
                  className={`p-3 text-xs font-mono space-y-1 ${
                    isFailureEvent ? "border-destructive/40 bg-destructive/5" : ""
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 flex-wrap">
                      <span className={isFailureEvent ? "text-destructive font-bold" : "text-primary font-bold"}>
                        [{evt.agentName.toUpperCase()}]
                      </span>
                      <span>{evt.eventType}</span>
                      {typeof rev === "number" && rev > 0 && (
                        <Badge variant="outline" className="text-[10px] py-0 px-1.5">
                          Rev {rev}
                        </Badge>
                      )}
                    </div>
                    <div className="text-muted-foreground flex items-center gap-3 shrink-0">
                      {typeof evt.durationMs === "number" && <span>{evt.durationMs}ms</span>}
                      <span>{new Date(evt.createdAt).toLocaleTimeString()}</span>
                    </div>
                  </div>
                  {evt.errorMessage && (
                    <div className="text-[11px] text-destructive break-words pl-1">
                      {evt.errorMessage}
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
