---
title: CLI authentication
description: Authenticate the KiCI CLI with browser OAuth or the device flow
---

The KiCI CLI supports two authentication methods: browser-based OAuth (default) and the device authorization flow (for headless environments). Both store a personal access token (PAT) in the local config file.

## Authentication methods

### Browser OAuth (default)

The default `kici login` flow:

1. Opens your default browser to the KiCI identity provider
2. You authenticate in the browser
3. The CLI receives a token via localhost callback
4. A personal access token (PAT) is created and stored locally

```bash
kici login
```

The CLI auto-detects headless environments (SSH sessions, CI runners, containers) and switches to device flow automatically. On WSL, `kici login` opens your Windows browser when Windows interop is reachable. If interop is not reachable (it is disabled, or the Windows drive is not mounted), the CLI falls back to the device flow rather than waiting for a browser that cannot open.

### Device flow (headless)

For environments without a browser (SSH, remote servers):

```bash
kici login --device
```

This displays a URL and a code. Open the URL on any device, enter the code, and authenticate. The CLI polls for completion.

### Non-interactive environments

`kici login` needs a person to approve the sign-in. For a CI/CD pipeline, mint a PAT on your own machine with [`kici pat create`](./cli/account-and-org.md#kici-pat-create). Then write the config file in the pipeline before you run `kici`:

```bash
mkdir -p ~/.kici
printf '{ "pat": "%s", "platformEndpoint": "https://api.kici.dev", "activeOrgId": "%s" }\n' \
  "$KICI_PAT" "<your-org-id>" > ~/.kici/config
chmod 600 ~/.kici/config
```

Set `KICI_CONFIG_DIR` to keep the file in a different directory.

## kici logout

Revoke your PAT and clear local authentication:

```bash
kici logout
```

This:

1. Revokes the PAT on the server (preventing further use)
2. Detaches the local dev plane if it is attached, so a logged-out user is not left with a hybrid plane holding an orphaned orchestrator key
3. Clears the auth fields from the local config file — the PAT, its id and expiry, your email, and the active organization
4. Preserves the connection settings (per-org default clusters, Platform endpoint, orchestrator endpoint, OIDC issuer, the orchestrator saved by `kici connect`, and the deprecated routing key)

Server revocation is best-effort: if the network call fails, the local config is still cleared.

## Organization management

### List organizations

```bash
kici org list
```

Shows all organizations you belong to, with your role in each. The active organization is marked with an asterisk.

### Switch active organization

```bash
kici org use <name-or-id>
```

Name matching is case-insensitive. You can also use the organization ID directly.

The active organization is both the scope for org-scoped commands (`kici runs list`, `kici diagnostics`, `kici secrets list`, …) **and** the default target for `kici run remote`. After `kici login` and `kici org use <org>`, `kici run remote` dispatches to that org through the Platform — that is the complete path to a remote run. Override the target for a single run with `kici run remote --org <id>`. Without a Platform account, [`kici connect`](./cli/account-and-org.md#kici-connect) sends runs straight to an orchestrator instead (see [Direct mode](./cli/runs-and-approvals.md#direct-mode)).

If an organization has more than one connected orchestrator cluster, set its default cluster once with `kici orchestrators use <name>` (list them with `kici orchestrators list`). `kici run remote` then targets that cluster unless you pass `--orchestrator <name>`. With a single connected orchestrator the cluster is selected automatically.

### Show current organization

```bash
kici org current
```

Displays the currently active organization name and ID.

## Auth status

`kici doctor` reports your login state: its `login` row checks for stored,
unexpired Platform credentials, and its `token-live` row probes the token
against the Platform:

```bash
kici doctor
```

`kici org current` shows only the active organization: its name when your PAT
can fetch it, else its ID. PAT expiry and the full list of your tokens are
managed from the dashboard (see "Dashboard management" below).

## Personal access tokens

Personal access tokens (PATs) are created automatically when you log in via OAuth. You can also mint one with [`kici pat create`](./cli/account-and-org.md#kici-pat-create), and create and manage PATs through the dashboard.

### How PATs work

- **User-scoped**: PATs work across all organizations you belong to
- **120-day default expiry**: Configurable when creating from the dashboard or with `kici pat create --expires-in-days <n>` (1 to 365 days)
- **Named per machine**: Each login creates a PAT named after the machine hostname
- **Permission inheritance**: PATs inherit your effective role permissions in each org

### PATs vs API keys

|            | Personal access tokens                     | API keys        |
| ---------- | ------------------------------------------ | --------------- |
| Scope      | User (cross-org)                           | Organization    |
| Prefix     | `kici_pat_`                                | `kici_sk_`      |
| Created by | CLI login, `kici pat create`, or dashboard | Dashboard       |
| Expiry     | 120 days (default)                         | No expiry       |
| Use case   | Developer CLI access                       | CI/CD pipelines |

### Dashboard management

Create, view, and revoke PATs from the dashboard:

1. Click your avatar in the sidebar
2. Select **Account settings**
3. Navigate to the **Personal access tokens** tab

From here you can:

- Create PATs with custom names and expiry periods
- View active PATs with their prefixes and expiry dates
- Revoke PATs that are no longer needed

## Reaching the Platform API directly

The Platform exposes a versioned REST API under `/api/v1/*`. The same endpoints back the dashboard SPA, the `kici` CLI, and any third-party automation. There is no separate "public" surface — the dashboard's API is the API.

### Base URL

The hosted KiCI Platform serves the API at `https://api.kici.dev/api/v1/`. The dashboard at `app.kici.dev` calls this host too. If you log in against another KiCI environment (`--platform-endpoint` or `KICI_PLATFORM_URL`), use that endpoint as the base instead. For that login, `kici login` reads the identity provider the endpoint publishes at `/api/v1/cli/login-config`, unless you pass `--oidc-issuer`.

`/api/v1/*` requires authentication (see below), except two public reads: `/api/v1/billing/plans` and `/api/v1/cli/login-config`. `/health`, `/metrics`, and `/ws` (WebSocket) sit outside that prefix and have their own access posture (`/metrics` is meant for Prometheus scrape, not public exposure).

### Authentication

Every request to `/api/v1/*` carries an `Authorization: Bearer <token>` header. The Platform routes on the prefix:

| Prefix      | Token type            | Created via                                      | Scope            |
| ----------- | --------------------- | ------------------------------------------------ | ---------------- |
| `kici_pat_` | Personal access token | `kici login` or dashboard                        | User (cross-org) |
| `kici_sk_`  | User API key          | Dashboard → Settings → API keys                  | Org              |
| `kici_sa_`  | Service account key   | `POST /api/v1/orgs/:customerId/service-accounts` | Org              |
| (other)     | OIDC JWT              | OIDC login (browser SPA)                         | User (cross-org) |

The Platform validates an OIDC JWT against the keys its issuer publishes (JWKS), and refuses any other token with 401. All `kici_*` tokens are validated by SHA-256 hash lookup against the Platform DB. See [RBAC: authentication methods](../architecture/security/rbac.md#authentication) for the full model.

> **Note:** `kici_ok_` keys are **not** for the HTTP API — they authenticate orchestrator-to-Platform WebSocket connections only. Use `kici_sk_` (or `kici_pat_`) for HTTP calls.

### Permissions

Tokens authenticate; RBAC authorizes. Every org-scoped route first verifies that you are a member of the target org, then checks that you hold the permission (resource and level) the route requires. The 18 resources and 5 levels are documented in [RBAC](../architecture/security/rbac.md#permission-model). User API keys carry their own permission matrix bounded above by the creator's effective permissions; PATs inherit the user's role permissions (or are capped further by their `scopes` field).

### Configurable surfaces

The dashboard is a browser SPA on top of the same `/api/v1/*` surface, so nearly everything you can configure in the dashboard you can configure over HTTP. The exception is a short list of routes that only a **browser session** may call, marked † below. The mounted route groups include:

- **Auth & identity:** `/cli/exchange-token`†, `/pats`, `/user`, `/identity-links`, `/identity-links/:id` (DELETE)†, `/github-oauth`, `/auth/github/link`†, `/invites`, `/invites/pending`, `/invites/token-preview`†, `/invites/:inviteId/{accept,decline}`†
- **Org & membership:** `/orgs` (POST)†, `/orgs/:customerId`, `/orgs/:customerId/{members,roles,api-keys,orchestrator-keys,service-accounts,billing,trust-policies}`
- **Workflows & runs:** `/orgs/:customerId/{runs,registrations,workflows,held-runs,contexts,secrets,global-workflows}`
- **Webhooks & event log:** `/orgs/:customerId/{sources,webhook-endpoints,event-log}`
- **Diagnostics & activity:** `/orgs/:customerId/{diagnostics,activity,access-log}`

**† Browser session only.** These routes answer **403** with `This endpoint requires an interactive login` to a `kici_pat_`, `kici_sk_` or `kici_sa_` token. They are the routes that create an organization, look up or answer an invite sent to your email, and unlink a provider identity. They also start a GitHub account link and exchange your session for a personal access token. Each mints a credential wider than the credential presenting it, acts on an invite bound to your email address, or changes which organizations and provider identities your account reaches. A `kici_sk_` or `kici_sa_` token is bound to one organization and one permission set, so letting it take those actions would hand it access it was never granted. Do them in the dashboard, or with `kici login`, which runs the browser flow for you.

`POST /pats` is the one route in between: it accepts a browser session **or** an existing `kici_pat_` (so `kici pat create` keeps working), and refuses `kici_sk_` and `kici_sa_`. A token minted from another token can never be wider than that token. The new token is capped by your own permissions **and** by the scopes of the token you called with, whether or not you pass `permissions` explicitly. Mint from an unscoped session when you need a broader token.

The full route tree is the source of truth — every method, request schema, and response schema is enumerated server-side. There is currently no auto-generated OpenAPI spec.

### Calling the API

Two short examples — replace the token and organization id with your own.

**curl (PAT or API key):**

```bash
TOKEN="$(jq -r .pat ~/.kici/config)"   # the config file is JSON; or paste a kici_sk_…
ORG="<your-org-id>"
curl -sS \
  -H "Authorization: Bearer $TOKEN" \
  "https://api.kici.dev/api/v1/orgs/$ORG/runs?limit=5" | jq
```

**Browser console (after dashboard login):**

Mint a personal access token and pass it explicitly. Do not script against the
dashboard's own session token. That token is short-lived and tied to your
identity-provider session, so anything built on it stops working at the next
renewal or sign-out.

```js
// kici pat create --name console --expires-in-days 1   → prints the token
const token = 'kici_pat_...';
const res = await fetch('https://api.kici.dev/api/v1/orgs/<your-org-id>/runs?limit=5', {
  headers: { Authorization: `Bearer ${token}` },
});
console.log(await res.json());
```

### Rate limits and body size

There is no rate limit per token. Some route groups have a protective limit per organization and per user, and answer **429** with a `Retry-After` header when you go over it:

- The run read routes (`/orgs/:customerId/runs…`).
- The metric query routes, at 60 requests a minute.
- Issue-report uploads (`kici report --upload`), at 10 a minute.

A single global body-size cap applies to webhook ingress and dashboard API requests alike.

### Audit trail

Every `/api/v1/*` mutation that touches tenant-plane data is recorded in the upstream tenant-plane audit log, stamped with the actor (user, API key, service account, or upstream operator on a break-glass support read). Reads on customer data go through the orchestrator over the WebSocket proxy and land in the orchestrator's `access_log` table. See [Audit log](../operator/security/audit-log.md) for the orchestrator schema and the dashboard's "Activity" page for the federated view.

## Token storage

The CLI stores authentication data in `~/.kici/config` with `0600` permissions (owner read/write only). The config file contains:

- PAT token, its server-side id, and its expiry date
- The email address from your OIDC token
- Active organization ID
- Per-org default orchestrator clusters
- Platform endpoint URL, orchestrator endpoint URL, and the OIDC issuer the PAT was minted against
- The orchestrator URL and token saved by `kici connect`
- The routing key written by `kici login --routing-key`, which no command reads (deprecated; `kici doctor` warns when it is present)

The web dashboard holds none of these. It keeps only the tokens of your current
sign-in, in browser storage for the tab's origin. It does not request offline
access, so those tokens die with your identity-provider session instead of
staying valid for weeks. Its origin also serves a Content-Security-Policy that
restricts which scripts run and which hosts the page may contact.

## Troubleshooting

### Browser doesn't open

If `kici login` can't open a browser:

- Copy the authorization URL the CLI prints under `If it does not open, visit:` and open it in any browser — the CLI keeps waiting for the callback for up to 5 minutes (see [Browser callback never arrives](#browser-callback-never-arrives) if it never lands)
- Use `kici login --device` for the device flow
- Or set the `KICI_BROWSER_CMD` environment variable to your browser command (e.g., `KICI_BROWSER_CMD='firefox {url}'`)

### Browser callback never arrives

If the browser opens and you complete sign-in, but `kici login` keeps waiting:

- The CLI is waiting on a callback to `127.0.0.1`. A corporate firewall, an unusual loopback policy, or a WSL `portproxy` rule can block it.
- After 90 seconds of waiting the CLI prints a reminder that `kici login --device` needs no callback. It is safe to ignore if you are still signing in. After 5 minutes it gives up with `Authentication timed out after 5 minutes`.
- Retry with `kici login --device` — the device flow needs no local callback.
- If you must keep the browser flow, set `KICI_CALLBACK_PORT` to a fixed port your firewall allows.

### Callback port already in use

If `KICI_CALLBACK_PORT` names a port something else is already listening on, `kici login` stops immediately and names the port instead of hanging or crashing.

It deliberately does **not** pick another port for you. A fixed port is something you set on purpose — usually because a firewall rule or a WSL `portproxy` entry allows exactly that one. Binding somewhere else would hand the browser a callback URL nothing can reach, and you would wait out the full 5-minute timeout instead of seeing a clear error.

Two ways forward:

- Free the port (stop whatever holds it) or point `KICI_CALLBACK_PORT` at a different free port your firewall allows.
- Run `kici login --device` — the device flow needs no local callback at all.

A port below 1024 fails the same way, with a permissions message rather than an "in use" one: those ports need elevated privileges. Pick a port above 1024. A value that is not a port number at all — non-numeric, negative, or above 65535 — is rejected before the login starts, naming the value you set.

### Device code expired

This is the device flow's own expiry, not the browser flow's callback timeout above.

The device code is issued by the identity provider, which also sets how long it lives. The CLI prints the lifetime with the code (`Code expires in N minutes`) and polls until you approve or the code expires. On expiry it stops with `Device code expired`. If that happens:

- Run `kici login --device` again to get a new code
- Ensure you're using the correct URL displayed by the CLI

### Expired PAT

If you see "Personal access token has expired":

- Run `kici login` to create a new PAT
- The old expired PAT is automatically superseded

### "Not a member" errors

If authenticated commands return 403:

- Check your active org: `kici org current`
- List available orgs: `kici org list`
- Switch to the correct org: `kici org use <name>`

### Connection refused

If the CLI can't reach the server:

- Verify the endpoint: check `~/.kici/config` for the correct URL
- Test connectivity: `curl <your-platform-url>/health`
