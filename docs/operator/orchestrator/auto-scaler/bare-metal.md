---
title: 'Auto-scaler: bare-metal backend'
description: Bare-metal scaler backend — host child processes, cgroup enforcement, and remote macOS / Windows orchestrator setup
---

The bare-metal backend provisions agents as host child processes (`child_process.spawn`). Use it for workloads that cannot run in containers (GPU access, specialized hardware) or when container overhead is unacceptable. For fields shared across all backends, see [Common configuration](./common-config.md).

## Bare-metal-specific fields

**Label-set-level fields:**

- `binaryPath` — Filesystem path to the agent binary. The scaler spawns this
  process for each job. On Windows this is the `kici-agent.cmd` launcher that a
  Windows package or `npm install -g kici-admin` installs. See
  [Windows launchers](#windows-launchers) and
  [Choosing the binaryPath](#choosing-the-binarypath).
- `image` — A `kici-agent` container image. It has two uses, described in
  [Container jobs](#container-jobs) below.

Every bare-metal label set needs at least one of the two. A set with only
`binaryPath` spawns a host process, which is the classic bare-metal pool.

## Choosing the binaryPath

When you install the orchestrator with `npm install -g kici-admin`, use the
`kici-agent` that the same install put next to the orchestrator's Node.js
runtime. `kici-admin orchestrator status` prints it as the **Agent binary**
line:

```
Agent binary:  /home/kici/.local/share/mise/installs/node/24.15.0/bin/kici-agent
```

Copy that path into `binaryPath`. `kici-admin orchestrator upgrade` installs
the new release under the runtime of the service unit, so an agent at this path
upgrades with the orchestrator. When `status` prints no **Agent binary** line,
the service does not run from an npm install of `kici-admin`. Then use
`$(npm prefix -g)/bin/kici-agent`, from a shell that uses the same Node.js
runtime as the service.

With a Node.js version manager, `command -v kici-agent` can print one of two
paths that do not work:

- **An alias**, such as the mise alias
  `~/.local/share/mise/installs/node/24/bin/kici-agent`. When you install
  another Node.js version, the alias moves to the new runtime, which has no
  `kici-agent`. The orchestrator then does not start at its next restart.
  `readlink -f` resolves an alias to a fixed path inside the package, such as
  `…/node/24.15.0/lib/node_modules/kici-admin/bin/kici-agent.js`. That file is
  the same agent as the **Agent binary** path, but the text differs.
- **A shim**, such as `~/.local/share/mise/shims/kici-agent`. A mise shim links
  to the `mise` executable, a Volta shim to `volta-shim`, and an asdf or
  nodenv shim is a script. A shim runs the version manager, not the agent, and
  `readlink -f` prints the version manager's own executable. The orchestrator
  refuses a shim at startup. To find the file behind a shim, run
  `mise which kici-agent`, `asdf which kici-agent`, `nodenv which kici-agent`
  or `volta which kici-agent`.

Before an upgrade installs anything, `kici-admin orchestrator upgrade` checks
each bare-metal `binaryPath`. It stops when a `binaryPath` is not executable
or is a shim, and it warns about an alias and about an agent from another
runtime. `--rollback` and `--pick` run the same check, but only warn.
See
[The bare-metal binaryPath check](../../distribution/service-installation.md#the-bare-metal-binarypath-check).
When the startup check fails, for a missing file or for a shim, the
orchestrator log names the agent installed with its own runtime, when that file
exists. A scaler config reload refuses a shim in the same way.

## Container jobs

A job may name its own container image with the `container` field. KiCI runs
such a job with its own Node build mounted read-only, so the image needs neither
Node nor git. A bare-metal agent is a plain host process and carries no such
build, so the label set's `image` is where it comes from:

- **`binaryPath` and `image`** — The pool spawns the agent process as usual.
  When that agent takes a `container` job, it starts the job's container and
  copies the Node build out of `image` into a named volume, which it then
  mounts into the job container. The copy runs once per agent image on that
  host and is reused afterwards.
- **`image` only** — The pool runs the job's own image _as_ the agent, with
  the same Node build mounted in. There is no host process. Use this for a pool
  that only ever runs container jobs. The agent runs inside the job's image here,
  so that image must also ship `git` and `bash`; the agent refuses to start
  without them. The agent runs under the tini that the agent image ships with
  the Node build, so tini is PID 1 of the container and reaps the processes a
  step leaves behind.
- **`binaryPath` only** — No Node build is available to inject, so a
  `container` job runs on the image's own `node`. That works for an image
  that ships one, such as `node:24-slim`.

The host needs docker or podman for any of this. See
[Container jobs](../../../user/container-jobs.md) for the job-side contract.

**Scaler-level fields:**

- `enforceCgroups` — When `true`, wrap each agent in a transient `systemd-run --user --scope --slice=kici-scaler` with `CPUQuota=` / `MemoryMax=` derived from the resolved resource limits. Default: `false` (advisory limits only). Linux-only; on macOS / Windows the flag silently no-ops with a startup warning. See [cgroup enforcement](#cgroup-enforcement).
- `requireSudo` — Run the `nft` commands of `image`-only label sets through `sudo -n`. Set it `true` when the orchestrator runs as a non-root user, for example a user-mode systemd unit. Default: `false`. Only `image`-only label sets need `nft`. The load check below runs for every bare-metal scaler, but it refuses a scaler only when the scaler has an `image`-only label set. See [Job images on a non-root orchestrator](#job-images-on-a-non-root-orchestrator).
- `extraHosts` — Extra `host:address` mappings for the agent containers of `image`-only label sets, for example `registry.local:host-gateway`. The scaler adds no host alias of its own. Process mode ignores this field.

## Process management

Each agent runs as a host process. On Linux and macOS it is detached and leads its own process group, so the scaler can stop the whole tree. On Windows it starts without a console window. Environment variables are passed directly to the spawned process:

- `KICI_ORCHESTRATOR_URL` -- Orchestrator WebSocket URL
- `KICI_AGENT_ID` -- Pre-generated agent ID for correlation
- `KICI_LABELS` -- Comma-separated label set
- `KICI_SCALER_MANAGED=1` -- Scaler-managed flag
- `KICI_EXECUTION_MODE=bare-metal` -- Execution mode
- `KICI_PORT=0` -- Random port assignment
- `KICI_RUNTIME_IMAGE` -- (set only when the label set declares an `image`) Where the agent materializes the KiCI runtime from when it nests a job container. A label set with `binaryPath` alone leaves it unset, which is why a `container` job on such a pool runs on the image's own `node`
- `KICI_AGENT_TOKEN` -- (optional) Ephemeral auth token when auth is configured
- `KICI_BACKPRESSURE_MODE` -- (optional) Log backpressure mode from label set config
- The host system variables on a fixed allowlist, such as `PATH`, `HOME` and `TMPDIR`. The agent does not get the rest of the orchestrator's environment. With `KICI_TRUSTED_ENV=true`, the agent gets the host environment without the `KICI_*` variables. See the [trusted fleet-agent profile](../../security/agent-security.md#trusted-fleet-agent-profile-kici_trusted_env)
- Host variables forwarded through the [`KICI_AGENT_ENV_` prefix](./common-config.md#environment-variable-forwarding)
- Any additional `env` entries from the label set config, which win on a conflict

### Windows launchers

On Windows the agent binary is a batch file, `kici-agent.cmd`. Node.js does not start a batch file directly, so the scaler runs it through cmd.exe:

    cmd.exe /d /e:on /v:off /c call <binaryPath> <NUL

The scaler uses the cmd.exe that `COMSPEC` names on the orchestrator host. When `COMSPEC` names another program, it uses `C:\Windows\System32\cmd.exe`. A binary that is not a batch file, such as `node.exe`, runs directly.

cmd.exe reads some characters in a path as syntax. On a Windows orchestrator, a `.cmd` or `.bat` `binaryPath` that contains `"`, `%` or `^` stops the orchestrator from starting, and a reload fails. When the path contains no space, `&`, `|`, `<`, `>`, `(`, `)`, `,`, `;` and `=` are refused too. A path with a space is quoted, so `C:\Program Files (x86)\KiCI\kici-agent.cmd` is accepted.

## Agent lifecycle

The scaler spawns an agent process for a job. When the job ends, the agent waits for a follow-up job for its idle window (`KICI_SCALER_IDLE_TIMEOUT`, 5 seconds by default). A follow-up job that arrives in that window runs on the same agent. An agent that stays idle past the window exits, and the scaler stops it when it disconnects.

- **Linux and macOS:** the scaler sends SIGTERM to the process group, waits 5 seconds, then sends SIGKILL.
- **Windows:** the scaler ends the whole process tree at once with `taskkill /T /F /PID <pid>`. The orchestrator cannot send a ctrl-C to a process on Windows, so there is no graceful step. When the tree has already exited, the scaler does nothing.

## Launch failures

Sometimes an agent never starts. Either the host refuses to start the agent process, or the process stops before it connects to the orchestrator. For example, a label-set `env` value can be longer than the operating system accepts (`E2BIG` on Linux), or the agent can stop at startup because a tool it needs is missing. In both cases the scaler does three things:

- **Reports it.** `kici-admin diagnose` shows the cause on the `scaler:<name>` row, and the waiting job's error names it. For an agent that stopped, the cause includes the last lines the agent wrote.
- **Defers the scaler.** The next spawn for that scaler waits `scaler-provision-backoff-base-ms`. Each further consecutive failure doubles the wait, up to `scaler-provision-backoff-max-ms`. Launches that fail together count as one failure. An agent that registers clears it. These are the cluster settings described in [Retry backoff](../event-scaler.md#retry-backoff).
- **Frees the capacity.** Other scalers and other jobs are not held back.

The scaler also revokes the agent token it minted for the agent. Any other spawn failure follows [Spawn failures](./common-config.md#spawn-failures).

An agent that connected and stops later is not a launch failure. A missing binary is caught earlier: the orchestrator checks that `binaryPath` is an executable file and not a version-manager shim when it starts.

## cgroup enforcement

By default, bare-metal resource `limits` are advisory — they drive the cap math (per-scaler / global / machine-pool budgets) but no cgroup is created. Set `enforceCgroups: true` on the scaler entry to wrap each agent in a transient `systemd-run --user --scope --slice=kici-scaler` with `CPUQuota=` / `MemoryMax=` derived from the resolved limits. This is Linux-only; on macOS and Windows the flag silently no-ops with a startup warning. The requests/limits model is described in [Common configuration → Resource limits](./common-config.md#resource-limits).

`enforceCgroups` governs process mode only. A container-mode agent (`image` only) takes its ceilings from the container runtime instead — memory, CPU and a process cap, exactly as the [container backend](./container.md) applies them.

## Network access

What isolates an agent depends on how its label set launches it.

- **Process mode** (`binaryPath`) has no network isolation. The agent runs as a child process with full host filesystem and network access. A `networkPolicy` on such a label set is not enforced, and a startup warning names it. Use this mode in trusted environments only.
- **Container mode** (`image` only — see [Container jobs](#container-jobs)) joins the agent container to the isolated `kici-agent-net` network and applies the same per-address nftables rules as the [container backend](./container.md): the RFC1918 and cloud-metadata drops, plus the label set's `networkPolicy`.

See [Agent execution security](../../security/agent-security.md) for the isolation trade-offs across backends.

### Job images on a non-root orchestrator

Container mode always applies its nftables rules. There is no `networkIsolation` switch for it. The orchestrator must be able to run `nft`:

- **As root, or with the `CAP_NET_ADMIN` capability.** Leave `requireSudo` unset.
- **As a non-root user**, such as an orchestrator installed as a user service. Set `requireSudo: true` on the scaler, and give the orchestrator's user a NOPASSWD sudoers rule for `nft`:

  ```
  kici ALL=(root) NOPASSWD: /usr/sbin/nft
  ```

  Replace `kici` with the user the orchestrator runs as. Use the path that `sudo sh -c 'command -v nft'` prints if `nft` is not in `/usr/sbin`. `sudo -n` fails at once instead of asking for a password, so set `requireSudo` only where `sudo` is installed and the rule exists. An orchestrator that holds `CAP_NET_ADMIN` needs neither.

  A user service often has no `/usr/sbin` on its `PATH`. Without `sudo`, the orchestrator looks for `nft` on its `PATH` and then in `/usr/local/sbin`, `/usr/sbin` and `/sbin`. Through `sudo`, the command is found on the sudo `secure_path`.

The orchestrator checks this when it loads the scaler. It runs `nft list tables` the way the scaler asks, and creates the `kici` nftables table. If that fails, a scaler with an `image`-only label set stops the orchestrator from starting, and a reload that adds such a label set fails. The message names the label sets and both fixes. A scaler with no `image`-only label set is never refused. `requireSudo` cannot change on a reload while a label set runs job images: restart the orchestrator to apply it.

The container runtime must be rootful. A rootless Docker or Podman keeps its networks in a network namespace of its own, so the nftables rules on the host never see an agent container's traffic. A job-image agent on a rootless runtime is refused at load when the runtime is already reachable, and at every spawn. An agent container that gets no address on `kici-agent-net` is removed instead of started without rules.

The agent runs inside its container, so `ws://127.0.0.1:<port>/ws` reaches the container itself, not the orchestrator. Set the scaler's `orchestratorUrl` to an address the container reaches. The `kici-agent-net` gateway, `172.30.0.1`, is the orchestrator's host. The orchestrator must listen on that address, for example on `0.0.0.0`. By default the agent container reaches only the orchestrator's port, DNS on the gateway, and the object-storage endpoint the orchestrator directed it at. To reach another host service, list it in the label set's [`networkPolicy.hostAccess`](./common-config.md#hostaccess-what-an-agent-reaches-on-the-host). That list replaces the default, so include the orchestrator's port in it too.

```yaml
version: 1
scalers:
  - name: job-images
    type: bare-metal
    maxAgents: 4
    requireSudo: true
    orchestratorUrl: ws://172.30.0.1:4000/ws
    labelSets:
      - labels: ['linux', 'job-image']
        image: quay.io/kici-dev/kici-agent:<version>
```

## Remote orchestrator configuration (macOS / Windows)

When running a multi-orchestrator cluster, remote Mac or Windows machines need bare-metal scaler entries to advertise their capabilities to the cluster. Without scaler config, the remote orchestrator's heartbeats will show empty capabilities, and the cluster coordinator won't route jobs to it.

### How it works

1. The remote orchestrator joins the cluster and opens a WebSocket connection to its peers.
2. On connection (and via periodic heartbeats), it advertises its scaler capacity -- including the label sets it can handle and available concurrency.
3. The cluster coordinator uses this advertised capacity to make informed routing decisions: when a job needs `runsOn: ['macos']`, it checks which peers have matching labels with available capacity.
4. If no peer can take the job, the job stays queued on the coordinator. See [What happens when no match is found](./operations.md#what-happens-when-no-match-is-found) for how the wait ends.

### macOS example

```yaml
# scalers.yaml on the Mac orchestrator
version: 1
scalers:
  - name: macos-bare-metal
    type: bare-metal
    maxAgents: 2
    platform:
      os: macos
      arch: arm64
    labelSets:
      - labels: [macos, darwin, bare-metal]
        binaryPath: /Users/youruser/kici/agent/kici-agent
```

### Windows example

```yaml
# scalers.yaml on the Windows orchestrator
version: 1
scalers:
  - name: windows-bare-metal
    type: bare-metal
    maxAgents: 2
    platform:
      os: windows
      arch: x64
    labelSets:
      - labels: [windows, bare-metal]
        binaryPath: C:\kici\agent\kici-agent.cmd
```

A non-Linux pool declares the structured `platform: { os, arch }` field. It taints a Windows, macOS or ARM pool so unqualified Linux jobs are never routed to it. A plain platform label such as `macos` or `windows` without `platform` is refused when the config loads. See [the structured platform field](./common-config.md) in the common config reference.

### Key notes

- **Warm pool support**: Bare-metal scalers accept a `warmPool` block and keep its agents ready like every other backend (see [Warm pool](./common-config.md#warm-pool)). Starting a bare-metal process takes seconds, so a warm pool saves little here — the default `size: 0` is the right choice for most bare-metal pools. The `maxAgents` field controls maximum concurrency (how many simultaneous jobs can run).

- **Intermittent availability**: Remote orchestrators (especially developer laptops) may be intermittently available. When the machine is off or disconnected, a job that requires its labels waits in the queue. If nothing in the cluster can serve the labels for the whole unroutable grace window (2 minutes by default), the job fails as `unroutable`, and its error names the labels. Raise [`--unroutable-grace-ms`](../cluster-settings.md) when jobs should wait longer for the machine to return.

- **Capability advertisement is automatic**: Once the scaler config is in place and the orchestrator is running, it automatically advertises its capabilities via heartbeats. No additional configuration is needed on the coordinator side.

- **Label matching**: Jobs use `runsOn` label sets (e.g., `runsOn: ['macos', 'arm64']`). The coordinator matches these against the `labelSets` in each scaler's config. All labels in the job's `runsOn` must be present in the scaler's label set for a match.

## Example

```yaml
version: 1
globalMaxAgents: 5

scalers:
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
