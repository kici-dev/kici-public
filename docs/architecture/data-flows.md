---
title: Data flows
description: End-to-end data flows through the KiCI three-tier architecture
---

This document describes the key data flows through the KiCI architecture: webhook delivery, job execution, developer-initiated remote runs, dependency caching, re-run and cancel, trace ID propagation, internal event routing, and generic webhook ingestion.

> **Lock file schema version:** The orchestrator accepts a compatibility window of lock schema versions rather than an exact match. A lock is accepted when its `schemaVersion` is at or above the orchestrator's oldest supported version (additive bumps add fields older readers ignore) and the orchestrator's own schema is at or above the lock's `minReaderVersion` (the newest breaking version at compile time, which is required in every lock). A lock below the floor must be recompiled with `kici compile` and pushed; a lock requiring a newer reader means the orchestrator must be upgraded. Both out-of-window cases are rejected with an actionable error rather than a silent mis-route. See [lock file and drift](../user/lock-file-and-drift.md#schema-compatibility-window).

## Webhook delivery flow

A webhook event from a provider (e.g., GitHub) travels through three tiers before execution begins.

```
GitHub  -->  Platform Relay  -->  Orchestrator  -->  Agent
        1. Webhook          2. WebSocket        3. Job dispatch
           POST                relay               + execution
```

### Step by step

1. **Provider sends webhook** to the Platform relay endpoint.
2. **Platform routes the webhook** to the right orchestrator over WebSocket and forwards the body bytes verbatim. Platform never sees customer HMAC secrets — signature verification happens entirely on the orchestrator after reassembly.
3. **Orchestrator admits the delivery**, then **verifies the signature** (HMAC-SHA256 against per-source webhook secret, with dual-secret rotation support). Admission runs first, on the routing key alone: when the ingest admission controller sheds, the orchestrator records an `event_log` breadcrumb with status `shed` and ACKs `shed_retry_later`, which the Platform answers as **429** with `Retry-After`. See [ingest admission shed](./webhooks/webhook-delivery.md#ingest-admission-shed-step-3).
4. **Orchestrator dedup check** against dual-layer `DedupCache` (in-memory set + `dedup_cache` DB table).
5. **Orchestrator resolves provider** by looking up the provider bundle from the `ProviderRegistry` using `getByRoutingKey()` (exact match first; a key with no bundle of its own falls back only to its provider type's default bundle, such as `generic:default`, never to another source's). Skips processing if the provider is unknown.
6. **Orchestrator normalizes** the webhook via the provider's `WebhookNormalizer` (extracts branch, event type, action, sender). For a generic delivery, the orchestrator then dispatches the matching registrations of other sources in the org. A plain generic delivery that had candidates ends there. See [cross-source delivery](./webhooks/webhook-delivery.md#cross-source-delivery).
7. **Orchestrator extracts repo and credentials** from payload (repository identifier from `repository.full_name`, provider credentials such as GitHub installation ID).
8. **Orchestrator handles /kici commands** in `issue_comment` events: intercepts `/kici approve` and `/kici reject` approval commands before trigger matching, delegating to `handleApprovalComment()` for security hold management.
9. **Orchestrator resolves trust** for PR events (determines lock file source: head vs base branch). It then evaluates the org fork switch. An `ignore` verdict drops the delivery before any lock file is fetched.
10. **Orchestrator fetches lock file** via the provider's `LockFileFetcher` (cached with LRU). For untrusted PR events, fetches both base and head lock files in parallel; for trusted PRs and pushes, fetches from head SHA.
11. **Orchestrator detects workflow modifications** for untrusted PR events by comparing base and head lock files via `detectWorkflowModifications()`, and posts the neutral `KiCI: Workflow changes` check. The check is informational and feeds no dispatch decision: the run evaluates the base lock file.
12. **Orchestrator extracts registrations** on default-branch pushes: persists registerable workflows (event, schedule, lifecycle triggers) for cluster-wide event matching.
13. **Orchestrator notifies the event router** on default-branch pushes: after the registrations are persisted, emits a `registration.updated` event via `eventRouter.emit()` (if event routing is active). Workflow event subscriptions are the persisted registrations themselves, matched at emit time through the registration index.
14. **Orchestrator resolves changed files** via the provider's `ChangedFilesFetcher` for path-based trigger filtering (`skipped` when no workflow uses path filters). No fetcher, a truncated list, or an API failure resolves as `unavailable`: a path filter then matches, and when the event has a git range the agent decides it from its clone in an `__init__` job.
15. **Orchestrator matches triggers** against the lock file using `matchWorkflowsForEvent()` from `@kici-dev/engine` -- an event-type-bucketed candidate scan that evaluates only the workflows subscribed to this event type. (The single-registration global / cross-source paths evaluate one lock entry at a time via `matchAllWorkflows()`.)
16. **Orchestrator applies the content-requirements filter** to the matched candidates: for each trigger that declares `requires`, it reads the named source files at the event's ref through the provider's `FileContentsFetcher` (once per distinct `(repo, sha, path)` via an LRU cache) and evaluates the declarative requirement. Candidates that fail -- or that cannot be evaluated at all (unreadable or oversize content, a fetch error, no fetcher wired) -- are dropped before dispatch with the concrete reason logged. No workflow code runs at this stage. Skipped entirely when no matched trigger declares `requires`.
17. **Orchestrator checks caches** for source tarballs and dependency tarballs.
18. **Orchestrator dispatches jobs** to agents via the job queue and WebSocket.
19. **Orchestrator dispatches organization-wide workflows** from other repositories in the org whose `repos` patterns match this event, through the same dispatch pipeline. A repository with no lock file skips steps 11–18 and still runs this pass. See [global workflows](global-workflows.md).
20. **Orchestrator persists a delivery row** keyed by `(org_id, delivery_id)` to its own `event_log`, including a pointer to the gzipped payload in object storage. The orchestrator's delivery log is surfaced in the dashboard's Settings → Event log tab. See [`webhook-delivery.md`](./webhooks/webhook-delivery.md#delivery-log).

## Job execution flow

Once the orchestrator has matched triggers and resolved caches, jobs are dispatched to agents.

```
Orchestrator                         Agent                    Sandbox (child process)
    |                                  |                          |
    |-- job.dispatch (WS) ------------>|                          |
    |   (jobConfig, sourceTarUrl,      |                          |
    |    sourceTarDigest, depsUrl,     |-- Create sandbox ------->|
    |    depsHash)                     |   (container/bare-metal/ |
    |                                  |    firecracker)          |
    |                                  |                          |-- Restore .kici/ source (tarball)
    |                                  |                          |-- Restore deps (tarball)
    |                                  |                          |-- Load workflow (TS loader hook)
    |                                  |                          |-- Evaluate rules
    |                                  |                          |-- Execute steps
    |                                  |<-- IPC (step status, ----|
    |                                  |    log lines, events)    |
    |<-- job.status (WS) -------------|                          |
    |   (step progress, completion)    |-- Teardown sandbox ----->|
    |                                  |                          |
```

### Agent pipeline

The agent delegates job execution to an `ExecutionSandbox` (container, bare-metal, or firecracker). The sandbox runs customer code in an isolated child process -- never in the agent's V8 isolate.

Six job types are handled. Only the first uses the step sandbox; the other five skip it, because they never execute customer workflow steps. Of those five, all except bring-up still load a customer workflow module, and they run that load in a separate eval child process, not in the agent:

- **Execution jobs** -- the standard sandbox path.
- **Init-only jobs** -- dynamic field resolution.
- **Global-eval-round jobs** -- filters and generators for the candidate global workflows of one workflow repo.
- **DynamicJobFn evaluation jobs** -- runtime job generation.
- **Bring-up jobs** -- init-runner SSH bring-up. No clone, no sandbox.
- **Build-only jobs** -- cache population.

See [Job execution lifecycle](./execution/job-execution.md) for details.

1. **Acknowledge and report running** -- Send `job.ack` on accepting the dispatch (a busy or draining agent sends `job.reject` instead), then `job.status: running`
2. **Sandbox selection** -- Determine execution mode (container, bare-metal, firecracker) from job config and environment
3. **Sandbox setup** -- Create and start the execution environment (container: `docker create`/`start`; bare-metal: validate; firecracker: none, because the scaler already booted the VM)
4. **Context emission** -- Send `job.context` to orchestrator with runtime details (Node version, OS, arch, sandbox type)
5. **Sandbox execution** -- The sandbox child process handles the inner pipeline: `.kici/` source tarball restore, deps tarball restore, workflow loading (dynamic-import `.ts` via the shared TypeScript ESM loader hook), step extraction, rule evaluation, step execution sequentially with timeout and abort support. There is no runtime bundling step — workflow TS is transformed on import, not ahead of time.
6. **IPC callbacks** -- Step status, log lines, event emissions, and concurrency reports flow from the sandbox to the agent via IPC, then to the orchestrator via WebSocket
7. **Report** -- Send final `job.status` back to orchestrator with step results and timing
8. **Cleanup** -- Tear down sandbox and remove work directory

## Remote run flow (`kici run remote`)

A developer running `kici run remote` from a working tree initiates a run through the three-tier relay without a provider webhook. The flow splits into two independent planes: a **control plane** through the Platform relay, and a **data plane** that uploads the working-tree overlay straight to object storage.

```
Developer machine                Platform relay            Orchestrator           Object store
      |                               |                         |                      |
      |-- upload-init (control) ----->|--- WS relay ----------->|                      |
      |   (org, cluster, overlay      |                         |-- mint presigned     |
      |    metadata, inline lock)     |                         |   PUT URL ---------->|
      |<-- presigned PUT URL ---------|<--- WS relay -----------|                      |
      |                               |                         |                      |
      |== overlay tarball PUT (data plane) ===========================================>|
      |                               |                         |                      |
      |-- trigger (control) --------->|--- WS relay ----------->|-- dispatch jobs       |
      |                               |                         |   (agents fetch       |
      |                               |                         |    overlay)           |
      |-- poll logs + status -------->|--- WS relay ----------->|                      |
      |<-- log chunks + status -------|<--- WS relay -----------|                      |
```

### Control plane

Run initiation (`upload-init`), the trigger, status polling, log retrieval, and cancellation all flow from the developer machine to the Platform, which relays them over its WebSocket connection to the org's orchestrator. On this path the developer machine never talks to the orchestrator's HTTP API. The CLI polls the Platform for log chunks and for run status until the run reaches a terminal state. The log cursor records how many lines of each log file the CLI received, so a step whose log file appears later is read from its first line. There is no streaming socket between the developer machine and the orchestrator.

### Data plane

The working-tree overlay tarball uploads **directly** from the developer machine to the orchestrator's object store via a pre-signed PUT URL minted during `upload-init`. The overlay bytes never pass through the Platform. Because of this split, only the object store needs to be reachable from the developer machine — the orchestrator can sit behind a private network. See [Storage layout](../operator/orchestrator/storage-layout.md) for the upload-endpoint configuration.

### Org anchor

The run is dispatched to the developer's active organization (selected with `kici org use`, or overridden per-run). The orchestrator anchors its bound organization with a system-managed **remote source** (routing key `remote:<orgId>`) that it auto-provisions — no manual webhook source is required, so a zero-source org is immediately routable for remote runs. The Platform forces the run's routing key to `remote:<orgId>` server-side; the developer never sets a routing key. When an org has more than one connected orchestrator cluster, the CLI selects the target cluster explicitly (or relies on the per-org default), and a single connected cluster is auto-selected.

The Platform records the cluster it relays the trigger to. Later reads of the run, such as the dashboard run page, `kici runs show` and `kici runs logs`, go to that cluster, because no orchestrator registers the `remote:<orgId>` routing key. A run with no recorded cluster, or whose cluster is not connected, is read through any coordinator of the organization.

### Direct path

A developer can also skip the Platform. With an orchestrator admin token (`kici connect`, `--orchestrator-url` or `KICI_ORCHESTRATOR_TOKEN`), the CLI calls the orchestrator's own HTTP API at `/api/v1/test/*`. Those routes run the same handlers the relay runs, with the same request and response shapes, so a direct run is the same run a relayed one is. The orchestrator authenticates the token, attributes the run to the token's service account, and records `admin_http` as the access-log source. It also chooses the org: its default org when `independent`, the Platform-assigned org otherwise. The orchestrator ignores a routing key in the request. The data plane is unchanged. On this path the orchestrator's HTTP API must be reachable from the developer machine, and no Platform connection is needed.

Executing workflow steps on the developer machine with no orchestrator is the separate `kici run <event> --local` path.

## Source and dependency caching flow

KiCI runs two orchestrator-side caches — the **source tarball cache** (raw `.kici/` directory minus `node_modules/`) and the **dependency tarball cache** (packed `node_modules/`). Both use a build-then-execute pattern: the orchestrator checks the caches before dispatching execution jobs, and if the source cache is cold a build agent populates both in one pass.

Both tarballs keep symbolic links as links. They pack each hard-linked file as a regular file with its own content, such as a file that pnpm links from its store into `node_modules`.

With the shared TypeScript loader hook plus source tarball, execution agents never install or compile `.kici/` at runtime — they restore the workflow directory and its `node_modules` with two S3 GETs and extract. The workspace checkout is unaffected: an execution job still clones the repository at the dispatch ref unless it sets `checkout: false`, and the restored source tree then replaces the clone's `.kici/`.

### Cache miss flow

When the source cache is cold and the dep cache is also missing:

```
Webhook
  |
  v
Trigger Match
  |
  v
Cache Check (source: MISS, deps: MISS)
  |
  v
Build Job Dispatch --> Build Agent (kici:role:builder + matching kici:os:/kici:arch:)
  |                      |
  |                      |-- git clone + checkout SHA
  |                      |-- npm ci in .kici/
  |                      |-- Pack .kici/ source (portable tar.gz, excludes node_modules)
  |                      |-- Pack .kici/node_modules (portable tar.gz)
  |                      |-- Upload source tarball to cache (source/v2/{orgId}/{sourceTarDigest}.tar.gz)
  |                      |-- Upload deps tarball to cache (deps/{plat}-{arch}/{depsHash}.tar.gz)
  |                      |-- Report each upload (cache.upload.complete × 2)
  |                      |     (the orchestrator then publishes the .hash pointers)
  |                      |
  v                      v
Build Complete <---------+
  |
  v
Get sourceTarUrl + depsUrl from cache (pre-signed S3 GETs)
  |
  v
Execution Job Dispatch --> Execution Agent
  |                          |
  |                          |-- Download source tarball (sourceTarUrl) -> extract to workDir/.kici/
  |                          |-- Download deps tarball (depsUrl) -> verify SHA-256 -> extract to .kici/node_modules/
  |                          |-- Register @kici-dev/core/ts-loader-hook
  |                          |-- Verify workflow contentHash against lock file (drift guard)
  |                          |-- Dynamic-import workflow .ts
  |                          |-- Execute steps
  |                          |-- Report result
  |                          |
  v                          v
Done <-----------------------+
```

The execution agent never rebuilds `.kici/`. The source tarball IS the workflow repo's `.kici/` directory, and it replaces the checkout's `.kici/` wholesale, so a file deleted from `.kici/` does not survive a cache hit.

### Cache hit flow

When both caches have valid entries (the common case after the first run at a commit SHA):

```
Webhook
  |
  v
Trigger Match
  |
  v
Cache Check (source: HIT, deps: HIT)
  |
  v
Get sourceTarUrl + depsUrl from cache (pre-signed S3 GETs)
  |
  v
Execution Job Dispatch --> Execution Agent
  |                          |
  |                          |-- Download source tarball (sourceTarUrl) -> extract
  |                          |-- Download deps tarball (depsUrl) -> verify SHA-256 -> extract
  |                          |-- Register TS loader hook
  |                          |-- Dynamic-import workflow .ts
  |                          |-- Execute steps
  |                          |-- Report result
  |                          |
  v                          v
Done <-----------------------+
```

No build job is dispatched. The execution agent performs exactly two S3 GETs and extracts.

### Partial cache hit

The source cache and dep cache are independent. Four combinations are possible:

| Source | Deps | Behavior                                                            |
| ------ | ---- | ------------------------------------------------------------------- |
| HIT    | HIT  | Direct execution dispatch (fastest, two S3 GETs)                    |
| HIT    | MISS | Build job for deps only (`buildDepsNeeded`), then execution         |
| MISS   | HIT  | Build job for source only (`buildSourceNeeded`), then execution     |
| MISS   | MISS | Build job for source + deps (single job packs both), then execution |

A miss on either cache triggers a build job, and the job carries `buildSourceNeeded` and `buildDepsNeeded` separately. Deps are platform-specific (`deps/{platform}-{arch}/{hash}.tar.gz`), so the build job requires a builder agent with the target platform's `kici:os:` and `kici:arch:` labels. A single build job handles both artifacts when both miss, avoiding duplicate builds. A miss needs its key: a workflow with no `contentHash` builds no source pack, and a lock with no `lockfileHash` builds no dependency tarball.

After the cache probe and before any build job, a single orchestrator checks the lock entry's `compileSchemaVersion`. It compares it with the schema that each agent able to load the source first reports: a connected agent, or a scaler label set whose agents reported one from an unchanged image or binary. When every such agent implements another schema, the run fails with `lock_resolution` and nothing is dispatched. An unknown agent, no agent, or another live cluster instance lets the run proceed, and the agent rejects the lock itself. See [compile schema mismatch](../user/lock-file-and-drift.md#compile-schema-mismatch).

### Cross-source / no-contentHash workflows

- **A workflow entry without `contentHash`** skips the source cache entirely, and agents compile from source. The compiler writes a `contentHash` for every workflow. A lock old enough to lack one (schema v1) is below the oldest supported schema version, so the orchestrator rejects it when it fetches the lock. Regenerate it with `kici compile`. The current lock file schema version is 45.
- **Cross-source dispatch** (a workflow registered against source A fired by a generic webhook on source B) bypasses both caches. The registration's lock file entry still carries `contentHash`, but the cross-source path always clone-and-installs — the eval temp dir doesn't ship `@kici-dev/sdk`. The execution agent still verifies `contentHash` against the cloned source for drift detection.
- **Global-workflow dispatch** (a workflow defined in repository A with `repos:`, fired by an event from repository B) uses both caches when A's registration records a commit. The build job packs A's `.kici/` at that commit under A's `contentHash`, and the dependency cache is keyed by the `lockfileHash` and `siblingsDigest` the registration stored from A's lock file. A registration with no commit clones and installs on the agent. See [global workflows](global-workflows.md#which-repository-each-decision-uses).

### Build deduplication

When multiple webhooks trigger simultaneously for the same repository state, the `BuildCoordinator` coalesces concurrent build requests using a combined key (`contentHash:lockfileHash`). Only one build job runs; all waiting dispatches share the result.

The coalescing map is per coordinator. The build job itself sits on the cluster-wide dispatch queue, so an agent connected to a sibling coordinator can claim it. That sibling persists the terminal `job.status` to the shared `execution_jobs` row (`precursor_result`), and the dispatching coordinator's `PendingPrecursorDbWatcher` reads the row back and settles the pending build through `settlePendingPrecursor()`. The local agent socket goes through the same function. See [runs that span coordinators](../operator/orchestrator/clustering.md#runs-that-span-coordinators).

### Graceful degradation

If cache storage is unavailable or a download fails:

- **Source tarball download failure:** Hard failure — the agent does not fall back to rebuilding `.kici/` from the checkout. In practice this is rare because the same orchestrator that issued the pre-signed URL controls the cache backend.
- **Dep tarball download or extraction failure:** The agent installs the dependencies inline instead. This applies to every job kind: execution, init and evaluation jobs.
- **Dep tarball hash mismatch:** The agent fails the job after one download, before it extracts anything (no fallback for integrity failures).
- **Source tarball drift (extracted `contentHash` ≠ lock file):** Hard failure with "Lock file is out of date: workflow source changed without regenerating kici.lock.json" — see [Lock file and drift](../user/lock-file-and-drift.md).
- **Build failure:** Execution is skipped entirely with a "Build failed" check status. Workflows that contain dynamic job entries (DynamicJobFn) are allowed to proceed with their dynamic eval jobs since those compile from source.
- **No cache configured:** Agent runs inline install for every job.

## Cache storage architecture

Both source and dep caches go through the `CacheStorage` interface, which `KICI_STORAGE_TYPE` resolves to one of two backends. `S3CacheStorage` (AWS S3 or any S3-compatible service: SeaweedFS, MinIO, LocalStack) is the production backend. `FilesystemCacheStorage` stores blobs as local files and replaces pre-signed S3 URLs with HMAC-signed URLs on the orchestrator's `/api/v1/cache/blob/` route. It is for single-host deployments and test sandboxes. See [filesystem backend specifics](../operator/orchestrator/storage-layout.md#filesystem-backend-specifics).

```
                    +------------------+
                    | CacheStorage     |
                    | (interface)      |
                    +--------+---------+
                             |
              +--------------+--------------+
              |                             |
   +----------+---------+     +-------------+-----------+
   | S3CacheStorage     |     | FilesystemCacheStorage  |
   | (AWS S3, SeaweedFS,|     | (local files, signed    |
   |  MinIO, LocalStack)|     |  orchestrator URLs)     |
   +--------------------+     +-------------------------+
```

### Cache key design

Cache keys reflect that source tarballs and deps have different platform characteristics:

- **Source:** `source/v2/{orgId}/{sourceTarDigest}.tar.gz`, with a `source/v2/{orgId}/{contentHash}.hash` pointer — platform-agnostic, and scoped to the owning organization so two repositories with matching `.kici/` trees never share one object. Raw TypeScript source is identical regardless of CPU architecture, so one entry is shared across all platforms. `contentHash` is the per-workflow hash from the lock file (`SHA-256(COMPILE_SCHEMA_VERSION + ":" + treeDigest [+ "\0" + assetDigest])`, where `treeDigest` covers every file under `.kici/` except the paths `.kici/.kiciignore` declares, `COMPILE_SCHEMA_VERSION = 7`, and line endings are normalized to LF so the hash agrees across platforms).
- **Deps:** `deps/{platform}-{arch}/{depsHash}.tar.gz`, with a
  `deps/{platform}-{arch}/{lockfileHash}.hash` pointer holding that hash
  (`{lockfileHash}-{siblingsDigest}.hash` when the lock carries a sibling digest).
  The tarball is addressed by its own content, so two builds sharing a lock file
  cannot leave a tarball and an integrity hash that disagree. Platform-specific. Native dependencies in `node_modules` differ across architectures, so each platform/arch combination gets its own cache entry.

The orchestrator derives the target platform/arch for dep cache lookups by probing `AgentRegistry.findAvailable()` with the workflow's first job's `runsOn` labels to find a representative matching agent, then using that agent's platform and arch. Falls back to `linux/x64` if no matching agents are registered.

### TTL and eviction (touch-on-read)

Both caches refresh TTL on read via `touch-on-read`. An entry's lifetime is reset every time an orchestrator issues a pre-signed GET URL for it. Default TTL is `KICI_CACHE_TTL_DAYS=30`; entries unused for 30 days expire at the storage level. Actively used sources and deps stay in cache indefinitely as long as they continue to be referenced by inbound webhooks or reruns. See [`docs/operator/dependency-caching.md`](../operator/dependency-caching.md#cache-behavior) for configuration.

For the full per-package bucket and prefix inventory — cache, logs, cold-store, and the observability sidecar buckets — see [orchestrator storage layout](../operator/orchestrator/storage-layout.md).

### Pre-signed URL upload flow

Agents upload artifacts directly to S3 using pre-signed PUT URLs. This eliminates the orchestrator as a data proxy — only coordination messages flow through WebSocket.

```
Agent                         Orchestrator                    S3
  |                                |                           |
  |-- cache.upload.request ------->|                           |
  |   { cacheType: "source"|"deps",|                           |
  |     platform, arch,            |                           |
  |     sourceTarDigest|depsHash } |                           |
  |                                |-- getUploadUrl(hash) ---->|
  |                                |   (PutObject pre-sign)    |
  |<-- cache.upload.response ------|                           |
  |   { uploadUrl: "https://..." } |                           |
  |                                |                           |
  |-- HTTP PUT (artifact body) --------------------------->|
  |   (direct S3 upload)           |                           |
  |                                |                           |
  |-- cache.upload.complete ------>|                           |
  |   { cacheType, platform, arch, |-- initMeta(key) -------->|
  |     contentHash|lockfileHash,  |   (CopyObject to set     |
  |     sourceTarDigest|depsHash } |    TTL metadata)          |
  |                                |-- publishPointer() ------>|
  |                                |   (.hash pointer to the   |
  |                                |    uploaded tarball)      |
```

The two-phase metadata approach (`upload via PUT` then `initMeta via CopyObject`) works around the limitation that S3 pre-signed URLs cannot include custom metadata headers. The agent hashes each tarball first and names that hash in `cache.upload.request` and `cache.upload.complete`. After the upload lands, the orchestrator publishes the `.hash` pointer: `{lockfileHash}.hash` names the dependency tarball and `{contentHash}.hash` names the source tarball. When it dispatches execution jobs, the orchestrator reads these pointers and includes the hashes as `depsHash` and `sourceTarDigest` in `job.dispatch`. The agent verifies each tarball against its hash on download, before extraction. It then re-computes the workflow `contentHash` against the extracted source and compares it with the lock file, which covers drift end-to-end.

The orchestrator holds the build job's terminal success until the metadata copy and the pointer write for every upload it reported have finished, bounded by the org's cache upload settle timeout (default 10 seconds). The jobs that wait on the build read the cache when that success is handled, so they get the URLs of the tarballs the build just uploaded.

### URL delivery (downloads)

Agents receive pre-signed S3 GET URLs (15-minute expiry) directly in `job.dispatch` messages. Agents download artifacts from S3, bypassing the orchestrator for all data transfer.

## User-facing cache flow

The source/dep cache above is internal: the orchestrator owns its keys and decides when to hit or build. The **user-facing cache** is driven by the workflow author — the declarative `cache: { key, paths, restoreKeys? }` on a job/step, or the imperative `ctx.cache.restore()` / `ctx.cache.save()` API (see [SDK caching reference](../user/sdk/caching.md)). It reuses the same object-storage backend and the same direct-to-storage presigned-URL transport, but the agent — not the orchestrator — initiates each restore and save over WebSocket.

The agent's cache module archives `paths` into a gzipped tarball (computing a SHA-256 over the bytes) and restores by downloading the tarball to a temporary file, checking its SHA-256, and only then extracting it. The orchestrator's `UserCache` owns the `cache/<orgId>/<repoId>/<scope>/<key>-<discriminator>` namespacing, the immutable first-save check, the `restoreKeys` prefix scan, the two-phase atomic save, and per-org quota/TTL eviction. The discriminator is a hash of the exact cache key, so two keys that differ only by case stay two objects on a case-insensitive store.

### Restore flow

```
Agent                              Orchestrator (UserCache)          Object storage
  |                                      |                                |
  |-- cache.user.restore.request ------->|                                |
  |   { key, restoreKeys? }              |-- exact key in read prefixes ->|
  |                                      |   (isolated: iso/<runId>/      |
  |                                      |    then shared/; trusted:      |
  |                                      |    shared/ only)               |
  |                                      |-- restoreKeys prefix scan ---->|
  |                                      |   (newest match wins)          |
  |                                      |-- getUrl(matched) + touch ---->|
  |<-- cache.user.restore.response ------|                                |
  |   { hit, matchedKey?,                |                                |
  |     downloadUrl?, tarHash? }         |                                |
  |                                      |                                |
  |-- HTTP GET (tarball body) -------------------------------------->|
  |   (direct download; verify tarHash, extract paths)                |
```

The restore resolves the exact `key` across the ref's read prefixes first, then each `restoreKeys` prefix in order (newest matching entry wins). A trusted ref reads only `shared/`; an untrusted/fork ref reads its own `iso/<runId>/` scope and then falls back to `shared/`. On a hit the response carries a presigned GET URL plus the tarball's `tarHash`, which the agent verifies before extracting.

### Save flow (two-phase atomic)

```
Agent                              Orchestrator (UserCache)          Object storage
  |                                      |                                |
  |-- cache.user.save.request --------->|                                |
  |   { key }                            |-- has(final key)? ------------>|
  |                                      |   (immutable: skip if exists)  |
  |                                      |-- getUploadUrl(.tmp-<uuid>) -->|
  |<-- cache.user.save.response ---------|                                |
  |   { uploadUrl?, skip }               |                                |
  |                                      |                                |
  |-- HTTP PUT (tarball body) ----------------------------------->|
  |   (direct upload to temp object)                              |
  |                                      |                                |
  |-- cache.user.save.complete -------->|                                |
  |   { key, tarHash, sizeBytes }        |-- copy(temp -> final) -------->|
  |                                      |-- delete(temp) --------------->|
  |                                      |-- initMeta(final) ------------>|
  |                                      |-- put(.hash) + put(.size) ---->|
  |                                      |-- enforce per-org quota ------>|
```

The save is **immutable** and **atomic**. The orchestrator declines (`skip: true`) up front if the exact key already exists. Otherwise the agent uploads to a `.tmp-<uuid>` object via a presigned PUT, then `cache.user.save.complete` triggers a server-side copy temp→final, a delete of the temp, an `initMeta` to stamp TTL metadata, and `.hash` / `.size` companion writes. Because the final key only appears after the copy, a crashed upload never leaves a corrupt committed entry. The committing save then enforces the per-org byte quota, evicting the least recently used entries until the org is back under its quota. The quota is the org's own setting, or `KICI_USER_CACHE_QUOTA_BYTES` when the org sets none.

### Trust → scope mapping

The orchestrator threads a `cacheRefScope` onto each `job.dispatch`. A **trusted** ref (the repo's own branches, default branch) maps to the `shared` write scope; any other ref (a fork PR) maps to `isolated`, writing to a per-run `iso/<runId>/` scope. This is the cache-isolation model: a fork can restore from the trusted `shared/` cache but can never write into it, so it cannot poison the entries a trusted branch later restores. The org segment of the key namespace (`cache/<orgId>/`) is the per-tenant boundary — no tenant can read another tenant's cache. See [orchestrator storage layout](../operator/orchestrator/storage-layout.md#user-cache) for the full prefix map and quota/TTL knobs.

## Internal event routing flow

Internal events (custom events from `ctx.emit()` and system events from workflow/job completion) flow through the event router for fan-out delivery to matching workflows.

```
Step ctx.emit('event-name', payload)
  |
  v
Agent IPC (fork channel or stdout JSON-lines)
  |
  v
Agent -> event.emit WS message -> Orchestrator
  |
  v
EventRouter.emit()
  |-- CircuitBreaker check (chain depth, rate limit) — fail-fast, in-memory
  |-- BEGIN TRANSACTION
  |     |-- EventStore.writeWith(tx) -> INSERT into kici_events table
  |     |-- pg_notify('kici_event_channel', eventId) (queued; fires on commit)
  |-- COMMIT (rollback discards both insert and notify atomically)
  |
  v
All Orchestrators LISTEN on 'kici_event_channel' channel
  |
  v
EventRouter.onNotification(eventId) [private]
  |-- EventStore.tryLeaseForProcessing(eventId, nodeId)
  |     (atomic UPDATE: claim only if processed=false AND dlq_at IS NULL
  |      AND (claimed_at IS NULL OR claimed_at < NOW() - leaseDurationMs);
  |      increments attempts and records claimed_at/claimed_by atomically)
  |-- If lease acquired:
  |     |-- processSubscriptions(event):
  |     |     |-- RegistrationIndex: look up registrations by trigger type
  |     |     |-- TrustStore.isTrusted() (for cross-repo events)
  |     |     |-- matchAllWorkflows() against each registered workflow
  |     |     |-- For each match: onEventMatched(event, lockFile, matchedWorkflows)
  |     |
  |     |-- On success: markProcessed (commits processed=true, clears lease,
  |     |   records match_outcome + matched_count)
  |     |-- On failure (any onEventMatched throws):
  |           |-- If attempts >= maxDispatchAttempts: markDlq('exhausted_retries')
  |           |-- Else: recordDispatchFailure (sets next_retry_at via exponential
  |                     backoff with full jitter; clears lease)
  |
  v
Job dispatch to agents (standard pipeline)
```

### At-least-once delivery + DLQ

Two invariants keep events from being silently lost:

- **Cron-fire atomicity:** `tryClaimFire` (advances `cron_last_fired`) and the
  event-row INSERT + `pg_notify` execute inside the same database transaction.
  If the leader process is killed between the two writes, the transaction
  rolls back and no `last_fired_at` advance leaks. The next tick re-evaluates
  and fires cleanly.
- **Dispatch retries:** the lease pattern (`tryLeaseForProcessing`) marks an
  event as in-flight without committing it as processed. When a handler
  throws, the lease wrapper records the failure, schedules a retry, and on
  the leader's retry-scanner tick the event is re-published via `pg_notify`.
  After `maxDispatchAttempts` (default 5) the
  event lands in the DLQ (`dlq_at` set, `dlq_reason='exhausted_retries'`)
  and is surfaced via Prometheus (`kici_orch_event_dlq_*`), Grafana
  (`event-delivery` dashboard), and the kici-admin CLI
  (`kici-admin event-dlq {list,count,retry,discard}`).
- **Crash detection:** when a node crashes mid-dispatch, its lease ages out
  after `leaseDurationMs` (default 60 s). The leader's
  `EventRetryScanner` releases the expired lease and re-publishes
  `pg_notify` so a healthy node picks the event up. Each release increments
  `kici_orch_event_lease_expirations_total` — a steady > 0 rate is the
  visible signal that an orchestrator instance is dying mid-dispatch.

### System events

The orchestrator auto-emits system events after execution completes:

- **`workflow_complete`** -- emitted when all jobs in a workflow finish (carries workflow name, status, duration)
- **`job_complete`** -- emitted when a single job finishes (carries workflow name, job name, status, duration)

These events are stored in the same `kici_events` table and matched against `workflowComplete()` and `jobComplete()` triggers in the lock file.

### Event.emit WS protocol

```
Agent                          Orchestrator
  |                                |
  |-- event.emit ----------------->|
  |   { jobId, requestId,         |
  |     eventName, payload,        |
  |     target? }                  |
  |                                |-- store event
  |                                |-- NOTIFY
  |<-- event.emit.response --------|
  |   { requestId, deliveryId?,    |
  |     error? }                   |
  |                                |
```

### Registration extraction flow

When code is pushed to the default branch, the orchestrator extracts registerable workflows from the lock file and stores them as registrations for cluster-wide event matching. Non-Git triggers (`kici_event`, `schedule`, `generic_webhook`, …) live there because they have no per-repo lock-file pipeline to fall back on; Git-provider triggers (`push`, `pr`, `tag`, …) are indexed too, so the cross-source dispatch path can resolve them by `(customer_id, repo_identifier)` when a generic webhook targets an externally-hosted repo. For same-source Git events the per-event lock-file pipeline remains the primary matcher — registration is an additive index.

```
Git Push to Default Branch
==========================

GitHub Webhook -> Platform Relay -> Orchestrator Processor

  Processor (on default-branch push):
    |-- lockFileCache.get() (fetch/cache lock file by blob SHA)
    |-- extractRegisterableWorkflows(fullLockFile)
    |       |-- For each workflow entry in lock file:
    |       |     Check if any trigger type is registerable
    |       |     (the RegisterableTriggerType enum — the non-Git
    |       |      set kici_event, workflow_complete,
    |       |      workflows_failed_batch, job_complete,
    |       |      generic_webhook, schedule, lifecycle, webhook,
    |       |      plus every Git-provider trigger: push, pr, tag,
    |       |      comment, review, review_comment, release,
    |       |      dispatch, create, delete, status, workflow_run,
    |       |      fork, star, watch)
    |       |     ... or the workflow has repo patterns (global workflow)
    |       |-- Return array of registerable workflows
    |
    |-- globalWorkflowPolicy.isWorkflowRepoAllowed() (if policy configured)
    |       |-- Filter out global workflows from repos not on the allow-list
    |
    |-- registrationStore.replaceAll(repoIdentifier, workflows, routingKey, credentials, { commitSha })
    |       |-- BEGIN TRANSACTION
    |       |-- DELETE FROM workflow_registrations WHERE routing_key AND repo_identifier
    |       |-- INSERT new registrations (with commit SHA for lock file pinning)
    |       |-- COMMIT
    |
    |-- registrationStore.bumpVersion()
    |       |-- UPDATE registry_versions SET version = version + 1
    |
    |-- registrationIndex.refreshIfNeeded(newVersion)
    |       |-- If local version != remote version:
    |       |     Load all registrations from DB
    |       |     Rebuild primary index (by customer:repo)
    |       |     Rebuild secondary index (by trigger type)
    |       |     Update local version
    |
    |-- cronScheduler.refreshCache() (defense-in-depth)
    |
    |-- eventRouter.emit('registration.updated', { repo, workflows })
```

### Cron schedule evaluation flow

Cron schedules are evaluated periodically by the Raft leader only.

```
Cron Schedule Evaluation
========================

CronScheduler (runs every 30 seconds, Raft leader only):
  |-- registrationIndex.getCronSchedules()
  |-- For each schedule:
  |     |-- new Cron(cronExpression, { timezone })
  |     |-- cron.previousRuns(1) -> most recent past scheduled time
  |     |-- Check last-fired cache (prevent double-fire)
  |     |-- If due and not recently fired:
  |           |-- BEGIN TRANSACTION
  |           |     |-- cronStore.tryClaimFire(registrationId, previousRun, tx)
  |           |     |     (atomic DB claim — prevents duplicate fires in
  |           |     |      multi-orchestrator clusters via WHERE last_fired_at <
  |           |     |      firedAt guard)
  |           |     |-- If claim successful:
  |           |           |-- eventRouter.emitInTx(__schedule_fire, tx)
  |           |                 |-- EventStore.writeWith(tx) -> INSERT kici_events
  |           |                 |-- pg_notify('kici_event_channel', id) on tx
  |           |-- COMMIT (rollback discards both writes; pg_notify fires on commit)
  |           |-- On commit:
  |                 |-- Update local last-fired cache
  |                 |-- EventRouter matches against registered workflows
  |                 |-- Matched workflows dispatched via standard pipeline
```

Recovery on leader election loads the `cron_last_fired` table into the
last-fired cache and fires once per missed schedule. Because the claim and
the event-row insert share a transaction, a crash between the two never
leaves `last_fired_at` advanced with no event row — the rollback discards
both writes and the next tick fires cleanly.

#### Timing characteristics

- **Tick interval:** Hardcoded at 30 s (`evaluationIntervalMs` defaults to `30_000` in `CronScheduler` and is not exposed via orchestrator config or env vars). Changing it requires a code change.
- **Fire jitter:** A schedule due at time `T` fires at the first tick `>= T`, i.e. `0–30 s` after the scheduled moment, never before. The event payload's `scheduledAt` carries the cron-computed time (not the dispatch time), so downstream consumers see the intended schedule.
- **Per-tick concurrency:** All schedules are processed serially in a single `for` loop on the leader (`packages/orchestrator/src/cron/cron-scheduler.ts`, `evaluate()`). Each registration costs one in-memory cron computation plus one transaction holding the `tryClaimFire` upsert, the event-row insert (`EventStore.writeWith`) and the `pg_notify`. Throughput is therefore bounded by sequential DB write latency: at ~5–15 ms per registration, 50 schedules firing in the same tick complete in well under a second between the first and last fire.
- **Recovery semantics:** On leader election, `recoverMissedSchedules()` calls `cron.previousRuns(1)` per schedule -- it fires at most one event per schedule regardless of how long the cluster was leaderless. There is no backfill for multiple missed scheduled instants.
- **Multi-node deduplication:** During cluster startup multiple nodes may transiently self-elect (dormant mode). The atomic `tryClaimFire` upsert with a `last_fired_at < firedAt` `WHERE` guard ensures only one node's emit succeeds; losing nodes update their local cache and skip emit.
- **Sub-minute crons:** Supported but bounded by the 30 s tick. `* * * * *` fires roughly once per minute with up to 30 s of drift; sub-30-second cadences are not achievable without lowering the interval in code.

## Generic webhook flow

Generic webhooks from non-GitHub sources follow a parallel ingestion path. The webhook can arrive directly at the orchestrator or be relayed through the Platform.

```
External Service (ArgoCD, Jenkins, Grafana, etc.)
  |
  v
POST /webhook/:orgId/generic/:sourceId
  |
  +--> Platform path:
  |      |-- Resolve source by routing key generic:<orgId>:<sourceId>
  |      |-- Relay via WebSocket to orchestrator (see internal/platform/data-flows.md)
  |      v
  +--> Orchestrator path (direct or via Platform relay):
         |-- Direct route only: GenericSourceManager.getByOrgAndName(orgId, sourceId),
         |   payload size check (per-source maxPayloadBytes),
         |   rate limit check (per-source rateLimitRpm)
         |-- Relay only: ingest admission (shed_retry_later when saturated),
         |   source lookup by routing key
         |-- Verify signature (HMAC-SHA256, bearer token, IP allowlist, or none)
         |-- Resolve the event type (source eventTypeHeader / eventTypePath, then X-Event-Type)
         |-- Source gate: idempotency key within the dedup window, then the
         |   per-source allowedEvents check
         |-- Hand off to the webhook pipeline (429 + Retry-After when ingest sheds)
         |-- Match registered workflows from the RegistrationIndex (cross-source dispatch)
         |-- Dispatch matched jobs to agents
```

### Generic vs GitHub webhook differences

| Aspect         | GitHub Webhooks             | Generic Webhooks                                |
| -------------- | --------------------------- | ----------------------------------------------- |
| Signature      | HMAC-SHA256 (always)        | Configurable (HMAC, bearer, IP, none)           |
| Event type     | X-GitHub-Event header       | Configurable header or payload field            |
| Delivery ID    | X-GitHub-Delivery header    | Configurable header or auto-generated UUID      |
| Lock file      | Fetched from repo           | Taken from the workflow registration            |
| Git operations | Clone, fetch, changed files | None (optional -- non-repo workflows supported) |

## Database topology

The orchestrator owns its own PostgreSQL database, with the authoritative `execution_runs`, `execution_jobs`, `execution_steps`, `dispatch_queue`, `dedup_cache`, `workflow_registrations`, `contexts` / `scoped_secrets` / `context_bindings`, `agent_tokens`, `cluster_meta`, and related tables. Each orchestrator deployment uses its own `KICI_DATABASE_URL`; database users are scoped per service.

## Execution reporting flow

After job execution, results flow back through the tiers:

```
Agent                    Orchestrator             Platform              GitHub
  |                          |                     |                  |
  |-- job.status ----------->|                     |                  |
  |   (completed/failed)     |                     |                  |
  |                          |-- execution.status ->|                  |
  |                          |   (run metadata)     |-- upsert        |
  |                          |                      |   run projection |
  |                          |-- job.status.forward>|                  |
  |                          |   (job metadata)     |-- upsert        |
  |                          |                      |   job projection |
  |                          |-- GitHub Checks API ---------------------->|
  |                          |   (check run update)  |                  |
  |                          |                      |                  |
```

The orchestrator updates:

1. **GitHub Check Runs** via the Checks API (conclusion, summary, duration)
2. **Execution runs** in the orchestrator's own database (authoritative source)
3. **Platform execution status** via WebSocket (`execution.status` and `job.status.forward` messages, which the Platform upserts into its own projection tables)

## Re-run and cancel flows

The dashboard enables users to re-run completed workflows and cancel running workflows. Both flows use a REST-over-WS proxy pattern: the Platform receives a REST request from the dashboard, forwards it to the orchestrator via WebSocket, and returns the orchestrator's response.

### Re-run flow

```
Dashboard                    Platform                         Orchestrator
    |                          |                              |
    |-- POST /orgs/:id/runs/  ->|                              |
    |   :runId/rerun (auth)    |-- Cooldown check             |
    |                          |   (last re-run < 5s ago?)    |
    |                          |                              |
    |                          |-- run.rerun.request (WS) --->|
    |                          |   { runId, actor,            |
    |                          |     routingKey }             |
    |                          |                              |-- Load original run from DB
    |                          |                              |-- Read webhook payload from storage
    |                          |                              |-- Re-fetch lock file at original SHA
    |                          |                              |-- Validate, then claim the request id
    |                          |<- run.rerun.response (WS) ---|
    |                          |   { newRunId }               |
    |<- 200 { newRunId } ------|                              |
    |                          |-- Start re-run cooldown      |
    |-- Navigate to new run    |                              |
    |                          |                              |-- Dispatch through the shared pipeline
    |                          |                              |   (detached from the request)
    |                          |                              |-- Record execution with parent_run_id + original_run_id
    |                          |                              |-- execution.status (WS, via callback)
    |                          |                              |   { parentRunId, originalRunId, triggeredBy }
```

Key design points:

- **Answered once accepted:** The orchestrator answers `run.rerun.response` once it has validated the re-run and claimed its request id, before the dispatch. A dispatch can wait minutes on a cold source or dependency cache, while the relayed request has ten seconds. A dispatch that fails after the answer fails the new run, and the run's failure reason says why. When the relay times out, the Platform answers 504 with `run_start_unconfirmed`: the run may still start, so clients point at the run list instead of offering a retry. A schedule fired by hand ("Run now") is answered the same way.
- **Cooldown enforcement:** The Platform enforces a 5-second cooldown per original run, on the HTTP route and on the MCP `rerun_run` tool. Rapid re-run attempts receive 429 Too Many Requests. The cooldown starts when the orchestrator accepts the re-run, and also when the relay times out (504 `run_start_unconfirmed`), because the run may still start. A refusal (400 or 410) or no connected orchestrator (503) starts no cooldown. A request that rejoins a live run-start intent skips the cooldown.
- **Retry of an unconfirmed start:** Before it relays a re-run or a "Run now", the Platform records a run-start intent: the organization, the action and its target, the principal, and the request id. While the intent is live, a request for the same action by the same principal relays the same request id. The orchestrator's request-id claim then answers it with the run the first request started and sets `alreadyAccepted: true`. The Platform deletes the intent when an orchestrator answer comes back (a run id or a refusal). A timeout, a shutdown or a send failure keeps it. The intent expires 30 minutes after the first send and is never extended, so it ends before the orchestrator prunes its one-hour claim. A scheduled sweep deletes expired intents. Another principal is another intent.
- **Payload reuse:** The orchestrator reads the original webhook payload from filesystem/object storage, and the dispatch pipeline stores it for the new run (enabling re-run of re-runs).
- **Lock file at original SHA:** The lock file is re-fetched at the original commit SHA, ensuring the re-run uses the same workflow definition.
- **Lineage tracking:** The new run has `parent_run_id` pointing to the immediate parent run, `original_run_id` pointing to the root ancestor run (for chain traversal), and `triggered_by` recording the user identity.
- **No trigger matching:** Re-runs skip deduplication and trigger matching. The run's workflow is dispatched directly, limited to its declared static jobs, and its filter is not evaluated again.
- **Same pipeline as the original run:** What started the chain's first run decides how it re-runs. A schedule fire, by cron or by hand, fires again at the recorded commit. A webhook delivery re-runs from its stored payload through the dispatch pipeline the delivery used, with the event, trust tier and lock file the delivery resolved; an untrusted fork pull request reads its base branch's lock file, as the original did. An internal event is read back from the event store, only when it belongs to the run's organization, so the re-run inherits the trust of the run that emitted it. A run an invoke gate summoned re-runs from its stored payload and inherits the trust of the run that summoned it. A run whose event is no longer stored is refused. So a re-run keeps `needs` ordering, contexts and their secrets, approval gates, containers, and the cache identity its artifact and user-cache requests resolve against.
- **Trust policy:** Re-running is not approving. A re-run of a webhook delivery goes through the organization trust policy again, so a fork pull request the policy holds is held again, and one it ignores is not run.

### Cancel flow

```
Dashboard                    Platform                         Orchestrator          Agent(s)
    |                          |                              |                    |
    |-- POST /orgs/:id/runs/ ->|                              |                    |
    |   :runId/cancel (auth)   |                              |                    |
    |                          |-- run.cancel.request (WS) -->|                    |
    |                          |   { runId, actor, force? }   |                    |
    |                          |                              |-- Find active jobs  |
    |                          |                              |   from dispatch queue
    |                          |                              |-- job.cancel (WS) ->|
    |                          |                              |   (for each agent)  |-- Abort step
    |                          |                              |                    |-- Cleanup
    |                          |<- run.cancel.response (WS) --|                    |
    |                          |   { cancelledJobs: N }       |                    |
    |                          |                              |<- job.status -------|
    |<- 200 { cancelledJobs } -|                              |   (cancelled)      |
    |                          |-- Record who cancelled       |                    |
    |                          |                              |                    |
```

The cancel flow is asynchronous: the orchestrator sends `job.cancel` to agents and immediately responds with the count. Agents asynchronously abort their current step, clean up, and report `job.status: cancelled` back to the orchestrator.

### Payload storage flow

Every dispatch path that creates a run from an inbound event stores its webhook payload through `storeWebhookPayload()`: the per-repository dispatch and both organization-wide dispatch paths. The payload is retrieved later for re-runs and the payload viewer. Storing it is best-effort: a failed write is logged and never fails the run.

```
Run created from an event               Payload retrieved
    |                                        |
    v                                        v
storeWebhookPayload()                GET /orgs/:id/runs/:runId/payload
    |                                        |
    v                                        v
logStorage.append(                   Platform -> dashboard.payload (WS)
  executions/{runId}/                        |
  webhook-payload.json,                      v
  JSON.stringify(payload)            Orchestrator -> logStorage.read(
)                                      executions/{runId}/
    |                                  webhook-payload.json
    v                                )
Filesystem or object storage               |
                                           v
                                    dashboard.payload.response (WS)
                                      { payload: {...} }
```

### Event-log payload streaming flow

The dashboard's event-log detail panel reads webhook bodies through a chunked transport so the dashboard can render progress as bytes arrive. The orchestrator slices the payload into 64 KiB chunks and streams them up to the browser.

### Lineage query

The lineage endpoint (`GET /orgs/:customerId/runs/:runId/reruns`) returns every re-run whose `original_run_id` (the root of the re-run chain) is the given run ID.

## Trace ID propagation

Every webhook event is assigned a trace ID (`requestId`) at ingestion. A second ID (`runId`) is added at dispatch time. Both propagate through the three tiers via WebSocket protocol messages and are automatically injected into every log line using AsyncLocalStorage.

```
GitHub         Platform                  Orchestrator              Agent
  |              |                        |                       |
  |-- webhook -->|                        |                       |
  |              |-- generate requestId   |                       |
  |              |-- requestContext.run()  |                       |
  |              |   (requestId)          |                       |
  |              |                        |                       |
  |              |-- webhook.relay.start->|                       |
  |              |   { ..., requestId }   |                       |
  |              |                        |-- requestContext.run() |
  |              |                        |   (requestId)         |
  |              |                        |                       |
  |              |                        |-- generate runId      |
  |              |                        |-- enrichRequestContext |
  |              |                        |   ({ runId })         |
  |              |                        |                       |
  |              |                        |-- job.dispatch (WS) ->|
  |              |                        |   { ..., requestId }  |
  |              |                        |                       |-- requestContext.run()
  |              |                        |                       |   (requestId, runId,
  |              |                        |                       |    jobId)
  |              |                        |                       |
  |              |                        |                       |-- log: "Run: X | Trace: Y"
  |              |                        |                       |-- execute steps
  |              |                        |                       |
```

### How it works

1. **Platform ingestion:** The webhook handler generates a `requestId` (UUID) and wraps the entire request in `requestContext.run()`. All log lines within this async scope automatically include `requestId`.

2. **WebSocket relay:** The `requestId` is included in the `webhook.relay.start` message, the first frame of the chunked relay to the orchestrator. For cross-instance relay (via Valkey pub/sub), the `requestId` is serialized in the notification payload.

3. **Orchestrator processing:** The orchestrator wraps webhook processing in `requestContext.run()` using the `requestId` from the relay message (falling back to a new UUID for backward compatibility). When a `runId` is generated for job dispatch, it is enriched into the existing context via `enrichRequestContext()`.

4. **Job dispatch:** Both `requestId` and `runId` are included in the `job.dispatch` WebSocket message to the agent.

5. **Agent execution:** The agent wraps each `onJobDispatch` callback in `requestContext.run()` with `requestId`, `runId`, and `jobId`. A trace header is printed once at job start. All subsequent log lines carry all trace fields automatically.

6. **Check run summaries:** GitHub Check Run updates include `Trace: <requestId> | Run: <runId>` in the summary text, giving operators a direct link from GitHub UI to Loki queries.

### Implementation

Trace propagation uses Node.js `AsyncLocalStorage` from `@kici-dev/shared`. A logger format reads the current context and adds its fields to every JSON log line -- no changes needed at individual call sites. A field the call site sets itself (any value but `undefined`) is kept; the context fills only the fields a line leaves unset.

Tier identification is handled at the infrastructure level: the `service` Loki label (set by Grafana Alloy from the systemd unit / log source) identifies which service produced the log (`platform`, `orchestrator`, `agent`, etc.). For agent logs forwarded through the orchestrator's stdout, the parsed JSON also carries an inner `service: 'agent'` field — query both with `{service="orchestrator"} | json | service="agent"` to disambiguate.

## Output chaining data flow

Output chaining allows steps to consume outputs from preceding steps (within a job) and jobs to consume outputs from preceding jobs (across jobs). The data flows through several phases.

### Definition time

When workflow code runs at definition time (`step()`, `job()` calls):

- `step()` creates an `OutputProxy<T>` via `createStepOutputProxy(stepRef)` and attaches it as `.result`. The proxy reads the step name when a property is read, not when the proxy is built, so an unnamed step resolves under the `step-N` name the runner assigns before any step runs
- `job()` creates an `OutputProxy<TOutputs>` (the job's inferred output shape, nested by step name; a `run:` shorthand job's only step is `step-1`) via `createJobOutputProxy(jobName)` and attaches it as `.result`, so cross-job reads type-check
- The proxy is an ES6 `Proxy` object that defers all property access to a module-global `OutputsMap`
- No outputs exist yet -- accessing `.result.field` before execution throws "has not produced outputs yet"

### Compile time

The compiler processes the workflow definition:

- Unnamed steps (bare functions and id-less `step()` calls) receive counter IDs: `step-1`, `step-2`, etc.
- Unnamed jobs (id-less `job()` calls with UUID names) receive counter IDs: `job-1`, `job-2`, etc.
- The lock file records `hasOutputs: true` for steps with Zod output schemas
- Step counters are scoped per job; job counters are scoped per workflow

### Execution time (agent sandbox)

Every run executes its steps in the agent sandbox: a `kici run <event> --local` run too, because this machine joins the local dev plane as an ephemeral agent. For each job, the sandbox:

1. **SDK module resolution:** Resolves `setStepOutputsMap` / `setStepRefMap` / `setJobOutputsMap` from the `@kici-dev/sdk/internal` subpath of the same SDK copy that the workflow imports (`resolveWorkflowSdkSetters` in `packages/agent/src/execution/workflow-loader.ts`), so the proxies read the maps the sandbox fills
2. **Map injection:** Creates a fresh `OutputsMap` and `StepRefMap` and injects them via `setStepOutputsMap()` / `setStepRefMap()`. It fills a `jobOutputsMap` from the dispatch's `upstreamJobOutputs` and injects it via `setJobOutputsMap()`
3. **Step execution:** Runs each step in order. A step's return value is stored in the `OutputsMap` keyed by step name, and travels to the agent on the `step.complete` IPC message (optional `outputs` field)
4. **Bare function normalization:** Assigns counter names to bare functions in the steps array and registers them in the `StepRefMap` (maps function reference to step name)
5. **Proxy resolution:** When a later step reads `stepRef.result.field`, the proxy reads from the `OutputsMap`
6. **ctx.outputsOf():** Resolves step outputs by reference (Step object or bare function). For a bare function, it looks up the step name in the `StepRefMap`

### Cross-job output transport

1. At job end, the sandbox sends the job's `OutputsMap` on the `job.complete` IPC message, keyed by step name (`{ stepName: { field: value }, ... }`). The agent forwards it on `job.status`, and the orchestrator stores it on the job's `execution_jobs` row
2. When it dispatches a downstream job, the orchestrator reads the stored outputs of the jobs listed in `needs` and passes them as `upstreamJobOutputs` in `job.dispatch`, keyed by base job name. A job that fanned out into matrix children gets a `{ byMatrix, merged }` envelope, and a host fan-out gets a `byHost` envelope
3. The sandbox fills `jobOutputsMap` from that map (step 2 above), so `ctx.jobOutputs()` and `jobRef.result` resolve across job boundaries
4. Secret outputs follow a separate encrypted path via `SecretOutputStore`

#### Within-job output flow

```
Step A completes          Step B accesses A.result
    |                          |
    v                          v
Return value             Proxy.get('field')
    |                          |
    v                          v
OutputsMap.set('A', val)  OutputsMap.get('A')
    |                          |
    v                          v
Stored in shared map     Returns val.field
```

#### Cross-job output flow

```
Job A completes               Orchestrator dispatches Job B
    |                              |
    v                              v
Outputs stored in DB          Query upstream job outputs (needs)
                                   |
                                   v
                              job.dispatch includes upstreamJobOutputs
                                   |
                                   v
                              Sandbox populates jobOutputsMap
                                   |
                                   v
                              ctx.jobOutputs('A') resolves
```

## Browser protocol (Platform to dashboard)

The Platform tier exposes a `/ws/browser` WebSocket endpoint for dashboard clients (auth, log subscription / streaming / gaps, run / job / step status updates, `run.event` / `job.context` for the Summary tab).

## See also

- [Architecture overview](overview.md) -- three-tier model and component responsibilities
- [Protocol messages](protocol-messages.md) -- WebSocket message schemas
- [Event system internals](./webhooks/event-system.md) -- event router, registration model, cron scheduler
- [Execution status vocabulary](./execution/state-machine.md) -- run, job, and step status vocabularies and terminal states
- [Webhook delivery](./webhooks/webhook-delivery.md) -- detailed webhook processing pipeline
- [Operator: dependency caching](../operator/dependency-caching.md) -- configuration guide
- [Operator: monitoring & tracing](../operator/observability/monitoring.md) -- trace fields and Loki queries
- [Operator: event routing & generic webhooks](../operator/event-routing.md) -- generic source setup and trust management
- [SDK reference: output chaining](../user/sdk/core.md#output-chaining) -- user-facing output chaining API
