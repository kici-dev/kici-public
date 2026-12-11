---
title: Execution lifecycle
description: Cancel flow, hook execution order, and concurrency group protocol
---

## Overview

This document describes the runtime lifecycle of a KiCI workflow execution, focusing on cancellation, lifecycle hooks, and concurrency groups. For the run, job, and step status vocabulary and terminal-state rules, see [state-machine.md](./state-machine.md). For job execution details, see [job-execution.md](./job-execution.md).

## The cancelling state

The `cancelling` state is a transient state between `running` and `cancelled`. It represents the grace period during which the agent terminates the active step and runs lifecycle hooks.

```
pending -> running -> cancelling -> cancelled
               \                       ^
                \-> cancelled ----------|  (direct, force cancel)
```

### Transitions involving cancelling

The execution tracker moves a run between these statuses in response to the following triggers:

| From         | Trigger                     | To           | Description                        |
| ------------ | --------------------------- | ------------ | ---------------------------------- |
| `running`    | Force cancel request        | `cancelled`  | Force cancel (immediate, no hooks) |
| `running`    | Graceful cancel request     | `cancelling` | Graceful cancel (hooks will run)   |
| `cancelling` | Force-cancel escalation     | `cancelled`  | Force cancel escalation            |
| `cancelling` | Cancellation hooks finished | `cancelled`  | Hooks finished normally            |
| `cancelling` | Cancellation hook failed    | `failed`     | A hook failed during cancellation  |

The `cancelling` status is transient, not terminal -- it is deliberately absent from `TERMINAL_RUN_STATES`.

## Cancel chain

The cancel chain propagates from the user interface down to the executing agent.

### Graceful cancel flow

```
Dashboard/CLI/API
  |
  |  POST /api/v1/orgs/:customerId/runs/:runId/cancel { force: false }
  v
Dashboard's API endpoint
  |
  |  run.cancel.request (WebSocket)
  v
Orchestrator
  |
  |  Sets run status to 'cancelling'
  |  Sends job.cancel { force: false } to agent
  v
Agent
  |
  1. Send abort to the runner (plus SIGTERM, except under bwrap or on Windows)
     and start the grace period (requested per-job, capped by the sandbox)
  2. The runner stops the running step, then runs the four cancel hooks
     inside-out, each if defined:
     step onCancel -> step cleanup -> job onCancel -> job cleanup
  3. SIGKILL if the runner is still running when the grace period expires
  4. Report job.status = 'cancelled'
  v
Orchestrator
  |
  |  Transitions run from 'cancelling' to 'cancelled'
  v
Done
```

### Force cancel flow

```
Dashboard/CLI/API
  |
  |  POST /api/v1/orgs/:customerId/runs/:runId/cancel { force: true }
  v
Dashboard API -> Orchestrator
  |
  |  Sets run status to 'cancelled' (immediate)
  |  Sends job.cancel { force: true } to agent
  v
Agent
  |
  1. SIGKILL to running step process (immediate)
  2. Skip all hooks (onCancel, cleanup), and skip the out-of-band
     cleanup re-run of the between-jobs phase
  3. Report job.status = 'cancelled'
  v
Done
```

### Two-level cancel UX

The dashboard and CLI implement a two-level cancel pattern:

1. **First cancel request** -- graceful. The run transitions to `cancelling` (amber badge). The cancel button changes to "Force cancel" (red).
2. **Second cancel request** -- force. The run transitions immediately to `cancelled`. All hooks are skipped.

In `kici run remote`, the first Ctrl+C sends a graceful cancel and waits for the orchestrator to answer. A second Ctrl+C exits the CLI at once and sends nothing more.

## Hook execution order

Hooks execute inside-out, like stack unwinding.

### On cancellation

```
1. Step-level hooks (on the cancelled step):
   - onCancel (if step defines one)
   - cleanup (if step defines one)

2. Job-level hooks:
   - onCancel
   - cleanup (always runs)
```

### On success

```
1. Step-level hooks (around each step):
   - beforeStep (runs before each step starts)
   - afterStep (runs after each step, before next step starts)

2. Job-level hooks:
   - onSuccess
   - cleanup (always runs)
```

### On failure

```
1. Step-level hooks (around each step that runs, the failed step included):
   - beforeStep
   - afterStep

2. Job-level hooks:
   - onFailure
   - cleanup (always runs)
```

### Key principles

- **Hooks are observers** -- they cannot change execution flow. One mechanism per concern: rules for conditional logic, hooks for lifecycle callbacks.
- **Hooks run sequentially** after the step exits, not in parallel with the step.
- **cleanup always runs** regardless of outcome (success, failure, or graceful cancel), but is skipped on force cancel.
- **afterStep** runs immediately after its step, before the next step starts (not deferred).
- **Hook failure** of a cancel or completion hook changes job status to `failed` with a compound reason (e.g., "cancelled (onCancel hook failed: timeout)"). A `beforeStep` or `afterStep` failure is logged and leaves the job status unchanged.

## Hook step protocol

Each hook execution is reported as a separate step in the protocol. Its step type rides in the message's `data`: as `data.step_type` for a step the sandbox runner reports (hooks, cache and init steps), and as `data.stepType` for the host-side image build. The orchestrator reads either spelling and stores it in `execution_steps.step_type`. The top-level `step_type` field of `step.status` is in the schema, but current agents do not set it.

```typescript
// Agent sends step.status for hook execution
{
  type: 'step.status',
  runId: 'run-001',
  jobId: 'deploy',
  stepIndex: 2,        // incremented from the last regular step
  stepName: 'onCancel',
  state: 'running',    // or 'success', 'failed'
  data: { step_type: 'hook:onCancel' },  // hook type identifier
}
```

Valid `step_type` values:

- `step` (default, regular step)
- `hook:onCancel`
- `hook:cleanup`
- `hook:onSuccess`
- `hook:onFailure`
- `hook:beforeStep`
- `hook:afterStep`

Hooks are not the only pseudo-steps that ride this field. The same convention carries the declarative cache phase (`cache:restore`, `cache:save`), the per-job init phase (`init:<n>`, one per init spec), and the container image build (`container:build`). Readers list steps by phase, in the order they ran: the image build first, then the init steps, then the job's steps with their hooks and cache steps.

Hook steps appear in the dashboard with a distinct visual marker (hook icon) and lighter styling. Each hook gets its own execution_steps row with separate status, timing, and log stream.

## Concurrency group protocol

Concurrency groups prevent parallel execution of related workflow runs. The evaluation happens agent-side (the group key function needs runtime context), with the orchestrator making the concurrency decision.

### Protocol flow

```
Agent (evaluates group function)
  |
  |  job.concurrency.report { group: 'deploy-main', runId, jobId }
  v
Orchestrator
  |
  |  Checks in-progress runs with same group key
  |  Decides: proceed, wait, or cancel
  |
  |  job.concurrency.ack { action: 'proceed' | 'wait' | 'cancel', reason? }
  v
Agent
  |
  |  proceed: continue execution
  |  wait: hold the job and long-poll the same connection for a
  |        follow-up ack (the agent stays connected)
  |  cancel: report job cancelled with superseded reason
```

### cancelInProgress mode

When `cancelInProgress: true`, the orchestrator cancels older runs in the same group:

1. New run joins group
2. Orchestrator finds older running run with same group key
3. Older run receives `job.cancel` with reason "Superseded by run in concurrency group 'deploy-main'"
4. New run receives `job.concurrency.ack { action: 'proceed' }`

### Queue mode

When `cancelInProgress: false`, the orchestrator holds the new run:

1. New run joins group
2. Orchestrator finds active run with same group key
3. New run receives `job.concurrency.ack { action: 'wait', reason: "Queued in concurrency group 'deploy-main'" }`
4. The agent keeps the job and blocks on the same WebSocket connection, waiting for a follow-up ack
5. When the prior run completes, the orchestrator pushes an unsolicited `job.concurrency.ack { action: 'proceed' }` to that waiting agent, which resumes the job it was already holding

The wait is capped by `KICI_CONCURRENCY_WAIT_TIMEOUT_MS` (default 1 hour), overridable fleet-wide via the `concurrency_wait_timeout_ms` cluster setting; exceeding it fails the job. If the agent disconnects while queued, the orchestrator cancels its queued run rather than leaving the slot claimed.

### Timeouts

One 30-second bound covers both halves of the handshake: evaluating the group-key function, and then waiting for the orchestrator's first `job.concurrency.ack`. The job fails when either overruns. This bound is fixed, not operator-configurable. The configurable one is the queue-mode wait above (`KICI_CONCURRENCY_WAIT_TIMEOUT_MS`), which bounds how long a job already acked with `wait` holds for its follow-up ack.

## Grace period and hook timeouts

The grace period bounds the whole graceful cancel on the agent:

```
total_cancel_time = effective grace period
```

- **gracePeriod**: the time from the abort to SIGKILL. The step stop and every cancel-path hook run inside it. Requested per-job in the SDK in seconds (`gracePeriod: 20`). The orchestrator copies it from the lock into the dispatched `jobConfig.gracePeriod`, and the agent converts it to milliseconds. The sandbox then caps it: the effective value is `Math.min(jobGracePeriod, agentMax)` on bare-metal and firecracker, where both the cap and the value used when a job requests nothing are 30s. A job asking for more than the cap gets the cap. The container sandbox always uses 10s and ignores the job's value. The cap is a code constant, not an operator setting: no environment variable or config field moves it. The one site that lowers it is the out-of-band cleanup-only re-run, which caps at 5s so an aborted cleanup resolves near its caller's timeout instead of one full grace period later.
- **hook timeout**: bounds **one** hook. Authored as `timeout` on the hook object (`{ run, timeout }`) in milliseconds; 5 minutes when omitted. On a cancel, a hook ends at its timeout or at the end of the grace period, whichever comes first.

The cancel path runs up to four hooks in sequence, inside-out: step `onCancel`, step `cleanup`, job `onCancel`, job `cleanup`. When the grace period expires first, the agent kills the runner, and the remaining hooks do not run in the job. The runner then never sent `completion-hooks-done`, so on a bare-metal agent the between-jobs phase re-runs the declared job `onFailure` and `cleanup` out-of-band, bounded by `KICI_AGENT_BETWEEN_JOBS_RESET_TIMEOUT_MS`. A force cancel runs no hook: neither in the job nor out-of-band. The between-jobs phase still reaps the job's processes, deletes its workdir and runs the operator reset.

The agent enforces both bounds. The orchestrator monitors for stuck jobs via stale detection.

## Cancelled dependent jobs

When a run is cancelled, pending/queued dependent jobs (jobs with `needs`) are marked `cancelled` (not `skipped`). This distinguishes "rule-skipped" from "parent-cancelled" in the UI and reporting.

---

_Source: `packages/orchestrator/src/reporting/execution-tracker.ts`, `packages/engine/src/protocol/messages/orchestrator-agent.ts`, `packages/agent/src/execution/sandbox/fork-runner.ts`, `packages/agent/src/execution/between-jobs-controller.ts`_
