import { describe, it, expect, vi } from 'vitest';
import {
  buildGenericDeliveryGate,
  GenericGateVerdict,
  processGatedRelayDelivery,
  processGatedReplayDelivery,
  screenGenericDelivery,
  type GenericDeliveryGate,
} from './generic-delivery-gate.js';
import { WebhookIngestOutcome } from '../pipeline/process-webhook.js';
import type { WebhookInfo } from './handler.js';

const source = (overrides: Record<string, unknown> = {}) => ({
  id: 'src-1',
  provider_type: 'generic',
  allowed_events: null as string | null,
  idempotency_key_header: null as string | null,
  idempotency_key_path: null as string | null,
  ...overrides,
});

const manager = (seen: boolean) => ({
  checkIdempotency: vi.fn().mockResolvedValue(seen),
  markIdempotency: vi.fn().mockResolvedValue(undefined),
});

const gate = (overrides: Partial<GenericDeliveryGate> = {}): GenericDeliveryGate => ({
  sourceId: 'src-1',
  idempotencyKey: null,
  filteredReason: null,
  ...overrides,
});

const info: WebhookInfo = {
  routingKey: 'generic:org-1:src-1',
  deliveryId: 'd-1',
  event: 'deploy.success',
  action: null,
  provider: 'generic',
  payload: {},
};

describe('buildGenericDeliveryGate', () => {
  // fails-when: the allowed-events list is ignored — the delivery then passes.
  it('refuses an event outside the allowed list', () => {
    const out = buildGenericDeliveryGate(source({ allowed_events: '["push"]' }), {
      event: 'issues',
      headers: {},
      rawBody: '{}',
    });
    expect(out.filteredReason).toBe("Event 'issues' not in allowed list");
  });

  // breaks-if-wrong: an allowed event, an empty list and no list all pass.
  it('passes an allowed event, an empty list and no list', () => {
    const delivery = { event: 'push', headers: {}, rawBody: '{}' };
    expect(
      buildGenericDeliveryGate(source({ allowed_events: '["push"]' }), delivery).filteredReason,
    ).toBeNull();
    expect(
      buildGenericDeliveryGate(source({ allowed_events: '[]' }), delivery).filteredReason,
    ).toBeNull();
    expect(buildGenericDeliveryGate(source(), delivery).filteredReason).toBeNull();
  });

  it('reads a list the pg driver already parsed', () => {
    const parsed = source({ allowed_events: ['push'] as unknown as string });
    const out = buildGenericDeliveryGate(parsed, { event: 'issues', headers: {}, rawBody: '{}' });
    expect(out.filteredReason).not.toBeNull();
  });

  it('applies no filter to a local source', () => {
    const local = source({ provider_type: 'local', allowed_events: '["push"]' });
    const out = buildGenericDeliveryGate(local, { event: 'issues', headers: {}, rawBody: '{}' });
    expect(out.filteredReason).toBeNull();
  });

  it('takes the key from the configured header, then the body path, then the fallbacks', () => {
    const configured = source({
      idempotency_key_header: 'X-My-Key',
      idempotency_key_path: 'meta.id',
    });
    const body = '{"meta":{"id":"from-body"}}';
    expect(
      buildGenericDeliveryGate(configured, {
        event: 'e',
        headers: { 'x-my-key': 'from-header', 'x-delivery-id': 'fallback' },
        rawBody: body,
      }).idempotencyKey,
    ).toBe('from-header');
    expect(
      buildGenericDeliveryGate(configured, {
        event: 'e',
        headers: { 'x-delivery-id': 'fallback' },
        rawBody: body,
      }).idempotencyKey,
    ).toBe('from-body');
    expect(
      buildGenericDeliveryGate(configured, {
        event: 'e',
        headers: { 'x-delivery-id': 'fallback' },
        rawBody: 'not json',
      }).idempotencyKey,
    ).toBe('fallback');
    expect(
      buildGenericDeliveryGate(source(), { event: 'e', headers: {}, rawBody: '{}' }).idempotencyKey,
    ).toBeNull();
  });
});

describe('screenGenericDelivery', () => {
  it('reads a key seen inside the window as a duplicate, before the filter', async () => {
    const m = manager(true);
    const verdict = await screenGenericDelivery(
      m,
      gate({ idempotencyKey: 'k1', filteredReason: 'filtered' }),
    );
    expect(verdict).toBe(GenericGateVerdict.enum.duplicate);
    expect(m.checkIdempotency).toHaveBeenCalledWith('src-1', 'k1');
  });

  it('passes a new key, and asks nothing when there is no key', async () => {
    expect(await screenGenericDelivery(manager(false), gate({ idempotencyKey: 'k1' }))).toBe(
      GenericGateVerdict.enum.pass,
    );
    const m = manager(true);
    expect(await screenGenericDelivery(m, gate())).toBe(GenericGateVerdict.enum.pass);
    expect(m.checkIdempotency).not.toHaveBeenCalled();
  });
});

describe('processGatedRelayDelivery', () => {
  // fails-when: the relay skips the gate — the filtered delivery then reaches
  // the pipeline.
  it('never runs the pipeline for a filtered delivery', async () => {
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    const m = manager(false);
    const out = await processGatedRelayDelivery(
      m,
      gate({ idempotencyKey: 'k1', filteredReason: 'filtered' }),
      info,
      process,
    );
    expect(out).toBe(WebhookIngestOutcome.enum.skipped);
    expect(process).not.toHaveBeenCalled();
    expect(m.markIdempotency).not.toHaveBeenCalled();
  });

  // fails-when: the relay ignores the source's dedup window.
  it('never runs the pipeline for a key seen inside the window', async () => {
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    const out = await processGatedRelayDelivery(
      manager(true),
      gate({ idempotencyKey: 'k1' }),
      info,
      process,
    );
    expect(out).toBe(WebhookIngestOutcome.enum.duplicate);
    expect(process).not.toHaveBeenCalled();
  });

  // breaks-if-wrong: a passing delivery still runs, and its key is marked
  // before the pipeline starts.
  it('marks the key, then runs the pipeline for a passing delivery', async () => {
    const m = manager(false);
    const process = vi.fn(async () => {
      expect(m.markIdempotency).toHaveBeenCalledWith('src-1', 'k1');
      return WebhookIngestOutcome.enum.processed;
    });
    const out = await processGatedRelayDelivery(m, gate({ idempotencyKey: 'k1' }), info, process);
    expect(out).toBe(WebhookIngestOutcome.enum.processed);
    expect(process).toHaveBeenCalledWith(info);
  });

  it('runs the pipeline directly for a delivery with no gate', async () => {
    const m = manager(true);
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    await processGatedRelayDelivery(m, undefined, info, process);
    expect(process).toHaveBeenCalledWith(info);
    expect(m.checkIdempotency).not.toHaveBeenCalled();
  });
});

describe('processGatedReplayDelivery', () => {
  const replayDeps = (seen: boolean) => ({
    manager: manager(seen),
    recordStopped: vi.fn().mockResolvedValue(undefined),
  });

  // fails-when: the replay stops a filtered delivery without recording it —
  // its event-log row then stays `shed`.
  it('records the verdict and the reason of a filtered replay', async () => {
    const deps = replayDeps(false);
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    const out = await processGatedReplayDelivery(
      deps,
      gate({ filteredReason: 'not allowed' }),
      info,
      process,
    );
    expect(out).toBe(WebhookIngestOutcome.enum.skipped);
    expect(process).not.toHaveBeenCalled();
    expect(deps.recordStopped).toHaveBeenCalledWith(
      info,
      GenericGateVerdict.enum.filtered,
      'not allowed',
    );
  });

  it('records a duplicate replay with no reason, also when the filter refuses it', async () => {
    const deps = replayDeps(true);
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    const out = await processGatedReplayDelivery(
      deps,
      gate({ idempotencyKey: 'k1', filteredReason: 'not allowed' }),
      info,
      process,
    );
    expect(out).toBe(WebhookIngestOutcome.enum.duplicate);
    expect(deps.recordStopped).toHaveBeenCalledWith(info, GenericGateVerdict.enum.duplicate, null);
  });

  // breaks-if-wrong: a passing replay runs the pipeline, which writes its own row.
  it('runs the pipeline and records nothing for a passing replay', async () => {
    const deps = replayDeps(false);
    const process = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed);
    const out = await processGatedReplayDelivery(
      deps,
      gate({ idempotencyKey: 'k1' }),
      info,
      process,
    );
    expect(out).toBe(WebhookIngestOutcome.enum.processed);
    expect(process).toHaveBeenCalledWith(info);
    expect(deps.recordStopped).not.toHaveBeenCalled();
    expect(deps.manager.markIdempotency).toHaveBeenCalledWith('src-1', 'k1');
  });

  // fails-when: the replay marks the key before the pipeline — the retry of a
  // replay whose pipeline threw then screens as a duplicate.
  it('marks no key when the pipeline throws, so the retry still runs', async () => {
    const deps = replayDeps(false);
    const failing = vi.fn().mockRejectedValue(new Error('pipeline down'));
    await expect(
      processGatedReplayDelivery(deps, gate({ idempotencyKey: 'k1' }), info, failing),
    ).rejects.toThrow('pipeline down');
    expect(deps.manager.markIdempotency).not.toHaveBeenCalled();
  });

  it('marks no key for a shed or duplicate pipeline outcome', async () => {
    for (const outcome of [WebhookIngestOutcome.enum.shed, WebhookIngestOutcome.enum.duplicate]) {
      const deps = replayDeps(false);
      const process = vi.fn().mockResolvedValue(outcome);
      expect(
        await processGatedReplayDelivery(deps, gate({ idempotencyKey: 'k1' }), info, process),
      ).toBe(outcome);
      expect(deps.manager.markIdempotency).not.toHaveBeenCalled();
    }
  });
});
