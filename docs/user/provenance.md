---
title: Build provenance and attestations
description: Generate and verify signed SLSA provenance for the artifacts your workflows build
---

Build provenance is a signed, verifiable statement of **what produced an
artifact** — the source repository, commit, ref, workflow path, and builder that
ran. When a workflow step attests an artifact, KiCI records that statement,
signs it, and makes it retrievable so anyone can later prove the artifact came
from a specific KiCI run and was not swapped along the way.

This is the same idea behind supply-chain attestation systems like
[SLSA](https://slsa.dev/spec/v1.0/provenance): a downstream consumer (a release
gate, a security audit, a `"show me the provenance"` request) can verify the
artifact's origin without trusting the person who handed it over.

## What an attestation contains

An attestation is a self-contained bundle holding three things:

- An **in-toto SLSA v1.0 statement** describing the build: the subject artifact
  (name + content digest) and the provenance predicate (source repository,
  commit, ref, workflow, run/job identifiers, timestamps).
- A **[DSSE](https://github.com/secure-systems-lab/dsse) signature** over that
  statement, made with an ephemeral signing key generated for the run.
- A short-lived **OIDC identity token** issued by your **orchestrator** that
  binds the signature to the build identity. The token's identity claims
  (`repository`, `ref`, `sha`, run/job ids) are derived by the orchestrator from
  the run itself — a step cannot forge them.

The orchestrator owns the provenance root of trust: it holds its own long-lived
ES256 signing key, mints and signs the identity token **locally** from its own
run records, and publishes its own OIDC discovery + public key set (JWKS). Builds
therefore produce verifiable provenance with **no dependency on the hosted KiCI
platform** — the availability, sovereignty, and air-gap story all follow from
this.

Because the bundle carries the identity token and the public signing key, it is
**offline-verifiable**: a verifier checks it against the orchestrator's published
signing keys with no per-attestation online lookup.

## Attesting an artifact in a workflow

Call `ctx.attestProvenance({ subject })` from a step after you have produced the
artifact:

```typescript
import { workflow, job, step, push } from '@kici-dev/sdk';

export default workflow('release', {
  on: push({ branches: ['main'] }),
  jobs: [
    job('publish', {
      runsOn: 'linux',
      steps: [
        step('build', async (ctx) => {
          await ctx.$`npm pack`;
        }),
        step('attest', async (ctx) => {
          const result = await ctx.attestProvenance({
            subject: { name: 'my-pkg-1.2.3.tgz', path: 'my-pkg-1.2.3.tgz' },
          });
          ctx.log.info(
            result.deferred
              ? `Attestation deferred for ${result.subjectDigest}`
              : `Attestation stored at ${result.storageKey}`,
          );
        }),
      ],
    }),
  ],
});
```

The **subject is caller-supplied** — you name the artifact and give KiCI either a
path or a precomputed digest:

- `{ name, path }` — a path relative to the step working directory. KiCI reads
  the file and computes its SHA-256 digest.
- `{ name, digest }` — a precomputed digest. For a container image, pass the OCI
  manifest digest your build tool emitted:

  ```typescript
  await ctx.attestProvenance({
    subject: { name: 'ghcr.io/acme/app', digest: { sha256: '<manifest-digest>' } },
  });
  ```

The identity token is fetched and masked in logs automatically — you never
handle it. The call returns `{ storageKey, subjectDigest, bundleMediaType }`
identifying the stored bundle. When the orchestrator cannot mint the identity
token right then, the call returns `{ deferred: true, subjectDigest, statementHash }`
instead. The job stays green, and the orchestrator completes the attestation later
(see [deferred attestations](../architecture/security/provenance.md#deferred-attestations-attest-later)).

`ctx.attestProvenance` builds on the run's OIDC
identity token; to mint that token yourself and exchange it with Cloudsmith,
AWS, or any OIDC-federated service, see
[Workload identity with OIDC](./oidc.md).

`ctx.attestProvenance` is only available inside a running job step; calling it
outside one rejects with a clear error. `kici run --local` runs are supported:
the offline local dev plane signs with a dev identity under the
clearly-non-production issuer `kici-local`, and those bundles verify against a
trust root exported with `kici local trust-root`.

## Verifying an attestation

Verify a bundle with the `kici verify-attestation` command. It establishes the
full chain offline: the identity token verifies against the trusted issuer's
JWKS, the DSSE signature verifies against the bundled signing key, and the
statement's build context must match the token's identity claims (a mismatch is
a hard failure).

```bash
kici verify-attestation [artifact] --bundle <path-or-url> [--trust-root <url-or-file>]
```

### Which trust root do I use?

The trust root is **your orchestrator's provenance issuer**. The orchestrator owns
the provenance signing key and publishes its own JWKS. That is the **default**:
omit `--trust-root` and the verifier checks the bundle against the orchestrator
URL in the `endpoint` field of the CLI config file (`~/.kici/config`). `kici login`
does not set that field; it records only the Platform endpoint. With no
`endpoint` and no `--trust-root`, the command stops and tells you to supply one.
Verify in either of these ways; offline is always the primary one:

1. **Offline against a JWKS / trust-root file (air-gap)** — export the
   `{ issuer, jwks }` file once with `kici-admin signing-key export --public` and
   verify against it with `--trust-root <file>`. No network needed at verify time.
2. **Directly online against your orchestrator** — the default: the verifier
   resolves your orchestrator's discovery → JWKS. You can also POST a bundle to
   the orchestrator's native `POST /v1/verify-attestation` endpoint for a verdict
   against its live keys (fresh rotations / revocations included).

You pass `--trust-root` to verify against a different environment or, most
commonly, an offline `{ issuer, jwks }` file for air-gapped checks.

### Why you supply it out-of-band

The verifier already resolves a sensible default, so why is naming the trust
root a supported step at all -- why not let the verifier read the issuer from
the token? Because the issuer named **inside** a token cannot be trusted. A
forged bundle could carry a token that names `iss: https://attacker.example`
_and_ bundle a key set that "verifies" it. That makes the whole signature chain
circular and self-attesting. The verifier
therefore pins to an issuer you supply out-of-band and checks the token against
_that_ — the bundle is verified against a key set you trust, not one it shipped
with. Naming the trust root is a security requirement, not a multiple-choice
question.

To override the default, supply the trusted issuer via `--trust-root`, in one of
two forms:

- **Online — an HTTPS issuer URL.** The verifier fetches
  `<url>/.well-known/openid-configuration`, reads its `issuer` and `jwks_uri`,
  and fetches the JWKS. The token's `iss` is pinned to the discovery document's
  `issuer`.
- **Offline — a self-contained trust-root file.** A local JSON file with the
  issuer and JWKS inlined, for air-gapped verification:

  ```json
  {
    "issuer": "https://platform.example/issuer",
    "jwks": {
      "keys": [
        { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "alg": "ES256", "kid": "..." }
      ]
    }
  }
  ```

A trust-root URL must use `https://` or a loopback address (`localhost`,
`127.0.0.1`, `[::1]`). `kici verify-attestation` refuses a plain `http://`
trust root on another host, and also a discovery document that points the JWKS
at one, or a redirect from `https://` to one. An attacker on the network can
replace the signing keys that such a URL serves, and then a forged bundle
verifies. The command exits `1` and writes the reason to stderr. Use an
`https://` trust root or a trust-root file. To accept the risk, add
`--allow-insecure-trust-root`: the command then verifies and writes a warning to
stderr.

Pass an optional `[artifact]` to also digest-check the file against the
attestation subject — this is what binds the attestation to a specific set of
bytes. Omit it to verify the signatures and identity only. Use `--json` for a
machine-readable result. The command exits `0` when everything verifies and `1`
when it does not (or on an error such as a missing flag or unreachable trust
root).

```bash
# Default: verify against your configured orchestrator (no --trust-root needed):
kici verify-attestation ./dist/app.tgz --bundle ./app.tgz.kici.json

# Override the trust root to verify against a specific issuer:
kici verify-attestation ./dist/app.tgz \
  --bundle ./app.tgz.kici.json \
  --trust-root https://platform.example/issuer

# Air-gapped: verify against a self-contained trust-root file:
kici verify-attestation ./dist/app.tgz \
  --bundle ./app.tgz.kici.json \
  --trust-root ./kici-trust-root.json
```

The full flag reference is in the [CLI reference](./cli/notifications-and-diagnostics.md#kici-verify-attestation).

## Viewing attestations in the dashboard


## Browsing attestations across runs

The **Attestations** page (in the org sidebar) lists every build-provenance
attestation your organization has produced — not just one run's. It is the
supply-chain audit surface: look up "who built `sha256:…`?" by digest, or browse
and filter every attestation across all runs.


The status badge here is the **server-side verdict**, computed once when the
attestation was recorded (verify-at-ingest) — so the list stays fast at any
size. `verified` means the signature, build identity, and build context all
checked out against the provenance issuer; `failed` means verification ran and
the bundle did not pass; `unverifiable` means no verdict could be computed (no
provenance issuer configured, or its keys could not be read — not a forgery
signal); `pending` means the verdict has not been computed yet.

A `pending` row is one still waiting to be minted — the attestation was signed
at build time, but attaching its identity token has not completed yet. Those
rows carry a **Retry** button that asks your orchestrator to mint that run's
outstanding attestations immediately, and the page header offers **Retry
pending** to do the same across every pending run. Only one retry runs at a
time — the other retry buttons are unavailable until it finishes.

Retrying is safe to repeat while the mint is only temporarily unavailable: the
row stays pending and the next retry tries again. A mint that is definitively
rejected — for example the run's records are no longer there to bind the
attestation to — is terminal: the row stops being retried, and re-arming it is
an operator action (`kici-admin attestations retry --include-rejected`).

Opening a row leads to the **attestation detail page**:


## See also

- [Workload identity with OIDC](./oidc.md) — minting the identity token
  yourself and exchanging it with an external service.
- [SDK runtime reference](./sdk/runtime.md) — the `ctx.attestProvenance` step
  API in full.
- [CLI reference](./cli/notifications-and-diagnostics.md#kici-verify-attestation) — every
  `kici verify-attestation` flag and exit code.
