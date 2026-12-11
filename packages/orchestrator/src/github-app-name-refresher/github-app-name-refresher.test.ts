import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  GithubAppNameRefresher,
  GithubAppRequestError,
  NotGithubSourceError,
  SourceNotFoundError,
  refreshGithubSourceIdentity,
  refreshResolvedGithubSource,
  type GithubAppApi,
  type RefreshableSourceStore,
} from './github-app-name-refresher.js';
import type { GithubAppClient } from '../providers/github/manifest.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('@kici-dev/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kici-dev/shared')>()),
  createLogger: () => ({ info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() }),
}));

/** What `GET /app` returns for an App holding every required event and permission. */
const COMPLETE = {
  events: ['push', 'pull_request', 'check_run', 'check_suite', 'issue_comment'],
  permissions: {
    contents: 'read',
    metadata: 'read',
    pull_requests: 'read',
    checks: 'write',
    members: 'read',
    issues: 'read',
  },
};
const noInstallations = vi.fn(async () => []);
// The fetch mocks never read the client, so it needs no Octokit behaviour.
const appClient = { request: vi.fn() } as unknown as GithubAppClient;

/** The GitHub App calls, with a client factory that signs nothing. */
function githubApi(
  fetchIdentity: GithubAppApi['fetchIdentity'],
  fetchInstallations: GithubAppApi['fetchInstallations'] = noInstallations,
  createClient: GithubAppApi['createClient'] = vi.fn(async () => appClient),
): GithubAppApi {
  return { createClient, fetchIdentity, fetchInstallations };
}

function makeStore(
  sources: Array<{ routing_key: string; provider: string; name: string; slug: string | null }>,
  secrets: Record<string, { appId: string; privateKey: string } | null>,
): RefreshableSourceStore & {
  updateSource: ReturnType<typeof vi.fn>;
} {
  return {
    listSources: vi.fn().mockResolvedValue(sources),
    getSourceWithSecrets: vi.fn(async (rk: string) => {
      const s = sources.find((x) => x.routing_key === rk);
      const sec = secrets[rk];
      if (!s || !sec) return null;
      const config = JSON.stringify({ appId: sec.appId });
      return { ...s, config, privateKey: sec.privateKey } as never;
    }),
    updateSource: vi.fn().mockResolvedValue(undefined),
  };
}

const oldRow = { routing_key: 'github:1', provider: 'github', name: 'Old', slug: 'old' };
const rowA = { routing_key: 'github:1', provider: 'github', name: 'A', slug: 'a' };
const rowB = { routing_key: 'github:2', provider: 'github', name: 'B', slug: 'b' };

/** A store holding `oldRow`, stored with App ID 1 and `privateKey`. */
function oldStore(privateKey = 'pem') {
  return makeStore([oldRow], { 'github:1': { appId: '1', privateKey } });
}

/** The refresh result of `oldRow` after GitHub renames the App to New / new. */
const RENAMED_TO_NEW = {
  routingKey: 'github:1',
  changed: true,
  oldName: 'Old',
  newName: 'New',
  oldSlug: 'old',
  newSlug: 'new',
  missingEvents: [],
  missingPermissions: [],
  installationsPendingApproval: [],
};

function newRefresher(
  sourceStore: RefreshableSourceStore,
  fetchIdentity: GithubAppApi['fetchIdentity'],
  scanIntervalMs = 60_000,
): GithubAppNameRefresher {
  return new GithubAppNameRefresher({
    sourceStore,
    github: githubApi(fetchIdentity),
    scanIntervalMs,
  });
}

describe('refreshGithubSourceIdentity', () => {
  it('updates name + slug when GitHub reports a change', async () => {
    const store = oldStore();
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'New', slug: 'new', ...COMPLETE });

    const result = await refreshGithubSourceIdentity(store, 'github:1', githubApi(fetchIdentity));

    expect(result).toEqual(RENAMED_TO_NEW);
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'New', slug: 'new' });
  });

  // fails-when: the refresh drops the gap fields, or a gap blocks the name sync.
  it('reports gaps and still syncs the name', async () => {
    const store = oldStore();
    const fetchIdentity = vi.fn().mockResolvedValue({
      name: 'New',
      slug: 'new',
      events: ['push', 'pull_request', 'check_run', 'check_suite'],
      permissions: {
        contents: 'read',
        metadata: 'read',
        pull_requests: 'read',
        checks: 'write',
        members: 'read',
      },
    });
    const result = await refreshGithubSourceIdentity(store, 'github:1', githubApi(fetchIdentity));
    expect(result.missingEvents).toEqual(['issue_comment']);
    expect(result.missingPermissions).toEqual(['issues']);
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'New', slug: 'new' });
  });

  // fails-when: a failed installations call is swallowed and reads as "no pending installations".
  // breaks-if-wrong: the name and slug sync still writes before the installations call fails.
  it('syncs the name, then fails the refresh when listing installations fails', async () => {
    const store = oldStore();
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'New', slug: 'new', ...COMPLETE });
    const failingInstallations = vi.fn().mockRejectedValue(new Error('rate limited'));
    const err = await refreshGithubSourceIdentity(
      store,
      'github:1',
      githubApi(fetchIdentity, failingInstallations),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubAppRequestError);
    expect((err as Error).message).toBe(
      'name and slug synced, but listing the GitHub App installations ' +
        '(GET /app/installations) failed: rate limited',
    );
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'New', slug: 'new' });
  });

  it('handles config already parsed as an object (jsonb read shape)', async () => {
    // The `sources.config` column is jsonb, so the DB driver returns it as an
    // already-parsed object on read. A blind JSON.parse of that object stringifies
    // it to "[object Object]" and throws — this covers the object path.
    const store: RefreshableSourceStore & { updateSource: ReturnType<typeof vi.fn> } = {
      listSources: vi
        .fn()
        .mockResolvedValue([
          { routing_key: 'github:1', provider: 'github', name: 'Old', slug: 'old' },
        ]),
      getSourceWithSecrets: vi.fn().mockResolvedValue({
        provider: 'github',
        config: { appId: '3863473' }, // object, not a JSON string
        privateKey: 'pem',
      }),
      updateSource: vi.fn().mockResolvedValue(undefined),
    };
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'New', slug: 'new', ...COMPLETE });
    const github = githubApi(fetchIdentity);

    const result = await refreshGithubSourceIdentity(store, 'github:1', github);

    expect(github.createClient).toHaveBeenCalledWith({ appId: '3863473', privateKey: 'pem' });
    expect(result.changed).toBe(true);
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'New', slug: 'new' });
  });

  it('reads a GitHub Enterprise Server App from its server', async () => {
    const store: RefreshableSourceStore = {
      listSources: vi
        .fn()
        .mockResolvedValue([
          { routing_key: 'github:1', provider: 'github', name: 'Same', slug: 'same' },
        ]),
      getSourceWithSecrets: vi.fn().mockResolvedValue({
        provider: 'github',
        config: { appId: '1' },
        github_url: 'https://ghe.corp.example',
        privateKey: 'pem',
      }),
      updateSource: vi.fn().mockResolvedValue(undefined),
    };
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'Same', slug: 'same', ...COMPLETE });
    const fetchInstallations = vi.fn().mockResolvedValue([]);
    const github = githubApi(fetchIdentity, fetchInstallations);

    await refreshGithubSourceIdentity(store, 'github:1', github);

    // fails-when: the refresh sends the App's JWT to github.com for a GHES source
    expect(github.createClient).toHaveBeenCalledWith({
      appId: '1',
      privateKey: 'pem',
      githubUrl: 'https://ghe.corp.example',
    });
    expect(fetchIdentity).toHaveBeenCalledWith(appClient);
    expect(fetchInstallations).toHaveBeenCalledWith(appClient);
  });

  it('does not write when name + slug are unchanged', async () => {
    const store = makeStore(
      [{ routing_key: 'github:1', provider: 'github', name: 'Same', slug: 'same' }],
      { 'github:1': { appId: '1', privateKey: 'pem' } },
    );
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'Same', slug: 'same', ...COMPLETE });

    const result = await refreshGithubSourceIdentity(store, 'github:1', githubApi(fetchIdentity));

    expect(result.changed).toBe(false);
    expect(store.updateSource).not.toHaveBeenCalled();
  });

  it('rejects a non-GitHub routing key', async () => {
    const store = makeStore(
      [{ routing_key: 'generic:abc', provider: 'generic', name: 'X', slug: null }],
      { 'generic:abc': { appId: '1', privateKey: 'pem' } },
    );
    const fetchIdentity = vi.fn();
    await expect(
      refreshGithubSourceIdentity(store, 'generic:abc', githubApi(fetchIdentity)),
    ).rejects.toThrow(NotGithubSourceError);
    expect(fetchIdentity).not.toHaveBeenCalled();
  });

  it('throws SourceNotFoundError for an unknown routing key', async () => {
    const store = makeStore([], {});
    const err = await refreshGithubSourceIdentity(store, 'github:404', githubApi(vi.fn())).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SourceNotFoundError);
    expect((err as Error).message).toBe('Source not found: github:404');
  });

  // fails-when: an upstream GitHub "Not Found" escapes untyped, so callers can only read its text.
  it('wraps a failed GET /app in GithubAppRequestError and keeps the cause', async () => {
    const store = oldStore();
    const upstream = Object.assign(new Error('Not Found - https://docs.github.com/rest'), {
      status: 404,
    });
    const err = await refreshGithubSourceIdentity(
      store,
      'github:1',
      githubApi(vi.fn().mockRejectedValue(upstream)),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubAppRequestError);
    expect(err).not.toBeInstanceOf(SourceNotFoundError);
    expect((err as Error).message).toBe(
      'reading the GitHub App (GET /app) failed: Not Found - https://docs.github.com/rest',
    );
    expect((err as Error).cause).toBe(upstream);
    expect(store.updateSource).not.toHaveBeenCalled();
  });

  // fails-when: a key that cannot sign the App JWT is wrapped as a failed GitHub request.
  it('reports a key that cannot sign the App JWT as a local error, before any request', async () => {
    const store = oldStore('not-a-pem');
    const fetchIdentity = vi.fn();
    const keyError = new Error('Invalid keyData');
    const err = await refreshGithubSourceIdentity(
      store,
      'github:1',
      githubApi(fetchIdentity, noInstallations, vi.fn().mockRejectedValue(keyError)),
    ).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(GithubAppRequestError);
    expect((err as Error).message).toBe(
      'signing the GitHub App JWT with the stored private key failed: Invalid keyData',
    );
    expect((err as Error).cause).toBe(keyError);
    expect(fetchIdentity).not.toHaveBeenCalled();
  });
});

describe('refreshResolvedGithubSource', () => {
  it('refreshes from the given row without listing sources', async () => {
    const store = oldStore();
    const fetchIdentity = vi.fn().mockResolvedValue({ name: 'New', slug: 'new', ...COMPLETE });

    const result = await refreshResolvedGithubSource(store, oldRow, githubApi(fetchIdentity));

    expect(result).toEqual(RENAMED_TO_NEW);
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'New', slug: 'new' });
    // The whole point of this function: it never re-reads the sources table.
    expect(store.listSources).not.toHaveBeenCalled();
  });

  it('rejects a non-GitHub row', async () => {
    const store = makeStore(
      [{ routing_key: 'generic:abc', provider: 'generic', name: 'X', slug: null }],
      { 'generic:abc': { appId: '1', privateKey: 'pem' } },
    );
    const fetchIdentity = vi.fn();
    await expect(
      refreshResolvedGithubSource(
        store,
        { routing_key: 'generic:abc', provider: 'generic', name: 'X', slug: null },
        githubApi(fetchIdentity),
      ),
    ).rejects.toThrow(/not a github source/i);
    expect(fetchIdentity).not.toHaveBeenCalled();
  });
});

describe('GithubAppNameRefresher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('refreshes every GitHub source on each tick, isolating per-source errors', async () => {
    warnSpy.mockClear();
    const store = makeStore(
      [rowA, rowB, { routing_key: 'generic:x', provider: 'generic', name: 'G', slug: null }],
      {
        'github:1': { appId: '1', privateKey: 'pem1' },
        'github:2': { appId: '2', privateKey: 'pem2' },
        'generic:x': { appId: '0', privateKey: 'pem0' },
      },
    );
    const fetchIdentity = vi
      .fn()
      .mockResolvedValueOnce({ name: 'A2', slug: 'a2', ...COMPLETE }) // github:1 changed
      .mockRejectedValueOnce(new Error('GitHub down')); // github:2 throws
    const refresher = newRefresher(store, fetchIdentity);

    await refresher.refresh();

    // Only the two GitHub sources are fetched (generic skipped).
    expect(fetchIdentity).toHaveBeenCalledTimes(2);
    // github:1 changed → written; github:2 threw → no write, no crash.
    expect(store.updateSource).toHaveBeenCalledTimes(1);
    expect(store.updateSource).toHaveBeenCalledWith('github:1', { name: 'A2', slug: 'a2' });
    // fails-when: the warning names the source in its message as well as in its routingKey field.
    expect(warnSpy).toHaveBeenCalledWith('Failed to refresh GitHub source identity', {
      routingKey: 'github:2',
      error: 'reading the GitHub App (GET /app) failed: GitHub down',
    });

    refresher.stop();
  });

  it('reads the sources table exactly once when refreshing N github sources (no N+1)', async () => {
    const store = makeStore(
      [rowA, rowB, { routing_key: 'github:3', provider: 'github', name: 'C', slug: 'c' }],
      {
        'github:1': { appId: '1', privateKey: 'pem1' },
        'github:2': { appId: '2', privateKey: 'pem2' },
        'github:3': { appId: '3', privateKey: 'pem3' },
      },
    );
    const fetchIdentity = vi
      .fn()
      .mockResolvedValue({ name: 'unchanged', slug: 'unchanged', ...COMPLETE });
    const refresher = newRefresher(store, fetchIdentity);

    await refresher.refresh();

    // One list for the whole batch — was 1 + N before the split.
    expect(store.listSources).toHaveBeenCalledTimes(1);
    // Each github source still gets its own identity fetch.
    expect(fetchIdentity).toHaveBeenCalledTimes(3);

    refresher.stop();
  });

  // fails-when: the interval never logs a gap, so it never reaches Loki.
  // breaks-if-wrong: a complete App logs no warning.
  it('logs one warning per App with gaps and none for a complete App', async () => {
    warnSpy.mockClear();
    const store = makeStore([rowA, rowB], {
      'github:1': { appId: '1', privateKey: 'p' },
      'github:2': { appId: '2', privateKey: 'p' },
    });
    const fetchIdentity = vi
      .fn()
      .mockResolvedValueOnce({ name: 'A', slug: 'a', ...COMPLETE })
      .mockResolvedValueOnce({ name: 'B', slug: 'b', ...COMPLETE, events: ['push'] });
    await newRefresher(store, fetchIdentity).refresh();
    const gapWarnings = warnSpy.mock.calls.filter((c) => String(c[0]).includes('lacks'));
    expect(gapWarnings).toHaveLength(1);
    expect(gapWarnings[0][1]).toMatchObject({ routingKey: 'github:2' });
  });

  it('runs an immediate refresh on start and clears the interval on stop', async () => {
    const store = makeStore([], {});
    const refresher = newRefresher(store, vi.fn(), 1_000);
    await refresher.start();
    expect(store.listSources).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.listSources).toHaveBeenCalledTimes(2);

    refresher.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.listSources).toHaveBeenCalledTimes(2);
  });
});
