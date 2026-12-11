import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LogStream } from '@kici-dev/engine';
import { LogWriter } from './log-writer.js';
import type { LogStorage } from './log-storage.js';

// ── Mock LogStorage ──────────────────────────────────────────────

function createMockLogStorage() {
  const appended: Array<{ path: string; data: string }> = [];
  const finalized: string[] = [];

  const storage: LogStorage = {
    append: vi.fn(async () => {}),
    appendStreaming: vi.fn(async (path: string, data: string) => {
      appended.push({ path, data });
    }),
    finalize: vi.fn(async (path: string) => {
      finalized.push(path);
    }),
    read: vi.fn(async () => ({ data: '', cursor: 0, complete: true })),
    exists: vi.fn(async () => false),
    list: vi.fn(async () => []),
  };

  return { storage, appended, finalized };
}

// ── Tests ────────────────────────────────────────────────────────

describe('LogWriter', () => {
  let mockStorage: ReturnType<typeof createMockLogStorage>;
  let writer: LogWriter;

  beforeEach(() => {
    mockStorage = createMockLogStorage();
    writer = new LogWriter({ logStorage: mockStorage.storage });
  });

  describe('appendChunk', () => {
    it('formats lines as JSONL', async () => {
      const timestamp = new Date('2026-01-15T10:30:00Z').getTime();

      await writer.appendChunk('run-1', 'test', 0, ['hello world', 'line 2'], timestamp);

      expect(mockStorage.appended).toHaveLength(1);
      const data = mockStorage.appended[0].data;

      const lines = data.trim().split('\n');
      expect(lines).toHaveLength(2);

      const parsed1 = JSON.parse(lines[0]);
      expect(parsed1).toEqual({
        ts: '2026-01-15T10:30:00.000Z',
        level: 'stdout',
        msg: 'hello world',
        meta: {},
      });

      const parsed2 = JSON.parse(lines[1]);
      expect(parsed2).toEqual({
        ts: '2026-01-15T10:30:00.000Z',
        level: 'stdout',
        msg: 'line 2',
        meta: {},
      });
    });

    it('constructs correct path', async () => {
      await writer.appendChunk('run-abc', 'my-build', 2, ['output'], Date.now());

      expect(mockStorage.appended[0].path).toBe('executions/run-abc/job-my-build/step-2.log');
    });

    it('JSONL contains ts, level, msg fields', async () => {
      const ts = Date.now();
      await writer.appendChunk('run-1', 'test', 0, ['line'], ts);

      const parsed = JSON.parse(mockStorage.appended[0].data.trim());
      expect(parsed).toHaveProperty('ts');
      expect(parsed).toHaveProperty('level');
      expect(parsed).toHaveProperty('msg');
      expect(parsed).toHaveProperty('meta');
    });

    it('skips empty lines array', async () => {
      await writer.appendChunk('run-1', 'test', 0, [], Date.now());

      expect(mockStorage.storage.appendStreaming).not.toHaveBeenCalled();
    });

    it('handles special characters in log lines', async () => {
      const ts = Date.now();
      await writer.appendChunk('run-1', 'test', 0, ['{"nested":"json"}', 'line\twith\ttabs'], ts);

      const data = mockStorage.appended[0].data;
      const lines = data.trim().split('\n');

      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }

      // Nested JSON is escaped in msg
      const parsed = JSON.parse(lines[0]);
      expect(parsed.msg).toBe('{"nested":"json"}');
    });

    it('each JSONL line ends with newline', async () => {
      await writer.appendChunk('run-1', 'test', 0, ['a', 'b', 'c'], Date.now());

      const data = mockStorage.appended[0].data;
      expect(data.endsWith('\n')).toBe(true);

      const parts = data.split('\n').filter(Boolean);
      expect(parts).toHaveLength(3);
    });

    it('does not throw when storage fails', async () => {
      (mockStorage.storage.appendStreaming as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('disk full'),
      );

      await expect(
        writer.appendChunk('run-1', 'test', 0, ['line'], Date.now()),
      ).resolves.not.toThrow();
    });
  });

  describe('drain', () => {
    const appendTwoSteps = async (): Promise<void> => {
      await writer.appendChunk('run-1', 'job-a', 0, ['l1'], Date.now());
      await writer.appendChunk('run-1', 'job-a', 1, ['l2'], Date.now());
    };

    it('awaits an in-flight append before resolving', async () => {
      // An append that resolves only on release. `appendChunk` is fire-and-forget (as the
      // agent WS handler calls it), so its write is still pending when drain() runs.
      let releaseAppend: (() => void) | undefined;
      let appendCompleted = false;
      (mockStorage.storage.appendStreaming as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseAppend = () => {
              appendCompleted = true;
              resolve();
            };
          }),
      );

      // Fire-and-forget, mirroring onLogChunk: do NOT await the chunk.
      void writer.appendChunk('run-1', 'test', 0, ['marker:OK'], Date.now());
      // Let appendChunk's synchronous part register the pending append.
      await Promise.resolve();

      let drained = false;
      const drainPromise = writer.drain('run-1').then(() => {
        drained = true;
      });

      // drain() must still be pending: the append has not been released.
      await new Promise((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      expect(appendCompleted).toBe(false);

      releaseAppend?.();
      await drainPromise;
      expect(drained).toBe(true);
      expect(appendCompleted).toBe(true);
    });

    it('resolves immediately when there are no pending appends for the run', async () => {
      await expect(writer.drain('unknown-run')).resolves.toBeUndefined();
    });

    it('forgets a run once its appends have settled', async () => {
      await writer.appendChunk('run-1', 'test', 0, ['line'], Date.now());
      // The append settled, so run-1's pending set is cleaned up.
      await expect(writer.drain('run-1')).resolves.toBeUndefined();
    });

    it('still drains when an append rejected (ordering, not error propagation)', async () => {
      (mockStorage.storage.appendStreaming as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('disk full'),
      );
      void writer.appendChunk('run-1', 'test', 0, ['line'], Date.now());
      await Promise.resolve();
      await expect(writer.drain('run-1')).resolves.toBeUndefined();
    });

    it('awaits pending appends then finalizes every path written in the run', async () => {
      const order: string[] = [];
      (mockStorage.storage.appendStreaming as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: string) => {
          order.push(`append:${p}`);
        },
      );
      (mockStorage.storage.finalize as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: string) => {
          order.push(`finalize:${p}`);
        },
      );

      await appendTwoSteps();
      await writer.drain('run-1');

      const step0 = 'executions/run-1/job-job-a/step-0.log';
      const step1 = 'executions/run-1/job-job-a/step-1.log';
      expect(mockStorage.storage.appendStreaming).toHaveBeenCalledWith(step0, expect.any(String));
      expect(mockStorage.storage.finalize).toHaveBeenCalledWith(step0);
      expect(mockStorage.storage.finalize).toHaveBeenCalledWith(step1);

      // Every append precedes every finalize (await-pending-then-finalize).
      const firstFinalize = order.findIndex((o) => o.startsWith('finalize:'));
      expect(firstFinalize).toBeGreaterThan(-1);
      expect(order.slice(0, firstFinalize).every((o) => o.startsWith('append:'))).toBe(true);
    });

    it('forgets a run path set after drain (no double finalize on re-drain)', async () => {
      await writer.appendChunk('run-1', 'job-a', 0, ['l1'], Date.now());
      await writer.drain('run-1');
      const callsAfterFirst = (mockStorage.storage.finalize as ReturnType<typeof vi.fn>).mock.calls
        .length;
      await writer.drain('run-1');
      expect((mockStorage.storage.finalize as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        callsAfterFirst,
      );
    });

    it('finalizes the paths of a run in parallel', async () => {
      const releases: Array<() => void> = [];
      (mockStorage.storage.finalize as ReturnType<typeof vi.fn>).mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
          }),
      );
      await appendTwoSteps();
      await writer.appendChunk('run-1', 'job-b', 0, ['l3'], Date.now());

      const drained = writer.drain('run-1');
      // fails-when: drain awaits each finalize before it starts the next, so a run with many
      // steps spends one object-store round trip per step before its terminal status.
      await vi.waitFor(() => expect(releases).toHaveLength(3));
      releases.forEach((release) => release());
      await drained;
    });

    it('finalizes every other path when one finalize rejects', async () => {
      (mockStorage.storage.finalize as ReturnType<typeof vi.fn>).mockImplementation(
        async (p: string) => {
          if (p.endsWith('step-0.log')) throw new Error('PutObject failed');
          mockStorage.finalized.push(p);
        },
      );
      await appendTwoSteps();

      await expect(writer.drain('run-1')).resolves.toBeUndefined();
      expect(mockStorage.finalized).toEqual(['executions/run-1/job-job-a/step-1.log']);
    });
  });

  describe('drainJob', () => {
    const flushIo = () => new Promise((resolve) => setImmediate(resolve));

    /** Hold the next `appendStreaming`; `release` lets it land. */
    function holdNextAppend() {
      const gate = { release: () => {} };
      (mockStorage.storage.appendStreaming as ReturnType<typeof vi.fn>).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            gate.release = resolve;
          }),
      );
      return gate;
    }

    it('awaits the pending appends of the job, then finalizes only its paths', async () => {
      await writer.appendChunk('run-1', 'job-a', 0, ['a0'], Date.now(), 'id-a');
      await writer.appendChunk('run-1', 'job-b', 0, ['b0'], Date.now(), 'id-b');
      const append = holdNextAppend();
      // The job's last chunk is still in flight when its terminal status arrives.
      void writer.appendChunk('run-1', 'job-a', 1, ['a1'], Date.now(), 'id-a');

      let drained = false;
      const drainJob = writer.drainJob('run-1', 'id-a', 'job-a').then(() => {
        drained = true;
      });
      await flushIo();
      // fails-when: the job seal runs before its last append lands, so that chunk's
      // segment is never sealed.
      expect(drained).toBe(false);
      expect(mockStorage.finalized).toEqual([]);

      append.release();
      await drainJob;
      expect(mockStorage.finalized.sort()).toEqual([
        'executions/run-1/job-job-a/step-0.log',
        'executions/run-1/job-job-a/step-1.log',
      ]);
    });

    it('awaits a chunk whose job name is still being resolved', async () => {
      let resolveName: (name: string) => void = () => {};
      const name = new Promise<string>((resolve) => {
        resolveName = resolve;
      });
      const write = name.then((jobName) =>
        writer.appendChunk('run-1', jobName, 0, ['last setup line'], Date.now(), 'id-a'),
      );
      writer.trackPending('run-1', 'id-a', write);

      let drained = false;
      const drainJob = writer.drainJob('run-1', 'id-a', 'job-a').then(() => {
        drained = true;
      });
      await flushIo();
      // fails-when: the job seal skips a chunk tracked by job id before its path exists.
      expect(drained).toBe(false);

      resolveName('job-a');
      await drainJob;
      expect(mockStorage.finalized).toEqual(['executions/run-1/job-job-a/step-0.log']);
    });

    it('seals a job with no logs without waiting on a sibling in-flight append', async () => {
      const siblingAppend = holdNextAppend();
      void writer.appendChunk('run-1', 'job-b', 0, ['b0'], Date.now(), 'id-b');

      let drained = false;
      const drainJob = writer.drainJob('run-1', 'id-a', 'job-a').then(() => {
        drained = true;
      });
      await flushIo();
      // fails-when: the job seal waits for every append of the run, so a skip cascade of N
      // jobs under the run lock waits N times on the sibling's object-store round trip.
      expect(drained).toBe(true);
      expect(mockStorage.finalized).toEqual([]);

      siblingAppend.release();
      await drainJob;
      // breaks-if-wrong: the sibling's own seal still waits for its append.
      let siblingDrained = false;
      const siblingHeld = holdNextAppend();
      void writer.appendChunk('run-1', 'job-b', 1, ['b1'], Date.now(), 'id-b');
      const siblingDrain = writer.drainJob('run-1', 'id-b', 'job-b').then(() => {
        siblingDrained = true;
      });
      await flushIo();
      expect(siblingDrained).toBe(false);
      siblingHeld.release();
      await siblingDrain;
      expect(mockStorage.finalized.sort()).toEqual([
        'executions/run-1/job-job-b/step-0.log',
        'executions/run-1/job-job-b/step-1.log',
      ]);
    });

    it('leaves the other jobs to the run drain, which does not finalize the job again', async () => {
      await writer.appendChunk('run-1', 'job-a', 0, ['a0'], Date.now());
      await writer.appendChunk('run-1', 'job-b', 0, ['b0'], Date.now());

      await writer.drainJob('run-1', 'id-a', 'job-a');
      expect(mockStorage.finalized).toEqual(['executions/run-1/job-job-a/step-0.log']);

      await writer.drain('run-1');
      // breaks-if-wrong: the run drain must still seal the job that had no job drain.
      expect(mockStorage.finalized).toEqual([
        'executions/run-1/job-job-a/step-0.log',
        'executions/run-1/job-job-b/step-0.log',
      ]);
    });

    it('seals a path again when the job writes to it after its drain', async () => {
      await writer.appendChunk('run-1', 'job-a', 0, ['attempt 1'], Date.now());
      await writer.drainJob('run-1', 'id-a', 'job-a');
      await writer.appendChunk('run-1', 'job-a', 0, ['attempt 2'], Date.now());

      await writer.drain('run-1');
      expect(mockStorage.finalized).toEqual([
        'executions/run-1/job-job-a/step-0.log',
        'executions/run-1/job-job-a/step-0.log',
      ]);
    });
  });
});

describe('LogWriter stream level', () => {
  let mockStorage: ReturnType<typeof createMockLogStorage>;
  let writer: LogWriter;

  beforeEach(() => {
    mockStorage = createMockLogStorage();
    writer = new LogWriter({ logStorage: mockStorage.storage });
  });

  function levelsOf(data: string): string[] {
    return data
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).level);
  }

  it('stamps the record level from the chunk stream', async () => {
    await writer.appendChunk(
      'run-1',
      'test',
      0,
      ['nft: Could not process rule'],
      Date.now(),
      'job-1',
      undefined,
      LogStream.enum.stderr,
    );

    expect(levelsOf(mockStorage.appended[0].data)).toEqual([LogStream.enum.stderr]);
  });

  it('defaults the record level to stdout when the chunk carries no stream', async () => {
    await writer.appendChunk('run-1', 'test', 0, ['ordinary progress'], Date.now());

    expect(levelsOf(mockStorage.appended[0].data)).toEqual([LogStream.enum.stdout]);
  });
});
