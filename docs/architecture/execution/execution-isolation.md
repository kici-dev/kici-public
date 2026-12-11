---
title: Execution isolation architecture
description: How the agent separates customer workflow code from agent-internal resources via the sandbox boundary
---

Deep-dive on the agent-code isolation model: how KiCI separates customer workflow code from agent-internal resources.

## Problem

In earlier KiCI versions, the agent executed customer workflow steps **in-process** using `eval()` or dynamic import within the agent's own V8 isolate. This created critical security issues:

- **Environment access** -- Customer code could read `process.env`, exposing `KICI_ORCHESTRATOR_URL`, `KICI_DATABASE_URL`, `KICI_PLATFORM_TOKEN`, `WEBHOOK_SECRET`, and other agent credentials
- **Filesystem access** -- Customer code could read agent configuration files, TLS certificates, and other sensitive host files
- **Network access** -- Customer code could connect to internal services (orchestrator WebSocket, database, MMDS metadata endpoint)
- **Process interference** -- Customer code could call `process.exit()`, modify global state, or interfere with the agent's event loop

## Solution

The agent now delegates all customer code execution to an **ExecutionSandbox** -- a separate process (or container) that receives only explicitly allowed data.

### Core components

1. **ExecutionSandbox interface** (`types.ts`) -- Lifecycle contract: `setup -> executeJob -> teardown` with `abort` available at any time
2. **Workflow Runner** (`workflow-runner.ts`) -- Standalone Node.js entry point that runs inside the sandbox. Handles git clone, dependency install, compile, and step execution
3. **IPC Protocol** (`ipc-protocol.ts`) -- Typed message protocol between agent and runner
4. **Environment Sanitizer** (`env-sanitizer.ts`) -- Allowlist-based environment variable filtering

### Architecture diagram

```
Agent Process                         Sandbox (child process / container / VM)
+----------------------------+       +----------------------------------+
|                            |       |                                  |
|  JobRunner                 |       |  WorkflowRunner                  |
|    |                       |       |    |                             |
|    +-- detectExecutionMode |       |    +-- git clone                 |
|    |                       |       |    |                             |
|    +-- createSandbox()     |       |    +-- dep restore (tarball or  |
|    |     |                 |       |    |      inline npm ci)         |
|    |     +-- setup()       |       |    +-- register TS loader hook  |
|    |     |                 |  IPC  |    |                             |
|    |     +-- executeJob() -------->|    +-- import workflow .ts       |
|    |     |                 |       |    |                             |
|    |     |  onStepStatus <---------|    +-- evaluate rules            |
|    |     |  onLogLine    <---------|    |                             |
|    |     |                 |       |    +-- execute steps             |
|    |     +-- teardown()    |       |    |     |                       |
|    |                       |       |    |     +-- step.run(ctx)       |
|    +-- forward to          |       |    |     |   (native zx $)      |
|        orchestrator WS     |       |    |     +-- stream logs         |
|                            |       |    |                             |
+----------------------------+       +----------------------------------+
     Sanitized env only                    No KICI_*, KICI_DATABASE_URL,
     (allowlist + user env)               KICI_PLATFORM_TOKEN, WEBHOOK_SECRET
                                          Secrets via IPC, not env
```

## IPC protocol

The runner and agent communicate via a typed message protocol with two transport modes:

### Message types

**Runner to Agent (RunnerToAgentMessage):**

| Type                 | Fields                                                                        | Description                                   |
| -------------------- | ----------------------------------------------------------------------------- | --------------------------------------------- |
| `ready`              | --                                                                            | Runner initialized, ready for execute command |
| `step.start`         | stepIndex, stepName, step_type?                                               | Step began executing                          |
| `step.complete`      | stepIndex, status, durationMs, error?, outputs?, step_type?, secretsAccessed? | Step finished                                 |
| `log.line`           | stepIndex, line                                                               | Single log line from step                     |
| `job.complete`       | status, stepResults[], error?, outputs?, secretOutputs?                       | All steps done, final results                 |
| `event.emit`         | requestId, eventName, payload, target?                                        | Request to emit a custom event from a step    |
| `concurrency.report` | group                                                                         | Report evaluated concurrency group key        |

**Agent to Runner (AgentToRunnerMessage):**

| Type                  | Fields                         | Description                                   |
| --------------------- | ------------------------------ | --------------------------------------------- |
| `execute`             | request: JobExecutionRequest   | Start job execution                           |
| `abort`               | force?                         | Cancel the running job (force skips hooks)    |
| `event.emit.response` | requestId, deliveryId?, error? | Confirm or reject a custom event emit request |
| `concurrency.ack`     | action, reason?                | Concurrency gate result (proceed/wait/cancel) |

### Dual transport mode

The protocol supports two transport mechanisms, selected at runner startup:

**Fork IPC** (bare-metal and Firecracker backends):

- Uses Node.js IPC channel via `child_process.fork()`
- Messages sent with `process.send()` and received via `process.on('message')`
- Binary-efficient, no serialization overhead
- The runner detects fork mode via `typeof process.send === 'function'`

**Stdio JSON-lines** (container backend):

- Uses stdin/stdout via `docker exec`
- Each message is a single JSON object terminated by a newline
- Agent sends execute request on stdin, runner writes messages on stdout
- `zx $.verbose=false` and `$.quiet=false` suppress command echoing while allowing output to flow to stdout/stderr for step output capture

### Lifecycle sequence

```
Agent                          Runner
  |                              |
  |-- fork/exec ---------------→|
  |                              |-- initialize
  |                              |-- detect IPC mode
  |←--- ready -------------------|
  |---- execute {request} -----→|
  |                              |-- restore .kici/ source (tarball)
  |                              |-- restore deps (tarball or npm ci)
  |                              |-- register TS loader hook
  |                              |-- import workflow .ts
  |                              |-- verify contentHash (drift guard)
  |                              |-- evaluate rules
  |                              |
  |                              |-- for each step:
  |←--- step.start --------------|
  |←--- log.line ----------------|  (many)
  |←--- log.line ----------------|
  |←--- step.complete ----------|
  |                              |
  |←--- job.complete ------------|
  |                              |-- exit(0)
```

### Abort sequence

```
Agent                          Runner
  |                              |
  |---- abort ----------------→|  (IPC message, force: false)
  |---- SIGTERM --------------→|  (sent with the abort; not under bwrap or on Windows)
  |                              |-- stop the step, run cancel hooks, shut down
  |   ... grace period ...       |  (job gracePeriod, capped at 30s; default 30s)
  |---- SIGKILL --------------→|  (if still running)
```

Under bwrap the spawned child is `bwrap` itself. SIGTERM would kill it, and `--die-with-parent` would then SIGKILL the runner before its hooks run, so the agent sends only the `abort` message. On Windows `kill('SIGTERM')` is a hard kill, so the agent sends only the `abort` message there too. A repeated graceful cancel keeps the running grace period.

A forced cancel (`job.cancel` with `force: true`) skips the grace period: the agent sends `abort` with `force: true` and SIGKILL at once, and no hook runs. A runner that leads its own process group has the whole group killed, so a daemon a step started in the background dies with it.

## Environment sanitization

Environment sanitization operates at two tiers:

1. **Orchestrator tier** -- The orchestrator sanitizes the environment when spawning agent processes (bare-metal and container backends). This prevents orchestrator secrets (KICI_DATABASE_URL, GITHUB_PRIVATE_KEY, S3 credentials) from reaching agents.
2. **Agent tier** -- The agent sanitizes the environment when spawning sandbox processes (customer code). This prevents agent credentials (KICI_ORCHESTRATOR_URL, KICI_AGENT_ID) from reaching customer code.

### Shared constants (single source of truth)

Environment allowlist constants are defined in `@kici-dev/engine` (`packages/engine/src/env/environment-allowlist.ts`) and imported by both the orchestrator and agent:

- **`ALLOWED_SYSTEM_VARS`** -- System variables safe to pass downstream (PATH, HOME, USER, etc.)
- **`AGENT_REQUIRED_KICI_VARS`** -- KICI variables the agent needs (set explicitly, not copied from process.env)
- **`KICI_AGENT_ENV_PREFIX`** -- The `KICI_AGENT_ENV_` prefix constant for operator-controlled forwarding
- **`SANDBOX_DEFAULT_VARS`** -- Defaults the agent adds to every sandbox (`FORCE_COLOR=1`)
- **`TRUSTED_ENV_SCRUB_EXACT`** / **`buildTrustedPassthroughEnv()`** -- The scrub-list and passthrough builder for the trusted-env profile (see [Trusted-env profile](#trusted-env-profile))

This eliminates duplication between tiers and prevents drift.

### Allowlist approach

The environment sanitizer uses an explicit **allowlist** -- only named system variables pass through. This is the inverse of a blocklist: adding new variables to the host will never accidentally leak them.

The allowlist (`ALLOWED_SYSTEM_VARS`) contains:

```typescript
export const ALLOWED_SYSTEM_VARS = [
  'PATH', // Command execution
  'HOME', // User home directory
  'USER', // Current user
  'SHELL', // User shell
  'LANG', // Locale
  'LC_ALL', // Locale override
  'TERM', // Terminal type
  'TMPDIR', // Temp directory
  'NODE_PATH', // Node module resolution
  'TZ', // Timezone
  // Windows system variables: command resolution, temp and profile directories
  'PATHEXT',
  'SystemRoot',
  'windir',
  'COMSPEC',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  ...TLS_TRUST_PATH_VARS, // GIT_SSL_CAINFO, GIT_SSL_CAPATH, SSL_CERT_FILE, SSL_CERT_DIR, NODE_EXTRA_CA_CERTS
] as const;
```

The TLS trust variables (`TLS_TRUST_PATH_VARS`) name paths on the agent host. A sandbox with its own filesystem mounts each path read-only under `/run/kici/trust/<n>/<name>` and rewrites the variable to that mount: the container sandbox as a bind mount, bubblewrap as `--ro-bind <source> <target>` (`host-trust-paths.ts`). `<name>` is the resolved path's last component, or a fixed name when that is empty, `.` or `..`. The mount never covers the image's own trust store. The source is the host path with symbolic links resolved, and it must be a regular file (a directory other than `/` for `SSL_CERT_DIR` and `GIT_SSL_CAPATH`). Both sandboxes drop a variable with no usable path, so the image's own trust store stays in use. A value the job, source or org env sets is the job's own path and is passed unchanged, with no mount.

### Trusted-env profile

An operator can launch an agent with `KICI_TRUSTED_ENV=true`, for trusted fleet and host-configuration agents. The profile is set only at agent or scaler launch, never by a dispatch payload or a workflow. It replaces the system allowlist at both tiers:

- **Orchestrator tier (bare-metal backend):** when the matched label set carries `KICI_TRUSTED_ENV=true`, or the orchestrator host sets `KICI_AGENT_ENV_KICI_TRUSTED_ENV=true`, the backend forwards the orchestrator's ambient environment instead of the allowlist, and logs the decision at spawn time.
- **Agent tier:** `buildSanitizedEnv()` passes the agent's ambient environment to the step instead of the allowlist.

Both tiers remove the whole `KICI_*` namespace and `TRUSTED_ENV_SCRUB_EXACT` (`DATABASE_URL`, `PLATFORM_TOKEN`, `WEBHOOK_SECRET`, `GITHUB_PRIVATE_KEY`), so the agent's own KiCI identity never reaches a step. The profile is independent of `KICI_SANDBOX`. See [Agent execution security](../../operator/security/agent-security.md).

### KICI_AGENT_ENV\_ prefix forwarding

Operators can set `KICI_AGENT_ENV_`-prefixed variables on the orchestrator host. The orchestrator strips the prefix and passes the variable to spawned agents:

```
KICI_AGENT_ENV_HTTP_PROXY=http://proxy:3128  ->  HTTP_PROXY=http://proxy:3128
KICI_AGENT_ENV_NO_PROXY=localhost            ->  NO_PROXY=localhost
```

All three backends honor this mechanism with identical precedence rules; only the transport differs. Bare-metal merges into the spawned process's `env` map, container assembles a flat env array Docker/Podman feeds the container, and Firecracker writes the merged map per-key into MMDS under `meta-data/kici-env/`. The Firecracker backend also enforces a per-VM 32 KiB byte budget (defends Firecracker's ~51 KiB MMDS data store cap) and rejects keys that aren't POSIX-safe identifiers. Both filters fire warning logs and skip the offending var without aborting the spawn.

### Orchestrator-tier precedence (bare-metal backend)

The bare-metal backend constructs the agent's environment in four layers:

1. **System allowlist** (from orchestrator `process.env`) -- lowest precedence
2. **KICI_AGENT_ENV\_ forwarded** (prefix stripped from orchestrator `process.env`)
3. **Explicit KICI\_\* agent vars** (KICI_ORCHESTRATOR_URL, KICI_AGENT_ID, etc. -- set to known values)
4. **scalers.yaml `env:`** (label-set configuration) -- highest precedence

### Container-tier precedence

The container backend builds a flat environment array. Docker/Podman uses last-value-wins for duplicate keys:

1. **Explicit KICI\_\* agent vars** (KICI_ORCHESTRATOR_URL, etc.)
2. **KICI_AGENT_ENV\_ forwarded** (prefix stripped)
3. **scalers.yaml `env:`** -- last in array, highest precedence

### Firecracker-tier precedence

The Firecracker backend builds the merged env on the orchestrator and ships it to the VM via MMDS (system vars are kernel-provided inside the VM, not orchestrator-supplied):

1. **KICI_AGENT_ENV\_ forwarded** (prefix stripped from orchestrator `process.env`)
2. **scalers.yaml `env:`** (label-set configuration) -- highest precedence

The merged map is written to MMDS as a nested object under `meta-data/kici-env/<KEY>` (one MMDS key per env var, value stored verbatim). Inside the VM, the rootfs `/init` script lists the directory, `GET`s each value, and emits `export KEY='value'` lines into a sourceable temp file (POSIX single-quote escaping handles values with quotes). Two safety filters apply on the orchestrator side: keys must match `[A-Za-z_][A-Za-z0-9_]*` and the cumulative byte cost must stay under 32 KiB; otherwise the var is skipped with a `firecracker-backend` warning log.

### Agent-tier precedence (sandbox)

The agent's `buildSanitizedEnv()` constructs the sandbox environment using the 7-layer merge documented in [Contexts architecture](../contexts.md). The simplified view:

1. **System allowlist** (from agent `process.env`) -- lowest precedence
2. **User env** (from workflow config / orchestrator-provided) -- overrides system
3. **Job env** (from SDK env property) -- overrides user env

Secrets are NOT injected as environment variables. They flow through IPC and are accessed via `ctx.secrets.get()` and `ctx.secrets.has()`. Users can explicitly inject a secret into `process.env` by calling `ctx.secrets.expose('KEY')`, but this is opt-in.

This ensures:

- User vars can customize system defaults (e.g., custom PATH)
- Agent credentials are never included regardless of variable name
- Secrets never leak into environment variables unless explicitly exposed by user code

### What gets excluded

Under the default profile, any variable not in the allowlist is stripped, including:

- `KICI_ORCHESTRATOR_URL`, `KICI_AGENT_ID`, `KICI_LABELS` -- agent config
- `KICI_DATABASE_URL` -- database credentials
- `KICI_PLATFORM_TOKEN` -- Platform authentication
- `WEBHOOK_SECRET` -- webhook signature keys
- `AWS_*`, `DOCKER_*` -- infrastructure credentials (unless explicitly passed as user env)
- Any other variable present in the agent's environment

## Per-backend details

### Container backend (ContainerSandbox)

- Creates a disposable Docker/Podman container per job via `sleep infinity`
- Workflow runner bind-mounted read-only at `/opt/kici/workflow-runner.js` as a self-contained bundle (runtime dependencies inlined; a pure-JS TypeScript loader-hook bundle is mounted alongside at `/opt/kici/ts-loader-hook.js`)
- `/workspace` is a container-owned anonymous volume created fresh per job and owned by the container user (not a host bind), so writes work with all capabilities dropped under rootful runtimes
- IPC via the container runtime's exec API with demultiplexed stdin/stdout streams
- Container labels (`kici-sandbox`, `kici-job-id`) for orphan cleanup
- Optional `keepFailed` flag preserves containers for debugging
- Uses `buildRequest()` from `fork-runner.ts` for consistent dispatch-to-request mapping
- **Hardened by default:** all Linux capabilities dropped (`CapDrop: ALL`), `no-new-privileges`, pids/memory/CPU cgroup caps (default 512 / 2 GiB / 2 CPUs), and a private tmpfs at `/tmp`. Read-only rootfs and a non-root user are opt-in; the image's configured user is never silently rewritten. The `KICI_SANDBOX_HARDENED=false` rollback affordance reproduces the legacy unhardened posture. Tuned via the `KICI_SANDBOX_*` knobs (see the agent configuration reference and [Agent execution security](../../operator/security/agent-security.md))
- **Escape hatch is orchestrator-gated, never agent-side:** a job may request extra capabilities or host networking via its `sandbox` block, but the request is resolved at dispatch against a per-org allow-list the operator controls. A request outside the allow-list fails the run at dispatch with a reason naming the offending capability or knob -- never a silent downgrade. Grants are strictly additive, so a job with no `sandbox` request keeps the fully hardened default, and the agent applies only the grant the orchestrator resolved (it never reads the allow-list itself). See [Agent execution security](../../operator/security/agent-security.md)

### Bare-metal backend (BareMetalSandbox)

- Forks workflow runner via `child_process.fork()` with IPC channel
- Environment sanitized via `buildSanitizedEnv()` -- only allowlisted vars
- Optional bubblewrap (bwrap) wrapping:
  - `child_process.spawn('bwrap', [...args, node, runner])` with stdio IPC fd
  - Read-only system mounts, writable workspace at `/workspace`
  - Read-only binds, placed after the private `/tmp`, for a `file://` clone source and for the job's git credential directory (credential helper, its socket, SSH-key files for a write window)
  - PID and IPC namespace isolation (`--unshare-pid`, `--unshare-ipc`)
  - Network isolation via `--unshare-net` (loopback only, no external connectivity)
  - Die-with-parent and new-session for lifecycle safety
- Without bwrap: credential isolation only (full filesystem/network access)
- stderr captured (last 20 lines) for crash diagnostics

### Firecracker backend (FirecrackerSandbox)

- Thin defense-in-depth wrapper around the same fork mechanism
- VM provides real isolation (separate kernel, rootfs, network)
- Sandbox adds environment sanitization inside the VM
- Prevents customer code from accessing MMDS metadata endpoint
- VM lifecycle (start/stop) managed by scaler backend, not the sandbox
- `setup()` is a no-op (VM already running when agent starts)
- `teardown()` kills child process only (VM shutdown is scaler's job)

## Key design decisions

### One process per job

Each job gets exactly one sandbox process (or container). The runner handles the entire lifecycle: clone, install, compile, execute all steps. This avoids:

- Per-step process creation overhead
- State loss between steps (working directory, installed dependencies)
- Complex IPC multiplexing

### StepContext reconstruction (not serialization)

The `StepContext` object (which provides `$` from zx, `log`, `env`, `inputs`, `workflow`, `job`, `matrix`) is **reconstructed natively** inside the runner process, not serialized across the IPC boundary. This is critical because:

- zx's `$` cannot be serialized (it holds process references)
- The runner creates a fresh zx instance with `initZx()` and `$.verbose=false`
- Logger, env, and inputs are constructed from the execution request data
- Customer code gets a fully functional `StepContext` with native zx shell execution

### zx runs natively in the sandbox

zx (the shell execution library) runs inside the sandbox process, not in the agent. This means:

- Shell commands execute with the sanitized environment
- zx's `$` has no access to agent credentials
- Command echoing is suppressed: `$.verbose=false` and `$.quiet=false`
- Command output goes through `log.line` IPC messages back to the agent

### Sandbox types are self-contained

The sandbox type hierarchy (`ExecutionSandbox`, `JobExecutionOptions`, `JobExecutionResult`, `SandboxStepResult`) is independent from the agent's older `StepResult` types. This ensures:

- Clean separation of concerns
- No accidental coupling between sandbox and agent internals
- The sandbox module can evolve independently

### Two children, and no in-process route

Customer-authored code runs in one of two child processes. The agent process
itself never loads a workflow module.

- **The step runner** (`workflow-runner.js`) is the only execution path for
  customer **step** code. It runs under the selected backend — container,
  bare-metal (optionally bubblewrap), or Firecracker — and its IPC surface
  carries the job's relays: `event.emit`, the agent API, the user cache,
  provenance, artifacts, git write grants, and step approvals.
- **The eval child** (`eval-runner.js`) is the only execution path for customer
  **evaluation** code: the workflow module load, a workflow `filter`, the
  dynamic `env` / `environment` / `concurrencyGroup` / `matrix` functions, a
  `DynamicJobFn`, and a global eval round. The agent forks it with the same
  sanitized environment builder the step runner uses, so it holds no agent
  credential.

The eval child has its own IPC union rather than the step runner's, and it is
deliberately narrower: `ready`, `log.line`, `eval.result`, `eval.error`, and one
relay for `ctx.kici`. Customer code that runs in a child has arbitrary code
execution _in that child_, so it can send any message the agent-side handler for
that child accepts. Sharing the step runner's union would hand a `matrix`
function reachability to the cache, provenance, artifact, git-grant and
step-approval relays. The `ctx.kici` relay is present because a `DynamicJobFn`
and a global-eval generator are already handed that API; nothing else is.

The eval request carries no secrets: no evaluation surface consumes them.

## Network isolation

Network isolation prevents customer workflow code from accessing internal infrastructure (orchestrator, database, object storage, MMDS metadata). Each backend uses a different mechanism suited to its isolation model.

### Container backend

- Containers are attached to a dedicated bridge network (`kici-agent-net`, subnet 172.30.0.0/16)
- Per-container nftables rules using `ip saddr` matching block traffic to RFC1918 ranges (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16) and cloud metadata endpoints (169.254.0.0/16)
- Internet access is allowed via NAT masquerade through the bridge gateway
- Rules are applied per-container during spawn and cleaned up during destroy
- Per-label-set `networkPolicy.allowlist` adds CIDR exceptions to the RFC1918 block; `denyAll` blocks all non-allowlisted outbound traffic
- The rules above sit on the `forward` hook, so they govern what a container reaches **through** the host. A packet addressed to one of the host's own addresses arrives on the `input` hook instead and crosses no forward rule, so a second per-container rule set on that hook governs what the container reaches **on** the host: the orchestrator's own port, DNS on the bridge gateway, and the object-storage endpoint the orchestrator directed the agent at. Everything else host-destined is dropped. Per-label-set `networkPolicy.hostAccess` replaces that set

### Nested job containers

A job that names a `container:` image runs in a container the agent creates, and that image supplies its own `ENTRYPOINT` — which starts the moment the container starts. So the drops for these containers are keyed on the network, not on a container:

- Job containers are attached to a dedicated bridge network (`kici-jobs`, subnet 172.31.0.0/16)
- One nftables rule set matches `ip saddr 172.31.0.0/16` and blocks the same RFC1918 ranges and cloud metadata endpoints. It is installed when the agent prepares the network, before any job container is created, and covers every container that later joins the bridge
- The set is installed once per host, so a host running many jobs holds one set rather than one per job. The install is skipped only when the chain already carries every rule in the set: a partial set, which a failed install leaves behind, is reinstalled rather than read as covered
- The same two-hook split applies: a job container reaches DNS on the bridge gateway and no other host service. That set is installed for the whole subnet before any job container exists, and again per container at spawn. It takes no argument a workflow could supply, so a job cannot widen its own host reachability
- A per-container rule set is still added at spawn and removed at teardown. Its forward half carries no policy today; it is the place a future per-job allowlist would be keyed, and because rules are inserted at the chain head, a per-container `accept` is evaluated ahead of the subnet `drop`. A repair puts a fresh subnet set at the head, above the per-container rules of jobs already running — harmless while those rules carry no policy, since both sets then hold the same verdicts
- The bridge may already exist under this name with a different subnet. The agent then installs the drops for the range that bridge actually uses and warns, rather than refusing the network — refusing would put the job container on the runtime's default bridge with no filtering at all
- A host that cannot program nftables gets neither the rules nor the bridge: the agent warns and the job container keeps the runtime's default bridge with unfiltered egress

### Firecracker backend

- Each VM has a dedicated TAP device attached to a shared bridge (`kici-br0`)
- Per-VM nftables rules keyed on the VM's source IP block RFC1918 and metadata traffic (the TAP is enslaved to the bridge, so forwarded traffic carries the bridge as its input interface — source IP is the per-VM match that holds on the routed path)
- Internet access is allowed via NAT masquerade through the bridge gateway
- MMDS metadata endpoint (169.254.169.254) is additionally protected via in-VM iptables and host-side MMDS clearing (see Register/Config ACK Protocol below)
- Per-label-set `networkPolicy.allowlist` adds CIDR exceptions; `denyAll` blocks all non-allowlisted outbound traffic
- Per-VM `input`-hook rules govern what the VM reaches on the host itself, on the same defaults and the same `networkPolicy.hostAccess` override as the container backend

### Bare-metal backend

- When bubblewrap (bwrap) is enabled, `--unshare-net` creates a network namespace with only the loopback interface
- Customer workflow code has zero external network access (no internet, no local services)
- This is intentionally strict: bare-metal is for trusted environments only, and full isolation is simpler and more secure than selective nftables blocking
- Without bwrap: no network isolation (full host network access)

### Blocked traffic summary

| Target                                          | Reason                                                                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16       | Prevent access to local services (Postgres, orchestrator HTTP)                                                   |
| 169.254.0.0/16                                  | Prevent SSRF-style attacks on cloud provider metadata services                                                   |
| Gateway exception                               | Allows internet access via NAT masquerade                                                                        |
| Every host address and port not in `hostAccess` | Prevent access to services running beside the agent or the orchestrator, which the forward rules above never see |

## Register/config ACK protocol

The registration handshake between agent and orchestrator delivers configuration securely and triggers MMDS clearing for Firecracker VMs.

### Handshake sequence

```
Agent                    Orchestrator
  |                           |
  |--- agent.register ------->|   (agentId, labels, maxConcurrency)
  |                           |   (register in AgentRegistry)
  |<--- register.ack ---------|   (config: agentId, labels, scalerManaged)
  |                           |
  |  (block MMDS if FC mode)  |
  |--- config.ack ----------->|
  |                           |   (clear MMDS if Firecracker backend)
  |                           |
  |  Ready for job dispatch   |
```

### Message details

**agent.register** (agent to orchestrator): The agent sends its labels, max concurrent job count, and optional agent ID.

**register.ack** (orchestrator to agent): The orchestrator confirms the registration and sends back the agent's confirmed configuration: agentId, labels, and scalerManaged flag. It also carries the orchestrator's agent-facing capabilities. `acceptsSkippedJobStatus` tells the agent that the orchestrator settles a `skipped` job status. Without it, the agent reports a rule-skipped job as `success`, which an older orchestrator settles.

**config.ack** (agent to orchestrator): The agent confirms it received and applied the register.ack config. For Firecracker/scaler-managed agents, this is sent after blocking MMDS access via iptables.

### MMDS clearing flow

For Firecracker VMs, the config.ack triggers MMDS data clearing:

1. Agent receives `register.ack` with confirmed config
2. Agent detects it is scaler-managed (via `KICI_SCALER_MANAGED` env var or `scalerManaged` flag)
3. Agent blocks MMDS: `iptables -A OUTPUT -d 169.254.169.254 -j DROP`
4. Agent sends `config.ack` to orchestrator
5. Orchestrator's `ScalerManager.onConfigAck()` identifies the Firecracker backend via `managedAgentIndex`
6. Orchestrator calls `FirecrackerScalerBackend.clearAgentMmds()` which uses the Firecracker API to clear MMDS data

This dual-sided protection (agent blocks + orchestrator clears) ensures customer workflow code cannot read orchestrator credentials from MMDS even if one side fails.

### Backward compatibility

The agent waits for a `register.ack` response from the orchestrator before transitioning to the `registered` state. If the orchestrator does not send `register.ack` (e.g., due to a bug or version mismatch), the agent remains in the `registering` state until the connection is closed and reconnection is attempted.
