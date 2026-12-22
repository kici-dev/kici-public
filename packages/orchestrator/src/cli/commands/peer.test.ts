import { describe, expect, it, vi, beforeEach } from 'vitest';
import { runCli } from '../../__test-helpers__/cli.js';

const mockCreateToken = vi.fn();
const mockListTokens = vi.fn();
const mockRevokeTokens = vi.fn();
const mockListActive = vi.fn();
const mockRevoke = vi.fn();
const mockRevokeAll = vi.fn();
const mockResetRaftStateDirect = vi.fn();
const mockPrunePeerCredentialsDirect = vi.fn();

vi.mock('./shared/db.js', () => ({
  withDb: vi.fn(async (fn: (db: any) => Promise<any>) => fn({})),
}));

vi.mock('@kici-dev/shared', async (importActual) => {
  const actual = await importActual<typeof import('@kici-dev/shared')>();
  return {
    ...actual,
    resetRaftStateDirect: (...args: unknown[]) => mockResetRaftStateDirect(...args),
    prunePeerCredentialsDirect: (...args: unknown[]) => mockPrunePeerCredentialsDirect(...args),
  };
});

const mockSilenceJoinTokenLogger = vi.fn();

vi.mock('../../cluster/join-token.js', () => {
  return {
    JoinTokenManager: class MockJoinTokenManager {
      createToken = mockCreateToken;
      listTokens = mockListTokens;
      revokeTokens = mockRevokeTokens;
    },
    silenceJoinTokenLogger: mockSilenceJoinTokenLogger,
  };
});

vi.mock('../../cluster/peer-credentials.js', () => {
  return {
    PeerCredentialIssuance: { Self: 'self' },
    PeerCredentialStore: class MockPeerCredentialStore {
      listActive = mockListActive;
      revoke = mockRevoke;
      revokeAll = mockRevokeAll;
    },
  };
});

const { registerPeerCommands, runPeerForget } = await import('./peer.js');
const { PeerForgetOutcome } = await import('@kici-dev/engine');

async function runCommand(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const mockGetClient = () => ({}) as any;
  return runCli((p) => registerPeerCommands(p, mockGetClient), args);
}

describe('peer CLI commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('create-token', () => {
    it('creates token with default role (coordinator) and expiry', async () => {
      mockCreateToken.mockResolvedValue('kici_join_v1.routing.secret123');

      const { stdout } = await runCommand(['peer', 'create-token']);

      expect(mockCreateToken).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'default',
          routingKey: 'default',
          createdBy: 'cli',
          role: 'coordinator',
          expiryMs: 3600_000,
        }),
      );
      expect(stdout).toContain('kici_join_v1.routing.secret123');
      expect(stdout).toContain('role: coordinator');
      expect(stdout).toContain('works until it expires');
    });

    it('creates token with specified role and expiry', async () => {
      mockCreateToken.mockResolvedValue('kici_join_v1.r.s');

      await runCommand([
        'peer',
        'create-token',
        '--role',
        'worker',
        '--expiry-hours',
        '24',
        '--org',
        'org-42',
        '--routing-key',
        'github:42',
      ]);

      expect(mockCreateToken).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: 'org-42',
          routingKey: 'github:42',
          createdBy: 'cli',
          role: 'worker',
          expiryMs: 24 * 3600_000,
        }),
      );
    });

    it('rejects invalid role', async () => {
      const { stderr, exitCode } = await runCommand(['peer', 'create-token', '--role', 'admin']);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('--role must be "coordinator" or "worker"');
      expect(mockCreateToken).not.toHaveBeenCalled();
    });

    it('emits structured JSON when --json is set', async () => {
      mockCreateToken.mockResolvedValue('kici_join_v1.routing.secret-json');

      const { stdout } = await runCommand([
        'peer',
        'create-token',
        '--role',
        'worker',
        '--expiry-hours',
        '2',
        '--org',
        'org-json',
        '--routing-key',
        'github:json',
        '--created-by',
        'deploy-app',
        '--json',
      ]);

      // A single JSON document with no prose footer, so callers can `JSON.parse` it.
      const parsed = JSON.parse(stdout);
      expect(parsed).toEqual(
        expect.objectContaining({
          token: 'kici_join_v1.routing.secret-json',
          role: 'worker',
          orgId: 'org-json',
          routingKey: 'github:json',
        }),
      );
      expect(typeof parsed.expiresAt).toBe('string');
      expect(stdout).not.toContain('works until it expires');
      expect(mockCreateToken).toHaveBeenCalledWith(
        expect.objectContaining({
          createdBy: 'deploy-app',
          role: 'worker',
          expiryMs: 2 * 3600_000,
        }),
      );
      // The module logger's info line must not leak into the JSON stdout.
      expect(mockSilenceJoinTokenLogger).toHaveBeenCalledTimes(1);
    });

    it('does not silence the module logger in non-JSON mode', async () => {
      mockCreateToken.mockResolvedValue('kici_join_v1.r.s');

      await runCommand(['peer', 'create-token']);

      expect(mockSilenceJoinTokenLogger).not.toHaveBeenCalled();
    });
  });

  describe('list-tokens', () => {
    const record = {
      id: '0b0b6c2e-4f1a-4d3b-9a43-1c2d3e4f5a6b',
      role: 'worker',
      orgId: 'org-1',
      routingKey: 'github:1',
      createdBy: 'deploy-app',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      expiresAt: new Date('2026-01-01T01:00:00Z'),
      consumedAt: null,
      consumedBy: null,
      consumedByInstance: null,
    };

    // fails-when: --created-by does not reach the manager, or a date stays a Date object.
    it('passes the attribution filter and emits ISO dates as JSON', async () => {
      mockListTokens.mockResolvedValue([record]);

      const { stdout } = await runCommand([
        'peer',
        'list-tokens',
        '--created-by',
        'deploy-app',
        '--json',
      ]);

      expect(mockListTokens).toHaveBeenCalledWith({ createdBy: 'deploy-app' });
      expect(JSON.parse(stdout)).toEqual({
        tokens: [
          {
            ...record,
            createdAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-01-01T01:00:00.000Z',
          },
        ],
      });
    });

    it('lists every token in table format when no filter is set', async () => {
      mockListTokens.mockResolvedValue([record]);

      const { stdout } = await runCommand(['peer', 'list-tokens']);

      expect(mockListTokens).toHaveBeenCalledWith({ createdBy: undefined });
      expect(stdout).toContain(record.id);
      expect(stdout).toContain('unused');
    });

    // fails-when: the table reads only consumedByInstance, which a token consumed
    // before that column existed leaves null.
    it('shows a consumed token with no recorded instance as consumed', async () => {
      mockListTokens.mockResolvedValue([
        { ...record, consumedAt: new Date('2026-01-01T00:30:00Z'), consumedBy: 'coord-a' },
      ]);

      const { stdout } = await runCommand(['peer', 'list-tokens']);

      expect(stdout).toContain('| consumed');
      expect(stdout).not.toContain('unused');
    });

    it('says so when there are no tokens', async () => {
      mockListTokens.mockResolvedValue([]);

      const { stdout } = await runCommand(['peer', 'list-tokens']);

      expect(stdout).toContain('No join tokens found.');
    });
  });

  describe('revoke-tokens', () => {
    // fails-when: the attribution selector is dropped or --json prints the logger line.
    // breaks-if-wrong: an attribution revoke reaches the manager unchanged.
    it('revokes by attribution and emits the count as JSON', async () => {
      mockRevokeTokens.mockResolvedValue(3);

      const { stdout, exitCode } = await runCommand([
        'peer',
        'revoke-tokens',
        '--created-by',
        'deploy-app',
        '--json',
      ]);

      expect(exitCode).toBeNull();
      expect(mockRevokeTokens).toHaveBeenCalledWith({ createdBy: 'deploy-app' });
      expect(JSON.parse(stdout)).toEqual({ revoked: 3 });
      expect(mockSilenceJoinTokenLogger).toHaveBeenCalledTimes(1);
    });

    it('revokes one token by id', async () => {
      mockRevokeTokens.mockResolvedValue(1);
      const id = '0b0b6c2e-4f1a-4d3b-9a43-1c2d3e4f5a6b';

      const { stdout } = await runCommand(['peer', 'revoke-tokens', '--id', id]);

      expect(mockRevokeTokens).toHaveBeenCalledWith({ id });
      expect(stdout).toContain('Revoked 1 join tokens.');
    });

    // fails-when: a revoke with no selector reaches the manager and deletes every token.
    it.each([[[]], [['--id', '0b0b6c2e-4f1a-4d3b-9a43-1c2d3e4f5a6b', '--created-by', 'x']]])(
      'refuses a selector that is not exactly one of --id and --created-by: %j',
      async (args) => {
        const { stderr, exitCode } = await runCommand(['peer', 'revoke-tokens', ...args]);

        expect(exitCode).toBe(1);
        expect(stderr).toContain('pass exactly one of --id and --created-by');
        expect(mockRevokeTokens).not.toHaveBeenCalled();
      },
    );

    it('refuses an id that is not a UUID', async () => {
      const { stderr, exitCode } = await runCommand(['peer', 'revoke-tokens', '--id', 'nope']);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('--id must be a join token id (a UUID), got "nope"');
      expect(mockRevokeTokens).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    // fails-when: the mapper spreads the store row and prints proof keys.
    // breaks-if-wrong: every documented field is present.
    it('emits JSON without credential material', async () => {
      mockListActive.mockResolvedValue([
        {
          id: 'row-1',
          instanceId: 'coord-a',
          role: 'coordinator',
          credentialHash: 'a'.repeat(64),
          sourceTokenHash: 'b'.repeat(64),
          routingKeys: [],
          createdAt: new Date('2026-01-01T00:00:00Z'),
          lastSeenAt: new Date('2026-01-02T00:00:00Z'),
          lastValidatedBy: 'coord-b',
          expiresAt: new Date('2026-04-01T00:00:00Z'),
          revokedAt: null,
          metadata: { issuance: 'self' },
        },
      ]);

      const { stdout } = await runCommand(['peer', 'list', '--json']);

      expect(JSON.parse(stdout)).toEqual({
        peers: [
          {
            id: 'row-1',
            instanceId: 'coord-a',
            role: 'coordinator',
            selfIssued: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            lastSeenAt: '2026-01-02T00:00:00.000Z',
            lastValidatedBy: 'coord-b',
            expiresAt: '2026-04-01T00:00:00.000Z',
          },
        ],
      });
      expect(stdout).not.toContain('a'.repeat(64));
      expect(stdout).not.toContain('b'.repeat(64));
    });

    it('lists active peers in table format', async () => {
      mockListActive.mockResolvedValue([
        {
          instanceId: 'inst-1',
          role: 'coordinator',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          lastSeenAt: new Date('2026-01-02T00:00:00Z'),
          expiresAt: new Date('2026-04-01T00:00:00Z'),
        },
        {
          instanceId: 'inst-2',
          role: 'worker',
          createdAt: new Date('2026-01-05T00:00:00Z'),
          lastSeenAt: null,
          expiresAt: new Date('2026-04-05T00:00:00Z'),
        },
      ]);

      const { stdout } = await runCommand(['peer', 'list']);

      expect(mockListActive).toHaveBeenCalledTimes(1);
      expect(stdout).toContain('inst-1');
      expect(stdout).toContain('inst-2');
      expect(stdout).toContain('coordinator');
      expect(stdout).toContain('worker');
      expect(stdout).toContain('never');
    });

    it('shows message when no active peers', async () => {
      mockListActive.mockResolvedValue([]);

      const { stdout } = await runCommand(['peer', 'list']);

      expect(stdout).toContain('No active peers found.');
    });
  });

  describe('revoke', () => {
    it('says so when the instance has no active credential', async () => {
      // fails-when: a revoke that matched nothing reports a revoked credential
      mockRevoke.mockResolvedValue(0);
      const { stdout, exitCode } = await runCommand(['peer', 'revoke', '--instance-id', 'gone']);
      expect(exitCode).toBeNull();
      expect(stdout).toContain('Peer gone has no active credential; nothing was revoked.');
      expect(stdout).not.toContain('credential revoked');
    });

    it('revokes a peer by instance ID', async () => {
      // breaks-if-wrong: a revoke that matched a credential still reports it
      mockRevoke.mockResolvedValue(1);

      const { stdout } = await runCommand(['peer', 'revoke', '--instance-id', 'inst-42']);

      expect(mockRevoke).toHaveBeenCalledWith('inst-42');
      expect(stdout).toContain('inst-42');
      expect(stdout).toContain('revoked');
      // fails-when: the message promises a disconnect; nothing closes a revoked
      // peer's open connections, the revoke only refuses its next authentication.
      expect(stdout).toContain('next connection attempt is refused');
      expect(stdout).not.toMatch(/disconnected/i);
    });
  });

  describe('revoke-all', () => {
    it('refuses without --confirm flag', async () => {
      const { stderr, exitCode } = await runCommand(['peer', 'revoke-all']);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('Pass --confirm to proceed');
      expect(mockRevokeAll).not.toHaveBeenCalled();
    });

    it('revokes all with --confirm flag', async () => {
      mockRevokeAll.mockResolvedValue(5);

      const { stdout } = await runCommand(['peer', 'revoke-all', '--confirm']);

      expect(mockRevokeAll).toHaveBeenCalledTimes(1);
      expect(stdout).toContain('Revoked 5 peer credentials.');
    });
  });

  describe('prune-credentials', () => {
    const originalKiciDbUrl = process.env.KICI_DATABASE_URL;

    beforeEach(() => {
      delete process.env.KICI_DATABASE_URL;
    });

    it('restore env after prune-credentials suite', () => {
      if (originalKiciDbUrl !== undefined) process.env.KICI_DATABASE_URL = originalKiciDbUrl;
      expect(true).toBe(true);
    });

    it('requires --filter (commander-enforced)', async () => {
      const { exitCode } = await runCommand([
        'peer',
        'prune-credentials',
        '--database-url',
        'postgresql://localhost/kici',
      ]);
      // requiredOption throws `commander.missingMandatoryOptionValue` before the
      // action runs; exitOverride catches it rather than process.exit, so
      // exitCode stays null.
      expect(mockPrunePeerCredentialsDirect).not.toHaveBeenCalled();
      expect(exitCode).toBeNull();
    });

    it('refuses without --database-url (direct-DB only)', async () => {
      const { stderr, exitCode } = await runCommand([
        'peer',
        'prune-credentials',
        '--filter',
        'e2e-%',
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('requires --database-url');
      expect(mockPrunePeerCredentialsDirect).not.toHaveBeenCalled();
    });

    it('deletes peer_credentials rows matching the NOT-LIKE filter in direct-DB mode', async () => {
      mockPrunePeerCredentialsDirect.mockResolvedValue({ deleted: 7 });

      const { stdout } = await runCommand([
        'peer',
        'prune-credentials',
        '--filter',
        'e2e-%',
        '--database-url',
        'postgresql://localhost/kici',
      ]);

      expect(mockPrunePeerCredentialsDirect).toHaveBeenCalledWith('postgresql://localhost/kici', {
        keepInstanceIdPattern: 'e2e-%',
      });
      expect(stdout).toContain('7 rows deleted');
    });

    it('emits JSON when --json is passed', async () => {
      mockPrunePeerCredentialsDirect.mockResolvedValue({ deleted: 0 });

      const { stdout } = await runCommand([
        'peer',
        'prune-credentials',
        '--filter',
        'e2e-%',
        '--database-url',
        'postgresql://localhost/kici',
        '--json',
      ]);

      const parsed = JSON.parse(stdout);
      expect(parsed).toEqual({ deleted: 0 });
    });

    it('accepts KICI_DATABASE_URL from env (no --database-url flag)', async () => {
      process.env.KICI_DATABASE_URL = 'postgresql://env-host/kici';
      mockPrunePeerCredentialsDirect.mockResolvedValue({ deleted: 3 });

      const { stdout } = await runCommand(['peer', 'prune-credentials', '--filter', 'keep-%']);

      expect(mockPrunePeerCredentialsDirect).toHaveBeenCalledWith('postgresql://env-host/kici', {
        keepInstanceIdPattern: 'keep-%',
      });
      expect(stdout).toContain('3 rows deleted');
    });
  });

  describe('reset-raft-state', () => {
    const originalKiciDbUrl = process.env.KICI_DATABASE_URL;

    beforeEach(() => {
      delete process.env.KICI_DATABASE_URL;
    });

    it('restore env after suite', () => {
      if (originalKiciDbUrl !== undefined) process.env.KICI_DATABASE_URL = originalKiciDbUrl;
      expect(true).toBe(true);
    });

    it('refuses without --database-url (direct-DB only)', async () => {
      const { stderr, exitCode } = await runCommand(['peer', 'reset-raft-state']);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('requires --database-url');
      expect(mockResetRaftStateDirect).not.toHaveBeenCalled();
    });

    it('deletes raft_state rows in direct-DB mode', async () => {
      mockResetRaftStateDirect.mockResolvedValue({ rowsDeleted: 3 });

      const { stdout } = await runCommand([
        'peer',
        'reset-raft-state',
        '--database-url',
        'postgresql://localhost/kici',
      ]);

      expect(mockResetRaftStateDirect).toHaveBeenCalledWith('postgresql://localhost/kici');
      expect(stdout).toContain('3 rows deleted');
    });

    it('emits JSON when --json is passed', async () => {
      mockResetRaftStateDirect.mockResolvedValue({ rowsDeleted: 0 });

      const { stdout } = await runCommand([
        'peer',
        'reset-raft-state',
        '--database-url',
        'postgresql://localhost/kici',
        '--json',
      ]);

      const parsed = JSON.parse(stdout);
      expect(parsed).toEqual({ rowsDeleted: 0 });
    });

    it('accepts KICI_DATABASE_URL from env', async () => {
      process.env.KICI_DATABASE_URL = 'postgresql://env-host/kici';
      mockResetRaftStateDirect.mockResolvedValue({ rowsDeleted: 1 });

      const { stdout } = await runCommand(['peer', 'reset-raft-state']);

      expect(mockResetRaftStateDirect).toHaveBeenCalledWith('postgresql://env-host/kici');
      expect(stdout).toContain('1 rows deleted');
    });
  });
});

describe('kici-admin peer forget (runPeerForget)', () => {
  const result = (coordinator: string, outcome: (typeof PeerForgetOutcome.options)[number]) => ({
    coordinator,
    outcome,
    detail: `${outcome} on ${coordinator}`,
  });

  function run(
    results: ReturnType<typeof result>[],
    opts = { json: false, timeout: '15', yes: false },
  ) {
    const out: string[] = [];
    const client = { forgetPeer: vi.fn(async () => ({ instanceId: 'coord-b', results })) };
    return {
      client,
      out,
      code: runPeerForget(client, 'coord-b', opts, {
        out: (line) => out.push(line),
        confirm: async () => true,
        interactive: true,
      }),
    };
  }

  it('prints one line per coordinator and exits 0 when every coordinator forgot it', async () => {
    const r = run([
      result('coord-a', PeerForgetOutcome.enum.forgotten),
      result('coord-c', PeerForgetOutcome.enum['not-found']),
    ]);
    expect(await r.code).toBe(0);
    expect(r.client.forgetPeer).toHaveBeenCalledWith({ instanceId: 'coord-b', timeoutMs: 15_000 });
    expect(r.out).toEqual([
      'coord-a: forgotten — forgotten on coord-a',
      'coord-c: not-found — not-found on coord-c',
    ]);
  });

  // fails-when: a coordinator that kept the peer (or never answered) exits 0
  it('exits 1 when a coordinator still has the peer or did not answer', async () => {
    for (const outcome of [PeerForgetOutcome.enum.connected, PeerForgetOutcome.enum.error]) {
      const r = run([
        result('coord-a', PeerForgetOutcome.enum.forgotten),
        result('coord-c', outcome),
      ]);
      expect(await r.code).toBe(1);
    }
  });

  it('--json prints the route body', async () => {
    const r = run([result('coord-a', PeerForgetOutcome.enum.forgotten)], {
      json: true,
      timeout: '15',
      yes: false,
    });
    await r.code;
    expect(JSON.parse(r.out.join('\n'))).toMatchObject({ instanceId: 'coord-b' });
  });

  it('refuses an out-of-range --timeout', async () => {
    await expect(run([], { json: false, timeout: '61', yes: false }).code).rejects.toThrow(
      '--timeout',
    );
  });
  describe('backstop acknowledgement', () => {
    const consequence =
      'coord-b is the last coordinator peer this coordinator knows: forgetting it switches the event-provision backstop back on';
    function client() {
      return {
        forgetPeer: vi.fn(async (body: { acknowledgeBackstop?: boolean }) =>
          body.acknowledgeBackstop
            ? {
                instanceId: 'coord-b',
                results: [result('coord-a', PeerForgetOutcome.enum.forgotten)],
              }
            : {
                instanceId: 'coord-b',
                results: [result('coord-a', PeerForgetOutcome.enum['acknowledgement-required'])],
                acknowledgementRequired: true,
                error: consequence,
              },
        ),
      };
    }
    const opts = { json: false, timeout: '15', yes: false };

    it('asks with the consequence and retries with the acknowledgement on yes', async () => {
      const c = client();
      const confirm = vi.fn(async () => true);
      const code = await runPeerForget(c, 'coord-b', opts, {
        out: () => {},
        confirm,
        interactive: true,
      });
      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining('event-provision backstop back on'),
      );
      expect(c.forgetPeer).toHaveBeenLastCalledWith(
        expect.objectContaining({ acknowledgeBackstop: true }),
      );
      expect(code).toBe(0);
    });

    it('a declined prompt sends no acknowledgement and exits 0', async () => {
      const c = client();
      const code = await runPeerForget(c, 'coord-b', opts, {
        out: () => {},
        confirm: async () => false,
        interactive: true,
      });
      expect(c.forgetPeer).toHaveBeenCalledTimes(1);
      expect(code).toBe(0);
    });

    // fails-when: a script without --yes forgets the backstop-guarding coordinator
    it('refuses without a terminal and without --yes, naming the consequence', async () => {
      const c = client();
      await expect(
        runPeerForget(c, 'coord-b', opts, {
          out: () => {},
          confirm: async () => true,
          interactive: false,
        }),
      ).rejects.toThrow(/backstop back on.*Pass --yes/s);
      expect(c.forgetPeer).toHaveBeenCalledTimes(1);
    });

    it('--yes acknowledges up front and never asks', async () => {
      const c = client();
      const confirm = vi.fn(async () => true);
      const code = await runPeerForget(
        c,
        'coord-b',
        { ...opts, yes: true },
        { out: () => {}, confirm, interactive: false },
      );
      expect(c.forgetPeer).toHaveBeenCalledTimes(1);
      expect(c.forgetPeer).toHaveBeenCalledWith(
        expect.objectContaining({ acknowledgeBackstop: true }),
      );
      expect(confirm).not.toHaveBeenCalled();
      expect(code).toBe(0);
    });

    // breaks-if-wrong: a forget with no backstop impact is never prompted for
    it('sends no acknowledgement when no coordinator needs one', async () => {
      const r = run([result('coord-a', PeerForgetOutcome.enum.forgotten)]);
      expect(await r.code).toBe(0);
      expect(r.client.forgetPeer).toHaveBeenCalledTimes(1);
      expect(r.client.forgetPeer).toHaveBeenCalledWith({
        instanceId: 'coord-b',
        timeoutMs: 15_000,
      });
    });
  });

  it('exits 1 when a coordinator kept a recently seen peer', async () => {
    const r = run([
      result('coord-a', PeerForgetOutcome.enum.forgotten),
      result('coord-c', PeerForgetOutcome.enum.recent),
    ]);
    expect(await r.code).toBe(1);
  });
});
