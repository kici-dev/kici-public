/**
 * Universal-git lock file fetcher.
 *
 * Implements `LockFileFetcher` from `@kici-dev/engine` by shallow-cloning the
 * source repo into a temporary directory, scoped to the `^\.kici/` path
 * whitelist via git sparse-checkout. This keeps the payload tiny (tens of
 * KiB for a normal workflows bundle) even when the repo itself is large.
 *
 * Safety caps (all enforced):
 *   - **5 MiB max** for the cloned `.kici/kici.lock.json` file. Rejected
 *     with `LockFileTooLargeError` when exceeded.
 *   - **30 s timeout** on each git invocation. The wall-clock budget for
 *     an entire fetch cycle (all git calls combined) is also 30 s.
 *   - **Path whitelist `^\.kici/`.** Enforced by `sparse-checkout set
 *     --cone .kici` so nothing outside that prefix ever hits disk.
 *
 * Auth:
 *   - HTTPS Basic (PAT / basic-auth): an `http.extraHeader` passed through
 *     `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`, so the secret never
 *     appears in the repo URL, the argv, an exec error or a log line.
 *   - SSH: materialized via `prepareSshAuthSync()` and surfaced through
 *     `GIT_SSH_COMMAND`; tempfiles are always cleaned up in a `finally`.
 *   - Git never asks for a credential: a rejected one fails the command.
 *
 * This fetcher is used at two sites:
 *   - Registration: when a default-branch push arrives for a universal-git
 *     source, the processor calls `fetchLockFile(repoId, sha, credentials)`
 *     to re-read the workflow manifest.
 *   - Global-workflow dispatch: cross-provider globals resolve the lock
 *     file via the registration's provider bundle.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LockFileFetcher, LockFile } from '@kici-dev/engine';
import { createLogger, toErrorMessage } from '@kici-dev/shared';
import { makeTempDir } from '@kici-dev/shared/tmp';
import { resolveSourceCredential } from '../../secrets/source-credentials.js';
import type { SecretResolver } from '../../secrets/secret-resolver.js';
import type { ClusterSettingsReader } from '../../cluster/cluster-settings-reader.js';
import type { UniversalGitConfig } from './config.js';
import { UniversalGitRepoUrlBuilder } from './repo-url.js';
import { prepareSshAuthSync } from './ssh-auth.js';
import { parseLockDocument } from '../../lockfile-validate.js';

const execFileP = promisify(execFile);
const logger = createLogger({ prefix: 'universal-git:lock-file' });

/** Max lock file size in bytes (5 MiB). */
const LOCK_FILE_MAX_BYTES = 5 * 1024 * 1024;

/** Per-git-invocation timeout in milliseconds (30 s). */
const GIT_COMMAND_TIMEOUT_MS = 30_000;

/** Path under the repo root that the lock file sits at. */
const LOCK_FILE_PATH_IN_REPO = '.kici/kici.lock.json';

/** Sparse-checkout cone root. Enforces the `^\.kici/` whitelist. */
const SPARSE_PATH = '.kici';

/**
 * Typed error for the 5 MiB cap. Callers can differentiate this from
 * generic fetch failures for metrics / logging.
 */
export class LockFileTooLargeError extends Error {
  constructor(
    public readonly repoIdentifier: string,
    public readonly sizeBytes: number,
    public readonly limitBytes: number = LOCK_FILE_MAX_BYTES,
  ) {
    super(`Lock file for ${repoIdentifier} exceeded size cap: ${sizeBytes} > ${limitBytes} bytes`);
    this.name = 'LockFileTooLargeError';
  }
}

/**
 * Bound to a single source (orgId + sourceId + config). The orchestrator
 * constructs one per registered universal-git source.
 */
export class UniversalGitLockFileFetcher implements LockFileFetcher {
  readonly provider = 'generic' as const;

  private readonly repoUrlBuilder: UniversalGitRepoUrlBuilder;

  constructor(
    private readonly params: {
      orgId: string;
      sourceId: string;
      config: UniversalGitConfig;
      secretResolver: SecretResolver;
      /** Fleet-wide settings reader; overrides the lock-file cap per fetch. */
      clusterSettings?: ClusterSettingsReader;
      /** Cluster default cap (bytes) when no cluster_settings override is set. */
      lockFileMaxBytes?: number;
    },
  ) {
    this.repoUrlBuilder = new UniversalGitRepoUrlBuilder(params.config.gitUrlTemplate);
  }

  /**
   * Shallow-clone the source repo at `ref` into a private tempdir, read
   * `.kici/kici.lock.json`, and tear down.
   *
   * @returns The parsed `LockFile` on success, or `null` when the path
   * doesn't exist in the repo (i.e. user hasn't added a lock file yet).
   * Throws on any other failure — caller catches + emits
   * `kici_universal_git_registration_errors_total{reason}`.
   */
  async fetchLockFile(
    repoIdentifier: string,
    ref: string,
    _credentials: unknown,
  ): Promise<LockFile | null> {
    const deadline = Date.now() + GIT_COMMAND_TIMEOUT_MS;

    const cloneUrl = this.repoUrlBuilder.buildCloneUrl(repoIdentifier);
    // Detect commit SHAs (40 lowercase hex chars). `git clone --branch` only
    // accepts branch/tag names; passing a SHA fails with "Remote branch ...
    // not found". For SHAs we clone the default branch, then fetch + check
    // out the specific commit (works for any ref reachable from the default
    // branch tip, which covers every default-branch-push case).
    const isCommitSha = !!ref && /^[0-9a-f]{40}$/i.test(ref);
    const resolvedRef = ref && ref !== 'HEAD' ? ref : undefined;
    const branchHint = resolvedRef && !isCommitSha ? resolvedRef : undefined;
    const checkoutTarget = resolvedRef;

    // Resolve auth material up front so we fail fast on secret lookup.
    const authResult = await resolveSourceCredential(
      this.params.secretResolver,
      this.params.orgId,
      this.params.sourceId,
      this.params.config.credentialRef,
    );
    if (!authResult.ok) {
      throw new Error(
        `Universal-git credential resolution failed: ${authResult.reason} (${authResult.message})`,
      );
    }

    const { path: tempDir, cleanup: cleanupTempDir } = await makeTempDir('ugit-lockfetch');
    let sshCleanup: (() => void) | undefined;
    const auth: GitAuthEnv = {};

    try {
      if (this.params.config.credentialType === 'ssh') {
        const ssh = prepareSshAuthSync({
          privateKey: authResult.value,
          policy: this.params.config.sshHostKeyPolicy,
          knownHostsPem: this.params.config.sshKnownHostsPem,
        });
        sshCleanup = ssh.cleanup;
        auth.gitSshCommand = ssh.gitSshCommand;
      } else {
        const basicUser = resolveBasicUser(this.params.config) ?? 'x-access-token';
        auth.extraHeader = `Authorization: Basic ${Buffer.from(
          `${basicUser}:${authResult.value}`,
        ).toString('base64')}`;
      }

      // 1) `git clone --filter=blob:none --depth=1 --no-checkout <url> <dir>`
      //    — no blobs, single commit, empty worktree. The subsequent
      //    sparse-checkout call narrows the tree before we populate blobs.
      const cloneArgs: string[] = ['clone'];
      cloneArgs.push('--filter=blob:none', '--depth=1', '--no-checkout', '--single-branch');
      if (branchHint) {
        cloneArgs.push('--branch', branchHint);
      }
      cloneArgs.push(cloneUrl, tempDir);

      await runGit(cloneArgs, { auth, deadline });

      // 2) `git sparse-checkout init --cone`
      // 3) `git sparse-checkout set .kici`
      await runGit(['-C', tempDir, 'sparse-checkout', 'init', '--cone'], { deadline });
      await runGit(['-C', tempDir, 'sparse-checkout', 'set', SPARSE_PATH], { deadline });

      // 3b) When `ref` is a commit SHA we couldn't pass it as `--branch`, so
      //     fetch it explicitly. Forgejo / Gitea / GitLab / GitHub all enable
      //     `uploadpack.allowReachableSHA1InWant` by default, which permits
      //     fetching any commit reachable from a ref tip. For default-branch
      //     pushes the SHA is by definition reachable; for older SHAs the
      //     fetch falls back to the cloned default-branch HEAD if it 404s.
      if (isCommitSha && checkoutTarget) {
        try {
          await runGit(['-C', tempDir, 'fetch', '--depth=1', 'origin', checkoutTarget], {
            auth,
            deadline,
          });
        } catch (err) {
          logger.warn('Universal-git SHA fetch failed; falling back to default-branch HEAD', {
            repoIdentifier,
            ref: checkoutTarget,
            error: toErrorMessage(err),
          });
        }
      }

      // 4) `git checkout <ref>` (or default) — now populates blobs in
      //    `.kici/**` only.
      const checkoutArgs = ['-C', tempDir, 'checkout'];
      if (checkoutTarget) checkoutArgs.push(checkoutTarget);
      await runGit(checkoutArgs, { auth, deadline });

      const lockPath = join(tempDir, LOCK_FILE_PATH_IN_REPO);
      let fileInfo;
      try {
        fileInfo = await stat(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          logger.info('Universal-git lock file not present in repo', {
            repoIdentifier,
            ref: resolvedRef ?? 'HEAD',
          });
          return null;
        }
        throw err;
      }

      const maxBytes =
        (await this.params.clusterSettings?.getNumber(
          'lock_file_max_bytes',
          this.params.lockFileMaxBytes ?? LOCK_FILE_MAX_BYTES,
        )) ??
        this.params.lockFileMaxBytes ??
        LOCK_FILE_MAX_BYTES;
      if (fileInfo.size > maxBytes) {
        throw new LockFileTooLargeError(repoIdentifier, fileInfo.size, maxBytes);
      }

      const raw = await readFile(lockPath, 'utf-8');
      return parseLockDocument(raw, repoIdentifier, resolvedRef ?? 'HEAD');
    } finally {
      try {
        await cleanupTempDir();
      } catch (err) {
        logger.warn('Failed to remove universal-git lock-file tempdir', {
          tempDir,
          error: toErrorMessage(err),
        });
      }
      if (sshCleanup) sshCleanup();
    }
  }
}

/**
 * Run a single git invocation with a shared wall-clock deadline. If the
 * remaining budget is below 1 s the call is rejected immediately so we
 * don't burn the remainder on a command that can't possibly complete.
 */
async function runGit(
  args: string[],
  opts: { deadline: number; auth?: GitAuthEnv },
): Promise<void> {
  const remaining = opts.deadline - Date.now();
  if (remaining < 1_000) {
    throw new Error('Universal-git lock-file fetch exceeded overall deadline');
  }
  const timeout = Math.min(remaining, GIT_COMMAND_TIMEOUT_MS);
  await execFileP('git', args, { timeout, env: nonInteractiveGitEnv(opts.auth) });
}

/** The source credential, as git reads it from the environment. */
interface GitAuthEnv {
  gitSshCommand?: string;
  extraHeader?: string;
}

/**
 * Git must fail on a rejected source credential, not ask for another one. In a
 * foreground process git prompts on the terminal, and the prompt waits until
 * the command timeout. An askpass program from the session runs before that
 * prompt, and a credential manager can open its own dialog.
 *
 * The Basic header goes after any inherited `GIT_CONFIG_COUNT` entries, never
 * into a `-c` flag: any local user can read the argv in `/proc/<pid>/cmdline`,
 * and an exec error quotes it.
 */
function nonInteractiveGitEnv(auth: GitAuthEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  if (auth?.gitSshCommand) env.GIT_SSH_COMMAND = auth.gitSshCommand;
  if (auth?.extraHeader) {
    const index = Number(env.GIT_CONFIG_COUNT ?? 0);
    env[`GIT_CONFIG_KEY_${index}`] = 'http.extraHeader';
    env[`GIT_CONFIG_VALUE_${index}`] = auth.extraHeader;
    env.GIT_CONFIG_COUNT = String(index + 1);
  }
  return env;
}

/**
 * Duplicate of `clone-token.ts#resolveBasicUser` for the lock-file fetcher —
 * kept separate because the clone-token variant is exported from an async
 * provider surface, and the lock-file fetcher is synchronous / internal.
 */
function resolveBasicUser(config: UniversalGitConfig): string | undefined {
  if (config.credentialType === 'ssh') return undefined;
  if (config.credentialUser) return config.credentialUser;
  if (config.credentialType === 'pat') return 'x-access-token';
  return 'git';
}
