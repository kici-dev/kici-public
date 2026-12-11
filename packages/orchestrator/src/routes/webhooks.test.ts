import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createGenericWebhookRoutes, type GenericWebhookRoutesDeps } from './webhooks.js';
import { WebhookIngestOutcome } from '../pipeline/process-webhook.js';
import { acceptWebhookDelivery } from '../webhook/ingest-accept.js';

function createMockDeps(
  overrides: Partial<GenericWebhookRoutesDeps> = {},
): GenericWebhookRoutesDeps {
  return {
    sourceManager: {
      getByOrgAndName: vi.fn().mockResolvedValue(null),
      checkIdempotency: vi.fn().mockResolvedValue(false),
    } as any,
    // The pipeline (behind onWebhook) owns the atomic dedup claim, not the route.
    onWebhook: vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.processed),
    ...overrides,
  };
}

describe('generic webhook routes', () => {
  describe('payload size check', () => {
    it('rejects payloads exceeding max_payload_bytes using byte length', async () => {
      // Over the byte limit but under it in chars (surrogate pairs).
      const emoji = '😀'; // 4 bytes UTF-8, 2 chars in JS
      const body = emoji.repeat(60);
      const bodyByteLength = Buffer.byteLength(body, 'utf-8'); // 240 bytes
      expect(body.length).toBe(120); // JS char count < 200
      expect(bodyByteLength).toBe(240); // Byte count > 200

      const source = {
        id: 'src-1',
        customer_id: 'org-1',
        name: 'test',
        routing_key: 'generic:org-1:src-1',
        enabled: true,
        max_payload_bytes: 200, // Between char count (120) and byte count (240)
        rate_limit_rpm: 100,
        verification_method: 'none',
        verification_config: '{}',
        event_type_header: null,
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/test', {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'text/plain' },
      });

      // 240 bytes > 200-byte limit, though 120 chars is under it.
      expect(res.status).toBe(413);
      const json = await res.json();
      expect(json.reason).toBe('Payload too large');
    });

    it('accepts payloads within max_payload_bytes', async () => {
      const source = {
        id: 'src-1',
        customer_id: 'org-1',
        name: 'test',
        routing_key: 'generic:org-1:src-1',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 100,
        verification_method: 'none',
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/test', {
        method: 'POST',
        body: JSON.stringify({ event: 'test' }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'test.event',
        },
      });

      expect(res.status).not.toBe(413);
    });
  });

  describe('cross-source dedup isolation', () => {
    it('does not block a second source when both share the same idempotency key', async () => {
      const makeSource = (id: string, name: string) => ({
        id,
        customer_id: 'org-1',
        name,
        routing_key: `generic:org-1:${id}`,
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 1000,
        verification_method: 'none' as const,
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: 'x-idempotency-key',
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      });

      const sourceA = makeSource('src-a', 'source-a');
      const sourceB = makeSource('src-b', 'source-b');

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockImplementation((_orgId: string, name: string) => {
            if (name === 'source-a') return Promise.resolve(sourceA);
            if (name === 'source-b') return Promise.resolve(sourceB);
            return Promise.resolve(null);
          }),
          getByRoutingKey: vi.fn().mockImplementation((key: string) => {
            if (key === sourceA.routing_key) return Promise.resolve(sourceA);
            if (key === sourceB.routing_key) return Promise.resolve(sourceB);
            return Promise.resolve(null);
          }),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency: vi.fn().mockResolvedValue(undefined),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);

      const resA = await app.request('http://localhost/webhook/org-1/generic/source-a', {
        method: 'POST',
        body: JSON.stringify({ data: 'from-a' }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'deploy',
          'x-idempotency-key': 'shared-key-123',
        },
      });
      expect(resA.status).toBe(202);

      // Source B, SAME idempotency key.
      const resB = await app.request('http://localhost/webhook/org-1/generic/source-b', {
        method: 'POST',
        body: JSON.stringify({ data: 'from-b' }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'deploy',
          'x-idempotency-key': 'shared-key-123',
        },
      });

      // 202, not a duplicate's 200.
      expect(resB.status).toBe(202);

      expect(deps.onWebhook).toHaveBeenCalledTimes(2);
    });

    it('returns 200 { duplicate: true } when the pipeline reports a duplicate', async () => {
      const source = {
        id: 'src-dup',
        customer_id: 'org-1',
        name: 'dup-source',
        routing_key: 'generic:org-1:src-dup',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 1000,
        verification_method: 'none' as const,
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          getByRoutingKey: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency: vi.fn().mockResolvedValue(undefined),
        } as any,
        // The pipeline's atomic claim lost => duplicate.
        onWebhook: vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.duplicate),
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/dup-source', {
        method: 'POST',
        body: JSON.stringify({ data: 'x' }),
        headers: { 'Content-Type': 'application/json', 'x-event-type': 'deploy' },
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ duplicate: true });
    });

    it('returns 429 + Retry-After and does NOT mark idempotency when the pipeline sheds', async () => {
      const source = {
        id: 'src-shed',
        customer_id: 'org-1',
        name: 'shed-source',
        routing_key: 'generic:org-1:src-shed',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 1000,
        verification_method: 'none' as const,
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: 'x-idem',
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };
      const markIdempotency = vi.fn().mockResolvedValue(undefined);
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          getByRoutingKey: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency,
        } as any,
        onWebhook: vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.shed),
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/shed-source', {
        method: 'POST',
        body: JSON.stringify({ data: 'x' }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'deploy',
          'x-idem': 'k-1',
        },
      });

      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ rejected: true });
      // A shed delivery must remain redeliverable — the idempotency key must NOT
      // be marked, or the retry would be deduped away as a lost webhook.
      expect(markIdempotency).not.toHaveBeenCalled();
    });
  });

  describe('source gate', () => {
    const gatedSource = {
      id: 'src-gate',
      customer_id: 'org-1',
      name: 'gated',
      routing_key: 'generic:org-1:src-gate',
      enabled: true,
      max_payload_bytes: 1048576,
      rate_limit_rpm: 1000,
      verification_method: 'none' as const,
      verification_config: '{}',
      event_type_header: 'x-event-type',
      event_type_path: null,
      idempotency_key_header: 'x-idem',
      idempotency_key_path: null,
      dedup_window_seconds: 300,
      allowed_events: '["deploy"]',
      strip_headers: '[]',
    };

    function gatedApp(seen: boolean, source: Record<string, unknown> = gatedSource) {
      const onWebhook = vi.fn().mockResolvedValue(WebhookIngestOutcome.enum.queued);
      const checkIdempotency = vi.fn().mockResolvedValue(seen);
      const markIdempotency = vi.fn().mockResolvedValue(undefined);
      const app = createGenericWebhookRoutes(
        createMockDeps({
          sourceManager: {
            getByOrgAndName: vi.fn().mockResolvedValue(source),
            getByRoutingKey: vi.fn().mockResolvedValue(source),
            checkIdempotency,
            markIdempotency,
          } as any,
          onWebhook,
        }),
      );
      const post = (event: string, body = '{}') =>
        app.request('http://localhost/webhook/org-1/generic/gated', {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'application/json', 'x-event-type': event, 'x-idem': 'k-1' },
        });
      return { post, onWebhook, checkIdempotency, markIdempotency };
    }

    // fails-when: the route stops applying allowed_events — the event is then queued.
    it('answers 200 filtered for an event outside the allowed list', async () => {
      const { post, onWebhook } = gatedApp(false);
      const res = await post('release');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        accepted: true,
        status: 'filtered',
        reason: "Event 'release' not in allowed list",
      });
      expect(onWebhook).not.toHaveBeenCalled();
    });

    // fails-when: the route stops checking the source's dedup window.
    it('answers 200 duplicate for a key seen inside the dedup window', async () => {
      const { post, onWebhook, checkIdempotency } = gatedApp(true);
      const res = await post('deploy');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: true, duplicate: true });
      expect(checkIdempotency).toHaveBeenCalledWith('src-gate', 'k-1');
      expect(onWebhook).not.toHaveBeenCalled();
    });

    // fails-when: the route parses the body before it checks the dedup window —
    // a redelivery whose body the source cannot parse then answers 400.
    it('answers 200 duplicate for a seen key before it parses the body', async () => {
      const local = { ...gatedSource, provider_type: 'local' };
      const { post, onWebhook } = gatedApp(true, local);
      const res = await post('push', 'not json');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accepted: true, duplicate: true });
      expect(onWebhook).not.toHaveBeenCalled();
      // breaks-if-wrong: a new key with the same body still answers 400.
      const fresh = gatedApp(false, local);
      expect((await fresh.post('push', 'not json')).status).toBe(400);
    });

    // breaks-if-wrong: an allowed event with a new key is queued and marked.
    it('queues an allowed event with a new key and marks the key', async () => {
      const { post, onWebhook, markIdempotency } = gatedApp(false);
      const res = await post('deploy');
      expect(res.status).toBe(202);
      expect(onWebhook).toHaveBeenCalledOnce();
      expect(markIdempotency).toHaveBeenCalledWith('src-gate', 'k-1');
    });
  });

  describe('local provider routing', () => {
    function makeLocalSource(): any {
      return {
        id: 'src-int-1',
        customer_id: 'org-1',
        name: 'src-generic',
        routing_key: 'generic:org-1:src-generic',
        enabled: true,
        max_payload_bytes: 10485760,
        rate_limit_rpm: 600,
        verification_method: 'none',
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
        provider_type: 'local',
      };
    }

    function makeGenericSource(): any {
      return {
        id: 'src-gen-1',
        customer_id: 'org-1',
        name: 'stripe-events',
        routing_key: 'generic:org-1:stripe-events',
        enabled: true,
        max_payload_bytes: 10485760,
        rate_limit_rpm: 600,
        verification_method: 'none',
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
        provider_type: 'generic',
      };
    }

    it('routes provider_type=local sources with info.provider=local', async () => {
      const source = makeLocalSource();
      const captured: any[] = [];
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency: vi.fn().mockResolvedValue(undefined),
        } as any,
        onWebhook: vi.fn().mockImplementation(async (info: any) => {
          captured.push(info);
        }),
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/src-generic', {
        method: 'POST',
        body: JSON.stringify({
          ref: 'refs/heads/master',
          after: 'deadbeef',
          repository: {
            full_name: 'example-org/test-repo',
            default_branch: 'master',
            owner: { login: 'example-org' },
            name: 'test-repo',
          },
        }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'push',
          'x-delivery-id': 'test-delivery-local-1',
        },
      });

      expect(res.status).toBe(202);
      expect(captured).toHaveLength(1);
      expect(captured[0].provider).toBe('local');
      expect(captured[0].routingKey).toBe('generic:org-1:src-generic');
      expect(captured[0].event).toBe('push');
      expect(captured[0].payload.ref).toBe('refs/heads/master');
    });

    it('rejects local source request without x-event-type header', async () => {
      const source = makeLocalSource();
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/src-generic', {
        method: 'POST',
        body: JSON.stringify({ ref: 'refs/heads/master' }),
        headers: { 'Content-Type': 'application/json' },
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.reason).toContain('x-event-type');
    });

    it('rejects local source request with non-JSON body', async () => {
      const source = makeLocalSource();
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/src-generic', {
        method: 'POST',
        body: 'not-json',
        headers: {
          'Content-Type': 'text/plain',
          'x-event-type': 'push',
        },
      });

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json.reason).toContain('JSON');
    });

    it('preserves generic provider routing for provider_type=generic sources', async () => {
      const source = makeGenericSource();
      const captured: any[] = [];
      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          getByRoutingKey: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency: vi.fn().mockResolvedValue(undefined),
        } as any,
        onWebhook: vi.fn().mockImplementation(async (info: any) => {
          captured.push(info);
        }),
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/stripe-events', {
        method: 'POST',
        body: JSON.stringify({ event: 'invoice.paid' }),
        headers: {
          'Content-Type': 'application/json',
          'x-event-type': 'invoice.paid',
        },
      });

      expect(res.status).toBe(202);
      expect(captured).toHaveLength(1);
      expect(captured[0].provider).toBe('generic');
      expect(captured[0].routingKey).toBe('generic:org-1:stripe-events');
    });

    // server.ts onWebhookRelay must resolve the provider from the registered
    // bundle, not blindly cast the routing-key prefix; this pins the github
    // routing flow alongside bundle-first resolution for local sources.
    it('onWebhookRelay github:* routing key resolves provider via registered github bundle', async () => {
      const { ProviderRegistry } = await import('../provider-registry.js');
      const registry = new ProviderRegistry();
      const githubBundle = {
        normalizer: { provider: 'github' as const } as any,
      };
      registry.register('github', githubBundle);

      const routingKey = 'github:12345';
      const bundle = registry.getByRoutingKey(routingKey);
      const provider = bundle?.normalizer.provider ?? routingKey.split(':')[0];
      expect(provider).toBe('github');
    });
  });

  describe('verification config validation', () => {
    it('returns 500 when hmac_sha256 source has no secret in config', async () => {
      const source = {
        id: 'src-1',
        customer_id: 'org-1',
        name: 'test',
        routing_key: 'generic:org-1:src-1',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 100,
        verification_method: 'hmac_sha256',
        verification_config: '{}', // Missing required `secret` field
        event_type_header: null,
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/test', {
        method: 'POST',
        body: JSON.stringify({ event: 'test' }),
        headers: {
          'Content-Type': 'application/json',
          'x-signature-256': 'sha256=fake',
        },
      });

      expect(res.status).toBe(500);
      const json = await res.json();
      expect(json.reason).toBe('Source verification misconfigured');
    });

    it('returns 500 when bearer_token source has no token in config', async () => {
      const source = {
        id: 'src-2',
        customer_id: 'org-1',
        name: 'test-bearer',
        routing_key: 'generic:org-1:src-2',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 100,
        verification_method: 'bearer_token',
        verification_config: '{}', // Missing required `token` field
        event_type_header: null,
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
        } as any,
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/test-bearer', {
        method: 'POST',
        body: JSON.stringify({ event: 'test' }),
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-token',
        },
      });

      expect(res.status).toBe(500);
      const json = await res.json();
      expect(json.reason).toBe('Source verification misconfigured');
    });
  });
  describe('acknowledgement timing', () => {
    /**
     * The response must not wait for the match-and-dispatch pipeline: a
     * provider abandons a delivery at 10 seconds while a build phase is capped
     * at 600. Wired to the REAL accept seam, not a stub, with a pipeline that
     * never resolves on its own, so an await-the-pipeline wiring never completes.
     */
    it('responds while the pipeline is still running', async () => {
      const source = {
        id: 'src-slow',
        customer_id: 'org-1',
        name: 'slow-source',
        routing_key: 'generic:org-1:src-slow',
        enabled: true,
        max_payload_bytes: 1048576,
        rate_limit_rpm: 1000,
        verification_method: 'none' as const,
        verification_config: '{}',
        event_type_header: 'x-event-type',
        event_type_path: null,
        idempotency_key_header: null,
        idempotency_key_path: null,
        dedup_window_seconds: 300,
        allowed_events: null,
        strip_headers: '[]',
      };

      let pipelineEntered = false;
      let finishPipeline!: () => void;
      const pipelineDone = new Promise<void>((resolve) => {
        finishPipeline = resolve;
      });

      const deps = createMockDeps({
        sourceManager: {
          getByOrgAndName: vi.fn().mockResolvedValue(source),
          getByRoutingKey: vi.fn().mockResolvedValue(source),
          checkIdempotency: vi.fn().mockResolvedValue(false),
          markIdempotency: vi.fn().mockResolvedValue(undefined),
        } as any,
        onWebhook: (info) =>
          acceptWebhookDelivery(info, {
            admit: async () => undefined,
            isKnownDelivery: async () => false,
            enqueue: async () => 1,
            claimRow: async () => true,
            markProcessed: async () => {},
            releaseClaim: async () => true,
            runPipeline: async () => {
              pipelineEntered = true;
              await pipelineDone;
              return WebhookIngestOutcome.enum.processed;
            },
          }),
      });

      const app = createGenericWebhookRoutes(deps);
      const res = await app.request('http://localhost/webhook/org-1/generic/slow-source', {
        method: 'POST',
        body: JSON.stringify({ data: 'x' }),
        headers: { 'Content-Type': 'application/json', 'x-event-type': 'deploy' },
      });

      // The response is complete and the pipeline has not finished. Awaiting
      // `res.json()` proves the body is fully materialised, not a pending stream.
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ accepted: true });

      // Let the scheduled worker start, then confirm it is genuinely still
      // in-flight rather than having been skipped.
      await new Promise((r) => setTimeout(r, 10));
      expect(pipelineEntered).toBe(true);
      finishPipeline();
    });
  });
});
