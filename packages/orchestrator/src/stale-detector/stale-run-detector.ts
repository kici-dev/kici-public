/**
 * Periodic DB scanner that marks jobs whose heartbeats stopped (agent died, network
 * partition, container killed) as timed_out_stale, and fails dispatch_queue entries
 * that were dispatched but never acknowledged.
 *
 * - Scans once at startup for crash recovery, then every scan interval (default 60s).
 * - timed_out_stale is a distinct DB status, not 'failed'.
 * - Optimistic concurrency: WHERE status='running' prevents a race with agent completion.
 * - Does NOT call executionTracker.onJobStatus(), to avoid redundant DB writes; it
 *   updates in-memory state and calls completeRunIfAllJobsTerminal instead.
 * - Finishes a run whose every job is terminal but whose finalizer never ran
 *   (a coordinator that died mid-way, or a registration-window holder that
 *   died after a sibling deferred to it).
 * - Force-terminates stale agents via the scaler manager and completes their GitHub
 *   check runs as timed_out.
 */

import { sql, type Kysely } from 'kysely';
import { routeRelease } from '../approvals/resume-router.js';
import { releaseQueuedHolds } from '../contexts/release-queued-holds.js';
import type { Database } from '../db/types.js';
import { selectStaleDispatchCandidates } from './stale-dispatch-candidates.js';
import { selectAllTerminalRunCandidates } from './all-terminal-runs.js';
import {
  DEFAULT_RECOVERY_GRACE_MS,
  instanceLivenessGraceMs,
} from '../cluster/instance-heartbeat.js';
import type { ExecutionTracker } from '../reporting/execution-tracker.js';
import type { CheckRunReporter } from '../reporting/check-run-reporter.js';
import type { ScalerManager } from '../scaler/manager.js';
import type { Dispatcher } from '../agent/dispatcher.js';
import type { AgentRegistry } from '../agent/registry.js';
import { createLogger, toErrorMessage } from '@kici-dev/shared';
import {
  CheckRunConclusion,
  ExecutionJobStatus,
  HoldScope,
  StepApprovalOutcome,
} from '@kici-dev/engine';
import { deletePendingWorkflowContext } from '../pipeline/pending-workflow-context.js';
import { completeUndispatchedHoldChecks } from '../pipeline/undispatched-hold-checks.js';
import {
  buildHoldEndedSummary,
  settleSecurityCheckForOutcome,
  HoldOutcome,
  type ResolveCheckStatusPoster,
} from '../pipeline/security-hold-check.js';
import {
  staleRunsDetectedTotal,
  staleDetectionDurationSeconds,
  setStaleRunsCurrent,
} from '../metrics/prometheus.js';
import type { HeldRunStore, ReleaseSignal } from '../contexts/held-runs.js';
import type { HeldRun } from '../db/types.js';
import type { StepApprovalBridge } from '../approvals/step-approval-bridge.js';
import type { AccessLogWriter } from '../audit/access-log.js';
import { DispatchQueueStatus } from '../queue/job-queue.js';
import type { PeerRegistry } from '../cluster/peer-registry.js';
import { shouldDeferReroutedJob } from '../cluster/rerouted-job-guard.js';
import type { ClusterSettingsReader } from '../cluster/cluster-settings-reader.js';
import { runDetached } from '../helpers/run-detached.js';

const logger = createLogger({ prefix: 'stale-detector' });

export interface StaleRunDetectorDeps {
  db: Kysely<Database>;
  executionTracker: ExecutionTracker;
  checkRunReporter?: CheckRunReporter;
  scalerManager?: ScalerManager;
  dispatcher: Dispatcher;
  registry: AgentRegistry;
  /**
   * Defers failing a job rerouted to a remote worker peer while that peer is still
   * connected — its terminal status may still be replayed from the worker's durable outbox.
   */
  peerRegistry: PeerRegistry;
  /** Fleet-wide cluster tunables (reroute flap-grace override). */
  clusterSettings: ClusterSettingsReader;
  /** Cluster default for the reroute flap-grace window (config.rerouteFlapGraceMs). */
  rerouteFlapGraceFallbackMs: number;
  /** Ms after which a job is stale. Default: heartbeatIntervalMs * multiplier */
  staleThresholdMs: number;
  /** Scan interval in ms. Default: 60_000 */
  scanIntervalMs: number;
  /**
   * How stale a `cluster_instances` heartbeat may be and still read as live,
   * for the all-terminal sweep's registration-window holder check. Defaults to
   * {@link instanceLivenessGraceMs} at the default recovery grace period.
   */
  instanceLivenessGraceMs?: number;
  /** Expires overdue held runs. If not set, held run cleanup is skipped. */
  heldRunStore?: HeldRunStore;
  /** Notified when a step-scoped hold expires, so the waiting agent fails the step. */
  stepApprovalBridge?: StepApprovalBridge;
  /** Fails a whole run when a workflow-scoped approval hold expires. */
  failRun?: (runId: string, reason: string) => Promise<void>;
  /**
   * Fails the gated job when a job-scoped approval hold expires (`endHeldJob`);
   * its siblings run on and the run finalizes when its last job ends.
   */
  endHeldJob?: (hold: HeldRun, reason: string) => Promise<void>;
  /**
   * Retries the ending of jobs that rejected or expired job-scoped holds left
   * stranded (`createStrandedHeldJobSweep`). If not set, the retry is skipped.
   */
  endStrandedHeldJobs?: () => Promise<number>;
  /**
   * Resumes a workflow whose install-gate wait-timer hold has elapsed, via the same
   * `resumeWorkflow` path as reviewer approvals. If not set, wait-timer workflow holds
   * are not auto-released.
   */
  onWorkflowRelease?: (signal: ReleaseSignal) => Promise<void>;
  /**
   * Re-dispatches the job of a released JOB-scoped hold. Such a hold has a pending job
   * context, not a pending workflow context, so it cannot go through `onWorkflowRelease`.
   */
  onJobRelease?: (signal: ReleaseSignal) => Promise<void>;
  /**
   * `ContextStore.matchContext`: the queued-concurrency sweep needs each group's
   * `concurrency_limit` to know how many holds a freed slot lets through.
   */
  matchContext?: (
    orgId: string,
    name: string,
  ) => Promise<{ concurrency_limit: number | null } | null>;
  /** If not set, expiry audit rows (`held_run.expire`) are skipped. */
  accessLogWriter?: AccessLogWriter;
  /**
   * Resolves the check poster serving a routing key, so an expiring security hold's
   * `KiCI Security` check can be completed. A function rather than the registry, because
   * the registry instance is replaced when sources are (re)loaded and this detector
   * outlives that. If not set, an expiring security hold's check is left alone.
   */
  resolveCheckStatusPoster?: ResolveCheckStatusPoster;
}

export class StaleRunDetector {
  private readonly db: Kysely<Database>;
  private readonly executionTracker: ExecutionTracker;
  private readonly checkRunReporter?: CheckRunReporter;
  private readonly scalerManager?: ScalerManager;
  private readonly dispatcher: Dispatcher;
  private readonly registry: AgentRegistry;
  private readonly peerRegistry: PeerRegistry;
  private readonly clusterSettings: ClusterSettingsReader;
  private readonly rerouteFlapGraceFallbackMs: number;
  private readonly staleThresholdMs: number;
  private readonly scanIntervalMs: number;
  private readonly instanceLivenessGraceMs: number;
  private readonly heldRunStore?: HeldRunStore;
  private readonly stepApprovalBridge?: StepApprovalBridge;
  private readonly failRun?: (runId: string, reason: string) => Promise<void>;
  private readonly endHeldJob?: StaleRunDetectorDeps['endHeldJob'];
  private readonly endStrandedHeldJobs?: StaleRunDetectorDeps['endStrandedHeldJobs'];
  private readonly onWorkflowRelease?: (signal: ReleaseSignal) => Promise<void>;
  private readonly onJobRelease?: (signal: ReleaseSignal) => Promise<void>;
  private readonly matchContext?: StaleRunDetectorDeps['matchContext'];
  private readonly accessLogWriter?: AccessLogWriter;
  private readonly resolveCheckStatusPoster?: ResolveCheckStatusPoster;
  private interval: ReturnType<typeof setInterval> | null = null;

  constructor(deps: StaleRunDetectorDeps) {
    this.db = deps.db;
    this.executionTracker = deps.executionTracker;
    this.checkRunReporter = deps.checkRunReporter;
    this.scalerManager = deps.scalerManager;
    this.dispatcher = deps.dispatcher;
    this.registry = deps.registry;
    this.peerRegistry = deps.peerRegistry;
    this.clusterSettings = deps.clusterSettings;
    this.rerouteFlapGraceFallbackMs = deps.rerouteFlapGraceFallbackMs;
    this.staleThresholdMs = deps.staleThresholdMs;
    this.scanIntervalMs = deps.scanIntervalMs;
    this.instanceLivenessGraceMs =
      deps.instanceLivenessGraceMs ?? instanceLivenessGraceMs(DEFAULT_RECOVERY_GRACE_MS);
    this.heldRunStore = deps.heldRunStore;
    this.stepApprovalBridge = deps.stepApprovalBridge;
    this.failRun = deps.failRun;
    this.endHeldJob = deps.endHeldJob;
    this.endStrandedHeldJobs = deps.endStrandedHeldJobs;
    this.onWorkflowRelease = deps.onWorkflowRelease;
    this.onJobRelease = deps.onJobRelease;
    this.matchContext = deps.matchContext;
    this.accessLogWriter = deps.accessLogWriter;
    this.resolveCheckStatusPoster = deps.resolveCheckStatusPoster;
  }

  /**
   * Release queued concurrency holds whose group now has a free slot.
   *
   * This is the release half of a context's concurrency gate, which returns `queue` and
   * holds the job when its limit is met; without it, holds sit pending until the expiry
   * sweep expires them and their jobs never run.
   *
   * Driven from the periodic scan rather than from job completion: the completion
   * callback is constructed before the dispatcher, coordinator and context store exist,
   * so wiring it there would thread four refs through a hot path. The cost is up to one
   * scan interval before a freed slot is reused, acceptable for a throughput control —
   * and every release re-checks the limit, so the bound is never exceeded.
   */
  private async releaseFreedConcurrencyHolds(): Promise<void> {
    if (!this.heldRunStore || !this.onJobRelease || !this.matchContext) return;
    const onJobRelease = this.onJobRelease;
    const matchContext = this.matchContext;
    try {
      const queued = await this.heldRunStore.listAllQueuedHolds();
      // One release pass per distinct (org, group): the limit is per group, so
      // sweeping per hold would re-check the same group N times.
      const groups = new Map<string, { orgId: string; group: string }>();
      for (const hold of queued) {
        if (!hold.orgId || !hold.concurrencyGroup) continue;
        groups.set(`${hold.orgId}\u0000${hold.concurrencyGroup}`, {
          orgId: hold.orgId,
          group: hold.concurrencyGroup,
        });
      }
      for (const { orgId, group } of groups.values()) {
        const cfg = await matchContext(orgId, group);
        if (!cfg) continue;
        await releaseQueuedHolds({
          db: this.db,
          heldRunStore: this.heldRunStore,
          orgId,
          concurrencyGroup: group,
          concurrencyLimit: cfg.concurrency_limit,
          onJobRelease,
        });
      }
    } catch (err) {
      logger.error('Error releasing freed concurrency holds', { error: toErrorMessage(err) });
    }
  }

  /**
   * Release elapsed wait-timer holds at ANY scope: a workflow install-gate hold
   * rebuilds its workflow dispatch context, a job-scoped hold re-dispatches its job.
   *
   * Runs BEFORE `expireOverdueHolds` so a wait hold resumes rather than being failed;
   * that sweep is not scope-filtered, so the ordering is load-bearing.
   */
  private async releaseDueWaitHolds(): Promise<void> {
    if (!this.heldRunStore) return;
    try {
      const released = await this.heldRunStore.releaseDueWaitHolds();
      for (const signal of released) {
        try {
          await routeRelease(signal, {
            onWorkflowRelease: this.onWorkflowRelease,
            onJobRelease: async (s: ReleaseSignal) => {
              if (!this.onJobRelease) {
                // Loud: the hold row is already flipped to `released`, so a
                // missing handler means the job is stranded rather than retried.
                logger.error('Job-scoped wait hold released with no job-release handler', {
                  runId: s.runId,
                  jobId: s.jobId,
                  holdId: s.holdId,
                });
                return;
              }
              await this.onJobRelease(s);
            },
          });
        } catch (err) {
          logger.error('Error resuming workflow after wait-timer release', {
            runId: signal.runId,
            error: toErrorMessage(err),
          });
        }
      }
      if (released.length > 0) {
        logger.info('Released workflow wait-timer install holds', { count: released.length });
      }
    } catch (err) {
      logger.error('Error releasing due wait holds', { error: toErrorMessage(err) });
    }
  }

  /**
   * Expires every overdue approval hold, then routes each hold the flip claimed by scope:
   * step-scoped holds notify the waiting agent (which fails the step), job-scoped holds
   * fail the gated job, and workflow-scoped holds fail the whole run.
   *
   * The flip comes first, so a hold a reviewer decided in the meantime is not expired
   * over that decision. It also takes the whole batch out of the security check's
   * contention query, so two expired holds on one commit do not each refuse on account of
   * the other. Settled commits are tracked so one sweep writes each shared check once.
   */
  private async expireOverdueHolds(): Promise<void> {
    if (!this.heldRunStore) return;
    try {
      const expired = await this.heldRunStore.expireOverdue();
      if (expired.length > 0) {
        logger.info('Expired overdue held runs', { expiredCount: expired.length });
      }
      const settledCommits = new Set<string>();
      for (const hold of expired) {
        try {
          if (hold.hold_scope === HoldScope.enum.step) {
            this.stepApprovalBridge?.resolve(hold.id, StepApprovalOutcome.enum.expired);
          } else if (hold.hold_scope === HoldScope.enum.workflow) {
            await this.failRun?.(
              hold.run_id,
              `Approval expired for ${HoldScope.enum.workflow} hold`,
            );
          } else {
            // The job fails through the job-status path, so the run's checks complete
            // when it finalizes.
            await this.endHeldJob?.(hold, `Approval expired for ${HoldScope.enum.job} hold`);
          }
          // Only a release or rejection consumes a workflow-scoped hold's stored dispatch
          // context, so expiry drops it here — otherwise every unapproved fork PR leaves
          // one behind until an orchestrator restart sweeps it as terminal.
          //
          // `failRun` writes DB rows and never fires `onExecutionComplete` (the one
          // callback wired to `updateWorkflowStatus`), so the queued `kici/<workflow>`
          // and per-job check runs are closed as `timed_out` here, before the context
          // they derive from is deleted.
          if (hold.hold_scope === HoldScope.enum.workflow) {
            await completeUndispatchedHoldChecks({
              db: this.db,
              checkRunReporter: this.checkRunReporter,
              runId: hold.run_id,
              conclusion: CheckRunConclusion.enum.timed_out,
              // Same summary as the security check below, so both agree why the run never started.
              summary: buildHoldEndedSummary({
                outcome: HoldOutcome.Expired,
                scope: HoldScope.enum.workflow,
              }),
            });
            await deletePendingWorkflowContext(this.db, hold.run_id);
          }
          // Nothing above completes a pending `KiCI Security` check the hold posted:
          // `failRun` writes rows, not check runs, and a job's failure completes only the
          // run's `kici/` checks. Settle at EVERY scope — an install-gate hold posted no such
          // check and the settler declines for it rather than fabricating one.
          const settled = await settleSecurityCheckForOutcome({
            db: this.db,
            resolvePoster: this.resolveCheckStatusPoster,
            hold,
            outcome: HoldOutcome.Expired,
            skipCommits: settledCommits,
          });
          if (settled.commit && settled.posted) settledCommits.add(settled.commit);
          // Expiry is automatic (no human / Keycloak user context), so the audit actor
          // is the stale-detector system component.
          runDetached(
            logger,
            'Access log write',
            () =>
              this.accessLogWriter?.record({
                orgId: hold.org_id,
                routingKey: null,
                actor: { type: 'system', component: 'stale-detector' },
                action: 'held_run.expire',
                target: { type: 'held_run', id: hold.id },
                requestId: null,
                source: 'platform_proxy',
                outcome: 'allowed',
                meta: {
                  runId: hold.run_id,
                  jobId: hold.job_id,
                  holdScope: hold.hold_scope,
                },
              }),
            { heldRunId: hold.id },
          );
        } catch (err) {
          logger.error('Error routing expired hold', {
            holdId: hold.id,
            error: toErrorMessage(err),
          });
        }
      }
    } catch (err) {
      logger.error('Error expiring held runs', { error: toErrorMessage(err) });
    }
  }

  /** Never throws: a failed retry must not stop the rest of the scan. */
  private async retryStrandedHeldJobs(): Promise<void> {
    if (!this.endStrandedHeldJobs) return;
    try {
      await this.endStrandedHeldJobs();
    } catch (err) {
      logger.error('Error ending stranded held jobs', { error: toErrorMessage(err) });
    }
  }

  /**
   * Fail jobs left in 'recovering' state by a previous orchestrator instance.
   *
   * Recovery timers are in-memory (Dispatcher) and lost on restart, so such jobs have
   * no path to completion. Call during startup, before the first periodic scan.
   */
  async cleanupOrphanedRecoveryJobs(): Promise<void> {
    const affectedJobs = await this.db
      .selectFrom('execution_jobs')
      .select(['run_id'])
      .where('status', '=', ExecutionJobStatus.enum.recovering)
      .execute();

    if (affectedJobs.length === 0) return;

    await this.db
      .updateTable('execution_jobs')
      .set({
        status: ExecutionJobStatus.enum.failed,
        error_message: 'Job failed: orchestrator restarted during recovery (recovery state lost)',
        completed_at: new Date(),
      })
      .where('status', '=', ExecutionJobStatus.enum.recovering)
      .execute();

    await this.db
      .updateTable('dispatch_queue')
      .set({ status: DispatchQueueStatus.Failed })
      .where('status', '=', DispatchQueueStatus.Recovering)
      .execute();

    logger.warn('Cleaned up orphaned recovering jobs from previous instance', {
      count: affectedJobs.length,
    });

    // Without this, runs whose only active jobs were 'recovering' stay 'running'
    // forever (scan() only checks running/dispatched jobs).
    const affectedRunIds = new Set(affectedJobs.map((j) => j.run_id));
    for (const runId of affectedRunIds) {
      try {
        await this.executionTracker.completeRunIfAllJobsTerminal(runId);
      } catch (err) {
        logger.error('Error checking run completion after orphaned recovery cleanup', {
          runId,
          error: toErrorMessage(err),
        });
      }
    }
  }

  /** Runs an immediate scan for crash recovery, then starts periodic scans. */
  async start(): Promise<void> {
    await this.scan();

    this.interval = setInterval(() => {
      this.scan().catch((err) => {
        logger.error('Stale detection scan error (interval)', {
          error: toErrorMessage(err),
          stack: err instanceof Error ? err.stack : undefined,
        });
      });
    }, this.scanIntervalMs);
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  /**
   * Run a single stale detection scan:
   * A. Running jobs with old heartbeat (last_heartbeat_at < threshold)
   * B. Running jobs with NULL heartbeat (created_at < threshold, pre-heartbeat jobs)
   * C. Dispatched queue entries that were never acknowledged
   * then checks run completion for affected runs.
   *
   * Jobs in 'recovering' state are NOT scanned: the Dispatcher owns their per-job
   * recovery timers, and every sub-scan filters on status='running' or 'dispatched'.
   */
  async scan(): Promise<void> {
    try {
      const threshold = new Date(Date.now() - this.staleThresholdMs);
      // Only jobs created in the last 24 hours, to avoid scanning ancient history
      const timeBound = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const affectedRunIds = new Set<string>();
      let staleCount = 0;

      // Sub-scan A
      staleCount += await this.scanStaleRunningJobs(threshold, timeBound, affectedRunIds);

      // Sub-scan B (falls back to created_at)
      staleCount += await this.scanStaleRunningJobsNullHeartbeat(
        threshold,
        timeBound,
        affectedRunIds,
      );

      // Sub-scan C
      staleCount += await this.scanStaleDispatchedJobs(threshold, timeBound, affectedRunIds);

      // Sub-scan F: all-terminal runs whose finalizer never ran, finished from the rows
      // by the DB-fallback path of the same completion check as the sub-scans above.
      await this.scanAllTerminalRuns(threshold, timeBound, affectedRunIds);

      // Sub-scan G: in-memory runs another coordinator already finished. This
      // coordinator never saw their last job, so nothing else prunes them.
      await this.executionTracker.pruneRunsFinishedElsewhere();

      // Sub-scan E: expire overdue held runs, after releasing wait-timer holds
      // so a wait-timer workflow hold resumes instead of being failed.
      if (this.heldRunStore) {
        await this.releaseDueWaitHolds();
        // Before the expire pass, so a slot freed by this scan's own
        // terminalizations is reused now rather than next tick.
        await this.releaseFreedConcurrencyHolds();
        await this.expireOverdueHolds();
      }

      // Post-scan H: end the jobs rejected or expired holds left stranded.
      await this.retryStrandedHeldJobs();

      setStaleRunsCurrent(staleCount);

      // Sub-scan D: run completion check for all affected runs
      for (const runId of affectedRunIds) {
        try {
          await this.executionTracker.completeRunIfAllJobsTerminal(runId);
        } catch (err) {
          logger.error('Error checking run completion after stale detection', {
            runId,
            error: toErrorMessage(err),
          });
        }
      }

      if (staleCount > 0) {
        logger.info('Stale detection scan complete', {
          staleJobsFound: staleCount,
          affectedRuns: affectedRunIds.size,
        });
      }
    } catch (err) {
      logger.error('Stale detection scan error', {
        error: toErrorMessage(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }
  }

  /**
   * Sub-scan F: runs left non-terminal after every job row went terminal.
   *
   * Two causes, both finished here from the rows: the coordinator that saw the last job
   * finish defers finalization while a live sibling holds a registration window open, and
   * a holder that then dies leaves nothing to re-drive the check; or a coordinator dies
   * between its jobs going terminal and its own finalization.
   */
  private async scanAllTerminalRuns(
    threshold: Date,
    timeBound: Date,
    affectedRunIds: Set<string>,
  ): Promise<void> {
    try {
      const runIds = await selectAllTerminalRunCandidates(this.db, {
        threshold,
        timeBound,
        livenessGraceMs: this.instanceLivenessGraceMs,
      });
      for (const runId of runIds) {
        logger.warn('Run left non-terminal after every job finished; finishing it from the rows', {
          runId,
        });
        affectedRunIds.add(runId);
      }
    } catch (err) {
      logger.error('All-terminal run scan failed', { error: toErrorMessage(err) });
    }
  }

  /** Sub-scan A: running jobs with stale heartbeats. */
  private async scanStaleRunningJobs(
    threshold: Date,
    timeBound: Date,
    affectedRunIds: Set<string>,
  ): Promise<number> {
    const staleJobs = await this.db
      .selectFrom('execution_jobs as ej')
      .innerJoin('execution_runs as er', 'er.run_id', 'ej.run_id')
      .select([
        'ej.run_id',
        'ej.job_id',
        'ej.job_name',
        'ej.agent_id',
        'ej.last_heartbeat_at',
        'ej.rerouted_to_peer',
        'er.workflow_name',
        'er.repo_identifier',
        'er.workflow_repo_identifier',
        // The run's trust posture, forwarded onto the check-run completion so a
        // job reaped on a fork run still explains its reduced privileges.
        'er.trust_tier',
        'er.lock_file_source',
        'er.sha',
        'er.provider',
        'er.provider_context',
        'er.routing_key',
      ])
      .where('ej.status', '=', ExecutionJobStatus.enum.running)
      .where('ej.last_heartbeat_at', 'is not', null)
      .where('ej.last_heartbeat_at', '<', threshold)
      .where('ej.created_at', '>', timeBound)
      .execute();

    let markedCount = 0;
    for (const job of staleJobs) {
      try {
        const marked = await this.markJobStale(job, affectedRunIds);
        if (marked) markedCount++;
      } catch (err) {
        // Log-and-continue: one job's failure must not abort the whole scan
        // tick and strand the remaining jobs (same per-item guard as sub-scan
        // D).
        logger.error('Error marking job stale', {
          runId: job.run_id,
          jobId: job.job_id,
          error: toErrorMessage(err),
        });
      }
    }

    return markedCount;
  }

  /**
   * Sub-scan B: running jobs with NULL heartbeat and old created_at — started before the
   * heartbeat system existed, or the initial heartbeat was never set.
   */
  private async scanStaleRunningJobsNullHeartbeat(
    threshold: Date,
    timeBound: Date,
    affectedRunIds: Set<string>,
  ): Promise<number> {
    const staleJobs = await this.db
      .selectFrom('execution_jobs as ej')
      .innerJoin('execution_runs as er', 'er.run_id', 'ej.run_id')
      .select([
        'ej.run_id',
        'ej.job_id',
        'ej.job_name',
        'ej.agent_id',
        'ej.last_heartbeat_at',
        'ej.rerouted_to_peer',
        'ej.created_at',
        'er.workflow_name',
        'er.repo_identifier',
        'er.workflow_repo_identifier',
        // The run's trust posture, forwarded onto the check-run completion so a
        // job reaped on a fork run still explains its reduced privileges.
        'er.trust_tier',
        'er.lock_file_source',
        'er.sha',
        'er.provider',
        'er.provider_context',
        'er.routing_key',
      ])
      .where('ej.status', '=', ExecutionJobStatus.enum.running)
      .where('ej.last_heartbeat_at', 'is', null)
      .where('ej.created_at', '<', threshold)
      .where('ej.created_at', '>', timeBound)
      .execute();

    let markedCount = 0;
    for (const job of staleJobs) {
      try {
        const marked = await this.markJobStale(job, affectedRunIds);
        if (marked) markedCount++;
      } catch (err) {
        // Log-and-continue: one job's failure must not abort the whole scan
        // tick and strand the remaining jobs (same per-item guard as sub-scan
        // D).
        logger.error('Error marking job stale', {
          runId: job.run_id,
          jobId: job.job_id,
          error: toErrorMessage(err),
        });
      }
    }

    return markedCount;
  }

  /**
   * Sub-scan C: dispatches the agent never started — the dispatch_queue row is still
   * 'dispatched' AND no execution_jobs row is 'running'. Once the agent reports the job
   * running, sub-scans A and B supervise `execution_jobs.last_heartbeat_at`. Without this
   * filter, a job whose first step legitimately exceeds the dispatch threshold (e.g. an
   * inline `npm install` for a workflow that imports `@kici-dev/sdk`) would be marked
   * stale before sub-scan A's heartbeat path could keep it alive.
   *
   * 'queued' jobs are legitimately waiting for agents; the queue timeout in
   * {@link JobQueue.markExpired} handles them.
   */
  private async scanStaleDispatchedJobs(
    threshold: Date,
    timeBound: Date,
    affectedRunIds: Set<string>,
  ): Promise<number> {
    const staleEntries = await selectStaleDispatchCandidates(this.db, threshold, timeBound);

    let markedCount = 0;
    for (const entry of staleEntries) {
      const dqResult = await this.db
        .updateTable('dispatch_queue')
        .set({ status: DispatchQueueStatus.Failed })
        .where('id', '=', sql<string>`${entry.id}::uuid`)
        .where('status', '=', DispatchQueueStatus.Dispatched)
        .executeTakeFirst();

      if (!dqResult.numUpdatedRows || dqResult.numUpdatedRows === 0n) {
        continue; // Already handled by another process
      }

      const errorMessage = 'No heartbeat -- dispatch never acknowledged';
      const ejResult = await this.db
        .updateTable('execution_jobs')
        .set({
          status: ExecutionJobStatus.enum.timed_out_stale,
          completed_at: new Date(),
          error_message: errorMessage,
        })
        .where('run_id', '=', sql<string>`${entry.run_id}::uuid`)
        .where('job_name', '=', entry.job_name)
        .where('status', 'in', [
          ExecutionJobStatus.enum.pending,
          ExecutionJobStatus.enum.queued,
          ExecutionJobStatus.enum.running,
        ])
        .executeTakeFirst();

      if (ejResult.numUpdatedRows && ejResult.numUpdatedRows > 0n) {
        const ejRow = await this.db
          .selectFrom('execution_jobs')
          .select(['job_id'])
          .where('run_id', '=', sql<string>`${entry.run_id}::uuid`)
          .where('job_name', '=', entry.job_name)
          .executeTakeFirst();

        if (ejRow) {
          this.executionTracker.updateInMemoryJob(
            entry.run_id,
            ejRow.job_id,
            ExecutionJobStatus.enum.timed_out_stale,
          );

          this.executionTracker.forwardJobTerminalStatus(
            entry.run_id,
            ejRow.job_id,
            entry.job_name,
            ExecutionJobStatus.enum.timed_out_stale,
            errorMessage,
          );

          this.executionTracker.emitInfraEvent(entry.run_id, 'orchestrator.job.stale_detected', {
            jobId: ejRow.job_id,
            metadata: {
              jobName: entry.job_name,
              reason: errorMessage,
            },
          });
        }

        affectedRunIds.add(entry.run_id);

        logger.warn('Stale dispatched job detected', {
          runId: entry.run_id,
          jobName: entry.job_name,
          dispatchQueueId: entry.id,
          previousStatus: entry.status,
        });

        markedCount++;
        staleRunsDetectedTotal.add(1);

        if (this.checkRunReporter) {
          const [owner, repo] = entry.repo_identifier.split('/');
          const providerCtx =
            typeof entry.provider_context === 'string'
              ? JSON.parse(entry.provider_context)
              : (entry.provider_context ?? {});
          const installationId =
            typeof providerCtx.installationId === 'number' ? providerCtx.installationId : undefined;

          this.checkRunReporter.updateJobStatus({
            provider: entry.provider,
            owner,
            repo,
            sha: entry.sha,
            workflowName: entry.workflow_name,
            // Present only for a cross-repository global run: qualifies the check-run
            // name so a stale global job cannot resolve the acted-on repo's same-named check.
            ...(entry.workflow_repo_identifier && {
              workflowRepoIdentifier: entry.workflow_repo_identifier,
            }),
            jobName: entry.job_name,
            state: ExecutionJobStatus.enum.timed_out_stale,
            description: errorMessage,
            installationId,
            routingKey: entry.routing_key ?? undefined,
            // A stale reap is a completion like any other: without the posture, the one
            // check a degraded fork run gets would not explain its reduced privileges.
            ...(entry.trust_tier && { trustTier: entry.trust_tier }),
            ...(entry.lock_file_source && { lockFileSource: entry.lock_file_source }),
            // Explicit: the tick fires from a setInterval outside any request-context ALS
            // frame, so the reporter's fallback can't find the runId; buildDetailsUrl()
            // would return undefined and GitHub defaults details_url to the App homepage.
            runId: entry.run_id,
          });
        }
      }
    }

    return markedCount;
  }

  /** Mark a running job timed_out_stale. Shared by sub-scans A and B. */
  private async markJobStale(
    job: {
      run_id: string;
      job_id: string;
      job_name: string;
      agent_id: string | null;
      last_heartbeat_at: Date | null;
      rerouted_to_peer: string | null;
      workflow_name: string;
      repo_identifier: string;
      workflow_repo_identifier: string | null;
      trust_tier: string | null;
      lock_file_source: string | null;
      sha: string;
      provider: string;
      provider_context: string;
      routing_key: string | null;
    },
    affectedRunIds: Set<string>,
  ): Promise<boolean> {
    // Defer failing a job rerouted to a worker peer that is connected, or was seen within
    // the flap-grace window: its terminal status may still replay from the worker's
    // durable outbox. A worker gone past the grace window is NOT deferred.
    const flapGraceMs = await this.clusterSettings.getNumber(
      'reroute_flap_grace_ms',
      this.rerouteFlapGraceFallbackMs,
    );
    if (shouldDeferReroutedJob(job, this.peerRegistry, { flapGraceMs })) {
      logger.info('Deferring stale-fail for rerouted job; worker peer connected or recently seen', {
        runId: job.run_id,
        jobId: job.job_id,
        peer: job.rerouted_to_peer,
      });
      return false;
    }

    const now = new Date();
    const staleDurationMs = job.last_heartbeat_at
      ? now.getTime() - new Date(job.last_heartbeat_at).getTime()
      : undefined;
    const errorMessage = staleDurationMs
      ? `No heartbeat received for ${Math.round(staleDurationMs / 1000)}s`
      : 'No heartbeat received (heartbeat was never set)';

    // Optimistic: only if still running
    const result = await this.db
      .updateTable('execution_jobs')
      .set({
        status: ExecutionJobStatus.enum.timed_out_stale,
        completed_at: now,
        error_message: errorMessage,
      })
      .where('run_id', '=', job.run_id)
      .where('job_id', '=', job.job_id)
      .where('status', '=', ExecutionJobStatus.enum.running)
      .executeTakeFirst();

    if (!result.numUpdatedRows || result.numUpdatedRows === 0n) {
      return false; // Job already completed (race with agent)
    }

    logger.warn('Stale running job detected', {
      runId: job.run_id,
      jobId: job.job_id,
      jobName: job.job_name,
      workflowName: job.workflow_name,
      repoIdentifier: job.repo_identifier,
      agentId: job.agent_id,
      lastHeartbeatAt: job.last_heartbeat_at?.toISOString(),
      staleDurationMs,
    });

    staleRunsDetectedTotal.add(1);
    if (staleDurationMs !== undefined) {
      staleDetectionDurationSeconds.record(staleDurationMs / 1000);
    }

    // In-memory only (no redundant DB write via onJobStatus)
    this.executionTracker.updateInMemoryJob(
      job.run_id,
      job.job_id,
      ExecutionJobStatus.enum.timed_out_stale,
    );

    // Keeps the Platform's execution_jobs projection in sync
    this.executionTracker.forwardJobTerminalStatus(
      job.run_id,
      job.job_id,
      job.job_name,
      ExecutionJobStatus.enum.timed_out_stale,
      errorMessage,
    );

    this.executionTracker.emitInfraEvent(job.run_id, 'orchestrator.job.stale_detected', {
      jobId: job.job_id,
      metadata: {
        jobName: job.job_name,
        agentId: job.agent_id,
        staleDurationMs,
        lastHeartbeatAt: job.last_heartbeat_at?.toISOString(),
        reason: errorMessage,
      },
    });

    // So the dashboard doesn't show stale running indicators
    await this.executionTracker.cancelStepsForJob(job.run_id, job.job_id, errorMessage);

    affectedRunIds.add(job.run_id);

    if (this.checkRunReporter) {
      const [owner, repo] = job.repo_identifier.split('/');
      const providerCtx =
        typeof job.provider_context === 'string'
          ? JSON.parse(job.provider_context)
          : (job.provider_context ?? {});
      const installationId =
        typeof providerCtx.installationId === 'number' ? providerCtx.installationId : undefined;

      this.checkRunReporter.updateJobStatus({
        provider: job.provider,
        owner,
        repo,
        sha: job.sha,
        workflowName: job.workflow_name,
        // Cross-repository global run only — see `CheckRunReporter.workflowLabel`.
        ...(job.workflow_repo_identifier && {
          workflowRepoIdentifier: job.workflow_repo_identifier,
        }),
        jobName: job.job_name,
        state: ExecutionJobStatus.enum.timed_out_stale,
        description: errorMessage,
        installationId,
        routingKey: job.routing_key ?? undefined,
        // See the queue-scan site: a reaped job's check is a completion too.
        ...(job.trust_tier && { trustTier: job.trust_tier }),
        ...(job.lock_file_source && { lockFileSource: job.lock_file_source }),
        runId: job.run_id,
      });
    }

    if (job.agent_id) {
      if (this.scalerManager) {
        this.scalerManager.onAgentDisconnected(job.agent_id);
      }
      // Disconnect only the registration still holding the stale job. An agent that
      // reconnected since may be running another job: disconnecting it would put that
      // job into a recovery no reconnect ever ends, and drop the agent from the
      // registry while its socket stays open.
      if (
        this.registry.get(job.agent_id) &&
        this.dispatcher.getAgentIdForJob(job.job_id) === job.agent_id
      ) {
        await this.dispatcher.onAgentDisconnect(job.agent_id);
      }
    }

    return true;
  }
}
