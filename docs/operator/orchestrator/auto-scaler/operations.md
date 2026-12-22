---
title: 'Auto-scaler: operations'
description: Running and observing the auto-scaler — label matching, multi-scaler layout, config reload, monitoring, troubleshooting
---

This page covers how the auto-scaler behaves at runtime and how to operate it. For the YAML fields you set, see [Common configuration](./common-config.md) and the per-backend pages.

## Deployment topology

The orchestrator's own deployment mode (running on bare metal vs running inside a container) is **orthogonal** to which scaler backend it can use. There is no code-level check that detects whether the orchestrator is containerised, and nothing restricts the backend list based on it. What each backend needs is **host-level access to the resources it provisions**, regardless of how the orchestrator process is packaged.

So a containerised orchestrator (e.g., the customer-deployable `quay.io/kici-dev/kici-orchestrator` image under Podman or Docker) can drive any of the three local-compute backends — but only if its container is granted the access that backend requires. A default, unprivileged container does **not** have that access; you must pass it through explicitly. The [`event`](../event-scaler.md) backend runs no local compute, so it needs no host passthrough at all and is absent from the table below.

| Backend     | What it provisions   | What a containerised orchestrator must be granted                                                                                                                                                                                                                                                                                     |
| ----------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container   | sibling containers   | The container runtime socket bind-mounted in (`/var/run/docker.sock` or the Podman socket), or a remote daemon via `host: tcp://…`. This is the common, supported deployment.                                                                                                                                                         |
| Bare-metal  | host child processes | The agent binary must be reachable on a mounted host path (e.g. `--volume /opt/kici:/opt/kici`), with `binaryPath` pointing at the mounted location. Spawned agents then inherit the container's namespaces — they do **not** land on the host unless the container shares the host PID/network namespaces.                           |
| Firecracker | KVM microVMs         | `--device /dev/kvm`, `--device /dev/net/tun`, a writable mount for `chrootBaseDir` (default `/srv/jailer`), and the capability to run `ip` / `chown` (either as root inside the container or via `requireSudo: true` with passwordless `sudo`). In practice this means `--privileged` or a carefully curated capability + device set. |

Practical guidance:

- **Container backend in a container** is the standard customer deployment and needs only the socket (or a remote `host`).
- **Bare-metal backend in a container** is unusual. Because child processes inherit the orchestrator container's filesystem and namespaces, "bare-metal" agents launched from inside a container are container-local processes, not host processes — which defeats the usual reason to pick bare-metal (host hardware / GPU access). If you need agents on the host, run the orchestrator on the host.
- **Firecracker backend in a container** is technically possible but operationally fragile: nested KVM access, TAP device management, and jailer chroot all want host-level privileges. The supported and documented path is to run a Firecracker-backed orchestrator **on the bare-metal host** — see the [Firecracker host setup](../firecracker/host-setup.md), whose prerequisites assume the orchestrator process has direct `/dev/kvm` and networking access.

The bottom line: the answer is "yes, with the right passthrough," but only the container backend is a natural fit for a containerised orchestrator. For bare-metal and Firecracker, run the orchestrator on the host.

## Multi-scaler setup

For complex deployments, split scaler definitions across multiple files using the `scalers.d/` directory pattern (inspired by Linux daemon conventions like `conf.d/`).

### Directory structure

```
/etc/kici/
  scalers.yaml          # Main config (version, globalMaxAgents, defaults)
  scalers.d/
    container-linux.yaml # Container scaler for Linux agents
    gpu-machines.yaml    # Bare-metal scaler for GPU machines
```

### Main config

The main config provides version, global settings, and optionally its own scalers:

```yaml
# /etc/kici/scalers.yaml
version: 1
globalMaxAgents: 50
defaults:
  resources:
    limits:
      memory: '2g'
      cpus: 2
```

### Additional scaler files

Files in `scalers.d/` contain only `scalers` arrays. They are loaded alphabetically and merged into the main config:

```yaml
# /etc/kici/scalers.d/container-linux.yaml
scalers:
  - name: container-linux
    type: container
    maxAgents: 20
    labelSets:
      - labels: ['linux', 'container']
        image: 'ghcr.io/myorg/kici-agent:<version>'
```

```yaml
# /etc/kici/scalers.d/gpu-machines.yaml
scalers:
  - name: gpu-machines
    type: bare-metal
    maxAgents: 3
    labelSets:
      - labels: ['linux', 'gpu', 'cuda']
        binaryPath: '/opt/kici/kici-agent'
```

### Label-set overlap detection

At startup, the scaler validates that no label set appears in more than one scaler backend across all files. If an overlap is detected, the orchestrator logs `Scaler config has label-set overlaps` with each pair of scalers, and exits. A config reload rejects the file instead, and prints one line for each overlap:

```
error: Label set [container,linux] overlaps between scalers "container-team-a" and "container-team-b"
```

Overlapping label sets within the same scaler are allowed (the first match is used). Only cross-scaler overlaps are rejected.

## Label matching

Labels use **subset matching semantics** -- a job's `runsOn` labels must all be present in the scaler's label set, but the scaler can have additional labels. This is consistent with peer routing in cluster mode. Label sets are normalized (sorted alphabetically, deduplicated, lowercased) before comparison. When multiple backends match, the one with the smallest label set wins (most specific match).

### Auto-injected labels

Every spawned agent ends up with a set of internal labels added automatically. Some are injected by the scaler backend via the `KICI_LABELS` environment variable when the agent is spawned; others are added by the agent itself at registration time based on its own environment. The final label set (as seen by the orchestrator after registration) includes:

- **`kici:os:<platform>`** -- Host OS (e.g., `kici:os:linux`). Added by the agent at registration from its own `os.platform()`. macOS reports both `kici:os:macos` and `kici:os:darwin`, and Windows reports both `kici:os:windows` and `kici:os:win32`. For matching, a scaler entry that declares `platform` uses the declared OS and architecture. Without `platform`, a bare-metal entry uses the orchestrator host's OS and architecture. Every other backend uses `linux` and the host's architecture.
- **`kici:arch:<arch>`** -- CPU architecture (e.g., `kici:arch:x64`, `kici:arch:arm64`). Added by the agent at registration from `os.arch()`. An x64 agent reports both `kici:arch:x64` and `kici:arch:amd64`.
- **`kici:agent:<backend-type>`** -- Backend type (e.g., `kici:agent:container`, `kici:agent:bare-metal`, `kici:agent:firecracker`, `kici:agent:event`). Injected by the scaler into `KICI_LABELS`.
- **`kici:scaler:<scaler-name>`** -- Scaler entry name (e.g., `kici:scaler:linux-containers`). Injected by the scaler into `KICI_LABELS`.
- **`kici:host:<hostname>`** -- Hostname of the machine running the agent (e.g., `kici:host:host-1`). Added by the agent at registration from `os.hostname()`. Useful for routing jobs to already-registered agents, but not usable as a scaling target (the scaler cannot predict the hostname of agents it has not yet spawned).
- **`kici:runtime:<runtime>`** -- A container runtime the agent can use (`kici:runtime:docker`, `kici:runtime:podman`). Added by the agent at registration. Like the hostname, the scaler cannot predict it, so it is not a scaling target.
- **`kici:role:<role>`** -- One label per active role (e.g., `kici:role:builder`, `kici:role:init-runner`). Injected by the scaler into `KICI_LABELS`. By default (when `roles` is not set), all known role labels are injected. When `roles` is an empty array `[]`, no role labels are injected. When specific roles are listed, only those role labels are injected.

These labels use the reserved `kici:` prefix namespace. You do not need to include them in your `labelSets` configuration -- they are added automatically. However, you can reference them in job `runsOn` arrays to target specific backend types or scaler entries (e.g., `runsOn: ['linux', 'kici:agent:firecracker']`).

### Matching rules

- A job with `runsOn: ["linux", "container"]` matches a label set `["container", "linux"]` (order does not matter).
- A job with `runsOn: ["linux"]` matches `["linux", "container"]` (job labels are a subset of the scaler's labels).
- A job with `runsOn: ["linux", "container", "node20"]` does **NOT** match `["linux", "container"]` (job requires labels the scaler does not have).
- Labels are case-insensitive: `["Linux"]` matches `["linux"]`. This holds at every step — backend selection, the `mandatoryLabels` gate, and the match against a spawned agent's own labels.

**Labels are stored and displayed lowercase.** The orchestrator folds every label it receives, from the scaler config and from a registering agent alike. A pool declaring `["Docker"]` registers its agents with `docker`, and that is the form `kici-admin agent list`, the dashboard, and `ctx.kici.inventory[…].labels` report. Hostnames fold the same way, so `kici:host:Build-Box-01` is stored and shown as `kici:host:build-box-01`. Agent IDs never fold.

### Examples

| Job `runsOn`                       | Scaler Label Set                    | Match? |
| ---------------------------------- | ----------------------------------- | ------ |
| `["linux", "container"]`           | `["container", "linux"]`            | Yes    |
| `["linux"]`                        | `["linux", "container"]`            | Yes    |
| `["linux", "container", "node20"]` | `["linux", "container"]`            | No     |
| `["linux", "container"]`           | `["linux", "container"]`            | Yes    |
| `["gpu", "cuda"]`                  | `["cuda", "gpu"]`                   | Yes    |
| `["macos"]`                        | `["macos", "darwin", "bare-metal"]` | Yes    |

### What happens when no match is found

If a job's labels do not match any scaler's label sets **and** no static agent with matching labels is connected, the job is queued locally as a fallback (with `queued-no-backend` status). Meanwhile the cluster coordinator attempts peer rerouting. The queued job is registered on the run, so the run cannot finish without it.

If a peer accepts the job, the local fallback entry is cancelled and the peer runs it. If no peer can handle the labels, or the deployment has no cluster peers at all, the job stays queued. It waits until an agent that satisfies its labels appears, the unroutable grace window passes, or the queue window expires. A scaler pool sitting at zero can still scale up and drain it.

Two verdicts end the wait:

- A label set that **neither** a connected agent **nor** a scaler backend can serve settles the job [`unroutable`](../../../architecture/execution/state-machine.md). Its error message names the unsatisfied `runsOn` selectors, and the run **fails** — a job that could never be routed does not report success. The reason appears on the queued job at once. The job fails when it stays unmatched for the whole grace window, 2 minutes by default. Set the window with [`--unroutable-grace-ms`](../cluster-settings.md); at `0` the job waits for the queue window instead. For a `container:` job, a connected agent serves the labels only when it can start the container; when none can, the message names the selectors and says that no matching agent reports a container runtime. An agent started inside one job's image serves no other job; when the only matching agents are such agents, the message says so.
- Anything else still queued when the queue window expires — including a job whose agent spawn was attempted and recorded a provisioning error — settles `timed_out_stale`. A failed spawn proves the labels did route, so the provisioning error is the real cause to investigate.

An init job settles the same way. The orchestrator dispatches an init job before a job with a dynamic field, such as an `env` function, to evaluate that field. The init job routes to `kici:role:init-runner` plus the `kici:os:*` and `kici:arch:*` labels of the job's platform. When the init job settles, the job that waits on it fails with the init job's message, and the run fails.

## Config reload

Edit `scalers.yaml`, then apply it without a restart:

```bash
kici-admin scaler reload
```

The command reloads the scaler config on the orchestrator it points at and on every orchestrator that one is connected to: the other coordinators, and the workers connected to it. Each orchestrator reads its own `scalers.yaml` and applies it completely or not at all. The command prints one block per orchestrator: the one it points at first, then its peers by instance id:

```text
coord-a (coordinator): applied
  updated: linux-containers
  unchanged: 2
coord-c (coordinator): rejected
  error: Label set [linux] overlaps between scalers "linux-containers" and "linux-extra"
worker-b (worker): applied
  unchanged: 1
```

Each orchestrator reports one outcome:

- `applied` -- the file applied. The block names the scalers added, updated, retired or resurrected, the changed global limits, and a count of the unchanged scalers.
- `rejected` -- the file did not load or did not validate, or an added scaler did not build. Nothing changed on that orchestrator, and the errors name the problems.
- `not-configured` -- the orchestrator runs without a scaler config.
- `unreachable` -- the orchestrator is not connected, or it did not answer in time. A worker that moved to another coordinator shows here too; that coordinator reaches it. A peer that left the cluster for good stays in this list until you remove it with `kici-admin peer forget`.

The command exits `1` when an orchestrator rejected its file or was unreachable, and `0` otherwise.

| Flag                  | Effect                                                       |
| --------------------- | ------------------------------------------------------------ |
| `--single`            | Reload only the orchestrator the command points at.          |
| `--timeout <seconds>` | How long to wait for each peer to answer. The default is 60. |
| `--json`              | Print the response as JSON.                                  |

A worker that is connected only to another coordinator is not reached. Point the command at that coordinator, or at each coordinator in turn.

The command needs an admin token with the `scaler.manage` permission (owner or admin) that no routing key restricts. Each reload writes a `scaler.reload` row to the [access log](../../security/audit-log.md).

### Reload with a signal

`SIGHUP` runs the same reload on the one orchestrator that receives it. On a coordinator it also reloads the orchestrator config. A worker reloads its scaler config. Send the signal to the orchestrator process only:

```bash
# A service that kici-admin orchestrator install created (here a user service)
systemctl --user kill --kill-whom=main -s HUP kici-orchestrator

# Docker Compose
docker compose kill -s HUP orchestrator
```

Keep `--kill-whom=main`: without it, `systemctl kill` signals every process in the service, and the agents a bare-metal scaler started there stop on the signal. Use `systemctl kill` without `--user` for a system service, and the service name you gave `--name` at install time. A signal reload reports its result only in the orchestrator log.

### Reload process

The reload runs in four stages. It applies completely, or not at all:

1. **Plan** -- Compares the new config against the running backends: which scalers are new, unchanged, removed, or changed type.
2. **Validate** -- Checks label-set overlaps across scalers, rejects a scaler whose backend type changed, and asks each existing backend to validate its new label sets (for example, container checks that all label sets have `image` fields). Any error rejects the reload.
3. **Build** -- Constructs a backend for each newly added scaler. If a backend fails to construct, everything built so far is torn down and the reload is rejected.
4. **Commit** -- Applies the new configuration in one step.

On rejection the current configuration keeps serving. `kici-admin scaler reload` prints the errors, and the orchestrator log names them too.

### What changes on reload

- Global max agents limit and the orchestrator-wide resource cap
- **Adding a scaler** -- a backend is constructed and starts serving its label sets, with no restart
- **Removing a scaler** -- the scaler stops accepting new work immediately (see [Removing a scaler](#removing-a-scaler))
- Per-scaler label sets and their properties (image, resources, env)
- Per-scaler `maxAgents` (population cap) and `maxConcurrentSpawns` (provisioning-rate throttle)
- Per-scaler `orchestratorUrl` (URL for spawned agents to connect back to)
- Per-scaler `resourceCap`, `machinePool`, `mandatoryLabels` and `platform`
- The top-level `defaults.resources`
- Newly declared machine pools, and a changed cap on an existing pool
- The event scaler's `provisioningTargets`, `claimTtlSeconds` and `agentTokenTtlSeconds`
- Warm pool sizes and timeouts, including turning a warm pool off

### Removing a scaler

Deleting a scaler from the config retires it gracefully:

- it stops accepting new work as soon as the reload commits;
- its idle warm-pool agents are destroyed immediately;
- agents already running a job keep running until that job finishes;
- once its last agent is gone, the backend is torn down and the scaler disappears from `kici-admin diagnose`.

While it drains, its `scaler:<name>` row in `kici-admin diagnose` reports it as retiring with its remaining agent count. A reload never kills a running job.

### What does NOT change on reload

- **Backend types.** Changing a scaler's `type` (for example, container to bare-metal) is rejected with `scaler "<name>": backend type cannot change from container to bare-metal on reload; restart the orchestrator to apply`. Restart the orchestrator to apply a type change.
- **Backend connection and host fields of an existing scaler.** The backend reads these fields once, when it is built. A reload accepts a change to one of them and can list the scaler as `updated`, but the running backend keeps the old value. Restart the orchestrator to apply it:
  - Container: `host`, `socketPath`, `runtime`, `extraHosts` and `networkIsolation`.
  - Bare-metal: `enforceCgroups`, `extraHosts` and `requireSudo`.
  - Firecracker: `firecrackerPath`, `jailerPath`, `kernelPath`, `chrootBaseDir`, `uid`, `gid`, `vcpuCount`, `memSizeMib`, `extraHosts` and `requireSudo` at the scaler level, and the top-level `firecracker:` network block.
- **`roles` of an existing container, bare-metal or Firecracker scaler.** Job matching uses the new value at once, but new agents still register with the old role labels. Restart the orchestrator after you change `roles`.
- **`KICI_AGENT_ENV_` process environment.** The orchestrator does not re-read its own environment. Restart it to pick up new values.
- **Running agents.** Config changes apply to new spawns.

## Monitoring

The scaler exposes Prometheus metrics with the `kici_orch_scaler_` prefix, available on the orchestrator's `/metrics` endpoint. The table below covers the metrics every backend shares; the `event` backend adds its own (`kici_orch_scaler_scale_up_emitted_total`, `kici_orch_scaler_scale_down_emitted_total`, `kici_orch_scaler_external_provisioning_active`, `kici_orch_scaler_external_provision_timeout_total`, `kici_orch_scaler_reap_unseen_provisions`, `kici_orch_scaler_reap_blocked`), and the event router counts its unmatched scaling events in `kici_orch_event_unmatched_total`; both are documented on the [Event scaler](../event-scaler.md#metrics) page.

### Metrics reference

| Metric                                            | Type    | Labels                                | Description                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | ------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kici_orch_scaler_config_reloads_total`           | Counter | `result`                              | Config reload attempts (`attempted`, `success`, `failed`)                                                                                                                                                                                                                                                |
| `kici_orch_scaler_cpus_used`                      | Gauge   | `scaler`, `scalerType`, `machinePool` | Current CPU reservations summed by scaler / pool. `scaler="__global__"` is the orchestrator-wide total; pool rows reflect the ledger. `scalerType` is the backend type (`container`, `bare-metal`, `firecracker`, `event`), or `__global__` on the total row                                             |
| `kici_orch_scaler_memory_bytes_used`              | Gauge   | `scaler`, `scalerType`, `machinePool` | Current memory reservations (bytes) summed by scaler / pool. Same label semantics as `kici_orch_scaler_cpus_used`                                                                                                                                                                                        |
| `kici_orch_scaler_spawn_refusals_total`           | Gauge   | _(none)_                              | Cumulative count of spawn requests refused by a cap (`maxAgents`, `globalMaxAgents`, `resourceCap`, `globalResourceCap`, `machinePool`). For an `event` scaler `maxAgents` is counted across the whole cluster                                                                                           |
| `kici_orch_scaler_cap_lock_failures_total`        | Counter | `reason`                              | Event-scaler cluster-wide cap checks that failed, refusing the spawn without evaluating the cap. `reason` is `contended` (the lock was still held when the wait budget expired — the database is healthy) or `unreachable` (the cap could not be evaluated at all). Not a capacity signal                |
| `kici_orch_scaler_spawn_failures_total`           | Counter | `backend`, `bound`                    | Spawn failures where the backend accepted the request but the agent never came up (missing binary, unpullable image, boot failure). `bound` is `true` for a job-bound spawn, `false` for a warm-pool spawn                                                                                               |
| `kici_orch_scaler_adoption_lookup_failures_total` | Counter | _(none)_                              | Spawn-record adoption lookups that failed with a store error, so a registering agent could not be classified as scaler-managed or static. A scaler-spawned agent is refused rather than mis-registered as static, so it reconnects; a rising rate points at the orchestrator database, not at the scaler |
| `kici_orch_scaler_redispatch_total`               | Counter | `trigger`                             | Pending at-capacity jobs re-offered to the scaler when capacity freed. `trigger` is `hook` (near-zero-latency capacity-freed callback) or `sweep` (leader-gated backstop). See [At-capacity queueing and re-dispatch](./common-config.md#at-capacity-queueing-and-re-dispatch)                           |
| `kici_orch_scaler_warm_pool_target`               | Gauge   | `scaler`, `labelSet`                  | Agents the warm pool keeps ready for that label set (`warmPool.size`)                                                                                                                                                                                                                                    |
| `kici_orch_scaler_warm_pool_ready`                | Gauge   | `scaler`, `labelSet`                  | Agents that can serve a job for that label set now — the same query the dispatcher makes                                                                                                                                                                                                                 |
| `kici_orch_scaler_warm_pool_in_flight`            | Gauge   | `scaler`, `labelSet`                  | Warm-pool spawns started but not yet registered. A gap between target and ready that these cover is filling, not failing                                                                                                                                                                                 |
| `kici_orch_scaler_warm_pool_spawns_total`         | Counter | `scaler`                              | Warm-pool spawns started                                                                                                                                                                                                                                                                                 |
| `kici_orch_scaler_warm_pool_reaped_total`         | Counter | `scaler`                              | Warm-pool agents destroyed as surplus: above the target and past `idleTimeoutSeconds`, or above a target a config reload lowered                                                                                                                                                                         |

### Suggested alert rules

```yaml
# Config reload failures
- alert: KiCIScalerConfigReloadFailed
  expr: increase(kici_orch_scaler_config_reloads_total{result="failed"}[1h]) > 0
  for: 0m
  labels:
    severity: warning
  annotations:
    summary: 'Scaler config reload failed'
```

## Troubleshooting

Backend-specific troubleshooting lives on each backend page: [Container](./container.md#troubleshooting), [Bare-metal](./bare-metal.md), [Firecracker](./firecracker.md).

### Label mismatch

**Symptom:** Jobs stay queued and never start. After the unroutable grace window (2 minutes by default), each job settles `unroutable`, and its error names the unsatisfied `runsOn` selectors. "What happens when no match is found" above describes the full sequence.

**Cause:** Job `runsOn` labels are not a subset of any scaler label set.

**Solution:** Check your workflow's `runsOn` labels against the scaler config. Remember: all job labels must be present in the scaler's label set (subset matching). Matching normalizes labels (sorted, deduplicated, lowercased) before comparison, so a difference in case is never the cause.

```bash
# Check what label sets are configured
grep -A2 "labels:" /etc/kici/scalers.yaml

# The labels an agent actually registered with
kici-admin agent list
```

### Config reload rejected

**Symptom:** `kici-admin scaler reload` reports `rejected` for an orchestrator and exits `1`. After a `SIGHUP`, the config does not change and the log shows `Config reload validation failed, keeping current config` (or `Scaler config reload error` for a file that does not load).

**Cause:** The new config has validation errors (label-set overlap, missing required fields, invalid values).

**Solution:** Read the errors the command prints, or the log line. Fix the config and reload again. The current config remains active during failed reloads.

### A removed scaler still appears in status

**Symptom:** A scaler deleted from the config still has a `scaler:<name>` row in `kici-admin diagnose`, marked retiring.

**Cause:** It still has agents running a job. A reload never kills running work, so the backend stays until its last agent finishes.

**Solution:** Wait for the running jobs to finish -- the scaler disappears on its own. To stop the work immediately, cancel the runs that use those agents, or drain the orchestrator with `kici admin drain-worker`.

### A scaled agent reconnects in a loop after an orchestrator restart

**Symptom:** After the orchestrator restarts, one agent connects and is disconnected again, first every few seconds and then about once a minute as its retry backoff grows. Orchestrator logs show `scaler: no spawn record for a scaler-managed agent; refusing registration`, and the agent sees the close reason `Scaler state unavailable`.

**Cause:** The agent was started by a scaler, but the orchestrator has no spawn record for it any more. Without that record the orchestrator cannot know which mandatory labels gate the agent. Registering it would let a job that does not ask for those labels run on it -- for example, a Linux job on a Windows host. The orchestrator refuses instead.

**Solution:** Usually the orchestrator ends the loop itself. The agent is reclaimed on the refusal: a container backend removes the container by its `kici-agent-id` label, and a Firecracker backend kills the VM, releases its IP, and deletes its jailer directory. Both need the compute to be on the host that refused the agent. In a cluster behind a shared endpoint, the agent can reach an orchestrator that did not start it. That orchestrator holds none of the host state, so it reclaims nothing. The loop then ends on the first reconnect that reaches the orchestrator whose host holds the agent. A bare-metal agent that runs in a container is reclaimed the same way: the orchestrator removes the container by its agent label. A bare-metal agent that runs as a plain process stays. The backend keeps no on-disk record of that process, so nothing finds it after a restart -- stop it by hand. The agent receives no work while it loops, so jobs are unaffected -- a new agent is scaled up for them as normal.

## Example configurations

These examples combine multiple scaler backends. For single-backend examples, see the [Container](./container.md#examples), [Bare-metal](./bare-metal.md#example), and [Firecracker](./firecracker.md#configuration) pages.

### Mixed: container + bare-metal GPU

```yaml
# Container for standard workloads, bare-metal for GPU workloads
version: 1
globalMaxAgents: 25

defaults:
  resources:
    limits:
      memory: '2g'
      cpus: 2

scalers:
  - name: container-standard
    type: container
    maxAgents: 20
    labelSets:
      - labels: ['linux', 'container']
        image: 'ghcr.io/myorg/kici-agent:<version>'
      - labels: ['linux', 'container', 'node20']
        image: 'ghcr.io/myorg/kici-agent-node20:latest'
        resources:
          limits:
            memory: '4g'
            cpus: 4

  - name: gpu-machines
    type: bare-metal
    maxAgents: 3
    labelSets:
      - labels: ['linux', 'gpu', 'cuda']
        binaryPath: '/opt/kici/kici-agent'
        resources:
          limits:
            memory: '16g'
            cpus: 8
```

### Production: multi-scaler with warm pools

Using `scalers.d/` directory for team-managed configs:

```yaml
# /etc/kici/scalers.yaml
version: 1
globalMaxAgents: 100

defaults:
  resources:
    limits:
      memory: '2g'
      cpus: 2
```

```yaml
# /etc/kici/scalers.d/container-standard.yaml
scalers:
  - name: container-standard
    type: container
    maxAgents: 40
    warmPool:
      enabled: true
      size: 5
      idleTimeoutSeconds: 300
    labelSets:
      - labels: ['linux', 'container']
        image: 'ghcr.io/myorg/kici-agent:<version>'
      - labels: ['linux', 'container', 'node20']
        image: 'ghcr.io/myorg/kici-agent-node20:latest'
        resources:
          limits:
            memory: '4g'
            cpus: 4
```

```yaml
# /etc/kici/scalers.d/container-heavy.yaml
scalers:
  - name: container-heavy
    type: container
    maxAgents: 10
    warmPool:
      enabled: true
      size: 2
      idleTimeoutSeconds: 600
    labelSets:
      - labels: ['linux', 'heavy']
        image: 'ghcr.io/myorg/kici-agent-heavy:latest'
        resources:
          limits:
            memory: '8g'
            cpus: 8
        containerSocket: true # WARNING: See security section
```

```yaml
# /etc/kici/scalers.d/gpu-machines.yaml
scalers:
  - name: gpu-machines
    type: bare-metal
    maxAgents: 5
    labelSets:
      - labels: ['linux', 'gpu', 'cuda']
        binaryPath: '/opt/kici/kici-agent'
        resources:
          limits:
            memory: '32g'
            cpus: 16
```
