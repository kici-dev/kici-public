---
title: Stale run detection architecture
description: Architecture deep-dive into KiCI's two-tier stale detection and failure marking system
---

This document describes the architecture of KiCI's stale run detection system, which automatically detects and marks CI jobs that have stopped responding.

## Two-tier model

KiCI uses a two-tier detection model that covers both agent-level and orchestrator-level failures:

```
Tier 1 (Orchestrator):
  Agent --job.heartbeat (60s)--> Orchestrator WS handler
                                      |
                                      v
                              execution_jobs.last_heartbeat_at
                                      |
                              StaleRunDetector --scan (60s)--> DB
                                      |
                                      v
                              Mark timed_out_stale + GitHub check run + force-terminate

Tier 2 (Upstream):
  Orchestrator --WS connection--> KiCI
                                    |
                              WS disconnect event
                                    |
                                    v
                              Stale-orch detector --scan after threshold
                                    |
                                    v
                              Mark execution_runs failed (jobs timed_out_stale)
```

### Why two tiers

A single detection tier cannot cover all failure modes:

- **Agent dies**: The orchestrator detects this via missing heartbeats (Tier 1).
- **Orchestrator dies**: Only the upstream tier can detect this because it holds the WS connection (Tier 2).
- **Network partition**: Depending on which side of the partition, either tier may detect the failure.

## Heartbeat flow

### Agent side

The agent sends a `job.heartbeat` message every 60 seconds (configurable via `KICI_JOB_HEARTBEAT_INTERVAL_MS`) for each running job. The heartbeat timer starts when the job enters the `running` state and is cleaned up in a `finally` block to handle all exit paths (success, failure, cancellation).

Heartbeats use the buffered `send()` path (not `sendDirect()`) so they queue during temporary orchestrator disconnects and flush on reconnect.

The `job.heartbeat` schema is lightweight (no `messageId`):

```typescript
{
  type: 'job.heartbeat',
  runId: string,
  jobId: string,
  timestamp: number
}
```

### Orchestrator side

The orchestrator handles `job.heartbeat` messages in the agent WS handler and calls `executionTracker.updateJobHeartbeat()`, which updates `execution_jobs.last_heartbeat_at` with an optimistic `WHERE status='running'` clause (completed jobs are safely skipped).

An **initial `last_heartbeat_at`** is set when the job enters the `running` state via `onJobStatus()`. This ensures newly-running jobs have a heartbeat timestamp before the first periodic heartbeat arrives (60 seconds later).

### Separate from WS heartbeat

The per-job heartbeat (60s) is separate from the WebSocket-level heartbeat (30s). The WS heartbeat monitors connection-level health (handled by `AgentHeartbeatMonitor`), while the job heartbeat monitors job-level liveness (handled by `StaleRunDetector`).

## Detection flow

`StaleRunDetector` runs a periodic scan at a configurable interval (default 60s). Each scan runs the sub-scans A, B, C, F and G, followed by the post-scan steps E, H and D:

### Sub-scan A: stale running jobs (heartbeat present)

```sql
SELECT ej.*, er.workflow_name, er.repo_identifier, er.sha, er.provider, er.provider_context
FROM execution_jobs ej
INNER JOIN execution_runs er ON er.run_id = ej.run_id
WHERE ej.status = 'running'
  AND ej.last_heartbeat_at IS NOT NULL
  AND ej.last_heartbeat_at < :threshold
```

Finds running jobs where the last heartbeat is older than the stale threshold (default: 2 minutes).

### Sub-scan B: stale running jobs (NULL heartbeat)

```sql
WHERE ej.status = 'running'
  AND ej.last_heartbeat_at IS NULL
  AND ej.created_at < :threshold
```

Catches jobs that started before the heartbeat system existed, or where the initial heartbeat was never set. Falls back to `created_at` as the staleness indicator.

### Sub-scan C: stale dispatched queue entries

```sql
SELECT id, run_id, job_name FROM dispatch_queue
WHERE status = 'dispatched'
  AND created_at < :threshold
```

Detects jobs that were dispatched to an agent but never acknowledged (agent died after dispatch, before starting execution). Both the `dispatch_queue` entry and the corresponding `execution_jobs` row are marked as failed/timed_out_stale, ensuring `dispatch_queue` failures propagate to the execution tables.

### Sub-scan F: runs left behind after every job finished

```sql
SELECT er.run_id, er.registration_window_instance_id FROM execution_runs er
WHERE er.status IN ('pending', 'running')
  AND EXISTS (SELECT 1 FROM execution_jobs ej WHERE ej.run_id = er.run_id)
  AND NOT EXISTS (SELECT 1 FROM execution_jobs ej WHERE ej.run_id = er.run_id AND ej.status NOT IN (:terminal))
  AND (SELECT COALESCE(MAX(ej.completed_at), er.started_at) FROM execution_jobs ej WHERE ej.run_id = er.run_id) < :threshold
```

Finds runs whose every job row is terminal while the run row is not, with the last completion older than the stale threshold so a completion in flight is not raced. A candidate whose `registration_window_instance_id` names a coordinator with a live `cluster_instances` heartbeat is skipped: that coordinator still has jobs to register for the run. The rest are added to the affected set, so post-scan D finishes them from the rows.

This is the backstop for a coordinator that died between its last job finishing and its own completion write, and for a registration-window holder that died after a sibling coordinator deferred to it.

### Sub-scan G: in-memory runs finished elsewhere

Calls `ExecutionTracker.pruneRunsFinishedElsewhere()`: one query over the runs this orchestrator still holds in memory as unfinished, returning those whose `execution_runs` row is terminal. Each is released the way the finalizing path releases its own run: marked complete in memory, per-run state shed, pruned after the grace period. No completion event is emitted and the row is not written, because the finalizer already did both.

In a cluster the last job of a run may report to a sibling coordinator, which finalizes the run and prunes its own state. This orchestrator's copy has no later trigger. Without this sub-scan it would stay in memory for the life of the process.

### Post-scan E: held run expiry

If a `HeldRunStore` is configured, calls `heldRunStore.expireOverdue()`, which flips every pending hold past its expiry deadline to `expired` and returns the rows it flipped. The flip is the claim: the scan routes only those rows, so a hold a reviewer approved or rejected in the meantime is never also expired. A job-scoped hold fails its job through `ExecutionTracker.onJobStatus` with an `Approval expired` reason. A workflow-scoped hold fails its run. A step-scoped hold tells the waiting agent to fail the step. This is a separate concern from heartbeat-based staleness -- held runs are waiting for reviewer approval, not executing.

### Post-scan H: stranded held jobs

Calls the sweep that `createStrandedHeldJobSweep` builds. It finds each job-scoped hold that has these properties:

- the hold is `rejected` or `expired`;
- the decision is more than two minutes old;
- the run is live, and the job row is still a non-terminal `needs-pending-` placeholder;
- no `dispatch_queue` row exists for the run and the job.

It ends each such job through `endHeldJob`, with the job-status path a decision uses. Each scan takes up to 100 holds, oldest decision first. The next scan continues after the last hold that the scan took, and a scan that finds fewer than 100 holds sends the next scan back to the oldest. So a job whose ending keeps failing never keeps a later job from its retry, and a decision of any age is retried.

A decision normally ends its job at once. This post-scan retries the cases where that ending did not finish:

- the decision landed before the placeholder was registered;
- a read of the ending threw;
- `ExecutionTracker.onJobStatus` threw after the ending claimed the pending dispatch context.

The retry ends the job even when the pending context is already claimed. The job was never dispatched:

- the dispatcher writes the `dispatch_queue` row before it sends a job to an agent, and no such row exists;
- the dispatch gate refuses a job with a `rejected` or `expired` hold.

The two-minute wait keeps the retry from racing a decision or a dispatch still in flight. Two coordinators can still end the job at the same time: two retries, or a retry and a decision on another hold of the job. Each ending writes the job status with the `exclusive` option of `ExecutionTracker.onJobStatus`. The job row accepts only one terminal write, and only the ending whose write it accepts runs the job-status fan-out.

### Post-scan D: batch run completion

After all sub-scans and post-scans, collects the unique `runId` values that the sub-scans A, B, C and F found and calls `completeRunIfAllJobsTerminal()` for each. Held run expiry and the stranded held job retry add no run here: their runs finalize through `ExecutionTracker.onJobStatus`. This checks if all jobs in the run have reached terminal state and, if so, updates the `execution_runs` row.

## Status model

### timed_out_stale as distinct DB status

`timed_out_stale` is stored as a distinct value in `execution_jobs.status`, not just as an `error_message` on a `failed` row. This design enables:

- **Direct querying**: `WHERE status = 'timed_out_stale'` without parsing error messages.
- **Separate metrics**: Stale timeouts counted independently from regular failures.
- **GitHub distinction**: Maps to `timed_out` conclusion (not `failure`).

### Membership in the job status vocabulary

`timed_out_stale` is a member of the engine's `ExecutionJobStatus` Zod enum and the `TERMINAL_JOB_STATES` set (defined in `packages/engine/src/protocol/messages/execution-status.ts`), so it's recognized as a terminal status for run-completion logic across all tiers.

### Overall run status

`timed_out_stale` is treated as `failed` when computing overall run status:

- Any `timed_out_stale` job -> run status is `failed`
- `failed` takes precedence over `cancelled`

## Failure flow

When a stale job is detected:

1. **Optimistic UPDATE**: `SET status='timed_out_stale' WHERE status='running'`
2. **Log warning**: Includes runId, jobId, agentId, staleDurationMs
3. **Metric increment**: `staleRunsDetectedTotal` and `staleDetectionDurationSeconds`
4. **In-memory sync**: `executionTracker.updateInMemoryJob()` (no redundant DB write)
5. **Forward terminal status to Platform**: `executionTracker.forwardJobTerminalStatus()` keeps the Platform execution_jobs projection in sync
6. **Emit infrastructure event**: `executionTracker.emitInfraEvent()` with `orchestrator.job.stale_detected` for the dashboard timeline
7. **Cancel in-progress steps**: `executionTracker.cancelStepsForJob()` removes stale running indicators from the dashboard
8. **Check run update**: `checkRunReporter.updateJobStatus()` with `timed_out` conclusion
9. **Force-terminate agent**: `scalerManager.onAgentDisconnected()` always runs. `dispatcher.onAgentDisconnect()` runs only while the agent is registered and the dispatcher still tracks the stale job to it (`dispatcher.getAgentIdForJob()`). An agent that reconnected after the job went silent no longer holds the job and can run another one, so its connection stays open and its jobs stay out of recovery.
10. **Run completion check**: `completeRunIfAllJobsTerminal()` for each affected run (batched)

## Crash recovery

On orchestrator startup, `StaleRunDetector.start()` runs an **immediate scan** before starting the periodic interval. This catches any jobs that became stale while the orchestrator was down.

### DB-Fallback in completeRunIfAllJobsTerminal

`completeRunIfAllJobsTerminal()` has two code paths:

- **Path A (normal)**: In-memory `RunState` Map available. Checks `isRunComplete()`, computes status from in-memory job states, updates DB, fires callback.
- **Path B (crash recovery)**: In-memory Map is empty (post-restart). Queries `execution_jobs` from DB, checks if all are terminal, computes status from DB rows, updates `execution_runs`, fires callback.

Both paths write the run row only while it is still non-terminal, and both fire their callbacks only when that write actually changed the row. A run that already finished through the normal path — so the detector's recomputed status is not the recorded one — is left alone on both planes, rather than having a stale recomputation forwarded to the Platform.

Path B is critical for crash recovery: after a restart, in-memory state is empty, but the DB contains jobs that were marked `timed_out_stale` by the immediate startup scan. Without Path B, `execution_runs.status` would never be updated from `running` to `failed`.

## Dispatch queue propagation

When a stale dispatch queue entry is found:

1. `dispatch_queue.status` -> `failed`
2. `execution_jobs.status` -> `timed_out_stale` (for the matching run_id + job_name)
3. `executionTracker.updateInMemoryJob()` keeps in-memory state consistent
4. The affected run_id is added to the batch completion check

This guarantees a failed dispatch queue entry never leaves the corresponding `execution_jobs` row in a non-terminal state.

## Queue timeout expiry

Jobs waiting in the dispatch queue are subject to a configurable timeout (`queue.timeoutMs`, default 1 hour). The cleanup scheduler runs every 60 minutes and calls `JobQueue.markExpired()`, which:

1. SELECTs pending jobs with `expires_at < now()`
2. UPDATEs those rows to `expired` status
3. Returns `ExpiredJobInfo[]` (id, runId, jobName)

The cleanup function then follows the same pattern as the stale run detector:

1. Updates `execution_jobs.status` to a terminal status that says why the job never ran. A job that no connected agent and no scaler backend could ever run becomes `unroutable`, with a message that names the unmatched `runsOn` selectors. Any other job becomes `timed_out_stale`, with the scaler's last provisioning error when one was recorded, or else `"Queue timeout expired (job was never dispatched to an agent)"`
2. Calls `executionTracker.updateInMemoryJob()` and `forwardJobTerminalStatus()`
3. Emits `orchestrator.job.queue_expired` infrastructure event
4. Checks run completion via `completeRunIfAllJobsTerminal()`

The `forwardJobTerminalStatus()` call sends a `job.status.forward` message upstream, keeping the dashboard's view of `execution_jobs` in sync.

The orchestrator also reports its `queue.timeoutMs` in the `source.register` protocol message so the upstream tier can run a safety-net GC of stale queued jobs.

## Race conditions

### Optimistic concurrency

The primary race condition is between the stale detector and a late-arriving agent completion:

```sql
UPDATE execution_jobs SET status='timed_out_stale'
WHERE run_id=:runId AND job_id=:jobId AND status='running'
```

If the agent completes the job between the SELECT and UPDATE, the `WHERE status='running'` clause prevents overwriting the legitimate completion. The stale detector checks `numUpdatedRows` and skips further processing if 0 (the job was already completed).

### No redundant writes

`StaleRunDetector` does **not** call `executionTracker.onJobStatus()` because that method writes to the DB (status, timestamps, etc.), which would be redundant with the detector's own UPDATE. Instead, it calls `updateInMemoryJob()` (in-memory only) and `completeRunIfAllJobsTerminal()` (handles run completion separately).

## Workflow timeout = orchestrator run deadline

A workflow-level `timeout` (see [Timeouts](../../user/sdk/core.md#timeouts)) caps the **whole run's** wall-clock across all jobs. Because a run's jobs can span multiple agents, this cap cannot be enforced agent-side — it is a run-level deadline owned by the orchestrator, enforced by a periodic scanner modeled on the stale-run detector.

- **Persisted at run creation.** When a run starts, the orchestrator reads the workflow's `timeout` from the lock file and persists it as `execution_runs.workflow_timeout_ms`. A run with no workflow timeout has a null column and is never deadline-enforced.
- **Periodic deadline scan.** A `WorkflowDeadlineDetector` runs on the same interval as the stale-run detector. Each scan finds non-terminal runs (`pending` / `running` / `cancelling`) with a non-null `workflow_timeout_ms` whose `started_at + workflow_timeout_ms` is in the past, time-bounded to the last 24 hours to avoid re-scanning ancient history.
- **Canonical cancel with a distinct reason.** Each overdue run is driven through the same run-cancellation path that a user-initiated `kici runs cancel` uses: queued dispatch rows are cancelled, `job.cancel` is sent to the agents running the run's jobs, and the run's failure reason is stamped with the distinct `workflow_timeout` reason so the dashboard labels the run "timed out" rather than a generic cancel. The run reaches `cancelled`.
- **Crash recovery.** Like the stale-run detector, the deadline detector runs an immediate scan on startup, catching runs that blew their deadline while the orchestrator was down.

This complements the **job-level** timeout, which is agent-enforced: the agent arms a job wall-clock deadline in the forked workflow runner and, on breach, aborts the job and reports it `failed` with the distinct `job_timeout` reason. Job and workflow timeouts are independent caps — each enforces only its own scope.
