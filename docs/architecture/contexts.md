---
title: Contexts architecture
description: Data model, protection pipeline, scope resolution, and held-run lifecycle for deployment contexts
---

This document describes the internal architecture of KiCI's deployment context system, including the data model, protection rule pipeline, scope resolution algorithm, and the held-run lifecycle.

## Data model

### Core tables (orchestrator DB)

```
contexts
  id             UUID PK
  org_id         TEXT NOT NULL
  name           TEXT NOT NULL
  type           TEXT NOT NULL ('fixed' | 'glob')
  glob_pattern   TEXT
  enabled        BOOLEAN DEFAULT true
  branch_restrictions    JSONB DEFAULT '[]'
  trigger_type_filters   JSONB DEFAULT '[]'
  repo_patterns          JSONB DEFAULT '[]'
  concurrency_limit      INTEGER
  concurrency_strategy   TEXT DEFAULT 'queue'
  concurrency_timeout_ms INTEGER DEFAULT 1800000
  required_reviewers     JSONB
  wait_timer_seconds     INTEGER
  hold_expiry_seconds    INTEGER
  minimum_trust          TEXT
  allow_local_execution  BOOLEAN DEFAULT false
  created_by     TEXT
  created_at     TIMESTAMPTZ
  updated_at     TIMESTAMPTZ
  UNIQUE(org_id, name)

context_variables
  id              UUID PK
  org_id          TEXT NOT NULL
  context_id  UUID FK -> contexts
  key             TEXT NOT NULL
  value           TEXT NOT NULL
  locked          BOOLEAN DEFAULT false
  UNIQUE(context_id, key)

context_source_overrides
  id              UUID PK
  org_id          TEXT NOT NULL
  context_id  UUID FK -> contexts
  routing_key     TEXT NOT NULL
  key             TEXT NOT NULL
  value           TEXT NOT NULL
  UNIQUE(context_id, routing_key, key)

held_runs
  id              UUID PK
  org_id          TEXT NOT NULL
  run_id          TEXT NOT NULL
  job_id          TEXT NOT NULL
  context_id  UUID FK -> contexts (NULL once the context is deleted)
  hold_type       TEXT NOT NULL
  hold_scope      TEXT DEFAULT 'job'   -- 'workflow' | 'job' | 'step'
  step_index      INTEGER              -- step-scoped holds only
  trigger_source  TEXT                 -- 'context' | 'explicit'
  queue_type      TEXT                 -- 'context' | 'security'
  approval_requirement JSONB           -- clauses the hold must satisfy
  payload         JSONB                -- drift payload of a 'drift' step gate
  reason          TEXT
  status          TEXT DEFAULT 'pending'
  approved_by     TEXT
  resolved_at     TIMESTAMPTZ
  expires_at      TIMESTAMPTZ NOT NULL
  created_at      TIMESTAMPTZ
```

### Scoped secrets (orchestrator DB)

Secrets use a scope-based organization model:

```
scoped_secrets
  id       UUID PK
  org_id   TEXT NOT NULL
  scope    TEXT NOT NULL       -- e.g., 'aws/prod', 'databases/postgres'
  key      TEXT NOT NULL       -- e.g., 'DB_PASSWORD'
  ...encryption fields...
  UNIQUE(org_id, scope, key)

context_bindings
  id              UUID PK
  org_id          TEXT NOT NULL
  context_id  UUID FK -> contexts
  scope_pattern   TEXT NOT NULL  -- glob pattern, e.g., 'aws/prod/**'
  host_pattern    TEXT DEFAULT '**'  -- hosts the binding applies to
```

## Dispatch flow

The context evaluation is integrated into the orchestrator's webhook processing pipeline:

```
Webhook arrives
  |
  v
1. Dedup check
2. Provider normalize
3. Lock file fetch
4. Changed files check
5. Trigger matching (workflows)
6. Secret resolution (workflow-level, legacy)
7. Per-job context evaluation:
   |
   v
   7a. Resolve context name (static from lock file, or via init phase for dynamic)
   7b. Look up context in DB (ContextStore.matchContext)
       - Fixed: exact name match
       - Glob: glob pattern match
   7c. Evaluate protection rules (sequential pipeline)
       - Branch gate -> Trust gate -> Concurrency gate -> Reviewer gate -> Timer gate
   7d. On reject: mark job as rejected, set error_message
   7e. On hold/wait/queue: create held_run, skip dispatch
   7f. On pass: resolve environment variables (VariableStore)
   7g. Resolve per-context secrets (SecretResolver)
8. Build job config with context data
9. Dispatch to agent (or queue)
```

### Registration-time satisfiability

Before the dispatch flow ever runs, a manual workflow registration is checked for provably-unsatisfiable multi-context bindings. For each job that binds two or more static context names, the orchestrator resolves each name and intersects the statically-decidable gates — context existence, the enabled flag, and the fixed (non-glob) branch / trigger-type / repository restriction sets. When an intersection is provably empty (a missing or disabled context, or two contexts restricted to disjoint fixed branch sets), the registration is rejected with a precise message naming the job, the contexts, and the rule. Bindings whose restrictions use globs are undecidable here and are left to the dispatch-time all-must-pass gate. This is a proactive check layered on top of the dispatch-time catch-all, not a replacement for it.

### Per-job bound-context persistence

Each job's ordered bound-context name list is persisted on its `execution_jobs.contexts` column (a JSON-encoded `string[]`). It is written at dispatch with the statically-resolved names — an impure dynamic element it cannot resolve yet is stored as a `(dynamic)` placeholder — and overwritten with the agent-resolved names when a deferred-init evaluation resolves dynamic elements. The dashboard reads this column to render the bound-context chips on the run detail and run list views.

### Dynamic field resolution

When a lock file job has dynamic fields (a `contexts` element with `dynamic: true`, or `dynamicEnv` / `dynamicConcurrencyGroup` set to `true`), the orchestrator resolves them before dispatch. It never evaluates workflow code in-process — every dynamic function runs on the eval agent's init runner.

#### Init model

To resolve dynamic fields, the orchestrator uses a two-phase init model:

**Phase 1 -- Init:**

1. Orchestrator dispatches a lightweight `__init__<workflow>__<job>` job to a builder agent
2. Agent loads the compiled bundle and extracts the workflow/job
3. Agent calls the dynamic function(s) with the normalized webhook event
4. Agent reports resolved values via `job.status` with `data.initResult`
5. Orchestrator receives: `{ contextNames?, env?, concurrencyGroup? }` (`contextNames` holds one resolved name per `contexts` element, in merge order)

**Phase 2 -- Resolution + execution:** 6. Orchestrator treats resolved values as static -- full context lookup, protection rules, secret resolution, variable merge all proceed normally 7. A fresh execution job is dispatched with everything resolved

**Key properties:**

- All dynamic fields resolved before dispatch
- Mixed static/dynamic fields are supported (e.g., static `context` + dynamic `env`)
- Hold/wait/queue behavior is identical to static contexts (orchestrator handles after resolution)
- An approval gate the **lock file** decides — a job's own `approval`, or a
  workflow-level one on a root job — is minted **before** the init job is
  dispatched, since it needs nothing the agent computes. The job still gets its
  init round: nothing else can resolve a dynamic value, so suppressing the round
  would leave the job undispatchable rather than merely gated. The hold and the
  job's stored dispatch context are then created **together**, after resolution,
  so the job that resumes on approval carries the resolved values
- All dynamic fields resolved in a single init call (no separate callbacks per field)
- Init runner runs in its own agent process -- user code never executes in the orchestrator
- Each dynamic function call has a 60-second timeout
- If a dynamic function throws, the job fails immediately
- If a dynamic function returns undefined, the job proceeds without that field
- Init results are NOT cacheable (functions may be non-deterministic)

## Protection rule pipeline

Gates are evaluated sequentially. The first non-pass result stops evaluation:

```
evaluateProtectionRules(env, ctx, currentRunningCount, concurrencyGroup, trustTier?)
  |
  1. Context disabled? -> reject
  2. Branch gate:
     - env.branchRestrictions is empty -> pass
     - ctx.branch matches any restriction -> pass
     - else -> reject("Branch 'X' not allowed")
  3. Trust gate:
     - env has no trust requirements -> pass
     - trustTier meets minimum requirement -> pass
     - else -> reject or hold(holdType: 'security')
  4. Concurrency gate:
     - env.concurrencyLimit is null or non-positive -> pass (unlimited)
     - currentRunningCount < limit -> pass
     - strategy = 'cancel-pending' -> queue(holdType: 'concurrency', reason: 'cancel-pending', caller handles cancellation)
     - strategy = 'queue' -> queue(holdType: 'concurrency')
  5. Reviewer gate:
     - env.requiredReviewers is null/empty -> pass
     - else -> hold(holdType: 'reviewer')
  6. Wait timer gate:
     - env.waitTimerSeconds is null -> pass
     - else -> wait(holdType: 'timer', holdUntil: now + timer)
  |
  v
  ProtectionGateResult { action, reason, holdType?, holdUntil? }
```

The `currentRunningCount` argument is not a plain database count. The caller sums two
terms and passes the total. The first term counts the jobs occupying a slot in
the concurrency group, scoped to the dispatching organization. The second term
counts the jobs the same dispatch pass has already admitted.

A job occupies its slot from the moment it is dispatched until it reaches a
terminal status. It is not counted only while its status is `running`: a
dispatched job stays `pending` until its agent reports back, and that window
includes agent provisioning. All three counting paths — this gate, the ready
re-gate in `dispatchReadyJob`, and the release sweep — read that one
definition. A `needs-pending-` placeholder is excluded from it, because such a
job has reached no agent.

The second term closes a blind spot. The database count cannot see a job the
same pass has only just admitted, because no row for it exists yet. The tally
is scoped to the same organization and concurrency group. It makes a matrix
fan-out consume one slot per child instead of one slot in total.

The two terms are disjoint by construction. The tally holds job names, and one
snapshot of those names drives both terms: the database count excludes them,
and the tally term is the size of that same snapshot. So a job this pass
admitted contributes its tally entry and never also a row, whatever order the
pass reaches its jobs in. The gated job itself is excluded from both terms, because
the gate asks how many slots the other jobs hold. Without that exclusion, a pass
that gates one job after another has already reached an agent counts the same
sibling twice and queues a job that had a free slot.

A job that does not reach an agent in this pass takes no such slot. A job gated
by its `needs` is admitted here against the database count alone, and the needs
scheduler dispatches it later; `dispatchReadyJob` applies the gate again at that
point. The tally lives only for the duration of one dispatch pass, and it is
never persisted.

Two actors that read the count in the same instant, before either has written a
row, can each admit one job over the limit. That residual race is accepted,
because a context concurrency limit is a throughput control and not an isolation
boundary. When a job must never run beside itself, reach for a workflow-level
`concurrency` group instead. That mechanism counts and claims its slot inside
one transaction, under a per-group advisory lock and a partial unique index.

### Gate result types

| Action   | Meaning                 | Effect                                 |
| -------- | ----------------------- | -------------------------------------- |
| `pass`   | Gate satisfied          | Continue to next gate                  |
| `reject` | Gate failed permanently | Job rejected, error_message set        |
| `hold`   | Awaiting human action   | held_run created, job pending          |
| `wait`   | Time-based delay        | held_run created with expiry           |
| `queue`  | Concurrency full        | Job queued, dispatched when slot opens |

### Multiple bound contexts

A job can bind an ordered list of contexts (`contexts: [...]` in the lock as `contexts: [{ value, dynamic }]`). On every dispatch:

- **Resolution + merge.** Each context is resolved independently with the per-context logic above, then the per-context secret and variable maps are folded in array order — a later context's key overrides an earlier one (last-wins). The folded set flows into the single `secrets` / `contextVars` dispatch fields, so the agent-side injection is unchanged.
- **All-must-pass gate aggregation.** Bound names with no configured context are skipped first (they contribute nothing — the established lenient behavior). The hard reject gates (enabled, branch, trigger-type, repo) must then pass for **every** configured bound context; the first failing one produces a rejection naming the offending context and rule. The hold/wait/queue parameters aggregate most-restrictively: minimum trust = max tier, required reviewers = union, wait timer = max, hold expiry = min, concurrency limit = min. The aggregated parameters are evaluated through the same gate pipeline on a synthetic effective context, so adding an context can never loosen access.
- **Skip-on-test.** For a test/local run, bound contexts whose `allow_local_execution` is false are dropped before gate evaluation and merge; if all are dropped the job runs with no context-scoped variables and a warning.
- **Concurrency grouping.** The default concurrency group is the first bound context's name; the run's `context` column records that group.

## Scope resolution algorithm

When resolving secrets for an context, the scope resolver uses a longest-path-wins strategy:

```
Given context bindings:
  aws/**           -> binds scope 'aws' and all sub-scopes
  aws/prod/**      -> binds scope 'aws/prod' and sub-scopes

Secrets in DB:
  aws/shared       : AWS_REGION = us-east-1
  aws/prod         : AWS_REGION = eu-west-1
  aws/prod         : DB_PASSWORD = secret123

Resolution for context 'production' (bound to both patterns):
  AWS_REGION = eu-west-1    (aws/prod wins over aws/shared, longer path)
  DB_PASSWORD = secret123   (only in aws/prod)
```

The algorithm:

1. Collect all scope patterns bound to the context
2. For each pattern, find matching secrets using glob matching
3. Sort matched secrets by scope path length (descending)
4. Build flat map: last-write-wins on key collisions (longest path = highest priority)

## Test-run access (`allow_local_execution`)

Each context carries an `allow_local_execution` flag (default `false`) that gates whether a remote test run (`kici run remote`) may target the context and resolve its secrets.

When the orchestrator resolves secrets for a test run, it combines the developer's CLI-uploaded local secrets (sent encrypted with the run) with test-context secrets resolved from `scoped_secrets`. The test-context side is filtered by `allow_local_execution`:

- The job's own declared `context` and each fixture `secrets: { ctx: envName }` mapping resolve secrets **only** when the target context has `allow_local_execution = true`. Only a statically-named `context` participates — the static name goes through the same gate. Dynamic contexts (resolved on the agent's init step) are not evaluated for test runs and contribute no context-resolved secrets.
- The gate applies to **all** remote test runs, and a job's bound context never rejects one: a bound context with the flag off, or one that is not configured, is skipped (its variables, secrets and protection rules do not participate), and a warning names it.
- A fixture mapping that points a context at a missing context, or at one whose flag is off, **rejects the run** (fail-closed).
- On a key collision, the CLI-uploaded local value wins over the test-context value, giving a per-run override.

Production contexts left at the default `false` are therefore never reachable by a test run. Operators set the flag with `kici-admin context set-policy --allow-local-execution true|false` or through the dashboard's per-context test-runs toggle.

## 7-layer environment variable merge

The agent's `buildSanitizedEnv` function merges variables in this precedence order (last wins):

```
Layer 1: Allowed system vars       -- PATH, HOME, USER (from agent process)
Layer 2: Sandbox defaults           -- FORCE_COLOR=1
Layer 3: Orchestrator-supplied env  -- the dispatch's `env` field
Layer 4: Org-level context vars -- from contexts DB table
Layer 5: Source-level overrides     -- from context_source_overrides (skips locked vars)
Layer 6: Job env                    -- from SDK env property (static or evaluated)
Layer 7: setEnv() calls             -- runtime modifications within steps
```

Layers 4-5 are resolved at the orchestrator and passed in `job.dispatch`. Layer 6 comes from the lock file (static) or from the init phase result (dynamic -- resolved before dispatch via the two-phase init model). Layer 7 is agent-side only. Dynamic env vars land at layer 6 with the same precedence as static env vars.

Secrets are NOT injected as environment variables. They flow through IPC and are accessed via `ctx.secrets.get()` and `ctx.secrets.has()`. Users can explicitly inject a secret into `process.env` by calling `ctx.secrets.expose('KEY')`, but this is opt-in and happens at step execution time.

## Held-run lifecycle

A context protection gate holds a job, not its run. The job waits on a placeholder in the run, and the `held_runs` row records which job waits. `ExecutionJobStatus` has no `held` member. The other jobs of the run go on. The orchestrator's execution tracker owns these transitions:

```
job hold (awaiting approval / timer):
  -> approval satisfied or timer elapsed -> the job dispatches
  -> rejection                           -> the job fails
  -> expiry (hold_expiry_seconds)        -> the job fails
```

A failed held job is a failed job like any other: the jobs that need it are skipped, and the run finalizes as `failed` when its last job ends.

A workflow-level `requireApproval` holds each root job of the run, and the run status does not change ([Approval gates](approvals.md#hold-lifecycle-and-resume)). The install gate and the org trust policy's PR-wide hold put the whole run at the `held` status, a non-terminal member of `ExecutionRunStatus`:

```
held -> pending -> running -> success
                           \-> failed
                           \-> cancelled

held status:
  awaiting approval / timer
    -> approval satisfied  -> pending -> running
    -> rejection           -> cancelled
    -> expiry (hold_expiry_seconds exceeded) -> failed
```

The `held` status resolves to `pending` once the gate is satisfied, and the resumed dispatch moves the run on from there. A step-scoped hold fails only its waiting step, on a rejection or an expiry.

## Dashboard CRUD

Context management in the dashboard goes through the same REST-over-WS proxy pattern KiCI uses for the rest of the dashboard surface.

## Lock file schema

The lock file includes per-job context fields:

```json
{
  "jobs": [
    {
      "name": "deploy",
      "contexts": [{ "value": "production", "dynamic": false }],
      "env": { "DEPLOY_TARGET": "us-east-1" },
      "dynamicEnv": false,
      "concurrencyGroup": "production-api",
      "dynamicConcurrencyGroup": false
    }
  ]
}
```

- `contexts` -- bound contexts in merge order. Each element carries a static context name in `value`; `dynamic` is `true` when the element is a function (resolved on the agent's init step), and its `value` is then empty
- `env` -- static environment variables (`Record<string, string>`)
- `dynamicEnv` -- `true` when env is a function
- `concurrencyGroup` -- static concurrency group name (`string`)
- `dynamicConcurrencyGroup` -- `true` when concurrencyGroup is a function
