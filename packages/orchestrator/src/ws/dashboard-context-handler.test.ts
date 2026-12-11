import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { DashboardContextHandler } from './dashboard-context-handler.js';
import type { DashboardContextHandlerDeps } from './dashboard-context-handler.js';
import type { DashboardPlatformToOrchMessage } from '@kici-dev/engine';
import {
  ContextDeleteErrorCode,
  AccessLogOutcome,
  HoldScope,
  HoldType,
  stringifyActor,
  type ActorPrincipal,
} from '@kici-dev/engine';
import { jobHoldRejectedReason } from '../approvals/apply-decision.js';
import { ContextDeleteBlockedError } from '../contexts/context-store.js';
import { invalidateDashboardWritePolicyCache } from '../policy/dashboard-write-policy.js';
import { loadRoutableStores } from '../secrets/scope-routing.js';
import { generateDashboardEncryptionKey } from '../secrets/dashboard-encryption-key.js';
import { decryptPrivateKey } from '../secrets/ephemeral-keys.js';
import { makeDashboardEncryption, sealToDer } from '../__test-helpers__/dashboard-seal.js';
import { DashboardSealedWriteError } from '@kici-dev/engine/protocol/messages/dashboard-sealed-write';

/** One real dashboard encryption key shared by every handler built from `createMockDeps`. */
let enc: Awaited<ReturnType<typeof makeDashboardEncryption>>;
beforeAll(async () => {
  enc = await makeDashboardEncryption();
});

/** A pending hold with no clauses: any actor the self-approval gate admits may decide it. */
function mockApprovals() {
  return {
    store: {
      getById: vi.fn().mockResolvedValue({
        id: 'held-1',
        run_id: 'run-1',
        org_id: 'org-1',
        status: 'pending',
        hold_scope: 'job',
        approval_requirement: { clauses: [], expiresAt: '', reason: '' },
      }),
      listDecisions: vi.fn().mockResolvedValue([]),
      recordDecision: vi.fn().mockResolvedValue(undefined),
      recordAndRelease: vi.fn().mockResolvedValue({ heldRunId: 'held-1', runId: 'run-1' }),
    } as any,
    teamMembershipLookup: () => new Set<string>(),
    resumeJob: vi.fn().mockResolvedValue(undefined),
    rejectJob: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockDeps(): DashboardContextHandlerDeps & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    orgId: 'org-1',
    approvals: mockApprovals(),
    send: (msg: unknown) => sent.push(msg),
    contextStore: {
      list: vi.fn().mockResolvedValue([
        {
          id: 'env-1',
          name: 'production',
          type: 'fixed',
          glob_pattern: null,
          enabled: true,
          created_at: new Date('2026-01-01'),
          updated_at: new Date('2026-01-02'),
        },
      ]),
      get: vi.fn().mockResolvedValue({
        id: 'env-1',
        name: 'production',
        type: 'fixed',
        glob_pattern: null,
        branch_restrictions: null,
        concurrency_limit: null,
        concurrency_strategy: null,
        required_reviewers: null,
        wait_timer_seconds: null,
        hold_expiry_seconds: null,
        enabled: true,
        created_at: new Date('2026-01-01'),
        updated_at: new Date('2026-01-02'),
      }),
      create: vi.fn().mockResolvedValue({
        id: 'env-new',
        name: 'staging',
        type: 'fixed',
        glob_pattern: null,
        enabled: true,
        created_at: new Date(),
        updated_at: new Date(),
      }),
      update: vi.fn().mockResolvedValue({
        id: 'env-1',
        name: 'production-updated',
        type: 'fixed',
      }),
      delete: vi.fn().mockResolvedValue(true),
    } as any,
    variableStore: {
      listVars: vi.fn().mockResolvedValue([{ key: 'APP_ENV', value: 'production', locked: true }]),
      setVar: vi.fn().mockResolvedValue(undefined),
      deleteVar: vi.fn().mockResolvedValue(undefined),
      listSourceOverrides: vi.fn().mockResolvedValue([{ key: 'DB_HOST', value: 'db.example.com' }]),
      setSourceOverride: vi.fn().mockResolvedValue(undefined),
      deleteSourceOverride: vi.fn().mockResolvedValue(undefined),
    } as any,
    bindingStore: {
      list: vi.fn().mockResolvedValue([
        { scope_pattern: 'aws/prod/**', host_pattern: '**' },
        { scope_pattern: 'gcp/**', host_pattern: 'box-00002' },
      ]),
      set: vi.fn().mockResolvedValue(undefined),
    } as any,
    secretStore: {
      listScopes: vi.fn().mockResolvedValue(['aws/prod', 'gcp/main']),
      listKeys: vi.fn().mockResolvedValue(['API_KEY', 'SECRET']),
      setSecret: vi.fn().mockResolvedValue(undefined),
      deleteSecret: vi.fn().mockResolvedValue(undefined),
    },
    db: {
      selectFrom: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(),
      selectAll: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      distinct: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      offset: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
      updateTable: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ numUpdatedRows: 1n }),
    } as any,
    dashboardEncryption: enc.dep,
    sent,
  };
}

describe('DashboardContextHandler', () => {
  let deps: ReturnType<typeof createMockDeps>;
  let handler: DashboardContextHandler;

  beforeEach(() => {
    deps = createMockDeps();
    handler = new DashboardContextHandler(deps);
    // Policy reads are cached in-process; clear between tests so a
    // disabled-policy test does not leak into the next.
    invalidateDashboardWritePolicyCache();
  });

  describe('context CRUD', () => {
    it('handles dashboard.contexts.list', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.list',
        requestId: 'req-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.list).toHaveBeenCalledWith('org-1');
      expect(deps.sent).toHaveLength(1);
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.list.response');
      expect(resp.requestId).toBe('req-1');
      expect(resp.contexts).toHaveLength(1);
      expect(resp.contexts[0].name).toBe('production');
      // Without includeSecrets, no secret keys are attached or queried.
      expect(resp.contexts[0].secretKeys).toBeUndefined();
      expect(deps.db.selectFrom).not.toHaveBeenCalled();
    });

    it('attaches secret key names when includeSecrets is set', async () => {
      (deps.db.execute as any).mockResolvedValueOnce([
        { context_id: 'env-1', key: 'DB_PASS' },
        { context_id: 'env-1', key: 'DB_HOST' },
      ]);

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.list',
        requestId: 'req-1s',
        includeSecrets: true,
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.db.selectFrom).toHaveBeenCalledWith('context_bindings as eb');
      const resp = deps.sent[0] as any;
      // Sorted, distinct key names — never values.
      expect(resp.contexts[0].secretKeys).toEqual(['DB_HOST', 'DB_PASS']);
    });

    it('scopes the list to the request orgId when the Platform carries one', async () => {
      // The relayed, validated target org overrides the static connection org
      // (deps.orgId = 'org-1'); otherwise `kici secrets list` against an org
      // anchored only by remote_sources reads the wrong tenant's contexts.
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.list',
        requestId: 'req-org',
        orgId: 'org-remote',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.list).toHaveBeenCalledWith('org-remote');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.list.response');
    });

    it('scopes secret-key discovery to the request orgId when carried', async () => {
      (deps.db.execute as any).mockResolvedValueOnce([{ context_id: 'env-1', key: 'PGUSER' }]);

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.list',
        requestId: 'req-org-secrets',
        includeSecrets: true,
        orgId: 'org-remote',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.list).toHaveBeenCalledWith('org-remote');
      // The binding→secret join must filter on the request org, not 'org-1'.
      expect(deps.db.where).toHaveBeenCalledWith('eb.org_id', '=', 'org-remote');
      const resp = deps.sent[0] as any;
      expect(resp.contexts[0].secretKeys).toEqual(['PGUSER']);
    });

    it('handles dashboard.contexts.create', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.create',
        requestId: 'req-2',
        name: 'staging',
        contextType: 'fixed',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.create).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({
          name: 'staging',
          type: 'fixed',
        }),
      );
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.create.response');
      expect(resp.contextId).toBe('env-new');
    });

    it('forwards repo patterns on create and update, including the [] clear', async () => {
      await handler.handleMessage({
        type: 'dashboard.contexts.create',
        requestId: 'req-rp-1',
        name: 'deploy',
        contextType: 'fixed',
        repoPatterns: ['acme/workflows'],
      } as DashboardPlatformToOrchMessage);
      await handler.handleMessage({
        type: 'dashboard.contexts.update',
        requestId: 'req-rp-2',
        contextId: 'env-1',
        updates: { repoPatterns: [] },
      } as unknown as DashboardPlatformToOrchMessage);

      // fails-when: the handler drops repoPatterns, so the dashboard input saves nothing
      expect(deps.contextStore.create).toHaveBeenCalledWith(
        'org-1',
        expect.objectContaining({ repoPatterns: ['acme/workflows'] }),
      );
      expect((deps.contextStore.update as any).mock.calls[0][2].repoPatterns).toEqual([]);
    });

    it('returns stored repo patterns on get, parsed from the JSONB column', async () => {
      const base = await (deps.contextStore.get as any)();
      (deps.contextStore.get as any).mockResolvedValue({
        ...base,
        repo_patterns: '["acme/workflows"]',
      });

      await handler.handleMessage({
        type: 'dashboard.contexts.get',
        requestId: 'req-rp-3',
        contextId: 'env-1',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as any;
      // fails-when: the response omits the field or passes the raw JSON string through
      expect(resp.context.repoPatterns).toEqual(['acme/workflows']);
    });

    it('returns an empty repo pattern list for a context that sets none', async () => {
      await handler.handleMessage({
        type: 'dashboard.contexts.get',
        requestId: 'req-rp-4',
        contextId: 'env-1',
      } as DashboardPlatformToOrchMessage);

      expect((deps.sent[0] as any).context.repoPatterns).toEqual([]);
    });

    it('returns error when store throws', async () => {
      (deps.contextStore.list as any).mockRejectedValue(new Error('DB error'));

      await handler.handleMessage({
        type: 'dashboard.contexts.list',
        requestId: 'req-err',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.list.response');
      expect(resp.requestId).toBe('req-err');
      expect(resp.error).toBe('DB error');
    });

    it('returns an errorCode when delete is blocked by pending held runs', async () => {
      const accessLogRecord = vi.fn();
      deps.accessLog = { record: accessLogRecord };
      handler = new DashboardContextHandler(deps);
      (deps.contextStore.delete as any).mockRejectedValue(new ContextDeleteBlockedError(2));

      await handler.handleMessage({
        type: 'dashboard.contexts.delete',
        requestId: 'req-del-blocked',
        contextId: 'env-1',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.delete.response');
      expect(resp.requestId).toBe('req-del-blocked');
      expect(resp.error).toBe('Context has 2 pending held run(s) — approve or reject them first');
      expect(resp.errorCode).toBe(ContextDeleteErrorCode.enum.pending_held_runs);

      // A blocked delete is a business rejection, not a server error: the
      // access-log row MUST carry outcome 'denied' (ContextDeleteBlockedError → denied).
      expect(accessLogRecord).toHaveBeenCalledTimes(1);
      expect(accessLogRecord.mock.calls[0][0]).toMatchObject({
        action: 'context.delete',
        outcome: AccessLogOutcome.enum.denied,
      });
    });
  });

  describe('context update — omitted vs explicitly-null vs value', () => {
    /** Drive `dashboard.contexts.update` and return the store's `updates` arg. */
    async function updatesFor(updates: Record<string, unknown>): Promise<Record<string, unknown>> {
      await handler.handleMessage({
        type: 'dashboard.contexts.update',
        requestId: 'req-upd',
        contextId: 'env-1',
        updates,
      } as unknown as DashboardPlatformToOrchMessage);
      const call = (deps.contextStore.update as any).mock.calls[0];
      expect(call).toBeDefined();
      expect(call[0]).toBe('org-1');
      expect(call[1]).toBe('env-1');
      return call[2] as Record<string, unknown>;
    }

    it('forwards an explicit null so the field is cleared', async () => {
      // The store skips undefined keys, so a null mapped to undefined left the
      // approval gate impossible to remove through the UI.
      const updates = await updatesFor({ requiredReviewers: null, holdExpirySeconds: null });

      expect(updates.requiredReviewers).toBeNull();
      expect(updates.holdExpirySeconds).toBeNull();
    });

    it('forwards a null concurrency strategy and branch restrictions', async () => {
      const updates = await updatesFor({ concurrencyStrategy: null, branchRestrictions: null });

      expect(updates.concurrencyStrategy).toBeNull();
      expect(updates.branchRestrictions).toBeNull();
    });

    it('still omits a field the message did not mention', async () => {
      const updates = await updatesFor({ name: 'renamed' });

      expect(updates.name).toBe('renamed');
      expect(updates.requiredReviewers).toBeUndefined();
      expect(updates.holdExpirySeconds).toBeUndefined();
      expect(updates.concurrencyStrategy).toBeUndefined();
      expect(updates.branchRestrictions).toBeUndefined();
    });

    it('maps a reviewer count to the stored array form', async () => {
      // The column holds a JSON array; the wire carries a count.
      const updates = await updatesFor({
        requiredReviewers: 2,
        holdExpirySeconds: 3600,
        branchRestrictions: ['main'],
        concurrencyStrategy: 'cancel-pending',
      });

      expect(updates.requiredReviewers).toEqual(['2']);
      expect(updates.holdExpirySeconds).toBe(3600);
      expect(updates.branchRestrictions).toEqual(['main']);
      expect(updates.concurrencyStrategy).toBe('cancel-pending');
    });
  });

  describe('test access (contexts.test_access.set)', () => {
    it('applies only allowLocalExecution when the policy allows it', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.test_access.set',
        requestId: 'req-ta1',
        contextId: 'env-1',
        allowLocalExecution: true,
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.update).toHaveBeenCalledWith('org-1', 'env-1', {
        allowLocalExecution: true,
      });
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.test_access.set.response');
      expect(resp.requestId).toBe('req-ta1');
      expect(resp.error).toBeUndefined();
    });

    it('is denied (CLI-only) when the policy disables the operation', async () => {
      // org_settings row disables contexts.test_access.set for this org.
      (deps.db.executeTakeFirst as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        dashboard_write_policy: { 'contexts.test_access.set': 'disabled' },
      });

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.test_access.set',
        requestId: 'req-ta2',
        contextId: 'env-1',
        allowLocalExecution: true,
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.contextStore.update).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.test_access.set.response');
      expect(resp.requestId).toBe('req-ta2');
      expect(resp.error).toBe('operation_disabled');
      expect(resp.operation).toBe('contexts.test_access.set');
    });
  });

  describe('variables', () => {
    it('handles dashboard.contexts.variables.list', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.variables.list',
        requestId: 'req-v1',
        contextId: 'env-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.variableStore.listVars).toHaveBeenCalledWith('org-1', 'env-1');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.variables.list.response');
      expect(resp.variables).toHaveLength(1);
      expect(resp.variables[0].key).toBe('APP_ENV');
      expect(resp.variables[0].locked).toBe(true);
    });
  });

  describe('bindings', () => {
    it('handles dashboard.contexts.bindings.list', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.bindings.list',
        requestId: 'req-b1',
        contextId: 'env-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.bindingStore.list).toHaveBeenCalledWith('org-1', 'env-1');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.bindings.list.response');
      expect(resp.bindings).toEqual([
        { scopePattern: 'aws/prod/**', hostPattern: '**' },
        { scopePattern: 'gcp/**', hostPattern: 'box-00002' },
      ]);
    });

    it('handles dashboard.contexts.bindings.set with host patterns', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.bindings.set',
        requestId: 'req-b2',
        contextId: 'env-1',
        bindings: [
          { scopePattern: 'prod/shared/**', hostPattern: '**' },
          { scopePattern: 'prod/hosts/box-00002/**', hostPattern: 'box-00002' },
        ],
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.bindingStore.set).toHaveBeenCalledWith('org-1', 'env-1', [
        { scopePattern: 'prod/shared/**', hostPattern: '**' },
        { scopePattern: 'prod/hosts/box-00002/**', hostPattern: 'box-00002' },
      ]);
    });
  });

  describe('secrets', () => {
    it('lists secrets from all backend stores', async () => {
      const pgStore = {
        listScopes: vi.fn().mockResolvedValue(['pg:aws/prod', 'pg:__source__/github']),
        listKeys: vi.fn().mockResolvedValue(['API_KEY', 'SECRET']),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
      };
      const vaultStore = {
        listScopes: vi.fn().mockResolvedValue(['databases/staging']),
        listKeys: vi.fn().mockResolvedValue(['DB_PASS']),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
      };
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', pgStore],
          ['vault', vaultStore],
        ]),
      );

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.list',
        requestId: 'req-sl',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.list.response');
      // pg:__source__/github is an internal scope and is filtered out
      expect(resp.secrets).toHaveLength(3);
      expect(resp.secrets[0].scope).toBe('pg:aws/prod');
      expect(resp.secrets[0].key).toBe('API_KEY');
      expect(resp.secrets[2].scope).toBe('vault:databases/staging');
      expect(resp.secrets[2].key).toBe('DB_PASS');
    });

    it('falls back to single secretStore when backendStores not set', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.list',
        requestId: 'req-sl2',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.secretStore.listScopes).toHaveBeenCalledWith('org-1');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.list.response');
    });

    it('handles dashboard.contexts.secrets.set routing to correct backend', async () => {
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn().mockResolvedValue(undefined),
        deleteSecret: vi.fn(),
      };
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-s1',
        scope: 'vault:aws/prod',
        key: 'NEW_KEY',
        sealed: enc.seal('secret-value'),
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(vaultStore.setSecret).toHaveBeenCalledWith(
        'org-1',
        'aws/prod',
        'NEW_KEY',
        'secret-value',
      );
      expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
    });

    it('routes a pg:-qualified write to the CONFIGURED store, never the registry-built one', async () => {
      // Composes `loadBackendStores` as the server bootstrap does. The registry's
      // own PgSecretStore for the seeded `pg` row carries no orchestrator config:
      // `customerSecretsEnabled` defaults to true (ignoring `pgCustomerSecrets:
      // false`), its key version is hardcoded to 1, and it has no old-master-key
      // fallback. Routing `pg:<path>` there makes two spellings of one scope differ.
      const registryPgStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn().mockResolvedValue(undefined),
        deleteSecret: vi.fn(),
      };
      deps.loadBackendStores = () =>
        loadRoutableStores(
          { loadAllStores: async () => new Map([['pg', registryPgStore as any]]) },
          {},
          deps.secretStore,
        );

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-cfg',
        scope: 'pg:aws/prod',
        key: 'NEW_KEY',
        sealed: enc.seal('secret-value'),
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.setSecret).toHaveBeenCalledWith(
        'org-1',
        'aws/prod',
        'NEW_KEY',
        'secret-value',
      );
      expect(registryPgStore.setSecret).not.toHaveBeenCalled();
    });

    it('handles dashboard.contexts.secrets.set for PG with prefixed scope', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-s2',
        scope: 'pg:aws/prod',
        key: 'NEW_KEY',
        sealed: enc.seal('secret-value'),
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      // Scopes are stored without the backend prefix
      expect(deps.secretStore.setSecret).toHaveBeenCalledWith(
        'org-1',
        'aws/prod',
        'NEW_KEY',
        'secret-value',
      );
    });

    it('handles dashboard.contexts.secrets.delete routing to correct backend', async () => {
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn(),
        deleteSecret: vi.fn().mockResolvedValue(undefined),
      };
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.delete',
        requestId: 'req-d1',
        scope: 'vault:databases/prod',
        key: 'DB_PASS',
      } as DashboardPlatformToOrchMessage);

      expect(vaultStore.deleteSecret).toHaveBeenCalledWith('org-1', 'databases/prod', 'DB_PASS');
    });
  });

  describe('held runs', () => {
    it('handles dashboard.held-runs.approve', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.held-runs.approve',
        requestId: 'req-h1',
        actor: { type: 'user', sub: 'kc-approver' },
        heldRunId: 'held-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.approvals.store.recordAndRelease).toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.held-runs.approve.response');
      expect(resp.error).toBeUndefined();
    });

    it('fails the gated job of a rejected job-scoped hold through rejectJob', async () => {
      deps.approvals.store.recordAndReject = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.held-runs.reject',
        requestId: 'req-h2',
        actor: { type: 'user', sub: 'kc-approver' },
        heldRunId: 'held-1',
        reason: 'wrong branch',
      } as DashboardPlatformToOrchMessage);

      expect((deps.sent[0] as any).type).toBe('dashboard.held-runs.reject.response');
      // fails-when: the handler routes a job hold to a run-level path, or drops the reason
      // the job's error carries.
      await vi.waitFor(() =>
        expect(deps.approvals.rejectJob).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'held-1', hold_scope: HoldScope.enum.job }),
          jobHoldRejectedReason('wrong branch'),
        ),
      );
    });
  });

  describe('scope CRUD', () => {
    it('handles dashboard.contexts.secrets.scope.create with PG prefix', async () => {
      deps.secretStore.createScope = vi.fn().mockResolvedValue(undefined);

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.create',
        requestId: 'req-sc1',
        scope: 'pg:aws/new-scope',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.secretStore.createScope).toHaveBeenCalledWith('org-1', 'aws/new-scope');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.create.response');
      expect(resp.error).toBeUndefined();
    });

    it('handles dashboard.contexts.secrets.scope.rename with PG prefix', async () => {
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'req-sr1',
        oldScope: 'pg:aws/old',
        newScope: 'pg:aws/new',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.secretStore.renameScope).toHaveBeenCalledWith('org-1', 'aws/old', 'aws/new');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.rename.response');
      expect(resp.error).toBeUndefined();
    });

    it('handles dashboard.contexts.secrets.scope.delete with PG prefix', async () => {
      deps.secretStore.deleteScope = vi.fn().mockResolvedValue(undefined);

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.delete',
        requestId: 'req-sd1',
        scope: 'pg:aws/old-scope',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.secretStore.deleteScope).toHaveBeenCalledWith('org-1', 'aws/old-scope');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.delete.response');
      expect(resp.error).toBeUndefined();
    });

    it('routes scope operations to correct backend', async () => {
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
        deleteScope: vi.fn().mockResolvedValue(undefined),
      };
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.delete',
        requestId: 'req-sd2',
        scope: 'vault:databases/staging',
      } as DashboardPlatformToOrchMessage);

      expect(vaultStore.deleteScope).toHaveBeenCalledWith('org-1', 'databases/staging');
    });

    it('refuses a rename that crosses backends instead of renaming inside the source', async () => {
      // Ignoring the backend each scope resolves to renames INSIDE the source
      // store: `pg:a -> vault:b` rewrites the pg scope to `b` while the operator
      // is told the secrets live in Vault, re-encrypted under an AAD scope name
      // that points at the wrong store.
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
        renameScope: vi.fn().mockResolvedValue(undefined),
      };
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'req-xbr',
        oldScope: 'pg:aws/old',
        newScope: 'vault:aws/new',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.secretStore.renameScope).not.toHaveBeenCalled();
      expect(vaultStore.renameScope).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.rename.response');
      expect(resp.error).toContain('across backends');
      // Both scopes resolve against ONE backend-map snapshot: with a load per
      // scope, a backend registered or removed between them can turn a
      // cross-backend rename into an accepted same-backend one.
      expect(deps.loadBackendStores).toHaveBeenCalledTimes(1);
    });

    it('allows a rename that stays inside one non-default backend', async () => {
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
        renameScope: vi.fn().mockResolvedValue(undefined),
      };
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'req-vbr',
        oldScope: 'vault:aws/old',
        newScope: 'vault:aws/new',
      } as DashboardPlatformToOrchMessage);

      expect(vaultStore.renameScope).toHaveBeenCalledWith('org-1', 'aws/old', 'aws/new');
      expect(deps.secretStore.renameScope).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.error).toBeUndefined();
    });

    it('refuses a rename from an unqualified scope to a non-default backend', async () => {
      // An unqualified scope resolves to the default backend, so `a -> vault:b`
      // is just as much a cross-backend move as `pg:a -> vault:b`.
      const vaultStore = {
        listScopes: vi.fn(),
        listKeys: vi.fn(),
        setSecret: vi.fn(),
        deleteSecret: vi.fn(),
        renameScope: vi.fn().mockResolvedValue(undefined),
      };
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);
      deps.loadBackendStores = vi.fn().mockResolvedValue(
        new Map([
          ['pg', deps.secretStore],
          ['vault', vaultStore],
        ]),
      );

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'req-ubr',
        oldScope: 'aws/old',
        newScope: 'vault:aws/new',
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.renameScope).not.toHaveBeenCalled();
      expect(vaultStore.renameScope).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.error).toContain('across backends');
    });

    it('returns error when backend does not support scope creation', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.create',
        requestId: 'req-sc-err',
        scope: 'pg:aws/scope',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.create.response');
      expect(resp.error).toContain('does not support');
    });
  });

  describe('scope-name validation', () => {
    it('rejects handleScopeCreate for a scope with an empty path segment', async () => {
      deps.secretStore.createScope = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.create',
        requestId: 'r1',
        scope: 'pg:a//b',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.create.response');
      expect(resp.requestId).toBe('r1');
      expect(resp.error).toContain('empty path segments');
      expect(deps.secretStore.createScope).not.toHaveBeenCalled();
    });

    it('rejects handleScopeCreate for a scope containing a percent', async () => {
      deps.secretStore.createScope = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.create',
        requestId: 'r1b',
        scope: 'pg:a%b',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as any;
      expect(resp.error).toEqual(expect.any(String));
      expect(deps.secretStore.createScope).not.toHaveBeenCalled();
    });

    it('allows renaming a malformed scope to a valid one', async () => {
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'r2',
        oldScope: 'pg:bad%name',
        newScope: 'pg:good/name',
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.renameScope).toHaveBeenCalledWith('org-1', 'bad%name', 'good/name');
      const resp = deps.sent[0] as any;
      expect(resp.type).toBe('dashboard.contexts.secrets.scope.rename.response');
      expect(resp.error).toBeUndefined();
    });

    it('rejects renaming to a malformed newScope', async () => {
      deps.secretStore.renameScope = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.scope.rename',
        requestId: 'r3',
        oldScope: 'pg:good/name',
        newScope: 'pg:bad%name',
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.renameScope).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.requestId).toBe('r3');
      expect(resp.error).toEqual(expect.any(String));
    });

    it('rejects setting a secret into a malformed scope', async () => {
      deps.secretStore.setSecret = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'r4',
        scope: 'pg:a//b',
        key: 'K',
        sealed: enc.seal('V'),
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.requestId).toBe('r4');
      expect(resp.error).toEqual(expect.any(String));
    });

    it('rejects setting a secret whose key would make the at-rest AAD ambiguous', async () => {
      // The AAD is `orgId:scope:key`: scope 'b' + key 'c:d' equals scope 'b:c' +
      // key 'd', so a ciphertext would authenticate at the other location.
      deps.secretStore.setSecret = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'r5',
        scope: 'pg:prod',
        key: 'c:d',
        sealed: enc.seal('V'),
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
      const resp = deps.sent[0] as any;
      expect(resp.requestId).toBe('r5');
      expect(resp.error).toMatch(/letters, digits/);
    });

    it('still deletes a secret whose key predates the key rule', async () => {
      // Delete stays unvalidated so a key stored before the rule stays removable.
      deps.secretStore.deleteSecret = vi.fn().mockResolvedValue(undefined);

      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.delete',
        requestId: 'r6',
        scope: 'pg:prod',
        key: 'c:d',
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.deleteSecret).toHaveBeenCalledWith('org-1', 'prod', 'c:d');
      const resp = deps.sent[0] as any;
      expect(resp.requestId).toBe('r6');
      expect(resp.error).toBeUndefined();
    });
  });

  describe('unknown messages', () => {
    it('returns false for non-context messages', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.run.detail',
        requestId: 'req-x',
        runId: 'run-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(false);
      expect(deps.sent).toHaveLength(0);
    });
  });

  // ── `dashboard.held-runs.approve` orch-side trust model (security invariant) ──
  //
  // Threat: a compromised Platform credential or a rogue Platform process
  // driving the Platform→Orchestrator dispatch surface. The handler reads the
  // hold with `approvals.store.getById(orgId, heldRunId)`, where `orgId` is the
  // request's `orgId` or else the connection org. Tenant isolation holds at that
  // org-scoped lookup: a `heldRunId` outside the org resolves to nothing, and
  // the response carries a non-actionable error string with no further side
  // effects (`recordAndRelease` never runs). The decision records the actor
  // from `msg.actor`, and an approval that satisfies the hold resumes the held
  // job, step or workflow after the response is sent.
  describe('tenant-isolation invariants under a rogue Platform', () => {
    it('looks the hold up under the connection org (tenant-isolation gate)', async () => {
      // fails-when: the approve path reads the hold without the org filter.
      await handler.handleMessage({
        type: 'dashboard.held-runs.approve',
        requestId: 'req-isolation-1',
        actor: { type: 'user', sub: 'kc-approver' },
        heldRunId: 'forged-held-id',
      } as DashboardPlatformToOrchMessage);

      expect(deps.approvals.store.getById).toHaveBeenCalledWith(deps.orgId, 'forged-held-id');
    });

    it('an unknown or resolved hold → error response without further side effects', async () => {
      (deps.approvals.store.getById as ReturnType<typeof vi.fn>).mockResolvedValueOnce(undefined);

      await handler.handleMessage({
        type: 'dashboard.held-runs.approve',
        requestId: 'req-not-found',
        actor: { type: 'user', sub: 'kc-approver' },
        heldRunId: 'forged-or-already-resolved',
      } as DashboardPlatformToOrchMessage);

      const resp = deps.sent[0] as { type: string; requestId: string; error?: string };
      expect(resp.type).toBe('dashboard.held-runs.approve.response');
      expect(resp.requestId).toBe('req-not-found');
      expect(resp.error).toMatch(/not found or already resolved/i);

      expect(deps.sent).toHaveLength(1);
      expect(deps.approvals.store.recordAndRelease).not.toHaveBeenCalled();
      expect(deps.contextStore.create).not.toHaveBeenCalled();
      expect(deps.variableStore.setVar).not.toHaveBeenCalled();
      expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
    });
  });

  // ── `dashboard.contexts.secrets.set` orch-side trust model (security invariant) ──
  //
  // Threat: a compromised Platform credential or a rogue Platform process
  // driving the Platform→Orchestrator dispatch surface. The wire schema
  // (`contextSecretSetRequestSchema`, engine `protocol/messages/dashboard.ts`)
  // carries no `orgId`; `handleSecretSet` calls
  // `store.setSecret(this.deps.orgId, scope, key, value)` with the orchestrator's
  // OWN org. Cross-tenant write is impossible by construction: one process, one
  // org; another tenant's secrets live in another orchestrator's DB.
  //
  // The PG backend (`secrets/pg-secret-store.ts`) also binds AAD =
  // orgId:scope:key, and its INSERT hardcodes org_id, so a cross-org row would
  // fail AAD verification on decrypt.
  //
  // A rogue Platform CAN inject values into THIS tenant's runs (with a rerun):
  // by design, the Platform is the authority for this tenant's dashboard secret
  // CRUD. The invariant pinned here is *cross-tenant impossibility*.
  describe('tenant-isolation invariants under a rogue Platform', () => {
    it('handleSecretSet always uses this.deps.orgId — never a Platform-supplied org hint', async () => {
      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-orgid-1',
        scope: 'pg:aws/prod',
        key: 'API_KEY',
        sealed: enc.seal('attacker-controlled-value'),
      } as DashboardPlatformToOrchMessage);

      expect(deps.secretStore.setSecret).toHaveBeenCalledOnce();
      const [orgIdArg, scopeArg, keyArg] = (deps.secretStore.setSecret as ReturnType<typeof vi.fn>)
        .mock.calls[0];
      expect(orgIdArg).toBe(deps.orgId);
      expect(orgIdArg).toBe('org-1');
      expect(scopeArg).toBe('aws/prod');
      expect(keyArg).toBe('API_KEY');
    });

    it('malicious scope strings are stored as data, not interpreted as namespace separators', async () => {
      // Path-traversal and SQL-shaped scopes MUST reach store.setSecret as plain
      // data, never as another orgId or scope; pg-secret-store.ts uses
      // parameterised SQL, so they are stored as-is.
      const maliciousScopes = [
        '../org-other/aws/prod',
        "aws/prod' OR org_id='other",
        'pg:../../etc/passwd',
        'pg:other-tenant/admin',
        '\u0000pg:null-byte',
      ];

      for (const scope of maliciousScopes) {
        (deps.secretStore.setSecret as ReturnType<typeof vi.fn>).mockClear();
        await handler.handleMessage({
          type: 'dashboard.contexts.secrets.set',
          requestId: `req-malicious-${scope}`,
          scope,
          key: 'EVIL_KEY',
          sealed: enc.seal('evil-value'),
        } as DashboardPlatformToOrchMessage);

        // The store layer (PG/Vault) accepts or rejects the scope shape; either
        // way the orgId argument is deps.orgId.
        if ((deps.secretStore.setSecret as ReturnType<typeof vi.fn>).mock.calls.length > 0) {
          const [orgIdArg] = (deps.secretStore.setSecret as ReturnType<typeof vi.fn>).mock.calls[0];
          expect(orgIdArg).toBe(deps.orgId);
        }
      }
    });

    it('Platform-supplied orgId field on the wire is ignored if smuggled (defense-in-depth)', async () => {
      // A strict Zod parse strips `orgId`; this test bypasses the schema to
      // prove the handler itself never reads one off the message.
      await handler.handleMessage({
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-smuggle-orgid',
        scope: 'pg:test',
        key: 'KEY',
        sealed: enc.seal('value'),
        orgId: 'other-tenant-org',
      } as unknown as DashboardPlatformToOrchMessage);

      const [orgIdArg] = (deps.secretStore.setSecret as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(orgIdArg).toBe('org-1');
      expect(orgIdArg).not.toBe('other-tenant-org');
    });
  });

  describe('held runs request-org scoping', () => {
    it('scopes the held-runs list query to the request orgId when the Platform carries one', async () => {
      // A remote run's hold lives under its own `remote_sources` org, not the
      // connection org; honoring the carried org surfaces it to `kici approve`.
      const handled = await handler.handleMessage({
        type: 'dashboard.held-runs.list',
        requestId: 'req-hr-list',
        runId: 'run-remote-1',
        orgId: 'org-remote',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.db.where).toHaveBeenCalledWith('held_runs.org_id', '=', 'org-remote');
      expect(deps.db.where).not.toHaveBeenCalledWith('held_runs.org_id', '=', 'org-1');
      expect(deps.db.where).toHaveBeenCalledWith('held_runs.run_id', '=', 'run-remote-1');
    });

    it('falls back to the connection org for the held-runs list when no orgId is carried', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.held-runs.list',
        requestId: 'req-hr-list-connection-org',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.db.where).toHaveBeenCalledWith('held_runs.org_id', '=', 'org-1');
    });

    it('scopes a held-runs approve to the request orgId when the Platform carries one', async () => {
      const handled = await handler.handleMessage({
        type: 'dashboard.held-runs.approve',
        requestId: 'req-hr-approve',
        actor: { type: 'user', sub: 'kc-approver' },
        heldRunId: 'hold-1',
        orgId: 'org-remote',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      expect(deps.approvals.store.getById).toHaveBeenCalledWith('org-remote', 'hold-1');
    });
  });

  describe('handleEnvHistory hasMore', () => {
    const testActor = { type: 'user' as const, sub: 'zsub-test' };

    function makeRuns(n: number) {
      return Array.from({ length: n }, (_, i) => ({
        id: `run-${i}`,
        run_id: `rid-${i}`,
        workflow_name: 'ci',
        status: 'success',
        ref: 'refs/heads/main',
        sha: 'abc',
        started_at: new Date('2026-01-01'),
        completed_at: new Date('2026-01-01'),
        context: 'production',
      }));
    }

    it('exactly limit rows available -> hasMore false, returns all rows', async () => {
      // The handler queries limit+1 (21) rows.
      (deps.db.execute as any).mockResolvedValueOnce(makeRuns(20));

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.history',
        requestId: 'req-hist-1',
        actor: testActor,
        contextId: 'env-1',
        limit: 20,
        offset: 0,
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      const resp = deps.sent.at(-1) as any;
      expect(resp.type).toBe('dashboard.contexts.history.response');
      expect(resp.hasMore).toBe(false);
      expect(resp.runs).toHaveLength(20);
    });

    it('limit+1 rows available -> hasMore true, probe row sliced off', async () => {
      // The 21st probe row must not leak to the client.
      (deps.db.execute as any).mockResolvedValueOnce(makeRuns(21));

      const handled = await handler.handleMessage({
        type: 'dashboard.contexts.history',
        requestId: 'req-hist-2',
        actor: testActor,
        contextId: 'env-1',
        limit: 20,
        offset: 0,
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      const resp = deps.sent.at(-1) as any;
      expect(resp.hasMore).toBe(true);
      expect(resp.runs).toHaveLength(20);
    });
  });
});

// ── encrypted-posture (browser-sealed) secret / variable writes ───────────────

describe('DashboardContextHandler — encrypted dashboard writes', () => {
  let deps: ReturnType<typeof createMockDeps>;
  let handler: DashboardContextHandler;
  let key: Awaited<ReturnType<typeof generateDashboardEncryptionKey>>;
  const SECRET = 'a'.repeat(64);

  function seal(value: string, orchPubDer: Buffer) {
    return { keyId: key.kid, ...sealToDer(value, orchPubDer) };
  }

  beforeEach(async () => {
    deps = createMockDeps();
    key = await generateDashboardEncryptionKey(SECRET);
    deps.dashboardEncryption = {
      resolve: async () => ({
        activeKid: key.kid,
        publicJwk: key.publicJwk,
        decryptPrivateKeyDer: async (kid: string) =>
          kid === key.kid ? decryptPrivateKey(key.encryptedPrivateKey, SECRET) : null,
      }),
    };
    handler = new DashboardContextHandler(deps);
    invalidateDashboardWritePolicyCache();
  });

  it('decrypts a sealed secrets.set and stores the plaintext', async () => {
    const env = seal('s3cr3t', key.publicKeyDer);
    const handled = await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-seal',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      sealed: env,
    } as DashboardPlatformToOrchMessage);
    expect(handled).toBe(true);
    expect(deps.secretStore.setSecret).toHaveBeenCalledWith('org-1', 'prod', 'API_KEY', 's3cr3t');
    const resp = deps.sent.at(-1) as any;
    expect(resp.type).toBe('dashboard.contexts.secrets.set.response');
    expect(resp.error).toBeUndefined();
  });

  it('decrypts a sealed variables.set and stores the plaintext', async () => {
    const env = seal('v4lue', key.publicKeyDer);
    await handler.handleMessage({
      type: 'dashboard.contexts.variables.set',
      requestId: 'r-vseal',
      actor: { type: 'user', sub: 'u' },
      contextId: 'ctx-1',
      key: 'TOKEN',
      sealed: env,
    } as DashboardPlatformToOrchMessage);
    expect(deps.variableStore.setVar).toHaveBeenCalledWith(
      'org-1',
      'ctx-1',
      'TOKEN',
      'v4lue',
      undefined,
    );
  });

  it('refuses a frame with no sealed envelope under any posture', async () => {
    // The plaintext frame bypasses the wire schema; the handler refuses it without
    // reading the posture.
    const handled = await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-plain',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      value: 'plaintext-leak',
    } as unknown as DashboardPlatformToOrchMessage);
    expect(handled).toBe(true);
    expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
    const resp = deps.sent.at(-1) as any;
    expect(resp.error).toBe(DashboardSealedWriteError.enum.operation_requires_encryption);
  });

  it('rejects a sealed envelope whose keyId is unknown', async () => {
    const env = { keyId: 'bogus-kid', ephemeralPublicKey: 'AA==', encrypted: 'AAAA' };
    await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-badkid',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      sealed: env,
    } as DashboardPlatformToOrchMessage);
    expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
    const resp = deps.sent.at(-1) as any;
    expect(resp.error).toBe('unknown_encryption_key');
  });

  it('fails closed when no encryption key is available (resolver returns null)', async () => {
    deps.dashboardEncryption = { resolve: async () => null };
    handler = new DashboardContextHandler(deps);
    const env = seal('x', key.publicKeyDer);
    await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-nokey',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      sealed: env,
    } as DashboardPlatformToOrchMessage);
    expect(deps.secretStore.setSecret).not.toHaveBeenCalled();
    expect((deps.sent.at(-1) as any).error).toBe('encryption_unavailable');
  });

  it('decrypts a sealed secrets.set under an absent posture and under a stored encrypted posture', async () => {
    await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-absent',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      sealed: seal('first', key.publicKeyDer),
    } as DashboardPlatformToOrchMessage);
    expect(deps.secretStore.setSecret).toHaveBeenCalledWith('org-1', 'prod', 'API_KEY', 'first');

    invalidateDashboardWritePolicyCache();
    (deps.db.executeTakeFirst as any).mockResolvedValue({
      dashboard_write_policy: { 'secrets.set': 'encrypted' },
    });
    await handler.handleMessage({
      type: 'dashboard.contexts.secrets.set',
      requestId: 'r-stored',
      actor: { type: 'user', sub: 'u' },
      scope: 'prod',
      key: 'API_KEY',
      sealed: seal('second', key.publicKeyDer),
    } as DashboardPlatformToOrchMessage);
    expect(deps.secretStore.setSecret).toHaveBeenCalledWith('org-1', 'prod', 'API_KEY', 'second');
    expect((deps.sent.at(-1) as any).error).toBeUndefined();
  });

  it('variables.set still accepts a plaintext value under the permissive default', async () => {
    // breaks-if-wrong: the tri-state path for variables still uses a plaintext value.
    await handler.handleMessage({
      type: 'dashboard.contexts.variables.set',
      requestId: 'r-vplain',
      actor: { type: 'user', sub: 'u' },
      contextId: 'ctx-1',
      key: 'TOKEN',
      value: 'plain-ok',
    } as DashboardPlatformToOrchMessage);
    expect(deps.variableStore.setVar).toHaveBeenCalledWith(
      'org-1',
      'ctx-1',
      'TOKEN',
      'plain-ok',
      undefined,
    );
  });
});

describe('DashboardContextHandler held-runs list hold types', () => {
  let deps: ReturnType<typeof createMockDeps>;
  let handler: DashboardContextHandler;

  beforeEach(() => {
    deps = createMockDeps();
    handler = new DashboardContextHandler(deps);
    invalidateDashboardWritePolicyCache();
  });

  /** A held-runs row as the list query selects it. */
  function heldRow(holdType: string): Record<string, unknown> {
    return {
      id: 'hr-1',
      run_id: 'run-1',
      job_id: 'job-1',
      context_id: 'env-1',
      context_name: 'production',
      hold_type: holdType,
      queue_type: 'context',
      status: 'pending',
      reason: 'held',
      approved_by: null,
      created_at: new Date('2026-01-01'),
      resolved_at: null,
      expires_at: new Date('2026-01-02'),
      hold_scope: 'workflow',
      step_index: null,
      approval_requirement: null,
      payload: null,
      contributor_username: null,
      trust_tier: null,
    };
  }

  /** Run the held-runs list handler over one row and return its wire holdType. */
  async function listHoldType(holdType: string): Promise<string> {
    (deps.db.execute as any).mockResolvedValueOnce([heldRow(holdType)]).mockResolvedValueOnce([]);

    await handler.handleMessage({
      type: 'dashboard.held-runs.list',
      requestId: 'req-held',
    } as DashboardPlatformToOrchMessage);

    const resp = deps.sent.at(-1) as any;
    expect(resp.type).toBe('dashboard.held-runs.list.response');
    return resp.heldRuns[0].holdType;
  }

  it('emits a retired spelling verbatim: migration 158 rewrote every stored row', async () => {
    // fails-when: a reader still maps the retired spelling onto the gate vocabulary.
    expect(await listHoldType('wait_timer')).toBe('wait_timer');
  });

  it('passes a current hold type through untouched', async () => {
    for (const member of HoldType.options) {
      expect(await listHoldType(member)).toBe(member);
    }
  });

  it('passes an unknown hold type through untouched', async () => {
    // The gray fallback badge stays reachable for a genuinely unknown type.
    expect(await listHoldType('some_future_type')).toBe('some_future_type');
  });

  describe('heldRunId filter', () => {
    /** Every `.where(...)` argument tuple the list query built. */
    function whereCalls(): unknown[][] {
      return (deps.db.where as any).mock.calls as unknown[][];
    }

    it('narrows on held_runs.id when heldRunId is given', async () => {
      (deps.db.execute as any)
        .mockResolvedValueOnce([heldRow(HoldType.enum.security)])
        .mockResolvedValueOnce([]);

      const handled = await handler.handleMessage({
        type: 'dashboard.held-runs.list',
        requestId: 'req-held-id',
        heldRunId: 'hr-1',
      } as DashboardPlatformToOrchMessage);

      expect(handled).toBe(true);
      // The predicate must reach the query builder: narrowing in memory would
      // ship the org's whole hold history over the wire.
      expect(whereCalls()).toContainEqual(['held_runs.id', '=', 'hr-1']);

      const resp = deps.sent.at(-1) as any;
      expect(resp.heldRuns).toHaveLength(1);
      expect(resp.heldRuns[0].id).toBe('hr-1');
    });

    it('omits the id predicate when heldRunId is absent', async () => {
      (deps.db.execute as any).mockResolvedValueOnce([heldRow(HoldType.enum.reviewer)]);

      await handler.handleMessage({
        type: 'dashboard.held-runs.list',
        requestId: 'req-held-noid',
      } as DashboardPlatformToOrchMessage);

      expect(whereCalls().some((call) => call[0] === 'held_runs.id')).toBe(false);
    });
  });

  // ── the self-approval gate, driven through the handler ────────────────────
  //
  // `applyDecision` refuses an approve when `actorSub === triggererSub`, so the
  // live actor's subject and the stored `execution_runs.triggered_by` must render
  // one principal identically. Splitting `triggered_by` on its first colon breaks
  // an agent-mediated trigger (` via agent:<label>` suffix) and a service account
  // (`service:` prefix), silently admitting every self-approval.
  //
  // These drive the handler, not the mapper: the mapper's unit tests cannot see
  // a caller that stopped using it.
  describe('held-runs approve — self-approval gate', () => {
    /**
     * The db mock answers per selected column: both `org_settings` reads hit the
     * same table, so the table alone cannot disambiguate them.
     */
    function selfApprovalHandler(triggeredBy: string) {
      const sent: unknown[] = [];
      let lastSelect = '';
      const db: any = {
        selectFrom: vi.fn().mockReturnThis(),
        select: vi.fn((col: string) => {
          lastSelect = col;
          return db;
        }),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst: vi.fn(async () => {
          if (lastSelect === 'dashboard_write_policy') return { dashboard_write_policy: null };
          if (lastSelect === 'allow_self_approval') return { allow_self_approval: false };
          if (lastSelect === 'triggered_by') return { triggered_by: triggeredBy };
          return undefined;
        }),
      };
      const store = {
        getById: vi.fn().mockResolvedValue({
          id: 'hr-self',
          run_id: 'run-self',
          org_id: 'org-1',
          status: 'pending',
          hold_scope: 'job',
          // No clauses: any actor the self-approval gate does not block is
          // eligible, so a refusal here can only come from that gate.
          approval_requirement: { clauses: [], expiresAt: '', reason: '' },
        }),
        listDecisions: vi.fn().mockResolvedValue([]),
        recordDecision: vi.fn().mockResolvedValue(undefined),
        recordAndRelease: vi.fn().mockResolvedValue({ heldRunId: 'hr-self', runId: 'run-self' }),
      };
      const deps = {
        orgId: 'org-1',
        send: (msg: unknown) => sent.push(msg),
        db,
        contextStore: {} as any,
        variableStore: {} as any,
        bindingStore: {} as any,
        secretStore: {} as any,
        approvals: {
          store: store as any,
          teamMembershipLookup: () => new Set<string>(),
          resumeJob: vi.fn().mockResolvedValue(undefined),
          rejectJob: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as DashboardContextHandlerDeps;
      invalidateDashboardWritePolicyCache();
      return { handler: new DashboardContextHandler(deps), sent, store };
    }

    async function approveAs(triggeredBy: string, actor: ActorPrincipal) {
      const { handler: h, sent, store } = selfApprovalHandler(triggeredBy);
      await h.handleMessage({
        type: 'dashboard.held-runs.approve',
        requestId: 'req-self',
        heldRunId: 'hr-self',
        actor,
      } as DashboardPlatformToOrchMessage);
      return { resp: sent.at(-1) as any, store };
    }

    it('refuses a user who triggered the run through an agent', async () => {
      const actor: ActorPrincipal = { type: 'user', sub: 'kc-1' };
      const { resp, store } = await approveAs(
        stringifyActor({ type: 'user', sub: 'kc-1', agent: { label: 'builder' } }),
        actor,
      );
      expect(resp.error).toMatch(/not eligible/);
      expect(store.recordAndRelease).not.toHaveBeenCalled();
    });

    it('refuses the service account that triggered the run', async () => {
      const { resp, store } = await approveAs(
        stringifyActor({ type: 'service_account', id: 'ops-token' }),
        { type: 'service_account', id: 'ops-token' },
      );
      expect(resp.error).toMatch(/not eligible/);
      expect(store.recordAndRelease).not.toHaveBeenCalled();
    });

    it('refuses the system component that triggered the run', async () => {
      const { resp, store } = await approveAs(
        stringifyActor({ type: 'system', component: 'dispatcher' }),
        { type: 'system', component: 'dispatcher' },
      );
      expect(resp.error).toMatch(/not eligible/);
      expect(store.recordAndRelease).not.toHaveBeenCalled();
    });

    it('still admits a different user', async () => {
      // The negative control: the gate must refuse the triggerer, not everyone.
      const { resp, store } = await approveAs(
        stringifyActor({ type: 'user', sub: 'kc-1', agent: { label: 'builder' } }),
        { type: 'user', sub: 'kc-2' },
      );
      expect(resp.error).toBeUndefined();
      expect(store.recordAndRelease).toHaveBeenCalled();
    });
  });

  /**
   * The relay answer goes out at the durable record, not at the resume.
   *
   * Releasing a workflow-scoped fork-PR hold replays the whole stored dispatch
   * context (measured 9.8 s against the Platform's 10 s relay budget), so acking
   * after it answered 504 and the retry hit "already resolved".
   */
  describe('held-runs approve — answers before the resume', () => {
    function applierHandler(resumeJob: (signal: unknown) => Promise<void>) {
      const sent: unknown[] = [];
      const accessLogRecord = vi.fn();
      let lastSelect = '';
      const db: any = {
        selectFrom: vi.fn().mockReturnThis(),
        select: vi.fn((col: string) => {
          lastSelect = col;
          return db;
        }),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst: vi.fn(async () => {
          if (lastSelect === 'dashboard_write_policy') return { dashboard_write_policy: null };
          if (lastSelect === 'allow_self_approval') return { allow_self_approval: true };
          if (lastSelect === 'triggered_by') return { triggered_by: 'user:kc-other' };
          return undefined;
        }),
      };
      const store = {
        getById: vi.fn().mockResolvedValue({
          id: 'hr-async',
          run_id: 'run-async',
          job_id: 'deploy',
          org_id: 'org-1',
          status: 'pending',
          hold_scope: 'job',
          approval_requirement: { clauses: [], expiresAt: '', reason: '' },
        }),
        listDecisions: vi.fn().mockResolvedValue([]),
        recordDecision: vi.fn().mockResolvedValue(undefined),
        recordAndRelease: vi.fn().mockResolvedValue({
          holdId: 'hr-async',
          runId: 'run-async',
          jobId: 'deploy',
          scope: 'job',
          stepIndex: null,
          triggerSource: 'explicit',
        }),
      };
      const deps = {
        orgId: 'org-1',
        send: (msg: unknown) => sent.push(msg),
        db,
        contextStore: {} as any,
        variableStore: {} as any,
        bindingStore: {} as any,
        secretStore: {} as any,
        accessLog: { record: accessLogRecord },
        approvals: {
          store: store as any,
          teamMembershipLookup: () => new Set<string>(),
          resumeJob,
          rejectJob: vi.fn().mockResolvedValue(undefined),
        },
      } as unknown as DashboardContextHandlerDeps;
      invalidateDashboardWritePolicyCache();
      return { handler: new DashboardContextHandler(deps), sent, store, accessLogRecord };
    }

    const approveMsg = {
      type: 'dashboard.held-runs.approve',
      requestId: 'req-async',
      heldRunId: 'hr-async',
      actor: { type: 'user', sub: 'kc-approver' },
    } as DashboardPlatformToOrchMessage;

    it('sends the response while the resume is still running', async () => {
      let releaseResume: (() => void) | undefined;
      const h = applierHandler(
        () =>
          new Promise<void>((resolve) => {
            releaseResume = resolve;
          }),
      );

      await h.handler.handleMessage(approveMsg);

      const resp = h.sent.at(-1) as { type: string; error?: string };
      expect(resp.type).toBe('dashboard.held-runs.approve.response');
      expect(resp.error).toBeUndefined();
      expect(h.store.recordAndRelease).toHaveBeenCalledTimes(1);
      // Answered with the resume still in flight.
      expect(releaseResume).toBeDefined();

      releaseResume!();
      await vi.waitFor(() => expect(h.accessLogRecord).toHaveBeenCalledTimes(1));
      expect(h.accessLogRecord.mock.calls[0][0]).toMatchObject({
        action: 'held_run.approve',
        outcome: 'allowed',
      });
    });

    // fails-when: the relayed `autoApprove` marker is dropped — the entry is then
    // the interactive `held_run.approve`. Pins the Platform-routed half of the
    // shared action mapping the direct admin route also uses.
    it('audits a relayed --approve-all as held_run.auto_approve', async () => {
      const h = applierHandler(() => Promise.resolve());

      await h.handler.handleMessage({
        ...approveMsg,
        autoApprove: true,
      } as DashboardPlatformToOrchMessage);

      await vi.waitFor(() => expect(h.accessLogRecord).toHaveBeenCalledTimes(1));
      expect(h.accessLogRecord.mock.calls[0][0]).toMatchObject({
        action: 'held_run.auto_approve',
        outcome: 'allowed',
      });
    });

    it('still answers OK when the resume throws, and audits the failure as error', async () => {
      // A failed resume surfaces as one `held_run.approve` access-log entry with
      // outcome `error` (dashboard activity view, `kici-admin access-log`). The
      // approval is durable, so the answer stays a success.
      const h = applierHandler(() => Promise.reject(new Error('dispatcher exploded')));

      await h.handler.handleMessage(approveMsg);

      const resp = h.sent.at(-1) as { type: string; error?: string };
      expect(resp.error).toBeUndefined();
      await vi.waitFor(() => expect(h.accessLogRecord).toHaveBeenCalledTimes(1));
      expect(h.accessLogRecord.mock.calls[0][0]).toMatchObject({
        action: 'held_run.approve',
        outcome: 'error',
      });
      expect(h.accessLogRecord.mock.calls[0][0].errorMessage).toContain('dispatcher exploded');
    });
  });
});

/**
 * Pins the access_log row and response frame of every single-call handler, so a
 * refactor of the shared record / respond skeleton cannot move an audit field.
 */
describe('DashboardContextHandler access_log rows', () => {
  const actor: ActorPrincipal = { type: 'user', sub: 'u-pin' };
  type Deps = ReturnType<typeof createMockDeps>;
  interface Case {
    msg: Record<string, unknown>;
    action: string;
    target: { type: string; id: string };
    /** Make the op's store call throw. */
    fail: (deps: Deps) => void;
    /** Extra deps the success path needs. */
    prepare?: (deps: Deps) => void;
  }
  const reject = () => vi.fn().mockRejectedValue(new Error('store down'));
  const scopeOps = (deps: Deps) => {
    Object.assign(deps.secretStore, {
      createScope: vi.fn().mockResolvedValue(undefined),
      renameScope: vi.fn().mockResolvedValue(undefined),
      deleteScope: vi.fn().mockResolvedValue(undefined),
    });
  };
  const cases: Case[] = [
    {
      msg: { type: 'dashboard.contexts.list' },
      action: 'context.list.read',
      target: { type: 'context', id: 'org-1' },
      fail: (d) => (d.contextStore.list = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.variables.list', contextId: 'env-1' },
      action: 'context_var.list.read',
      target: { type: 'context', id: 'env-1' },
      fail: (d) => (d.variableStore.listVars = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.variables.delete', contextId: 'env-1', key: 'K' },
      action: 'context_var.delete',
      target: { type: 'context', id: 'env-1:K' },
      fail: (d) => (d.variableStore.deleteVar = reject()),
    },
    {
      msg: {
        type: 'dashboard.contexts.source-overrides.list',
        contextId: 'env-1',
        routingKey: 'github:o/r',
      },
      action: 'source_override.list.read',
      target: { type: 'context', id: 'env-1:github:o/r' },
      fail: (d) => (d.variableStore.listSourceOverrides = reject()),
    },
    {
      msg: {
        type: 'dashboard.contexts.source-overrides.set',
        contextId: 'env-1',
        routingKey: 'github:o/r',
        key: 'K',
        value: 'v',
      },
      action: 'source_override.set',
      target: { type: 'context', id: 'env-1:github:o/r:K' },
      fail: (d) => (d.variableStore.setSourceOverride = reject()),
    },
    {
      msg: {
        type: 'dashboard.contexts.source-overrides.delete',
        contextId: 'env-1',
        routingKey: 'github:o/r',
        key: 'K',
      },
      action: 'source_override.delete',
      target: { type: 'context', id: 'env-1:github:o/r:K' },
      fail: (d) => (d.variableStore.deleteSourceOverride = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.bindings.list', contextId: 'env-1' },
      action: 'context_binding.list.read',
      target: { type: 'context', id: 'env-1' },
      fail: (d) => (d.bindingStore.list = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.bindings.set', contextId: 'env-1', bindings: [] },
      action: 'context_binding.set',
      target: { type: 'context', id: 'env-1' },
      fail: (d) => (d.bindingStore.set = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.secrets.list' },
      action: 'secret.list.read',
      target: { type: 'secret_scope', id: 'org-1' },
      fail: (d) => (d.loadBackendStores = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.secrets.delete', scope: 'aws/prod', key: 'K' },
      action: 'secret.delete',
      target: { type: 'secret_scope', id: 'aws/prod:K' },
      fail: (d) => (d.secretStore.deleteSecret = reject()),
    },
    {
      msg: { type: 'dashboard.contexts.secrets.scope.create', scope: 'aws/new' },
      action: 'secret_scope.create',
      target: { type: 'secret_scope', id: 'aws/new' },
      prepare: scopeOps,
      fail: () => undefined, // the mock store has no createScope
    },
    {
      msg: {
        type: 'dashboard.contexts.secrets.scope.rename',
        oldScope: 'aws/old',
        newScope: 'aws/new',
      },
      action: 'secret_scope.rename',
      target: { type: 'secret_scope', id: 'aws/old->aws/new' },
      prepare: scopeOps,
      fail: () => undefined, // the mock store has no renameScope
    },
    {
      msg: { type: 'dashboard.contexts.secrets.scope.delete', scope: 'aws/old' },
      action: 'secret_scope.delete',
      target: { type: 'secret_scope', id: 'aws/old' },
      prepare: scopeOps,
      fail: () => undefined, // the mock store has no deleteScope
    },
    {
      msg: { type: 'dashboard.contexts.history', contextId: 'env-1' },
      action: 'context.history.read',
      target: { type: 'context', id: 'env-1' },
      fail: (d) => Object.assign(d.db, { execute: reject() }),
    },
    {
      msg: { type: 'dashboard.held-runs.list' },
      action: 'held_run.list.read',
      target: { type: 'held_run', id: 'org-1' },
      fail: (d) => Object.assign(d.db, { execute: reject() }),
    },
  ];

  const gated: Record<string, string> = {
    'dashboard.contexts.variables.delete': 'variables.delete',
    'dashboard.contexts.source-overrides.set': 'contexts.source_overrides.set',
    'dashboard.contexts.source-overrides.delete': 'contexts.source_overrides.delete',
    'dashboard.contexts.bindings.set': 'contexts.bindings.set',
    'dashboard.contexts.secrets.delete': 'secrets.delete',
    'dashboard.contexts.secrets.scope.create': 'secrets.scope.create',
    'dashboard.contexts.secrets.scope.rename': 'secrets.scope.rename',
    'dashboard.contexts.secrets.scope.delete': 'secrets.scope.delete',
  };

  async function drive(c: Case, mode: 'ok' | 'fail' | 'denied') {
    invalidateDashboardWritePolicyCache();
    const deps = createMockDeps();
    const record = vi.fn().mockResolvedValue(undefined);
    deps.accessLog = { record } as never;
    deps.routingKey = 'rk-bound';
    if (mode === 'fail') c.fail(deps);
    else c.prepare?.(deps);
    if (mode === 'denied') {
      (
        deps.db as unknown as { executeTakeFirst: ReturnType<typeof vi.fn> }
      ).executeTakeFirst.mockResolvedValueOnce({
        dashboard_write_policy: { [gated[c.msg.type as string]]: 'disabled' },
      });
    }
    const handler = new DashboardContextHandler(deps);
    await handler.handleMessage({
      ...c.msg,
      requestId: 'req-pin',
      actor,
    } as unknown as DashboardPlatformToOrchMessage);
    await vi.waitFor(() => expect(record).toHaveBeenCalled());
    return { deps, sent: deps.sent as Array<Record<string, unknown>>, record };
  }

  /** The one row an op must write: the bound scope, the case's action and target. */
  function expectOneRow(
    record: ReturnType<typeof vi.fn>,
    c: Case,
    outcome: string,
    errorMessage: string | null,
  ) {
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({
      orgId: 'org-1',
      routingKey: 'rk-bound',
      actor,
      action: c.action,
      target: c.target,
      requestId: 'req-pin',
      source: 'platform_proxy',
      outcome,
      errorMessage,
    });
  }

  // fails-when: any op's allowed row changes org, routing key, action, target or source
  it.each(cases)('$msg.type records one allowed row and answers once', async (c) => {
    const { sent, record } = await drive(c, 'ok');
    expectOneRow(record, c, 'allowed', null);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: `${c.msg.type}.response`, requestId: 'req-pin' });
    expect(Object.keys(sent[0]).slice(0, 2)).toEqual(['type', 'requestId']);
    expect(sent[0].error).toBeUndefined();
  });

  // fails-when: a policy-disabled write runs its store call, or records anything but one denied row
  it.each(cases.filter((c) => gated[c.msg.type as string]))(
    '$msg.type is refused with one denied row when its operation is disabled',
    async (c) => {
      const op = gated[c.msg.type as string];
      const { deps, sent, record } = await drive(c, 'denied');
      expectOneRow(record, c, 'denied', `operation_disabled:${op}`);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        requestId: 'req-pin',
        error: 'operation_disabled',
        operation: op,
      });
      const stores = [deps.variableStore, deps.bindingStore, deps.secretStore] as unknown as Array<
        Record<string, ReturnType<typeof vi.fn>>
      >;
      for (const store of stores) {
        for (const [name, fn] of Object.entries(store)) {
          if (/^(set|delete|create|rename)/.test(name)) expect(fn, name).not.toHaveBeenCalled();
        }
      }
    },
  );

  // fails-when: a failing op records allowed, drops its error message, or sends no error frame
  it.each(cases)('$msg.type records one error row and an error frame on failure', async (c) => {
    const { sent, record } = await drive(c, 'fail');
    expect(record).toHaveBeenCalledTimes(1);
    const row = record.mock.calls[0][0];
    expect(row).toMatchObject({
      orgId: 'org-1',
      routingKey: 'rk-bound',
      action: c.action,
      target: c.target,
      outcome: 'error',
      source: 'platform_proxy',
    });
    expect(typeof row.errorMessage).toBe('string');
    expect(sent).toEqual([
      { type: `${c.msg.type}.response`, requestId: 'req-pin', error: row.errorMessage },
    ]);
  });
});
