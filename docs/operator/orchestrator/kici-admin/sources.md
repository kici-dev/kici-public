---
title: 'kici-admin: sources'
description: 'Webhook source and remote-run anchor management'
---

## Guide

### source -- webhook source management

```bash
# GitHub App sources
# One-click setup: create AND configure a brand-new GitHub App via the App Manifest flow
kici-admin source add github --name <name> --manifest [--github-org <slug>] [--github-url <url>] [--webhook-url <url>] [--org <orgId>] [--no-browser] [--json]
# Manual: store credentials for a GitHub App you already created
kici-admin source add github --name <name> --app-id <id> --private-key <value|@file> [--webhook-secret <secret>] [--from-env <var>] [--stdin] [--github-url <url>] [--org <orgId>]
# Update a GitHub source: its name, key or server, or move it and its registrations to another org
kici-admin source update <routingKey> [--name <name>] [--private-key <value|@file>] [--webhook-secret <secret>] [--from-env <var>] [--stdin] [--github-url <url>] [--org <orgId>]
# Re-sync a GitHub source's display name + slug from GitHub (GitHub is the source of truth);
# also reports missing events, permissions and installations pending approval
kici-admin source refresh <routingKey> [--json]
kici-admin source refresh --all [--json]
kici-admin source get-webhook-secret <routingKey>
# Ask GitHub to resend this App's deliveries from a window (outage recovery)
kici-admin source redeliver <routingKey> --since <iso> --until <iso> [--dry-run] [--json]
kici-admin source remove <routingKey> [--yes]

# Generic webhook sources
kici-admin source add generic --org <orgId> --name <name> [--from-env <var>] [--stdin] [options]
kici-admin source get <id>
kici-admin source update-generic <id> [--from-env <var>] [--stdin] [options]
kici-admin source remove <id> --generic [--hard] [--yes]
kici-admin source enable <id>
kici-admin source disable <id>

# Local filesystem (file://) sources — a git repo present on the agent
# filesystem (see the Local filesystem source guide). verification='none'.
kici-admin source add local --org <orgId> --path <abs-dir> [--name <name>] [--clone-url-base <url>]
kici-admin source update-local <id> [--path <abs-dir>] [--name <name>] [--clone-url-base <url>]
kici-admin source remove <id> --local [--hard] [--yes]
kici-admin source trigger-local <id> [--event push|pull_request] [--ref <ref>] [--sha <sha>] [--repo-full-name <name>] [--base-url <url>]
kici-admin source install-hook <id> [--repo <path>] [--base-url <url>]

# List all sources (without --org, only GitHub sources are shown).
# GitHub rows end with the source's org (`org:`) and show the GitHub Enterprise Server the App
# lives on (`server:`, absent for github.com) and the direct ingress URL (`ingress:`)
kici-admin source list [--org <orgId>] [--include-deleted]
```

**One-click manifest setup** (`--manifest`): the recommended path for a brand-new App. The CLI builds a pre-filled GitHub App manifest (permissions, events, webhook URL), opens GitHub for you to click **"Create GitHub App"** once, captures the returned credentials, stores them encrypted on the orchestrator, and walks you through installing the App on your repos. It always creates a **new** App on GitHub. Flags:

| Flag                  | Description                                                                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--manifest`          | Enable one-click setup via GitHub's App Manifest flow (mutually exclusive with `--app-id` / `--private-key`)                                                                                                               |
| `--github-org <slug>` | Create the App under a GitHub organization instead of your personal account                                                                                                                                                |
| `--github-url <url>`  | Create the App on the GitHub Enterprise Server at this web URL, such as `https://ghe.example.com`. The CLI exchanges the setup code on that server, stores the server with the source and prints the server's install page |
| `--webhook-url <url>` | Advanced/self-hosted: bake this `https://` URL into the App webhook verbatim instead of the URL the orchestrator resolves for its mode. KiCI adds no ingress at this URL — your own infra owns delivery                    |
| `--no-browser`        | Headless mode: print a `kici.dev` URL to open, then read the short-lived setup code you paste back via stdin                                                                                                               |
| `--json`              | Emit raw JSON (the API response) instead of formatted text                                                                                                                                                                 |

**`source refresh`**: re-reads a GitHub source's display name + slug from GitHub (`GET /app`) and updates the orchestrator + dashboard if they drifted (e.g. after renaming the App in GitHub's UI). For GitHub App sources GitHub is the source of truth for the displayed name — `--name` is only the name requested at creation. Pass a `<routingKey>` for one source or `--all` for every GitHub source; the command prints `old → new` for any changed field and is a no-op when GitHub already matches. The orchestrator also runs this refresh automatically once a day (`KICI_GITHUB_APP_NAME_REFRESH_INTERVAL_MS`, default 24h). Non-GitHub routing keys are rejected. When GitHub refuses the App request or cannot be reached, the command fails with `HTTP 502` and prints the GitHub error. A deleted App is one such case. A stored private key that cannot sign the App token fails with `HTTP 500`, and the orchestrator sends no request to GitHub. It also compares the App with what KiCI needs: it warns when the App lacks a permission or an event, and lists the installations that have not accepted a new permission yet. `--json` carries the same findings as `missingEvents`, `missingPermissions` and `installationsPendingApproval`.

See the [GitHub provider guide](../../../user/providers/github.md) for the full one-click walkthrough. The manifest flow works in every mode. In **platform** and **hybrid** mode it bakes the hosted Platform's webhook URL into the App. In **observed** and **independent** mode it bakes the orchestrator's own org-scoped URL, `<KICI_WEBHOOK_PUBLIC_URL>/webhook/<orgId>/github`, so set `KICI_WEBHOOK_PUBLIC_URL` first.

**GitHub Enterprise Server** (`--github-url <url>`): a GitHub App on a GitHub Enterprise Server takes the server's `https://` web URL, on the `--manifest` path and on the `--app-id` path. The orchestrator checks the App at `<url>/api/v3` before it stores the source, then sends every call for the App to that server. The routing key stays `github:<appId>`. `source list` prints the server on a `server:` line under the source, and `--json` carries it as `githubUrl`. `source update --github-url <url>` moves the source to another server: the orchestrator checks the App there first and keeps the stored server when the check fails, and `https://github.com` moves it back to github.com. This update needs the admin API: `--database-url` mode refuses it. The URL can have at most 128 characters, and kici-admin refuses `api.github.com`, `www.github.com` and GHE.com hosts before it sends any request. An orchestrator holds one source per numeric App id, whatever server the App lives on. The CA trust, webhook and approval settings are in the [GitHub provider guide](../../../user/providers/github.md#github-enterprise-server).

#### Which org a source belongs to

Every source belongs to one org. The runs of a source use that org's contexts, secrets and trust policy.

- **Platform-attached orchestrator:** `source add github` files the source under the org the orchestrator is attached to. This is the org that `kici-admin orchestrator status`, `kici compile` and the dashboard show. `--org` accepts only that org. Any other org is refused with an error that names the attached org. Before the orchestrator authenticates with the Platform, `source add github` without `--org` is refused: retry when `orchestrator status` shows the org. The command prints the org on an `Org:` line. With `--manifest`, the CLI checks the org before it creates the App on GitHub.
- **Independent orchestrator:** a source added without `--org` belongs to `__default__`.

A source added before the orchestrator filed new sources under the attached org can still belong to `__default__`. It keeps working, with the contexts, secrets and trust policy of `__default__`. A context or secret that you create in the attached org is then not used by its runs. The CLI shows the split:

- `source list` ends each GitHub line with `org: <orgId>`, and prints a note on stderr for a source outside the attached org. `--json` adds `platformAttachment` and `attachedOrgId`.
- `org list` prints the same note. `orchestrator status` adds an `Other orgs` row. `trust-policy show` adds a note about which policy the sources use.
- `runs show` prints the run's org on an `Org:` line. A job that binds a context that does not exist in the run's org, while another org on the orchestrator has it, gets a `!` warning line.

To move a source to the attached org:

1. Make sure that the attached org has the contexts, the secrets and the trust policy that the source's workflows use (`kici-admin context list --org <attachedOrg>`).
2. Run `kici-admin source update <routingKey> --org <attachedOrg>`. The source's workflow registrations move with it. Its next runs use the attached org.

`source update --org` with an org other than the attached one still succeeds, and prints a warning on stderr. Moving a source to another org takes an unscoped admin token: a token scoped to the source with `--routing-key` is refused with `403`, as it is for `--github-url`.

**Generic sources in a cluster:** a generic source that you add, change or remove on one peer reaches every other peer without a restart. Each peer counts the changes it applies in `kici_orch_generic_source_changes_applied_total`, with the label `action="upsert"` or `action="remove"`. A peer whose count stays at zero after a change on another peer does not receive the source changes.

**Secret input modes** (for private keys and webhook secrets — the manual path):

| Mode                 | Example                             |
| -------------------- | ----------------------------------- |
| Direct value         | `--private-key "-----BEGIN RSA..."` |
| File (@ prefix)      | `--private-key @/path/to/key.pem`   |
| Environment variable | `--from-env GITHUB_APP_KEY`         |
| Stdin                | `--stdin`                           |

**Universal-git options** (promote a generic source to clone + trigger-match for Forgejo / Gitea / Gogs / GitLab / plain GitHub — see [Universal-git provider](../../../user/providers/universal-git.md)):

List the canonical presets and their expanded `payloadPaths` + `eventMapping`:

```bash
kici-admin source list-presets
```

**Local filesystem (`file://`) source options** (a git repo present on the agent
filesystem — see the [Local filesystem source guide](../../../user/providers/local-file.md)):

`source add local` always registers verification `none` — there is no remote
forge to sign the payload, so only register repos you trust. Drive runs with
`source trigger-local <id>` (reads the repo HEAD and POSTs a synthetic push) or
install a `post-receive` hook with `source install-hook <id>` so every push
triggers a run. `trigger-local` and the installed hook send to the orchestrator
at `--base-url` (default: `KICI_ADMIN_URL`, else `http://localhost:4000`). The orchestrator accepts a local source on any scaler backend
and logs a reachability warning (not a rejection) on container / Firecracker
scalers, where the repo must be baked into the image / rootfs or bind-mounted at
the registered path.

### source -- source maintenance (purge-stale)

```bash
kici-admin source purge-stale --routing-key <key> --dry-run
kici-admin source purge-stale --routing-key <key> --confirm
```

Counts (`--dry-run`) or deletes (`--confirm`) orphan `sources` rows, their scoped webhook/private-key secrets, all `generic_webhook_sources` rows, and the workflow registrations left pointing at no source. `generic_webhook_sources` is single-tenant per deployment so it's cleared wholesale. The command does not touch the org's [remote source](#remote-source----remote-run-org-anchor-inspection) (routing key `remote:<orgId>`). A registration under that routing key still has its source, so the command keeps it and does not count it. Pair with `source add` / `source update` to re-seed the current deployment's sources afterward.

### remote-source -- remote-run org anchor inspection

```bash
kici-admin remote-source show <orgId>
```

Inspects the orchestrator's auto-provisioned **remote source** for an organization — the system-managed row (routing key `remote:<orgId>`) that anchors the org so `kici run remote` can dispatch to it without any manual webhook source. Find the org id with `kici-admin org list`. The orchestrator provisions one automatically for its bound org, so there is nothing to create or remove; this command is read-only.

Use it to debug org-anchor issues on an orchestrator that sits behind a private network: confirm the remote source exists and maps the expected routing key to the org. If a developer's `kici run remote` reports that the org is not routable, `remote-source show <orgId>` is the first check.

## Reference

<!-- BEGIN GENERATED: kici-admin-sources (do not edit; run the doc generator) -->

### `kici-admin remote-source`

Inspect the auto-provisioned remote-source org anchor

Synopsis: `kici-admin remote-source`

### `kici-admin remote-source show`

Print the remote_sources anchor row for an org (routing key remote:<orgId>).

Synopsis: `kici-admin remote-source show <orgId> [options]`

**Arguments**

| Argument | Required | Variadic | Description                                     |
| -------- | -------- | -------- | ----------------------------------------------- |
| `orgId`  | yes      | no       | Org id (kici-admin org list prints the org ids) |

**Options**

| Option                 | Default | Description                                  |
| ---------------------- | ------- | -------------------------------------------- |
| `--database-url <url>` |         | Orchestrator DB URL (else KICI_DATABASE_URL) |
| `--format <format>`    | `table` | Output format: json\|table                   |

### `kici-admin source`

Manage webhook sources

Synopsis: `kici-admin source`

### `kici-admin source add`

Add a new webhook source

Synopsis: `kici-admin source add`

### `kici-admin source add generic`

Add a new generic webhook source

Synopsis: `kici-admin source add generic [options]`

**Options**

| Option                                | Default | Description                                                                                                 |
| ------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `--org <orgId>`                       |         | Organization/customer ID                                                                                    |
| `--name <name>`                       |         | Human-readable source name                                                                                  |
| `--verification <method>`             |         | Verification method: hmac_sha256, bearer_token, ip_allowlist, none                                          |
| `--secret <value>`                    |         | Verification secret (HMAC secret or bearer token, prefix with @ for file)                                   |
| `--from-env <varName>`                |         | Read verification secret from environment variable                                                          |
| `--stdin`                             |         | Read verification secret from stdin                                                                         |
| `--event-type-header <header>`        |         | Header name for event type extraction                                                                       |
| `--event-type-path <jsonpath>`        |         | JSONPath for event type extraction from body                                                                |
| `--idempotency-key-header <header>`   |         | Header name for idempotency key                                                                             |
| `--idempotency-key-path <jsonpath>`   |         | JSONPath for idempotency key from body                                                                      |
| `--dedup-window <seconds>`            |         | Dedup window in seconds (default: 300)                                                                      |
| `--max-payload <bytes>`               |         | Maximum payload size in bytes (default: 1048576)                                                            |
| `--allowed-events <events>`           |         | Comma-separated list of allowed event types                                                                 |
| `--strip-headers <headers>`           |         | Comma-separated list of headers to strip                                                                    |
| `--rate-limit <rpm>`                  |         | Rate limit in requests per minute (default: 600)                                                            |
| `--preset <name>`                     |         | Universal-git preset: forgejo, gitea, gogs, gitlab-repo, github-repo, custom                                |
| `--git-url-template <url>`            |         | Clone URL template with {owner}/{name}/{repo}                                                               |
| `--credential-ref <key>`              |         | Secret key name (under **source**/<id> scope)                                                               |
| `--credential-store <backend>`        |         | Secret backend name (default: pg)                                                                           |
| `--credential-type <type>`            |         | Credential type: pat, basic, ssh                                                                            |
| `--credential-user <user>`            |         | Username for PAT/basic auth (default: x-access-token)                                                       |
| `--ssh-host-key-policy <policy>`      |         | SSH host-key policy: accept-new, pinned                                                                     |
| `--ssh-known-hosts-pem <pathOrValue>` |         | Pinned SSH known_hosts (prefix with @ for file). Required when --ssh-host-key-policy=pinned                 |
| `--provider-type <type>`              |         | Provider implementation: generic (default) or local (a git repo on the agent filesystem cloned via file://) |
| `--json`                              |         | Emit raw JSON (the full source row) instead of formatted text                                               |

### `kici-admin source add github`

Add a new GitHub App source

Synopsis: `kici-admin source add github [options]`

**Options**

| Option                        | Default | Description                                                                                                                                                                                            |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--name <name>`               |         | Human-readable source name                                                                                                                                                                             |
| `--app-id <id>`               |         | GitHub App ID (omit when using --manifest)                                                                                                                                                             |
| `--private-key <pathOrValue>` |         | Private key (prefix with @ for file path)                                                                                                                                                              |
| `--webhook-secret <secret>`   |         | Webhook secret (use "-" to read from stdin)                                                                                                                                                            |
| `--from-env <varName>`        |         | Read private key from environment variable                                                                                                                                                             |
| `--stdin`                     |         | Read private key from stdin                                                                                                                                                                            |
| `--manifest`                  |         | One-click setup: create and configure a new GitHub App via the App Manifest flow                                                                                                                       |
| `--no-browser`                |         | Headless manifest setup: print a URL and paste the setup code back                                                                                                                                     |
| `--github-org <slug>`         |         | Create the App under a GitHub org instead of your personal account                                                                                                                                     |
| `--github-url <url>`          |         | GitHub web URL of the server the App lives on (default: https://github.com); set it for GitHub Enterprise Server                                                                                       |
| `--webhook-url <url>`         |         | Advanced/self-hosted: bake this https:// URL into the App webhook verbatim instead of the URL the orchestrator resolves for its mode. KiCI adds no ingress at this URL — your own infra owns delivery. |
| `--org <orgId>`               |         | Org the source belongs to (default: the org this orchestrator is attached to; kici-admin org list prints the org ids)                                                                                  |
| `--json`                      |         | Emit raw JSON (the API response) instead of formatted text                                                                                                                                             |

### `kici-admin source add local`

Register a git repo present on the agent filesystem as a file:// source

Synopsis: `kici-admin source add local [options]`

**Options**

| Option                   | Default | Description                                                                                                      |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `--org <orgId>`          |         | Organization/customer ID                                                                                         |
| `--path <dir>`           |         | Absolute path to the repo (or base dir of repos) on the agent filesystem                                         |
| `--name <name>`          | `local` | Human-readable source name                                                                                       |
| `--clone-url-base <url>` |         | Optional git://\|http:// base for remote agents that do not share the orchestrator filesystem (default: file://) |
| `--json`                 |         | Emit raw JSON (the full source row) instead of formatted text                                                    |
| `--database-url <url>`   |         | Use direct DB access instead of HTTP (offline mode)                                                              |

### `kici-admin source disable`

Disable a generic webhook source

Synopsis: `kici-admin source disable <id>`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

### `kici-admin source enable`

Enable a generic webhook source

Synopsis: `kici-admin source enable <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option                 | Default | Description                                         |
| ---------------------- | ------- | --------------------------------------------------- |
| `--database-url <url>` |         | Use direct DB access instead of HTTP (offline mode) |

### `kici-admin source get`

Get details of a generic webhook source

Synopsis: `kici-admin source get <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option   | Default | Description                                                   |
| -------- | ------- | ------------------------------------------------------------- |
| `--json` |         | Emit raw JSON (the full source row) instead of formatted text |

### `kici-admin source get-webhook-secret`

Get the webhook secret for a source (for GitHub webhook configuration)

Synopsis: `kici-admin source get-webhook-secret <routingKey>`

**Arguments**

| Argument     | Required | Variadic | Description |
| ------------ | -------- | -------- | ----------- |
| `routingKey` | yes      | no       |             |

### `kici-admin source install-hook`

Install a post-receive hook in the local source repo that triggers runs on push

Synopsis: `kici-admin source install-hook <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option             | Default                                       | Description                                  |
| ------------------ | --------------------------------------------- | -------------------------------------------- |
| `--repo <path>`    |                                               | Repo path (default: the source repoBasePath) |
| `--base-url <url>` | `http://localhost:4000`, env `KICI_ADMIN_URL` | Orchestrator base URL                        |

### `kici-admin source list`

List all configured sources (GitHub and generic)

Synopsis: `kici-admin source list [options]`

**Options**

| Option                 | Default | Description                                                               |
| ---------------------- | ------- | ------------------------------------------------------------------------- |
| `--org <orgId>`        |         | Filter generic sources by organization ID                                 |
| `--include-deleted`    |         | Include soft-deleted generic sources                                      |
| `--json`               |         | Emit raw JSON ({github: [...], generic: [...]}) instead of formatted text |
| `--database-url <url>` |         | Use direct DB access instead of HTTP (offline mode)                       |

### `kici-admin source list-presets`

List built-in universal-git presets (forge shapes supported out of the box)

Synopsis: `kici-admin source list-presets [options]`

**Options**

| Option              | Default | Description                |
| ------------------- | ------- | -------------------------- |
| `--format <format>` | `table` | Output format: table\|json |

### `kici-admin source purge-stale`

DELETE sources + scoped secrets whose routing_key differs from the current cluster

Synopsis: `kici-admin source purge-stale [options]`

**Options**

| Option                 | Default | Description                                            |
| ---------------------- | ------- | ------------------------------------------------------ |
| `--database-url <url>` |         | Use direct DB access instead of HTTP (offline mode)    |
| `--routing-key <key>`  |         | Current routing key to preserve                        |
| `--dry-run`            | `false` | Count stale rows without deleting them                 |
| `--confirm`            |         | Explicit confirmation flag (required unless --dry-run) |

### `kici-admin source redeliver`

Ask GitHub to resend a GitHub App source's webhook deliveries from a window

Synopsis: `kici-admin source redeliver <routingKey> [options]`

**Arguments**

| Argument     | Required | Variadic | Description |
| ------------ | -------- | -------- | ----------- |
| `routingKey` | yes      | no       |             |

**Options**

| Option          | Default | Description                                                       |
| --------------- | ------- | ----------------------------------------------------------------- |
| `--since <iso>` |         | Window start, ISO-8601 (inclusive)                                |
| `--until <iso>` |         | Window end, ISO-8601 (exclusive)                                  |
| `--dry-run`     |         | List the matching deliveries without asking GitHub to resend them |
| `--json`        |         | Emit raw JSON instead of formatted text                           |

### `kici-admin source refresh`

Re-sync a GitHub source's name and slug from GitHub and report missing events or permissions (use --all for every source)

Synopsis: `kici-admin source refresh [routingKey] [options]`

**Arguments**

| Argument     | Required | Variadic | Description |
| ------------ | -------- | -------- | ----------- |
| `routingKey` | no       | no       |             |

**Options**

| Option   | Default | Description                             |
| -------- | ------- | --------------------------------------- |
| `--all`  |         | Refresh every GitHub source             |
| `--json` |         | Emit raw JSON instead of formatted text |

### `kici-admin source remove`

Remove a source (GitHub, or generic/local with --generic / --local)

Synopsis: `kici-admin source remove <routingKey> [options]`

**Arguments**

| Argument     | Required | Variadic | Description |
| ------------ | -------- | -------- | ----------- |
| `routingKey` | yes      | no       |             |

**Options**

| Option                 | Default | Description                                                               |
| ---------------------- | ------- | ------------------------------------------------------------------------- |
| `--yes`                |         | Skip confirmation                                                         |
| `--generic`            |         | Remove a generic source (routingKey is treated as source ID)              |
| `--local`              |         | Remove a local (file://) source (routingKey is treated as source ID)      |
| `--hard`               |         | Permanently delete a generic/local source (requires --generic or --local) |
| `--database-url <url>` |         | Use direct DB access instead of HTTP (offline mode)                       |

### `kici-admin source trigger-local`

Trigger a run against a local source (reads HEAD when --ref/--sha omitted)

Synopsis: `kici-admin source trigger-local <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option                    | Default                                       | Description                                                                          |
| ------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `--event <event>`         | `push`                                        | push \| pull_request                                                                 |
| `--ref <ref>`             |                                               | Git ref (default: repo HEAD branch)                                                  |
| `--sha <sha>`             |                                               | Commit SHA (default: repo HEAD)                                                      |
| `--before <sha>`          |                                               | Commit before the push; the changed files are before..sha (default: parent of --sha) |
| `--repo-full-name <name>` | `local/repo`                                  | owner/name identifier used in the payload                                            |
| `--base-url <url>`        | `http://localhost:4000`, env `KICI_ADMIN_URL` | Orchestrator base URL                                                                |

### `kici-admin source update`

Update a GitHub source

Synopsis: `kici-admin source update <routingKey> [options]`

**Arguments**

| Argument     | Required | Variadic | Description |
| ------------ | -------- | -------- | ----------- |
| `routingKey` | yes      | no       |             |

**Options**

| Option                        | Default | Description                                                                                                                                                                    |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--name <name>`               |         | New name                                                                                                                                                                       |
| `--private-key <pathOrValue>` |         | New private key (prefix with @ for file)                                                                                                                                       |
| `--webhook-secret <secret>`   |         | New webhook secret                                                                                                                                                             |
| `--from-env <varName>`        |         | Read new private key from environment variable                                                                                                                                 |
| `--stdin`                     |         | Read new private key from stdin                                                                                                                                                |
| `--org <orgId>`               |         | Move the source and its workflow registrations to this org (its runs use that org's contexts, secrets and trust policy)                                                        |
| `--github-url <url>`          |         | GitHub web URL of the server the App lives on (default: https://github.com); set it for GitHub Enterprise Server; https://github.com resets it (needs an unscoped admin token) |
| `--database-url <url>`        |         | Use direct DB access instead of HTTP (offline mode)                                                                                                                            |

### `kici-admin source update-generic`

Update a generic webhook source

Synopsis: `kici-admin source update-generic <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option                                | Default | Description                                                                                                 |
| ------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `--name <name>`                       |         | New name                                                                                                    |
| `--verification <method>`             |         | Verification method: hmac_sha256, bearer_token, ip_allowlist, none                                          |
| `--secret <value>`                    |         | New verification secret (prefix with @ for file)                                                            |
| `--from-env <varName>`                |         | Read verification secret from environment variable                                                          |
| `--stdin`                             |         | Read verification secret from stdin                                                                         |
| `--event-type-header <header>`        |         | Header name for event type extraction                                                                       |
| `--event-type-path <jsonpath>`        |         | JSONPath for event type extraction from body                                                                |
| `--idempotency-key-header <header>`   |         | Header name for idempotency key                                                                             |
| `--idempotency-key-path <jsonpath>`   |         | JSONPath for idempotency key from body                                                                      |
| `--dedup-window <seconds>`            |         | Dedup window in seconds                                                                                     |
| `--max-payload <bytes>`               |         | Maximum payload size in bytes                                                                               |
| `--allowed-events <events>`           |         | Comma-separated list of allowed event types                                                                 |
| `--strip-headers <headers>`           |         | Comma-separated list of headers to strip                                                                    |
| `--rate-limit <rpm>`                  |         | Rate limit in requests per minute                                                                           |
| `--preset <name>`                     |         | Universal-git preset                                                                                        |
| `--git-url-template <url>`            |         | Clone URL template                                                                                          |
| `--credential-ref <key>`              |         | Secret key name                                                                                             |
| `--credential-store <backend>`        |         | Secret backend name                                                                                         |
| `--credential-type <type>`            |         | Credential type: pat, basic, ssh                                                                            |
| `--credential-user <user>`            |         | Username for PAT/basic auth                                                                                 |
| `--ssh-host-key-policy <policy>`      |         | SSH host-key policy: accept-new, pinned                                                                     |
| `--ssh-known-hosts-pem <pathOrValue>` |         | Pinned SSH known_hosts (prefix with @ for file)                                                             |
| `--clear-git-config`                  |         | Revert this source back to a payload-only generic webhook                                                   |
| `--provider-type <type>`              |         | Provider implementation: generic (default) or local (a git repo on the agent filesystem cloned via file://) |
| `--json`                              |         | Emit raw JSON (the full source row) instead of formatted text                                               |

### `kici-admin source update-local`

Update a local filesystem (file://) source

Synopsis: `kici-admin source update-local <id> [options]`

**Arguments**

| Argument | Required | Variadic | Description |
| -------- | -------- | -------- | ----------- |
| `id`     | yes      | no       |             |

**Options**

| Option                   | Default | Description                                                   |
| ------------------------ | ------- | ------------------------------------------------------------- |
| `--name <name>`          |         | New name                                                      |
| `--path <dir>`           |         | New absolute repo base path on the agent filesystem           |
| `--clone-url-base <url>` |         | New git://\|http:// clone base (default: file://)             |
| `--json`                 |         | Emit raw JSON (the full source row) instead of formatted text |
| `--database-url <url>`   |         | Use direct DB access instead of HTTP (offline mode)           |

<!-- END GENERATED: kici-admin-sources -->
