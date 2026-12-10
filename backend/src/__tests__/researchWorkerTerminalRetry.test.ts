import { describe, expect, it, vi } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';

vi.mock('../queue/redis', () => ({
  createRedisConnection: vi.fn(),
}));

vi.mock('../queue/queues', () => ({
  QUEUE_NAMES: {
    INGESTION: 'ingestion',
    EMBEDDING: 'embedding',
    RESEARCH: 'research',
    ATLAS_EXPORT: 'atlas-export',
  },
}));

vi.mock('../services/ingestion/ingestionService', () => ({
  runIngestionJob: vi.fn(),
}));

vi.mock('../services/embedding/embeddingService', () => ({
  runEmbeddingJob: vi.fn(),
}));

vi.mock('../services/embedding/atlasExport', () => ({
  runAtlasExport: vi.fn(),
}));

vi.mock('../services/reasoning/researchOrchestrator', async () => {
  const types = await import('../services/reasoning/researchOrchestratorTypes');
  return {
    runResearchJob: vi.fn(),
    resumeAfterPlanConfirmation: vi.fn(),
    isResearchJobParkedAtPlanGate: types.isResearchJobParkedAtPlanGate,
  };
});

import { RESEARCH_JOB_RESUME_AFTER_PLAN } from '../queue/researchQueueJobs';
import { createResearchJobProcessor } from '../queue/workers';
import {
  PLAN_RESUME_INVALID_CODE,
  shouldPreventResearchJobReplay,
} from '../utils/researchFailureRouting';

function makeResumeJob(runId: string, confirmedPlanId = 'plan-1'): Job {
  return {
    id: `${runId}__resume_after_plan`,
    name: RESEARCH_JOB_RESUME_AFTER_PLAN,
    data: { runId, confirmedPlanId },
    updateProgress: vi.fn(async () => undefined),
  } as unknown as Job;
}

describe('research:resume_after_plan BullMQ replay guard', () => {
  it('wraps terminal material-insufficiency failures in UnrecoverableError so BullMQ does not replay 7 more times', async () => {
    const emitRun = vi.fn();
    const runListsChanged = vi.fn();
    const terminalErr = Object.assign(
      new Error(
        'The supplied information is not enough to properly fulfil this request. Outside search ran and did not find enough. Add sources, or narrow the request.'
      ),
      {
        runId: 'run-insufficient',
        stage: 'aborted',
        percent: 49,
        retryable: false,
        failureMeta: {
          terminal: true,
          retryable: false,
          abortReason: 'non_recoverable_classification',
          retryAttempts: 0,
          retryBudget: 3,
          attemptsRemaining: 3,
        },
      }
    );

    const processor = createResearchJobProcessor({
      runResearchJob: vi.fn(),
      resumeAfterPlanConfirmation: vi.fn(async () => {
        throw terminalErr;
      }),
      emitRun,
      runListsChanged,
    });

    await expect(processor(makeResumeJob('run-insufficient'))).rejects.toBeInstanceOf(UnrecoverableError);

    expect(emitRun).toHaveBeenCalledWith(
      'run-insufficient',
      'research:aborted',
      expect.objectContaining({
        runId: 'run-insufficient',
        terminal: true,
        retryable: false,
      })
    );
    expect(runListsChanged).toHaveBeenCalledWith('run-insufficient', true);
  });

  it('wraps orchestrator-handled recoverable failures in UnrecoverableError so BullMQ does not silently re-run the pipeline', async () => {
    const emitRun = vi.fn();
    const runListsChanged = vi.fn();
    const recoverableRunErr = Object.assign(new Error('Provider timed out during reasoning'), {
      runId: 'run-retryable',
      stage: 'reasoning',
      percent: 55,
      retryable: true,
      failureMeta: {
        terminal: false,
        retryable: true,
        retryAttempts: 0,
        retryBudget: 3,
        attemptsRemaining: 3,
      },
    });

    const processor = createResearchJobProcessor({
      runResearchJob: vi.fn(),
      resumeAfterPlanConfirmation: vi.fn(async () => {
        throw recoverableRunErr;
      }),
      emitRun,
      runListsChanged,
    });

    await expect(processor(makeResumeJob('run-retryable'))).rejects.toBeInstanceOf(UnrecoverableError);

    expect(emitRun).toHaveBeenCalledWith(
      'run-retryable',
      'research:failed',
      expect.objectContaining({
        runId: 'run-retryable',
        terminal: false,
        retryable: true,
      })
    );
  });

  it('wraps permanent PLAN_RESUME_INVALID errors (missing payload after abort) in UnrecoverableError', async () => {
    const emitRun = vi.fn();
    const permanentPlanErr = Object.assign(new Error('Missing resume job payload'), {
      code: PLAN_RESUME_INVALID_CODE,
      statusCode: 400,
    });

    const processor = createResearchJobProcessor({
      runResearchJob: vi.fn(),
      resumeAfterPlanConfirmation: vi.fn(async () => {
        throw permanentPlanErr;
      }),
      emitRun,
      runListsChanged: vi.fn(),
    });

    await expect(processor(makeResumeJob('run-missing-payload'))).rejects.toBeInstanceOf(UnrecoverableError);
  });

  it('still rethrows the original error for the benign plan-confirm commit race so BullMQ retries with backoff', async () => {
    const emitRun = vi.fn();
    const raceErr = Object.assign(new Error('Confirmed plan not found for this run'), {
      code: PLAN_RESUME_INVALID_CODE,
      statusCode: 400,
      retryable: true,
    });

    const processor = createResearchJobProcessor({
      runResearchJob: vi.fn(),
      resumeAfterPlanConfirmation: vi.fn(async () => {
        throw raceErr;
      }),
      emitRun,
      runListsChanged: vi.fn(),
    });

    let caught: unknown;
    try {
      await processor(makeResumeJob('run-race'));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(raceErr);
    expect(caught).not.toBeInstanceOf(UnrecoverableError);
    expect(emitRun).not.toHaveBeenCalledWith('run-race', 'research:failed', expect.anything());
    expect(emitRun).not.toHaveBeenCalledWith('run-race', 'research:aborted', expect.anything());
  });

  it('allows BullMQ retry for transient pre-run infrastructure errors without failureMeta', async () => {
    const transientErr = new Error('ECONNRESET while reading plan row');

    const processor = createResearchJobProcessor({
      runResearchJob: vi.fn(),
      resumeAfterPlanConfirmation: vi.fn(async () => {
        throw transientErr;
      }),
      emitRun: vi.fn(),
      runListsChanged: vi.fn(),
    });

    let caught: unknown;
    try {
      await processor(makeResumeJob('run-transient'));
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(transientErr);
    expect(caught).not.toBeInstanceOf(UnrecoverableError);
  });

  it('classifies replay prevention accurately in shouldPreventResearchJobReplay', () => {
    expect(shouldPreventResearchJobReplay({ code: PLAN_RESUME_INVALID_CODE, retryable: true })).toBe(false);
    expect(shouldPreventResearchJobReplay({ message: 'ECONNRESET' })).toBe(false);
    expect(shouldPreventResearchJobReplay({ code: PLAN_RESUME_INVALID_CODE })).toBe(true);
    expect(shouldPreventResearchJobReplay({ retryable: false })).toBe(true);
    expect(shouldPreventResearchJobReplay({ failureMeta: { terminal: true } })).toBe(true);
    expect(shouldPreventResearchJobReplay({ failureMeta: { terminal: false, retryable: true } })).toBe(true);
  });
});
