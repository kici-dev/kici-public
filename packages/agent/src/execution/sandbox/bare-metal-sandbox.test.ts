import '../../__test-helpers__/shared-mocks.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { JobDispatch } from '@kici-dev/engine';

// BareMetalSandbox.setup() reaches `execSync` through a dynamic
// `import('node:child_process')` to check `bwrap` is on PATH when sandbox=true.
// `vi.hoisted` because `vi.mock` factories hoist above top-level declarations.
const { mockExecSync } = vi.hoisted(() => ({ mockExecSync: vi.fn() }));
vi.mock('node:child_process', () => ({
  fork: vi.fn(),
  spawn: vi.fn(),
  execSync: mockExecSync,
}));

// Mock node:fs/promises for access() checks
vi.mock('node:fs/promises', () => ({
  access: vi.fn().mockResolvedValue(undefined),
}));

// Mock node:fs: existsSync (buildBwrapArgs), realpathSync and statSync (the
// host trust path check). Nothing exists unless a test says so.
vi.mock('node:fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  realpathSync: vi.fn(() => {
    throw new Error('ENOENT');
  }),
  statSync: vi.fn(),
}));

import { BareMetalSandbox } from './bare-metal-sandbox.js';
import { fork, spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync, type Stats } from 'node:fs';
import { access } from 'node:fs/promises';
import type { RunnerToAgentMessage } from './ipc-protocol.js';

function createFakeChild(): ChildProcess & EventEmitter {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  child.send = vi.fn().mockReturnValue(true);
  child.kill = vi.fn().mockReturnValue(true);
  child.killed = false;
  child.pid = 12345;
  child.stderr = new EventEmitter() as ChildProcess['stderr'];
  return child;
}

function createTestDispatch(): JobDispatch {
  return {
    runId: 'run-1',
    jobId: 'job-1',
    repoUrl: 'https://github.com/test/repo.git',
    ref: 'refs/heads/main',
    sha: 'abc123',
    provider: 'github',
    providerContext: { installationId: 1 },
    runsOn: 'linux',
    jobConfig: {
      workflowName: 'ci',
      name: 'build',
      runsOn: 'linux',
      source: { file: '.kici/workflows/ci.ts' },
    },
  } as unknown as JobDispatch;
}

describe('BareMetalSandbox', () => {
  const mockFork = vi.mocked(fork);
  const mockAccess = vi.mocked(access);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Starts a job on a fresh sandbox whose runner is a fake child process. */
  function startJob(opts: { bwrap?: boolean } = {}) {
    const fakeChild = createFakeChild();
    if (opts.bwrap) vi.mocked(spawn).mockReturnValue(fakeChild);
    else mockFork.mockReturnValue(fakeChild);
    const sandbox = new BareMetalSandbox({
      runnerPath: '/opt/kici/runner.js',
      sandbox: opts.bwrap === true,
      env: {},
    });
    const controller = new AbortController();
    const execPromise = sandbox.executeJob({
      dispatch: createTestDispatch(),
      onStepStatus: vi.fn(),
      onLogLine: vi.fn(),
      onEventEmit: vi.fn(),
      onConcurrencyReport: vi.fn(),
      signal: controller.signal,
    });
    return { fakeChild, sandbox, controller, execPromise };
  }

  describe('setup', () => {
    it('validates runner path exists', async () => {
      mockAccess.mockResolvedValue(undefined);

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/workflow-runner.js',
        sandbox: false,
        env: {},
      });

      await sandbox.setup({ workDir: '/workspace', env: {} });

      expect(mockAccess).toHaveBeenCalledWith('/opt/kici/workflow-runner.js');
    });

    it('throws when runner path does not exist', async () => {
      mockAccess.mockRejectedValue(new Error('ENOENT'));

      const sandbox = new BareMetalSandbox({
        runnerPath: '/nonexistent/runner.js',
        sandbox: false,
        env: {},
      });

      await expect(sandbox.setup({ workDir: '/workspace', env: {} })).rejects.toThrow(
        'Workflow runner not found at: /nonexistent/runner.js',
      );
    });

    it('does not probe for bwrap when sandbox=false', async () => {
      mockAccess.mockResolvedValue(undefined);
      mockExecSync.mockClear();

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: false,
        env: {},
      });

      await sandbox.setup({ workDir: '/workspace', env: {} });

      // bwrap discovery must be skipped entirely in the default path.
      expect(mockExecSync).not.toHaveBeenCalled();
    });

    it('probes for bwrap via `which bwrap` when sandbox=true', async () => {
      mockAccess.mockResolvedValue(undefined);
      mockExecSync.mockClear();
      mockExecSync.mockReturnValue(Buffer.from('/usr/bin/bwrap\n'));

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: true,
        env: {},
      });

      await sandbox.setup({ workDir: '/workspace', env: {} });

      expect(mockExecSync).toHaveBeenCalledTimes(1);
      expect(mockExecSync).toHaveBeenCalledWith('which bwrap', expect.any(Object));
    });

    it('throws a clear error when sandbox=true but bwrap is not installed', async () => {
      // macOS and Windows, where bwrap does not exist, fail here. The error names
      // `bwrap` and the fix: install it or disable KICI_SANDBOX.
      mockAccess.mockResolvedValue(undefined);
      mockExecSync.mockClear();
      mockExecSync.mockImplementation(() => {
        throw new Error('Command failed: which bwrap');
      });

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: true,
        env: {},
      });

      await expect(sandbox.setup({ workDir: '/workspace', env: {} })).rejects.toThrow(
        /Bubblewrap \(bwrap\) not found\. Install bubblewrap or set sandbox=false/,
      );
    });
  });

  /**
   * Run one job to completion and return the spawn's bwrap args (bwrap only)
   * and the env the runner child got. `existing` is the one path that exists;
   * a trust path check sees it as a regular file.
   */
  async function runJob(opts: {
    useBwrap: boolean;
    existing: string;
    env?: Record<string, string>;
    hostTrustPaths?: Record<string, string>;
    credentialHelperPath?: string;
  }): Promise<{ args: string[] | undefined; env: Record<string, string> }> {
    vi.mocked(existsSync).mockImplementation((p) => p === opts.existing);
    vi.mocked(realpathSync).mockImplementation(((p: string) => {
      if (p === opts.existing) return p;
      throw new Error('ENOENT');
    }) as typeof realpathSync);
    vi.mocked(statSync).mockReturnValue({
      isFile: () => true,
      isDirectory: () => false,
    } as Stats);
    mockExecSync.mockReturnValue(Buffer.from('/usr/bin/bwrap\n'));
    const fakeChild = createFakeChild();
    vi.mocked(spawn).mockReturnValue(fakeChild);
    mockFork.mockReturnValue(fakeChild);
    const sandbox = new BareMetalSandbox({
      runnerPath: '/opt/kici/runner.js',
      sandbox: opts.useBwrap,
      env: opts.env ?? {},
      ...(opts.hostTrustPaths ? { hostTrustPaths: opts.hostTrustPaths } : {}),
    });
    await sandbox.setup({ workDir: '/workspace', env: {} });
    const execPromise = sandbox.executeJob({
      dispatch: createTestDispatch(),
      ...(opts.credentialHelperPath ? { credentialHelperPath: opts.credentialHelperPath } : {}),
      onStepStatus: vi.fn(),
      onLogLine: vi.fn(),
      onEventEmit: vi.fn(),
      onConcurrencyReport: vi.fn(),
      signal: new AbortController().signal,
    });
    const call = opts.useBwrap ? vi.mocked(spawn).mock.calls[0]! : mockFork.mock.calls[0]!;
    fakeChild.emit('message', {
      type: 'job.complete',
      status: 'success',
      stepResults: [],
    } satisfies RunnerToAgentMessage);
    await execPromise;
    vi.mocked(existsSync).mockReset().mockReturnValue(false);
    return {
      args: opts.useBwrap ? (call[1] as string[]) : undefined,
      env: (call[2] as { env: Record<string, string> }).env,
    };
  }

  describe('executeJob: the git credential directory under bwrap', () => {
    const HELPER = '/tmp/kici-gitcred-job-1/git-credential-kici.cjs';
    const bindOf = (args: string[]): number =>
      args.findIndex((a, i) => a === '--ro-bind' && args[i + 1] === '/tmp/kici-gitcred-job-1');

    const spawnArgs = async (useBwrap: boolean): Promise<string[] | undefined> =>
      (
        await runJob({
          useBwrap,
          existing: '/tmp/kici-gitcred-job-1',
          credentialHelperPath: HELPER,
        })
      ).args;

    // fails-when: the directory is not bound — bwrap's private /tmp then hides
    // the helper, its socket and any SSH key from the runner's git.
    it('binds the directory read-only, after the private /tmp', async () => {
      const args = (await spawnArgs(true))!;
      const bind = bindOf(args);
      expect(bind).toBeGreaterThan(-1);
      // A bind placed before the tmpfs would be hidden by it.
      expect(bind).toBeGreaterThan(args.indexOf('/tmp'));
      expect(args[args.indexOf('/tmp') - 1]).toBe('--tmpfs');
    });

    it('spawns no bwrap without the sandbox', async () => {
      expect(await spawnArgs(false)).toBeUndefined();
      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    });
  });

  describe('executeJob: host TLS trust paths', () => {
    const CA = '/etc/pki/tls/certs/ca-bundle.crt';
    const TARGET = '/run/kici/trust/0/ca-bundle.crt';
    const runWith = (useBwrap: boolean, existing = CA) =>
      runJob({
        useBwrap,
        existing,
        env: { GIT_SSL_CAINFO: CA },
        hostTrustPaths: { GIT_SSL_CAINFO: CA },
      });

    // fails-when: bwrap's private /etc hides a CA bundle outside /etc/ssl, and
    // git in the job cannot read the bundle its setting names.
    it('mounts a host CA path read-only under /run/kici/trust and rewrites the setting', async () => {
      const { args, env } = await runWith(true);
      const at = args!.findIndex((a, i) => a === '--ro-bind' && args![i + 1] === CA);
      expect(args![at + 2]).toBe(TARGET);
      expect(env.GIT_SSL_CAINFO).toBe(TARGET);
    });

    // fails-when: the setting reaches the job naming a path bwrap does not
    // mount (the sanitizer would re-add the host value).
    it('drops the setting under bwrap when the host path is unusable', async () => {
      vi.stubEnv('GIT_SSL_CAINFO', CA);
      try {
        const { args, env } = await runWith(true, '/elsewhere');
        expect(env.GIT_SSL_CAINFO).toBeUndefined();
        expect(args!.includes(CA)).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    // breaks-if-wrong: a host job sees the host filesystem, so it keeps the
    // plain pass-through.
    it('passes the setting through unchanged without bwrap', async () => {
      const { env } = await runWith(false);
      expect(env.GIT_SSL_CAINFO).toBe(CA);
      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    });
  });

  describe('executeJob', () => {
    it('passes sanitized env to child process (KICI_* excluded)', async () => {
      const originalEnv = process.env;
      process.env = {
        ...originalEnv,
        PATH: '/usr/bin',
        HOME: '/home/agent',
        KICI_ORCHESTRATOR_URL: 'ws://orch:8080',
        KICI_AGENT_ID: 'agent-1',
        DATABASE_URL: 'postgres://localhost/kici',
      };

      const fakeChild = createFakeChild();
      mockFork.mockReturnValue(fakeChild);

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: false,
        env: {}, // base env (pre-sanitized user vars go here)
      });

      const controller = new AbortController();
      const execPromise = sandbox.executeJob({
        dispatch: createTestDispatch(),
        onStepStatus: vi.fn(),
        onLogLine: vi.fn(),
        onEventEmit: vi.fn(),
        onConcurrencyReport: vi.fn(),
        signal: controller.signal,
      });

      expect(mockFork).toHaveBeenCalledTimes(1);
      const forkCall = mockFork.mock.calls[0]!;
      const envPassed = forkCall[2]?.env as Record<string, string>;

      expect(envPassed).toHaveProperty('PATH');
      expect(envPassed).toHaveProperty('HOME');

      expect(envPassed).not.toHaveProperty('KICI_ORCHESTRATOR_URL');
      expect(envPassed).not.toHaveProperty('KICI_AGENT_ID');
      expect(envPassed).not.toHaveProperty('DATABASE_URL');

      fakeChild.emit('message', {
        type: 'job.complete',
        status: 'success',
        stepResults: [],
      } satisfies RunnerToAgentMessage);

      await execPromise;

      process.env = originalEnv;
    });

    it('dispatches IPC messages to callbacks', async () => {
      const fakeChild = createFakeChild();
      mockFork.mockReturnValue(fakeChild);

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: false,
        env: {},
      });

      const onStepStatus = vi.fn();
      const onLogLine = vi.fn();
      const controller = new AbortController();

      const execPromise = sandbox.executeJob({
        dispatch: createTestDispatch(),
        onStepStatus,
        onLogLine,
        onEventEmit: vi.fn(),
        onConcurrencyReport: vi.fn(),
        signal: controller.signal,
      });

      fakeChild.emit('message', { type: 'ready' } satisfies RunnerToAgentMessage);

      fakeChild.emit('message', {
        type: 'step.start',
        stepIndex: 0,
        stepName: 'Install deps',
      } satisfies RunnerToAgentMessage);

      expect(onStepStatus).toHaveBeenCalledWith(0, 'Install deps', 'running');

      fakeChild.emit('message', {
        type: 'log.line',
        stepIndex: 0,
        line: 'npm install done',
      } satisfies RunnerToAgentMessage);

      expect(onLogLine).toHaveBeenCalledWith(0, 'npm install done', undefined);

      fakeChild.emit('message', {
        type: 'step.complete',
        stepIndex: 0,
        status: 'success',
        durationMs: 5000,
      } satisfies RunnerToAgentMessage);

      expect(onStepStatus).toHaveBeenCalledWith(0, 'Install deps', 'success', {
        durationMs: 5000,
      });

      fakeChild.emit('message', {
        type: 'job.complete',
        status: 'success',
        stepResults: [{ name: 'Install deps', stepIndex: 0, status: 'success', durationMs: 5000 }],
      } satisfies RunnerToAgentMessage);

      const result = await execPromise;
      expect(result.status).toBe('success');
      expect(result.stepResults).toHaveLength(1);
      expect(result.stepResults[0]!.name).toBe('Install deps');
    });

    it('sends execute message after ready', async () => {
      const { fakeChild, execPromise } = startJob();

      fakeChild.emit('message', { type: 'ready' } satisfies RunnerToAgentMessage);

      expect(fakeChild.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'execute' }));

      fakeChild.emit('message', {
        type: 'job.complete',
        status: 'success',
        stepResults: [],
      } satisfies RunnerToAgentMessage);

      await execPromise;
    });

    it('handles child process crash (exit without job.complete)', async () => {
      const fakeChild = createFakeChild();
      mockFork.mockReturnValue(fakeChild);

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: false,
        env: {},
      });

      const onLogLine = vi.fn();
      const controller = new AbortController();
      const execPromise = sandbox.executeJob({
        dispatch: createTestDispatch(),
        onStepStatus: vi.fn(),
        onLogLine,
        onEventEmit: vi.fn(),
        onConcurrencyReport: vi.fn(),
        signal: controller.signal,
      });

      // Simulate crash (exit without job.complete)
      fakeChild.emit('exit', 1, null);

      const result = await execPromise;
      expect(result.status).toBe('failed');
      expect(result.stepResults).toEqual([]);

      expect(onLogLine).toHaveBeenCalledWith(-1, expect.stringContaining('[sandbox]'));
    });
  });

  describe('abort', () => {
    it('sends abort IPC message and SIGTERM immediately on graceful cancel', async () => {
      const { fakeChild, controller, execPromise } = startJob();

      // Trigger abort via AbortController (delegates to graceful cancel)
      controller.abort();

      expect(fakeChild.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'abort', force: false }),
      );

      // SIGTERM sent immediately (graceful cancel behavior)
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM');

      // Advance past grace period (30s default) to trigger SIGKILL
      vi.advanceTimersByTime(30_100);
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');

      fakeChild.emit('exit', null, 'SIGKILL');

      const result = await execPromise;
      expect(result.status).toBe('cancelled');
    });

    it('keeps the grace period when the abort signal and abort() both cancel', async () => {
      const { fakeChild, sandbox, controller, execPromise } = startJob();

      // The job runner's graceful cancel, in its order.
      controller.abort();
      void sandbox.abort({ force: false });

      // fails-when: the second graceful cancel escalates to SIGKILL at once,
      // killing the runner before its onCancel and cleanup hooks run.
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM');
      expect(fakeChild.kill).not.toHaveBeenCalledWith('SIGKILL');
      vi.advanceTimersByTime(29_000);
      expect(fakeChild.kill).not.toHaveBeenCalledWith('SIGKILL');

      fakeChild.emit('message', { type: 'job.complete', status: 'cancelled', stepResults: [] });
      fakeChild.emit('exit', 0, null);
      expect((await execPromise).status).toBe('cancelled');
    });

    it('still sends SIGKILL when the grace period of a repeated graceful cancel expires', async () => {
      const { fakeChild, sandbox, controller, execPromise } = startJob();

      controller.abort();
      const aborted = sandbox.abort({ force: false });
      vi.advanceTimersByTime(29_900);
      expect(fakeChild.kill).not.toHaveBeenCalledWith('SIGKILL');

      // fails-when: the repeated graceful cancel drops the grace timer, so a
      // runner whose hooks hang is never killed.
      vi.advanceTimersByTime(200);
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');

      fakeChild.emit('exit', null, 'SIGKILL');
      await aborted;
      expect((await execPromise).status).toBe('cancelled');
    });

    it('sends SIGKILL at once on a force abort', async () => {
      const { fakeChild, sandbox, execPromise } = startJob();

      // fails-when: the sandbox drops the force flag, so the abort is graceful:
      // SIGTERM and a grace period in which the cancel hooks run.
      const aborted = sandbox.abort({ force: true });

      expect(fakeChild.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'abort', force: true }),
      );
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(fakeChild.kill).not.toHaveBeenCalledWith('SIGTERM');

      fakeChild.emit('exit', null, 'SIGKILL');
      await aborted;
      expect((await execPromise).status).toBe('cancelled');
    });

    it('under bwrap, a graceful abort sends the IPC abort and no SIGTERM to bwrap', async () => {
      const { fakeChild, sandbox, execPromise } = startJob({ bwrap: true });

      const aborted = sandbox.abort({ force: false });
      expect(fakeChild.send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'abort', force: false }),
      );
      // fails-when: SIGTERM reaches the bwrap process, which dies and SIGKILLs
      // the runner (--die-with-parent) before its cancel hooks run.
      expect(fakeChild.kill).not.toHaveBeenCalled();

      fakeChild.emit('message', { type: 'job.complete', status: 'cancelled', stepResults: [] });
      fakeChild.emit('exit', 0, null);
      await aborted;
      expect((await execPromise).status).toBe('cancelled');
    });

    it('sends SIGKILL at once on a force abort under bwrap', async () => {
      const { fakeChild, sandbox, execPromise } = startJob({ bwrap: true });

      // breaks-if-wrong: dropping SIGTERM under bwrap must not stop a force kill.
      const aborted = sandbox.abort({ force: true });
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');

      fakeChild.emit('exit', null, 'SIGKILL');
      await aborted;
      expect((await execPromise).status).toBe('cancelled');
    });
  });

  describe('teardown', () => {
    it('kills child process if still running', async () => {
      const fakeChild = createFakeChild();
      mockFork.mockReturnValue(fakeChild);

      const sandbox = new BareMetalSandbox({
        runnerPath: '/opt/kici/runner.js',
        sandbox: false,
        env: {},
      });

      const controller = new AbortController();
      sandbox.executeJob({
        dispatch: createTestDispatch(),
        onStepStatus: vi.fn(),
        onLogLine: vi.fn(),
        onEventEmit: vi.fn(),
        onConcurrencyReport: vi.fn(),
        signal: controller.signal,
      });

      await sandbox.teardown();

      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');
    });
  });
});
