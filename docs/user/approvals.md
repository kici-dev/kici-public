---
title: Approval gates
description: Pause a workflow for human sign-off at step, job, or workflow granularity with approval
---

An **approval gate** pauses execution until an authorized person approves it. Execution resumes from exactly where it paused. A rejected step or job gate fails its step or job, and the run fails when its other jobs end. A rejected workflow gate cancels the run before any job starts. An expired gate fails its step or job the same way, and an expired workflow gate fails the run.

You declare a gate in your workflow with `approval`. It is available at three levels of granularity:

- **Step** — pause mid-job, before a specific step runs. The agent holds the live workspace (with all prior-step state intact) for the duration of the wait.
- **Job** — hold the job before any of its steps run.
- **Workflow** — hold the whole run before any job is dispatched.

A step-level gate can also fire **only when a check/apply step finds drift** — Terraform's plan→apply, per step. See [Drift gates](#drift-gates-when-drift) below.

Approvers are named as **teams** and **users**. A team is an operator-defined group of org members; your workflow code may name a team but can never change its membership, which is what makes a team clause a real gate rather than a suggestion. See [Approval gates (operator guide)](../operator/approvals.md) for how operators define teams, the approval queue, and expiry; see [the architecture overview](../architecture/approvals.md) for how a hold is evaluated and resumed.

## Quick start

Hold a deploy job until a member of the `leads` team approves:

```typescript
import { workflow, job, step, push } from '@kici-dev/sdk';

export default workflow('deploy', {
  on: [push({ branches: ['main'] })],
  jobs: [
    job('deploy-production', {
      runsOn: 'kici:os:linux',
      approval: [{ team: 'leads' }],
      steps: [
        step('deploy', async (ctx) => {
          await ctx.$`deploy --prod`;
        }),
      ],
    }),
  ],
});
```

When the run reaches this job, it is held instead of dispatched. The held run appears in the dashboard approval queue and can be released from there or with the [`kici approve`](#approving-from-the-cli) command. Once a member of `leads` approves, the job dispatches normally.

## The `approval` field

`approval` accepts three forms.

### Shorthand: `true`

```typescript
job('deploy', {
  runsOn: 'kici:os:linux',
  approval: true,
  steps: [/* ... */],
});
```

`approval: true` holds the element until **any** org member who can act on approvals signs off — anyone with `contexts:write`, since an `approval` gate always raises a reviewer hold. Use it when you want a manual gate without restricting who may release it.

A **security** hold is different: it is raised by the CI trust pipeline (an unknown contributor, a fork PR, a workflow-modifying PR), never by `approval`, and releasing one requires `ci_trust:write`. See [Approval gates (operator guide)](../operator/approvals.md#who-may-approve).

### Approver list (AND)

```typescript
approval: [{ team: 'leads' }, { user: 'cto' }],
```

A list of approver clauses is an **AND** list: every clause must be satisfied before the element is released.

- `{ team: 'leads' }` is satisfied once **any** member of the `leads` team approves.
- `{ user: 'cto' }` is satisfied once the user `cto` approves.

A single approver may satisfy more than one clause. If `cto` is also a member of `leads`, one approval from `cto` satisfies both `{ team: 'leads' }` and `{ user: 'cto' }`, releasing the element. A user is named by their KiCI user identifier (their linked identity), and a team by its name as defined by your operator.

There is no OR or nested logic — clauses are always a flat AND list.

### Object form: when, reason, and timeout

```typescript
approval: {
  when: 'always',
  approvers: [{ team: 'security' }, { team: 'leads' }],
  reason: 'Production deploy requires security + leads sign-off',
  timeout: 7200, // seconds
},
```

| Field       | Type                  | Description                                                                                                                                                                                                      |
| ----------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `when`      | `'always' \| 'drift'` | When the gate fires. `'always'` (default) gates before the element; `'drift'` gates a check/apply step only when it finds drift. See [Drift gates](#drift-gates-when-drift).                                     |
| `approvers` | `ApproverClause[]`    | The AND list of `{ team }` / `{ user }` clauses. An empty list means "any approval-capable member".                                                                                                              |
| `reason`    | `string`              | A human-readable label shown in the dashboard queue and the held-for-approval status check.                                                                                                                      |
| `timeout`   | `number`              | Per-gate expiry in **seconds**, overriding the org default. Must be a **positive integer** number of seconds; a non-positive or non-finite value is rejected at compile time. On expiry the element is rejected. |

When `timeout` is omitted, the gate uses the org's default approval expiry (set by the operator). On expiry, the gate fails its step or job, and the run fails when its other jobs end. An expired workflow gate fails the run. See [expiry](../operator/approvals.md#expiry).

A `timeout` that is zero, negative, or non-finite (for example a computed `minutes * 60` where `minutes` is `0`) fails `kici compile` with a clear author-facing error, so a misconfigured gate can never silently expire the moment it is created. If an orchestrator ever receives such a value from a hand-edited lock file, the run fails fast with an **Approval gate misconfigured** init-failure rather than dispatching ungated.

## Granularity

The same `approval` field is accepted on a workflow, a job, and a step.

### Workflow-level

A workflow-level gate holds the entire run before any job is dispatched:

```typescript
export default workflow('release', {
  on: [push({ branches: ['main'] })],
  approval: [{ team: 'release-managers' }],
  jobs: [buildJob, publishJob],
});
```

### Job-level

A job-level gate holds only that job; other jobs in the run proceed normally:

```typescript
job('publish', {
  runsOn: 'kici:os:linux',
  approval: [{ team: 'leads' }],
  steps: [/* ... */],
});
```

### Step-level

A step-level gate pauses mid-job, immediately before the named step. Earlier steps in the job have already run and their workspace state is preserved across the wait:

```typescript
job('migrate-and-deploy', {
  runsOn: 'kici:os:linux',
  steps: [
    step('build-plan', async (ctx) => {
      await ctx.$`./gen-migration-plan.sh`;
    }),
    step('apply-migration', {
      approval: [{ team: 'dba' }],
      run: async (ctx) => {
        await ctx.$`./apply-migration.sh`;
      },
    }),
    step('deploy', async (ctx) => {
      await ctx.$`deploy --prod`;
    }),
  ],
});
```

Here `build-plan` runs, then the job pauses for a `dba` approval. On approval, `apply-migration` runs against the exact workspace `build-plan` produced, followed by `deploy`. A rejection or expiry fails the job.

Because a step-level hold keeps an agent and its workspace occupied for the whole human wait, prefer job- or workflow-level gates when you do not need prior-step state, and keep step-level timeouts short. See the [operator note on agent occupancy](../operator/approvals.md#agent-occupancy-during-step-level-holds).

### Organization-wide workflows

An `approval` gate works the same way in an [organization-wide workflow](global-workflows.md#holds-approvals-and-pull-requests-from-forks) as in a per-repository one. The held run belongs to the repository whose event started it, so a member scoped to that repository releases it.

Every lock requires orchestrator schema v42 or newer. An older orchestrator rejects the lock and asks you to upgrade it, so it never runs an organization-wide workflow without holding it. See [schema compatibility window](lock-file-and-drift.md#schema-compatibility-window).

## Drift gates (`when: 'drift'`)

A `when: 'drift'` gate is **step-scope only** and requires a [check/apply step](idempotent-steps.md). Instead of pausing unconditionally, it fires **between the step's `check` and `run`, only when `check` finds drift in apply mode** — exactly Terraform's plan→apply, scoped to one step. When the step is already in sync (no drift), nothing pauses and the step skips.

When the gate fires, the held run carries the **computed drift** as a payload: the rendering your `summarize(drift)` produced (the per-file diff, the commands that would run), plus the structured drift. The dashboard approval queue and the [CLI](#approving-from-the-cli) show the actual diff the operator is approving — not a static reason string.

```typescript
job('patch-prod', {
  runsOn: 'kici:os:linux',
  steps: [
    step('apply-nginx-config', {
      check: async (ctx) => ((await inSync(ctx)) ? null : { want: DESIRED_CONF }),
      summarize: (drift: { want: string }) =>
        `would rewrite nginx.conf (${drift.want.length} bytes)`,
      run: async (ctx, drift: { want: string }) => {
        await writeConfig(drift.want);
      },
      approval: { when: 'drift', approvers: [{ team: 'ops' }], reason: 'prod patch' },
    }),
  ],
});
```

Behavior:

- The gate fires **only in apply mode**. In `--check` mode nothing applies, so nothing gates — drift is only reported.
- **Approve** → the step's `run(ctx, drift)` applies the change.
- **Reject** → fail-stop: the step fails, the job fails, and the `needs:` skip-cascade aborts everything downstream.

A `when: 'drift'` gate on a step without a `check` facet, or at job/workflow scope, is a compile error.

## Mandatory vs. explicit gates

`approval` is the **explicit** gate — a deliberate "pause for a human here" written by the workflow author. It composes with the **mandatory** gate an operator can attach to a protected context via required reviewers (see [Contexts](contexts.md#required-reviewers)). When both apply to the same job, all clauses from both sources must be satisfied before the job is released. A workflow-level `approval` is one of those sources. It gates every root job, so a root job that also binds a context with required reviewers must satisfy the workflow clauses, its own job clauses, and the context's reviewers. The sources funnel into one held-element mechanism, so the dashboard queue and `kici approve` work the same way regardless of which source held the element.

## Approving from the CLI

Approve or reject a held element with the `kici` CLI:

```bash
# Approve a workflow-level hold
kici approve <run-id>

# Approve a held job
kici approve <run-id> --job deploy-production

# Approve a held step (--step takes the step's zero-based index within the job)
kici approve <run-id> --job migrate-and-deploy --step 1

# Reject (a reason is required)
kici reject <run-id> --job deploy-production --reason "Wrong release branch"
```

You must be eligible for at least one unsatisfied clause — being a member of a named team or being a named user. The orchestrator verifies eligibility against the operator-defined teams, so naming a team in your workflow can never let an ineligible person release the gate. The command reports whether the element was released, how many clauses remain, or that it was rejected. See [`kici approve`](./cli/runs-and-approvals.md#kici-approve) for the full command reference.

### When a job is held twice

A job can carry an `approval` gate **and** a [security hold](contexts.md#security-approval-queue) at the same time. Two setups reach it: a fork pull request on an organization whose fork policy is `hold`, and a context that sets both required reviewers and `minimumTrust`.

The two are separate holds and **both** must be released before the job runs. They take different permissions: the approval hold needs `contexts:write` plus clause eligibility, the security hold needs `ci_trust:write`.

`--job` names both at once, so pick one with `--hold-type`:

```bash
kici approve <run-id> --job deploy --hold-type reviewer
kici approve <run-id> --job deploy --hold-type security
```

Pass `--hold <id>` when the command's error lists two holds that `--hold-type` still cannot separate. The pull request's `KiCI Security` check stays pending until both holds have ended, and its description names the second gate and the permission that clears it.

Each hold carries its own expiry, so the job fails when the **first** one runs out. The run fails when its other jobs end.

### Inline approval and `--approve-all` in `kici run remote`

When you trigger a run with `kici run remote` and it pauses on a gate, the CLI prints the gate (and, for a drift gate, the computed drift) and — in an interactive terminal — prompts you to approve or reject right there, without leaving the watch. In a non-interactive shell it prints how to approve out of band and keeps watching.

To auto-approve **every gate of the run you just dispatched**, pass `--approve-all` (alias `--yes`):

```bash
kici run remote deploy-prod --approve-all
```

`--approve-all` is **run-scoped** — it only auto-approves holds belonging to the run this invocation dispatched; there is no fleet-wide or account-wide auto-approve. Eligibility is still enforced per hold: if you are not eligible for a gate, that gate still blocks. Each auto-approved gate prints its payload before resolving and is recorded distinctly in the audit trail (`held_run.auto_approve`).

`--approve-all` is honored in non-interactive runs too: with `--json` or `--quiet` (no TTY), the flag still auto-approves each eligible gate as it appears instead of hanging or printing out-of-band instructions. Hold notices are routed to stderr so `--json` stdout stays pure machine-readable output.

You can also approve from the dashboard approval queue. See [Dashboard](dashboard/contexts-and-secrets.md#approval-queue).

## See also

- [Idempotent steps](idempotent-steps.md) — the check/apply step facet that drift gates build on.
- [Contexts](contexts.md) — operator-required reviewers on protected contexts.
- [Approval gates (operator guide)](../operator/approvals.md) — teams, the approval queue, expiry, and self-approval.
- [Approval gates (architecture)](../architecture/approvals.md) — the unified hold model and the step-level round-trip.
- [Organization-wide workflows](global-workflows.md) — how holds, approvals and fork pull requests work there.
