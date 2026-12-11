/**
 * Inbound webhook verification dispatcher.
 *
 * Single entry point used by the orchestrator's chunked webhook.relay handler
 * to decide whether an inbound webhook is trusted before it enters the normal
 * processing pipeline. Dispatches by routing-key prefix to the appropriate
 * provider verification path:
 *
 * - `github:*`  -> reads the webhook secret from PgSecretStore at scope
 *                  `__source__/<sourceId>` and runs engine `verifySignature`
 *                  against the inbound `x-hub-signature-256` header (or the
 *                  signature header forwarded from Platform).
 * - `generic:*` -> looks up the source via GenericSourceManager, parses
 *                  `verification_method` + `verification_config`, and runs
 *                  the corresponding HMAC / bearer / API-key / IP-allowlist check via
 *                  `verifyGenericWebhook`. On `accepted` it also resolves
 *                  the event type from the source's `event_type_header` /
 *                  `event_type_path`, which only the orchestrator holds,
 *                  and the inputs of the source's allowed-events filter
 *                  and idempotency window.
 *
 * All four `WebhookRelayResult` outcomes are produced here:
 * - `accepted` when the source exists and the inbound signature/method passes.
 * - `rejected_signature` when the source exists but the signature does not match
 *   any rotation secret (or method-specific check fails).
 * - `rejected_unknown_source` when no row exists for the routing key (deleted,
 *   never created, or the prefix is for a provider that is not yet implemented).
 * - `rejected_misconfigured` when the source exists but its server-side state
 *   prevents verification (no secret stored, malformed verification_config JSON,
 *   etc). Operators should see this in metrics and fix the source config.
 *
 * The `reason` string returned alongside each rejection is non-secret-bearing
 * (no HMAC keys, bearer tokens, computed signatures); it is safe to surface in
 * `webhook.ack` reason field and in dashboards.
 */

import type { Kysely } from 'kysely';
import { createLogger, toErrorMessage } from '@kici-dev/shared';
import { verifySignature } from '@kici-dev/engine/webhook/signature';
import type { WebhookRelayResult } from '@kici-dev/engine';
import type { Database } from '../db/types.js';
import type { PgSecretStore } from '../secrets/pg-secret-store.js';
import type { GenericSourceManager } from './generic-sources.js';
import {
  parseVerificationConfig,
  verifyGenericWebhook,
  type VerificationConfig,
} from '../providers/generic/verification.js';
import { extractEventType, parseBody } from '../providers/generic/normalizer.js';
import { buildGenericDeliveryGate, type GenericDeliveryGate } from './generic-delivery-gate.js';

const logger = createLogger({ prefix: 'verify-inbound' });

/** Fixed org_id for source secrets in PgSecretStore (matches SourceStore). */
const SOURCE_ORG_ID = '__system__';

const DEFAULT_GITHUB_SIGNATURE_HEADER = 'x-hub-signature-256';

/** Verification result + non-secret-bearing diagnostic for the orchestrator ACK. */
export interface VerifyOutcome {
  result: WebhookRelayResult;
  reason?: string;
  /**
   * Event type resolved from the generic source's own config, on `accepted`
   * only. The Platform cannot read that config, so its relayed `event` is a
   * guess from fixed headers: `X-Event-Type`, else a forge event header, else
   * `default`. The relay processes this value instead.
   */
  event?: string;
  /**
   * The generic source's allowed-events and idempotency inputs, on `accepted`
   * only. The relay runs the delivery through this gate before the pipeline,
   * as the direct generic route does.
   */
  genericGate?: GenericDeliveryGate;
}

/** Inputs the orchestrator-side handler hands to the dispatcher. */
export interface VerifyInboundInput {
  /** Routing key including provider prefix (`github:<appId>`, `generic:<orgId>:<sourceId>`, ...). */
  routingKey: string;
  /** Reassembled raw body bytes from the chunked relay stream. */
  body: Buffer;
  /** Lowercased headers Platform forwarded for this inbound webhook. */
  headers: Record<string, string>;
  /**
   * Inbound HTTP signature header NAME (lowercased), e.g. `x-hub-signature-256`.
   * Null when the inbound HTTP request had no signature header at all (some
   * generic verification methods do not need it; HMAC paths reject in that case).
   */
  signatureHeaderName: string | null;
  /** Inbound HTTP signature header VALUE (the claimed signature). */
  signatureHeader: string | null;
  /** Inbound HTTP request client IP, for IP-allowlist verification. */
  clientIp: string | null;
}

export interface VerifyInboundDeps {
  /** Kysely DB handle for `sources` table lookups (github sources). */
  db: Kysely<Database>;
  /** Encrypted secret store for reading webhook secrets at `__source__/<sourceId>`. */
  secretStore: PgSecretStore;
  /** Manager for `generic_webhook_sources` rows. */
  genericSourceManager: GenericSourceManager;
}

/**
 * Run inbound verification for one webhook.
 *
 * Pure-ish: reads from the DB + secret store, but never throws — every error
 * path collapses into a `WebhookRelayResult`. The orchestrator handler is
 * waiting on a 5 s ACK budget and must not block on an exception.
 */
export async function verifyInboundWebhook(
  deps: VerifyInboundDeps,
  input: VerifyInboundInput,
): Promise<VerifyOutcome> {
  const { routingKey } = input;

  if (routingKey.startsWith('github:')) {
    return verifyGithub(deps, input);
  }
  if (routingKey.startsWith('generic:')) {
    return verifyGeneric(deps, input);
  }

  logger.warn('Unknown routing-key prefix', { routingKey });
  return {
    result: 'rejected_unknown_source',
    reason: `provider not implemented for routing key prefix`,
  };
}

/**
 * GitHub App webhook verification.
 *
 * Looks up the source by routing key, reads its webhook secret(s) from
 * PgSecretStore, and runs `verifySignature` from the engine. Supports
 * multi-secret rotation via `getGithubWebhookSecrets` returning an array;
 * any matching rotation secret accepts.
 */
async function verifyGithub(
  deps: VerifyInboundDeps,
  input: VerifyInboundInput,
): Promise<VerifyOutcome> {
  const { db, secretStore } = deps;
  const { routingKey, body, headers, signatureHeader, signatureHeaderName } = input;

  const source = await db
    .selectFrom('sources')
    .select(['id'])
    .where('routing_key', '=', routingKey)
    .executeTakeFirst();

  if (!source) {
    return {
      result: 'rejected_unknown_source',
      reason: 'no source row for routing key',
    };
  }

  let secrets: string[];
  try {
    secrets = await getGithubWebhookSecrets(secretStore, source.id);
  } catch (err) {
    logger.error('Failed to read webhook secret from PgSecretStore', {
      routingKey,
      sourceId: source.id,
      error: toErrorMessage(err),
    });
    return {
      result: 'rejected_misconfigured',
      reason: 'failed to read webhook secret from secret store',
    };
  }

  if (secrets.length === 0) {
    return {
      result: 'rejected_misconfigured',
      reason: 'no webhook secret stored for source',
    };
  }

  // GitHub webhooks ALWAYS send x-hub-signature-256. If Platform forwarded a
  // request without one, reject.
  const headerName = (signatureHeaderName ?? DEFAULT_GITHUB_SIGNATURE_HEADER).toLowerCase();
  const sig = signatureHeader ?? headers[headerName];
  if (!sig) {
    return {
      result: 'rejected_signature',
      reason: `missing signature header ${headerName}`,
    };
  }

  const bodyText = body.toString('utf8');
  for (const secret of secrets) {
    if (verifySignature(bodyText, sig, secret)) {
      return { result: 'accepted' };
    }
  }

  return {
    result: 'rejected_signature',
    reason: `no rotation secret matched ${headerName}`,
  };
}

/**
 * Generic webhook verification.
 *
 * Looks up the source row in `generic_webhook_sources`, parses its
 * verification config with the parser the direct generic route uses, and runs
 * the check via `verifyGenericWebhook`.
 *
 * For HMAC sources, the secret lives inside `verification_config.secret`
 * (encrypted at rest by the row owner; never sent to Platform).
 */
async function verifyGeneric(
  deps: VerifyInboundDeps,
  input: VerifyInboundInput,
): Promise<VerifyOutcome> {
  const { genericSourceManager } = deps;
  const { routingKey, body, headers, clientIp } = input;

  const source = await genericSourceManager.getByRoutingKey(routingKey);
  if (!source) {
    return {
      result: 'rejected_unknown_source',
      reason: 'no generic_webhook_sources row for routing key',
    };
  }

  let config: VerificationConfig;
  try {
    config = parseVerificationConfig(source.verification_method, source.verification_config);
  } catch (err) {
    logger.error('Malformed verification_config JSON', {
      routingKey,
      method: source.verification_method,
      error: toErrorMessage(err),
    });
    return {
      result: 'rejected_misconfigured',
      reason: 'malformed verification_config',
    };
  }

  const bodyText = body.toString('utf8');
  const ok = verifyGenericWebhook(bodyText, headers, config, clientIp ?? undefined);

  if (ok) {
    // The same resolution the orchestrator's direct generic route applies.
    const event = extractEventType(
      headers,
      parseBody(bodyText, headers['content-type']),
      source.event_type_header,
      source.event_type_path,
    );
    return {
      result: 'accepted',
      event,
      genericGate: buildGenericDeliveryGate(source, { event, headers, rawBody: bodyText }),
    };
  }

  return {
    result: 'rejected_signature',
    reason: `verification_method=${config.method} did not pass`,
  };
}

/**
 * Read all rotation webhook secrets for a github source from PgSecretStore.
 *
 * Today PgSecretStore stores a single `webhookSecret` key per source scope, so
 * this returns either an empty array (no secret stored) or a single-element
 * array. Returning an array keeps the caller's loop ready for future rotation
 * support (e.g. `webhookSecret_next` during a rolling rotation window) without
 * a second redesign.
 */
async function getGithubWebhookSecrets(
  secretStore: PgSecretStore,
  sourceId: string,
): Promise<string[]> {
  const scope = `__source__/${sourceId}`;
  const secrets = await secretStore.getSecrets(SOURCE_ORG_ID, scope);
  if (secrets.webhookSecret) {
    return [secrets.webhookSecret];
  }
  return [];
}
