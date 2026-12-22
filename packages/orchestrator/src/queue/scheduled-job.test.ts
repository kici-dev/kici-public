import { ORCH_JOB_VALUES } from '@kici-dev/engine/metrics/catalog-policy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetOrchestratorScheduledJobsForTesting,
  findOrchestratorScheduledJob,
  OrchestratorScheduledJobName,
  registerOrchestratorScheduledJob,
} from './scheduled-job.js';

describe('OrchestratorScheduledJobName ↔ metric catalog parity', () => {
  // The Platform's catalog filter checks the `job` label of every
  // `kici_orch_job_*` metric against the engine's `ORCH_JOB_VALUES` and drops
  // the ENTIRE series (`reason="bad_label_value"`) for a value outside it, so a
  // job name added here but not there silently loses its health metrics. The
  // engine cannot import the orchestrator, so only this side can assert it.
  it('every scheduled job name is an accepted metric label value', () => {
    expect([...ORCH_JOB_VALUES].sort()).toEqual([...OrchestratorScheduledJobName.options].sort());
  });
});

describe('registerOrchestratorScheduledJob', () => {
  afterEach(() => {
    __resetOrchestratorScheduledJobsForTesting();
    vi.useRealTimers();
  });

  it('calls the handler on each interval tick', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => {});
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 1000,
      handler,
      instanceId: 'orch-1',
    });
    await vi.advanceTimersByTimeAsync(2500);
    expect(handler).toHaveBeenCalledTimes(2);
    handle.stop();
  });

  it('runs synchronously on register when runOnStart is true', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => {});
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 10_000,
      handler,
      instanceId: 'orch-1',
      runOnStart: true,
    });
    // runOnStart fires via microtask; flush.
    await vi.advanceTimersByTimeAsync(0);
    expect(handler).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('triggerNow awaits a single additional tick and returns its outcome', async () => {
    const handler = vi.fn(async () => {});
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 60_000,
      handler,
      instanceId: 'orch-1',
    });
    const result = await handle.triggerNow();
    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  it('triggerNow surfaces handler errors in the outcome', async () => {
    const handler = vi.fn(async () => {
      throw new Error('boom');
    });
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 60_000,
      handler,
      instanceId: 'orch-1',
    });
    const result = await handle.triggerNow();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('boom');
    handle.stop();
  });

  it('stop clears the interval and unregisters the handle', async () => {
    vi.useFakeTimers();
    const handler = vi.fn(async () => {});
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 1000,
      handler,
      instanceId: 'orch-1',
    });
    expect(findOrchestratorScheduledJob('cleanup')).toBeDefined();
    handle.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(handler).toHaveBeenCalledTimes(0);
    expect(findOrchestratorScheduledJob('cleanup')).toBeUndefined();
  });

  it('rejects duplicate registration of the same name', () => {
    const handler = vi.fn(async () => {});
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 1000,
      handler,
      instanceId: 'orch-1',
    });
    expect(() =>
      registerOrchestratorScheduledJob({
        name: 'cleanup',
        intervalMs: 1000,
        handler,
        instanceId: 'orch-1',
      }),
    ).toThrow(/duplicate registration/);
    handle.stop();
  });

  it('rejects non-positive intervalMs', () => {
    const handler = vi.fn(async () => {});
    expect(() =>
      registerOrchestratorScheduledJob({
        name: 'cleanup',
        intervalMs: 0,
        handler,
        instanceId: 'orch-1',
      }),
    ).toThrow(/intervalMs must be > 0/);
  });

  it('triggerNow while a tick is in flight runs a fresh tick that sees state written after the call', async () => {
    // The tick reads `rows` when it starts, as the cold-store archive reads its table.
    const rows: string[] = [];
    const seen: string[][] = [];
    const releases: Array<() => void> = [];
    let running = 0;
    let overlapped = false;
    const handler = vi.fn(async () => {
      running += 1;
      if (running > 1) overlapped = true;
      seen.push([...rows]);
      await new Promise<void>((r) => releases.push(r));
      running -= 1;
    });
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 60_000,
      handler,
      instanceId: 'orch-1',
    });
    const first = handle.triggerNow();
    rows.push('seeded-after-first-tick-started');
    const second = handle.triggerNow();
    expect(handler).toHaveBeenCalledTimes(1);
    releases[0]();
    await first;
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    releases[1]();
    const result = await second;
    expect(result.ok).toBe(true);
    // fails-when: the second trigger joins the in-flight tick, which read `rows` before the seed.
    expect(seen[1]).toEqual(['seeded-after-first-tick-started']);
    // breaks-if-wrong: the fresh tick must still wait for the in-flight one, never overlap it.
    expect(overlapped).toBe(false);
    handle.stop();
  });

  it('triggers that wait on the same in-flight tick share one fresh tick', async () => {
    const releases: Array<() => void> = [];
    const handler = vi.fn(async () => {
      await new Promise<void>((r) => releases.push(r));
    });
    const handle = registerOrchestratorScheduledJob({
      name: 'cleanup',
      intervalMs: 60_000,
      handler,
      instanceId: 'orch-1',
    });
    const first = handle.triggerNow();
    const second = handle.triggerNow();
    const third = handle.triggerNow();
    releases[0]();
    await first;
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(2));
    releases[1]();
    const [b, c] = await Promise.all([second, third]);
    expect(b).toEqual(c);
    // fails-when: each waiting trigger starts its own tick, so the handler runs three times.
    expect(handler).toHaveBeenCalledTimes(2);
    handle.stop();
  });
});
