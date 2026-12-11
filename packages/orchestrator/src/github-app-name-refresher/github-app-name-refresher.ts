/**
 * Daily refresh of every GitHub source's display name + slug from GitHub.
 *
 * GitHub is the source of truth for a GitHub-App source's display name and
 * slug. They are captured at creation, but an operator can rename the App in
 * the GitHub UI afterwards — this periodic task re-fetches `GET /app` for each
 * GitHub source and, when the name or slug drifted, writes the new values to
 * the `sources` row. The `sources_change` DB trigger then fans the change out
 * (SourceManager reload → `platformClient.updateSources()` → re-register), so
 * the Platform `webhook_sources` row and the dashboard Sources tab pick up the
 * new name/slug without any extra plumbing here.
 *
 * The same pass checks each App against the events and permissions KiCI needs
 * (`GITHUB_APP_REQUIREMENTS`) and the permissions each installation has
 * accepted, and logs one warning per App with gaps. A gap never blocks the name
 * and slug sync.
 *
 * Lifecycle mirrors `StaleRunDetector`: `start()` runs an immediate refresh
 * (so a rename made while the orchestrator was down propagates on next boot)
 * then a `setInterval`; `stop()` clears it. Per-source errors are logged and
 * never abort the loop.
 */

import { createLogger, toErrorMessage } from '@kici-dev/shared';
import { SourceProvider } from '@kici-dev/engine';
import {
  findGithubAppRequirementGaps,
  hasRequirementGaps,
  type GithubAppClient,
  type GithubAppIdentity,
  type GithubAppInstallationGrant,
  type GithubAppRequirementGaps,
} from '../providers/github/manifest.js';
import type { GitHubAppConfig } from '../providers/github/auth.js';
import { githubAppConfigOf } from '../sources/github-source-config.js';

const logger = createLogger({ prefix: 'github-app-name-refresher' });

/** A source row as returned by listSources() — the slice this module needs. */
export type SourceIdentityRow = {
  routing_key: string;
  provider: string;
  name: string;
  slug: string | null;
};

/** The slice of {@link SourceStore} this module needs. */
export interface RefreshableSourceStore {
  listSources(): Promise<SourceIdentityRow[]>;
  getSourceWithSecrets(routingKey: string): Promise<{
    provider: string;
    // The `sources.config` column is jsonb, so the driver hands it back as an
    // already-parsed object on read; only the write path stringifies it. Type it
    // as either so the parse below stays honest.
    config: string | Record<string, unknown>;
    /** The GitHub Enterprise Server web URL; NULL for github.com. */
    github_url: string | null;
    privateKey: string;
  } | null>;
  updateSource(
    routingKey: string,
    updates: { name?: string; slug?: string | null },
  ): Promise<unknown>;
}

/** The GitHub App calls a refresh makes. */
export interface GithubAppApi {
  /**
   * Build a client authenticated as the App, signing its JWT up front. Matches
   * `createSignedAppOctokit`. A malformed key fails here, before any request.
   */
  createClient: (creds: GitHubAppConfig) => Promise<GithubAppClient>;
  /** Fetch the App's authoritative identity. Matches `fetchGithubAppIdentity`. */
  fetchIdentity: (client: GithubAppClient) => Promise<GithubAppIdentity>;
  /** List the App's installations. Matches `listGithubAppInstallations`. */
  fetchInstallations: (client: GithubAppClient) => Promise<GithubAppInstallationGrant[]>;
}

/** Outcome of a single source refresh: the name and slug sync plus the requirement gaps. */
export interface RefreshResult extends GithubAppRequirementGaps {
  routingKey: string;
  changed: boolean;
  oldName: string;
  newName: string;
  oldSlug: string | null;
  newSlug: string;
}

/** No source row carries the routing key the refresh names. */
export class SourceNotFoundError extends Error {
  constructor(routingKey: string) {
    super(`Source not found: ${routingKey}`);
    this.name = 'SourceNotFoundError';
  }
}

/** The refresh names a source whose provider is not GitHub. */
export class NotGithubSourceError extends Error {
  constructor(routingKey: string, provider: string) {
    super(
      `Source ${routingKey} is not a GitHub source (provider=${provider}); ` +
        'name/slug sync only applies to GitHub App sources.',
    );
    this.name = 'NotGithubSourceError';
  }
}

/**
 * A request to GitHub on behalf of the App failed: GitHub answered with an
 * error (a deleted App, a wrong App id, a refused key) or could not be reached.
 */
export class GithubAppRequestError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = 'GithubAppRequestError';
  }
}

/**
 * Refresh one already-resolved GitHub source's identity from GitHub and persist
 * it when the name or slug drifted, then compare the App and its installations
 * with the required events and permissions. The caller supplies the row it
 * already holds, so this never lists the sources table. Throws
 * {@link NotGithubSourceError} for a non-GitHub row, {@link GithubAppRequestError}
 * when a GitHub request fails, and a plain error for missing credentials or a key
 * that cannot sign the App JWT. A failed installations listing throws after the
 * name and slug sync has been written, so the sync never waits on the gap check.
 * Apart from the two typed source errors, the messages leave out the routing key:
 * each caller names the source once.
 */
export async function refreshResolvedGithubSource(
  sourceStore: Pick<RefreshableSourceStore, 'getSourceWithSecrets' | 'updateSource'>,
  row: SourceIdentityRow,
  github: GithubAppApi,
): Promise<RefreshResult> {
  if (row.provider !== SourceProvider.enum.github) {
    throw new NotGithubSourceError(row.routing_key, row.provider);
  }

  const withSecrets = await sourceStore.getSourceWithSecrets(row.routing_key);
  if (!withSecrets) {
    throw new Error('the source has no stored credentials to authenticate with GitHub');
  }
  // The App's own server answers for it: a GitHub Enterprise Server App is read there.
  const creds = githubAppConfigOf({ ...withSecrets, routing_key: row.routing_key });
  const client = await github.createClient(creds).catch((err: unknown) => {
    throw new Error(
      `signing the GitHub App JWT with the stored private key failed: ${toErrorMessage(err)}`,
      { cause: err },
    );
  });
  let identity: GithubAppIdentity;
  try {
    identity = await github.fetchIdentity(client);
  } catch (err) {
    throw new GithubAppRequestError(
      `reading the GitHub App (GET /app) failed: ${toErrorMessage(err)}`,
      { cause: err },
    );
  }

  const changed = identity.name !== row.name || identity.slug !== row.slug;
  if (changed) {
    await sourceStore.updateSource(row.routing_key, { name: identity.name, slug: identity.slug });
  }

  // A gap never blocks the name and slug sync above; it is reported beside it.
  let installations: GithubAppInstallationGrant[];
  try {
    installations = await github.fetchInstallations(client);
  } catch (err) {
    throw new GithubAppRequestError(
      'name and slug synced, but listing the GitHub App installations ' +
        `(GET /app/installations) failed: ${toErrorMessage(err)}`,
      { cause: err },
    );
  }
  const gaps = findGithubAppRequirementGaps(identity, installations);

  return {
    routingKey: row.routing_key,
    changed,
    oldName: row.name,
    newName: identity.name,
    oldSlug: row.slug,
    newSlug: identity.slug,
    ...gaps,
  };
}

/**
 * Re-fetch one GitHub source's identity from GitHub and persist it when the
 * name or slug drifted, and report requirement gaps. Resolves the row by routing
 * key (one sources read) then delegates. Shared by `kici-admin source refresh`. Throws
 * {@link SourceNotFoundError} for a missing routing key, and what
 * {@link refreshResolvedGithubSource} throws otherwise.
 */
export async function refreshGithubSourceIdentity(
  sourceStore: RefreshableSourceStore,
  routingKey: string,
  github: GithubAppApi,
): Promise<RefreshResult> {
  const all = await sourceStore.listSources();
  const row = all.find((s) => s.routing_key === routingKey);
  if (!row) {
    throw new SourceNotFoundError(routingKey);
  }
  return refreshResolvedGithubSource(sourceStore, row, github);
}

export interface GithubAppNameRefresherDeps {
  sourceStore: RefreshableSourceStore;
  github: GithubAppApi;
  /** Refresh cadence in ms. Default cluster value: 24h (`config.githubAppNameRefreshIntervalMs`). */
  scanIntervalMs: number;
}

export class GithubAppNameRefresher {
  private readonly sourceStore: RefreshableSourceStore;
  private readonly github: GithubAppApi;
  private readonly scanIntervalMs: number;
  private interval: ReturnType<typeof setInterval> | null = null;

  constructor(deps: GithubAppNameRefresherDeps) {
    this.sourceStore = deps.sourceStore;
    this.github = deps.github;
    this.scanIntervalMs = deps.scanIntervalMs;
  }

  /** Immediate refresh then periodic scans. */
  async start(): Promise<void> {
    await this.refresh();
    this.interval = setInterval(() => {
      this.refresh().catch((err) =>
        logger.error('GitHub app name refresh error (interval)', { error: toErrorMessage(err) }),
      );
    }, this.scanIntervalMs);
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  /** Refresh every GitHub source once. Per-source failures are isolated. */
  async refresh(): Promise<void> {
    const sources = await this.sourceStore.listSources();
    const githubSources = sources.filter((s) => s.provider === 'github');
    let updated = 0;
    for (const source of githubSources) {
      try {
        const result = await refreshResolvedGithubSource(this.sourceStore, source, this.github);
        if (result.changed) {
          updated += 1;
          logger.info('Refreshed GitHub source identity', {
            routingKey: result.routingKey,
            oldName: result.oldName,
            newName: result.newName,
            oldSlug: result.oldSlug,
            newSlug: result.newSlug,
          });
        }
        if (hasRequirementGaps(result)) {
          logger.warn('GitHub App lacks events or permissions KiCI needs', {
            routingKey: result.routingKey,
            missingEvents: result.missingEvents,
            missingPermissions: result.missingPermissions,
            installationsPendingApproval: result.installationsPendingApproval.map(
              (i) => i.account || String(i.installationId),
            ),
          });
        }
      } catch (err) {
        logger.warn('Failed to refresh GitHub source identity', {
          routingKey: source.routing_key,
          error: toErrorMessage(err),
        });
      }
    }
    if (githubSources.length > 0) {
      logger.info('GitHub app name refresh complete', {
        scanned: githubSources.length,
        updated,
      });
    }
  }
}
