import { TERMINAL_JOB_STATUSES } from "@/lib/agents/progress";

export const INITIAL_404_RETRY_DELAYS_MS = [1000, 2000, 3000, 5000] as const;
export const ACTIVE_POLL_INTERVAL_MS = 3000;

export function shouldRetryInitialNotFound(
  httpStatus: number,
  hasLoadedJob: boolean,
  retryAttempt: number
): { shouldRetry: boolean; delayMs: number | null } {
  if (httpStatus !== 404 || hasLoadedJob) {
    return { shouldRetry: false, delayMs: null };
  }
  if (retryAttempt < 0 || retryAttempt >= INITIAL_404_RETRY_DELAYS_MS.length) {
    return { shouldRetry: false, delayMs: null };
  }
  return {
    shouldRetry: true,
    delayMs: INITIAL_404_RETRY_DELAYS_MS[retryAttempt],
  };
}

export function isPermanentClientErrorStatus(httpStatus: number | null | undefined): boolean {
  return httpStatus === 400 || httpStatus === 401 || httpStatus === 403;
}

export interface PollerState<TJob extends { status: string }> {
  job: TJob | null;
  loading: boolean;
  error: string | null;
  errorStatus: number | null;
  pollWarning: string | null;
  isRefreshing: boolean;
  initialRetryAttempt: number;
  stopPolling: boolean;
}

export interface PollerDeps<TJob extends { status: string }> {
  fetcher: (url: string, init?: RequestInit) => Promise<Response>;
  scheduleTimeout: (fn: () => void, ms: number) => unknown;
  clearScheduledTimeout: (handle: unknown) => void;
  onStateChange: (state: PollerState<TJob>) => void;
}

/**
 * Sequence-guarded, non-overlapping job telemetry loader with bounded initial 404
 * grace retries (1s, 2s, 3s, 5s) and preservation of already-loaded job state.
 */
export class JobTelemetryController<TJob extends { status: string }> {
  private jobId: string;
  private deps: PollerDeps<TJob>;
  private state: PollerState<TJob>;
  private inFlight = false;
  private requestSeq = 0;
  private activeAbortController: AbortController | null = null;
  private retryTimer: unknown = null;
  private disposed = false;

  constructor(jobId: string, deps: PollerDeps<TJob>) {
    this.jobId = jobId;
    this.deps = deps;
    this.state = {
      job: null,
      loading: true,
      error: null,
      errorStatus: null,
      pollWarning: null,
      isRefreshing: false,
      initialRetryAttempt: 0,
      stopPolling: false,
    };
  }

  getState(): PollerState<TJob> {
    return { ...this.state };
  }

  private emit(patch: Partial<PollerState<TJob>>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.deps.onStateChange(this.getState());
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.deps.clearScheduledTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetryTimer();
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.inFlight = false;
  }

  async load(options?: { manual?: boolean; fromRetryTimer?: boolean }): Promise<void> {
    if (this.disposed) return;

    if (options?.manual) {
      this.clearRetryTimer();
      this.activeAbortController?.abort();
      this.inFlight = false;
      this.emit({
        isRefreshing: true,
        stopPolling: false,
        initialRetryAttempt: this.state.job ? this.state.initialRetryAttempt : 0,
        loading: this.state.job === null,
        error: this.state.job === null ? null : this.state.error,
        errorStatus: this.state.job === null ? null : this.state.errorStatus,
      });
    } else if (this.inFlight) {
      // Prevent overlapping polls from aborting active requests or racing state
      return;
    }

    if (!options?.fromRetryTimer) {
      this.clearRetryTimer();
    }

    this.inFlight = true;
    const seq = ++this.requestSeq;
    const controller = new AbortController();
    this.activeAbortController = controller;

    let scheduledGraceRetry = false;

    try {
      const res = await this.deps.fetcher(`/api/v1/jobs/${encodeURIComponent(this.jobId)}`, {
        signal: controller.signal,
        cache: "no-store",
      });

      if (this.disposed || seq !== this.requestSeq) {
        return;
      }

      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }

      if (this.disposed || seq !== this.requestSeq) {
        return;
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

        // Immediate non-retryable client failures (400, 401, 403)
        if (isPermanentClientErrorStatus(res.status)) {
          this.emit({
            loading: false,
            isRefreshing: false,
            stopPolling: true,
            errorStatus: res.status,
            error: message,
            pollWarning: null,
          });
          return;
        }

        // Bounded grace retries for transient initial 404 right after submission
        const retryDecision = shouldRetryInitialNotFound(
          res.status,
          this.state.job !== null,
          this.state.initialRetryAttempt
        );
        if (retryDecision.shouldRetry && retryDecision.delayMs !== null) {
          const nextAttempt = this.state.initialRetryAttempt + 1;
          scheduledGraceRetry = true;
          this.emit({
            loading: true,
            isRefreshing: false,
            error: null,
            errorStatus: null,
            initialRetryAttempt: nextAttempt,
          });
          this.retryTimer = this.deps.scheduleTimeout(() => {
            this.retryTimer = null;
            void this.load({ fromRetryTimer: true });
          }, retryDecision.delayMs);
          return;
        }

        if (res.status === 404) {
          if (this.state.job !== null) {
            // Unexpected 404 after job already loaded: preserve last known state with warning
            this.emit({
              loading: false,
              isRefreshing: false,
              pollWarning: message,
            });
          } else {
            this.emit({
              loading: false,
              isRefreshing: false,
              stopPolling: true,
              errorStatus: 404,
              error: message,
              pollWarning: null,
            });
          }
          return;
        }

        // Temporary 5xx: preserve already loaded job with pollWarning, else surface error
        if (this.state.job !== null) {
          this.emit({
            loading: false,
            isRefreshing: false,
            pollWarning: message,
          });
        } else {
          this.emit({
            loading: false,
            isRefreshing: false,
            errorStatus: res.status,
            error: message,
          });
        }
        return;
      }

      if (!payload?.data) {
        throw new Error("Malformed telemetry payload received from server.");
      }

      const loadedJob = payload.data as TJob;
      this.emit({
        job: loadedJob,
        loading: false,
        isRefreshing: false,
        error: null,
        errorStatus: null,
        pollWarning: null,
        initialRetryAttempt: 0,
        stopPolling: TERMINAL_JOB_STATUSES.has(loadedJob.status),
      });
    } catch (err: any) {
      if (this.disposed || seq !== this.requestSeq || err?.name === "AbortError") {
        return;
      }

      const message = err?.message || "Network error while fetching job telemetry.";
      if (this.state.job !== null) {
        this.emit({
          loading: false,
          isRefreshing: false,
          pollWarning: `Telemetry refresh paused: ${message}`,
        });
      } else {
        this.emit({
          loading: false,
          isRefreshing: false,
          errorStatus: null,
          error: message,
        });
      }
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
      if (seq === this.requestSeq) {
        this.inFlight = false;
        if (!scheduledGraceRetry && !this.disposed && this.state.isRefreshing) {
          this.emit({ isRefreshing: false });
        }
      }
    }
  }
}

export interface PendingIdempotencyEntry {
  payloadKey: string;
  idempotencyKey: string;
}

export function resolvePendingIdempotencyEntry(
  current: PendingIdempotencyEntry | null,
  payloadKey: string,
  createKey: () => string = () => `idemp_${crypto.randomUUID()}`
): PendingIdempotencyEntry {
  if (current && current.payloadKey === payloadKey) {
    return current;
  }
  return {
    payloadKey,
    idempotencyKey: createKey(),
  };
}

export function extractValidatedCreatedJobId(payload: unknown): string | null {
  const candidate = (payload as { data?: { jobId?: unknown } } | null)?.data?.jobId;
  if (typeof candidate !== "string") {
    return null;
  }
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Submits a generation job with payload-scoped Idempotency-Key persistence.
 * Clears pending key only after verifying a valid non-empty data.jobId in the response.
 */
export async function submitGenerationJobRequest(options: {
  payload: unknown;
  pendingRef: { current: PendingIdempotencyEntry | null };
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  createKey?: () => string;
}): Promise<string> {
  const payloadKey = JSON.stringify(options.payload);
  const entry = resolvePendingIdempotencyEntry(
    options.pendingRef.current,
    payloadKey,
    options.createKey
  );
  options.pendingRef.current = entry;

  const doFetch = options.fetcher ?? ((url, init) => fetch(url, init));
  const response = await doFetch("/api/v1/jobs", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": entry.idempotencyKey,
    },
    body: payloadKey,
  });

  let data: any = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    throw new Error(data?.error?.message || "Failed to submit generation job.");
  }

  const jobId = extractValidatedCreatedJobId(data);
  if (!jobId) {
    throw new Error("Server returned a response without a valid jobId. Please retry.");
  }

  options.pendingRef.current = null;
  return jobId;
}
