/**
 * Classifies a thrown research-job error into a socket event payload.
 *
 * The worker uses this to decide between `research:aborted` (the run hit
 * its retry budget — terminal) and `research:failed` (recoverable, the
 * Resume button will be active). The DB state is written by
 * `runResearchJob` *before* it throws; this helper just makes sure the
 * realtime socket event matches that DB state. Without it, a stale
 * `research:failed` could briefly show a "Resume" button on the UI for a
 * run that has already been marked `aborted` server-side, which is what
 * the PR #39 reviewers (Codex P1, Copilot) flagged.
 *
 * Pulled out of `backend/src/queue/workers.ts` so it can be unit-tested
 * without spinning up a BullMQ worker / Redis.
 */
export const PLAN_RESUME_INVALID_CODE = 'PLAN_RESUME_INVALID';

export interface ResearchJobFailureLike {
  runId?: string;
  stage?: string;
  percent?: number;
  message?: string;
  retryable?: boolean;
  code?: string;
  failureMeta?: Record<string, unknown>;
}

/** Benign BullMQ retry while plan confirm DB write completes (Rule 33 queue-before-confirm). */
export function isBenignPlanResumeAwaitingConfirm(err: ResearchJobFailureLike): boolean {
  return err.code === PLAN_RESUME_INVALID_CODE && err.retryable === true;
}

/**
 * Whether a research-worker failure must throw BullMQ `UnrecoverableError` to
 * stop automatic queue retries.
 *
 * `research:resume_after_plan` is enqueued with `attempts: 8` ONLY to cover the
 * brief Rule 33 queue-before-confirm window (`isBenignPlanResumeAwaitingConfirm`)
 * and transient pre-run lookup glitches. Once the orchestrator has processed and
 * classified a run failure (`failureMeta` present — whether terminal `aborted` or
 * user-resumable `failed`), or when a failure is explicitly non-retryable or a
 * permanent `PLAN_RESUME_INVALID` (e.g. cleared `resume_job_payload`), BullMQ
 * must NOT replay the job; application-level `retry-from-failure` is the sole
 * retry path for research runs (matching `researchQueue`'s `attempts: 1` rule).
 */
export function shouldPreventResearchJobReplay(err: ResearchJobFailureLike): boolean {
  if (isBenignPlanResumeAwaitingConfirm(err)) return false;
  if (err.failureMeta !== undefined) return true;
  if (err.retryable === false) return true;
  if (err.code === PLAN_RESUME_INVALID_CODE) return true;
  return false;
}

export interface ResearchFailureSocketDecision {
  event: 'research:failed' | 'research:aborted';
  payload: {
    runId: string;
    stage: string;
    percent: number;
    message: string;
    error: string | undefined;
    retryable: boolean;
    terminal: boolean;
    failureMeta: Record<string, unknown>;
  };
}

export function classifyResearchFailureForSocket(
  err: ResearchJobFailureLike,
  fallbackRunId: string
): ResearchFailureSocketDecision {
  const fmeta = err.failureMeta ?? {};
  const terminal = fmeta.terminal === true;
  const payload = {
    runId: err.runId ?? fallbackRunId,
    stage: terminal ? 'aborted' : err.stage ?? 'unknown',
    percent: err.percent ?? 0,
    message: err.message ?? 'Research run failed',
    error: err.message,
    retryable: !terminal && Boolean(err.retryable),
    terminal,
    failureMeta: fmeta,
  };
  return {
    event: terminal ? 'research:aborted' : 'research:failed',
    payload,
  };
}
