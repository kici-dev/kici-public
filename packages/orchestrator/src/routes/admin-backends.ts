/**
 * Admin API CRUD, connectivity test and sync for secret backends (PG, Vault).
 * Backend credentials are encrypted at rest and never exposed in responses.
 * Mounted under /api/v1/admin/backends behind the admin auth middleware in admin.ts.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { createLogger } from '@kici-dev/shared';
import type { BackendDescriptor, AddBackendParams, BackendSyncManager } from '@kici-dev/engine';
import type { BackendRegistry } from '../secrets/backend-registry.js';
import type { BackendHealthChecker } from '../secrets/backend-health.js';
import { vaultConfigSchema } from '../secrets/vault-secret-store.js';
import { type AdminEnv, createAdminApp, requireUnscoped } from './admin-env.js';

const logger = createLogger({ prefix: 'admin-backends' });

const backendFieldsSchema = z.object({
  name: z.string().min(1).max(255),
  scopeFilter: z.string().optional(),
  syncIntervalMs: z.number().positive().optional(),
});

// This schema checks the config against its backend type: a stored config that
// no store can be built from fails each job that binds the backend.
const addBackendSchema = z.discriminatedUnion('backendType', [
  backendFieldsSchema.extend({
    backendType: z.literal('pg'),
    config: z.looseObject({ connectionString: z.string().min(1).optional() }),
  }),
  backendFieldsSchema.extend({
    backendType: z.literal('vault'),
    config: vaultConfigSchema,
  }),
]);

interface BackendRouteDeps {
  registry: BackendRegistry;
  healthChecker: BackendHealthChecker;
  syncManager?: BackendSyncManager;
}

export function createBackendRoutes(deps: BackendRouteDeps): Hono<AdminEnv> {
  const app = createAdminApp(logger);

  // Orchestrator-wide; routing-key tokens are refused at the router level.
  app.use('/backends', requireUnscoped);
  app.use('/backends/*', requireUnscoped);

  // Static POST routes must precede the parameterized :name routes.

  app.post('/backends', async (c) => {
    const body = await c.req.json();
    const parsed = addBackendSchema.parse(body);

    const params: AddBackendParams = {
      name: parsed.name,
      backendType: parsed.backendType,
      config: parsed.config,
      scopeFilter: parsed.scopeFilter,
      syncIntervalMs: parsed.syncIntervalMs,
    };

    const descriptor = await deps.registry.addBackend(params);
    logger.info('Backend added', { name: descriptor.name, type: descriptor.backendType });

    return c.json(descriptorToJson(descriptor), 201);
  });

  app.post('/backends/test', async (c) => {
    const body = await c.req.json();
    const parsed = addBackendSchema.parse(body);

    const params: AddBackendParams = {
      name: parsed.name,
      backendType: parsed.backendType,
      config: parsed.config,
      scopeFilter: parsed.scopeFilter,
      syncIntervalMs: parsed.syncIntervalMs,
    };

    const result = await deps.healthChecker.testConnection(params);
    logger.info('Backend connection test', {
      name: parsed.name,
      ok: result.ok,
      latencyMs: result.latencyMs,
    });

    return c.json(result);
  });

  app.post('/backends/sync', async (c) => {
    if (!deps.syncManager) {
      return c.json({ error: 'Sync manager not available' }, 503);
    }

    const results = await deps.syncManager.syncAllBackends();
    logger.info('All backends synced', { count: results.length });

    return c.json({ results });
  });

  // ── Parameterized routes ──────────────────────────────────────────

  app.delete('/backends/:name', async (c) => {
    const name = c.req.param('name');

    // Read before removal: the response reports its scope count.
    const backend = await deps.registry.getBackend(name);
    if (!backend) {
      return c.json({ error: 'Backend not found' }, 404);
    }

    const removed = await deps.registry.removeBackend(name);
    if (!removed) {
      return c.json({ error: 'Backend not found' }, 404);
    }

    logger.info('Backend removed', { name, scopeCount: backend.scopeCount });
    return c.json({ removed: true, scopeCount: backend.scopeCount });
  });

  app.get('/backends', async (c) => {
    const backends = await deps.registry.listBackends();
    return c.json({ backends: backends.map(descriptorToJson) });
  });

  app.get('/backends/:name', async (c) => {
    const name = c.req.param('name');
    const backend = await deps.registry.getBackend(name);
    if (!backend) {
      return c.json({ error: 'Backend not found' }, 404);
    }
    return c.json(descriptorToJson(backend));
  });

  app.post('/backends/:name/test', async (c) => {
    const name = c.req.param('name');

    const backend = await deps.registry.getBackend(name);
    if (!backend) {
      return c.json({ error: 'Backend not found' }, 404);
    }

    const config = await deps.registry.getBackendConfig(name);
    if (!config) {
      return c.json({ error: 'Backend config not found' }, 404);
    }

    const params: AddBackendParams = {
      name: backend.name,
      backendType: backend.backendType,
      config,
      scopeFilter: backend.scopeFilter,
      syncIntervalMs: backend.syncIntervalMs,
    };

    const result = await deps.healthChecker.testConnection(params);
    logger.info('Named backend connection test', {
      name,
      ok: result.ok,
      latencyMs: result.latencyMs,
    });

    return c.json(result);
  });

  app.post('/backends/:name/sync', async (c) => {
    if (!deps.syncManager) {
      return c.json({ error: 'Sync manager not available' }, 503);
    }

    const name = c.req.param('name');

    const backend = await deps.registry.getBackend(name);
    if (!backend) {
      return c.json({ error: 'Backend not found' }, 404);
    }

    const result = await deps.syncManager.syncBackend(name);
    logger.info('Backend synced', { name, scopeCount: result.scopeCount });

    return c.json({ synced: true, scopeCount: result.scopeCount });
  });

  return app;
}

function descriptorToJson(d: BackendDescriptor): Record<string, unknown> {
  return {
    id: d.id,
    name: d.name,
    backendType: d.backendType,
    scopeFilter: d.scopeFilter,
    syncIntervalMs: d.syncIntervalMs,
    enabled: d.enabled,
    healthStatus: d.healthStatus,
    scopeCount: d.scopeCount,
    lastSyncAt: d.lastSyncAt?.toISOString() ?? null,
    lastSyncError: d.lastSyncError,
    lastHealthCheckAt: d.lastHealthCheckAt?.toISOString() ?? null,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}
