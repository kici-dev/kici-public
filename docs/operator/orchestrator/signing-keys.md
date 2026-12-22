---
title: Provenance signing keys
description: Provision, rotate, and back up the orchestrator's build-provenance signing key
---

Your orchestrator is the root of trust for build provenance. It holds a
long-lived ES256 signing key, mints and signs each attestation's identity token
locally from its own run records, and publishes its own OIDC discovery + public
key set (JWKS). Builds therefore produce verifiable provenance with no dependency
on the hosted KiCI platform.

This page covers provisioning the key, choosing a custody backend, the discovery
endpoints, rotation and revocation, and the backup + loss-recovery runbook.

## Enabling orchestrator-owned signing

Set the orchestrator's provenance issuer to the public base URL where the
orchestrator's `.well-known` endpoints are reachable:

```bash
KICI_ORCHESTRATOR_PROVENANCE_ISSUER=https://orchestrator.example.com
```

When this is set, orchestrator-owned signing is **on**: on first use the
orchestrator generates (or loads) its signing key, mints and signs identity
tokens locally, verifies attestations at ingest against its own keys, and serves:

- `GET /.well-known/openid-configuration` — OIDC discovery (`issuer`, `jwks_uri`,
  `id_token_signing_alg_values_supported: ["ES256"]`, and `claims_supported`, which
  names every claim an ID token carries so a cloud trust policy can be written
  against the full set).
- `GET /.well-known/jwks.json` — the public key set (public halves only, safe to
  expose). This is what makes offline verification work.
- `POST /v1/verify-attestation` — a native online verify endpoint: submit a
  bundle and get a verdict against the orchestrator's live keys.

The issuer URL must be **stable and durable** — it is the identity of your
cluster's provenance. Changing it re-roots trust for future attestations.

In a clustered deployment every node reads the one cluster key from the shared
database, so any node's public endpoint serves the same JWKS.

With `db` custody, the cluster creates the key on first use. The Raft leader
creates it first. When no key is active after about two seconds, any node with
signing enabled creates it, so the key also appears when the leader runs with
signing disabled. When several nodes create a key at the same moment, one key
becomes active and every node signs with that key.

A node creates a key only when no key of any custody is active. A node with
`db` custody never replaces an active `aws-kms` or `command` key: it signs
nothing and logs an error that names the active key and its custody. Give every
node the same custody. To move a cluster from `aws-kms` or `command` custody to
`db`, restart every node with `KICI_ORCHESTRATOR_SIGNER_KIND=db`, then run
`kici-admin signing-key rotate` once.

When a step asks for an identity token and no key is ready, the orchestrator
waits up to 7.5 seconds for one. This is half of the agent's 15-second request
timeout, so the step always gets an answer before the agent gives up. If no key
is ready in that time, the step receives `{ deferred: true, code: 'unavailable' }`
instead of a token:

- [`ctx.attestProvenance`](../../user/provenance.md) freezes the statement, and
  the orchestrator retries the mint in the background until the key is ready.
  The attestation shows as `pending` until then.
- A step that calls [`ctx.kici.oidc.token()`](../../user/oidc.md) directly gets
  the deferred result and decides whether to fail or try again.

The orchestrator logs a warning when it defers a mint because no key is ready:
`provenance signing key is not provisioned; deferring the identity-token mint`.
The line names the job, the run, the agent, and whether the node is the Raft
leader. During a long outage it repeats at most once a minute and counts the
deferrals in between (`deferredSinceLastWarning`).

## Custody backends

Choose how the private key is held with `KICI_ORCHESTRATOR_SIGNER_KIND`:

| Kind           | Where the private key lives                                                                                                                                                                                                                    | When to use                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `db` (default) | Encrypted at rest in the orchestrator database, wrapped with your `KICI_SECRET_KEY` master key (the same posture as scoped secrets — the master key lives in your environment, never in the database, so a database backup alone cannot sign). | The simplest option; HA, backup/restore, and air-gap all work out of the box.                                                                 |
| `aws-kms`      | AWS KMS (an asymmetric ECC_NIST_P256 key). The private key never leaves KMS.                                                                                                                                                                   | You already run KMS and want hardware-backed custody. Set `KICI_ORCHESTRATOR_KMS_KEY_ARN`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`. |
| `command`      | Anywhere your signing command can reach (GCP KMS, Azure Key Vault, Vault transit, a PKCS#11 HSM — anything).                                                                                                                                   | You want a KMS/HSM KiCI does not ship a built-in for. Set `KICI_ORCHESTRATOR_SIGNER_COMMAND`.                                                 |

### The `command` signer contract

The orchestrator invokes your command with a subcommand on `argv`:

- `<command> get-public-jwk` — write the public key as a JWK JSON object (an EC
  P-256 key) to stdout.
- `<command> sign` — read the base64 of the bytes to sign from stdin, write the
  base64 of the JOSE-raw (`r||s`, 64-byte) ES256 signature to stdout.

The command is operator-controlled configuration, never attacker-controlled — the
same trust level as any other orchestrator setting. This is a stable extension
point: with it you get any KMS/HSM backend with no per-cloud code in KiCI.

## The private key is non-exportable by design

There is **no export of private key material and no import**. For `db` custody the
private key is generated in encrypted-at-rest custody and imported non-extractable
into the running process; for `aws-kms` / `command` custody it never exists inside
KiCI at all. Only the **public** key set is exportable. This is both simpler and
strictly more secure — see the loss-recovery runbook below for why losing the
private key is only a routine rotation, not data loss.

## Managing keys

Use `kici-admin signing-key`:

```bash
kici-admin signing-key list                     # kid / status / created_at
kici-admin signing-key generate                 # generate the initial db key (no-op if one is active)
kici-admin signing-key rotate                   # generate a new db key and activate it (old → retiring)
kici-admin signing-key retire <kid>             # move a retiring key to retired (stays in the JWKS)
kici-admin signing-key revoke <kid> --reason r  # distrust a compromised key (removed from the JWKS)
kici-admin signing-key export --public --out f  # write the { issuer, jwks } backup / air-gap artifact
```

`signing-key list` reads the orchestrator database when you pass
`--database-url` or set `KICI_DATABASE_URL`. With neither, it reads the admin
API (`GET /api/v1/admin/signing-keys`) of the orchestrator at `KICI_ADMIN_URL`
/ `--url`, with the token from `KICI_ADMIN_TOKEN` / `--token`. Both modes print
the same output. The admin API needs an unscoped token with the `secret.read`
permission (the `owner` and `admin` roles). It returns each key's `kid`,
`status`, `alg`, `signer_kind`, `key_ref`, `activated_at` and `created_at`,
and never key material. The other subcommands read and write the database only.

### Key lifecycle

- **active** — the one current signing key.
- **retiring** — just rotated out; still served in the JWKS during the overlap so
  in-flight short-lived tokens minted just before rotation still verify.
- **retired** — no longer signs, but its public half **stays in the JWKS
  indefinitely** so every historical attestation it signed keeps verifying.
- **revoked** — compromised; **removed** from the JWKS. Everything it signed
  becomes unverifiable. Revoke only a genuinely compromised key.

## Backup and loss recovery

The catastrophe boundary is the **public key set, not the private key**.
Verification only ever needs the public key for the `kid` that signed a bundle,
and an attestation is signed once and never re-signed. Therefore:

- **Losing the private key forces a routine rotation, not data loss.** Generate a
  fresh key (`kici-admin signing-key rotate`); its public half is appended to the
  retained set and the old `kid` goes `retiring` and stays in the JWKS, so all of
  its history keeps verifying. The only cost is a new `kid` for future
  attestations.
- **The only irreversible loss is losing the accumulated public JWKS** (for
  example, total database loss with no backup) — historical attestations then
  become unverifiable forever.

So back up the **public JWKS**, which is the easy asset: it is non-secret, so it
replicates freely. Three independent survival channels:

1. **Database backup** includes the signing-keys table (public + encrypted
   private material). Fold it into your regular database backup runbook.
2. **`kici-admin signing-key export --public`** emits the `{ issuer, jwks }` file
   — the recommended out-of-band backup, which also doubles as the air-gap verify
   trust-root artifact (one artifact, two jobs). Being non-secret, copy it
   anywhere (version control, object storage, paper).
3. Keep the **master key** (`KICI_SECRET_KEY`) as an out-of-band operator
   responsibility (same as scoped secrets). KMS / external-signer custody removes
   even that concern — the private key never exists outside the KMS/HSM.

## Master-key rotation

Under `db` custody the private signing key is stored AES-256-GCM-wrapped with
the orchestrator's master key (`KICI_SECRET_KEY`) — the same posture as scoped
secrets. So a master-key rotation is a signing-key event, even though the
signing key itself does not change:

- **`kici-admin rotate-key` re-encrypts `orchestrator_signing_keys`** along with
  every other master-key-wrapped store. Its summary reports the count as
  `Re-encrypted N provenance signing keys.` — a zero there on a deployment with
  signing enabled means the sweep did not reach the key the next boot has to
  unwrap. The sweep covers **every** row, not only the active one, so a retired
  or revoked `kid` keeps unwrapping and its historical bundles keep verifying.
- **A key still sealed under the previous master key self-heals at boot** while
  `KICI_SECRET_KEY_OLD` (or `KICI_SECRET_KEY_FILE_OLD`) is configured: the
  orchestrator re-encrypts it under the current key and logs
  `provenance signing key was sealed under the old master key — re-encrypted
under the current key (self-heal)`.
- **A key neither master key opens does not stop the boot.** The orchestrator
  logs `provenance signing key cannot be loaded; mints will defer until fixed`,
  with an error naming the store and the recovery, and every mint defers until
  the key opens. Restore the previous key as `KICI_SECRET_KEY_OLD`, restart,
  then re-run `kici-admin rotate-key`.

After retiring the old master key, confirm the orchestrator still serves
`/.well-known/jwks.json` with the same `kid` it served before — that is the
check that proves the key survived the rotation.

External custody (`aws-kms`, `command`) is unaffected: the private key never
enters the database, so the master key wraps nothing to rotate.

Full procedure: [secret management → key rotation](../security/secrets.md#rotation-procedure).

## Verifying against your orchestrator

`kici verify-attestation` defaults its trust root to the configured orchestrator,
so the common case needs no flag. The orchestrator URL must use `https://` or a
loopback address: the command refuses a plain `http://` URL on another host,
because an attacker on the network can replace the signing keys, unless you add
`--allow-insecure-trust-root`. For air-gapped verification, export the
trust-root file once and pass it with `--trust-root <file>`:

```bash
kici-admin signing-key export --public --out kici-trust-root.json
kici verify-attestation ./dist/app.tgz --bundle ./app.tgz.kici.json \
  --trust-root ./kici-trust-root.json
```

See [build provenance and attestations](../../user/provenance.md) for the full
verify story and the three verification paths. See
[workload identity with OIDC](../../user/oidc.md) for the exchanges that trust
this issuer.
