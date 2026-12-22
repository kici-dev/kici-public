---
title: Orchestrator
description: Deploy and operate the KiCI orchestrator
---

The KiCI orchestrator is the execution brain (Tier 2) of the three-tier architecture. It connects to the KiCI Platform relay via WebSocket, receives forwarded webhooks, fetches lock files from repositories, matches triggers against workflow configurations, and dispatches jobs to connected agents. It runs entirely in customer infrastructure with four operating modes: platform, hybrid, observed, and independent.

## Pages

### [Deploying the KiCI orchestrator](getting-started.md)

Deploy the orchestrator using Docker or Docker Compose. Covers all four operating modes (platform for Platform-connected, hybrid for dual webhook sources, observed for own-ingress-only with the hosted dashboard, independent for fully self-hosted), PostgreSQL database setup, GitHub App configuration, API key provisioning, and health check verification.

### [Configuration reference](configuration.md)

Complete environment variable reference for the orchestrator. Covers core settings (mode, port, database URL), GitHub App credentials (app ID, private key), Platform connection settings (URL, token), lock file caching (size, TTL), agent management, and mode-specific validation rules. Includes minimal and full `.env` examples for each mode.

### [Auto-scaler](auto-scaler.md)

Configure ephemeral agent provisioning with Docker, bare-metal, and Firecracker backends. Covers YAML configuration schema, label-set matching semantics, Docker socket security warnings, warm pool management, `scalers.d/` multi-file config, config reload (`kici-admin scaler reload`, SIGHUP), Prometheus metrics, troubleshooting, and complete example configurations for simple, mixed, and production deployments.

### [Config management guide](config-management.md)

Shared config lifecycle: seeding config to the database, viewing and modifying config via CLI and REST API, hot-reloading, rollback, and cluster config synchronization.

### [Firecracker host setup](firecracker/host-setup.md)

Set up a host to run Firecracker microVMs for hardware-isolated ephemeral CI agents. Covers host prerequisites (KVM, packages, binaries, architecture notes), operator and jailer users, capabilities, kernel, network setup, jailer directories, dual-architecture setup, DB-backed IP allocation, security hardening, and troubleshooting. See also the [rootfs build guide](firecracker/rootfs.md) and [disk recovery](firecracker/disk-recovery.md).

## Test run support

The orchestrator provides endpoints for remote test runs triggered by `kici run remote` from developer workstations.

### Endpoints

By default the CLI sends its requests to the Platform, which relays them to the orchestrator. In direct mode the CLI calls these endpoints on the orchestrator:

| Method | Path                              | Description                                                                  |
| ------ | --------------------------------- | ---------------------------------------------------------------------------- |
| `GET`  | `/api/v1/test/whoami`             | Check the token                                                              |
| `POST` | `/api/v1/test/uploads/init`       | Initialize a tarball upload (returns a signed URL and encryption public key) |
| `POST` | `/api/v1/test/trigger`            | Trigger a test run with a fixture payload                                    |
| `GET`  | `/api/v1/test/runs/:runId`        | Get status of a test run                                                     |
| `GET`  | `/api/v1/test/runs/:runId/logs`   | Get logs for a test run                                                      |
| `POST` | `/api/v1/test/runs/:runId/cancel` | Cancel a running test                                                        |

Each endpoint needs an orchestrator admin token that is not scoped to a routing key. The CLI follows a run by polling the status and logs endpoints.

### Upload storage

Test tarballs are stored alongside dependency caches in the configured S3-compatible storage:

- **Bucket:** Same as `KICI_STORAGE_BUCKET`
- **Prefix:** `test-uploads/`
- **Path:** `test-uploads/{sanitized-routing-key}/{sha or "unknown"}/{uploadId}.tar.gz.enc`
- **Retention:** 24 hours -- configure an S3 lifecycle rule on the `test-uploads/` prefix
- **Encryption:** Client-side ECDH + AES-256-GCM (orchestrator generates ephemeral keypairs); the `.enc` suffix marks the encrypted tarball

No additional bucket or storage configuration is required beyond the existing cache storage setup.

### Secret context access

Test runs access secrets through the same secret resolution flow as production runs. Secret contexts are managed via `kici-admin secret` commands -- see [Secrets management](../security/secrets.md) for details.

For the full architecture, see [Test run architecture](../../architecture/execution/test-runs.md).

## Job recovery

When the orchestrator restarts (planned upgrade, crash, or resource pressure), running jobs are not immediately lost. The recovery protocol gives agents a grace period to reconnect and resume in-flight jobs.

Recovery applies to static agents only. A scaler-managed agent is destroyed when it disconnects. The orchestrator then requeues a job that had not started, and fails a job that had.

### Default behavior

- **Grace period:** 120 seconds (auto-derived as 2x the max reconnection delay of 60s)
- **No configuration required:** The grace period scales proportionally with the reconnection settings
- **Per-job timers:** Each in-flight job gets its own recovery deadline from when its agent disconnected

### What happens during recovery

1. Agent loses WebSocket connection, starts exponential backoff reconnection
2. Orchestrator marks in-flight jobs as `recovering` in the database
3. Per-job timers begin counting down the grace period
4. Agent reconnects and reports its in-flight jobs
5. Orchestrator reconciles: cancels timers, restores job tracking
6. Agent flushes buffered logs with a gap marker showing outage duration
7. Job completes normally

### Monitoring recovery

Query the orchestrator database to check for jobs in recovery:

```sql
-- Jobs currently in recovery
SELECT count(*) FROM dispatch_queue WHERE status = 'recovering';

-- Recent recovery timeout failures
SELECT run_id, job_id, error_message, completed_at
FROM execution_jobs
WHERE status = 'failed'
  AND error_message LIKE '%recovery window%'
ORDER BY completed_at DESC
LIMIT 10;
```

**Structured log fields** for Loki alerting:

| Field                     | Description                                                               |
| ------------------------- | ------------------------------------------------------------------------- |
| `recovery_duration`       | Milliseconds between disconnect and reconnect                             |
| `agent_id`                | Agent that reconnected                                                    |
| `job_id`                  | Job that was recovered                                                    |
| `run_id`                  | Run that the job belongs to                                               |
| `buffered_messages_count` | Always `0`: the orchestrator does not count the agent's buffered messages |

### Non-recoverable jobs

When the grace period expires and the agent has not reconnected:

- Job is permanently failed with: "Job failed: agent disconnected and did not reconnect within the recovery window"
- Partial logs (received before the outage) are preserved in the execution report
- The stale run detector handles any remaining cleanup

### Gap markers in logs

After recovery, a gap marker appears in the log stream:

```
--- Orchestrator offline for 45s. Replaying 12 buffered events and 238 buffered log lines. ---
```

If buffer overflow occurred, the marker includes the count of dropped lines:

```
--- Orchestrator offline for 120s. Replaying 0 buffered events and 5000 buffered log lines. 2847 log lines dropped due to buffer overflow. ---
```

### Jobs left in recovery at startup

When the orchestrator starts, it fails each job that the previous instance left in `recovering`. The error message is "Job failed: orchestrator restarted during recovery (recovery state lost)".

For the full technical protocol, see the [Agent reconnection and job recovery](../../architecture/clustering/agent-reconnection.md) architecture document.
