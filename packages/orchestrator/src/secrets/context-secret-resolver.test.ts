import { describe, it, expect, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { SecretStore } from '@kici-dev/engine';
import { createLogger } from '@kici-dev/shared';
import type { Database } from '../db/types.js';
import { createMockDb } from '../__test-helpers__/mock-db.js';
import type { AuditLogger } from './audit-logger.js';
import type { PgSecretStore } from './pg-secret-store.js';
import { SecretResolver } from './secret-resolver.js';
import { buildContextSecretResolver } from './context-secret-resolver.js';
import { LiveBackendStores } from './live-backend-stores.js';
import { UnavailableBackendStore } from './unavailable-backend-store.js';

const logger = createLogger({ prefix: 'test' });

function makeAuditLogger() {
  return { log: vi.fn().mockResolvedValue(undefined) } as unknown as AuditLogger;
}

describe('buildContextSecretResolver', () => {
  it('returns a SecretResolver wired over the provided stores', () => {
    const pgSecretStore = {
      getAllSecrets: vi.fn().mockResolvedValue([]),
      getSecrets: vi.fn().mockResolvedValue({}),
      decryptValue: vi.fn(),
    } as unknown as PgSecretStore;
    const backendStores = new Map<string, SecretStore>([['pg', pgSecretStore as never]]);

    const resolver = buildContextSecretResolver({
      pgSecretStore,
      loadBackendStores: async () => backendStores,
      db: {} as Kysely<Database>,
      auditLogger: makeAuditLogger(),
      logger,
    });

    expect(resolver).toBeInstanceOf(SecretResolver);
  });

  it('routes a named pg-backend lookup through pgSecretStore.getSecrets', async () => {
    const pgSecretStore = {
      getAllSecrets: vi.fn().mockResolvedValue([]),
      getSecrets: vi.fn().mockResolvedValue({ DEPLOY_TOKEN: 'resolved-value' }),
      decryptValue: vi.fn(),
    } as unknown as PgSecretStore;
    const backendStores = new Map<string, SecretStore>([['pg', pgSecretStore as never]]);

    const resolver = buildContextSecretResolver({
      pgSecretStore,
      loadBackendStores: async () => backendStores,
      db: {} as Kysely<Database>,
      auditLogger: makeAuditLogger(),
      logger,
    });

    const value = await resolver.resolveNamedInternal('__default__', 'production', 'DEPLOY_TOKEN', {
      store: 'pg',
    });
    expect(value).toBe('resolved-value');
    expect(pgSecretStore.getSecrets).toHaveBeenCalledWith('__default__', 'production');
  });
});

describe('buildContextSecretResolver over runtime backend changes', () => {
  const ORG = 'org-1';
  const CONTEXT = { id: 'ctx-1', name: 'deploy' };

  /** A Vault-like store: plaintext values, so the resolver's decrypt is identity. */
  function vaultStore(values: Record<string, string>): SecretStore {
    return {
      getAllSecrets: async () =>
        Object.entries(values).map(([key, value]) => ({
          scope: 'deploy',
          key,
          encryptedValue: value,
        })),
      getSecrets: async () => values,
    } as unknown as SecretStore;
  }

  /** A registry whose row set changes through `set` and `remove`. */
  function makeRegistry() {
    const rows = new Map<string, SecretStore>();
    let revision = 0;
    return {
      loadStoresIfChanged: async (_logger: AuditLogger, known?: string) => {
        const fingerprint = `rev-${revision}`;
        return { fingerprint, stores: fingerprint === known ? null : new Map(rows) };
      },
      set(name: string, store: SecretStore) {
        rows.set(name, store);
        revision++;
      },
      remove(name: string) {
        rows.delete(name);
        revision++;
      },
    };
  }

  function buildResolver(
    registry: ReturnType<typeof makeRegistry>,
    scopePattern = 'openbao:deploy',
  ) {
    const pgSecretStore = {
      getAllSecrets: vi.fn().mockResolvedValue([]),
      getSecrets: vi.fn().mockResolvedValue({}),
      decryptValue: vi.fn(),
    } as unknown as PgSecretStore;
    const auditLogger = makeAuditLogger();
    const live = new LiveBackendStores<SecretStore, AuditLogger>(
      registry,
      auditLogger,
      pgSecretStore as unknown as SecretStore,
    );
    const { db } = createMockDb({
      selectRows: [
        {
          id: 'bind-1',
          org_id: ORG,
          context_id: CONTEXT.id,
          scope_pattern: scopePattern,
          host_pattern: '**',
          created_at: new Date('2026-12-01T00:00:00Z'),
        },
      ],
    });
    return buildContextSecretResolver({
      pgSecretStore,
      loadBackendStores: () => live.load(),
      db,
      auditLogger,
      logger,
    });
  }

  it('resolves a secret from a backend added after the resolver is built', async () => {
    const registry = makeRegistry();
    const resolver = buildResolver(registry);
    expect(await resolver.resolveForContext(ORG, CONTEXT)).toEqual({});

    registry.set('openbao', vaultStore({ DEPLOY_TOKEN: 'from-openbao' }));

    // fails-when: the resolver keeps the backend map it got at construction,
    // so the new backend is used only after an orchestrator restart.
    expect(await resolver.resolveForContext(ORG, CONTEXT)).toEqual({
      DEPLOY_TOKEN: 'from-openbao',
    });
  });

  it('stops resolving from a backend removed after the resolver is built', async () => {
    const registry = makeRegistry();
    registry.set('openbao', vaultStore({ DEPLOY_TOKEN: 'from-openbao' }));
    const resolver = buildResolver(registry);
    // breaks-if-wrong: a registered backend must resolve before it is removed.
    expect(await resolver.resolveForContext(ORG, CONTEXT)).toEqual({
      DEPLOY_TOKEN: 'from-openbao',
    });

    registry.remove('openbao');

    // fails-when: the removed backend's store stays live for job resolution.
    expect(await resolver.resolveForContext(ORG, CONTEXT)).toEqual({});
    await expect(
      resolver.resolveNamedInternal(ORG, 'deploy', 'DEPLOY_TOKEN', { store: 'openbao' }),
    ).rejects.toThrow("Secret backend 'openbao' is not registered");
  });

  describe('with a backend whose row cannot be built', () => {
    function registryWithBrokenBackend() {
      const registry = makeRegistry();
      registry.set('openbao', vaultStore({ DEPLOY_TOKEN: 'from-openbao' }));
      registry.set(
        'broken',
        new UnavailableBackendStore(new Error("secret backend 'broken' has an invalid config")),
      );
      return registry;
    }

    it('resolves a job that binds only another backend', async () => {
      const resolver = buildResolver(registryWithBrokenBackend());

      // fails-when: one unbuildable row fails the resolution of every job.
      expect(await resolver.resolveForContext(ORG, CONTEXT)).toEqual({
        DEPLOY_TOKEN: 'from-openbao',
      });
    });

    it('fails a job that binds the broken backend, naming it', async () => {
      const resolver = buildResolver(registryWithBrokenBackend(), 'broken:**');

      // breaks-if-wrong: a job that depends on the broken backend runs without its secrets.
      await expect(resolver.resolveForContext(ORG, CONTEXT)).rejects.toThrow(
        /Secret backend 'broken'.*invalid config/,
      );
    });
  });
});
