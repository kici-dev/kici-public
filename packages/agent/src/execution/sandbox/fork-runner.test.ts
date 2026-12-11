import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { JobDispatch } from '@kici-dev/engine';
import type { JobExecutionOptions } from './types.js';
import type { RunnerToAgentMessage, AgentToRunnerMessage } from './ipc-protocol.js';
import { DepRestoreOutcome, type DepRestoreReport } from '../dep-restore-report.js';

// fork-runner uses fork/spawn internally, so child_process is mocked at module level.

/** A mock ChildProcess that supports IPC message passing. */
function createMockChild(): ChildProcess &
  EventEmitter & {
    sentMessages: AgentToRunnerMessage[];
    simulateIpc: (msg: RunnerToAgentMessage) => void;
    simulateExit: (code: number | null, signal: string | null) => void;
  } {
  const emitter = new EventEmitter();
  const sentMessages: AgentToRunnerMessage[] = [];

  const child = Object.assign(emitter, {
    pid: 12345,
    killed: false,
    connected: true,
    exitCode: null as number | null,
    signalCode: null as string | null,
    spawnargs: [],
    spawnfile: '',
    stdin: null as unknown as Writable,
    stdout: new EventEmitter() as unknown as Readable,
    stderr: new EventEmitter() as unknown as Readable,
    stdio: [null, null, null, null] as any,
    channel: {} as any,
    sentMessages,
    send: vi.fn((msg: AgentToRunnerMessage, _?: any, cb?: (err: Error | null) => void) => {
      sentMessages.push(msg);
      if (typeof cb === 'function') cb(null);
      return true;
    }),
    kill: vi.fn((_signal?: string) => {
      (child as any).killed = true;
      return true;
    }),
    disconnect: vi.fn(),
    unref: vi.fn(),
    ref: vi.fn(),
    [Symbol.dispose]: vi.fn(),
    simulateIpc: (msg: RunnerToAgentMessage) => {
      emitter.emit('message', msg);
    },
    simulateExit: (code: number | null, signal: string | null) => {
      (child as any).exitCode = code;
      (child as any).signalCode = signal;
      emitter.emit('exit', code, signal);
    },
  }) as any;

  return child;
}

function createMockExecOptions(overrides: Partial<JobExecutionOptions> = {}): JobExecutionOptions {
  const abortController = new AbortController();
  return {
    dispatch: {
      runId: 'run-1',
      jobId: 'job-1',
      repoUrl: 'https://github.com/test/repo',
      ref: 'refs/heads/main',
      sha: 'abc123',
      jobConfig: {
        name: 'test-job',
        workflowName: 'ci',
        runsOn: 'linux',
      },
    } as unknown as JobDispatch,
    onStepStatus: vi.fn(),
    onLogLine: vi.fn(),
    signal: abortController.signal,
    ...overrides,
  };
}

// --- State machine tests ---

describe('fork-runner cancel state machine', () => {
  let mockChild: ReturnType<typeof createMockChild>;
  let mockFork: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    mockChild = createMockChild();
    mockFork = vi.fn().mockReturnValue(mockChild);
    vi.doMock('node:child_process', () => ({
      fork: mockFork,
      spawn: mockFork,
    }));
    vi.doMock('node:fs', () => ({
      existsSync: vi.fn().mockReturnValue(false),
    }));
    vi.doMock('./env-sanitizer.js', () => ({
      buildSanitizedEnv: vi.fn().mockReturnValue({}),
    }));
    vi.doMock('./secret-encryption.js', () => ({
      encryptSecretOutputs: vi.fn().mockReturnValue(undefined),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function importForkRunner() {
    return await import('./fork-runner.js');
  }

  it('pins TMPDIR=/tmp for the bwrap-sandboxed child (tmpfs /tmp would orphan a host TMPDIR)', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {}, useBwrap: true }, execOpts);

    // bwrap path spawns via the mocked spawn (same vi.fn as fork).
    expect(mockFork).toHaveBeenCalled();
    const spawnOpts = mockFork.mock.calls[0][2] as { env: Record<string, string> };
    expect(spawnOpts.env.TMPDIR).toBe('/tmp');
  });

  it('does NOT force TMPDIR when not using bwrap (host /tmp is inherited as-is)', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    expect(mockFork).toHaveBeenCalled();
    const forkOpts = mockFork.mock.calls[0][2] as { env: Record<string, string> };
    expect(forkOpts.env.TMPDIR).toBeUndefined();
  });

  it('starts in running state and transitions to cancelling on graceful cancel', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);

    const abortMsg = mockChild.sentMessages.find((m) => m.type === 'abort') as any;
    expect(abortMsg).toBeDefined();
    expect(abortMsg.force).toBe(false);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');

    // job.complete from workflow-runner.
    mockChild.simulateIpc({
      type: 'job.complete',
      status: 'failed',
      stepResults: [],
    });
    await handle.result;
  });

  it('transitions to force_killing on second cancel (force=true while cancelling)', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);
    mockChild.kill.mockClear();
    mockChild.sentMessages.length = 0;

    // Force, while cancelling.
    handle.cancel(true);

    const forceAbortMsg = mockChild.sentMessages.find((m) => m.type === 'abort') as any;
    expect(forceAbortMsg).toBeDefined();
    expect(forceAbortMsg.force).toBe(true);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    const result = await handle.result;
    expect(result.status).toBe('cancelled');
  });

  it('a second graceful cancel while cancelling keeps the grace period', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);
    vi.mocked(mockChild.kill).mockClear();
    mockChild.sentMessages.length = 0;

    // fails-when: a repeated graceful cancel escalates — the job runner delivers
    // one through the abort signal and one through the sandbox abort, so the
    // cancel hooks never got their grace period.
    handle.cancel(false);
    expect(mockChild.kill).not.toHaveBeenCalled();
    expect(mockChild.sentMessages).toEqual([]);

    // breaks-if-wrong: force still escalates from cancelling.
    handle.cancel(true);
    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    const result = await handle.result;
    expect(result.status).toBe('cancelled');
  });

  it('transitions directly to force_killing when cancel(force=true) called from running', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(true);

    const abortMsg = mockChild.sentMessages.find((m) => m.type === 'abort') as any;
    expect(abortMsg).toBeDefined();
    expect(abortMsg.force).toBe(true);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    const result = await handle.result;
    expect(result.status).toBe('cancelled');
  });

  it('graceful cancel sends IPC abort with force:false and SIGTERM to process', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);

    const abortMsg = mockChild.sentMessages.find((m) => m.type === 'abort') as any;
    expect(abortMsg).toEqual({ type: 'abort', force: false });

    expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');

    mockChild.simulateIpc({ type: 'job.complete', status: 'failed', stepResults: [] });
    await handle.result;
  });

  it('force cancel sends IPC abort with force:true and SIGKILL', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });
    handle.cancel(true);

    const abortMsg = mockChild.sentMessages.find((m) => m.type === 'abort') as any;
    expect(abortMsg).toEqual({ type: 'abort', force: true });
    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    const result = await handle.result;
    expect(result.status).toBe('cancelled');
  });

  it('grace period timer escalates to SIGKILL if still cancelling after timeout', async () => {
    vi.useFakeTimers();

    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    // 5s grace period.
    handle.cancel(false, 5000);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
    mockChild.kill.mockClear();

    vi.advanceTimersByTime(5100);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    const result = await handle.result;
    expect(result.status).toBe('cancelled');

    vi.useRealTimers();
  });

  it('grace period uses min of job grace period and agent max', async () => {
    vi.useFakeTimers();

    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner(
      {
        runnerPath: '/test/runner.js',
        env: {},
        maxGracePeriodMs: 10_000, // agent max = 10s
      },
      execOpts,
    );

    mockChild.simulateIpc({ type: 'ready' });

    // Job requests 30s grace period, but agent max is 10s
    handle.cancel(false, 30_000);

    expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
    mockChild.kill.mockClear();

    // Not before 10s.
    vi.advanceTimersByTime(9900);
    expect(mockChild.kill).not.toHaveBeenCalled();

    // At 10s.
    vi.advanceTimersByTime(200);
    expect(mockChild.kill).toHaveBeenCalledWith('SIGKILL');

    mockChild.simulateExit(null, 'SIGKILL');
    await handle.result;

    vi.useRealTimers();
  });

  it('does NOT resolve result on graceful cancel -- waits for workflow-runner IPC', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);

    let resolved = false;
    handle.result.then(() => {
      resolved = true;
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false);

    // Workflow-runner sends job.complete after running hooks
    mockChild.simulateIpc({
      type: 'job.complete',
      status: 'failed',
      stepResults: [],
    });

    const result = await handle.result;
    // Status should be 'cancelled' because cancel was initiated
    expect(result.status).toBe('cancelled');
  });

  it('force cancel resolves immediately without waiting for IPC', async () => {
    const mod = await importForkRunner();
    const execOpts = createMockExecOptions();
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(true);

    // Simulate process exit (SIGKILL triggers exit)
    mockChild.simulateExit(null, 'SIGKILL');

    const result = await handle.result;
    expect(result.status).toBe('cancelled');
  });

  it('forwards step.start messages with hook step_type during cancelling', async () => {
    const mod = await importForkRunner();
    const onStepStatus = vi.fn();
    const execOpts = createMockExecOptions({ onStepStatus });
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    mockChild.simulateIpc({ type: 'ready' });

    handle.cancel(false);

    // Workflow-runner sends hook step.start during cancel path
    mockChild.simulateIpc({
      type: 'step.start',
      stepIndex: 2,
      stepName: 'onCancel',
      step_type: 'hook:onCancel',
    });

    // fails-when: the hook type is dropped on step.start, so the row reads as a plain step
    expect(onStepStatus).toHaveBeenCalledWith(2, 'onCancel', 'running', {
      step_type: 'hook:onCancel',
    });

    mockChild.simulateIpc({ type: 'job.complete', status: 'failed', stepResults: [] });
    await handle.result;
  });

  /** Graceful cancel, then the grace timer: the abort goes out, no SIGTERM, SIGKILL at 30s. */
  async function expectAbortWithoutSigterm(
    handle: { cancel: (force: boolean) => void; result: Promise<unknown> },
    child: ReturnType<typeof createMockChild>,
  ): Promise<void> {
    child.simulateIpc({ type: 'ready' });
    handle.cancel(false);

    expect(child.sentMessages.find((m) => m.type === 'abort')).toEqual({
      type: 'abort',
      force: false,
    });
    expect(child.kill).not.toHaveBeenCalled();

    vi.advanceTimersByTime(29_900);
    expect(child.kill).not.toHaveBeenCalled();
    // breaks-if-wrong: the grace timer still escalates when the runner never exits.
    vi.advanceTimersByTime(200);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.simulateExit(null, 'SIGKILL');
    await handle.result;
  }

  it('under bwrap, a graceful cancel sends only the IPC abort, then SIGKILL after the grace period', async () => {
    vi.useFakeTimers();
    try {
      const mod = await importForkRunner();
      const handle = mod.createForkRunner(
        { runnerPath: '/test/runner.js', env: {}, useBwrap: true },
        createMockExecOptions(),
      );
      // fails-when: the agent SIGTERMs the bwrap process, which dies and takes
      // the runner with it (--die-with-parent) before the cancel hooks run.
      await expectAbortWithoutSigterm(handle, mockChild);
    } finally {
      vi.useRealTimers();
    }
  });

  it('on Windows, a graceful cancel sends only the IPC abort, then SIGKILL after the grace period', async () => {
    vi.useFakeTimers();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const mod = await importForkRunner();
      const handle = mod.createForkRunner(
        { runnerPath: '/test/runner.js', env: {} },
        createMockExecOptions(),
      );
      // fails-when: the agent sends SIGTERM on win32, where kill('SIGTERM') is a
      // hard kill, so the runner dies before its cancel hooks run.
      await expectAbortWithoutSigterm(handle, mockChild);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
    }
  });

  describe("the job's gracePeriod", () => {
    function optionsWithGrace(gracePeriod: unknown): JobExecutionOptions {
      const opts = createMockExecOptions();
      (opts.dispatch.jobConfig as Record<string, unknown>).gracePeriod = gracePeriod;
      return opts;
    }

    async function sigkillAfterMs(
      execOpts: JobExecutionOptions,
      cancel: (h: { cancel: (force: boolean, ms?: number) => void }) => void,
      maxGracePeriodMs?: number,
    ): Promise<number> {
      vi.useFakeTimers();
      mockChild = createMockChild();
      mockFork.mockReturnValue(mockChild);
      try {
        const mod = await importForkRunner();
        const handle = mod.createForkRunner(
          {
            runnerPath: '/test/runner.js',
            env: {},
            ...(maxGracePeriodMs !== undefined && { maxGracePeriodMs }),
          },
          execOpts,
        );
        mockChild.simulateIpc({ type: 'ready' });
        cancel(handle);
        let elapsed = 0;
        while (!vi.mocked(mockChild.kill).mock.calls.some(([s]) => s === 'SIGKILL')) {
          if (elapsed > 120_000) throw new Error('no SIGKILL within 120s');
          vi.advanceTimersByTime(100);
          elapsed += 100;
        }
        mockChild.simulateExit(null, 'SIGKILL');
        await handle.result;
        return elapsed;
      } finally {
        vi.useRealTimers();
      }
    }

    it('bounds the grace timer of a graceful cancel', async () => {
      // fails-when: the agent ignores the job's gracePeriod (5s) and waits 30s.
      expect(await sigkillAfterMs(optionsWithGrace(5), (h) => h.cancel(false))).toBe(5_000);
    });

    it('is capped by the agent maximum', async () => {
      expect(await sigkillAfterMs(optionsWithGrace(60), (h) => h.cancel(false))).toBe(30_000);
      expect(await sigkillAfterMs(optionsWithGrace(20), (h) => h.cancel(false), 10_000)).toBe(
        10_000,
      );
    });

    it('defaults to 30s when the job sets none or an invalid value', async () => {
      // breaks-if-wrong: a job without gracePeriod keeps the 30s default.
      expect(await sigkillAfterMs(createMockExecOptions(), (h) => h.cancel(false))).toBe(30_000);
      expect(await sigkillAfterMs(optionsWithGrace(-1), (h) => h.cancel(false))).toBe(30_000);
      expect(await sigkillAfterMs(optionsWithGrace('5'), (h) => h.cancel(false))).toBe(30_000);
    });

    it('applies to the abort signal, and an explicit grace period overrides it', async () => {
      const signalled = optionsWithGrace(3);
      const controller = new AbortController();
      signalled.signal = controller.signal;
      expect(await sigkillAfterMs(signalled, () => controller.abort())).toBe(3_000);
      expect(await sigkillAfterMs(optionsWithGrace(3), (h) => h.cancel(false, 8_000))).toBe(8_000);
    });
  });
});

describe('jobGracePeriodMs', () => {
  it('converts the lock seconds to milliseconds', async () => {
    const { jobGracePeriodMs } = await import('./fork-runner.js');
    expect(jobGracePeriodMs({ gracePeriod: 60 })).toBe(60_000);
    expect(jobGracePeriodMs({ gracePeriod: 0 })).toBe(0);
    expect(jobGracePeriodMs({ gracePeriod: 1.5 })).toBe(1_500);
  });

  it('ignores an absent or invalid value', async () => {
    const { jobGracePeriodMs } = await import('./fork-runner.js');
    expect(jobGracePeriodMs({})).toBeUndefined();
    expect(jobGracePeriodMs({ gracePeriod: -5 })).toBeUndefined();
    expect(jobGracePeriodMs({ gracePeriod: Number.NaN })).toBeUndefined();
    expect(jobGracePeriodMs({ gracePeriod: Infinity })).toBeUndefined();
    expect(jobGracePeriodMs({ gracePeriod: '30' })).toBeUndefined();
  });
});

// --- buildRequest tests for global workflow fields ---

function makeDispatch(overrides: Partial<JobDispatch> = {}): JobDispatch {
  return {
    type: 'job.dispatch',
    messageId: 'msg-1',
    runId: 'run-1',
    jobId: 'job-1',
    repoUrl: 'https://github.com/org/source-repo.git',
    ref: 'main',
    sha: 'abc123',
    lockFileUrl: 'https://example.com/lock.json',
    jobConfig: {
      workflowName: 'ci',
      name: 'build',
      runsOn: 'kici:os:linux',
    },
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('buildCloneRequest - checkout options', () => {
  it('reads checkoutOptions from the job config and the source cache from the dispatch', async () => {
    const { buildCloneRequest } = await import('./fork-runner.js');
    const request = buildCloneRequest(
      makeDispatch({
        sourceTarUrl: 'https://orch.example.com/source.tgz',
        jobConfig: { workflowName: 'ci', name: 'build', checkoutOptions: { fetchDepth: 0 } },
      }),
    );
    // fails-when: the runner never sees the job's options and clones at depth 1
    expect(request.checkoutOptions).toEqual({ fetchDepth: 0 });
    expect(request.sourceCached).toBe(true);
  });

  it('drops invalid options and reports no source cache without a tarball URL', async () => {
    const { buildCloneRequest } = await import('./fork-runner.js');
    const request = buildCloneRequest(
      makeDispatch({
        jobConfig: { workflowName: 'ci', name: 'build', checkoutOptions: { fetchDepth: -1 } },
      }),
    );
    // breaks-if-wrong: an invalid value falls back to the default clone instead of reaching git
    expect(request.checkoutOptions).toBeUndefined();
    expect(request.sourceCached).toBe(false);
  });
});

describe('buildRequest - ssh git credential names', () => {
  const sshJob = () =>
    makeDispatch({
      jobConfig: {
        workflowName: 'ci',
        name: 'publish',
        runsOn: 'kici:os:linux',
        gitCredentials: {
          default: { kind: 'token', tokenSecret: 'ci:T' },
          deploy: { kind: 'ssh', privateKeySecret: 'ci:K' },
        },
      },
    });

  it('names the ssh credentials for a host-path job', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const request = buildRequest(sshJob(), '/workspace', { credentialHelperPath: '/c/helper' });
    expect(request.sshGitCredentials).toEqual(['deploy']);
  });

  // breaks-if-wrong: a container job cannot use the key, so it is never refused for it.
  it('omits them for a container job, which gets no credential helper', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    expect(buildRequest(sshJob(), '/workspace')).not.toHaveProperty('sshGitCredentials');
  });

  it('omits them when the job declares no ssh credential', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const request = buildRequest(makeDispatch(), '/workspace', {
      credentialHelperPath: '/c/helper',
    });
    expect(request).not.toHaveProperty('sshGitCredentials');
  });
});

describe('buildRequest - global workflow fields', () => {
  it('non-global workflow (isGlobalWorkflow absent) has no global fields', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch();
    const request = buildRequest(dispatch, '/workspace');

    expect(request.isGlobalWorkflow).toBeUndefined();
    expect(request.workflowRepoUrl).toBeUndefined();
    expect(request.workflowRef).toBeUndefined();
    expect(request.workflowSha).toBeUndefined();
    expect(request.workflowRepoIdentifier).toBeUndefined();
  });

  it('threads runId/jobId from the dispatch (for the OIDC token relay)', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const request = buildRequest(makeDispatch({ runId: 'run-42', jobId: 'job-99' }), '/workspace');

    expect(request.runId).toBe('run-42');
    expect(request.jobId).toBe('job-99');
  });

  it('maps matrixValues and uses the base job name for ctx/source resolution', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: {
        workflowName: 'ci',
        name: 'test (a)',
        baseJobName: 'test',
        matrixValues: { variant: 'a' },
        runsOn: 'kici:os:linux',
      },
    });
    const request = buildRequest(dispatch, '/workspace');

    // jobName drives findJob/extractSteps + ctx.job.name -> base name.
    expect(request.jobName).toBe('test');
    expect(request.matrixValues).toEqual({ variant: 'a' });
  });

  it('falls back to the config name when no baseJobName is present', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const request = buildRequest(makeDispatch(), '/workspace');
    expect(request.jobName).toBe('build');
    expect(request.matrixValues).toBeUndefined();
  });

  it('maps dispatchInputs from jobConfig onto the request', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: {
        workflowName: 'deploy',
        name: 'gates',
        runsOn: 'kici:os:linux',
        dispatchInputs: { skipCveScan: true, mode: 'full' },
      },
    });
    const request = buildRequest(dispatch, '/workspace');
    expect(request.dispatchInputs).toEqual({ skipCveScan: true, mode: 'full' });
  });

  it('leaves dispatchInputs undefined when absent (webhook parity)', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const request = buildRequest(makeDispatch(), '/workspace');
    expect(request.dispatchInputs).toBeUndefined();
  });

  it('non-global workflow (isGlobalWorkflow=false) maps the flag', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: {
        workflowName: 'ci',
        name: 'build',
        runsOn: 'kici:os:linux',
        isGlobalWorkflow: false,
      },
    });
    const request = buildRequest(dispatch, '/workspace');

    expect(request.isGlobalWorkflow).toBe(false);
  });

  it('global workflow maps all workflow repo fields', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: {
        workflowName: 'global-ci',
        name: 'lint',
        runsOn: 'kici:os:linux',
        isGlobalWorkflow: true,
        workflowRepoUrl: 'https://github.com/org/workflow-repo.git',
        workflowRef: 'v1.0',
        workflowSha: 'def456',
        workflowRepoIdentifier: 'org/workflow-repo',
      },
    });
    const request = buildRequest(dispatch, '/workspace');

    expect(request.isGlobalWorkflow).toBe(true);
    expect(request.workflowRepoUrl).toBe('https://github.com/org/workflow-repo.git');
    expect(request.workflowRef).toBe('v1.0');
    expect(request.workflowSha).toBe('def456');
    expect(request.workflowRepoIdentifier).toBe('org/workflow-repo');
  });

  it('global workflow preserves source repo fields in repoUrl/ref/sha', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      repoUrl: 'https://github.com/org/source-repo.git',
      ref: 'feature-branch',
      sha: 'src-sha-123',
      jobConfig: {
        workflowName: 'global-ci',
        name: 'lint',
        runsOn: 'kici:os:linux',
        isGlobalWorkflow: true,
        workflowRepoUrl: 'https://github.com/org/workflow-repo.git',
        workflowRef: 'main',
        workflowSha: 'wf-sha-456',
        workflowRepoIdentifier: 'org/workflow-repo',
      },
    });
    const request = buildRequest(dispatch, '/workspace');

    // Source repo in the standard fields, workflow repo in the new ones.
    expect(request.repoUrl).toBe('https://github.com/org/source-repo.git');
    expect(request.ref).toBe('feature-branch');
    expect(request.sha).toBe('src-sha-123');

    expect(request.workflowRepoUrl).toBe('https://github.com/org/workflow-repo.git');
    expect(request.workflowRef).toBe('main');
    expect(request.workflowSha).toBe('wf-sha-456');
  });
});

describe('fork-runner completion-hooks-done relay', () => {
  let mockChild: ReturnType<typeof createMockChild>;

  beforeEach(() => {
    vi.resetModules();
    mockChild = createMockChild();
    vi.doMock('node:child_process', () => ({
      fork: vi.fn().mockReturnValue(mockChild),
      spawn: vi.fn().mockReturnValue(mockChild),
    }));
    vi.doMock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(false) }));
    vi.doMock('./env-sanitizer.js', () => ({ buildSanitizedEnv: vi.fn().mockReturnValue({}) }));
    vi.doMock('./secret-encryption.js', () => ({
      encryptSecretOutputs: vi.fn().mockReturnValue(undefined),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('flips completionHooksRan to true on the completion-hooks-done message', async () => {
    const mod = await import('./fork-runner.js');
    const handle = mod.createForkRunner(
      { runnerPath: '/test/runner.js', env: {} },
      createMockExecOptions(),
    );
    expect(handle.completionHooksRan).toBe(false);
    mockChild.simulateIpc({ type: 'completion-hooks-done' });
    expect(handle.completionHooksRan).toBe(true);
  });

  it('records declaresCleanup from the hooks-declared message', async () => {
    const mod = await import('./fork-runner.js');
    const handle = mod.createForkRunner(
      { runnerPath: '/test/runner.js', env: {} },
      createMockExecOptions(),
    );
    expect(handle.declaresCleanup).toBe(false);
    mockChild.simulateIpc({ type: 'hooks-declared', declaresCleanup: true });
    expect(handle.declaresCleanup).toBe(true);
  });

  it('surfaces detached + a reap() that SIGTERMs the child process group', async () => {
    const mod = await import('./fork-runner.js');
    // Spy at the syscall boundary (killProcessGroup calls process.kill(-pid)).
    // ESRCH makes reapGroup return before scheduling the grace timer + SIGKILL;
    // a real timer firing after the spy is restored would leak into other tests.
    const esrch = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw esrch;
    });
    const handle = mod.createForkRunner(
      { runnerPath: '/test/runner.js', env: {}, detachProcessGroup: true },
      createMockExecOptions(),
    );
    expect(handle.detached).toBe(true);
    expect(await handle.reap()).toBe(0);
    expect(killSpy).toHaveBeenCalledWith(-mockChild.pid, 'SIGTERM');
    killSpy.mockRestore();
  });

  it('force-cancel escalates to the process group when detached', async () => {
    const mod = await import('./fork-runner.js');
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
    const handle = mod.createForkRunner(
      { runnerPath: '/test/runner.js', env: {}, detachProcessGroup: true },
      createMockExecOptions(),
    );
    handle.cancel(true);
    expect(killSpy).toHaveBeenCalledWith(-mockChild.pid, 'SIGKILL');
    killSpy.mockRestore();
  });

  it('force-cancel does NOT group-kill when not detached', async () => {
    const mod = await import('./fork-runner.js');
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
    const handle = mod.createForkRunner(
      { runnerPath: '/test/runner.js', env: {} },
      createMockExecOptions(),
    );
    handle.cancel(true);
    // The child's own kill() is a mock (not process.kill); no group signal fires.
    expect(killSpy).not.toHaveBeenCalled();
    killSpy.mockRestore();
  });
});

// --- buildRequest tests for job-level timeout ---

describe('fork-runner dep-restore report relay', () => {
  let mockChild: ReturnType<typeof createMockChild>;
  let sink: Mock<(report: DepRestoreReport, context: Record<string, string>) => void>;
  const REPORT: DepRestoreReport = {
    outcome: DepRestoreOutcome.enum.restored,
    source: 'https://bucket/deps/x.tar.gz',
    verified: true,
    attempts: [],
  };

  beforeEach(() => {
    vi.resetModules();
    mockChild = createMockChild();
    sink = vi.fn();
    vi.doMock('node:child_process', () => ({
      fork: vi.fn().mockReturnValue(mockChild),
      spawn: vi.fn().mockReturnValue(mockChild),
    }));
    vi.doMock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(false) }));
    vi.doMock('./env-sanitizer.js', () => ({ buildSanitizedEnv: vi.fn().mockReturnValue({}) }));
    vi.doMock('./secret-encryption.js', () => ({
      encryptSecretOutputs: vi.fn().mockReturnValue(undefined),
    }));
    // The real relay, writing to a spy instead of the agent log.
    vi.doMock('../dep-restore-report.js', async (importOriginal) => {
      const real = await importOriginal<typeof import('../dep-restore-report.js')>();
      return {
        ...real,
        createDepRestoreReportRelay: (jobId: string) =>
          real.createDepRestoreReportRelay(jobId, sink),
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("logs the runner's setup report once, tagged with the job", async () => {
    // fails-when: the relay case is missing from relayChildIpcMessage
    const mod = await import('./fork-runner.js');
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());
    mockChild.simulateIpc({ type: 'dep-restore.report', report: REPORT });
    mockChild.simulateIpc({ type: 'dep-restore.report', report: REPORT });
    expect(sink.mock.calls).toEqual([[REPORT, { jobId: 'job-1', via: 'runner' }]]);
  });

  it('ignores a report sent after the first step started', async () => {
    // fails-when: step.start does not close the relay
    // breaks-if-wrong: the setup report above is still logged
    const mod = await import('./fork-runner.js');
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());
    mockChild.simulateIpc({ type: 'step.start', stepIndex: 0, stepName: 'build' });
    mockChild.simulateIpc({ type: 'dep-restore.report', report: REPORT });
    expect(sink).not.toHaveBeenCalled();
  });
});

describe('buildRequest - job timeout', () => {
  it('threads jobConfig.timeout into request.jobTimeoutMs', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: { workflowName: 'ci', name: 'build', runsOn: 'linux', timeout: 600_000 },
    });
    const req = buildRequest(dispatch, '/workspace');
    expect(req.jobTimeoutMs).toBe(600_000);
  });

  it('leaves jobTimeoutMs undefined when jobConfig has no timeout', async () => {
    const { buildRequest } = await import('./fork-runner.js');
    const dispatch = makeDispatch({
      jobConfig: { workflowName: 'ci', name: 'build', runsOn: 'linux' },
    });
    const req = buildRequest(dispatch, '/workspace');
    expect(req.jobTimeoutMs).toBeUndefined();
  });
});

// --- buildBwrapArgs tests ---
//
// An off-by-one in the `/lib64` splice yields
// `--ro-bind /lib --ro-bind /lib64 /lib64 /lib`, which bwrap parses as "mount
// /lib at --ro-bind, then exec /lib64" (`bwrap: execvp /lib64: No such file or
// directory`). These tests pin the layout on x86_64 (/lib64 present) and arm64
// (/lib64 absent).

describe('buildBwrapArgs', () => {
  let mockExistsSync: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // So the next import of fork-runner.js picks up the fresh `node:fs` mock,
    // not a copy cached by an earlier describe block.
    vi.resetModules();
    mockExistsSync = vi.fn();
    vi.doMock('node:fs', () => ({
      existsSync: mockExistsSync,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.doUnmock('node:fs');
  });

  /**
   * Assert every `--ro-bind` / `--bind` flag is followed by two non-flag tokens
   * (source + destination); bwrap otherwise crashes with `execvp`-style errors.
   */
  function assertBindInvariant(args: string[]): void {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--ro-bind' || arg === '--bind') {
        const src = args[i + 1];
        const dest = args[i + 2];
        expect(src).toBeDefined();
        expect(dest).toBeDefined();
        expect(src?.startsWith('--')).toBe(false);
        expect(dest?.startsWith('--')).toBe(false);
        i += 2;
      }
    }
  }

  it('produces a well-formed arg list on x86_64 hosts (/lib64 present)', async () => {
    mockExistsSync.mockReturnValue(true);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', true);

    assertBindInvariant(args);

    // Both bound, in order, with correct source/destination pairing.
    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /lib /lib --ro-bind /lib64 /lib64');

    // The off-by-one signature.
    expect(joined).not.toContain('--ro-bind /lib --ro-bind /lib64 /lib64 /lib');

    expect(args).toContain('--unshare-pid');
    expect(args).toContain('--unshare-ipc');
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--die-with-parent');

    // Writable workspace bind, chdir'd.
    expect(joined).toContain('--bind /tmp/workdir /workspace');
    expect(joined).toContain('--chdir /workspace');
  });

  it('omits /lib64 on arm64 hosts (/lib64 absent) and still produces valid args', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', true);

    assertBindInvariant(args);
    expect(args).not.toContain('/lib64');

    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /lib /lib');
    expect(joined).toContain('--ro-bind /bin /bin');
  });

  it('binds host name-resolution files so sandboxed workflows resolve /etc/hosts names', async () => {
    // existsSync returns true for every optional path (x86_64 host with all files).
    mockExistsSync.mockReturnValue(true);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', false);
    assertBindInvariant(args);

    const joined = args.join(' ');
    // bwrap creates /etc with only the bound files. Without a read-only
    // /etc/hosts, a name that lives only there (e.g. registry.local ->
    // 127.0.0.1) falls through to mDNS/DNS and resolves to a different host, so
    // `npm install` hits the wrong registry.
    expect(joined).toContain('--ro-bind /etc/hosts /etc/hosts');
    // nsswitch drives the files->dns lookup order; bind it when present so the
    // sandbox honours the host's `files`-first resolution.
    expect(joined).toContain('--ro-bind /etc/nsswitch.conf /etc/nsswitch.conf');
  });

  it('omits optional name-resolution binds that do not exist on the host', async () => {
    // Minimal host: /etc/nsswitch.conf absent, everything else present.
    const { buildBwrapArgs } = await import('./fork-runner.js');
    mockExistsSync.mockImplementation((p: string) => p !== '/etc/nsswitch.conf');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', false);
    assertBindInvariant(args);
    expect(args).not.toContain('/etc/nsswitch.conf');
    // /etc/hosts is present, so it is still bound.
    expect(args.join(' ')).toContain('--ro-bind /etc/hosts /etc/hosts');
  });

  it('omits --unshare-net when networkIsolation=false', async () => {
    mockExistsSync.mockReturnValue(true);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', false);

    assertBindInvariant(args);
    expect(args).not.toContain('--unshare-net');
    expect(args).toContain('--unshare-pid');
  });

  it('adds a ro-bind for the node install ROOT when node lives outside /usr and /bin', async () => {
    // nvm/mise/asdf colocate `npm` under $NODE_ROOT/lib/node_modules; without
    // the whole root bound, `npm install` fails with `Cannot find module
    // .../lib/node_modules/npm/bin/npm-cli.js`.
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/home/user/.local/share/mise/installs/node/24.0.0/bin/node',
      true,
    );

    assertBindInvariant(args);
    const joined = args.join(' ');
    expect(joined).toContain(
      '--ro-bind /home/user/.local/share/mise/installs/node/24.0.0 /home/user/.local/share/mise/installs/node/24.0.0',
    );
    // No redundant nested bin/ mount.
    expect(
      args.filter(
        (a, i) =>
          a === '/home/user/.local/share/mise/installs/node/24.0.0/bin' &&
          args[i - 1] === '--ro-bind',
      ).length,
    ).toBe(0);
  });

  it('does not add a ro-bind for node when it lives under /usr', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', true);

    assertBindInvariant(args);
    // /usr is already ro-bound; neither its bin dir nor its parent (/usr
    // itself, caught by the startsWith('/usr') guard) is mounted again.
    const usrBinBindCount = args.filter(
      (a, i) => a === '/usr/bin' && args[i - 1] === '--ro-bind',
    ).length;
    expect(usrBinBindCount).toBe(0);
    const usrBindCount = args.filter((a, i) => a === '/usr' && args[i - 1] === '--ro-bind').length;
    // /usr is bound exactly once (at the top of the args list).
    expect(usrBindCount).toBe(1);
  });

  it('binds the runner directory in single-tree (production) installs', async () => {
    // Production tarball: no pnpm-workspace.yaml walking up. Without this bind
    // bwrap'd Node fails with `Cannot find module '/home/.../workflow-runner.js'`.
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
    );

    assertBindInvariant(args);
    expect(args.join(' ')).toContain('--ro-bind /opt/kici/dist /opt/kici/dist');
  });

  it('does not bind-mount the runner directory when it lives under /usr', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/usr/lib/kici/workflow-runner.js',
    );

    assertBindInvariant(args);
    // /usr is already mounted ro-bind; we must not double-mount.
    const dupBind = args.filter(
      (a, i) => a === '/usr/lib/kici' && args[i - 1] === '--ro-bind',
    ).length;
    expect(dupBind).toBe(0);
  });

  it('does not double-bind when runner is colocated with the node install', async () => {
    // Single-binary distribution: nodeInstallRoot /opt/kici holds bin/node and
    // covers runnerDir /opt/kici/dist, so there is no second bind.
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/opt/kici/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
    );

    assertBindInvariant(args);
    const bindCount = args.filter(
      (a, i) => a === '/opt/kici' && args[i - 1] === '--ro-bind',
    ).length;
    expect(bindCount).toBe(1);
    // No nested bind for /opt/kici/dist.
    const distBindCount = args.filter(
      (a, i) => a === '/opt/kici/dist' && args[i - 1] === '--ro-bind',
    ).length;
    expect(distBindCount).toBe(0);
  });

  it('omits runner bind when runnerPath is not provided (back-compat)', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', true);
    assertBindInvariant(args);
    // No extra binds beyond /usr family + workspace + node dir.
  });

  it('binds the pnpm workspace root when one is found walking up from runnerPath', async () => {
    // pnpm symlinks point at siblings outside node_modules, so only binding the
    // whole workspace root resolves them (else `Cannot find package
    // '@kici-dev/shared'`).
    mockExistsSync.mockImplementation(
      (p: string) => p === '/home/u/devel/repo/pnpm-workspace.yaml',
    );

    const { buildBwrapArgs } = await import('./fork-runner.js');
    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/home/u/devel/repo/packages/agent/dist/workflow-runner.js',
    );

    assertBindInvariant(args);
    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /home/u/devel/repo /home/u/devel/repo');
    // No redundant per-node_modules binds when the workspace root is bound.
    expect(joined).not.toContain('--ro-bind /home/u/devel/repo/packages/agent/node_modules');
  });

  it('falls back to per-node_modules walking when no pnpm-workspace.yaml is found', async () => {
    const validNodeModules = new Set(['/opt/kici/node_modules']);
    mockExistsSync.mockImplementation((p: string) => validNodeModules.has(p));

    const { buildBwrapArgs } = await import('./fork-runner.js');
    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
    );

    assertBindInvariant(args);
    const joined = args.join(' ');
    expect(joined).toContain('--ro-bind /opt/kici/dist /opt/kici/dist');
    expect(joined).toContain('--ro-bind /opt/kici/node_modules /opt/kici/node_modules');
  });

  it('does not bind a node_modules under /usr or /bin (already mounted)', async () => {
    // Pretend a node_modules exists under /usr/lib (already mounted via /usr).
    mockExistsSync.mockImplementation((p: string) => p === '/usr/lib/kici/node_modules');

    const { buildBwrapArgs } = await import('./fork-runner.js');
    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/usr/lib/kici/dist/workflow-runner.js',
    );

    assertBindInvariant(args);
    // No duplicate /usr/lib/kici/node_modules bind.
    const dupBind = args.filter(
      (a, i) => a === '/usr/lib/kici/node_modules' && args[i - 1] === '--ro-bind',
    ).length;
    expect(dupBind).toBe(0);
  });

  it('terminates the parent walk at "/" without infinite looping', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    // Runner directly at root — walk should not blow up.
    const args = buildBwrapArgs('/tmp/workdir', '/usr/bin/node', true, '/runner.js');
    assertBindInvariant(args);
    expect(args.length).toBeGreaterThan(0);
  });

  it('appends extraReadOnlyBinds (e.g. file:// clone source dirs)', async () => {
    // The internal provider may clone `file:///path/to/repo`, outside the
    // workspace root; unmounted, the clone fails with `does not appear to be a
    // git repository`.
    mockExistsSync.mockImplementation((p: string) => p === '/srv/test-repos/myrepo');
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
      ['/srv/test-repos/myrepo'],
    );

    assertBindInvariant(args);
    expect(args.join(' ')).toContain('--ro-bind /srv/test-repos/myrepo /srv/test-repos/myrepo');
  });

  it('skips extraReadOnlyBinds that do not exist on the host', async () => {
    mockExistsSync.mockReturnValue(false);
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
      ['/no/such/path'],
    );

    assertBindInvariant(args);
    expect(args.join(' ')).not.toContain('/no/such/path');
  });

  it('skips extraReadOnlyBinds already covered by /usr or /workspace', async () => {
    mockExistsSync.mockImplementation((p: string) =>
      ['/usr/share/foo', '/workspace/sub'].includes(p),
    );
    const { buildBwrapArgs } = await import('./fork-runner.js');

    const args = buildBwrapArgs(
      '/tmp/workdir',
      '/usr/bin/node',
      true,
      '/opt/kici/dist/workflow-runner.js',
      ['/usr/share/foo', '/workspace/sub'],
    );

    assertBindInvariant(args);
    const joined = args.join(' ');
    // /usr is already mounted ro-bind; we must not double-mount its subdirs.
    expect(joined.split('/usr/share/foo').length - 1).toBeLessThanOrEqual(0);
    expect(joined.split('/workspace/sub').length - 1).toBeLessThanOrEqual(0);
  });
});

// --- fileCloneSourceBinds tests ---
//
// Shared by the bare-metal (bwrap) and container backends: only a local
// `file://` source needs a bind. https/ssh remotes and malformed URLs yield
// none (the clone surfaces the real error itself).
describe('fileCloneSourceBinds', () => {
  it('returns the source dir for a file:// URL', async () => {
    const { fileCloneSourceBinds } = await import('./fork-runner.js');
    expect(fileCloneSourceBinds('file:///home/me/repo')).toEqual(['/home/me/repo']);
  });

  it('returns [] for https and ssh remotes', async () => {
    const { fileCloneSourceBinds } = await import('./fork-runner.js');
    expect(fileCloneSourceBinds('https://github.com/o/r.git')).toEqual([]);
    expect(fileCloneSourceBinds('git@github.com:o/r.git')).toEqual([]);
  });

  it('returns [] for undefined or a malformed file:// URL', async () => {
    const { fileCloneSourceBinds } = await import('./fork-runner.js');
    expect(fileCloneSourceBinds(undefined)).toEqual([]);
    // A file:// URL with an empty path yields no bind.
    expect(fileCloneSourceBinds('file://')).toEqual([]);
  });
});

// --- Log containment: crash tail masking + raw stdio echo gating ---

describe('fork-runner log containment', () => {
  let mockChild: ReturnType<typeof createMockChild>;
  let mockFork: ReturnType<typeof vi.fn>;
  let stderrWrites: string[];
  let origStderrWrite: typeof process.stderr.write;

  beforeEach(async () => {
    mockChild = createMockChild();
    mockFork = vi.fn().mockReturnValue(mockChild);
    vi.doMock('node:child_process', () => ({ fork: mockFork, spawn: mockFork }));
    vi.doMock('node:fs', () => ({ existsSync: vi.fn().mockReturnValue(false) }));
    vi.doMock('./env-sanitizer.js', () => ({
      buildSanitizedEnv: vi.fn().mockReturnValue({}),
    }));
    vi.doMock('./secret-encryption.js', () => ({
      encryptSecretOutputs: vi.fn().mockReturnValue(undefined),
    }));

    stderrWrites = [];
    origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: any) => {
      stderrWrites.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(() => {
    process.stderr.write = origStderrWrite;
    delete process.env.KICI_RUNNER_DEBUG_STDIO;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function execOptionsWithSecret(secret: string): JobExecutionOptions {
    const opts = createMockExecOptions();
    (opts.dispatch as unknown as { secrets: Record<string, string> }).secrets = {
      DEPLOY_TOKEN: secret,
    };
    return opts;
  }

  it('does not echo the child stdio to the agent stderr by default', async () => {
    const mod = await importForkRunnerLocal();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());

    (mockChild.stdout as unknown as EventEmitter).emit('data', Buffer.from('step said hello\n'));
    (mockChild.stderr as unknown as EventEmitter).emit('data', Buffer.from('step warned\n'));

    expect(stderrWrites.join('')).not.toContain('[workflow-runner:stdout]');
    expect(stderrWrites.join('')).not.toContain('[workflow-runner:stderr]');
  });

  it('propagates the debug flag into the child env, which the sanitizer strips', async () => {
    process.env.KICI_RUNNER_DEBUG_STDIO = 'true';
    const mod = await importForkRunnerLocal();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());

    // buildSanitizedEnv excludes every KICI_* host var, so without the explicit
    // put-back the child's own fork-mode passthrough would stay off and the
    // flag would enable only the agent-side half of the echo.
    const forkOpts = mockFork.mock.calls[0][2] as { env: Record<string, string> };
    expect(forkOpts.env.KICI_RUNNER_DEBUG_STDIO).toBe('true');
  });

  it('leaves the debug flag out of the child env when it is off', async () => {
    delete process.env.KICI_RUNNER_DEBUG_STDIO;
    const mod = await importForkRunnerLocal();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());

    const forkOpts = mockFork.mock.calls[0][2] as { env: Record<string, string> };
    expect(forkOpts.env.KICI_RUNNER_DEBUG_STDIO).toBeUndefined();
  });

  it('echoes the child stdio when KICI_RUNNER_DEBUG_STDIO=true', async () => {
    process.env.KICI_RUNNER_DEBUG_STDIO = 'true';
    const mod = await importForkRunnerLocal();
    mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, createMockExecOptions());

    (mockChild.stdout as unknown as EventEmitter).emit('data', Buffer.from('step said hello\n'));
    (mockChild.stderr as unknown as EventEmitter).emit('data', Buffer.from('step warned\n'));

    const all = stderrWrites.join('');
    expect(all).toContain('[workflow-runner:stdout] step said hello');
    expect(all).toContain('[workflow-runner:stderr] step warned');
  });

  it('masks a registered secret in the crash tail', async () => {
    const mod = await importForkRunnerLocal();
    const execOpts = execOptionsWithSecret('s3cr3t-deploy-token');
    const handle = mod.createForkRunner({ runnerPath: '/test/runner.js', env: {} }, execOpts);

    (mockChild.stderr as unknown as EventEmitter).emit(
      'data',
      Buffer.from('Error: auth failed with s3cr3t-deploy-token\n'),
    );
    mockChild.simulateExit(1, null);

    const result = await handle.result;
    expect(result.error).toContain('***');
    expect(result.error).not.toContain('s3cr3t-deploy-token');

    const logged = (execOpts.onLogLine as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[1]))
      .join('\n');
    expect(logged).not.toContain('s3cr3t-deploy-token');
    expect(logged).toContain('***');
  });
});

async function importForkRunnerLocal() {
  return await import('./fork-runner.js');
}

describe('resolveRunnerUser', () => {
  // The suites above vi.doMock('node:child_process'); this one needs the real
  // execFileSync to resolve a uid through `id`.
  beforeEach(() => {
    vi.doUnmock('node:child_process');
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('returns undefined when unset (the same-uid default)', async () => {
    const { resolveRunnerUser } = await import('./fork-runner.js');
    expect(resolveRunnerUser(undefined)).toBeUndefined();
    expect(resolveRunnerUser('')).toBeUndefined();
  });

  it('accepts uid:gid verbatim', async () => {
    const { resolveRunnerUser } = await import('./fork-runner.js');
    expect(resolveRunnerUser('1234:5678')).toEqual({ uid: 1234, gid: 5678 });
  });

  it('resolves a bare uid to its primary group', async () => {
    const { resolveRunnerUser } = await import('./fork-runner.js');
    const { userInfo } = await import('node:os');
    const me = userInfo();
    // `id -g <uid>` resolves the current user's primary group.
    expect(resolveRunnerUser(String(me.uid))).toEqual({ uid: me.uid, gid: me.gid });
  });

  it('throws rather than silently falling back to the agent uid', async () => {
    const { resolveRunnerUser } = await import('./fork-runner.js');
    expect(() => resolveRunnerUser('definitely-not-a-user-on-this-host')).toThrow(
      /KICI_RUNNER_USER/,
    );
  });
});
