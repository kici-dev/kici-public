---
title: Role-based access control (RBAC)
description: Permission model, custom roles, enforcement, and member lifecycle
---

KiCI uses an in-house RBAC system for all authorization decisions. The OIDC issuer handles authentication only (login and user creation); KiCI sends invitation emails itself. All permission data lives in the KiCI database, giving operators full control over access policies without external dependencies.

## Overview

Every organization in KiCI has a set of roles. Each role defines a permission matrix mapping 18 resources to 5 access levels. Users can have multiple roles assigned simultaneously -- their effective permissions are computed as the union (most permissive wins) across all assigned roles.

```
User -> [Role A, Role B, Role C] -> merge(permsA, permsB, permsC) -> Effective Permissions
```

This additive model means roles only grant access -- there are no deny rules. Adding a role can never reduce a user's permissions.

## Permission model

### Resources

| Resource            | Description                                                                                                                                                              | Scope       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `runs`              | Workflow runs, jobs, steps, logs                                                                                                                                         | Repo-scoped |
| `workflows`         | Workflow definitions and lock files                                                                                                                                      | Repo-scoped |
| `secrets`           | Encrypted secret values and contexts                                                                                                                                     | Global      |
| `api_keys`          | User API keys, orchestrator keys, and service accounts                                                                                                                   | Global      |
| `webhook_sources`   | Webhook source registration and secrets                                                                                                                                  | Global      |
| `org_settings`      | Organization display name, configuration                                                                                                                                 | Global      |
| `members`           | Member management, roles, invitations                                                                                                                                    | Global      |
| `billing`           | Plan management, checkout, subscriptions                                                                                                                                 | Global      |
| `audit`             | Audit log viewing (read-only resource)                                                                                                                                   | Global      |
| `contexts`          | Deployment context definitions, variables, and protection rules; `write` is required to approve or reject a reviewer or concurrency hold, `admin` to act on a timer hold | Global      |
| `ci_trust`          | CI trust level management; required to approve or reject a security hold                                                                                                 | Global      |
| `webhook_endpoints` | Webhook endpoint configuration and management                                                                                                                            | Global      |
| `event_log`         | Webhook event log metadata and payload viewing                                                                                                                           | Global      |
| `event_dlq`         | Webhook event dead-letter queue (requeue, discard)                                                                                                                       | Global      |
| `support`           | Enable/disable KiCI support sessions for the org                                                                                                                         | Global      |
| `teams`             | Operator-defined teams: membership and team-role grants                                                                                                                  | Global      |
| `fleet`             | Fleet management: host roster, host declare/remove, agent control                                                                                                        | Global      |
| `notifications`     | Notification channels and subscriptions (Slack, delivery config)                                                                                                         | Global      |

### Access levels

| Level          | Numeric | Description                                                         |
| -------------- | ------- | ------------------------------------------------------------------- |
| `none`         | 0       | No access (resource hidden from API responses)                      |
| `read`         | 1       | View resource data                                                  |
| `read_payload` | 2       | `event_log` only: read raw webhook payload bodies (may contain PII) |
| `write`        | 3       | Create and modify resources                                         |
| `admin`        | 4       | Full control including deletion and management                      |

Levels are hierarchical: `admin` implies `write`, which implies `read_payload`, which implies `read`. A check for `read` access passes if the user has any level >= `read`. The `read_payload` level is meaningful only for the `event_log` resource (reading raw webhook bodies that may contain PII); for other resources it behaves equivalently to `read`.

### Repo-scoped operations vs global resources

Repo scoping is a property of each **operation**, not of a resource. Every
developer operation declares whether it acts on a specific repository's
resource, and an operation that does must honour the caller's repo glob patterns
on every entrypoint that exposes it — the web UI and `kici` CLI (which share one
REST API), and the developer MCP tool surface.

**Repo-scoped operations:**

- **Runs** — listing, reading, step logs, cancel, cancel-by-branch, and re-run.
- **Workflow registrations** — listing, trigger ("run now"), disable, and delete.
- **Held runs** — listing the approval queue, and approving or rejecting a hold.

A role with pattern `myorg/backend-*` therefore sees and drives only those
repositories' runs, registrations, and held runs.

Because scoping is per operation, an operation's repo scoping is independent of
the resource its permission level is checked against. Approving a held run is
gated on the permission matching the hold's type (`contexts:write`,
`contexts:admin` for a timer hold, `ci_trust:write` for a security hold).
`contexts` and `ci_trust` are both global resources, so patterns do not narrow
what a role may edit — yet the approval itself acts on one
repository's run and is therefore repo-scoped. Reading the queue is scoped for
the same reason: `contexts:read` alone would otherwise enumerate every hold in
the org, so the read would answer what acting on it refuses.

A registration is matched on the repository it was **registered from**. For a
workflow that runs against other repositories, that authoring repository is what
the patterns are checked against.

**A run of an organization-wide workflow belongs to two repositories.** Such a
workflow lives in one repository and fires on events from many others, so its
runs carry both: the **source** repository, whose event started the run, and
the **defining** repository, which holds the workflow. A member scoped to **either** repository reaches the run —
the team that triggered it and the team that authored the workflow both see it,
in the run list, the filter dropdown (which offers both repositories), the
`?repository=` filter, every run sub-resource, and the equivalent MCP tools.
Cancelling is granted on the same either-repository rule, so the team whose
workflow is running can always stop it. **Re-running** goes the other way. A re-run of such a
run executes the defining repository's workflow again, with that repository's
contexts and credentials, so it requires the member's scope to cover the
**defining** repository; a member scoped only to the source repository
is refused, on the dashboard and through the MCP `rerun_run` tool alike. A global evaluation round is the exception: its
re-run re-evaluates the source repository's event, so it stays on the source
repository's scope. Releasing a **held** run is narrowed the other
way, to the source repository alone: approving or rejecting a hold lets the
defining repository's workflow run against the source repository's code, so
the release stays with a member scoped to the source repository.
The held-runs **list** is scoped the same narrow way, so it keeps agreeing with
the approve and reject routes — a member scoped only to the defining repository
sees the run itself but not its hold, rather than seeing a hold they would then
be refused.

The widened rule applies only to a run whose two repositories genuinely differ.
An ordinary run records no separate workflow repository, so it is matched on its
own repository alone, and a member scoped to neither repository is
refused in every case.

**Secrets are NOT repo-scoped.** Scoped secrets are keyed by context /
environment on the customer's orchestrator, so there is no repository to scope
against: a role's repo patterns do not narrow secret access. Access to secrets
is governed by the permission level (`secrets:read` / `secrets:write`) together
with the context the secret is bound to.

**Enforcement:**

- The effective repo patterns are the union of the patterns of every assigned role (deduplicated). If any role has `*`, the effective pattern is `['*']` (unrestricted).
- On the HTTP plane the `repoPatterns` array is stored on the request context alongside `effectivePermissions`. The developer MCP plane has no request context — it resolves the org per tool call — so it resolves the same patterns per call and threads them into the shared operation layer.
- **List endpoints** (e.g., `GET /runs`, `GET /registrations`, `GET /held-runs`, and the MCP `list_runs` / `list_workflows` / `cancel_runs_by_branch` tools): narrow the result to the repositories the caller may see. For runs this is a SQL filter over both of a run's repositories, which keeps pagination counts correct; for registrations and held runs, which the control plane relays rather than stores, the relayed set is filtered on return. A held run carries no repository of its own, so its owning run is resolved against the Platform's mirrored `execution_runs` and a hold whose run has not been mirrored yet is dropped — the filter fails closed. Either way a repo-restricted caller cancelling a shared branch never reaches another repository's runs.
- **Single-resource endpoints** (e.g., `GET /runs/:runId`, `POST /registrations/:id/trigger`, `POST /held-runs/:heldRunId/approve`): apply the check after resolving the target's repository, returning 403 if it does not match. The denial also writes an `authz.denied` audit row with `target_type = 'repo'`, the same way an insufficient-permission denial is recorded. On the held-run approve and reject routes the repo check runs **before** the hold-type branch, and its refusal names neither the hold type nor the permission that type would have required — otherwise the refusal itself would tell the caller what kind of hold they are not allowed to see.
- **Single-resource MCP tools** (`get_run`, `get_step_logs`, `cancel_run`, `rerun_run`, `trigger_run`, `approve_run`, `reject_run`): apply the same policy after resolving the target, but report the denial as an indistinguishable "not found" rather than an explicit refusal — an agent surface must not become an enumeration oracle for repositories the caller cannot see. The `authz.denied` audit row still records the real reason and the repository.
- **Live run subscriptions** (the dashboard's WebSocket plane): the live step-log and provisioning-log subscriptions resolve the caller's patterns against the run's repositories when the subscription is accepted, and a run outside them is refused with the same indistinguishable response a run in another organization gets. The organization-level status stream is not run-scoped, so it is matched per message instead: a repo-restricted subscriber receives status, step and context updates only for runs it may see. The patterns are re-resolved periodically, so narrowing a member's scope — or removing them from the organization — stops an already-open stream without waiting for them to close the page.
- **The `kici run remote` control plane** (`/orgs/:customerId/test/*`) is scoped by **ownership**, not by repository. A remote test run of a local working tree carries the synthetic identifier `local/<name>`, which matches no member's patterns, and the Platform's mirrored run row has not arrived when the CLI makes its first status poll — so a repository check there would deny the developer their own run. The Platform records the triggering principal when it relays the trigger, and the status, logs and cancel routes admit that principal, plus any caller whose patterns are `['*']` (who can already read these runs on the dashboard run plane, where they are mirrored and rendered). A run with no recorded owner is refused: the check fails closed. Denials are an indistinguishable "run not found" and write an `authz.denied` audit row with `target_type = 'run'`.
- **API keys and service accounts** always get `['*']` — repo scoping applies only to role-based human users. This holds on both planes: a user agent PAT inherits the minting user's patterns, while an org agent API key is unrestricted within its permission level.
- Patterns are matched as globs: `*` does not cross a `/` separator (so `org/*` covers `org/backend` but not `org/sub/deep`), and matching is case-sensitive. The orchestrator's context bindings use the same glob semantics.

Global resources (`api_keys`, `webhook_sources`, `org_settings`, `members`, `billing`, `audit`, `contexts`, `secrets`, `ci_trust`, `webhook_endpoints`, `event_log`, `event_dlq`, `support`, `teams`, `fleet`, `notifications`) are governed by permission level alone -- repo patterns do not apply.

Every role has at least one repo pattern. The default pattern `*` matches all repositories.

#### Patterns are an allow-list — there is no deny semantic

A role's repo patterns only ever **grant** access — the model carries no deny semantic. Patterns from all assigned roles are unioned, so a deny in one role could not be reconciled with an allow in another. To restrict a role, list the repositories it may reach.

Four negation forms would turn a restriction into a grant. A leading `!` — `!myorg/secret-keys` — expands to "every repository except `myorg/secret-keys`". The extglob complement `!( … )` does the same wherever it appears in the pattern, so `myorg/!(secret-keys)` expands to "every repository under `myorg/` except `secret-keys`" — narrower, and the same defect. The negated character class `[^ … ]` does it one character at a time: `myorg/[^s]*` expands to "every repository under `myorg/` whose name does not begin with `s`", excluding the one repository it names and admitting the rest. The negative assertions `(?! … )` and `(?<! … )` are the widest, because each can spell a whole repository identifier rather than one character: `(?!myorg/secret-keys)**` expands to "every repository in every organization except `myorg/secret-keys`". Both layers refuse all four forms:

- **At write time**, a pattern that begins with `!`, or contains `!(`, `[^`, `(?!` or `(?<!`, is rejected. This applies to the role create and update endpoints (HTTP 400), to `kici-platform-admin role create --repo-patterns` (non-zero exit, nothing written), and to the shared role writer itself, so no future write path can skip the rule.
- **At match time**, such a pattern matches no repository. Nothing is granted through it, so it cannot widen access.

The other extglob heads — `*( … )`, `+( … )`, `@( … )`, `?( … )` — do not complement and are accepted. So are the positive assertions `(?= … )` and `(?<= … )`, a non-capturing group `(?: … )`, and a plain group, each of which grants only what it names. So is the bracket form `[! … ]`, which is **not** the POSIX negation here: the matcher reads it as a literal class containing `!` and the characters listed, so `myorg/[!s]*` admits exactly the repositories whose name begins with `!` or `s` — a genuine restriction rather than a grant.

A `!` that is part of a repository name — `myorg/we!rd` — is matched literally, so such a repository still matches normally.

#### Repository scope is part of the grant ceiling

Repository scope is a privilege in its own right, so a member cannot hand out a
scope wider than the one they hold. Every path that writes or grants a role runs
the containment rule below: role create, role update, assigning a role to a
member, granting a role to a team, and inviting a member into a role. The check
is independent of the permission-level ceiling, so widening a role's patterns is
refused even when the request changes no permission at all.

The rule is deliberately conservative. A pattern is grantable when:

- the caller's own scope is `*` (they may grant anything), or
- the caller already holds that exact pattern, or
- the request names one concrete repository that the caller's own patterns
  already reach.

Everything else is refused with **403**, naming the pattern. That includes `*`
requested by a scoped caller, a repository outside the caller's patterns, and a
glob the caller does not hold literally — even one that is genuinely narrower,
such as `myorg/backend-*` requested by a caller holding `myorg/*`. Deciding glob
containment in general is not tractable, and a wrong verdict on an authorization
boundary hands out access; the workaround is to grant the literal pattern
instead. A caller whose scope cannot be determined grants nothing.

Creating a role with `repoPatterns` **omitted** is the same as requesting `*`,
because that is the field's default — so a scoped caller is refused there too.

Organization API keys carry no repository scope of their own and operate across
every repository within their permission level. Minting one from a
repository-restricted account would therefore launder that account into
unrestricted access, so `POST /orgs/:customerId/api-keys` refuses with **403**
for a caller whose own scope is not `*`. An unrestricted caller is unaffected.

The break-glass `kici-platform-admin role create` is exempt: it is an operator
tool that runs against the database directly and has no user ceiling to measure
against.

## Custom roles

Organizations can create unlimited custom roles. Each role has:

- **Name** -- unique within the organization (max 100 characters)
- **Description** -- optional (max 500 characters)
- **Permission matrix** -- 18 resources x 5 levels
- **Repo patterns** -- array of glob patterns for scoping repo-bound resources

### Additive stacking

Users can have multiple roles. The effective permission for each resource is the maximum level across all assigned roles:

```
Role "Member":    { runs: 'read',  api_keys: 'read',  members: 'read'  }
Role "Deployer":  { runs: 'write', api_keys: 'read',  members: 'none'  }
────────────────────────────────────────────────────────────────────────
Effective:        { runs: 'write', api_keys: 'read',  members: 'read'  }
```

### Zero-role members

Users with no role assignments see the dashboard shell but cannot access any org data. They remain org members -- to fully revoke access, remove them from the organization.

## Built-in roles

### Owner

- **Immutable** -- cannot be edited, deleted, or renamed
- Every resource set to its highest level: `admin` on 17 of the 18 resources, and `write` on `fleet` (whose gates top out at `fleet:write`, so `write` already grants full fleet control)
- Repo pattern: `*`
- Marked with `is_owner = true` in the database
- Visible in the roles tab with a "Built-in" badge
- At least one Owner must exist per organization (last-owner protection)

### Member

- **Default custom role** -- editable and deletable by Owners
- All resources set to `read` by default, except `ci_trust`, `support`, and `fleet` which default to `none`
- Ships with every new organization
- Assigned automatically to new members on invite acceptance

## Enforcement

Every org-scoped dashboard API route runs the same checks before its handler: it resolves the caller's organization context, then checks the permission the route requires.

### Active membership is one predicate

"May this user act in this organization right now" is not a membership row. It is three conditions: the organization exists and is not soft-deleted, the organization is not disabled, and the member is not suspended. All three live in one predicate with one home, and every plane resolves through it:

- the org-scoped HTTP routes;
- the ceiling a user's own permissions are measured against when they grant or mint;
- the dashboard's browser WebSocket — the step-log and status subscriptions, and the re-authentication of an already-open socket;
- the organization status fan-out, which re-resolves each subscriber's scope on a sweep;
- the developer MCP tool surface, on every branch by which it resolves an organization.

A plane that derives the predicate for itself enforces part of it. That is how a suspended member kept a live log stream, and kept driving MCP tools, after the dashboard had started answering 403. With one home, a new plane inherits the whole predicate instead of two-thirds of it.

A soft-deleted organization reports as "not a member" on every plane rather than as an outcome of its own, so a deleted organization is indistinguishable from one the caller never belonged to.

Membership is re-resolved on the live planes as well as the request planes. A suspension, an organization disable, or a removal drops an open WebSocket at its next re-authentication or fan-out sweep, rather than lasting for the life of the browser tab.

### Organization context

1. Resolves the caller's active membership of the target org through the shared predicate above (for service accounts, verifies the SA's `org_id` matches instead — a service account has no membership row)
2. Blocks disabled organizations (returns 403 with `disabled_at`)
3. Blocks suspended members (returns 403)
4. Computes effective permissions: an API key or service account uses its own permission matrix; a user gets the union of their directly assigned roles and the roles granted to their teams
5. Records the effective permissions, the Owner flag, and the caller's repo patterns for the rest of the request

### Permission check

Each route declares the resource and the minimum level it requires, for example `runs` at `write`. A caller below that level gets a descriptive 403 error:

```json
{ "error": "Insufficient permission: runs.write needed" }
```

Some routes accept any one of several checks, for example `runs:write` or `org_settings:admin`. Such a route refuses only when none of the checks passes, and its error lists every alternative joined by `or`. Every refusal also writes an `authz.denied` audit row.

### Permission caching

The Platform caches each user's effective permissions per organization for at most 60 seconds. A change that affects RBAC (a role edit, a role assignment or revoke, a team change) invalidates every cached entry for the organization at once, on every Platform instance. The change therefore takes effect on the next request. The 60-second expiry is a backstop for a change made outside the dashboard API, such as the break-glass admin CLI.

Only the permission computation is cached. Membership, organization disable, and member suspension are checked against the database on every request.

## Authentication

The dashboard API authenticates callers via OIDC and resolves the calling user's org membership before evaluating permissions.

### Principal kinds

Several different credentials reach `/api/v1/*`, and each one resolves to a `userId` on the request context. The context records **which** credential it was:

| Kind              | Credential                          | Set by                                                                  |
| ----------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| `jwt`             | An OIDC browser session — a JWT     | Signing in to the dashboard                                             |
| `pat`             | A `kici_pat_` personal access token | `kici login`, `kici pat create`, or the dashboard                       |
| `org_key`         | A `kici_sk_` organization API key   | Dashboard → Settings → API keys                                         |
| `service_account` | A `kici_sa_` service account key    | `POST /api/v1/orgs/:customerId/service-accounts`, with `api_keys:admin` |

Permissions answer "may this user do this". The kind answers a different question: "may this credential do it at all". A route may accept a subset of the kinds, and a request whose kind is absent is **denied**. So an authentication path that sets a user without recording its credential fails closed, and adding a credential type cannot silently widen a restricted route.

#### Routes that require an interactive login

These routes accept `jwt` only, and answer **403** with `This endpoint requires an interactive login` to every machine credential:

| Route                             | What it does                                              |
| --------------------------------- | --------------------------------------------------------- |
| `POST /cli/exchange-token`        | Exchanges the browser session for a personal access token |
| `POST /orgs`                      | Creates an organization, with the caller as its Owner     |
| `POST /invites/token-preview`     | Looks up the invitation an emailed link names             |
| `POST /invites/:inviteId/accept`  | Joins an organization                                     |
| `POST /invites/:inviteId/decline` | Declines an invitation                                    |
| `DELETE /identity-links/:id`      | Unlinks a provider identity from the account              |
| `POST /auth/github/link`          | Starts a GitHub account link                              |

Each one either mints a credential wider than the credential presenting it, or changes which organizations and provider identities the account reaches. An organization API key and a service account key are bound to one organization and one permission matrix. If either could call these routes, it could exchange itself for an unscoped cross-organization user token, or add its own user to a second organization. That is access the key was never granted. An interactive login is the only credential whose holder is the person the change belongs to. `POST /invites/token-preview` changes nothing, but it answers only for the signed-in person's own verified email address, which a machine credential does not stand for.

Reads that list what the caller already reaches — `GET /orgs`, `GET /invites/pending`, `GET /identity-links` — stay open to every kind.

#### Minting a personal access token

`POST /pats` accepts `jwt` or `pat`, and refuses `org_key` and `service_account`. A PAT may mint a PAT because `kici pat create` authenticates with the stored token.

The mint is capped by the lower of two ceilings:

- **The user ceiling** — the highest level the user holds on each resource across every organization they are an **active** member of.
- **The calling credential's own scopes** — when the caller is a scoped PAT, the new token may not exceed what the caller itself holds.

Both apply whether or not the request names `permissions` explicitly. A request that omits the field resolves to the default member matrix, which is wider than a `runs:read` caller. Leaving the implicit path uncapped would leave the escalation open: a leaked read-only token could mint a full-ceiling token, and revoking the leaked one would achieve nothing.

## Orchestrator-side RBAC: access log and run cancel

The orchestrator has its own fixed 3-role (`owner` / `admin` / `auditor`) RBAC model for its admin HTTP surface (`packages/orchestrator/src/secrets/rbac.ts`), with fine-grained permissions. The read-attribution and admin-surface permissions are:

| Permission               | Granted to            | Guards                                                                                                                                                                               |
| ------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `access_log.read`        | owner, admin, auditor | `GET /api/v1/admin/access-log` + `GET /api/v1/admin/access-log/:id` + CLI list/show                                                                                                  |
| `event_log.read`         | owner, admin, auditor | List/show webhook event-log metadata rows                                                                                                                                            |
| `event_log.read_payload` | owner, admin          | Read raw webhook payload bodies (may contain PII)                                                                                                                                    |
| `event_dlq.read`         | owner, admin, auditor | List/show entries in the webhook event dead-letter queue, and `kici-admin event list/show` (payload bodies also need `event_log.read_payload`)                                       |
| `event_dlq.manage`       | owner, admin          | Requeue or discard webhook event DLQ entries                                                                                                                                         |
| `run.cancel`             | owner, admin          | `POST /api/v1/admin/runs/:runId/cancel`                                                                                                                                              |
| `secret.reveal`          | owner, admin          | The `?reveal=true` variant of the run secret-outputs admin route (decrypts values)                                                                                                   |
| `scheduled_job.trigger`  | owner, admin          | `POST /api/v1/admin/scheduled-jobs/:name/trigger` (manually fire a scheduled job)                                                                                                    |
| `attestation.retry`      | owner, admin          | Drain / re-arm the deferred-attestation outbox                                                                                                                                       |
| `orchestrator.drain`     | owner, admin          | `GET`/`POST /api/v1/admin/orchestrator/drain` (drain, resume, status)                                                                                                                |
| `ci_trust.read`          | owner, admin          | `GET /api/v1/admin/trust-policy` (read the org-wide CI trust policy)                                                                                                                 |
| `ci_trust.admin`         | owner, admin          | `PATCH /api/v1/admin/trust-policy` (modify org-wide trust policies)                                                                                                                  |
| `scaler.read`            | owner, admin, auditor | `GET /api/v1/admin/scaler/orphans` (list a node's live Firecracker VMs and how each is tracked)                                                                                      |
| `peer.manage`            | owner, admin          | `POST /api/v1/admin/peers/forget` (drop a peer that left the cluster from the coordinators' live peer lists)                                                                         |
| `scaler.manage`          | owner, admin          | `POST /api/v1/admin/scaler/orphans/stop` (stop live Firecracker VMs the node's orchestrator does not track), `POST /api/v1/admin/scaler/reload` (reload the scaler config)           |
| `test_run.trigger`       | owner, admin          | `POST /api/v1/test/uploads/init`, `POST /api/v1/test/trigger` and `POST /api/v1/test/runs/:runId/cancel` (start or cancel a `kici run remote` test run directly on the orchestrator) |
| `test_run.read`          | owner, admin, auditor | `GET /api/v1/test/runs/:runId` and `GET /api/v1/test/runs/:runId/logs` (follow a test run's status and logs)                                                                         |

The `auditor` role deliberately holds `access_log.read`, `event_log.read`, `event_dlq.read`, `scaler.read`, and `test_run.read`. An auditor reads the access log, the webhook event log, the webhook event DLQ, and a node's live VMs, and follows a test run's status and logs. An auditor can mutate nothing: it never starts or cancels a test run. Only `owner` + `admin` hold the other permissions, because each one discloses sensitive payload data or mutates state. They read raw payload bodies that may contain PII, requeue or discard a DLQ entry, or cancel a run. They decrypt and disclose a stored secret value, fire a periodic job out-of-band, or re-arm the deferred-attestation outbox. They also quiesce the coordinator, read and change the org trust policy that decides whether a fork PR runs at all, stop a VM on a host, or change which peers the coordinators expect. A test-run trigger starts code on the fleet. None of these suits a read-only auditor role.

The full permission matrix, including the `context.*` / `secret.*` / `token.manage` / `key.rotate` permissions, is in the [`kici-admin` CLI reference](../../operator/orchestrator/kici-admin-cli.md#rbac-roles).

These permissions guard the orchestrator's admin HTTP surface only. The Platform-side dashboard routes continue to use the Platform RBAC resources (`runs:write` for cancel, `audit:read` for the Data access tab).

## Member lifecycle

- **Join** -- via invite acceptance (records the user as an org member with an initial role assignment)
- **Role change** -- Owner assigns or removes roles
- **Suspension** -- Owner suspends the member, which blocks all API access
- **Self-leave** -- member can leave unless they are the last Owner
- **Removal** -- Owner removes the member, which cascades to role assignments, org membership rows, and any user API keys the member created

### Last-owner protection

- The sole Owner of an org cannot leave or be removed
- The sole Owner's Owner role assignment cannot be removed
- These checks run inside database transactions for consistency

## See also

- `packages/orchestrator/src/secrets/rbac.ts` (in the OSS source tree) -- the orchestrator's fixed 3-role model and the permission constants used by its admin HTTP surface
- [Two-layer RBAC (operator guide)](../../operator/security/rbac-two-layers.md) — how this control-plane RBAC relates to the orchestrator-CLI RBAC surface, and how to keep the two in sync.
