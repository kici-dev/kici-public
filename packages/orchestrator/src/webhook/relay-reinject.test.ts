import { describe, it, expect, vi } from 'vitest';
import {
  buildRelayReinject,
  parseRelayPayload,
  type RelayReinjectSeams,
} from './relay-reinject.js';
import { OverflowSourceKind, type OverflowDelivery } from './ingest-overflow-types.js';
import { WebhookIngestOutcome } from '../pipeline/process-webhook.js';

function delivery(over: Partial<OverflowDelivery> = {}): OverflowDelivery {
  return {
    deliveryId: 'wd-1',
    routingKey: 'github:5',
    sourceKind: OverflowSourceKind.enum.relay,
    provider: null,
    event: 'push',
    action: null,
    body: Buffer.from('{"foo":1}', 'utf8').toString('base64'),
    meta: {
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: 'sha256=zz',
      clientIp: null,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=zz' },
    },
    ...over,
  };
}

function makeSeams(over: Partial<RelayReinjectSeams> = {}): RelayReinjectSeams {
  return {
    verify: vi.fn(async () => ({ result: 'accepted' })),
    resolveProvider: () => 'github',
    process: vi.fn(async () => WebhookIngestOutcome.enum.processed),
    ...over,
  };
}

describe('parseRelayPayload', () => {
  it('parses JSON bodies', () => {
    expect(
      parseRelayPayload(Buffer.from('{"a":1}'), { 'content-type': 'application/json' }),
    ).toEqual({ a: 1 });
  });

  it('treats an empty content-type as JSON', () => {
    expect(parseRelayPayload(Buffer.from('{"b":2}'), { 'content-type': '' })).toEqual({ b: 2 });
  });

  it('returns {} for an empty body', () => {
    expect(parseRelayPayload(Buffer.from(''), { 'content-type': 'application/json' })).toEqual({});
  });

  it('wraps a non-JSON body as rawBody + contentType', () => {
    expect(parseRelayPayload(Buffer.from('hello'), { 'content-type': 'text/plain' })).toEqual({
      rawBody: 'hello',
      contentType: 'text/plain',
    });
  });
});

describe('buildRelayReinject', () => {
  it('verifies and processes a captured relay delivery', async () => {
    const seams = makeSeams();
    const reinject = buildRelayReinject(seams);
    const outcome = await reinject(delivery());
    expect(outcome).toBe(WebhookIngestOutcome.enum.processed);
    const info = (seams.process as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(info).toMatchObject({
      routingKey: 'github:5',
      deliveryId: 'wd-1',
      event: 'push',
      provider: 'github',
      payload: { foo: 1 },
    });
  });

  // fails-when: the replay keeps the captured Platform event instead of the
  // event the verifier resolved from the source config.
  it('processes the event the verifier resolved, not the captured one', async () => {
    const seams = makeSeams({
      verify: vi.fn(async () => ({ result: 'accepted', event: 'push' })),
      resolveProvider: () => 'generic',
    });
    await buildRelayReinject(seams)(
      delivery({ routingKey: 'generic:org-1:src-1', event: 'default' }),
    );
    const info = (seams.process as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(info.event).toBe('push');
  });

  // fails-when: the replay drops the verifier's gate, so a replayed delivery
  // skips the source's allowed-events filter and idempotency window.
  it("hands the verifier's generic gate to process", async () => {
    const genericGate = { sourceId: 'src-1', idempotencyKey: 'k1', filteredReason: null };
    const seams = makeSeams({
      verify: vi.fn(async () => ({ result: 'accepted', event: 'push', genericGate })),
      resolveProvider: () => 'generic',
    });
    await buildRelayReinject(seams)(delivery({ routingKey: 'generic:org-1:src-1' }));
    const verified = (seams.process as ReturnType<typeof vi.fn>).mock.calls[0]![1];
    expect(verified.genericGate).toEqual(genericGate);
  });

  it('returns skipped when the delivery no longer verifies', async () => {
    const seams = makeSeams({
      verify: vi.fn(async () => ({ result: 'rejected_unknown_source' })),
    });
    const outcome = await buildRelayReinject(seams)(delivery());
    expect(outcome).toBe(WebhookIngestOutcome.enum.skipped);
    expect(seams.process).not.toHaveBeenCalled();
  });

  it('propagates a processing throw to the replayer, which counts it as an attempt', async () => {
    const seams = makeSeams({
      process: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await expect(buildRelayReinject(seams)(delivery())).rejects.toThrow('boom');
  });
});
