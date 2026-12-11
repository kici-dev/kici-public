/**
 * End the job a job-scoped hold gated, when the hold is rejected or expires.
 *
 * The job fails through `ExecutionTracker.onJobStatus`, the path a failed invoke
 * gate takes: its dependents are skipped, its siblings run on, and the run
 * finalizes once its last job ends, firing `onExecutionComplete` and the
 * provider checks. Failing the whole run instead would finalize it under a
 * still-running sibling, which then rebuilds and reopens it.
 */
import { sql, type Kysely } from 'kysely';
import {
  ExecutionJobStatus,
  ExecutionRunStatus,
  HoldScope,
  TERMINAL_JOB_STATES,
  TERMINAL_RUN_STATES,
} from '@kici-dev/engine';
import { createLogger, toErrorMessage } from '@kici-dev/shared';
import { HeldRunStatus } from '../contexts/held-runs.js';
import type { Database, HeldRun } from '../db/types.js';
import { NEEDS_PENDING_JOB_ID_LIKE } from '../db/synthetic-job-ids.js';
import { consumePendingJobContext } from '../pipeline/processor.js';
import type { ExecutionTracker, JobStatusOptions } from '../reporting/execution-tracker.js';
import { jobHoldRejectedReason } from './apply-decision.js';

const logger = createLogger({ prefix: 'end-held-job' });

/** Who ends the job: the decision or expiry that ended the hold, or the stale detector's retry. */
export enum HeldJobEnding {
  Decision = 'decision',
  Retry = 'retry',
}

/**
 * How long a rejected or expired hold must have been decided before the retry
 * sweep ends its job. Far longer than any decision path or dispatch takes, so
 * the sweep never races one.
 */
export const STRANDED_HELD_JOB_GRACE_MS = 120_000;

/** The most stranded jobs one sweep ends. */
export const STRANDED_HELD_JOB_SWEEP_LIMIT = 100;

const EXPIRED_JOB_HOLD_REASON = `Approval expired for ${HoldScope.enum.job} hold`;

interface EndHeldJobDeps {
  db: Kysely<Database>;
  executionTracker: Pick<ExecutionTracker, 'findSyntheticJobId' | 'onJobStatus'>;
  /** The pending-context claim. Tests replace it to order two callers. */
  claimPendingContext?: typeof consumePendingJobContext;
}

/**
 * Fail the gated job of `hold` with `reason` as its error. A no-op when the run
 * already finished, since the tracker would otherwise rehydrate and reopen it, or
 * when the job is no longer gated.
 *
 * A {@link HeldJobEnding.Decision} ending also needs the pending-context claim:
 * a release, an upstream completion or a second ender that claimed first owns
 * the job. A {@link HeldJobEnding.Retry} ending goes on without the claim, see
 * {@link createStrandedHeldJobSweep}.
 *
 * Two endings can still both reach the job: a retry that lost the claim, and the
 * decision or retry that won it. Each writes the status as an exclusive write, so
 * only the one whose write records it drives the fan-out.
 */
export async function endHeldJob(
  deps: EndHeldJobDeps,
  hold: HeldRun,
  reason: string,
  ending: HeldJobEnding = HeldJobEnding.Decision,
): Promise<void> {
  const { db, executionTracker } = deps;
  const claim = deps.claimPendingContext ?? consumePendingJobContext;
  const runId = hold.run_id;
  const jobName = hold.job_id;

  const run = await db
    .selectFrom('execution_runs')
    .select('status')
    .where('run_id', '=', runId)
    .executeTakeFirst();
  if (
    !run ||
    run.status === ExecutionRunStatus.enum.held ||
    TERMINAL_RUN_STATES.has(run.status as ExecutionRunStatus)
  ) {
    logger.info('Held job not ended: its run is not live', {
      runId,
      jobName,
      runStatus: run?.status,
    });
    return;
  }

  const jobId = await executionTracker.findSyntheticJobId(runId, jobName);
  if (!jobId) {
    // The job dispatched, or its placeholder is not registered yet; the stale
    // detector's retry ends a placeholder registered later.
    logger.info('Held job not ended: it has no gated placeholder', { runId, jobName, ending });
    return;
  }
  if (await jobHasEnded(db, runId, jobName, jobId)) return;

  const claimed = await claim(db, runId, jobName);
  if (!claimed && ending === HeldJobEnding.Decision) {
    logger.info('Held job not ended: another caller claimed it first', { runId, jobName });
    return;
  }
  if (!claimed) {
    logger.info('Ending a stranded held job whose pending context is already gone', {
      runId,
      jobName,
    });
  }
  await executionTracker.onJobStatus(
    runId,
    jobId,
    ExecutionJobStatus.enum.failed,
    Date.now(),
    undefined,
    { error: reason },
    EXCLUSIVE_WRITE,
  );
}

const EXCLUSIVE_WRITE: JobStatusOptions = { exclusive: true };

async function jobHasEnded(
  db: Kysely<Database>,
  runId: string,
  jobName: string,
  jobId: string,
): Promise<boolean> {
  const job = await db
    .selectFrom('execution_jobs')
    .select('status')
    .where('run_id', '=', runId)
    .where('job_id', '=', jobId)
    .executeTakeFirst();
  if (!job || !TERMINAL_JOB_STATES.has(job.status)) return false;
  logger.info('Held job not ended: it already ended', { runId, jobName, jobStatus: job.status });
  return true;
}

/** Where a sweep left off: the last hold it read, in (decision time, id) order. */
interface StrandedHeldJobCursor {
  resolvedAt: Date;
  id: string;
}

/**
 * A sweep that retries the ending of each job a rejected or expired job-scoped
 * hold left stranded: its run is live and its row is still a non-terminal
 * placeholder. That happens when the decision landed before the placeholder was
 * registered, when a read of the decision's ending threw, or when `onJobStatus`
 * threw after the claim. Each call reads up to `limit` holds in decision order,
 * after the last hold the previous call read, and starts again from the oldest
 * once it reads a short page. So a job whose ending keeps failing never keeps a
 * later job from its retry. Each call returns the number of holds it retried.
 *
 * A retry ends the job even when the pending-context claim is lost. The job was
 * never dispatched, for three reasons:
 * - no `dispatch_queue` row exists for the (run, job). The dispatcher writes
 *   that row before it sends a job to an agent, and a failed placeholder swap
 *   after the send leaves the placeholder in place;
 * - the dispatch gate refuses a job with a rejected or expired hold, and a hold
 *   leaves `pending` only through such a decision, so no dispatch passed the gate
 *   after the decision;
 * - the decision is older than {@link STRANDED_HELD_JOB_GRACE_MS}, so no dispatch
 *   that passed the gate before it is still in flight.
 */
export function createStrandedHeldJobSweep(
  deps: Pick<EndHeldJobDeps, 'db' | 'executionTracker'>,
  limit = STRANDED_HELD_JOB_SWEEP_LIMIT,
): () => Promise<number> {
  let after: StrandedHeldJobCursor | undefined;
  return async () => {
    const stranded = await readStrandedHolds(deps.db, after, limit);
    const last = stranded.at(-1);
    after =
      stranded.length === limit && last?.resolved_at
        ? { resolvedAt: last.resolved_at, id: last.id }
        : undefined;
    await retryStrandedHolds(deps, stranded);
    return stranded.length;
  };
}

function readStrandedHolds(
  db: Kysely<Database>,
  after: StrandedHeldJobCursor | undefined,
  limit: number,
): Promise<HeldRun[]> {
  const query = db
    .selectFrom('held_runs')
    .innerJoin('execution_runs', 'execution_runs.run_id', 'held_runs.run_id')
    .innerJoin('execution_jobs', (join) =>
      join
        .onRef('execution_jobs.run_id', '=', 'held_runs.run_id')
        .onRef('execution_jobs.job_name', '=', 'held_runs.job_id'),
    )
    .selectAll('held_runs')
    .where('held_runs.hold_scope', '=', HoldScope.enum.job)
    .where('held_runs.status', 'in', [HeldRunStatus.Rejected, HeldRunStatus.Expired])
    .where(
      'held_runs.resolved_at',
      '<',
      sql<Date>`now() - make_interval(secs => ${STRANDED_HELD_JOB_GRACE_MS / 1000})`,
    )
    .where('execution_runs.status', 'not in', [
      ...TERMINAL_RUN_STATES,
      ExecutionRunStatus.enum.held,
    ])
    .where('execution_jobs.job_id', 'like', NEEDS_PENDING_JOB_ID_LIKE)
    .where('execution_jobs.status', 'not in', [...TERMINAL_JOB_STATES])
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('dispatch_queue')
            .select('dispatch_queue.id')
            .where('dispatch_queue.run_id', '=', sql<string>`${sql.ref('held_runs.run_id')}::text`)
            .whereRef('dispatch_queue.job_name', '=', 'held_runs.job_id'),
        ),
      ),
    )
    .orderBy('held_runs.resolved_at')
    .orderBy('held_runs.id')
    .limit(limit);
  if (!after) return query.execute();
  return query
    .where(({ eb, refTuple, tuple }) =>
      eb(refTuple('held_runs.resolved_at', 'held_runs.id'), '>', tuple(after.resolvedAt, after.id)),
    )
    .execute();
}

async function retryStrandedHolds(
  deps: Pick<EndHeldJobDeps, 'db' | 'executionTracker'>,
  stranded: HeldRun[],
): Promise<void> {
  for (const hold of stranded) {
    const reason =
      hold.status === HeldRunStatus.Expired ? EXPIRED_JOB_HOLD_REASON : jobHoldRejectedReason();
    try {
      await endHeldJob(deps, hold, reason, HeldJobEnding.Retry);
    } catch (err) {
      logger.error('Failed to end a stranded held job', {
        runId: hold.run_id,
        jobName: hold.job_id,
        heldRunId: hold.id,
        error: toErrorMessage(err),
      });
    }
  }
  if (stranded.length > 0) {
    logger.info('Retried the ending of stranded held jobs', { count: stranded.length });
  }
}
