---
title: Stale run detection and failure marking
description: Configuration and tuning guide for KiCI's automatic stale run detection
---

KiCI automatically detects and marks stale CI runs -- jobs that stop responding because an agent died, a network partition occurred, or a container was killed. This prevents runs from remaining stuck in an "in progress" state indefinitely.

Stale detection is **always on by default** with sensible defaults. No opt-in or configuration is required for basic operation.

## How it works

KiCI uses a **two-tier detection model**:

1. **Orchestrator tier** -- Detects stale agents. Agents send periodic heartbeats for each running job. If no heartbeat arrives within the stale threshold, the job is marked as `timed_out_stale`. The detector also catches dispatched jobs that were never acknowledged by an agent (dispatch sent but no heartbeat ever received).

2. **Platform tier** -- Detects stale orchestrators. If an orchestrator disconnects from the Platform relay and does not reconnect within 5 minutes (default), all active runs for that orchestrator's routing keys are marked as `failed`. On Platform startup, an immediate orphan scan marks any running runs with no active orchestrator connection as failed without waiting for the threshold.

### Detection flow

```
Agent --heartbeat (60s)--> Orchestrator --scan (60s)--> DB
Platform --WS monitor--> disconnect tracking --scan (60s)--> DB
```

Agents send a `job.heartbeat` message every 60 seconds (configurable) for each running job. The orchestrator persists the heartbeat timestamp in `execution_jobs.last_heartbeat_at`. The stale detector scans the DB periodically and marks jobs whose last heartbeat is older than the stale threshold.

## Configuration

The stale detector reads its parameters from environment variables on the **orchestrator**. The agent reads `KICI_JOB_HEARTBEAT_INTERVAL_MS` too: the agent's value sets how often it sends heartbeats, and the orchestrator's value sets the interval in the stale threshold. The orchestrator does not send its value to the agents, so set the same value on both.

| Variable                                   | Read by             | Default | Description                                                                                                                  |
| ------------------------------------------ | ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `KICI_STALE_DETECTOR_SCAN_INTERVAL_MS`     | orchestrator        | `60000` | How often the detector scans for stale runs (milliseconds)                                                                   |
| `KICI_STALE_DETECTOR_THRESHOLD_MULTIPLIER` | orchestrator        | `2`     | Multiplier applied to heartbeat interval for the stale threshold                                                             |
| `KICI_JOB_HEARTBEAT_INTERVAL_MS`           | orchestrator, agent | `60000` | On the agent, how often it sends per-job heartbeats. On the orchestrator, the interval in the stale threshold (milliseconds) |

### Derived stale threshold

The stale threshold is computed as:

```
stale threshold = KICI_JOB_HEARTBEAT_INTERVAL_MS x KICI_STALE_DETECTOR_THRESHOLD_MULTIPLIER
```

With defaults: `60,000ms x 2 = 120,000ms (2 minutes)`.

### Platform tier behaviour (informational)

The Platform tier also performs stale-orchestrator detection: when an orchestrator disconnects from the Platform relay and does not reconnect within ~5 minutes, runs whose routing keys belong to that orchestrator are marked `failed`. A `kici run remote` run has no registered routing key. If another orchestrator of the organization is connected, such a run is marked `failed` only when the lost orchestrator reported its jobs. A run whose jobs a connected orchestrator reported stays untouched. This tier is not operator-configurable — its thresholds are managed by the hosted Platform.

## Tuning guidance

### Faster detection

Lower the heartbeat interval for faster stale detection at the cost of more DB writes. Set `KICI_JOB_HEARTBEAT_INTERVAL_MS` on every agent as well as on the orchestrator. An orchestrator with a lower value than its agents marks healthy jobs as stale.

```bash
KICI_JOB_HEARTBEAT_INTERVAL_MS=30000         # 30s heartbeat (orchestrator and agents)
KICI_STALE_DETECTOR_THRESHOLD_MULTIPLIER=2   # 60s detection
KICI_STALE_DETECTOR_SCAN_INTERVAL_MS=30000   # 30s scan
```

This configuration detects stale jobs within approximately 60 seconds.

### More tolerant detection

Increase the multiplier if you experience false positives due to network blips or high-latency connections:

```bash
KICI_STALE_DETECTOR_THRESHOLD_MULTIPLIER=3   # 180s detection with default 60s heartbeat
```

### Default recommendation

The default configuration (2 minutes detection time) is suitable for most CI workloads. It provides a good balance between detection speed and tolerance for temporary network issues.

## Metrics

KiCI exposes the following Prometheus metrics for stale run monitoring:

| Metric                                       | Type      | Description                                               |
| -------------------------------------------- | --------- | --------------------------------------------------------- |
| `kici_orch_stale_runs_detected_total`        | Counter   | Total number of stale runs detected and marked as failed  |
| `kici_orch_stale_detection_duration_seconds` | Histogram | Time between job becoming stale and detection (seconds)   |
| `kici_orch_stale_runs_current`               | Gauge     | Current number of stale runs detected in last scan        |
| `kici_platform_stale_orchestrators_total`    | Counter   | Total orchestrators detected as permanently disconnected  |
| `kici_platform_stale_runs_failed_total`      | Counter   | Total execution runs failed due to orchestrator staleness |

### Example alerts

```yaml
# Alert when stale jobs are detected
- alert: KiCIStaleJobsDetected
  expr: rate(kici_orch_stale_runs_detected_total[5m]) > 0
  for: 5m
  labels:
    severity: warning
  annotations:
    summary: 'KiCI is detecting stale jobs'
    description: 'Stale job detection rate: {{ $value }}/s'
```

## Failure behavior

### GitHub check runs

When a job becomes stale, KiCI updates its GitHub check run with the `timed_out` conclusion. This appears in the GitHub UI as a timeout indicator, distinct from a regular failure.

### Database status

Stale jobs are marked with the `timed_out_stale` status in the `execution_jobs` table. This is a distinct value from `failed`, allowing you to query specifically for stale timeouts:

```sql
SELECT * FROM execution_jobs WHERE status = 'timed_out_stale';
```

When all jobs in a run reach a terminal state (including `timed_out_stale`), the `execution_runs` row is also marked as completed with `status = 'failed'` (since a stale timeout is treated as a failure for overall run status).

### Held run expiry

The stale detector also handles expiring overdue held runs (runs awaiting environment approval that exceed their hold expiry timeout). When a `HeldRunStore` is configured, each scan first calls `expireOverdue()`, which flips every overdue pending hold to `expired`. The scan then acts only on the holds it flipped, so a hold a reviewer decided in the meantime keeps that decision. An overdue job-scoped hold fails its job with an `Approval expired` reason, and the run fails when its other jobs end. An overdue workflow-scoped hold fails the run. For an overdue step-scoped hold, the scan tells the waiting agent to fail the step. See [Contexts](contexts.md) for details on hold expiry configuration.

Each scan also retries the ending of a job that a rejected or expired job-scoped hold left unfinished, for example when an error stopped the first ending. After two minutes, the scan fails such a job, so its run can finish. The scan retries such a job whatever the age of its decision.

### Workflow deadline expiry

The same scan interval also drives the **workflow deadline** scan. A workflow-level `timeout` caps the whole run's wall-clock across all jobs, so it is enforced orchestrator-side rather than agent-side. Each scan finds non-terminal runs whose `started_at + workflow_timeout_ms` has passed and drives them through the canonical run-cancel path, stamping the distinct `workflow_timeout` reason so the run reads as "timed out" rather than a generic cancel. The scan is bounded to deadlines that lapsed within the last 24 hours.

Runs with no workflow `timeout` have a null `workflow_timeout_ms` and are never deadline-enforced. Lowering `KICI_STALE_DETECTOR_SCAN_INTERVAL_MS` tightens both the heartbeat-staleness scan and this deadline scan. See [Stale detection architecture](../architecture/execution/stale-detection.md#workflow-timeout--orchestrator-run-deadline) for the full model.

### Gate deadline expiry

An **invoke gate** runs no steps on an agent, so the agent-side job timeout can never fire for it. The same scan interval therefore drives a third deadline scan: each tick finds non-terminal `gate` jobs whose `timeout_ms` has elapsed since the gate began summoning and fails each one. The gate's clock starts at `ready_at` — when the needs scheduler released it to summon. It falls back to `created_at` for a root gate that never carried a `ready_at`. The scan is bounded to deadlines that lapsed within the last 24 hours.

Failing the gate drives its downstream `needs` cascade through the normal job-status path, carrying a `job_timeout` reason. The runs the gate summoned belong to their own source repos and are left untouched. A gate with no `timeout` has a null `timeout_ms` and is never deadline-enforced.

### Orphaned recovery jobs

On startup, the stale detector cleans up jobs stuck in `recovering` state from a previous orchestrator instance. Recovery timers are in-memory and lost on restart, so any jobs still in `recovering` state are immediately failed with a descriptive error message.

### Crash recovery

If the orchestrator itself crashes and restarts, the stale detector runs an **immediate scan on startup** to find any jobs that became stale during the downtime. This ensures no orphaned running jobs survive a restart.

The completion logic includes a **DB-fallback path** that works even when in-memory state is empty (post-restart), so `execution_runs.status` is correctly updated even after a crash.

### Runs left behind after every job finished

Each scan also finds runs whose every `execution_jobs` row is terminal while the `execution_runs` row is still `pending` or `running`, and finishes them through the same DB-fallback path. The run's status is computed from its job rows.

This covers a coordinator that died between its last job finishing and its own completion write. In a [cluster](orchestrator/clustering.md#runs-that-span-coordinators) it also covers a coordinator that died while it still held a registration window on the run, after a sibling had deferred to it. A run qualifies only when its last job completed more than one stale threshold ago, so a completion in flight is not raced. It also qualifies only when no live coordinator still holds a registration window on it.

## Queue timeout expiry

Jobs waiting in the dispatch queue (no matching agent available) are automatically expired after a configurable timeout. When a job expires:

1. The orchestrator marks it as `timed_out_stale` in both the local `execution_jobs` table and the Platform execution projection
2. The run is checked for completion (if all jobs are terminal, the run is marked `failed`)
3. An `orchestrator.job.queue_expired` infrastructure event is emitted for dashboard visibility

### Configuration

The queue timeout is configurable via the admin CLI (persisted in the cluster DB) or environment variable:

```bash
# Via admin CLI (recommended -- persisted, survives restarts, shared across cluster)
kici-admin config set queue.timeoutMs 7200000       # 2 hours
kici-admin config set queue.timeoutMs 0             # indefinite (no expiry)
kici-admin config reload

# Via environment variable (override, takes precedence over DB config)
KICI_QUEUE_TIMEOUT_MS=7200000
```

| Setting           | Default            | Description                                                                      |
| ----------------- | ------------------ | -------------------------------------------------------------------------------- |
| `queue.timeoutMs` | `3600000` (1 hour) | How long a job can wait in the dispatch queue before expiring. `0` = indefinite. |

The cluster value is the last fallback. A queued job's deadline is resolved as `job.timeoutMs ?? org_settings.queue_timeout_ms ?? queue.timeoutMs`: a job-level `timeout` on the workflow wins outright, then a per-org override set with [`kici-admin org-settings queue-timeout set <ms> --org <id>`](orchestrator/kici-admin/org-settings.md#queue-timeout--per-org-dispatch-queue-job-timeout) (`reset` clears it), and only then the cluster-wide `queue.timeoutMs`. `0` at any layer means indefinite.

### Platform safety-net GC

The Platform tier runs a safety-net garbage collector as part of its periodic stale scan (every 60 seconds). This catches jobs that the orchestrator failed to expire -- e.g., if the orchestrator crashed during its cleanup cycle.

The safety net uses **2x the orchestrator's reported queue timeout** as its threshold. The orchestrator reports its `queue.timeoutMs` value to the Platform via the `source.register` protocol message on every connection. For orchestrators that don't report a timeout (older versions), the Platform falls back to a 2-hour threshold.

The 2x margin ensures the orchestrator-side expiry always takes priority. The Platform safety net only fires if the orchestrator genuinely failed to clean up.

Late updates from the orchestrator will overwrite the Platform-side expiry status (the Platform uses an upsert on `job.status.forward` messages), so there is no race condition risk.

## Stale check run cleanup

When an orchestrator dies permanently, the Platform tier marks the associated `execution_runs` as `failed` in its database (their jobs `timed_out_stale`). It also collects cleanup metadata (repository, SHA, workflow name, job names) for each affected run and queues it in memory, keyed by routing key.

When a replacement orchestrator reconnects and sends `source.register` for the same routing keys, the Platform forwards the pending cleanup entries via the `stale.checkrun.cleanup` protocol message. The orchestrator then discovers the stuck GitHub check runs via `checks.listForRef` and updates them to a `timed_out` conclusion, so they no longer appear as "in_progress" on GitHub.

If no replacement orchestrator reconnects (e.g., the customer decommissions the instance), GitHub will eventually mark these check runs as stale on its own (after several hours), or the user can re-push to trigger a fresh CI run.
