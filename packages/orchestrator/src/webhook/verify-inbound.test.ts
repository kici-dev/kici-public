import { describe, it, expect, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyInboundWebhook, type VerifyInboundDeps } from './verify-inbound.js';
import { createMockDb } from '../__test-helpers__/mock-db.js';

// --- Test doubles --------------------------------------------------

/** Build a PgSecretStore stub returning the provided secrets map by scope. */
function fakeSecretStore(scopes: Record<string, Record<string, string>>) {
  return {
    getSecrets: vi
      .fn()
      .mockImplementation(async (_org: string, scope: string) => scopes[scope] ?? {}),
  } as unknown as VerifyInboundDeps['secretStore'];
}

/** Build a GenericSourceManager stub returning a single row by routing key. */
function fakeGenericSourceManager(
  row: {
    routing_key: string;
    verification_method: string;
    verification_config: string;
  } | null,
) {
  return {
    getByRoutingKey: vi.fn().mockResolvedValue(row),
  } as unknown as VerifyInboundDeps['genericSourceManager'];
}

/** Compute a `sha256=<hex>` signature over body using secret. */
function githubSig(body: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

// --- routing-key prefix dispatch ----------------------------------

describe('verifyInboundWebhook (dispatch)', () => {
  it('returns rejected_unknown_source for an unknown routing-key prefix', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'gitlab:42',
      body: Buffer.from('{}'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_unknown_source');
    expect(out.reason).toMatch(/provider not implemented/);
  });
});

// --- github branch -------------------------------------------------

describe('verifyInboundWebhook (github)', () => {
  const SOURCE_ID = 'src-1';
  const SCOPE = `__source__/${SOURCE_ID}`;
  const SECRET = 'whsec_abcdefghijklmnopqrstuvwxyz';
  const BODY = '{"hello":"world"}';

  it('accepts a valid signature', async () => {
    const sig = githubSig(BODY, SECRET);
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: fakeSecretStore({ [SCOPE]: { webhookSecret: SECRET } }),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: { 'x-hub-signature-256': sig },
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: sig,
      clientIp: null,
    });
    expect(out).toEqual({ result: 'accepted' });
  });

  it('falls back to the headers map when signatureHeader is null', async () => {
    const sig = githubSig(BODY, SECRET);
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: fakeSecretStore({ [SCOPE]: { webhookSecret: SECRET } }),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: { 'x-hub-signature-256': sig },
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out).toEqual({ result: 'accepted' });
  });

  it('rejects when the signature does not match', async () => {
    const wrong = githubSig(BODY, 'different-secret');
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: fakeSecretStore({ [SCOPE]: { webhookSecret: SECRET } }),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: { 'x-hub-signature-256': wrong },
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: wrong,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_signature');
    expect(out.reason).toMatch(/no rotation secret matched/);
  });

  it('rejects when the signature header is missing entirely', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: fakeSecretStore({ [SCOPE]: { webhookSecret: SECRET } }),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_signature');
    expect(out.reason).toMatch(/missing signature header/);
  });

  it('returns rejected_unknown_source when no source row exists', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:99999',
      body: Buffer.from(BODY, 'utf8'),
      headers: {},
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: githubSig(BODY, SECRET),
      clientIp: null,
    });
    expect(out.result).toBe('rejected_unknown_source');
  });

  it('returns rejected_misconfigured when source has no stored secret', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: fakeSecretStore({ [SCOPE]: {} }),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: { 'x-hub-signature-256': 'sha256=00' },
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: 'sha256=00',
      clientIp: null,
    });
    expect(out.result).toBe('rejected_misconfigured');
    expect(out.reason).toMatch(/no webhook secret stored/);
  });

  it('returns rejected_misconfigured when PgSecretStore throws', async () => {
    const failingStore = {
      getSecrets: vi.fn().mockRejectedValue(new Error('decryption key unavailable')),
    } as unknown as VerifyInboundDeps['secretStore'];
    const deps: VerifyInboundDeps = {
      db: createMockDb({ selectFirstRow: { id: SOURCE_ID } }).db,
      secretStore: failingStore,
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'github:12345',
      body: Buffer.from(BODY, 'utf8'),
      headers: { 'x-hub-signature-256': 'sha256=00' },
      signatureHeaderName: 'x-hub-signature-256',
      signatureHeader: 'sha256=00',
      clientIp: null,
    });
    expect(out.result).toBe('rejected_misconfigured');
    expect(out.reason).toMatch(/failed to read webhook secret/);
  });
});

// --- generic branch ------------------------------------------------

describe('verifyInboundWebhook (generic, hmac_sha256)', () => {
  const ROUTING = 'generic:org-1:src-1';
  const SECRET = 'whsec_xyz';
  const BODY = '{"event":"ping"}';

  function gmRow(method: string, config: object) {
    return fakeGenericSourceManager({
      routing_key: ROUTING,
      verification_method: method,
      verification_config: JSON.stringify(config),
    });
  }

  it('accepts a valid HMAC signature with default header', async () => {
    const sig = createHmac('sha256', SECRET).update(BODY, 'utf8').digest('hex');
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow('hmac_sha256', { secret: SECRET }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: { 'x-signature-256': sig },
      signatureHeaderName: 'x-signature-256',
      signatureHeader: sig,
      clientIp: null,
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'default' });
  });

  it('rejects an HMAC signature mismatch', async () => {
    const wrong = createHmac('sha256', 'different').update(BODY).digest('hex');
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow('hmac_sha256', { secret: SECRET }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: { 'x-signature-256': wrong },
      signatureHeaderName: 'x-signature-256',
      signatureHeader: wrong,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_signature');
    expect(out.reason).toMatch(/verification_method=hmac_sha256/);
  });

  it('returns rejected_misconfigured when verification_config is missing the secret', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow('hmac_sha256', {}),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_misconfigured');
    expect(out.reason).toMatch(/malformed verification_config/);
  });

  it('returns rejected_misconfigured when verification_config is invalid JSON', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager({
        routing_key: ROUTING,
        verification_method: 'hmac_sha256',
        verification_config: '{not-json',
      }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_misconfigured');
  });

  it('returns rejected_misconfigured (never throws) for an out-of-union verification_method', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager({
        routing_key: ROUTING,
        // A verification_method outside the VerificationMethod union — models a
        // hand-repaired DB row or a schema that grew a method ahead of this parser.
        verification_method: 'future_method',
        verification_config: '{}',
      }),
    };

    // Must RESOLVE (not reject) — verifyInboundWebhook is documented never-throws.
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });

    expect(out.result).toBe('rejected_misconfigured');
  });

  it('returns rejected_unknown_source when no row exists', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager(null),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_unknown_source');
    expect(out.reason).toMatch(/generic_webhook_sources/);
  });
});

describe('verifyInboundWebhook (generic, bearer_token)', () => {
  const ROUTING = 'generic:org-1:src-bear';
  const TOKEN = 'tok_abc123';
  const BODY = '{}';

  function gmRow(config: object) {
    return fakeGenericSourceManager({
      routing_key: ROUTING,
      verification_method: 'bearer_token',
      verification_config: JSON.stringify(config),
    });
  }

  it('accepts a matching Bearer token in Authorization header', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow({ token: TOKEN }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: { authorization: `Bearer ${TOKEN}` },
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'default' });
  });

  it('rejects a wrong Bearer token', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow({ token: TOKEN }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(BODY),
      headers: { authorization: 'Bearer nope-not-the-right-one' },
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_signature');
  });
});

describe('verifyInboundWebhook (generic, api_key)', () => {
  const ROUTING = 'generic:org-1:src-key';
  const KEY = 'kici_key_abc123';

  const verify = (headers: Record<string, string>) =>
    verifyInboundWebhook(
      {
        db: createMockDb().db,
        secretStore: fakeSecretStore({}),
        genericSourceManager: fakeGenericSourceManager({
          routing_key: ROUTING,
          verification_method: 'api_key',
          verification_config: JSON.stringify({ key: KEY, header: 'x-api-key' }),
        }),
      },
      {
        routingKey: ROUTING,
        body: Buffer.from('{}'),
        headers,
        signatureHeaderName: null,
        signatureHeader: null,
        clientIp: null,
      },
    );

  // fails-when: the relay verifier has no api_key case — such a row then
  // answers rejected_misconfigured, as it did before.
  it('accepts the configured key in the configured header', async () => {
    expect(await verify({ 'x-api-key': KEY })).toMatchObject({ result: 'accepted' });
  });

  // breaks-if-wrong: a wrong key, or the key in another header, is refused.
  it('rejects a wrong key and a key in another header', async () => {
    expect((await verify({ 'x-api-key': 'wrong' })).result).toBe('rejected_signature');
    expect((await verify({ authorization: `Bearer ${KEY}` })).result).toBe('rejected_signature');
  });
});

describe('verifyInboundWebhook (generic, ip_allowlist)', () => {
  const ROUTING = 'generic:org-1:src-ip';
  const ALLOW = ['10.0.0.1', '192.168.1.42'];

  function gmRow() {
    return fakeGenericSourceManager({
      routing_key: ROUTING,
      verification_method: 'ip_allowlist',
      verification_config: JSON.stringify({ allowlist: ALLOW }),
    });
  }

  it('accepts an allowlisted client IP', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow(),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from('{}'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: '10.0.0.1',
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'default' });
  });

  it('rejects an IP outside the allowlist', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow(),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from('{}'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: '203.0.113.7',
    });
    expect(out.result).toBe('rejected_signature');
  });

  it('rejects when no clientIp was forwarded', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: gmRow(),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from('{}'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out.result).toBe('rejected_signature');
  });
});

describe('verifyInboundWebhook (generic, none)', () => {
  it('always accepts when verification_method=none', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager({
        routing_key: 'generic:org-1:src-none',
        verification_method: 'none',
        verification_config: '{}',
      }),
    };
    const out = await verifyInboundWebhook(deps, {
      routingKey: 'generic:org-1:src-none',
      body: Buffer.from('{}'),
      headers: {},
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'default' });
  });
});

describe('verifyInboundWebhook (generic, event resolution)', () => {
  const ROUTING = 'generic:org-1:src-forge';

  function forgeDeps(source: { event_type_header?: string; event_type_path?: string }) {
    return {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: {
        getByRoutingKey: vi.fn().mockResolvedValue({
          routing_key: ROUTING,
          verification_method: 'none',
          verification_config: '{}',
          event_type_header: source.event_type_header ?? null,
          event_type_path: source.event_type_path ?? null,
        }),
      } as unknown as VerifyInboundDeps['genericSourceManager'],
    } satisfies VerifyInboundDeps;
  }

  const verify = (
    deps: VerifyInboundDeps,
    headers: Record<string, string>,
    body = '{"ref":"refs/heads/main"}',
  ) =>
    verifyInboundWebhook(deps, {
      routingKey: ROUTING,
      body: Buffer.from(body),
      headers,
      signatureHeaderName: null,
      signatureHeader: null,
      clientIp: null,
    });

  // fails-when: the verifier stops reading the source's configured header — the
  // event is then `default`, the value a relayed forge push used to get.
  it('reads the event from the source-configured header', async () => {
    const out = await verify(forgeDeps({ event_type_header: 'X-Gitea-Event' }), {
      'content-type': 'application/json',
      'x-gitea-event': 'push',
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'push' });
  });

  it('reads the event from the source-configured body path', async () => {
    const out = await verify(
      forgeDeps({ event_type_path: 'meta.kind' }),
      { 'content-type': 'application/json' },
      '{"meta":{"kind":"deploy.success"}}',
    );
    expect(out).toMatchObject({ result: 'accepted', event: 'deploy.success' });
  });

  // fails-when: the verifier reads a missing content-type as a type that is not
  // JSON — the body path then resolves `default`, while the direct route parses
  // the same request as JSON.
  it('reads the body path of a request that sent no content-type, as the direct route does', async () => {
    const out = await verify(
      forgeDeps({ event_type_path: 'meta.kind' }),
      {},
      '{"meta":{"kind":"deploy.success"}}',
    );
    expect(out).toMatchObject({ result: 'accepted', event: 'deploy.success' });
  });

  // breaks-if-wrong: a sender that names its event in X-Event-Type keeps that event.
  it('falls back to x-event-type when the configured header is absent', async () => {
    const out = await verify(forgeDeps({ event_type_header: 'X-Gitea-Event' }), {
      'x-event-type': 'deploy.success',
    });
    expect(out).toMatchObject({ result: 'accepted', event: 'deploy.success' });
  });

  // fails-when: the relay verifier stops handing on the source's allowed events
  // and idempotency config — the relay then processes every event and every
  // redelivery, as it did before it ran the direct route's gate.
  it("resolves the source's gate against the resolved event", async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: {
        getByRoutingKey: vi.fn().mockResolvedValue({
          id: 'src-forge-id',
          routing_key: ROUTING,
          provider_type: 'generic',
          verification_method: 'none',
          verification_config: '{}',
          event_type_header: 'X-Gitea-Event',
          event_type_path: null,
          allowed_events: '["push"]',
          idempotency_key_header: 'X-Gitea-Delivery',
          idempotency_key_path: null,
        }),
      } as unknown as VerifyInboundDeps['genericSourceManager'],
    };
    const out = await verify(deps, { 'x-gitea-event': 'issues', 'x-gitea-delivery': 'del-1' });
    expect(out.genericGate).toEqual({
      sourceId: 'src-forge-id',
      idempotencyKey: 'del-1',
      filteredReason: "Event 'issues' not in allowed list",
    });
    // breaks-if-wrong: an allowed event resolves an unfiltered gate.
    const allowed = await verify(deps, { 'x-gitea-event': 'push', 'x-gitea-delivery': 'del-2' });
    expect(allowed.genericGate?.filteredReason).toBeNull();
  });

  it('carries no event on a rejection', async () => {
    const deps: VerifyInboundDeps = {
      db: createMockDb().db,
      secretStore: fakeSecretStore({}),
      genericSourceManager: fakeGenericSourceManager({
        routing_key: ROUTING,
        verification_method: 'bearer_token',
        verification_config: JSON.stringify({ token: 'right' }),
      }),
    };
    const out = await verify(deps, { authorization: 'Bearer wrong', 'x-event-type': 'push' });
    expect(out).toEqual({
      result: 'rejected_signature',
      reason: 'verification_method=bearer_token did not pass',
    });
  });
});
