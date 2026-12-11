import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WS_MAX_PAYLOAD_BYTES,
  DASHBOARD_REQUEST_TYPE_SET,
  DashboardResponseErrorCode,
  PROTOCOL_VERSION,
  JoinErrorCode,
  buildJoinRefusal,
  STATUS_FREE_TEXT_MAX,
  type OrchestratorToPlatformMessage,
} from '@kici-dev/engine';
import {
  PlatformClient,
  DASHBOARD_FRAME_TYPES,
  type DashboardFrameType,
  classifyDashboardRequestError,
  type PlatformClientOptions,
} from './platform-client.js';

/** vi.hoisted runs before imports, so the hoisted vi.mock factory can see these. */
const { mockInstances, mockConstructorArgs } = vi.hoisted(() => {
  return {
    mockInstances: [] as import('node:events').EventEmitter[],
    // The argv of each `new WebSocket(...)` call, for the TLS / maxPayload tests.
    mockConstructorArgs: [] as unknown[][],
  };
});

/** The factory must be self-contained, so it imports EventEmitter itself. */
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');

  class MockWS extends EventEmitter {
    static OPEN = 1;
    static CLOSED = 3;

    readyState = 1; // OPEN
    sentMessages: string[] = [];
    closeCode?: number;
    closeReason?: string;

    constructor(...args: unknown[]) {
      super();
      mockConstructorArgs.push(args);
      mockInstances.push(this);
    }

    send(data: string): void {
      this.sentMessages.push(data);
    }

    close(code?: number, reason?: string): void {
      this.closeCode = code;
      this.closeReason = reason;
      this.readyState = 3; // CLOSED
      setImmediate(() => {
        this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
      });
    }
  }

  return {
    default: MockWS,
    WebSocket: MockWS,
  };
});

interface MockWsInstance {
  readyState: number;
  sentMessages: string[];
  closeCode?: number;
  closeReason?: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, listener: (...args: unknown[]) => void): MockWsInstance;
}

function getLatestMock(): MockWsInstance {
  return mockInstances[mockInstances.length - 1] as unknown as MockWsInstance;
}

function getSentMessages(mock: MockWsInstance): unknown[] {
  return mock.sentMessages.map((m) => JSON.parse(m));
}

function simulateMessage(mock: MockWsInstance, data: unknown): void {
  mock.emit('message', JSON.stringify(data));
}

function simulateOpen(mock: MockWsInstance): void {
  mock.emit('open');
}

function createClient(overrides: Partial<PlatformClientOptions> = {}) {
  return new PlatformClient({
    url: 'ws://localhost:9999/ws',
    token: 'test-api-key',
    onWebhookRelay: vi.fn().mockResolvedValue(undefined),
    heartbeatIntervalMs: 30_000,
    maxReconnectDelayMs: 60_000,
    ...overrides,
  });
}

function authenticateClient(client: PlatformClient): MockWsInstance {
  client.connect();
  const mock = getLatestMock();
  simulateOpen(mock);
  simulateMessage(mock, {
    type: 'auth.success',
    githubWebhookUrl: null,
    orgId: 'org_test',
    orgPublicAlias: 'oal_test',
    connectionId: 'conn-123',
  });
  return mock;
}

beforeEach(() => {
  mockInstances.length = 0;
  mockConstructorArgs.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PlatformClient', () => {
  describe('getGithubWebhookUrl', () => {
    function authWith(extra: Record<string, unknown>) {
      const client = createClient();
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'c1',
        orgId: 'org_a',
        orgPublicAlias: 'oal_test',
        githubWebhookUrl: null,
        ...extra,
      });
      return client;
    }

    // fails-when: the value from auth.success is not stored.
    // breaks-if-wrong: getOrgId() is unchanged.
    it('returns the URL from the last auth.success', () => {
      const client = authWith({ githubWebhookUrl: 'https://api.kici.dev/webhook/org_a/github' });
      expect(client.getGithubWebhookUrl()).toBe('https://api.kici.dev/webhook/org_a/github');
      expect(client.getOrgId()).toBe('org_a');
    });

    it('returns null when the Platform sends null', () => {
      expect(authWith({ githubWebhookUrl: null }).getGithubWebhookUrl()).toBeNull();
    });
  });

  /**
   * Authenticates once per frame on one socket, returning what `read` reports
   * after each auth.success.
   */
  function readAfterEachAuth(
    read: (client: PlatformClient) => string | undefined,
    ...extras: Array<Record<string, unknown>>
  ): Array<string | undefined> {
    const client = createClient();
    client.connect();
    const mock = getLatestMock();
    simulateOpen(mock);
    return extras.map((extra) => {
      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'c1',
        orgId: 'org_a',
        orgPublicAlias: 'oal_test',
        githubWebhookUrl: null,
        ...extra,
      });
      return read(client);
    });
  }

  describe('getDashboardUrl', () => {
    const basesAfter = (...extras: Array<Record<string, unknown>>) =>
      readAfterEachAuth((client) => client.getDashboardUrl(), ...extras);

    it('is undefined before auth', () => {
      expect(createClient().getDashboardUrl()).toBeUndefined();
    });

    // fails-when: handleAuthSuccess only assigns when the field is present, so a
    //   reconnect to a Platform that sends no base keeps linking to the old one.
    it('tracks the base of the last auth.success, clearing it when omitted', () => {
      expect(basesAfter({ dashboardUrl: 'https://app.kici.dev' }, {})).toEqual([
        'https://app.kici.dev',
        undefined,
      ]);
    });

    it('treats an empty base as absent', () => {
      expect(basesAfter({ dashboardUrl: '' })).toEqual([undefined]);
    });
  });

  describe('getGithubManifestCallbackUrl', () => {
    const pagesAfter = (...extras: Array<Record<string, unknown>>) =>
      readAfterEachAuth((client) => client.getGithubManifestCallbackUrl(), ...extras);

    it('is undefined before auth', () => {
      expect(createClient().getGithubManifestCallbackUrl()).toBeUndefined();
    });

    // fails-when: handleAuthSuccess only assigns when the field is present, so a
    //   reconnect to a Platform that serves no page keeps advertising the old one.
    it('tracks the page of the last auth.success, clearing it when omitted', () => {
      expect(
        pagesAfter(
          { githubManifestCallbackUrl: 'https://kici.corp.example/github/manifest-callback' },
          {},
        ),
      ).toEqual(['https://kici.corp.example/github/manifest-callback', undefined]);
    });

    it('treats an empty page URL as absent', () => {
      expect(pagesAfter({ githubManifestCallbackUrl: '' })).toEqual([undefined]);
    });
  });

  describe('connection lifecycle', () => {
    it('starts in disconnected state', () => {
      const client = createClient();
      expect(client.state).toBe('disconnected');
    });

    it('transitions: disconnected -> connecting -> authenticating on open', () => {
      const client = createClient();
      client.connect();

      expect(client.state).toBe('connecting');

      const mock = getLatestMock();
      simulateOpen(mock);

      expect(client.state).toBe('authenticating');
    });

    it('sends auth.request with capabilities on open', () => {
      const client = createClient();
      client.connect();

      const mock = getLatestMock();
      simulateOpen(mock);

      const sent = getSentMessages(mock);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({
        type: 'auth.request',
        token: 'test-api-key',
        protocolVersion: PROTOCOL_VERSION,
        // fails-when: the auth.request advertises the removed dashboard-request manifest.
        capabilities: { orchRole: 'coordinator' },
      });
    });

    // fails-when: the orchestrator sends no release version, so a Platform cannot refuse a
    // newer one
    it('auth.request carries componentVersion', () => {
      for (const componentVersion of ['0.30.0', '0.30.0-4512']) {
        const client = createClient({ componentVersion });
        client.connect();
        const mock = getLatestMock();
        simulateOpen(mock);
        expect(getSentMessages(mock)[0]).toMatchObject({
          type: 'auth.request',
          protocolVersion: PROTOCOL_VERSION,
          componentVersion,
        });
      }
    });

    // breaks-if-wrong: a build whose version the Platform's schema refuses must still connect
    it('omits a componentVersion that is not a release version', () => {
      const client = createClient({ componentVersion: 'unknown' });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      expect(getSentMessages(mock)[0]).not.toHaveProperty('componentVersion');
    });

    // fails-when: the default ignores the build's KICI_PKG_VERSION
    it('defaults componentVersion to the build release version', async () => {
      vi.stubGlobal('KICI_PKG_VERSION', '0.31.2');
      vi.resetModules();
      try {
        const { PlatformClient: Fresh } = await import('./platform-client.js');
        const client = new Fresh({
          url: 'ws://localhost:9999/ws',
          token: 'test-api-key',
          onWebhookRelay: vi.fn().mockResolvedValue(undefined),
        });
        client.connect();
        const mock = getLatestMock();
        simulateOpen(mock);
        expect(getSentMessages(mock)[0]).toMatchObject({ componentVersion: '0.31.2' });
        client.disconnect();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('transitions to authenticated on auth.success', () => {
      const client = createClient();
      authenticateClient(client);
      expect(client.state).toBe('authenticated');
    });

    it('transitions to disconnected on close', () => {
      const client = createClient();
      const mock = authenticateClient(client);

      mock.readyState = 3; // CLOSED
      mock.emit('close', 1000, Buffer.from('normal'));

      expect(client.state).toBe('disconnected');
    });
  });

  describe('auth failure', () => {
    it('closes connection on auth.failure', () => {
      const client = createClient();
      client.connect();

      const mock = getLatestMock();
      simulateOpen(mock);

      simulateMessage(mock, {
        type: 'auth.failure',
        reason: 'Invalid API key',
      });

      expect(mock.closeCode).toBe(1000);
      expect(mock.closeReason).toBe('Auth failed');
    });
  });

  describe('capability exchange', () => {
    // fails-when: a wired join handler advertises the removed clusterJoinV2 flag again.
    it('advertises no join capability flag when a join handler is wired', () => {
      const client = createClient({ onJoinRequest: vi.fn() });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      expect(JSON.parse(mock.sentMessages[0]).capabilities).toEqual({ orchRole: 'coordinator' });
    });

    it('sends orchestrator capabilities in auth.request', () => {
      const client = createClient();
      client.connect();

      const mock = getLatestMock();
      simulateOpen(mock);

      expect(mock.sentMessages).toHaveLength(1);
      const authReq = JSON.parse(mock.sentMessages[0]);
      expect(authReq.type).toBe('auth.request');
      expect(authReq.capabilities).toBeDefined();
      expect(authReq.capabilities.orchRole).toBe('coordinator');
    });

    it('includes dashboardWrites in auth.request when supplied via options', () => {
      const client = createClient({
        orchCapabilities: {
          dashboardWrites: { 'secrets.set': 'disabled', 'variables.set': 'disabled' },
        },
      });
      client.connect();

      const mock = getLatestMock();
      simulateOpen(mock);

      const authReq = JSON.parse(mock.sentMessages[0]);
      expect(authReq.type).toBe('auth.request');
      expect(authReq.capabilities.dashboardWrites).toEqual({
        'secrets.set': 'disabled',
        'variables.set': 'disabled',
      });
      expect(authReq.capabilities.orchRole).toBe('coordinator');
    });

    it('broadcastCapabilities sends orch.capabilities.update when authenticated', () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.broadcastCapabilities({
        dashboardWrites: { 'secrets.set': 'disabled' },
      });

      const sent = getSentMessages(mock);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({
        type: 'orch.capabilities.update',
        capabilities: {
          orchRole: 'coordinator',
          dashboardWrites: { 'secrets.set': 'disabled' },
        },
      });
    });

    it('broadcastCapabilities buffers when not yet authenticated', () => {
      const client = createClient();

      client.broadcastCapabilities({
        dashboardWrites: { 'held_runs.approve': 'disabled' },
      });

      expect(client.getBufferedCount()).toBe(1);
    });

    it('broadcastCapabilities accumulates updates across calls', () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.broadcastCapabilities({ dashboardWrites: { 'secrets.set': 'disabled' } });
      client.broadcastCapabilities({ dashboardWrites: { 'variables.set': 'disabled' } });

      const sent = getSentMessages(mock) as Array<{
        type: string;
        capabilities: { dashboardWrites?: Record<string, boolean> };
      }>;
      expect(sent).toHaveLength(2);
      // A broadcast replaces dashboardWrites; the caller merges (server.ts passes
      // the full policy map every time).
      expect(sent[1].capabilities.dashboardWrites).toEqual({ 'variables.set': 'disabled' });
      expect(sent[1].capabilities.orchRole).toBe('coordinator');
    });

    it('getCapabilities reflects merged state after broadcastCapabilities', () => {
      const client = createClient({
        orchCapabilities: {
          dashboardWrites: { 'secrets.set': 'disabled' },
        },
      });
      expect(client.getCapabilities()).toEqual({
        orchRole: 'coordinator',
        dashboardWrites: { 'secrets.set': 'disabled' },
      });

      client.broadcastCapabilities({ dashboardWrites: { 'secrets.delete': 'disabled' } });
      expect(client.getCapabilities()).toEqual({
        orchRole: 'coordinator',
        dashboardWrites: { 'secrets.delete': 'disabled' },
      });
    });
  });

  describe('relayed join.request', () => {
    // fails-when: frames failing joinRequestSchema are dropped (the Platform would then wait 30s).
    it('hands every join.request frame to the join handler and sends its answer', async () => {
      const onJoinRequest = vi
        .fn()
        .mockResolvedValue(
          buildJoinRefusal('m-9', JoinErrorCode.enum.join_protocol_v1_removed, 'x'),
        );
      const client = createClient({ onJoinRequest });
      const mock = authenticateClient(client);
      mock.sentMessages = [];
      simulateMessage(mock, { type: 'join.request', messageId: 'm-9', token: 'kici_join_v1.a.b' });
      await vi.waitFor(() =>
        expect(getSentMessages(mock)).toContainEqual(
          expect.objectContaining({
            type: 'join.response',
            messageId: 'm-9',
            errorCode: JoinErrorCode.enum.join_protocol_v1_removed,
          }),
        ),
      );
      expect(onJoinRequest).toHaveBeenCalledWith(
        expect.objectContaining({ token: 'kici_join_v1.a.b' }),
      );
    });

    // breaks-if-wrong: a non-join frame never reaches the join handler.
    it('does not hand other unrecognized frames to the join handler', async () => {
      const onJoinRequest = vi.fn();
      const client = createClient({ onJoinRequest });
      const mock = authenticateClient(client);
      simulateMessage(mock, { type: 'join.unknown', messageId: 'm-1' });
      await vi.advanceTimersByTimeAsync(0);
      expect(onJoinRequest).not.toHaveBeenCalled();
    });
  });

  describe('send() and buffering', () => {
    it('sends immediately when authenticated', () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      const msg: OrchestratorToPlatformMessage = {
        type: 'execution.event',
        messageId: 'msg-1',
        runId: 'run-1',
        event: 'started',
        data: {},
        timestamp: Date.now(),
      };

      client.send(msg);

      const sent = getSentMessages(mock);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'execution.event', runId: 'run-1' });
    });

    it('buffers messages when disconnected', () => {
      const client = createClient();

      const msg: OrchestratorToPlatformMessage = {
        type: 'execution.event',
        messageId: 'msg-1',
        runId: 'run-1',
        event: 'started',
        data: {},
        timestamp: Date.now(),
      };

      client.send(msg);
      expect(client.getBufferedCount()).toBe(1);
    });

    it('buffers messages when connecting (not yet authenticated)', () => {
      const client = createClient();
      client.connect();

      const msg: OrchestratorToPlatformMessage = {
        type: 'execution.event',
        messageId: 'msg-1',
        runId: 'run-1',
        event: 'started',
        data: {},
        timestamp: Date.now(),
      };

      client.send(msg);
      expect(client.getBufferedCount()).toBe(1);
    });
  });

  describe('buffer flush on auth success', () => {
    it('flushes buffered messages on successful authentication', () => {
      const client = createClient();

      client.send({
        type: 'execution.event',
        messageId: 'msg-1',
        runId: 'run-1',
        event: 'started',
        data: {},
        timestamp: 1000,
      });
      client.send({
        type: 'execution.event',
        messageId: 'msg-2',
        runId: 'run-2',
        event: 'finished',
        data: {},
        timestamp: 2000,
      });

      expect(client.getBufferedCount()).toBe(2);

      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);

      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        githubWebhookUrl: null,
        orgId: 'org_test',
        orgPublicAlias: 'oal_test',
        appId: 42,
        connectionId: 'conn-123',
      });

      expect(client.getBufferedCount()).toBe(0);

      // auth.success also emits the presence source.register; the buffer
      // flush is the two execution events, in order.
      const sent = getSentMessages(mock);
      const events = sent.filter((m: any) => m.type === 'execution.event');
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ type: 'execution.event', messageId: 'msg-1' });
      expect(events[1]).toMatchObject({ type: 'execution.event', messageId: 'msg-2' });
    });
  });

  describe('reconnection', () => {
    it('schedules reconnect on unexpected close', () => {
      const client = createClient();
      client.connect();

      const mock = getLatestMock();
      simulateOpen(mock);

      mock.readyState = 3;
      mock.emit('close', 1006, Buffer.from('abnormal'));

      expect(client.state).toBe('disconnected');

      vi.advanceTimersByTime(2000);

      expect(mockInstances.length).toBe(2);
    });

    it('does not reconnect after intentional disconnect()', () => {
      const client = createClient();
      authenticateClient(client);

      client.disconnect();

      expect(client.state).toBe('disconnected');

      vi.advanceTimersByTime(120_000);

      expect(mockInstances.length).toBe(1);
    });

    it('reconnects on close code 4011 (cluster_name_conflict) so HA cluster siblings can recover', () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit called with ${code}`);
      }) as never);

      const client = createClient();
      const mock = authenticateClient(client);

      mock.readyState = 3;
      mock.emit('close', 4011, Buffer.from('cluster_name_conflict'));

      expect(exitSpy).not.toHaveBeenCalled();
      expect(client.state).toBe('disconnected');

      vi.advanceTimersByTime(120_000);
      expect(mockInstances.length).toBeGreaterThan(1);

      exitSpy.mockRestore();
    });

    it('resets reconnect attempts once a connection has proven stable', () => {
      const client = createClient();

      client.connect();
      let mock = getLatestMock();
      mock.readyState = 3;
      mock.emit('close', 1006, Buffer.from('abnormal'));

      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(120_000);
        mock = getLatestMock();
        mock.readyState = 3;
        mock.emit('close', 1006, Buffer.from('abnormal'));
      }

      const attemptsBeforeAuth = mockInstances.length;

      vi.advanceTimersByTime(120_000);
      mock = getLatestMock();
      simulateOpen(mock);
      simulateMessage(mock, {
        type: 'auth.success',
        githubWebhookUrl: null,
        orgId: 'org_test',
        orgPublicAlias: 'oal_test',
        appId: 42,
        connectionId: 'conn-abc',
      });

      expect(client.state).toBe('authenticated');

      // Surviving the stability window resets the counter, not `auth.success`:
      // the state replay send is still ahead of auth.
      vi.advanceTimersByTime(30_000);

      mock.readyState = 3;
      mock.emit('close', 1006, Buffer.from('abnormal'));

      // Base delay (~1000-1500ms).
      vi.advanceTimersByTime(2000);

      expect(mockInstances.length).toBe(attemptsBeforeAuth + 2);
    });
  });

  describe('exponential backoff calculation', () => {
    it('returns base delay on first attempt', () => {
      const client = createClient({ maxReconnectDelayMs: 60_000 });

      vi.spyOn(Math, 'random').mockReturnValue(0);

      const delay = client.getReconnectDelay();
      expect(delay).toBe(1000);

      vi.spyOn(Math, 'random').mockRestore();
    });

    it('caps delay at maxReconnectDelayMs', () => {
      const client = createClient({ maxReconnectDelayMs: 5000 });

      vi.spyOn(Math, 'random').mockReturnValue(0.5);

      const delay = client.getReconnectDelay();
      expect(delay).toBeLessThanOrEqual(5000);

      vi.spyOn(Math, 'random').mockRestore();
    });

    it('applies jitter to prevent thundering herd', () => {
      const client = createClient();

      const delays = new Set<number>();
      for (let i = 0; i < 10; i++) {
        vi.spyOn(Math, 'random').mockReturnValue(i * 0.05);
        delays.add(client.getReconnectDelay());
      }

      expect(delays.size).toBeGreaterThan(1);

      vi.spyOn(Math, 'random').mockRestore();
    });
  });

  describe('reconnect backoff health signal', () => {
    it('does not reset the backoff counter on auth.success alone', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const client = createClient();

      // A rejected replay frame closes the socket right after auth; resetting on
      // auth would pin that failure at the 1.0-1.5s floor instead of escalating
      // toward the 60s ceiling.
      for (let i = 0; i < 2; i++) {
        const mock = authenticateClient(client);
        mock.readyState = 3;
        mock.emit('close', 4003, Buffer.from('Invalid message'));
      }

      // attempts === 2 -> 1000 * 1.5^2; a reset on auth would read 1500 forever.
      expect(client.getReconnectDelay()).toBe(2250);

      vi.spyOn(Math, 'random').mockRestore();
    });

    it('resets the backoff once the connection has proven stable', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const client = createClient();

      for (let i = 0; i < 2; i++) {
        const mock = authenticateClient(client);
        mock.readyState = 3;
        mock.emit('close', 4003, Buffer.from('Invalid message'));
      }

      authenticateClient(client);
      vi.advanceTimersByTime(30_000);

      expect(client.getReconnectDelay()).toBe(1000);

      vi.spyOn(Math, 'random').mockRestore();
    });

    it('leaves the counter intact when the connection dies before it stabilises', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      const client = createClient();

      const first = authenticateClient(client);
      first.readyState = 3;
      first.emit('close', 4003, Buffer.from('Invalid message'));

      const second = authenticateClient(client);
      vi.advanceTimersByTime(5_000);
      second.readyState = 3;
      second.emit('close', 4003, Buffer.from('Invalid message'));

      // attempts === 2, not back at the floor.
      expect(client.getReconnectDelay()).toBe(2250);

      vi.spyOn(Math, 'random').mockRestore();
    });
  });

  describe('state.replay circuit breaker', () => {
    function makeReplayRun(runId: string) {
      return {
        runId,
        workflowName: 'wf',
        status: 'success' as const,
        jobCount: 0,
        startedAt: 0,
        statusEpoch: 0,
        jobs: [],
      };
    }

    /** One authenticate -> replay -> 4003 cycle, the shape of the live failure. */
    async function replayThenReject(client: ReturnType<typeof createClient>) {
      const mock = authenticateClient(client);
      await client.sendStateReplay([makeReplayRun('r1')]);
      mock.readyState = 3;
      mock.emit('close', 4003, Buffer.from('Invalid message'));
      return mock;
    }

    it('sends the replay with its free text clamped', async () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      await client.sendStateReplay([
        { ...makeReplayRun('r-long'), failureReason: 'f'.repeat(9_000) },
      ]);

      const replay = getSentMessages(mock).find(
        (m) => (m as { type?: string }).type === 'state.replay',
      ) as { runs: Array<{ failureReason: string }> };
      // fails-when: the replay sends the raw frame instead of the parsed (clamped) one
      expect(replay.runs[0]!.failureReason).toHaveLength(STATUS_FREE_TEXT_MAX);
    });

    it('opens after three replay-attributed disconnects and then skips the replay', async () => {
      const client = createClient();

      for (let i = 0; i < 3; i++) await replayThenReject(client);

      const mock = authenticateClient(client);
      const before = mock.sentMessages.length;
      const result = await client.sendStateReplay([makeReplayRun('r1')]);

      expect(result.skipped).toBe('breaker');
      expect(mock.sentMessages.length).toBe(before);
    });

    it('does not count a close that carried no replay', async () => {
      const client = createClient();

      for (let i = 0; i < 3; i++) {
        const mock = authenticateClient(client);
        mock.readyState = 3;
        mock.emit('close', 1006, Buffer.from('abnormal'));
      }

      authenticateClient(client);
      const result = await client.sendStateReplay([makeReplayRun('r1')]);

      expect(result.skipped).toBeUndefined();
      expect(result.sent).toBe(1);
    });

    it('does not count a close on a connection that had proven stable', async () => {
      const client = createClient();

      for (let i = 0; i < 3; i++) {
        const mock = authenticateClient(client);
        await client.sendStateReplay([makeReplayRun('r1')]);
        // The connection carried the replay AND lived — that is a success, so a
        // later close is ordinary churn, not a replay rejection.
        vi.advanceTimersByTime(30_000);
        mock.readyState = 3;
        mock.emit('close', 1006, Buffer.from('abnormal'));
      }

      authenticateClient(client);
      const result = await client.sendStateReplay([makeReplayRun('r1')]);

      expect(result.skipped).toBeUndefined();
    });

    it('clears the counter once a connection proves stable', async () => {
      const client = createClient();

      // Never 3 consecutive failures, so the breaker stays shut.
      await replayThenReject(client);
      await replayThenReject(client);

      const good = authenticateClient(client);
      await client.sendStateReplay([makeReplayRun('r1')]);
      vi.advanceTimersByTime(30_000);
      good.readyState = 3;
      good.emit('close', 1006, Buffer.from('abnormal'));

      await replayThenReject(client);
      await replayThenReject(client);

      authenticateClient(client);
      const result = await client.sendStateReplay([makeReplayRun('r1')]);

      expect(result.skipped).toBeUndefined();
    });
  });

  describe('heartbeat', () => {
    it('sends heartbeat messages periodically when authenticated', () => {
      const client = createClient({ heartbeatIntervalMs: 5000 });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      vi.advanceTimersByTime(5000);

      const sent = getSentMessages(mock);
      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent[0]).toMatchObject({ type: 'heartbeat' });
      expect(sent[0]).toHaveProperty('timestamp');
    });

    it('stops heartbeat on disconnect', () => {
      const client = createClient({ heartbeatIntervalMs: 5000 });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.disconnect();

      vi.advanceTimersByTime(10_000);

      expect(mock.sentMessages).toHaveLength(0);
    });
  });

  describe('source registration', () => {
    it('sends source.register after auth.success when providerSources configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);

      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        githubWebhookUrl: null,
        orgId: 'org_test',
        orgPublicAlias: 'oal_test',
        connectionId: 'conn-123',
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register');
      expect(registerMsg).toBeDefined();
      expect((registerMsg as any).sources).toEqual([
        { provider: 'github', routingKey: 'github:42' },
      ]);
    });

    it('includes the deployment shape in source.register when configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
        deployment: {
          mode: 'compose',
          containerName: 'kici-orchestrator',
          containerRuntime: 'podman',
        },
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.deployment).toEqual({
        mode: 'compose',
        containerName: 'kici-orchestrator',
        containerRuntime: 'podman',
      });
    });

    it('omits deployment from source.register when not configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.deployment).toBeUndefined();
    });

    it('includes configPaths in source.register when the orchestrator knows any', () => {
      // fails-when: the post-auth registration spread drops the field — the
      // dashboard panel would be blank for every freshly connected orchestrator.
      const client = createClient({
        providerSources: [
          { provider: 'github', routingKey: 'github:42', name: 'My App', subtype: 'github_app' },
        ],
        configPaths: { envFile: '/etc/kici/orch.env', scalerConfig: '/etc/kici/scalers.yaml' },
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg.configPaths).toEqual({
        envFile: '/etc/kici/orch.env',
        scalerConfig: '/etc/kici/scalers.yaml',
      });
    });

    it('includes configPaths when a source is registered at runtime', () => {
      // fails-when: the `sendSourceRegister` spread drops the field — adding a
      // source after boot would blank the paths the Platform already recorded.
      const client = createClient({
        configPaths: { envFile: '/etc/kici/orch.env' },
      });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.sendSourceRegister({
        provider: 'github',
        routingKey: 'github:99',
        name: 'Late App',
        subtype: 'github_app',
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg.configPaths).toEqual({ envFile: '/etc/kici/orch.env' });
    });

    it('includes configPaths when a changed source is re-registered', () => {
      // fails-when: the `updateSources` changed-sources spread drops the field —
      // renaming a source hours after boot would blank the dashboard panel.
      const client = createClient({
        providerSources: [
          {
            provider: 'github',
            routingKey: 'github:42',
            name: 'My App',
            subtype: 'github_app',
            slug: 'old-slug',
          },
        ],
        configPaths: { scalerConfig: '/etc/kici/scalers.d' },
      });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.updateSources([
        {
          provider: 'github',
          routingKey: 'github:42',
          name: 'My App',
          subtype: 'github_app',
          slug: 'new-slug',
        },
      ]);

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg.configPaths).toEqual({ scalerConfig: '/etc/kici/scalers.d' });
    });

    it('includes configPaths in the empty re-announce after every source is removed', () => {
      // fails-when: the `updateSources` all-removed spread drops the field —
      // an orchestrator that loses its last source would blank the panel.
      const client = createClient({
        providerSources: [
          {
            provider: 'github',
            routingKey: 'github:42',
            name: 'My App',
            subtype: 'github_app',
          },
        ],
        configPaths: { composeFile: '/etc/kici/docker-compose.yaml' },
      });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.updateSources([]);

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.sources).toEqual([]);
      expect(registerMsg.configPaths).toEqual({ composeFile: '/etc/kici/docker-compose.yaml' });
    });

    it('omits configPaths from source.register when nothing is known', () => {
      // An empty object would read on the Platform as "reported nothing known"
      // rather than "did not report".
      const client = createClient({
        providerSources: [
          { provider: 'github', routingKey: 'github:42', name: 'My App', subtype: 'github_app' },
        ],
        configPaths: {},
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg.configPaths).toBeUndefined();
    });

    it('sends source.register with empty sources when no providerSources configured', () => {
      // A sourceless orchestrator still announces itself so the Platform writes
      // its platform_connections row.
      const client = createClient();
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);

      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        githubWebhookUrl: null,
        orgId: 'org_test',
        orgPublicAlias: 'oal_test',
        connectionId: 'conn-123',
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register');
      expect(registerMsg).toBeDefined();
      expect((registerMsg as any).sources).toEqual([]);
    });

    it('sends multiple sources in one source.register message', () => {
      const client = createClient({
        providerSources: [
          { provider: 'github', routingKey: 'github:42' },
          { provider: 'github', routingKey: 'github:99' },
        ],
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        githubWebhookUrl: null,
        orgId: 'org_test',
        orgPublicAlias: 'oal_test',
        connectionId: 'conn-123',
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.sources).toHaveLength(2);
      expect(registerMsg.sources[0].routingKey).toBe('github:42');
      expect(registerMsg.sources[1].routingKey).toBe('github:99');
    });

    it('re-registers a source whose slug changed (same routing key)', () => {
      const client = createClient({
        providerSources: [
          {
            provider: 'github',
            routingKey: 'github:42',
            name: 'My App',
            subtype: 'github_app',
            slug: 'old-slug',
          },
        ],
      });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      // Same routing key + name, only the slug changed — must still re-register.
      client.updateSources([
        {
          provider: 'github',
          routingKey: 'github:42',
          name: 'My App',
          subtype: 'github_app',
          slug: 'new-slug',
        },
      ]);

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.sources).toHaveLength(1);
      expect(registerMsg.sources[0].routingKey).toBe('github:42');
      expect(registerMsg.sources[0].slug).toBe('new-slug');
    });

    it('does not re-register when name, slug and subtype are unchanged', () => {
      const src = {
        provider: 'github' as const,
        routingKey: 'github:42',
        name: 'My App',
        subtype: 'github_app' as const,
        slug: 'my-app',
      };
      const client = createClient({ providerSources: [src] });
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      client.updateSources([{ ...src }]);

      const sent = getSentMessages(mock);
      expect(sent.find((m: any) => m.type === 'source.register')).toBeUndefined();
    });

    it('handles source.register.ack with accepted sources', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-1',
        accepted: [{ routingKey: 'github:42', webhookUrl: null }],
        rejected: [],
      });

      expect(client.state).toBe('authenticated');
    });

    it('handles source.register.ack with rejected sources', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-1',
        accepted: [],
        rejected: [{ routingKey: 'github:42', reason: 'Duplicate routing key' }],
      });

      expect(client.state).toBe('authenticated');
    });

    it('registerSourceAndAwait resolves with the webhook URL from the ack', async () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      const mock = authenticateClient(client);

      const pending = client.registerSourceAndAwait(
        [
          { provider: 'github', routingKey: 'github:42' },
          { provider: 'github', routingKey: 'github:7' },
        ],
        'github:7',
      );

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-2',
        accepted: [
          { routingKey: 'github:7', webhookUrl: 'https://api.kici.dev/webhook/org_x/github' },
        ],
        rejected: [],
      });

      await expect(pending).resolves.toBe('https://api.kici.dev/webhook/org_x/github');
    });

    it('registerSourceAndAwait resolves null when the Platform returns a null URL', async () => {
      const client = createClient({ providerSources: [] });
      const mock = authenticateClient(client);

      const pending = client.registerSourceAndAwait(
        [{ provider: 'github', routingKey: 'github:7' }],
        'github:7',
      );
      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-3',
        accepted: [{ routingKey: 'github:7', webhookUrl: null }],
        rejected: [],
      });

      await expect(pending).resolves.toBeNull();
    });

    it('registerSourceAndAwait rejects with the Platform reason rather than timing out', async () => {
      // Otherwise `kici-admin source add` waits out the 5 s timeout and prints
      // "(unavailable)" instead of the Platform's reason (e.g. an `--org` mismatch).
      const client = createClient({ providerSources: [] });
      const mock = authenticateClient(client);

      const pending = client.registerSourceAndAwait(
        [
          {
            provider: 'generic',
            routingKey: 'generic:org_wrong:src-1',
            name: 'mismatched org',
            subtype: 'generic_webhook',
          },
        ],
        'generic:org_wrong:src-1',
      );

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-4',
        accepted: [],
        rejected: [
          {
            routingKey: 'generic:org_wrong:src-1',
            reason: 'routing key org segment does not match the authenticated organization',
          },
        ],
      });

      await expect(pending).rejects.toThrow(
        /routing key org segment does not match the authenticated organization/,
      );
    });

    it('registerSourceAndAwait rejects on timeout when no ack arrives', async () => {
      const client = createClient({ providerSources: [] });
      authenticateClient(client);

      const pending = client.registerSourceAndAwait(
        [{ provider: 'github', routingKey: 'github:7' }],
        'github:7',
        5000,
      );
      const assertion = expect(pending).rejects.toThrow(/timed out/);
      vi.advanceTimersByTime(5000);
      await assertion;
    });

    it('registerSourceAndAwait rejects when the connection closes before the ack', async () => {
      const client = createClient({ providerSources: [] });
      const mock = authenticateClient(client);

      const pending = client.registerSourceAndAwait(
        [{ provider: 'github', routingKey: 'github:7' }],
        'github:7',
      );
      const assertion = expect(pending).rejects.toThrow(/connection closed/);
      mock.readyState = 3;
      mock.emit('close', 1006, Buffer.from('abnormal'));
      await assertion;
    });

    it('re-sends source.register on reconnection', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });

      client.connect();
      let mock = getLatestMock();
      simulateOpen(mock);
      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-1',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      mock.readyState = 3;
      mock.emit('close', 1006, Buffer.from('abnormal'));

      vi.advanceTimersByTime(2000);
      mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-2',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register');
      expect(registerMsg).toBeDefined();
      expect((registerMsg as any).sources[0].routingKey).toBe('github:42');
    });
  });

  describe('instanceId and address in source.register', () => {
    it('includes instanceId in source.register when configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
        instanceId: 'orch-abc',
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.instanceId).toBe('orch-abc');
    });

    it('does not include instanceId when not configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.instanceId).toBeUndefined();
    });

    it('includes clusterName in source.register when configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
        clusterName: 'production-arm',
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.clusterName).toBe('production-arm');
    });

    it('does not include clusterName when not configured', () => {
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
      });
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);
      mock.sentMessages = [];

      simulateMessage(mock, {
        type: 'auth.success',
        connectionId: 'conn-123',
        orgPublicAlias: 'oal_test',
        orgId: 'org_test',
        githubWebhookUrl: null,
      });

      const sent = getSentMessages(mock);
      const registerMsg = sent.find((m: any) => m.type === 'source.register') as any;
      expect(registerMsg).toBeDefined();
      expect(registerMsg.clusterName).toBeUndefined();
    });
  });

  describe('peer.discover handling', () => {
    it('calls onPeerDiscover when peer.discover message received', () => {
      const onPeerDiscover = vi.fn();
      const client = createClient({ onPeerDiscover });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'peer.discover',
        peer: {
          connectionId: 'conn-peer-1',
          instanceId: 'peer-abc',
          address: 'ws://192.168.1.100:4000',
          routingKeys: ['github:42'],
        },
      });

      expect(onPeerDiscover).toHaveBeenCalledWith({
        connectionId: 'conn-peer-1',
        instanceId: 'peer-abc',
        address: 'ws://192.168.1.100:4000',
        routingKeys: ['github:42'],
      });
    });

    it('calls onPeerDiscover for each peer in source.register.ack', () => {
      const onPeerDiscover = vi.fn();
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
        onPeerDiscover,
      });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-1',
        accepted: [{ routingKey: 'github:42', webhookUrl: null }],
        rejected: [],
        peers: [
          {
            connectionId: 'conn-peer-1',
            instanceId: 'peer-abc',
            address: 'ws://192.168.1.100:4000',
            routingKeys: ['github:42'],
          },
          {
            connectionId: 'conn-peer-2',
            address: null,
            routingKeys: ['github:42'],
          },
        ],
      });

      expect(onPeerDiscover).toHaveBeenCalledTimes(2);
    });
  });

  describe('onAuthenticated callback', () => {
    it('calls onAuthenticated after source.register.ack is received', () => {
      const onAuthenticated = vi.fn();
      const client = createClient({
        providerSources: [{ provider: 'github', routingKey: 'github:42' }],
        onAuthenticated,
      });
      const mock = authenticateClient(client);

      // Not before the ACK.
      expect(onAuthenticated).not.toHaveBeenCalled();

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-1',
        accepted: [{ routingKey: 'github:42', webhookUrl: null }],
        rejected: [],
      });

      expect(onAuthenticated).toHaveBeenCalledOnce();
    });

    it('calls onAuthenticated after the (empty) source.register.ack when no providerSources', () => {
      // With zero sources the client still announces via an empty
      // source.register, so onAuthenticated fires on its ack — not before.
      const onAuthenticated = vi.fn();
      const client = createClient({ onAuthenticated });
      const mock = authenticateClient(client);

      expect(onAuthenticated).not.toHaveBeenCalled();

      simulateMessage(mock, {
        type: 'source.register.ack',
        messageId: 'msg-ack-1',
        accepted: [],
        rejected: [],
      });

      expect(onAuthenticated).toHaveBeenCalledOnce();
    });
  });

  describe('error handling', () => {
    const SEALED = { keyId: 'kid-1', ephemeralPublicKey: 'ZXBo', encrypted: 'Y2lwaGVy' };

    it('answers invalid_payload for a secrets.set frame carrying a plaintext value', () => {
      // The real parser and dispatcher; the socket is the module-level ws mock.
      // fails-when: `value` is stripped or still accepted by contextSecretSetRequestSchema.
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);
      for (const [requestId, extra] of [
        ['req-plain', { value: 'pt' }],
        ['req-both', { value: 'pt', sealed: SEALED }],
      ] as const) {
        mock.sentMessages = [];
        simulateMessage(mock, {
          type: 'dashboard.contexts.secrets.set',
          requestId,
          actor: { type: 'user', sub: 's' },
          scope: 'prod',
          key: 'K',
          ...extra,
        });
        const resp = getSentMessages(mock).find(
          (m) => (m as { requestId?: string }).requestId === requestId,
        ) as { code?: string } | undefined;
        expect(resp?.code, requestId).toBe(DashboardResponseErrorCode.enum.invalid_payload);
      }
      expect(onDashboardEnvMessage).not.toHaveBeenCalled();
    });

    it('dispatches a sealed-only secrets.set frame to the dashboard handler', () => {
      // breaks-if-wrong: the browser's sealed frame still reaches the handler.
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);
      simulateMessage(mock, {
        type: 'dashboard.contexts.secrets.set',
        requestId: 'req-sealed',
        actor: { type: 'user', sub: 's' },
        scope: 'prod',
        key: 'K',
        sealed: SEALED,
      });
      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'req-sealed', sealed: SEALED }),
      );
    });

    it('handles malformed JSON from server gracefully', () => {
      const client = createClient();
      client.connect();
      const mock = getLatestMock();
      simulateOpen(mock);

      mock.emit('message', 'not-json{{{');

      expect(client.state).toBe('authenticating');
    });

    it('handles invalid protocol messages gracefully', () => {
      const client = createClient();
      const mock = authenticateClient(client);

      simulateMessage(mock, { type: 'unknown.type', foo: 'bar' });

      expect(client.state).toBe('authenticated');
    });

    it('answers a structured error for a malformed dashboard request (no silent drop)', () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      // Missing `name` fails the primary schema; without an error frame the
      // Platform waits out its 10s forward window (504).
      simulateMessage(mock, { type: 'dashboard.contexts.create', requestId: 'req-bad' });

      const sent = getSentMessages(mock);
      const resp = sent.find(
        (m) => (m as { type?: string }).type === 'dashboard.contexts.create.response',
      ) as { requestId?: string; error?: string } | undefined;
      expect(resp).toBeDefined();
      expect(resp?.requestId).toBe('req-bad');
      expect(typeof resp?.error).toBe('string');
      expect(client.state).toBe('authenticated');
    });

    it('does NOT synthesize a response for a non-dashboard invalid message', () => {
      const client = createClient();
      const mock = authenticateClient(client);
      mock.sentMessages = [];

      simulateMessage(mock, { type: 'totally.unknown', requestId: 'req-x' });

      const sent = getSentMessages(mock);
      expect(sent.find((m) => (m as { type?: string }).type === 'totally.unknown.response')).toBe(
        undefined,
      );
      expect(client.state).toBe('authenticated');
    });
  });

  describe('stale.checkrun.cleanup handling', () => {
    it('calls onStaleCheckrunCleanup when message received', () => {
      const onStaleCheckrunCleanup = vi.fn();
      const client = createClient({ onStaleCheckrunCleanup });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'stale.checkrun.cleanup',
        runs: [
          {
            runId: 'run-1',
            provider: 'github',
            routingKey: 'github:42',
            repoIdentifier: 'owner/repo',
            sha: 'abc123',
            workflowName: 'ci',
            jobNames: ['test', 'lint'],
          },
        ],
      });

      expect(onStaleCheckrunCleanup).toHaveBeenCalledWith({
        type: 'stale.checkrun.cleanup',
        runs: [
          {
            runId: 'run-1',
            provider: 'github',
            routingKey: 'github:42',
            repoIdentifier: 'owner/repo',
            sha: 'abc123',
            workflowName: 'ci',
            jobNames: ['test', 'lint'],
          },
        ],
      });
    });

    it('delivers the workflow repository of a cross-repository global run', () => {
      // The reporter qualifies timed-out check-run names with it; dropping it at
      // the WS edge cleans up the wrong repository's check runs.
      const onStaleCheckrunCleanup = vi.fn();
      const client = createClient({ onStaleCheckrunCleanup });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'stale.checkrun.cleanup',
        runs: [
          {
            runId: 'run-global',
            provider: 'github',
            routingKey: 'github:42',
            repoIdentifier: 'acme/app',
            workflowRepoIdentifier: 'acme/ci-defs',
            sha: 'abc123',
            workflowName: 'ci',
            jobNames: ['test'],
          },
        ],
      });

      expect(onStaleCheckrunCleanup).toHaveBeenCalledWith(
        expect.objectContaining({
          runs: [expect.objectContaining({ workflowRepoIdentifier: 'acme/ci-defs' })],
        }),
      );
    });

    it('does not crash when onStaleCheckrunCleanup is not provided', () => {
      const client = createClient();
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'stale.checkrun.cleanup',
        runs: [],
      });

      expect(client.state).toBe('authenticated');
    });
  });

  // ── Dashboard env-message dispatch ─────────────────────────────────
  //
  // `dispatchPlatformMessage` ends with a `never` exhaustiveness assertion, so a
  // new `PlatformToOrchestratorMessage` variant without a case fails typecheck
  // instead of being silently dropped. These tests confirm the fall-through
  // cases reach `onDashboardEnvMessage`.

  describe('dashboard env-message dispatch', () => {
    it('routes dashboard.event-log.payload.stream to onDashboardEnvMessage', () => {
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'dashboard.event-log.payload.stream',
        requestId: 'req-1',
        actor: { type: 'user', sub: 'sub-1' },
        orgId: 'acmeOrg00001',
        deliveryId: 'delivery-1',
      });

      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dashboard.event-log.payload.stream',
          requestId: 'req-1',
          orgId: 'acmeOrg00001',
          deliveryId: 'delivery-1',
        }),
      );
    });

    it('routes dashboard.event-dlq.list to onDashboardEnvMessage', () => {
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'dashboard.event-dlq.list',
        requestId: 'req-dlq-list',
        actor: { type: 'user', sub: 'sub-1' },
        orgId: 'acmeOrg00001',
        limit: 50,
      });

      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dashboard.event-dlq.list',
          requestId: 'req-dlq-list',
          orgId: 'acmeOrg00001',
          limit: 50,
        }),
      );
    });

    it('routes dashboard.event-dlq.count to onDashboardEnvMessage', () => {
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'dashboard.event-dlq.count',
        requestId: 'req-dlq-count',
        actor: { type: 'user', sub: 'sub-1' },
        orgId: 'acmeOrg00001',
      });

      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dashboard.event-dlq.count',
          requestId: 'req-dlq-count',
          orgId: 'acmeOrg00001',
        }),
      );
    });

    it('routes dashboard.event-dlq.retry to onDashboardEnvMessage', () => {
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'dashboard.event-dlq.retry',
        requestId: 'req-dlq-retry',
        actor: { type: 'user', sub: 'sub-1' },
        orgId: 'acmeOrg00001',
        eventId: 'evt-1',
      });

      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dashboard.event-dlq.retry',
          requestId: 'req-dlq-retry',
          orgId: 'acmeOrg00001',
          eventId: 'evt-1',
        }),
      );
    });

    it('routes dashboard.event-dlq.discard to onDashboardEnvMessage', () => {
      const onDashboardEnvMessage = vi.fn();
      const client = createClient({ onDashboardEnvMessage });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        type: 'dashboard.event-dlq.discard',
        requestId: 'req-dlq-discard',
        actor: { type: 'user', sub: 'sub-1' },
        orgId: 'acmeOrg00001',
        eventId: 'evt-1',
      });

      expect(onDashboardEnvMessage).toHaveBeenCalledTimes(1);
      expect(onDashboardEnvMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'dashboard.event-dlq.discard',
          requestId: 'req-dlq-discard',
          orgId: 'acmeOrg00001',
          eventId: 'evt-1',
        }),
      );
    });

    it('logs and does not crash when an unknown platform message type reaches the dispatcher', () => {
      const client = createClient();
      authenticateClient(client);

      // Zod would reject this, so call the private dispatcher directly: the
      // default branch is the runtime guard behind the exhaustiveness assertion.
      const dispatcher = (
        client as unknown as { dispatchPlatformMessage(msg: unknown): void }
      ).dispatchPlatformMessage.bind(client);

      expect(() => dispatcher({ type: 'unknown.future.type' })).not.toThrow();
      expect(client.state).toBe('authenticated');
    });
  });

  // ── Chunked webhook.relay protocol ─────────────────────────────────

  describe('chunked webhook.relay protocol', () => {
    function makeStartFrame(messageId: string, body: string, chunkCount: number) {
      return {
        type: 'webhook.relay.start',
        messageId,
        routingKey: 'github:12345',
        deliveryId: `del-${messageId}`,
        event: 'push',
        action: null,
        signatureHeaderName: 'x-hub-signature-256',
        signatureHeader: 'sha256=deadbeef',
        clientIp: '10.0.0.1',
        // JSON by default so bodies are parsed; raw-body tests override it.
        headers: { 'x-github-event': 'push', 'content-type': 'application/json' },
        totalSize: Buffer.byteLength(body, 'utf8'),
        chunkCount,
      };
    }

    function makeChunk(messageId: string, sequence: number, data: string, final: boolean) {
      return {
        type: 'webhook.relay.chunk',
        messageId,
        sequence,
        data: Buffer.from(data, 'utf8').toString('base64'),
        final,
      };
    }

    it('reassembles a single-chunk stream and ACKs accepted', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m1', body, 1));
      // No ACK after start.
      const afterStart = getSentMessages(mock);
      expect(
        afterStart.find((m) => (m as { type: string }).type === 'webhook.ack'),
      ).toBeUndefined();

      simulateMessage(mock, makeChunk('m1', 0, body, true));

      // Flush the async completeChunkedRelay chain, well under the 30s heartbeat.
      await vi.advanceTimersByTimeAsync(100);

      expect(onVerifyInbound).toHaveBeenCalledTimes(1);
      const [meta, bodyBuf] = onVerifyInbound.mock.calls[0]!;
      expect(meta.routingKey).toBe('github:12345');
      expect(bodyBuf).toBeInstanceOf(Buffer);
      expect((bodyBuf as Buffer).toString('utf8')).toBe(body);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        messageId: 'm1',
        deliveryId: 'del-m1',
        result: 'accepted',
      });

      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      const relay = onWebhookRelay.mock.calls[0]![0] as { payload: unknown; routingKey: string };
      expect(relay.routingKey).toBe('github:12345');
      expect(relay.payload).toEqual({ foo: 1 });
      // breaks-if-wrong: an outcome without `event` keeps the Platform's event.
      expect((relay as unknown as { event: string }).event).toBe('push');
    });

    // fails-when: the relay ignores the verifier's event and keeps the
    // Platform's `default`, which is how a relayed forge push lost its event.
    it("processes the verifier's resolved event in place of the Platform's", async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi
        .fn()
        .mockResolvedValue({ result: 'accepted' as const, event: 'pull_request' });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, { ...makeStartFrame('m-ev', body, 1), event: 'default' });
      simulateMessage(mock, makeChunk('m-ev', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      const relay = onWebhookRelay.mock.calls[0]![0] as { event: string };
      expect(relay.event).toBe('pull_request');
    });

    // fails-when: the client drops the verify outcome, so the relay handler
    // never sees the source's gate and processes filtered or duplicate deliveries.
    it('hands the accepting verify outcome to onWebhookRelay', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const outcome = {
        result: 'accepted' as const,
        event: 'push',
        genericGate: { sourceId: 'src-1', idempotencyKey: 'k1', filteredReason: null },
      };
      const client = createClient({
        onWebhookRelay,
        onVerifyInbound: vi.fn().mockResolvedValue(outcome),
      });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-gate', body, 1));
      simulateMessage(mock, makeChunk('m-gate', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      expect(onWebhookRelay.mock.calls[0]![1]).toEqual(outcome);
    });

    it('sheds before verify: ACKs shed_retry_later and never verifies or runs the pipeline', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const onAdmit = vi.fn().mockResolvedValue({ admitted: false, reason: 'queue_full' });
      const client = createClient({ onWebhookRelay, onVerifyInbound, onAdmit });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-shed', body, 1));
      simulateMessage(mock, makeChunk('m-shed', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      // Admission ran on the routing key BEFORE verify; verify never ran.
      expect(onAdmit).toHaveBeenCalledWith('github:12345');
      expect(onVerifyInbound).not.toHaveBeenCalled();
      expect(onWebhookRelay).not.toHaveBeenCalled();

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ result: 'shed_retry_later', messageId: 'm-shed' });
    });

    it('captures the shed relay delivery (meta + assembled body) before the shed ack', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const onAdmit = vi.fn().mockResolvedValue({ admitted: false, reason: 'queue_full' });
      const onShedCapture = vi.fn().mockResolvedValue(undefined);
      const client = createClient({ onWebhookRelay, onVerifyInbound, onAdmit, onShedCapture });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-cap', body, 1));
      simulateMessage(mock, makeChunk('m-cap', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      // The seam gets the pre-verify meta, the raw body and the controller's shed
      // reason, which the breadcrumb names.
      expect(onShedCapture).toHaveBeenCalledTimes(1);
      const [meta, bodyBuf, reason] = onShedCapture.mock.calls[0]!;
      expect(meta.routingKey).toBe('github:12345');
      expect(meta.deliveryId).toBe('del-m-cap');
      expect((bodyBuf as Buffer).toString('utf8')).toBe(body);
      expect(reason).toBe('queue_full');

      // Capture is additive: the shed ack still returns and verify never ran.
      expect(onVerifyInbound).not.toHaveBeenCalled();
      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ result: 'shed_retry_later', messageId: 'm-cap' });
    });

    it('a capture failure never blocks the shed ack', async () => {
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const onAdmit = vi.fn().mockResolvedValue({ admitted: false, reason: 'queue_full' });
      const onShedCapture = vi.fn().mockRejectedValue(new Error('db down'));
      const client = createClient({ onVerifyInbound, onAdmit, onShedCapture });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-cap-fail', body, 1));
      simulateMessage(mock, makeChunk('m-cap-fail', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      expect(onShedCapture).toHaveBeenCalledTimes(1);
      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ result: 'shed_retry_later', messageId: 'm-cap-fail' });
    });

    it('admits, ACKs accepted, runs the pipeline, and releases the slot after it settles', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const release = vi.fn();
      const onAdmit = vi.fn().mockResolvedValue({ admitted: true, release });
      const client = createClient({ onWebhookRelay, onVerifyInbound, onAdmit });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-adm', body, 1));
      simulateMessage(mock, makeChunk('m-adm', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks[0]).toMatchObject({ result: 'accepted', messageId: 'm-adm' });
      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('does not record a shed for an admitted relay, nor for one verify rejects', async () => {
      // A delivery never shed must not gain a phantom `shed` row.
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onShedCapture = vi.fn().mockResolvedValue(undefined);
      const release = vi.fn();
      const onAdmit = vi.fn().mockResolvedValue({ admitted: true, release });

      const accepted = createClient({
        onWebhookRelay,
        onVerifyInbound: vi.fn().mockResolvedValue({ result: 'accepted' as const }),
        onAdmit,
        onShedCapture,
      });
      const acceptedMock = authenticateClient(accepted);
      const body = '{"foo":1}';
      simulateMessage(acceptedMock, makeStartFrame('m-ok', body, 1));
      simulateMessage(acceptedMock, makeChunk('m-ok', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      expect(onShedCapture).not.toHaveBeenCalled();

      const rejected = createClient({
        onWebhookRelay,
        onVerifyInbound: vi
          .fn()
          .mockResolvedValue({ result: 'rejected_signature' as const, reason: 'bad sig' }),
        onAdmit,
        onShedCapture,
      });
      const rejectedMock = authenticateClient(rejected);
      simulateMessage(rejectedMock, makeStartFrame('m-bad', body, 1));
      simulateMessage(rejectedMock, makeChunk('m-bad', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      expect(onShedCapture).not.toHaveBeenCalled();
    });

    it('releases the admitted slot when verify rejects (no slot leak)', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi
        .fn()
        .mockResolvedValue({ result: 'rejected_signature' as const, reason: 'bad sig' });
      const release = vi.fn();
      const onAdmit = vi.fn().mockResolvedValue({ admitted: true, release });
      const client = createClient({ onWebhookRelay, onVerifyInbound, onAdmit });
      const mock = authenticateClient(client);

      const body = '{"foo":1}';
      simulateMessage(mock, makeStartFrame('m-rej', body, 1));
      simulateMessage(mock, makeChunk('m-rej', 0, body, true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks[0]).toMatchObject({ result: 'rejected_signature' });
      expect(onWebhookRelay).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('reassembles a multi-chunk stream in order', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      simulateMessage(mock, makeStartFrame('m2', 'abcdef', 3));
      simulateMessage(mock, makeChunk('m2', 0, 'ab', false));
      simulateMessage(mock, makeChunk('m2', 1, 'cd', false));
      // No ACK yet.
      expect(
        getSentMessages(mock).filter((m) => (m as { type: string }).type === 'webhook.ack'),
      ).toHaveLength(0);

      simulateMessage(mock, makeChunk('m2', 2, 'ef', true));
      await vi.advanceTimersByTimeAsync(100);

      const [, bodyBuf] = onVerifyInbound.mock.calls[0]!;
      expect((bodyBuf as Buffer).toString('utf8')).toBe('abcdef');
    });

    it('forwards onVerifyInbound rejection result to webhook.ack', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({
        result: 'rejected_signature' as const,
        reason: 'no rotation secret matched x-hub-signature-256',
      });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      simulateMessage(mock, makeStartFrame('m3', 'x', 1));
      simulateMessage(mock, makeChunk('m3', 0, 'x', true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        messageId: 'm3',
        deliveryId: 'del-m3',
        result: 'rejected_signature',
        reason: 'no rotation secret matched x-hub-signature-256',
      });
      expect(onWebhookRelay).not.toHaveBeenCalled();
    });

    it('ACKs rejected_misconfigured for an out-of-order chunk', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      simulateMessage(mock, makeStartFrame('m4', 'aabb', 2));
      simulateMessage(mock, makeChunk('m4', 1, 'bb', true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        messageId: 'm4',
        result: 'rejected_misconfigured',
      });
      expect(onVerifyInbound).not.toHaveBeenCalled();
      expect(onWebhookRelay).not.toHaveBeenCalled();
    });

    it('ACKs rejected_misconfigured when chunk delivers more bytes than declared totalSize', async () => {
      // The orch-side runtime check; the >25 MiB schema cap has its own tests.
      const client = createClient({
        onVerifyInbound: vi.fn().mockResolvedValue({ result: 'accepted' as const }),
      });
      const mock = authenticateClient(client);

      simulateMessage(mock, {
        ...makeStartFrame('m-overflow', 'aabb', 2),
        totalSize: 4,
      });
      simulateMessage(mock, makeChunk('m-overflow', 0, 'aa', false));
      simulateMessage(mock, makeChunk('m-overflow', 1, 'bbbb', true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        messageId: 'm-overflow',
        result: 'rejected_misconfigured',
      });
    });

    it('ACKs rejected_misconfigured when an accepted body is not valid JSON', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      simulateMessage(mock, makeStartFrame('m5', 'not-json', 1));
      simulateMessage(mock, makeChunk('m5', 0, 'not-json', true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        messageId: 'm5',
        result: 'rejected_misconfigured',
        reason: 'webhook body is not valid JSON',
      });
      expect(onWebhookRelay).not.toHaveBeenCalled();
    });

    it('wraps non-JSON bodies as { rawBody, contentType } when content-type is not JSON', async () => {
      const onWebhookRelay = vi.fn().mockResolvedValue(undefined);
      const onVerifyInbound = vi.fn().mockResolvedValue({ result: 'accepted' as const });
      const client = createClient({ onWebhookRelay, onVerifyInbound });
      const mock = authenticateClient(client);

      const body = 'plain text payload';
      const start = {
        ...makeStartFrame('m-rawbody', body, 1),
        headers: { 'content-type': 'text/plain' },
      };
      simulateMessage(mock, start);
      simulateMessage(mock, makeChunk('m-rawbody', 0, body, true));

      await vi.advanceTimersByTimeAsync(100);

      expect(onWebhookRelay).toHaveBeenCalledTimes(1);
      const relay = onWebhookRelay.mock.calls[0]![0] as { payload: unknown };
      expect(relay.payload).toEqual({ rawBody: body, contentType: 'text/plain' });
    });

    it('ACKs rejected_misconfigured when no onVerifyInbound is wired', async () => {
      const client = createClient();
      const mock = authenticateClient(client);

      simulateMessage(mock, makeStartFrame('m6', '{}', 1));
      simulateMessage(mock, makeChunk('m6', 0, '{}', true));
      await vi.advanceTimersByTimeAsync(100);

      const acks = getSentMessages(mock).filter(
        (m) => (m as { type: string }).type === 'webhook.ack',
      );
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        type: 'webhook.ack',
        result: 'rejected_misconfigured',
        reason: 'orchestrator has no verifyInbound handler wired',
      });
    });
  });

  // ── TLS chain trust (intentional non-implementation, accepted-risk) ─
  //
  // Decision (2026-04-28): ACCEPTED RISK. The orchestrator does not pin the
  // Platform's CA.
  //
  // The threat (orch→Platform MITM) needs a DNS/BGP hijack of the Platform
  // hostname AND a leaf cert from ANY system-trusted CA, and yields single-tenant
  // credential theft, not a customer-isolation breach. Pinning only the orch leg
  // leaves the dashboard, `kici`, `kici-admin` and provider-outbound legs on
  // system PKI, so an attacker shifts to the weakest leg. The mitigation is at the
  // DNS layer for ALL legs: a CAA record on `kici.dev` restricting issuance to
  // Let's Encrypt, plus HSTS-preload on the Platform hostname.
  //
  // The `it.fails` below is a tripwire: adding `ca:` / `checkServerIdentity:` /
  // `agent:` to the WebSocket constructor turns it red and forces a review.
  describe('TLS chain trust (intentional non-implementation, accepted-risk)', () => {
    it.fails('orch lacks Platform CA pin — accepted-risk (2026-04-28)', () => {
      const client = createClient({ url: 'wss://platform.example.com/ws' });
      client.connect();

      // A pin is a CA bundle (`ca`), a custom leaf verifier (`checkServerIdentity`,
      // e.g. SPKI pin) or an `agent` carrying its own pinned roots.
      const args = mockConstructorArgs[mockConstructorArgs.length - 1];
      expect(args).toBeDefined();
      const options = args![1] as Record<string, unknown> | undefined;
      expect(options).toBeDefined();

      const hasPin =
        options !== undefined &&
        ('ca' in options || 'checkServerIdentity' in options || 'agent' in options);

      expect(hasPin).toBe(true);
    });
  });

  // ── `permessage-deflate` compression bomb defense (security invariant) ──
  //
  // Invariant: every WS endpoint that negotiates `permessage-deflate` MUST cap
  // the decompressed message size via `maxPayload`, client-side too, or a
  // Platform impostor can send one frame that inflates to ~100 MiB (the ws@8.x
  // default). The cap is set before `auth.request`, so a hostile pre-auth peer
  // cannot exhaust resources. Asserts the EXACT value, not just a ceiling.
  describe('compression bomb defense (security invariant)', () => {
    it('caps maxPayload on the WebSocket constructor (= WS_MAX_PAYLOAD_BYTES)', () => {
      const client = createClient({ url: 'wss://platform.example.com/ws' });
      client.connect();

      const args = mockConstructorArgs[mockConstructorArgs.length - 1];
      expect(args).toBeDefined();
      const options = args![1] as Record<string, unknown> | undefined;
      expect(options).toBeDefined();

      expect(options!['maxPayload']).toBe(WS_MAX_PAYLOAD_BYTES);
    });
  });

  // ── Legacy single-frame `webhook.relay` MUST NOT bypass on-orch HMAC ──
  //
  // Invariant: the orchestrator's `onVerifyInbound` (HMAC against
  // pgSecretStore) is the sole trust boundary against a rogue Platform or a
  // stolen Platform credential — the Platform never verifies signatures or
  // stores signing material. Every path to `processWebhook` MUST pass it.
  //
  // `webhookRelaySchema` is deliberately NOT in
  // `platformToOrchestratorMessageSchema`, so a forged single-frame
  // `webhook.relay` fails the parse and `handleNonStandardMessage` drops it.
  // The chunked `webhook.relay.start` + `webhook.relay.chunk` path is the sole
  // route to `onWebhookRelay`, and it verifies first.
  describe('legacy single-frame webhook.relay HMAC bypass (security invariant)', () => {
    it('single-frame webhook.relay MUST NOT reach onWebhookRelay (HMAC bypass closed)', async () => {
      const onRelay = vi.fn().mockResolvedValue(undefined);
      const onVerify = vi.fn();
      const client = createClient({
        onWebhookRelay: onRelay,
        onVerifyInbound: onVerify,
      });
      authenticateClient(client);

      const mock = getLatestMock();
      // A GitHub-push-shaped forgery: if dispatched, it would run arbitrary
      // workflow code under the tenant's secrets.
      simulateMessage(mock, {
        type: 'webhook.relay',
        messageId: 'forged-1',
        routingKey: 'github:42',
        deliveryId: 'forged-del-1',
        event: 'push',
        action: null,
        payload: { ref: 'refs/heads/main', after: 'deadbeef' },
      });

      await vi.advanceTimersByTimeAsync(0);

      expect(onRelay).not.toHaveBeenCalled();
      expect(onVerify).not.toHaveBeenCalled();
    });
  });

  // ── `trust_policy.update` orch-side trust model (security invariant) ──
  //
  // Threat: a compromised Platform credential or a rogue Platform process
  // driving the Platform→Orchestrator dispatch surface. The Platform
  // pushes `trust_policy.update` carrying `identityLinks` + `memberCiTrustLevels`
  // (consumed by `onTrustPolicyUpdate` in `server.ts` to update orchestrator
  // in-memory state) and `policy.{forkPolicy,approvalExpirySeconds}` (received
  // but DROPPED).
  //
  // The wire-side invariant pinned here: the message reaches
  // `onTrustPolicyUpdate` AS-IS. The orchestrator is then free to consume or
  // drop fields per the server.ts callback. The defense-in-depth invariant
  // (Platform-supplied data alone cannot fake `tier='trusted'`) is pinned in
  // `packages/orchestrator/src/security/trust-resolver.test.ts`.
  describe('trust_policy.update — wire dispatch surface (security invariant)', () => {
    it('full trust_policy.update message is forwarded to onTrustPolicyUpdate as-is', async () => {
      const onTrustPolicyUpdate = vi.fn();
      const client = createClient({ onTrustPolicyUpdate });
      const mock = authenticateClient(client);

      // A maximally-permissive forged policy. The dispatcher only forwards; the
      // defenses live in trust-resolver.ts (provider API gate) and
      // dispatch-matched-workflow.ts (per-environment minimumTrust).
      simulateMessage(mock, {
        type: 'trust_policy.update',
        orgId: 'org-1',
        policy: { forkPolicy: 'allow', approvalExpirySeconds: 3600 },
        identityLinks: [
          {
            userId: 'forged-user',
            provider: 'github',
            providerUsername: 'attacker',
            providerUserId: '99999',
          },
        ],
        memberCiTrustLevels: { 'forged-user': 'admin' },
        teamMemberships: [{ teamName: 'leads', memberUserIds: ['u-1', 'u-2'] }],
      });

      expect(onTrustPolicyUpdate).toHaveBeenCalledOnce();
      const arg = onTrustPolicyUpdate.mock.calls[0][0];
      expect(arg.orgId).toBe('org-1');
      expect(arg.teamMemberships).toEqual([{ teamName: 'leads', memberUserIds: ['u-1', 'u-2'] }]);
      expect(arg.policy.forkPolicy).toBe('allow');
      expect(arg.policy.approvalExpirySeconds).toBe(3600);
      expect(arg.identityLinks).toHaveLength(1);
      expect(arg.identityLinks[0].userId).toBe('forged-user');
      expect(arg.memberCiTrustLevels['forged-user']).toBe('admin');
    });
  });
});

describe('classifyDashboardRequestError', () => {
  const known = DASHBOARD_REQUEST_TYPE_SET;

  it('flags an unknown dashboard type as unsupported_request_type', () => {
    const frame = classifyDashboardRequestError(
      { type: 'dashboard.future.feature', requestId: 'r1' },
      known,
      '0.1.20',
    );
    expect(frame).toMatchObject({
      type: 'dashboard.future.feature.response',
      requestId: 'r1',
      code: 'unsupported_request_type',
      orchVersion: '0.1.20',
      requestType: 'dashboard.future.feature',
    });
    expect(frame.error).toContain('does not support');
  });

  it('flags a known dashboard type with a bad body as invalid_payload', () => {
    const frame = classifyDashboardRequestError(
      { type: 'dashboard.contexts.bindings.set', requestId: 'r2' },
      known,
      '0.1.20',
    );
    expect(frame.code).toBe('invalid_payload');
    expect(frame.error).toContain('invalid dashboard request payload');
  });

  it('omits orchVersion when the version is unknown', () => {
    const frame = classifyDashboardRequestError(
      { type: 'dashboard.future.feature', requestId: 'r3' },
      known,
      undefined,
    );
    expect(frame.orchVersion).toBeUndefined();
    expect(frame.error).toContain('vunknown');
  });
});

describe('PlatformClient — version-skew NACK + Platform capabilities', () => {
  it('replies with a NACK naming the type for an unknown Platform frame (no connection close)', () => {
    const client = createClient();
    const mock = authenticateClient(client);
    mock.sentMessages.length = 0;

    simulateMessage(mock, { type: 'kici.brand.new.thing.v999', messageId: 'req-7' });

    const sent = getSentMessages(mock);
    const nack = sent.find((m) => (m as { type?: string }).type === 'nack') as {
      type: string;
      receivedType: string;
      messageId?: string;
      reason: string;
    };
    expect(nack).toBeDefined();
    expect(nack.receivedType).toBe('kici.brand.new.thing.v999');
    expect(nack.messageId).toBe('req-7');
    expect(nack.reason).toContain('kici.brand.new.thing.v999');
    expect(nack.reason).toContain('upgrade the orchestrator');
    // The connection is NOT torn down for a single skewed frame.
    expect(mock.closeCode).toBeUndefined();
  });

  it('does NOT throw on the unknown-message path (it NACKs, never crashes)', () => {
    const client = createClient();
    const mock = authenticateClient(client);
    expect(() => simulateMessage(mock, { type: 'totally.unknown' })).not.toThrow();
  });

  it('does NOT NACK a known Platform type that failed validation (stays drop-and-warn)', () => {
    const client = createClient();
    const mock = authenticateClient(client);
    mock.sentMessages.length = 0;

    // A KNOWN type failing its schema is malformed, not version skew.
    simulateMessage(mock, { type: 'trust_policy.update', messageId: 'bad-1' });

    const sent = getSentMessages(mock);
    expect(sent.find((m) => (m as { type?: string }).type === 'nack')).toBeUndefined();
    expect(mock.closeCode).toBeUndefined();
  });

  it('loop guard: a malformed nack frame does NOT trigger a NACK reply', () => {
    const client = createClient();
    const mock = authenticateClient(client);
    mock.sentMessages.length = 0;

    simulateMessage(mock, { type: 'nack', messageId: 'x' });

    const sent = getSentMessages(mock);
    expect(sent.find((m) => (m as { type?: string }).type === 'nack')).toBeUndefined();
  });

  it('a received (valid) nack is handled without sending a NACK back', () => {
    const client = createClient();
    const mock = authenticateClient(client);
    mock.sentMessages.length = 0;

    simulateMessage(mock, {
      type: 'nack',
      receivedType: 'orch.metrics',
      reason: 'unsupported message type "orch.metrics"',
    });

    const sent = getSentMessages(mock);
    expect(sent.find((m) => (m as { type?: string }).type === 'nack')).toBeUndefined();
  });

  it('consumes a platform.capabilities advertisement without a NACK', () => {
    // breaks-if-wrong: the Platform still sends this frame after auth; the
    // orchestrator must recognise it, not answer it as version skew.
    const client = createClient();
    const mock = authenticateClient(client);
    mock.sentMessages.length = 0;

    simulateMessage(mock, { type: 'platform.capabilities', capabilities: {} });

    const sent = getSentMessages(mock);
    expect(sent.find((m) => (m as { type?: string }).type === 'nack')).toBeUndefined();
    expect(mock.closeCode).toBeUndefined();
  });
});

// ── plan.headroom ceiling + cluster.membership ──────────────────────
describe('plan ceiling and worker membership', () => {
  function makeFakeHeadroomStore() {
    let stored: {
      maxWorkerPeers: number;
      orgLimit: number;
      orgTotal: number;
      evictExcess: boolean;
      updatedAt: Date;
    } | null = null;
    return {
      read: vi.fn(async () => stored),
      write: vi.fn(
        async (h: {
          maxWorkerPeers: number;
          orgLimit: number;
          orgTotal: number;
          evictExcess: boolean;
        }) => {
          stored = { ...h, updatedAt: new Date() };
        },
      ),
    };
  }

  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it('returns null from getWorkerCeiling when no ceiling was ever received', async () => {
    const store = makeFakeHeadroomStore();
    const client = createClient({ planHeadroomStore: store as never });
    expect(await client.getWorkerCeiling()).toBeNull();
  });

  it('persists a pushed ceiling and serves it back', async () => {
    const store = makeFakeHeadroomStore();
    const client = createClient({ planHeadroomStore: store as never });
    const mock = authenticateClient(client);
    simulateMessage(mock, {
      type: 'plan.headroom',
      maxWorkerPeers: 4,
      orgLimit: 5,
      orgTotal: 1,
      evictExcess: false,
    });
    await flush();
    expect(store.write).toHaveBeenCalled();
    expect(await client.getWorkerCeiling()).toBe(4);
  });

  it('reconciles eviction on every ceiling push, carrying the evictExcess flag', async () => {
    const store = makeFakeHeadroomStore();
    const onPlanCeiling = vi.fn();
    const client = createClient({ planHeadroomStore: store as never, onPlanCeiling });
    const mock = authenticateClient(client);

    // A raised ceiling must be able to cancel an in-flight drain.
    simulateMessage(mock, {
      type: 'plan.headroom',
      maxWorkerPeers: 2,
      orgLimit: 5,
      orgTotal: 3,
      evictExcess: false,
    });
    await flush();
    expect(onPlanCeiling).toHaveBeenLastCalledWith(2, false);

    simulateMessage(mock, {
      type: 'plan.headroom',
      maxWorkerPeers: 0,
      orgLimit: 2,
      orgTotal: 4,
      evictExcess: true,
    });
    await flush();
    expect(onPlanCeiling).toHaveBeenLastCalledWith(0, true);
  });

  // fails-when: a frame that arrives on the closing socket after disconnect()
  // still runs its handler (the 2026-09-26 PlanHeadroomStore.write that raced
  // the database close).
  it('ignores a frame that arrives after disconnect()', async () => {
    const store = makeFakeHeadroomStore();
    const client = createClient({ planHeadroomStore: store as never });
    const mock = authenticateClient(client);
    client.disconnect();
    simulateMessage(mock, {
      type: 'plan.headroom',
      maxWorkerPeers: 4,
      orgLimit: 5,
      orgTotal: 1,
      evictExcess: false,
    });
    await flush();
    expect(store.write).not.toHaveBeenCalled();
  });

  // breaks-if-wrong: a client connected again after disconnect() handles frames.
  it('handles frames again after a new connect()', async () => {
    const store = makeFakeHeadroomStore();
    const client = createClient({ planHeadroomStore: store as never });
    authenticateClient(client);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    const mock = authenticateClient(client);
    simulateMessage(mock, {
      type: 'plan.headroom',
      maxWorkerPeers: 4,
      orgLimit: 5,
      orgTotal: 1,
      evictExcess: false,
    });
    await flush();
    expect(store.write).toHaveBeenCalledOnce();
  });

  // fails-when: a failing ceiling write escapes as an unhandled rejection,
  // which a shutdown in progress turns into exit code 1.
  it('contains a failing ceiling write', async () => {
    vi.useRealTimers();
    const store = {
      read: vi.fn(async () => null),
      write: vi.fn(async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'Client')");
      }),
    };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const client = createClient({ planHeadroomStore: store as never });
      const mock = authenticateClient(client);
      simulateMessage(mock, {
        type: 'plan.headroom',
        maxWorkerPeers: 4,
        orgLimit: 5,
        orgTotal: 1,
        evictExcess: false,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.write).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      client.disconnect();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('reports connected worker peers on cluster.membership', () => {
    const getWorkerPeers = vi.fn(() => [{ instanceId: 'w-1' }, { instanceId: 'w-2' }]);
    const client = createClient({ getWorkerPeers });
    const mock = authenticateClient(client);
    client.sendClusterMembership();
    const membership = getSentMessages(mock).find(
      (m) => (m as { type?: string }).type === 'cluster.membership',
    ) as { workers: Array<{ instanceId: string }> } | undefined;
    expect(membership?.workers.map((w) => w.instanceId)).toEqual(['w-1', 'w-2']);
  });
});

describe('dashboard frame registry', () => {
  const actor = { type: 'user', sub: 'sub-1' };
  /** One schema-valid frame per registered type. */
  const frames: Record<DashboardFrameType, Record<string, unknown>> = {
    'dashboard.run.detail': { runId: 'run-1' },
    'dashboard.run.structured': { runId: 'run-1' },
    'dashboard.run.state': { runId: 'run-1' },
    'dashboard.runs.list': {},
    'dashboard.runs.filters': {},
    'dashboard.sources.list': {},
    'dashboard.admin-tokens.list': {},
    'dashboard.step.logs': { runId: 'run-1', jobId: 'job-1', stepIndex: 0 },
    'dashboard.attestations.list': { runId: 'run-1' },
    'dashboard.attestations.list.all': { page: 1 },
    'dashboard.attestation.get': { attestationId: 'att-1' },
    'dashboard.artifacts.list': { runId: 'run-1' },
    'dashboard.payload': { runId: 'run-1' },
    'dashboard.orch.logs': { runId: 'run-1', jobId: 'job-1' },
    'dashboard.diagnostics': {},
    'dashboard.scaler.capacity': {},
    'dashboard.scaler.agents': { scalerName: 'pool' },
    'dashboard.fleet.hosts': {},
    'dashboard.fleet.host': { agentId: 'host-1' },
    'dashboard.fleet.preview': { workflowName: 'ci' },
    'dashboard.fleet.workflows-for-host': { agentId: 'host-1' },
  };

  // fails-when: a registered dashboard frame type is not dispatched to its own handler
  it.each(DASHBOARD_FRAME_TYPES)('routes %s to its registered handler only', (type) => {
    const handler = vi.fn();
    const other = vi.fn();
    const otherType = DASHBOARD_FRAME_TYPES.find((t) => t !== type)!;
    const onDashboardEnvMessage = vi.fn();
    const client = createClient({
      dashboardHandlers: { [type]: handler, [otherType]: other },
      onDashboardEnvMessage,
    });
    const mock = authenticateClient(client);

    simulateMessage(mock, { type, requestId: 'req-1', actor, ...frames[type] });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type, requestId: 'req-1' }));
    expect(other).not.toHaveBeenCalled();
    expect(onDashboardEnvMessage).not.toHaveBeenCalled();
  });

  // breaks-if-wrong: a registered type with no handler is dropped, not misrouted or thrown
  it('drops a registered frame type that has no handler', () => {
    const onDashboardEnvMessage = vi.fn();
    const client = createClient({ onDashboardEnvMessage });
    const mock = authenticateClient(client);
    expect(() =>
      simulateMessage(mock, {
        type: 'dashboard.run.detail',
        requestId: 'req-1',
        actor,
        runId: 'run-1',
      }),
    ).not.toThrow();
    expect(onDashboardEnvMessage).not.toHaveBeenCalled();
  });
});
