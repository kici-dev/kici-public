import { describe, it, expect, vi } from 'vitest';
import { createBackendRoutes } from './admin-backends.js';
import type { BackendRegistry } from '../secrets/backend-registry.js';
import type { BackendHealthChecker } from '../secrets/backend-health.js';

function createDeps(overrides?: {
  getBackend?: ReturnType<typeof vi.fn>;
  removeBackend?: ReturnType<typeof vi.fn>;
}) {
  const getBackend = overrides?.getBackend ?? vi.fn().mockResolvedValue(null);
  const removeBackend = overrides?.removeBackend ?? vi.fn().mockResolvedValue(false);
  const registry = {
    addBackend: vi.fn(),
    listBackends: vi.fn().mockResolvedValue([]),
    getBackend,
    getBackendConfig: vi.fn().mockResolvedValue(null),
    removeBackend,
  } as unknown as BackendRegistry;
  const healthChecker = {
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 1 }),
  } as unknown as BackendHealthChecker;
  const syncManager = {
    syncAllBackends: vi.fn().mockResolvedValue([]),
    syncBackend: vi.fn().mockResolvedValue({ scopeCount: 0 }),
  } as unknown as Parameters<typeof createBackendRoutes>[0]['syncManager'];
  return { registry, healthChecker, syncManager, getBackend, removeBackend };
}

// A backend name is an already-decoded Hono path param. A second decode throws
// a URIError (500) on a stray `%`, or collapses a `%NN`-looking name onto a
// DIFFERENT backend (wrong-backend read/mutation). `addBackendSchema` puts no
// charset restriction on `name`, so `100%done` is creatable and both are reachable.
describe('backend :name path param is decoded exactly once (no double-decode)', () => {
  it('GET /backends/:name forwards a literal-% name verbatim (was a 500)', async () => {
    const deps = createDeps();
    const app = createBackendRoutes(deps);

    // URL segment `100%25done` decodes (once, by Hono) to the literal `100%done`.
    const res = await app.request('/backends/100%25done');

    expect(res.status).toBe(404);
    expect(deps.getBackend).toHaveBeenCalledWith('100%done');
  });

  it('DELETE /backends/:name forwards a literal-% name verbatim', async () => {
    const deps = createDeps();
    const app = createBackendRoutes(deps);

    const res = await app.request('/backends/100%25done', { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect(deps.getBackend).toHaveBeenCalledWith('100%done');
  });

  it('POST /backends/:name/test forwards a literal-% name verbatim', async () => {
    const deps = createDeps();
    const app = createBackendRoutes(deps);

    const res = await app.request('/backends/100%25done/test', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(deps.getBackend).toHaveBeenCalledWith('100%done');
  });

  it('POST /backends/:name/sync forwards a literal-% name verbatim', async () => {
    const deps = createDeps();
    const app = createBackendRoutes(deps);

    const res = await app.request('/backends/100%25done/sync', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(deps.getBackend).toHaveBeenCalledWith('100%done');
  });

  it('does not collapse a %NN-looking name onto a different backend', async () => {
    const deps = createDeps();
    const app = createBackendRoutes(deps);

    // URL `a%2520b` → Hono decodes ONCE → `a%20b` (a five-char backend name). A
    // second decode would wrongly yield `a b` and target a different backend.
    const res = await app.request('/backends/a%2520b');

    expect(res.status).toBe(404);
    expect(deps.getBackend).toHaveBeenCalledWith('a%20b');
    expect(deps.getBackend).not.toHaveBeenCalledWith('a b');
  });
});

describe('POST /backends validates the config of its backend type', () => {
  const approle = { authMethod: 'approle', roleId: 'role', secretId: 'secret' };

  async function post(body: Record<string, unknown>) {
    const deps = createDeps();
    const addBackend = deps.registry.addBackend as ReturnType<typeof vi.fn>;
    addBackend.mockResolvedValue({
      id: 'id-1',
      name: body.name,
      backendType: body.backendType,
      scopeFilter: '**',
      syncIntervalMs: 300000,
      enabled: true,
      healthStatus: 'unknown',
      scopeCount: 0,
      lastSyncAt: null,
      lastSyncError: null,
      lastHealthCheckAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await createBackendRoutes(deps).request('/backends', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { res, addBackend };
  }

  it.each([
    ['no vaultUrl', { ...approle }],
    ['a vaultUrl with no http scheme', { vaultUrl: 'openbao:8200', ...approle }],
    ['approle auth with no secretId', { vaultUrl: 'http://vault:8200', roleId: 'role' }],
    ['token auth with no token', { vaultUrl: 'http://vault:8200', authMethod: 'token' }],
  ])('refuses a vault config with %s with 400', async (_label, config) => {
    const { res, addBackend } = await post({ name: 'bad', backendType: 'vault', config });

    // fails-when: the route stores a config that no Vault store can be built from.
    expect(res.status).toBe(400);
    expect(addBackend).not.toHaveBeenCalled();
  });

  it('stores a valid vault config with its unknown keys', async () => {
    const config = { vaultUrl: 'https://vault:8200', ...approle, basePath: 'kici', extra: 'kept' };
    const { res, addBackend } = await post({ name: 'good', backendType: 'vault', config });

    // breaks-if-wrong: a valid vault registration must still be stored as sent.
    expect(res.status).toBe(201);
    expect(addBackend).toHaveBeenCalledWith(expect.objectContaining({ config }));
  });

  it('stores a pg config with a connection string', async () => {
    const config = { connectionString: 'postgres://db/kici' };
    const { res, addBackend } = await post({ name: 'pg-2', backendType: 'pg', config });

    expect(res.status).toBe(201);
    expect(addBackend).toHaveBeenCalledWith(expect.objectContaining({ config }));
  });
});
