import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExecFileOptions } from 'node:child_process';
import type { SecretResolver } from '../../secrets/secret-resolver.js';
import type { UniversalGitConfig } from './config.js';

const execFileMock = vi.hoisted(() =>
  vi.fn(
    (
      _file: string,
      _args: string[],
      _opts: ExecFileOptions,
      cb: (err: Error | null, out?: unknown) => void,
    ) => cb(new Error('fatal: Authentication failed')),
  ),
);

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock('@kici-dev/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kici-dev/shared')>();
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      logged.push([level, ...args]);
  return {
    ...actual,
    createLogger: () => ({
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    }),
  };
});

const { UniversalGitLockFileFetcher } = await import('./lock-file.js');

function fetcher(credentialType: UniversalGitConfig['credentialType']) {
  return new UniversalGitLockFileFetcher({
    orgId: 'org-1',
    sourceId: 'src-1',
    config: {
      preset: 'forgejo',
      gitUrlTemplate: 'https://forge.example.com/{owner}/{name}.git',
      credentialRef: { key: 'pat' },
      credentialType,
      sshHostKeyPolicy: 'accept-new',
    },
    secretResolver: {
      resolveNamedInternal: vi.fn(async () => 'rejected-secret'),
    } as unknown as SecretResolver,
  });
}

function spawnedEnv(): NodeJS.ProcessEnv {
  const opts = execFileMock.mock.calls[0]?.[2];
  expect(opts?.env).toBeDefined();
  return opts!.env!;
}

describe('UniversalGitLockFileFetcher git spawn', () => {
  afterEach(() => {
    execFileMock.mockClear();
    execFileMock.mockImplementation((_file, _args, _opts, cb) =>
      cb(new Error('fatal: Authentication failed')),
    );
    logged.length = 0;
    vi.unstubAllEnvs();
  });

  const SHA = 'a'.repeat(40);
  const secretB64 = Buffer.from('x-access-token:rejected-secret').toString('base64');

  // Clone and sparse-checkout succeed; the SHA fetch and the checkout fail with
  // the argv quoted in the message, as Node's execFile error does.
  function failNetworkAfterClone(): void {
    execFileMock.mockImplementation((file, args, _opts, cb) => {
      if (args.includes('fetch') || args.includes('checkout')) {
        cb(new Error(`Command failed: ${file} ${args.join(' ')}\nfatal: unable to access`));
        return;
      }
      cb(null, { stdout: '', stderr: '' });
    });
  }

  it('passes the Basic header through the env, never the argv, an error or a log line', async () => {
    failNetworkAfterClone();

    const err = await fetcher('pat')
      .fetchLockFile('acme/app', SHA, undefined)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const calls = execFileMock.mock.calls;
    const subcommands = calls.map(([, args]) =>
      args.find((a) => ['clone', 'fetch', 'checkout'].includes(a)),
    );
    expect(subcommands).toEqual(['clone', undefined, undefined, 'fetch', 'checkout']);
    for (const [, args] of calls) {
      // fails-when: the header rides `-c http.extraHeader=...`, readable in /proc/<pid>/cmdline
      expect(args.join(' ')).not.toContain(secretB64);
    }
    for (const index of [0, 3, 4]) {
      const env = calls[index]![2].env!;
      expect(env.GIT_CONFIG_KEY_0).toBe('http.extraHeader');
      expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${secretB64}`);
      expect(env.GIT_CONFIG_COUNT).toBe('1');
    }
    // breaks-if-wrong: the failure still reaches the log and the caller with the git command
    const warn = logged.find(([level]) => level === 'warn');
    expect(JSON.stringify(warn)).toContain('Command failed: git -C');
    expect((err as Error).message).toContain('checkout');
    expect(JSON.stringify(logged)).not.toContain(secretB64);
    expect((err as Error).message).not.toContain(secretB64);
    expect((err as Error).message).not.toContain('rejected-secret');
  });

  it('appends the header after inherited GIT_CONFIG_COUNT entries', async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.quotePath');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'false');

    await expect(fetcher('pat').fetchLockFile('acme/app', 'main', undefined)).rejects.toThrow();

    const env = spawnedEnv();
    // fails-when: the header overwrites index 0 and drops the inherited entry
    expect(env.GIT_CONFIG_KEY_0).toBe('core.quotePath');
    expect(env.GIT_CONFIG_VALUE_0).toBe('false');
    expect(env.GIT_CONFIG_KEY_1).toBe('http.extraHeader');
    expect(env.GIT_CONFIG_VALUE_1).toBe(`Authorization: Basic ${secretB64}`);
    expect(env.GIT_CONFIG_COUNT).toBe('2');
  });

  it('gives an SSH source no Basic header', async () => {
    await expect(fetcher('ssh').fetchLockFile('acme/app', 'main', undefined)).rejects.toThrow();

    expect(spawnedEnv().GIT_CONFIG_COUNT).toBeUndefined();
  });

  it('runs git with every credential prompt disabled', async () => {
    vi.stubEnv('GIT_ASKPASS', '/usr/bin/editor-askpass');
    vi.stubEnv('SSH_ASKPASS', '/usr/bin/ssh-askpass');
    vi.stubEnv('KICI_TEST_INHERITED', 'kept');

    await expect(fetcher('pat').fetchLockFile('acme/app', 'main', undefined)).rejects.toThrow(
      'Authentication failed',
    );

    const env = spawnedEnv();
    // fails-when: the git spawn env lacks GIT_TERMINAL_PROMPT=0, so git prompts on the terminal
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GCM_INTERACTIVE).toBe('never');
    // fails-when: an inherited askpass program runs before the terminal prompt
    expect(env.GIT_ASKPASS).toBeUndefined();
    expect(env.SSH_ASKPASS).toBeUndefined();
    // breaks-if-wrong: git still needs the rest of the process env (PATH, HOME)
    expect(env.KICI_TEST_INHERITED).toBe('kept');
  });

  it('keeps the SSH command beside the prompt guards', async () => {
    await expect(fetcher('ssh').fetchLockFile('acme/app', 'main', undefined)).rejects.toThrow();

    const env = spawnedEnv();
    // breaks-if-wrong: an SSH source authenticates through GIT_SSH_COMMAND
    expect(env.GIT_SSH_COMMAND).toContain('BatchMode=yes');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });
});
