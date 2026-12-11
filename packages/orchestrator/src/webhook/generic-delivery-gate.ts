/**
 * The allowed-events filter and the idempotency window of a generic webhook
 * source.
 *
 * The orchestrator's direct generic route, the live Platform relay and the
 * overflow replay of a relayed delivery all run this gate, so a source filters
 * and deduplicates its deliveries the same way whichever URL the sender posts
 * to. A filtered or deduplicated delivery leaves an info log line on the relay
 * and, for a duplicate, the dedup-hit metric. Only the overflow replay writes
 * an `event_log` row for it: the replayed delivery already has a `shed` row,
 * and the replay replaces that row with the gate's verdict.
 */
import { z } from 'zod';
import { createLogger } from '@kici-dev/shared';
import type { GenericWebhookSource } from '../db/types.js';
import type { GenericSourceManager } from './generic-sources.js';
import type { WebhookInfo } from './handler.js';
import { getNestedValue } from '../providers/generic/normalizer.js';
import { dedupHitsTotal } from '../metrics/prometheus.js';
import { WebhookIngestOutcome } from '../pipeline/process-webhook.js';

const logger = createLogger({ prefix: 'generic-delivery-gate' });

/** The gate inputs of one delivery, resolved from its source and request. */
export interface GenericDeliveryGate {
  sourceId: string;
  idempotencyKey: string | null;
  /** Why the source's allowed-events filter refuses the delivery; null when it passes. */
  filteredReason: string | null;
}

export const GenericGateVerdict = z.enum(['pass', 'duplicate', 'filtered']);
export type GenericGateVerdict = z.infer<typeof GenericGateVerdict>;

type GateSource = Pick<
  GenericWebhookSource,
  'id' | 'provider_type' | 'allowed_events' | 'idempotency_key_header' | 'idempotency_key_path'
>;

type GateSourceManager = Pick<GenericSourceManager, 'checkIdempotency' | 'markIdempotency'>;

/** Resolve the gate inputs of a delivery whose event is known. */
export function buildGenericDeliveryGate(
  source: GateSource,
  delivery: { event: string; headers: Record<string, string>; rawBody: string },
): GenericDeliveryGate {
  return {
    sourceId: source.id,
    idempotencyKey: genericIdempotencyKey(source, delivery.headers, delivery.rawBody),
    filteredReason: genericFilteredReason(source, delivery.event),
  };
}

/**
 * Why the source's allowed-events filter refuses `event`; null when it passes.
 * A `local` source has no filter: its event comes from `x-event-type`, and the
 * filter belongs to `generic` sources.
 */
export function genericFilteredReason(source: GateSource, event: string): string | null {
  if (source.provider_type === 'local') return null;
  const allowedEvents = parseAllowedEvents(source.allowed_events);
  if (allowedEvents === null || allowedEvents.length === 0) return null;
  return allowedEvents.includes(event) ? null : `Event '${event}' not in allowed list`;
}

/**
 * The delivery's idempotency key: the source's configured header, then its
 * configured body path, then the fallback headers.
 */
export function genericIdempotencyKey(
  source: GateSource,
  headers: Record<string, string>,
  rawBody: string,
): string | null {
  if (source.idempotency_key_header) {
    const value = headers[source.idempotency_key_header.toLowerCase()];
    if (value) return value;
  }

  if (source.idempotency_key_path) {
    try {
      const value = getNestedValue(JSON.parse(rawBody), source.idempotency_key_path);
      if (typeof value === 'string') return value;
    } catch {
      // Not JSON: the body path cannot apply.
    }
  }

  return headers['x-idempotency-key'] ?? headers['x-delivery-id'] ?? null;
}

/** Whether the source saw `idempotencyKey` inside its dedup window. */
export async function isGenericDuplicate(
  manager: GateSourceManager,
  sourceId: string,
  idempotencyKey: string | null,
): Promise<boolean> {
  if (!idempotencyKey || !(await manager.checkIdempotency(sourceId, idempotencyKey))) return false;
  dedupHitsTotal.add(1);
  return true;
}

/** A key seen inside the source's dedup window wins over the filter. */
export async function screenGenericDelivery(
  manager: GateSourceManager,
  gate: GenericDeliveryGate,
): Promise<GenericGateVerdict> {
  if (await isGenericDuplicate(manager, gate.sourceId, gate.idempotencyKey)) {
    return GenericGateVerdict.enum.duplicate;
  }
  return gate.filteredReason ? GenericGateVerdict.enum.filtered : GenericGateVerdict.enum.pass;
}

/** Start the source's dedup window for the delivery's idempotency key. */
async function markGenericDelivery(
  manager: GateSourceManager,
  gate: GenericDeliveryGate,
): Promise<void> {
  if (gate.idempotencyKey) await manager.markIdempotency(gate.sourceId, gate.idempotencyKey);
}

/** Screen a relayed delivery, and log a delivery the gate stops. */
async function screenRelayDelivery(
  manager: GateSourceManager,
  gate: GenericDeliveryGate,
  info: WebhookInfo,
): Promise<GenericGateVerdict> {
  const verdict = await screenGenericDelivery(manager, gate);
  if (verdict !== GenericGateVerdict.enum.pass) {
    logger.info('Relayed generic webhook not processed', {
      deliveryId: info.deliveryId,
      routingKey: info.routingKey,
      event: info.event,
      verdict,
      ...(verdict === GenericGateVerdict.enum.filtered && { reason: gate.filteredReason }),
    });
  }
  return verdict;
}

function stoppedOutcome(verdict: GenericGateVerdict): WebhookIngestOutcome {
  return verdict === GenericGateVerdict.enum.duplicate
    ? WebhookIngestOutcome.enum.duplicate
    : WebhookIngestOutcome.enum.skipped;
}

/**
 * Gate a verified live relay delivery, then hand it to the pipeline. A delivery
 * with no gate (a GitHub relay) goes straight to the pipeline.
 *
 * The orchestrator acked the delivery `accepted` before this runs, so the
 * Platform has already answered the sender, as the direct route answers 200 for
 * a filtered or duplicate delivery. The key is marked before the pipeline, not
 * after it: the pipeline can run for minutes, and a redelivery inside that time
 * must read as a duplicate. The sender already has its 200, so nothing retries
 * a pipeline throw here.
 */
export async function processGatedRelayDelivery(
  manager: GateSourceManager,
  gate: GenericDeliveryGate | undefined,
  info: WebhookInfo,
  process: (info: WebhookInfo) => Promise<WebhookIngestOutcome>,
): Promise<WebhookIngestOutcome> {
  if (!gate) return process(info);
  const verdict = await screenRelayDelivery(manager, gate, info);
  if (verdict !== GenericGateVerdict.enum.pass) return stoppedOutcome(verdict);
  await markGenericDelivery(manager, gate);
  return process(info);
}

/** Seams of {@link processGatedReplayDelivery}. */
export interface GatedReplayDeps {
  manager: GateSourceManager;
  /**
   * Replace the delivery's `shed` event-log row with the verdict of a gate
   * that stopped it. `reason` is the filter's reason, null for a duplicate.
   */
  recordStopped: (
    info: WebhookInfo,
    verdict: GenericGateVerdict,
    reason: string | null,
  ) => Promise<void>;
}

/**
 * Gate an overflow-replayed relay delivery, then hand it to the pipeline.
 *
 * The replayed delivery was shed, so it already has a `shed` event-log row; a
 * delivery the gate stops replaces that row with its verdict. The key is marked
 * only after the pipeline returns: the replayer retries a delivery whose
 * pipeline throws, and a key marked before the throw would screen that retry
 * as a duplicate. A `shed` or `duplicate` outcome marks nothing, as on the
 * direct route.
 */
export async function processGatedReplayDelivery(
  deps: GatedReplayDeps,
  gate: GenericDeliveryGate | undefined,
  info: WebhookInfo,
  process: (info: WebhookInfo) => Promise<WebhookIngestOutcome>,
): Promise<WebhookIngestOutcome> {
  if (!gate) return process(info);
  const verdict = await screenRelayDelivery(deps.manager, gate, info);
  if (verdict !== GenericGateVerdict.enum.pass) {
    await deps.recordStopped(
      info,
      verdict,
      verdict === GenericGateVerdict.enum.filtered ? gate.filteredReason : null,
    );
    return stoppedOutcome(verdict);
  }
  const outcome = await process(info);
  if (
    outcome !== WebhookIngestOutcome.enum.shed &&
    outcome !== WebhookIngestOutcome.enum.duplicate
  ) {
    await markGenericDelivery(deps.manager, gate);
  }
  return outcome;
}

/** The JSONB column arrives parsed from `pg`, or as JSON text. */
function parseAllowedEvents(value: string | string[] | null): string[] | null {
  if (value === null) return null;
  if (Array.isArray(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed as string[];
  } catch {
    // Not valid JSON: no filter.
  }
  return null;
}
