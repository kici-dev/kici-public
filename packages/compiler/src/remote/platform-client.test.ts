import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { jsonResponse } from '@kici-dev/test-support/http';
import { TestTriggerStatus } from '@kici-dev/engine';
import {
  PlatformRunClient,
  AmbiguousClusterError,
  NoClusterError,
  AuthenticationError,
  AccessDeniedError,
  NotFoundError,
  ConnectionError,
  nextLogPosition,
} from './platform-client.js';
import { ClientNewerThanPlatformError } from './platform-fetch.js';
import { readWithRetry } from './read-retry.js';

describe('PlatformRunClient', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const client = new PlatformRunClient({
    platformEndpoint: 'https://api.kici.dev/',
    token: 'pat-123',
  });

  it('initUpload hits the right URL with bearer auth and cluster query', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ uploadId: 'u1', signedUrl: 's3://x', publicKey: 'pk', expiresIn: 3600 }),
    );

    const res = await client.initUpload('org_a', { orchestrator: 'cluster-1' }, { sha: 'abc' });

    expect(res.uploadId).toBe('u1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.kici.dev/api/v1/orgs/org_a/test/uploads/init?orchestrator=cluster-1',
    );
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer pat-123');
    expect(JSON.parse(init.body as string)).toEqual({ sha: 'abc' });
  });

  it('initUpload passes defaultCluster as a query param when set', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ uploadId: 'u1', signedUrl: 's3://x', publicKey: 'pk', expiresIn: 1 }),
    );

    await client.initUpload('org_a', { defaultCluster: 'cluster-default' }, {});

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.kici.dev/api/v1/orgs/org_a/test/uploads/init?defaultCluster=cluster-default',
    );
  });

  it('initUpload omits the cluster query when no target is given', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ uploadId: 'u1', signedUrl: 's3://x', publicKey: 'pk', expiresIn: 1 }),
    );

    await client.initUpload('org_a', {}, {});

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.kici.dev/api/v1/orgs/org_a/test/uploads/init');
  });

  it('trigger posts the body and returns the run response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ runId: 'run-1', status: TestTriggerStatus.enum.accepted }),
    );

    const res = await client.trigger(
      'org_a',
      { orchestrator: 'c1' },
      {
        fixtureId: 'f1',
        event: { type: 'push', targetBranch: 'main', payload: {} },
        uploadId: 'u1',
      },
    );

    expect(res).toEqual({ runId: 'run-1', status: TestTriggerStatus.enum.accepted });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.kici.dev/api/v1/orgs/org_a/test/trigger?orchestrator=c1');
    expect(JSON.parse(init.body as string).fixtureId).toBe('f1');
  });

  it('reports a trigger timeout as a run that may still have started', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: 'run_start_unconfirmed', message: 'It may still start.' }, 504),
    );

    // fails-when: a trigger timeout reads as a plain failure, so the user retries
    await expect(
      client.trigger(
        'org_a',
        {},
        { fixtureId: 'f1', event: { type: 'push', targetBranch: 'main', payload: {} } },
      ),
    ).rejects.toThrow(/may still have started.*kici runs list --since 20/);
  });

  it('keeps the plain failure for a status read timeout', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: 'Orchestrator did not respond in time' }, 504),
    );

    // breaks-if-wrong: a status read mints no run
    await expect(client.runStatus('org_a', 'run-1')).rejects.toThrow(
      'Request failed with status 504: Orchestrator did not respond in time',
    );
  });

  it('runStatus GETs the run snapshot', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ runId: 'run-1', status: 'running', jobs: [], done: false }),
    );

    const res = await client.runStatus('org_a', 'run-1', { orchestrator: 'c1' });

    expect(res.done).toBe(false);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.kici.dev/api/v1/orgs/org_a/test/runs/run-1?orchestrator=c1');
    expect(init.method).toBe('GET');
  });

  it('runLogs sends the cursor and the per-file cursor, and returns the chunk', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ lines: ['a', 'b'], nextCursor: 2, nextLogCursor: 'e30', done: false }),
    );

    const res = await client.runLogs(
      'org_a',
      'run-1',
      { cursor: 5, logCursor: '' },
      { orchestrator: 'c1' },
    );

    expect(res).toEqual({ lines: ['a', 'b'], nextCursor: 2, nextLogCursor: 'e30', done: false });
    const [url] = fetchMock.mock.calls[0];
    // fails-when: the empty start token is dropped, so the server never starts per-file mode
    expect(url).toBe(
      'https://api.kici.dev/api/v1/orgs/org_a/test/runs/run-1/logs?cursor=5&logCursor=&orchestrator=c1',
    );
  });

  it('runLogs sends only the numeric cursor when there is no per-file cursor', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ lines: [], nextCursor: 5, done: false }));
    await client.runLogs('org_a', 'run-1', { cursor: 5 });
    // breaks-if-wrong: against an older server the CLI keeps the numeric cursor alone
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.kici.dev/api/v1/orgs/org_a/test/runs/run-1/logs?cursor=5',
    );
  });

  it('nextLogPosition follows the per-file cursor when the response offers it', () => {
    expect(
      nextLogPosition({ lines: [], nextCursor: 3, nextLogCursor: 'e30', done: false }),
    ).toEqual({ cursor: 3, logCursor: 'e30' });
    // breaks-if-wrong: an older server's response drops the per-file cursor for good
    expect(nextLogPosition({ lines: [], nextCursor: 3, done: false })).toEqual({ cursor: 3 });
  });

  it('cancel POSTs to the cancel route', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ cancelled: true }));

    const res = await client.cancel('org_a', 'run-1');

    expect(res.cancelled).toBe(true);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.kici.dev/api/v1/orgs/org_a/test/runs/run-1/cancel');
    expect(init.method).toBe('POST');
  });

  it('parses a 422 ambiguous_cluster body into AmbiguousClusterError', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: 'ambiguous_cluster', message: 'pick one', clusters: ['c1', 'c2'] },
        422,
      ),
    );

    const err = await client.initUpload('org_a', {}, {}).catch((e) => e);
    expect(err).toBeInstanceOf(AmbiguousClusterError);
    expect((err as AmbiguousClusterError).clusters).toEqual(['c1', 'c2']);
  });

  it('parses a 422 no_cluster body into NoClusterError', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'no_cluster', message: 'none' }, 422));

    await expect(client.runStatus('org_a', 'run-1')).rejects.toBeInstanceOf(NoClusterError);
  });

  it('maps 401/403/404 to typed errors', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'nope' }, 401));
    await expect(client.runStatus('org_a', 'r')).rejects.toBeInstanceOf(AuthenticationError);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'denied' }, 403));
    await expect(client.runStatus('org_a', 'r')).rejects.toBeInstanceOf(AccessDeniedError);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'missing' }, 404));
    await expect(client.runStatus('org_a', 'r')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('wraps a network failure in ConnectionError', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(client.runStatus('org_a', 'r')).rejects.toBeInstanceOf(ConnectionError);
  });

  describe('a Platform that refuses a CLI newer than itself', () => {
    const REFUSAL = 'Upgrade the Platform first (from the test Platform).';
    const refusal = () =>
      jsonResponse({ error: 'client_newer_than_platform', message: REFUSAL }, 409);
    const fastRetry = { budgetMs: 5_000, baseDelayMs: 1, maxDelayMs: 1 };

    it('reaches the caller as the refusal, read once, not retried as a dropped connection', async () => {
      // fails-when: transportFailure wraps the refusal in ConnectionError, so readWithRetry
      // retries it for the whole budget and the Platform's message is lost
      fetchMock.mockImplementation(async () => refusal());
      const err = await readWithRetry(() => client.runStatus('org_a', 'r'), fastRetry).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ClientNewerThanPlatformError);
      expect(err).not.toBeInstanceOf(ConnectionError);
      expect((err as Error).message).toBe(REFUSAL);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('a dropped connection on the same read is retried', async () => {
      // breaks-if-wrong: the positive control: the read above would be retried if it were a
      // ConnectionError, so one call there proves the refusal is not one
      fetchMock
        .mockRejectedValueOnce(new Error('ECONNRESET'))
        .mockResolvedValueOnce(jsonResponse({ status: 'success' }));
      await readWithRetry(() => client.runStatus('org_a', 'r'), fastRetry);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
