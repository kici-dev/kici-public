import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createSourceRoutes } from './admin-sources.js';
import type { SourceStore } from '../sources/source-store.js';
import { createSignedAppOctokit } from '../providers/github/auth.js';
import type { GithubAppApi } from '../github-app-name-refresher/github-app-name-refresher.js';
import type { GithubAppClient } from '../providers/github/manifest.js';
import { createMockSourceStore } from './admin-sources.test-helpers.js';

const errorSpy = vi.hoisted(() => vi.fn());
vi.mock('@kici-dev/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kici-dev/shared')>()),
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: errorSpy, debug: vi.fn() }),
}));

/** The shape `@octokit/request-error` throws when GitHub answers `GET /app` with 404. */
function octokitNotFound(): Error {
  const err = new Error(
    'Not Found - https://docs.github.com/rest/apps/apps#get-the-authenticated-app',
  ) as Error & { status: number };
  err.name = 'HttpError';
  err.status = 404;
  return err;
}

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

// The fetch mocks never read the client, so it needs no Octokit behaviour.
const appClient = { request: vi.fn() } as unknown as GithubAppClient;

/** The GitHub App calls, with a client factory that signs nothing. */
function githubApp(
  fetchIdentity: GithubAppApi['fetchIdentity'],
  fetchInstallations: GithubAppApi['fetchInstallations'] = vi.fn().mockResolvedValue([]),
): GithubAppApi {
  return { createClient: vi.fn(async () => appClient), fetchIdentity, fetchInstallations };
}

const ghRow = {
  routing_key: 'github:42',
  provider: 'github',
  name: 'Old Name',
  slug: 'old-slug',
};

type SourceRow = typeof ghRow | { routing_key: string; provider: string; name: string; slug: null };

/** A store listing `rows`, each stored with the App ID of its routing key. */
function storeWithRows(
  rows: SourceRow[],
  privateKey = 'pem',
  overrides?: Partial<SourceStore>,
): SourceStore {
  return createMockSourceStore({
    listSources: vi.fn().mockResolvedValue(rows),
    getSourceWithSecrets: vi.fn(async (rk: string) => {
      const r = rows.find((x) => x.routing_key === rk)!;
      return { ...r, config: JSON.stringify({ appId: rk.split(':')[1] }), privateKey } as never;
    }),
    updateSource: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  });
}

function refresh(app: ReturnType<typeof createSourceRoutes>, key = 'github%3A42') {
  return app.request(`/sources/${key}/refresh`, { method: 'POST' });
}

function expectRefreshFailureLogged(status: number): void {
  expect(errorSpy).toHaveBeenCalledWith(
    'Failed to refresh source',
    expect.objectContaining({ routingKey: 'github:42', status }),
  );
}

describe('POST /sources/:routingKey/refresh', () => {
  beforeEach(() => vi.clearAllMocks());

  it('updates name + slug and returns the diff when GitHub reports a change', async () => {
    const sourceStore = storeWithRows([ghRow]);
    const fetchAppIdentity = vi
      .fn()
      .mockResolvedValue({ name: 'New Name', slug: 'new-slug', ...COMPLETE });
    const app = createSourceRoutes({ sourceStore, githubApp: githubApp(fetchAppIdentity) });

    const res = await refresh(app);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      routingKey: 'github:42',
      changed: true,
      oldName: 'Old Name',
      newName: 'New Name',
      oldSlug: 'old-slug',
      newSlug: 'new-slug',
      missingEvents: [],
      missingPermissions: [],
      installationsPendingApproval: [],
    });
    expect(sourceStore.updateSource).toHaveBeenCalledWith('github:42', {
      name: 'New Name',
      slug: 'new-slug',
    });
  });

  // fails-when: the route drops the gap fields or never lists the App's installations.
  it('returns the gap fields for an App lacking issue_comment and an installation pending approval', async () => {
    const sourceStore = storeWithRows([ghRow]);
    const fetchAppIdentity = vi.fn().mockResolvedValue({
      name: 'Old Name',
      slug: 'old-slug',
      events: ['push', 'pull_request', 'check_run', 'check_suite'],
      permissions: COMPLETE.permissions,
    });
    const fetchAppInstallations = vi.fn().mockResolvedValue([
      {
        id: 7,
        account: 'acme',
        accountType: 'Organization',
        permissions: {
          contents: 'read',
          metadata: 'read',
          pull_requests: 'read',
          checks: 'write',
          members: 'read',
        },
      },
    ]);
    const github = githubApp(fetchAppIdentity, fetchAppInstallations);
    const app = createSourceRoutes({ sourceStore, githubApp: github });

    const res = await refresh(app);

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      changed: false,
      missingEvents: ['issue_comment'],
      missingPermissions: [],
      installationsPendingApproval: [
        { installationId: 7, account: 'acme', missingPermissions: ['issues'] },
      ],
    });
    expect(github.createClient).toHaveBeenCalledWith({ appId: '42', privateKey: 'pem' });
    expect(fetchAppInstallations).toHaveBeenCalledWith(appClient);
  });

  it('returns 400 for a non-GitHub source', async () => {
    const sourceStore = createMockSourceStore({
      listSources: vi
        .fn()
        .mockResolvedValue([
          { routing_key: 'generic:x', provider: 'generic', name: 'G', slug: null },
        ]),
    });
    const fetchAppIdentity = vi.fn();
    const app = createSourceRoutes({ sourceStore, githubApp: githubApp(fetchAppIdentity) });

    const res = await refresh(app, 'generic%3Ax');

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      'Source generic:x is not a GitHub source (provider=generic)',
    );
    expect(fetchAppIdentity).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown routing key', async () => {
    const app = createSourceRoutes({
      sourceStore: createMockSourceStore(),
      githubApp: githubApp(vi.fn()),
    });

    const res = await refresh(app, 'github%3A404');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Source not found: github:404' });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // fails-when: the route classifies by message text, so GitHub's "Not Found" reads as a 400.
  // breaks-if-wrong: a missing source still answers 400 (the unknown-routing-key test above).
  it('returns 502 and logs when GitHub answers GET /app with 404', async () => {
    const sourceStore = storeWithRows([ghRow]);
    const fetchAppInstallations = vi.fn().mockResolvedValue([]);
    const app = createSourceRoutes({
      sourceStore,
      githubApp: githubApp(vi.fn().mockRejectedValue(octokitNotFound()), fetchAppInstallations),
    });

    const res = await refresh(app);

    expect(res.status).toBe(502);
    const message =
      'reading the GitHub App (GET /app) failed: Not Found - ' +
      'https://docs.github.com/rest/apps/apps#get-the-authenticated-app';
    // fails-when: the answer names the source twice, or not at all.
    expect(await res.json()).toEqual({ error: `github:42: ${message}` });
    expect(errorSpy).toHaveBeenCalledWith('Failed to refresh source', {
      routingKey: 'github:42',
      status: 502,
      error: message,
    });
    expect(sourceStore.updateSource).not.toHaveBeenCalled();
    expect(fetchAppInstallations).not.toHaveBeenCalled();
  });

  // fails-when: a failed installations listing is answered as a server fault (500) or a client error.
  it('returns 502 and logs when listing the App installations fails', async () => {
    const app = createSourceRoutes({
      sourceStore: storeWithRows([ghRow]),
      githubApp: githubApp(
        vi.fn().mockResolvedValue({ name: 'Old Name', slug: 'old-slug', ...COMPLETE }),
        vi.fn().mockRejectedValue(octokitNotFound()),
      ),
    });

    const res = await refresh(app);

    expect(res.status).toBe(502);
    expectRefreshFailureLogged(502);
  });

  // fails-when: a stored source with no credentials is blamed on GitHub (502) or on the caller (400).
  it('returns 500 and logs when the stored source has no credentials', async () => {
    const sourceStore = storeWithRows([ghRow], 'pem', {
      getSourceWithSecrets: vi.fn().mockResolvedValue(null),
    });
    const app = createSourceRoutes({ sourceStore, githubApp: githubApp(vi.fn()) });

    const res = await refresh(app);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'github:42: the source has no stored credentials to authenticate with GitHub',
    });
    expectRefreshFailureLogged(500);
  });

  // fails-when: the JWT is signed inside the request that is wrapped as a GitHub failure, so a bad key answers 502.
  // breaks-if-wrong: a GitHub refusal still answers 502 (the GET /app 404 test above).
  it('returns 500 and sends no request when the stored private key is malformed', async () => {
    const fetchAppIdentity = vi.fn();
    const app = createSourceRoutes({
      sourceStore: storeWithRows([ghRow], 'not-a-pem'),
      githubApp: {
        createClient: createSignedAppOctokit,
        fetchIdentity: fetchAppIdentity,
        fetchInstallations: vi.fn(),
      },
    });

    const res = await refresh(app);

    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /^github:42: signing the GitHub App JWT with the stored private key failed: /,
    );
    expect(fetchAppIdentity).not.toHaveBeenCalled();
    expectRefreshFailureLogged(500);
  });
});

describe('POST /sources/refresh-all', () => {
  beforeEach(() => vi.clearAllMocks());

  const rowA = { routing_key: 'github:1', provider: 'github', name: 'A', slug: 'a' };
  const rowB = { routing_key: 'github:2', provider: 'github', name: 'B', slug: 'b' };

  function refreshAll(app: ReturnType<typeof createSourceRoutes>) {
    return app.request('/sources/refresh-all', { method: 'POST' });
  }

  it('refreshes every GitHub source and reports per-source errors', async () => {
    const sourceStore = storeWithRows([
      rowA,
      rowB,
      { routing_key: 'generic:x', provider: 'generic', name: 'G', slug: null },
    ]);
    const fetchAppIdentity = vi
      .fn()
      .mockResolvedValueOnce({ name: 'A2', slug: 'a2', ...COMPLETE })
      .mockRejectedValueOnce(new Error('GitHub down'));
    const app = createSourceRoutes({ sourceStore, githubApp: githubApp(fetchAppIdentity) });

    const res = await refreshAll(app);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{ routingKey: string; changed: boolean }>;
      errors: Array<{ routingKey: string }>;
    };
    // Only the two GitHub sources are attempted; generic is excluded.
    expect(fetchAppIdentity).toHaveBeenCalledTimes(2);
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ routingKey: 'github:1', changed: true });
    expect(body.errors).toEqual([
      {
        routingKey: 'github:2',
        error: 'reading the GitHub App (GET /app) failed: GitHub down',
      },
    ]);
  });

  // fails-when: refresh-all drops the gap fields from each result.
  it('carries the gap fields on each result', async () => {
    const app = createSourceRoutes({
      sourceStore: storeWithRows([rowA]),
      githubApp: githubApp(
        vi.fn().mockResolvedValue({ name: 'A', slug: 'a', ...COMPLETE, events: [] }),
      ),
    });

    const res = await refreshAll(app);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: Array<Record<string, unknown>> };
    expect(body.results[0]).toMatchObject({
      routingKey: 'github:1',
      // check_run / check_suite are implied by the App's Checks write grant.
      missingEvents: ['push', 'pull_request', 'issue_comment'],
      missingPermissions: [],
      installationsPendingApproval: [],
    });
  });

  // fails-when: a failed installations listing aborts the whole run instead of one source.
  // breaks-if-wrong: the other sources still refresh, and the failed one's name sync still writes.
  it('reports a failed installations listing as that source error and refreshes the rest', async () => {
    const sourceStore = storeWithRows([rowA, rowB]);
    const fetchAppInstallations = vi
      .fn()
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce([]);
    const app = createSourceRoutes({
      sourceStore,
      githubApp: githubApp(
        vi.fn().mockResolvedValue({ name: 'Renamed', slug: 'renamed', ...COMPLETE }),
        fetchAppInstallations,
      ),
    });

    const res = await refreshAll(app);

    const body = (await res.json()) as {
      results: Array<{ routingKey: string }>;
      errors: Array<{ routingKey: string; error: string }>;
    };
    expect(body.results.map((r) => r.routingKey)).toEqual(['github:2']);
    expect(body.errors).toEqual([
      {
        routingKey: 'github:1',
        error:
          'name and slug synced, but listing the GitHub App installations ' +
          '(GET /app/installations) failed: rate limited',
      },
    ]);
    const renamed = { name: 'Renamed', slug: 'renamed' };
    expect(sourceStore.updateSource).toHaveBeenCalledWith('github:1', renamed);
    expect(sourceStore.updateSource).toHaveBeenCalledWith('github:2', renamed);
  });
});
