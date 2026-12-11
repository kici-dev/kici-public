/**
 * GitHub clone token provider and authentication utilities.
 *
 * Implements the CloneTokenProvider interface from @kici-dev/engine for GitHub.
 * Uses GitHub App installation tokens for repository access.
 */

import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import type { CloneTokenProvider } from '@kici-dev/engine';
import { githubOctokitOptions } from './github-host.js';

/**
 * Configuration required for GitHub App authentication.
 */
export interface GitHubAppConfig {
  /** GitHub App ID (numeric string) */
  appId: string;
  /** GitHub App private key (PEM format) */
  privateKey: string;
  /**
   * Web URL of the GitHub Enterprise Server the App lives on. Unset for a
   * github.com App.
   */
  githubUrl?: string;
}

/**
 * Create an Octokit instance authenticated as the GitHub App itself (a JWT
 * signed with the App private key), not as one of its installations.
 *
 * App-level endpoints — `GET /app`, `GET /app/installations`, and the webhook
 * delivery endpoints under `/app/hook/deliveries` — accept only this
 * credential. Installation tokens are rejected there.
 *
 * The client talks to the App's own server (`config.githubUrl`).
 */
export function createAppOctokit(config: GitHubAppConfig): Octokit {
  return new Octokit({
    ...githubOctokitOptions(config.githubUrl),
    authStrategy: createAppAuth,
    auth: { appId: config.appId, privateKey: config.privateKey },
  });
}

/**
 * {@link createAppOctokit}, with the App JWT signed once before any request. A
 * malformed private key fails here as a local error, so a caller can tell it
 * apart from a failed request to GitHub.
 */
export async function createSignedAppOctokit(config: GitHubAppConfig): Promise<Octokit> {
  const octokit = createAppOctokit(config);
  await octokit.auth({ type: 'app' });
  return octokit;
}

/**
 * Credentials for GitHub operations requiring installation-level access.
 */
export interface GitHubCredentials {
  installationId: number;
}

/**
 * Create an Octokit instance authenticated as a GitHub App installation.
 *
 * Uses @octokit/auth-app to handle:
 * - JWT generation for app-level authentication
 * - Installation token creation and automatic refresh
 *
 * Each call creates a new Octokit instance scoped to the specific installation.
 * The auth-app strategy handles token caching internally per Octokit instance.
 * The Octokit passes its own request function to the strategy, so the
 * installation token is minted at the same server the client calls.
 *
 * @param config - GitHub App credentials (appId + privateKey) and its server
 * @param installationId - GitHub App installation ID for the target account/org
 * @returns Octokit instance with auto-refreshing installation tokens
 */
export function createInstallationOctokit(
  config: GitHubAppConfig,
  installationId: number,
): Octokit {
  return new Octokit({
    ...githubOctokitOptions(config.githubUrl),
    authStrategy: createAppAuth,
    auth: {
      appId: config.appId,
      privateKey: config.privateKey,
      installationId,
    },
  });
}

/**
 * GitHub-specific implementation of CloneTokenProvider.
 *
 * Creates short-lived installation access tokens for agent repo clone operations.
 * Uses the GitHub App credentials to generate tokens scoped to a specific installation.
 */
export class GitHubCloneTokenProvider implements CloneTokenProvider {
  readonly provider = 'github' as const;

  constructor(private readonly config: GitHubAppConfig) {}

  getAppConfig(): GitHubAppConfig {
    return this.config;
  }

  /**
   * Create a short-lived installation access token for cloning a repo.
   *
   * @param _repoIdentifier - "owner/repo" format (not used for GitHub token creation)
   * @param credentials - Must be GitHubCredentials with installationId
   * @returns Installation access token string
   */
  async createCloneToken(_repoIdentifier: string, credentials: unknown): Promise<string | null> {
    const { installationId } = credentials as GitHubCredentials;
    const octokit = createInstallationOctokit(this.config, installationId);
    const auth = (await octokit.auth({ type: 'installation' })) as { token: string };
    return auth.token;
  }
}
