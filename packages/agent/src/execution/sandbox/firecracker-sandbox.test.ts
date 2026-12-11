import '../../__test-helpers__/shared-mocks.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import type { JobDispatch } from '@kici-dev/engine';

vi.mock('node:child_process', () => ({
  fork: vi.fn(),
  spawn: vi.fn(),
  execFileSync: vi.fn(),
}));

import { FirecrackerSandbox } from './firecracker-sandbox.js';
import { fork } from 'node:child_process';
import type { JobExecutionOptions } from './types.js';

function createFakeChild(): ChildProcess & EventEmitter {
  return Object.assign(new EventEmitter(), {
    send: vi.fn().mockReturnValue(true),
    kill: vi.fn().mockReturnValue(true),
    killed: false,
    pid: 12345,
    stderr: new EventEmitter(),
  }) as unknown as ChildProcess & EventEmitter;
}

function execOptions(signal: AbortSignal, gracePeriod?: number): JobExecutionOptions {
  return {
    dispatch: {
      runId: 'run-1',
      jobId: 'job-1',
      repoUrl: 'https://github.com/test/repo.git',
      ref: 'refs/heads/main',
      sha: 'abc123',
      jobConfig: {
        workflowName: 'ci',
        name: 'build',
        runsOn: 'linux',
        ...(gracePeriod !== undefined && { gracePeriod }),
      },
    } as unknown as JobDispatch,
    onStepStatus: vi.fn(),
    onLogLine: vi.fn(),
    onEventEmit: vi.fn(),
    onConcurrencyReport: vi.fn(),
    signal,
  };
}

describe('FirecrackerSandbox.abort', () => {
  const mockFork = vi.mocked(fork);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function started(gracePeriod?: number) {
    const child = createFakeChild();
    mockFork.mockReturnValue(child);
    const sandbox = new FirecrackerSandbox({ runnerPath: '/opt/kici/runner.js', env: {} });
    await sandbox.setup({ workDir: '/work', env: {} });
    const controller = new AbortController();
    const execPromise = sandbox.executeJob(execOptions(controller.signal, gracePeriod));
    return { child, sandbox, controller, execPromise };
  }

  it('sends SIGKILL at once on a force abort', async () => {
    const { child, sandbox, execPromise } = await started();

    // fails-when: the sandbox drops the force flag, so the abort is graceful:
    // SIGTERM and a grace period in which the cancel hooks run.
    const aborted = sandbox.abort({ force: true });

    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'abort', force: true }),
    );
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(child.kill).not.toHaveBeenCalledWith('SIGTERM');

    child.emit('exit', null, 'SIGKILL');
    await aborted;
    expect((await execPromise).status).toBe('cancelled');
  });

  it('a graceful abort keeps the grace period, then sends SIGKILL', async () => {
    const { child, sandbox, controller, execPromise } = await started();

    // The job runner's graceful cancel, in its order.
    controller.abort();
    const aborted = sandbox.abort({ force: false });

    // breaks-if-wrong: a graceful abort still gives the runner its grace period.
    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'abort', force: false }),
    );
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(29_900);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    vi.advanceTimersByTime(200);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.emit('exit', null, 'SIGKILL');
    await aborted;
    expect((await execPromise).status).toBe('cancelled');
  });

  it("a graceful abort waits the job's gracePeriod", async () => {
    const { child, sandbox, execPromise } = await started(5);

    const aborted = sandbox.abort();
    vi.advanceTimersByTime(4_900);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    // fails-when: the job's 5s gracePeriod is ignored and the agent waits 30s.
    vi.advanceTimersByTime(200);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    child.emit('exit', null, 'SIGKILL');
    await aborted;
    expect((await execPromise).status).toBe('cancelled');
  });
});
