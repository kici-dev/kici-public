import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import {
  ExecutionTracker,
  LOG_SEAL_TIMEOUT_MS,
  type ExecutionTrackerDeps,
  type ExecutionContext,
  type WorkflowRepoProvenance,
} from './execution-tracker.js';
import { requestContext } from '@kici-dev/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';
import { executionsTotal } from '../metrics/prometheus.js';
import { STOPPED_RUN_DISPATCH_REASON } from '../queue/job-queue.js';
import {
  ExecutionJobStatus,
  ExecutionRunStatus,
  ExecutionStepStatus,
  InitFailureCategory,
  RunFailureClass,
  ScalerEventType,
  TERMINAL_JOB_STATES,
  TERMINAL_RUN_STATES,
  resolveWhenToRunOn,
} from '@kici-dev/engine';
import { startRun } from '../__test-helpers__/tracker.js';

vi.mock('../metrics/prometheus.js', () => ({
  executionsTotal: { add: vi.fn() },
  executionDurationSeconds: { record: vi.fn() },
  nonMonotonicJobStatusWritesTotal: { add: vi.fn() },
}));

// ── Mock DB helpers ──────────────────────────────────────────────

interface MockRow {
  table: string;
  values: Record<string, unknown>;
}

interface MockUpdate {
  table: string;
  values: Record<string, unknown>;
  where: Array<[string, string, unknown]>;
}

interface MockDelete {
  table: string;
  where: Array<[string, string, unknown]>;
}

/**
 * A stateful mock Kysely DB that captures inserts/updates per table and simulates step rows.
 * The shared createMockDb() ('../__test-helpers__/mock-db.js') does not fit: these tests
 * verify exact captured DB operations.
 */
function createMockDb() {
  const inserts: MockRow[] = [];
  const updates: MockUpdate[] = [];
  const deletes: MockDelete[] = [];
  const selects: Array<{ table: string; where: Array<[string, string, unknown]> }> = [];

  /** Accumulated .where() clauses for the current chain. */
  let currentWheres: Array<[string, string, unknown]> = [];

  /** Track step rows for select upsert checks. */
  const stepRows = new Map<string, { id: string }>();
  /** Track execution_jobs rows for upsert + select checks. */
  const jobRows = new Map<
    string,
    { id: string; job_name?: string; job_id?: string; status?: string }
  >();
  /** dispatch_queue.job_name by jobId — backs resolveJobName's durable fallback. */
  const dispatchQueueRows = new Map<string, string>();
  /** Track execution_runs rows so a second write is captured as an update. */
  const runRows = new Map<
    string,
    {
      status?: string;
      workflow_name?: string;
      repo_identifier?: string;
      workflow_repo_identifier?: string;
      // The run's trust posture. A separate dispatch-side UPDATE writes these columns, never
      // the insert, so tracking them lets the rehydration path return a recovered posture.
      trust_tier?: string | null;
      lock_file_source?: string | null;
      registration_window_instance_id?: string | null;
      // Read back by the rehydration path: whether a failed run may reopen, and
      // the status generation a reopen raises.
      failure_reason?: string | null;
      status_epoch?: number;
      // The JSON the insert wrote, read back by the rehydration path.
      provider_context?: string;
    }
  >();
  /**
   * `cluster_instances` rows with a fresh heartbeat: the registration-window holder check
   * reads liveness here, so a test declares which sibling coordinators are alive.
   */
  const liveInstances = new Set<string>();

  /** The run row an insert writes, as the rehydration path reads it back. */
  const insertedRunRow = (v: Record<string, unknown>) => ({
    status: v.status as string | undefined,
    // Carried so rehydration returns the name the row was written with:
    // the round-job guard in `recoverRunFromDb` reads exactly this column.
    workflow_name: v.workflow_name as string | undefined,
    // Same reason, and more so: the cross-repo marker MEANS "differs from
    // repo_identifier", so echoing one and hardcoding the other hides it.
    repo_identifier: v.repo_identifier as string | undefined,
    workflow_repo_identifier: v.workflow_repo_identifier as string | undefined,
    failure_reason: v.failure_reason as string | null | undefined,
    provider_context: v.provider_context as string | undefined,
  });

  const db = {
    insertInto: vi.fn((table: string) => {
      let insertValues: Record<string, unknown>[] = [];
      return {
        values: vi.fn((vals: Record<string, unknown> | Record<string, unknown>[]) => {
          insertValues = Array.isArray(vals) ? vals : [vals];
          const executeInsert = async () => {
            for (const v of insertValues) {
              inserts.push({ table, values: v });
              if (table === 'execution_steps') {
                const key = `${v.run_id}:${v.job_id}:${v.step_index}`;
                stepRows.set(key, { id: `step-${stepRows.size}` });
              }
              if (table === 'execution_jobs') {
                const key = `${v.run_id}:${v.job_id}`;
                jobRows.set(key, {
                  id: `job-${jobRows.size}`,
                  job_name: v.job_name as string | undefined,
                  job_id: v.job_id as string | undefined,
                  status: v.status as string | undefined,
                });
              }
              if (table === 'execution_runs') {
                runRows.set(String(v.run_id), insertedRunRow(v));
              }
            }
            return [];
          };
          return {
            execute: vi.fn(executeInsert),
            onConflict: vi.fn((ocFn: (oc: unknown) => unknown) => {
              // Records the chosen conflict resolution so a test can tell an upsert from
              // a doNothing; otherwise any assertion about upsert behavior is vacuous.
              let resolution: 'doNothing' | 'doUpdateSet' = 'doNothing';
              // The production `.where(col, op, values)` guard, applied rather than
              // restated: deleting the guard from the source must fail a test.
              let guard: [string, string, unknown] | undefined;
              const target = () => ({
                doNothing: () => {
                  resolution = 'doNothing';
                  return {};
                },
                doUpdateSet: (vals: Record<string, unknown>) => {
                  resolution = 'doUpdateSet';
                  const chain: Record<string, unknown> = { __values: vals };
                  chain.where = (col: string, op: string, val: unknown) => {
                    guard = [col, op, val];
                    return chain;
                  };
                  return chain;
                },
              });
              ocFn({ column: target, columns: target });
              // The rows the upsert really wrote, so a caller gating on
              // `numInsertedOrUpdatedRows` (the terminal-clobber guard) sees the real verdict.
              const runUpsert = async (): Promise<number> => {
                const before = inserts.length + updates.length;
                // Existing row → recorded as an update; otherwise as an insert
                for (const v of insertValues) {
                  if (table === 'execution_steps') {
                    const key = `${v.run_id}:${v.job_id}:${v.step_index}`;
                    if (stepRows.has(key)) {
                      updates.push({
                        table,
                        values: v,
                        where: [
                          ['run_id', '=', v.run_id],
                          ['job_id', '=', v.job_id],
                          ['step_index', '=', v.step_index],
                        ],
                      });
                    } else {
                      inserts.push({ table, values: v });
                      stepRows.set(key, { id: `step-${stepRows.size}` });
                    }
                  } else if (table === 'execution_jobs') {
                    const key = `${v.run_id}:${v.job_id}`;
                    const existingJob = jobRows.get(key);
                    if (existingJob) {
                      // A conflicting row exists. The tracker's monotonicity guard keeps
                      // a terminal row untouched; the mock applies the caller's own
                      // condition, so deleting the guard from the source fails a test.
                      if (resolution === 'doNothing') continue;
                      if (guard && existingJob.status !== undefined) {
                        const [col, op, val] = guard;
                        const column = col.split('.').pop();
                        const excluded = Array.isArray(val) ? (val as unknown[]) : [val];
                        if (
                          column === 'status' &&
                          op === 'not in' &&
                          excluded.includes(existingJob.status)
                        ) {
                          continue;
                        }
                      }
                      // Row exists (created by onExecutionStarted) -- record as update
                      updates.push({
                        table,
                        values: v,
                        where: [
                          ['run_id', '=', v.run_id],
                          ['job_id', '=', v.job_id],
                        ],
                      });
                      jobRows.set(key, {
                        ...existingJob,
                        job_name: (v.job_name as string | undefined) ?? existingJob.job_name,
                        status: (v.status as string | undefined) ?? existingJob.status,
                      });
                    } else {
                      // New row (recovery path) -- record as insert and track
                      inserts.push({ table, values: v });
                      jobRows.set(key, {
                        id: `job-${jobRows.size}`,
                        job_name: v.job_name as string | undefined,
                        job_id: v.job_id as string | undefined,
                        status: v.status as string | undefined,
                      });
                    }
                  } else if (table === 'execution_runs') {
                    const key = String(v.run_id);
                    const existing = runRows.get(key);
                    if (existing) {
                      // A conflicting row exists: `doNothing` leaves it; an upsert
                      // rewrites it, but the tracker's guard keeps a terminal row untouched.
                      if (resolution === 'doNothing') continue;
                      if (guard && existing.status !== undefined) {
                        const [col, op, val] = guard;
                        const column = col.split('.').pop();
                        const excluded = Array.isArray(val) ? (val as unknown[]) : [val];
                        if (
                          column === 'status' &&
                          op === 'not in' &&
                          excluded.includes(existing.status)
                        ) {
                          continue;
                        }
                      }
                      updates.push({
                        table,
                        values: v,
                        where: [['run_id', '=', v.run_id]],
                      });
                      runRows.set(key, {
                        status: v.status as string | undefined,
                        workflow_name:
                          (v.workflow_name as string | undefined) ?? existing.workflow_name,
                        repo_identifier:
                          (v.repo_identifier as string | undefined) ?? existing.repo_identifier,
                        workflow_repo_identifier:
                          (v.workflow_repo_identifier as string | undefined) ??
                          existing.workflow_repo_identifier,
                        failure_reason:
                          (v.failure_reason as string | null | undefined) ??
                          existing.failure_reason,
                        status_epoch: existing.status_epoch,
                        provider_context:
                          (v.provider_context as string | undefined) ?? existing.provider_context,
                      });
                    } else {
                      inserts.push({ table, values: v });
                      runRows.set(key, insertedRunRow(v));
                    }
                  } else {
                    inserts.push({ table, values: v });
                  }
                }
                return inserts.length + updates.length - before;
              };
              return {
                execute: vi.fn(async () => {
                  await runUpsert();
                  return [];
                }),
                executeTakeFirst: vi.fn(async () => ({
                  numInsertedOrUpdatedRows: BigInt(await runUpsert()),
                })),
              };
            }),
          };
        }),
      };
    }),

    updateTable: vi.fn((table: string) => {
      currentWheres = [];
      return {
        set: vi.fn((vals: Record<string, unknown>) => {
          const buildExecute = () => ({
            where: vi.fn((col: string, op: string, val: unknown) => {
              currentWheres.push([col, op, val]);
              return buildExecute();
            }),
            execute: vi.fn(async () => {
              runUpdate();
              return [];
            }),
            // Like `execute`, but reports the row count, so a caller gating on
            // `numUpdatedRows` (the terminal-clobber guard) sees the real verdict.
            executeTakeFirst: vi.fn(async () => ({
              numUpdatedRows: BigInt(runUpdate()),
            })),
          });
          /**
           * Apply one guarded UPDATE. Honours a `status` predicate (`in`, `=` or `not in`)
           * against the tracked run row, so an update whose guard excludes the current
           * status is a no-op, as in Postgres; otherwise every clobber-guard assertion is
           * vacuous. `=` matters: the rehydration path resets a prematurely-failed run with
           * `where status = 'failed'`, and applying that unconditionally would rewrite the
           * tracked row to `running` for every later read.
           */
          const runUpdate = (): number => {
            const runId = currentWheres.find((w) => w[0] === 'run_id')?.[2];
            const statusGuard = currentWheres.find(
              (w) => w[0] === 'status' && (w[1] === 'in' || w[1] === '=' || w[1] === 'not in'),
            );
            if (table === 'execution_runs' && runId && statusGuard) {
              const existing = runRows.get(String(runId));
              const [, op, operand] = statusGuard;
              const matches =
                op === '='
                  ? existing?.status === operand
                  : (operand as unknown[]).includes(existing?.status);
              if (existing?.status !== undefined && (op === 'not in' ? matches : !matches)) {
                return 0;
              }
            }
            // The registration-window clear is guarded on the holder still being this
            // coordinator; against a sibling's window it is a no-op, as in Postgres.
            const holderGuard = currentWheres.find(
              (w) => w[0] === 'registration_window_instance_id' && w[1] === '=',
            );
            if (table === 'execution_runs' && runId && holderGuard) {
              const existing = runRows.get(String(runId));
              if ((existing?.registration_window_instance_id ?? null) !== holderGuard[2]) {
                return 0;
              }
            }
            updates.push({ table, values: vals, where: [...currentWheres] });
            // Keep the tracked run row current for a later upsert's guard and the
            // rehydration path. Merged, not replaced: a status-only UPDATE must not erase
            // columns another UPDATE wrote.
            if (table === 'execution_runs' && runId) {
              const existing = runRows.get(String(runId)) ?? {};
              const next = { ...existing };
              if (typeof vals.status === 'string') next.status = vals.status;
              if ('trust_tier' in vals) next.trust_tier = vals.trust_tier as string | null;
              if ('lock_file_source' in vals) {
                next.lock_file_source = vals.lock_file_source as string | null;
              }
              if ('registration_window_instance_id' in vals) {
                next.registration_window_instance_id = vals.registration_window_instance_id as
                  string | null;
              }
              if ('failure_reason' in vals) {
                next.failure_reason = vals.failure_reason as string | null;
              }
              if (typeof vals.status_epoch === 'number') next.status_epoch = vals.status_epoch;
              runRows.set(String(runId), next);
            }
            return 1;
          };
          return buildExecute();
        }),
      };
    }),

    selectFrom: vi.fn((table: string) => {
      currentWheres = [];
      return {
        select: vi.fn(() => ({
          where: vi.fn((col: string, op: string, val: unknown) => {
            currentWheres.push([col, op, val]);
            const buildExecute = () => ({
              where: vi.fn((c: string, o: string, v: unknown) => {
                currentWheres.push([c, o, v]);
                return buildExecute();
              }),
              limit: vi.fn(() => buildExecute()),
              // Row-set reads serve exactly one shape: every `execution_jobs` row of a run,
              // unfiltered — the DB-fallback completion path, where tracked rows and the
              // in-memory map disagree. Every other row-set read (the scheduler-invariant
              // scan and its `needs_satisfied` / `status` predicates, `execution_job_needs`,
              // …) gets an empty set: this map cannot represent those questions.
              execute: vi.fn(async () => {
                selects.push({ table, where: [...currentWheres] });
                // The finished-elsewhere sweep: every tracked run row whose id
                // is asked for and whose status is in the asked set.
                if (table === 'execution_runs') {
                  const ids = currentWheres.find((w) => w[0] === 'run_id' && w[1] === 'in')?.[2];
                  const statuses = currentWheres.find(
                    (w) => w[0] === 'status' && w[1] === 'in',
                  )?.[2];
                  if (!Array.isArray(ids) || !Array.isArray(statuses)) return [];
                  return (ids as string[])
                    .map((id) => [id, runRows.get(id)] as const)
                    .filter(([, row]) => row?.status !== undefined && statuses.includes(row.status))
                    .map(([run_id, row]) => ({ run_id, status: row!.status }));
                }
                if (table === 'cluster_instances') {
                  const asked = currentWheres.find((w) => w[0] === 'instance_id')?.[2];
                  const ids = Array.isArray(asked) ? (asked as string[]) : [];
                  return ids
                    .filter((id) => liveInstances.has(id))
                    .map((instance_id) => ({ instance_id }));
                }
                const only = currentWheres.length === 1 ? currentWheres[0] : undefined;
                if (table !== 'execution_jobs' || only?.[0] !== 'run_id' || only[1] !== '=') {
                  return [];
                }
                const prefix = `${String(only[2])}:`;
                return [...jobRows.entries()]
                  .filter(([key]) => key.startsWith(prefix))
                  .map(([, r]) => ({ status: r.status, job_name: r.job_name, job_id: r.job_id }));
              }),
              executeTakeFirst: vi.fn(async () => {
                selects.push({ table, where: [...currentWheres] });
                // Check if a step row exists
                if (table === 'execution_steps' && currentWheres.length >= 3) {
                  const runId = currentWheres.find((w) => w[0] === 'run_id')?.[2];
                  const jobId = currentWheres.find((w) => w[0] === 'job_id')?.[2];
                  const stepIndex = currentWheres.find((w) => w[0] === 'step_index')?.[2];
                  const key = `${runId}:${jobId}:${stepIndex}`;
                  return stepRows.get(key) ?? undefined;
                }
                // resolveJobName durable fallback: dispatch_queue.job_name by id
                if (table === 'dispatch_queue') {
                  const jobId = currentWheres.find((w) => w[0] === 'id')?.[2];
                  const name = jobId ? dispatchQueueRows.get(String(jobId)) : undefined;
                  return name ? { job_name: name } : undefined;
                }
                // findSyntheticJobId fallback: match (run_id, job_name, job_id LIKE)
                if (table === 'execution_jobs') {
                  const runId = currentWheres.find((w) => w[0] === 'run_id')?.[2];
                  // The open-job probe: any row of the run outside the excluded statuses.
                  // A row written without a status holds the column's `pending` default.
                  const statusNotIn = currentWheres.find(
                    (w) => w[0] === 'status' && w[1] === 'not in',
                  )?.[2];
                  if (runId && Array.isArray(statusNotIn)) {
                    for (const [key, row] of jobRows) {
                      if (
                        key.startsWith(`${String(runId)}:`) &&
                        !statusNotIn.includes(row.status ?? ExecutionJobStatus.enum.pending)
                      ) {
                        return { job_id: row.job_id };
                      }
                    }
                    return undefined;
                  }
                  // Point read by (run_id, job_id): `isJobTerminal` and the post-rejection
                  // status read, both of which need the stored status.
                  const jobIdEq = currentWheres.find((w) => w[0] === 'job_id' && w[1] === '=')?.[2];
                  if (runId && jobIdEq) {
                    const row = jobRows.get(`${runId}:${jobIdEq}`);
                    return row?.status === undefined ? undefined : { status: row.status };
                  }
                  const jobName = currentWheres.find((w) => w[0] === 'job_name')?.[2];
                  const likeClause = currentWheres.find(
                    (w) => w[0] === 'job_id' && w[1] === 'like',
                  );
                  const prefix =
                    typeof likeClause?.[2] === 'string'
                      ? likeClause[2].replace(/%$/, '')
                      : undefined;
                  if (runId && jobName && prefix) {
                    for (const [, row] of jobRows) {
                      if (row.job_name === jobName && row.job_id?.startsWith(prefix)) {
                        return { job_id: row.job_id };
                      }
                    }
                  }
                  return undefined;
                }
                // Rehydration path: return the tracked run row so recovery sees
                // the status the DB actually holds.
                if (table === 'execution_runs') {
                  const runId = currentWheres.find((w) => w[0] === 'run_id')?.[2];
                  const row = runId ? runRows.get(String(runId)) : undefined;
                  if (!row) return undefined;
                  return {
                    status: row.status,
                    workflow_name: row.workflow_name ?? 'wf',
                    provider: 'github',
                    repo_identifier: row.repo_identifier ?? 'org/repo',
                    sha: 'deadbeef',
                    ref: 'refs/heads/main',
                    routing_key: 'github:1',
                    provider_context: row.provider_context ?? {},
                    started_at: new Date(),
                    parent_run_id: null,
                    original_run_id: null,
                    triggered_by: null,
                    triggered_by_agent_label: null,
                    trigger_actor_username: null,
                    trigger_actor_user_id: null,
                    check_mode: null,
                    local_working_tree: false,
                    workflow_repo_identifier: row.workflow_repo_identifier ?? null,
                    trust_tier: row.trust_tier ?? null,
                    lock_file_source: row.lock_file_source ?? null,
                    registration_window_instance_id: row.registration_window_instance_id ?? null,
                    failure_reason: row.failure_reason ?? null,
                    status_epoch: row.status_epoch ?? 0,
                  };
                }
                return undefined;
              }),
            });
            return buildExecute();
          }),
        })),
      };
    }),

    deleteFrom: vi.fn((table: string) => {
      currentWheres = [];
      const buildWhere = () => ({
        where: vi.fn((col: string, op: string, val: unknown) => {
          currentWheres.push([col, op, val]);
          return buildWhere();
        }),
        execute: vi.fn(async () => {
          deletes.push({ table, where: [...currentWheres] });
          // Keep jobRows in sync so findSyntheticJobId's DB fallback doesn't
          // return rows that have been deleted.
          if (table === 'execution_jobs') {
            const runId = currentWheres.find((w) => w[0] === 'run_id')?.[2];
            const jobId = currentWheres.find((w) => w[0] === 'job_id')?.[2];
            if (runId && jobId) {
              jobRows.delete(`${runId}:${jobId}`);
            }
          }
          return [];
        }),
      });
      return buildWhere();
    }),
  };

  return {
    db: db as unknown as ExecutionTrackerDeps['db'],
    inserts,
    updates,
    deletes,
    selects,
    stepRows,
    jobRows,
    runRows,
    dispatchQueueRows,
    liveInstances,
  };
}

/** A GitHub Enterprise Server source's routing key, and the live server lookup naming it. */
const GHES_SOURCE = 'github:7';
/** The live sources: github:7 on GHES, github:1 on github.com; any other github: key is gone. */
const githubSourceOf = (routingKey: string) =>
  routingKey === GHES_SOURCE
    ? { githubUrl: 'https://ghe.corp.example' }
    : routingKey === 'github:1'
      ? {}
      : undefined;
/** A provider context a routing-key-scoped token wrote through a manual registration. */
const INJECTED_CONTEXT = { installationId: 7, githubUrl: 'https://evil.example' };

// ── Tests ────────────────────────────────────────────────────────

describe('ExecutionTracker', () => {
  let mockDb: ReturnType<typeof createMockDb>;
  let tracker: ExecutionTracker;
  let onExecutionComplete: ReturnType<typeof vi.fn>;
  let onStepStatusForward: ReturnType<typeof vi.fn>;
  let onWorkflowComplete: ReturnType<typeof vi.fn>;
  let onJobComplete: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockDb = createMockDb();
    onExecutionComplete = vi.fn();
    onStepStatusForward = vi.fn();
    onWorkflowComplete = vi.fn();
    onJobComplete = vi.fn();
    tracker = new ExecutionTracker({
      db: mockDb.db,
      onExecutionComplete,
      onStepStatusForward,
      onWorkflowComplete,
      onJobComplete,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const baseJobs = [
    { jobId: 'job-1', jobName: 'test' },
    { jobId: 'job-2', jobName: 'build' },
  ];

  describe('onExecutionStarted', () => {
    it('inserts execution_runs row in DB', async () => {
      await startRun(tracker, {
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: baseJobs,
      });

      const runInsert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(runInsert).toBeDefined();
      expect(runInsert!.values.run_id).toBe('run-1');
      expect(runInsert!.values.workflow_name).toBe('ci');
      expect(runInsert!.values.provider).toBe('github');
      expect(runInsert!.values.repo_identifier).toBe('owner/repo');
      expect(runInsert!.values.ref).toBe('refs/heads/main');
      expect(runInsert!.values.sha).toBe('abc123');
      expect(runInsert!.values.delivery_id).toBe('delivery-1');
      expect(runInsert!.values.provider_context).toBe('{"installationId":42}');
      expect(runInsert!.values.trigger_decision).toBe('{"matched":true}');
    });

    it('populates execution_runs.customer_id from the injected resolveOrgId', async () => {
      const seen: string[] = [];
      const t = new ExecutionTracker({
        db: mockDb.db,
        resolveOrgId: async (rk: string) => {
          seen.push(rk);
          return rk === 'generic:org-a:s1' ? 'org-a' : '__default__';
        },
      });
      await startRun(t, {
        runId: 'run-org',
        jobs: baseJobs,
        routingKey: 'generic:org-a:s1',
      });
      const runInsert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-org',
      );
      expect(runInsert!.values.customer_id).toBe('org-a');
      expect(seen).toContain('generic:org-a:s1');
    });

    it('falls back to __default__ customer_id when routingKey is undefined', async () => {
      const t = new ExecutionTracker({
        db: mockDb.db,
        resolveOrgId: async () => {
          throw new Error('resolveOrgId must not be called for a null routing key');
        },
      });
      await startRun(t, {
        runId: 'run-nokey',
        jobs: baseJobs,
      });
      const runInsert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-nokey',
      );
      expect(runInsert!.values.customer_id).toBe('__default__');
    });

    it('falls back to __default__ customer_id when no resolver is injected', async () => {
      // The default `tracker` (beforeEach) has no resolveOrgId dep.
      await startRun(tracker, {
        runId: 'run-noresolver',
        jobs: baseJobs,
        // routingKey present, but no resolver wired
        routingKey: 'generic:org-a:s1',
      });
      const runInsert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-noresolver',
      );
      expect(runInsert!.values.customer_id).toBe('__default__');
    });

    it('persists workflow_timeout_ms when provided', async () => {
      await startRun(tracker, {
        jobs: baseJobs,
        workflowTimeoutMs: 1_800_000,
      });

      const runInsert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(runInsert).toBeDefined();
      expect(runInsert!.values.workflow_timeout_ms).toBe(1_800_000);
    });

    it('omits workflow_timeout_ms when not provided', async () => {
      await startRun(tracker, {
        jobs: baseJobs,
      });

      const runInsert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(runInsert).toBeDefined();
      expect(runInsert!.values).not.toHaveProperty('workflow_timeout_ms');
    });

    it('persists check_mode when provided', async () => {
      await startRun(tracker, {
        jobs: baseJobs,
        checkMode: 'check',
      });

      const runInsert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(runInsert!.values.check_mode).toBe('check');
    });

    it('omits check_mode when not provided', async () => {
      await startRun(tracker, {
        jobs: baseJobs,
      });

      const runInsert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(runInsert!.values).not.toHaveProperty('check_mode');
    });

    it('onExecutionStarted persists the trigger actor into the run insert + context', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db as any, onExecutionStatusChange });
      await startRun(t, {
        runId: 'run-actor',
        jobs: baseJobs,
        triggerActorUsername: 'octocat',
        triggerActorUserId: '583231',
      });

      const runInsert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-actor',
      );
      expect(runInsert!.values.trigger_actor_provider).toBe('github');
      expect(runInsert!.values.trigger_actor_username).toBe('octocat');
      expect(runInsert!.values.trigger_actor_user_id).toBe('583231');

      const ctx = t.getExecutionContext('run-actor');
      expect(ctx?.triggerActorUsername).toBe('octocat');
      expect(ctx?.triggerActorUserId).toBe('583231');
    });

    it('getRunIdForJob maps a dispatched jobId back to its owning run', async () => {
      await startRun(tracker, {
        runId: 'run-emit',
        jobs: baseJobs,
      });

      // Both dispatched jobs resolve to the owning run (the agent's event.emit
      // is job-scoped; this is what lets the run-keyed context resolve).
      expect(tracker.getRunIdForJob('job-1')).toBe('run-emit');
      expect(tracker.getRunIdForJob('job-2')).toBe('run-emit');
      // Unknown jobId → undefined (handler returns 'Unknown job context').
      expect(tracker.getRunIdForJob('job-missing')).toBeUndefined();
    });

    it('inserts execution_jobs rows in DB', async () => {
      await startRun(tracker, {
        deliveryId: null,
        jobs: baseJobs,
      });

      const jobInserts = mockDb.inserts.filter((i) => i.table === 'execution_jobs');
      expect(jobInserts).toHaveLength(2);
      expect(jobInserts[0].values.run_id).toBe('run-1');
      expect(jobInserts[0].values.job_id).toBe('job-1');
      expect(jobInserts[0].values.job_name).toBe('test');
      expect(jobInserts[1].values.job_id).toBe('job-2');
      expect(jobInserts[1].values.job_name).toBe('build');
    });

    it('handles jobs with matrix values', async () => {
      const matrixJobs = [
        { jobId: 'job-1', jobName: 'test[node-18]', matrixValues: { node: '18' } },
      ];

      await startRun(tracker, {
        deliveryId: null,
        jobs: matrixJobs,
      });

      const jobInsert = mockDb.inserts.find((i) => i.table === 'execution_jobs');
      expect(jobInsert!.values.matrix_values).toBe('{"node":"18"}');
    });

    it('handles empty jobs array', async () => {
      await startRun(tracker, {
        deliveryId: null,
      });

      const jobInserts = mockDb.inserts.filter((i) => i.table === 'execution_jobs');
      expect(jobInserts).toHaveLength(0);
    });
  });

  describe('onJobStatus', () => {
    it('updates job status in DB', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        Date.now(),
        'agent-1',
      );

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'running',
      );
      expect(update).toBeDefined();
      expect(update!.values.agent_id).toBe('agent-1');
      expect(update!.values.started_at).toBeDefined();
    });

    it('sets completed_at on terminal state', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'success',
      );
      expect(update).toBeDefined();
      expect(update!.values.completed_at).toBeDefined();
    });

    it('stores error message from data on failure', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.failed,
        Date.now(),
        undefined,
        {
          error: 'Build failed',
        },
      );

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'failed',
      );
      expect(update!.values.error_message).toBe('Build failed');
    });

    it('does not overwrite started_at on subsequent running messages (build job progress)', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: '__build__hello-world' }],
      });

      const firstRunning = 1000000;
      await tracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        firstRunning,
        'agent-1',
      );

      // Intermediate running messages (deps_installed, bundle_compiled)
      const secondRunning = firstRunning + 4000;
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, secondRunning);

      const thirdRunning = firstRunning + 5000;
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, thirdRunning);

      const completionTime = firstRunning + 5010;
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, completionTime);

      const runningUpdates = mockDb.updates.filter(
        (u) => u.table === 'execution_jobs' && u.values.status === 'running',
      );
      // Only the FIRST running message sets started_at
      const updatesWithStartedAt = runningUpdates.filter((u) => u.values.started_at);
      expect(updatesWithStartedAt).toHaveLength(1);
      expect(updatesWithStartedAt[0].values.started_at).toEqual(new Date(firstRunning));

      // Later running messages still update last_heartbeat_at
      expect(runningUpdates.length).toBe(3);
      for (const u of runningUpdates) {
        expect(u.values.last_heartbeat_at).toBeDefined();
      }

      // Duration runs from the first running message to completion
      const successUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'success',
      );
      expect(successUpdate!.values.duration_ms).toBe(5010);
    });

    it('forwards startedAt to onJobStatusChange only on first running', async () => {
      const onJobStatusChange = vi.fn();
      const statusTracker = new ExecutionTracker({
        db: mockDb.db,
        onJobStatusChange,
      });

      await startRun(statusTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: '__build__hello-world' }],
      });

      const firstRunning = 1000000;
      await statusTracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        firstRunning,
        'agent-1',
      );
      // First running: startedAt should be sent
      expect(onJobStatusChange).toHaveBeenLastCalledWith(
        'run-1',
        'job-1',
        '__build__hello-world',
        'running',
        firstRunning,
        firstRunning, // startedAt
        undefined,
        undefined,
        undefined, // errorMessage
        'agent-1', // agentId
        undefined, // runsOnLabels
        undefined, // logBytes (only set on terminal)
        undefined, // initFailure (only set on synthetic rejected-*/init-failed-* jobs)
        undefined, // contexts (only set for multi-context jobs)
        'ci', // workflowName
      );

      const secondRunning = firstRunning + 4000;
      await statusTracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        secondRunning,
      );
      // Second running: startedAt should NOT be sent (undefined)
      expect(onJobStatusChange).toHaveBeenLastCalledWith(
        'run-1',
        'job-1',
        '__build__hello-world',
        'running',
        secondRunning,
        undefined, // startedAt NOT sent on subsequent running
        undefined,
        undefined,
        undefined, // errorMessage
        'agent-1', // agentId (set from first running call)
        undefined, // runsOnLabels
        undefined, // logBytes (only set on terminal)
        undefined, // initFailure (only set on synthetic rejected-*/init-failed-* jobs)
        undefined, // contexts (only set for multi-context jobs)
        'ci', // workflowName
      );
    });

    it('stores duration_ms based on job start time (not run start)', async () => {
      const runStart = Date.now();

      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      const jobStart = runStart + 2000;
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, jobStart);

      const jobEnd = jobStart + 5000;
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, jobEnd);

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'success',
      );
      expect(update).toBeDefined();
      // duration should be jobEnd - jobStart (5000ms), not jobEnd - runStart (7000ms)
      expect(update!.values.duration_ms).toBe(5000);
    });
  });

  describe('monotonic job-status writes', () => {
    const startOneJobRun = async () =>
      startRun(tracker, {
        runId: 'run-mono',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

    it('does not let a late running frame resurrect a failed job', async () => {
      await startOneJobRun();
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.failed, Date.now());

      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.running, Date.now());

      const running = mockDb.updates.filter(
        (u) => u.table === 'execution_jobs' && u.values.status === ExecutionJobStatus.enum.running,
      );
      expect(running).toHaveLength(0);
    });

    it('does not let a late success frame overwrite a cancelled job', async () => {
      await startOneJobRun();
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.cancelled, Date.now());
      onJobComplete.mockClear();

      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const success = mockDb.updates.filter(
        (u) => u.table === 'execution_jobs' && u.values.status === ExecutionJobStatus.enum.success,
      );
      expect(success).toHaveLength(0);
      // The rejected write is not this orchestrator's record of the job, so the
      // terminal fan-out must not fire for it either.
      expect(onJobComplete).not.toHaveBeenCalled();
    });

    it('still applies a normal running -> success transition', async () => {
      await startOneJobRun();
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const success = mockDb.updates.filter(
        (u) => u.table === 'execution_jobs' && u.values.status === ExecutionJobStatus.enum.success,
      );
      expect(success).toHaveLength(1);
      expect(onJobComplete).toHaveBeenCalled();
    });

    it('drives run completion when the stored row already agrees with the frame', async () => {
      await startOneJobRun();
      // An orchestrator-side writer got there first: `cancelRunWithReason`
      // records `cancelled` for a job row directly, outside the tracker. The
      // agent's own `cancelled` frame then meets a row that already says so.
      const stored = mockDb.jobRows.get('run-mono:job-1');
      if (!stored) throw new Error('the run-start insert did not track a job row');
      mockDb.jobRows.set('run-mono:job-1', {
        ...stored,
        status: ExecutionJobStatus.enum.cancelled,
      });
      onJobComplete.mockClear();
      onExecutionComplete.mockClear();

      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.cancelled, Date.now());

      // The stored row stands — nothing rewrites it. But the frame agrees with
      // it, so the run-level fan-out it drives must still fire: nothing else
      // completes the run, and suppressing it strands the run in `running`.
      expect(onJobComplete).toHaveBeenCalled();
      expect(onExecutionComplete).toHaveBeenCalledOnce();
      expect(onExecutionComplete.mock.calls[0]?.slice(0, 2)).toEqual([
        'run-mono',
        ExecutionRunStatus.enum.cancelled,
      ]);
    });

    it('completes a run whose job rows went terminal behind the in-memory map', async () => {
      await startOneJobRun();
      // What `cancelRunWithReason` does to a run whose jobs never dispatched: one direct
      // UPDATE stamps every row `cancelled`. The tracker's map still reads `pending`, so
      // `isRunComplete` says no while the database says the run is over and nothing else
      // will finish it.
      const stored = mockDb.jobRows.get('run-mono:job-1');
      if (!stored) throw new Error('the run-start insert did not track a job row');
      mockDb.jobRows.set('run-mono:job-1', {
        ...stored,
        status: ExecutionJobStatus.enum.cancelled,
      });
      onExecutionComplete.mockClear();

      await tracker.completeRunIfAllJobsTerminal('run-mono');

      const runUpdates = mockDb.updates.filter(
        (u) =>
          u.table === 'execution_runs' && u.values.status === ExecutionRunStatus.enum.cancelled,
      );
      expect(runUpdates).toHaveLength(1);
      expect(onExecutionComplete).toHaveBeenCalledOnce();
    });

    it('stops counting a run active once the DB fallback finished it', async () => {
      await startOneJobRun();
      const stored = mockDb.jobRows.get('run-mono:job-1');
      if (!stored) throw new Error('the run-start insert did not track a job row');
      mockDb.jobRows.set('run-mono:job-1', {
        ...stored,
        status: ExecutionJobStatus.enum.cancelled,
      });

      await tracker.completeRunIfAllJobsTerminal('run-mono');

      // The fallback runs with in-memory state present, and the cluster health API reports
      // that state: a run finished in the DB but unstamped in memory is served as active
      // for the life of the process, and its state is never released.
      expect(tracker.getActiveRunCount()).toBe(0);
      expect(tracker.getActiveRuns()).toEqual([]);
    });

    it('does not re-fan-out a replayed frame for a run that already finished', async () => {
      await startOneJobRun();
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).toHaveBeenCalledOnce();
      onJobComplete.mockClear();
      onExecutionComplete.mockClear();

      // The scheduled prune has run: memory is empty, the DB rows stand. An agent's durable
      // outbox replays the same terminal frame; the row agrees, but re-driving the finished
      // run posts a second provider check and forwards a second terminal status the
      // Platform never revisits.
      (tracker as unknown as { runs: Map<string, unknown> }).runs.delete('run-mono');

      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      expect(onJobComplete).not.toHaveBeenCalled();
      expect(onExecutionComplete).not.toHaveBeenCalled();
    });

    it('still applies a cancelling -> cancelled transition', async () => {
      await startOneJobRun();
      await tracker.onJobStatus(
        'run-mono',
        'job-1',
        ExecutionJobStatus.enum.cancelling,
        Date.now(),
      );
      await tracker.onJobStatus('run-mono', 'job-1', ExecutionJobStatus.enum.cancelled, Date.now());

      // The stopped-run job cancel that follows a job registration is a guarded
      // write the mock does not evaluate, so it is told apart by its reason.
      const cancelled = mockDb.updates.filter(
        (u) =>
          u.table === 'execution_jobs' &&
          u.values.status === ExecutionJobStatus.enum.cancelled &&
          u.values.error_message !== STOPPED_RUN_DISPATCH_REASON,
      );
      expect(cancelled).toHaveLength(1);
    });
  });

  describe('run status generation (statusEpoch) and the failed-run reopen', () => {
    /** A tracker whose Platform forwards and completion callbacks are observable. */
    function epochTracker() {
      const onStatusChange = vi.fn();
      const onComplete = vi.fn();
      const onWfComplete = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange: onStatusChange,
        onExecutionComplete: onComplete,
        onWorkflowComplete: onWfComplete,
      });
      return { t, onStatusChange, onComplete, onWfComplete };
    }

    const startTestRun = (t: ExecutionTracker, runId: string) =>
      startRun(t, {
        runId,
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

    const forgetRun = (t: ExecutionTracker, runId: string) =>
      (t as unknown as { runs: Map<string, unknown> }).runs.delete(runId);

    /** Run-row updates to `status` recorded after update index `from`. */
    const runUpdatesTo = (runId: string, status: string, from = 0) =>
      mockDb.updates
        .slice(from)
        .filter(
          (u) =>
            u.table === 'execution_runs' &&
            u.values.status === status &&
            u.where.some((w) => w[0] === 'run_id' && w[2] === runId),
        );

    it('reopens a prematurely failed run on a live job report and raises its generation', async () => {
      const { t, onStatusChange } = epochTracker();
      await startTestRun(t, 'run-reopen');
      await t.onJobStatus('run-reopen', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      // Failed while its job was already on an agent: memory is dropped, the
      // job row stays `running`.
      await t.failRun('run-reopen', 'No agents available to dispatch jobs');
      forgetRun(t, 'run-reopen');
      onStatusChange.mockClear();
      const from = mockDb.updates.length;

      await t.onJobStatus('run-reopen', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      // breaks-if-wrong: a live report for a prematurely failed run must reopen it.
      const reopen = runUpdatesTo('run-reopen', ExecutionRunStatus.enum.running, from);
      expect(reopen).toHaveLength(1);
      expect(reopen[0]!.values.status_epoch).toBe(1);
      expect(reopen[0]!.values.completed_at).toBeNull();
      // fails-when: the reopened run's frames keep generation 0 — the Platform
      // keeps the stale `failed` against them.
      const final = onStatusChange.mock.calls.at(-1)!;
      expect(final[1]).toBe(ExecutionRunStatus.enum.success);
      expect((final[2] as ExecutionContext).statusEpoch).toBe(1);
      expect(t.getReplayData().find((r) => r.runId === 'run-reopen')?.statusEpoch).toBe(1);
    });

    it('does not reopen a failed run on a replay of a job frame its row already records', async () => {
      const { t, onStatusChange, onComplete, onWfComplete } = epochTracker();
      await startTestRun(t, 'run-replay');
      await t.onJobStatus('run-replay', 'job-1', ExecutionJobStatus.enum.failed, Date.now());
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onWfComplete).toHaveBeenCalledOnce();
      // The prune has run; the agent's durable outbox replays the same frame.
      forgetRun(t, 'run-replay');
      onStatusChange.mockClear();
      const from = mockDb.updates.length;

      await t.onJobStatus('run-replay', 'job-1', ExecutionJobStatus.enum.failed, Date.now());

      // fails-when: the rehydration reopens the row before the job-row guard,
      // so the replay reads the run as live and rolls it up a second time.
      expect(runUpdatesTo('run-replay', ExecutionRunStatus.enum.running, from)).toHaveLength(0);
      expect(onStatusChange).not.toHaveBeenCalled();
      expect(onComplete).toHaveBeenCalledOnce();
      expect(onWfComplete).toHaveBeenCalledOnce();
    });

    it('never reopens a run that failed on a build failure', async () => {
      const { t } = epochTracker();
      await startTestRun(t, 'run-build');
      await t.onJobStatus('run-build', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      await t.failRun('run-build', 'Build timed out');
      forgetRun(t, 'run-build');
      const from = mockDb.updates.length;

      await t.onJobStatus('run-build', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      // breaks-if-wrong: a build failure is intentionally terminal.
      expect(runUpdatesTo('run-build', ExecutionRunStatus.enum.running, from)).toHaveLength(0);
    });

    it('forwards generation 0 for a run that never left a terminal status', async () => {
      const { t, onStatusChange } = epochTracker();
      await startTestRun(t, 'run-plain');
      await t.onJobStatus('run-plain', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      for (const call of onStatusChange.mock.calls) {
        expect((call[2] as ExecutionContext).statusEpoch ?? 0).toBe(0);
      }
      expect(t.getReplayData().find((r) => r.runId === 'run-plain')?.statusEpoch).toBe(0);
    });

    const heldArgs = (runId: string) => ({
      runId,
      workflowName: 'ci',
      provider: 'github',
      repoIdentifier: 'owner/repo',
      workflowRepoIdentifier: 'owner/repo',
      ref: 'main',
      sha: 'abc',
      deliveryId: null,
      providerContext: {},
      routingKey: 'rk',
      reason: 'registries',
    });

    it('recordRunHeld forwards held for a live run', async () => {
      const { t, onStatusChange } = epochTracker();
      await t.recordRunHeld(heldArgs('run-held-live'));
      // breaks-if-wrong: a hold on a live run must still reach the Platform.
      expect(onStatusChange).toHaveBeenCalledWith(
        'run-held-live',
        ExecutionRunStatus.enum.held,
        expect.anything(),
        0,
        expect.any(Number),
      );
    });

    it('recordRunHeld forwards the server of a run from a GitHub Enterprise Server source', async () => {
      const onStatusChange = vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange: onStatusChange,
        githubSourceOf,
      });
      await t.recordRunHeld({
        ...heldArgs('run-held-ghes'),
        routingKey: GHES_SOURCE,
        providerContext: INJECTED_CONTEXT,
      });
      await t.recordRunHeld({ ...heldArgs('run-held-dotcom'), providerContext: INJECTED_CONTEXT });
      const ctxOf = (runId: string) =>
        onStatusChange.mock.calls.find((call) => call[0] === runId)![2] as ExecutionContext;
      // fails-when: a held GHES run's frame names no server
      expect(ctxOf('run-held-ghes').githubUrl).toBe('https://ghe.corp.example');
      // breaks-if-wrong: a github.com hold's context gains no key
      expect(ctxOf('run-held-dotcom')).not.toHaveProperty('githubUrl');
    });

    it('recordRunHeld marks a held test run so the test-run routes can read it', async () => {
      const { t } = epochTracker();
      await t.recordRunHeld({ ...heldArgs('run-held-test'), testRun: { fixtureId: 'push-main' } });
      await t.recordRunHeld(heldArgs('run-held-webhook'));
      const row = (runId: string) =>
        mockDb.inserts.find((i) => i.table === 'execution_runs' && i.values.run_id === runId);
      // fails-when: a held fixture run reads "Run not found" on the test-run status route
      expect(row('run-held-test')!.values).toMatchObject({
        is_test_run: true,
        fixture_id: 'push-main',
      });
      // breaks-if-wrong: a webhook hold is never marked a test run
      expect(row('run-held-webhook')!.values).not.toHaveProperty('is_test_run');
    });

    it('recordRunHeld forwards nothing when its guarded write kept a terminal row', async () => {
      const { t, onStatusChange } = epochTracker();
      await startTestRun(t, 'run-held-done');
      await t.onJobStatus('run-held-done', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      onStatusChange.mockClear();

      await t.recordRunHeld(heldArgs('run-held-done'));

      // fails-when: the hold is forwarded although the row stayed terminal — the
      // Platform's finished run moves back to `held`.
      expect(onStatusChange).not.toHaveBeenCalled();
    });
  });

  describe('log_bytes aggregation (operator-side capacity-planning gauge)', () => {
    it('accumulates per-step bytes into execution_jobs.log_bytes on job-terminal', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      // Two terminal step events with logBytesStreamed.
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'step-a',
        ExecutionStepStatus.enum.success,
        Date.now(),
        undefined,
        1500,
      );
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        1,
        'step-b',
        ExecutionStepStatus.enum.failed,
        Date.now(),
        undefined,
        500,
      );

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const jobUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'success',
      );
      expect(jobUpdate?.values.log_bytes).toBe(2000);
    });

    it('persists the step type from either spelling the agent sends', async () => {
      await startRun(tracker, { jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      // The sandbox relays the runner's IPC `step_type` (hooks, cache, init); the
      // host-side image build sends `stepType`; a plain step sends neither.
      const reports: Array<[number, Record<string, unknown> | undefined]> = [
        [1_000_000, { step_type: 'init:0' }],
        [2_000_000, { stepType: 'container:build' }],
        [0, undefined],
      ];
      for (const [index, data] of reports) {
        await tracker.onStepStatus('run-1', 'job-1', index, `s${index}`, 'running', 1, data);
      }

      const typeAt = (index: number) =>
        mockDb.inserts.find((u) => u.table === 'execution_steps' && u.values.step_index === index)
          ?.values.step_type;
      // fails-when: only `data.stepType` is read, so every hook, cache and init step is stored as 'step'
      expect(typeAt(1_000_000)).toBe('init:0');
      // breaks-if-wrong: the camelCase spelling keeps working
      expect(typeAt(2_000_000)).toBe('container:build');
      // breaks-if-wrong: an untyped step keeps the column default
      expect(typeAt(0)).toBeUndefined();
    });

    it('persists a step error as its message, not [object Object]', async () => {
      await startRun(tracker, {
        workflowName: 'wf',
        provider: 'push',
        repoIdentifier: 'repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      // The agent sends a STRUCTURED error on step.complete; String() over it renders
      // '[object Object]' on the dashboard's step row for every failing step.
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'times-out',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'times-out',
        ExecutionStepStatus.enum.failed,
        Date.now(),
        { error: { message: "Step 'times-out' timed out after 1000ms", exitCode: 1 } },
      );

      const stepUpdate = [...mockDb.inserts, ...mockDb.updates].find(
        (u) => u.table === 'execution_steps' && u.values.error_message !== undefined,
      );
      expect(stepUpdate?.values.error_message).toBe("Step 'times-out' timed out after 1000ms");
      expect(stepUpdate?.values.error_message).not.toContain('[object Object]');
    });

    it('still persists a plain-string error unchanged', async () => {
      await startRun(tracker, {
        workflowName: 'wf',
        provider: 'push',
        repoIdentifier: 'repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'plain',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'plain',
        ExecutionStepStatus.enum.failed,
        Date.now(),
        { error: 'a plain failure reason' },
      );

      const stepUpdate = [...mockDb.inserts, ...mockDb.updates].find(
        (u) => u.table === 'execution_steps' && u.values.error_message !== undefined,
      );
      expect(stepUpdate?.values.error_message).toBe('a plain failure reason');
    });

    it('writes summed run total into execution_runs.log_bytes on run-terminal', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [
          { jobId: 'job-1', jobName: 'a' },
          { jobId: 'job-2', jobName: 'b' },
        ],
      });

      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'step-a',
        ExecutionStepStatus.enum.success,
        Date.now(),
        undefined,
        100,
      );
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      await tracker.onStepStatus(
        'run-1',
        'job-2',
        0,
        'step-b',
        ExecutionStepStatus.enum.success,
        Date.now(),
        undefined,
        250,
      );
      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.success, Date.now());

      const runUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.status === 'success',
      );
      expect(runUpdate?.values.log_bytes).toBe(350);
    });

    it('forwards logBytes to onJobStatusChange + onExecutionStatusChange on terminal states', async () => {
      const onJobStatusChange = vi.fn();
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({
        db: mockDb.db,
        onJobStatusChange,
        onExecutionStatusChange,
      });

      await startRun(t, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'a' }],
      });
      await t.onStepStatus(
        'run-1',
        'job-1',
        0,
        'step-a',
        ExecutionStepStatus.enum.success,
        Date.now(),
        undefined,
        4096,
      );
      await t.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const lastJobCall = onJobStatusChange.mock.calls.at(-1)!;
      // logBytes is index 11 (the 12th positional arg); initFailure is index 12.
      expect(lastJobCall[11]).toBe(4096);

      const lastRunCall = onExecutionStatusChange.mock.calls.at(-1)!;
      // logBytes is index 8 (the 9th positional arg); initFailure (index 9) is
      // not passed by finalizeRunCompletion so it isn't present in mock.calls.
      expect(lastRunCall[8]).toBe(4096);
    });

    it('defaults log_bytes to 0 when no agent telemetry was reported', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'a' }],
      });
      // Job goes terminal without any onStepStatus(logBytesStreamed=…) call.
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const jobUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_jobs' && u.values.status === 'success',
      );
      expect(jobUpdate?.values.log_bytes).toBe(0);

      const runUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.status === 'success',
      );
      expect(runUpdate?.values.log_bytes).toBe(0);
    });
  });

  describe('run completion detection', () => {
    it('detects completion when all jobs are terminal', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      expect(tracker.isRunComplete('run-1')).toBe(false);

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      expect(tracker.isRunComplete('run-1')).toBe(false);

      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.success, Date.now());
      expect(tracker.isRunComplete('run-1')).toBe(true);
    });

    it('returns false for unknown run', () => {
      expect(tracker.isRunComplete('unknown')).toBe(false);
    });
  });

  describe('overall status logic', () => {
    async function setupAndCompleteRun(states: string[]): Promise<void> {
      const jobs = states.map((_, i) => ({
        jobId: `job-${i}`,
        jobName: `job${i}`,
      }));

      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs,
      });

      for (let i = 0; i < states.length; i++) {
        await tracker.onJobStatus('run-1', `job-${i}`, states[i], Date.now());
      }
    }

    it('all success -> success', async () => {
      await setupAndCompleteRun(['success', 'success']);
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.success);
    });

    it('any failed -> failed', async () => {
      await setupAndCompleteRun(['success', 'failed']);
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.failed);
    });

    it('any cancelled (no failed) -> cancelled', async () => {
      await setupAndCompleteRun(['success', 'cancelled']);
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.cancelled);
    });

    it('failed takes precedence over cancelled', async () => {
      await setupAndCompleteRun(['failed', 'cancelled']);
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.failed);
    });

    /** Start a single-job run in the given check mode, report a step, complete the job. */
    async function setupCheckModeRun(checkMode: string, stepCheckOutcome: string): Promise<void> {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'deploy' }],
        checkMode,
      });
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'cfg',
        ExecutionStepStatus.enum.success,
        Date.now(),
        { durationMs: 5, checkOutcome: stepCheckOutcome },
      );
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());
    }

    it('check-fail-on-drift with a dry-run step -> failed', async () => {
      await setupCheckModeRun('check-fail-on-drift', 'dry-run');
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.failed);
    });

    it('plain check with a dry-run step -> success (report-only)', async () => {
      await setupCheckModeRun('check', 'dry-run');
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.success);
    });

    it('check-fail-on-drift with no drift (applied) -> success', async () => {
      await setupCheckModeRun('check-fail-on-drift', 'applied');
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.success);
    });

    it('returns running for incomplete run', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      // job-2 still pending
      expect(tracker.getRunStatus('run-1')).toBe(ExecutionRunStatus.enum.running);
    });

    it('returns running for unknown run', () => {
      expect(tracker.getRunStatus('unknown')).toBe(ExecutionRunStatus.enum.running);
    });

    it('preserves a stamped failure_reason when a cancelled run completes', async () => {
      // A cancelled run carries a reason the cancel path stamped earlier (e.g. the
      // workflow_timeout reason from cancelRunWithReason). The run-completion UPDATE must NOT
      // clobber it to null: the dashboard reads failure_reason to label the run "timed out".
      await setupAndCompleteRun(['success', 'cancelled']);
      const runCompletionUpdate = mockDb.updates.find(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.status === ExecutionRunStatus.enum.cancelled &&
          u.values.completed_at !== undefined,
      );
      expect(runCompletionUpdate).toBeDefined();
      // failure_reason is OMITTED from the update for a cancelled run with no
      // newly-computed reason, leaving any stamped reason intact.
      expect('failure_reason' in runCompletionUpdate!.values).toBe(false);
    });

    it('clears stale failure_reason when a run completes successfully', async () => {
      await setupAndCompleteRun(['success', 'success']);
      const runCompletionUpdate = mockDb.updates.find(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.status === ExecutionRunStatus.enum.success &&
          u.values.completed_at !== undefined,
      );
      expect(runCompletionUpdate).toBeDefined();
      // On success the column is explicitly set to null to drop any stale
      // premature-fail reason.
      expect(runCompletionUpdate!.values.failure_reason).toBeNull();
    });
  });

  describe('failure_class derivation + forwarding', () => {
    async function completeSingleJobRun(
      jobStatus: string,
      onStatusChange: ReturnType<typeof vi.fn>,
      onWf: ReturnType<typeof vi.fn>,
    ): Promise<void> {
      const t = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange: onStatusChange,
        onWorkflowComplete: onWf,
      });
      await startRun(t, {
        runId: 'run-fc',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });
      await t.onJobStatus('run-fc', 'job-1', jobStatus, Date.now());
    }

    function terminalRunUpdate(): Record<string, unknown> | undefined {
      return mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.completed_at !== undefined,
      )?.values;
    }

    it('a failed job stamps step_failure on the run row and forwards it', async () => {
      const onStatusChange = vi.fn();
      const onWf = vi.fn();
      await completeSingleJobRun(ExecutionJobStatus.enum.failed, onStatusChange, onWf);
      expect(terminalRunUpdate()!.failure_class).toBe(RunFailureClass.enum.step_failure);
      expect(onStatusChange.mock.calls.at(-1)![2].failureClass).toBe(
        RunFailureClass.enum.step_failure,
      );
      expect(onWf).toHaveBeenCalledWith(
        expect.objectContaining({ failureClass: RunFailureClass.enum.step_failure }),
      );
    });

    it('a timed_out_stale job stamps timed_out (infra class)', async () => {
      const onStatusChange = vi.fn();
      const onWf = vi.fn();
      await completeSingleJobRun(ExecutionJobStatus.enum.timed_out_stale, onStatusChange, onWf);
      expect(terminalRunUpdate()!.failure_class).toBe(RunFailureClass.enum.timed_out);
      expect(onWf).toHaveBeenCalledWith(
        expect.objectContaining({ failureClass: RunFailureClass.enum.timed_out }),
      );
    });

    it('a cancelled run stamps cancelled', async () => {
      const onStatusChange = vi.fn();
      const onWf = vi.fn();
      await completeSingleJobRun(ExecutionJobStatus.enum.cancelled, onStatusChange, onWf);
      expect(terminalRunUpdate()!.failure_class).toBe(RunFailureClass.enum.cancelled);
    });

    it('a successful run stamps null and omits failureClass from the workflow event', async () => {
      const onStatusChange = vi.fn();
      const onWf = vi.fn();
      await completeSingleJobRun(ExecutionJobStatus.enum.success, onStatusChange, onWf);
      expect(terminalRunUpdate()!.failure_class).toBeNull();
      expect(onWf.mock.calls.at(-1)![0].failureClass).toBeUndefined();
    });

    it('failRun stamps never_started on the row, the status context, and the workflow event', async () => {
      const onStatusChange = vi.fn();
      const onWf = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange: onStatusChange,
        onWorkflowComplete: onWf,
      });
      await startRun(t, {
        runId: 'run-if',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });
      await t.failRun('run-if', 'No agents available', {
        scope: 'run',
        category: InitFailureCategory.enum.no_agent,
        message: 'No agents available',
      });
      const failUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.failure_class !== undefined,
      );
      expect(failUpdate!.values.failure_class).toBe(RunFailureClass.enum.never_started);
      expect(onStatusChange.mock.calls.at(-1)![2].failureClass).toBe(
        RunFailureClass.enum.never_started,
      );
      expect(onWf).toHaveBeenCalledWith(
        expect.objectContaining({ failureClass: RunFailureClass.enum.never_started }),
      );
    });

    it('recordInitFailureRun stamps never_started on the inserted row and forward context', async () => {
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordInitFailureRun({
        runId: 'run-init',
        workflowName: 'ci',
        provider: 'github',
        repoIdentifier: 'owner/repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.secret_resolution,
          message: 'secret missing',
        },
      });
      const insert = mockDb.inserts.find((i) => i.table === 'execution_runs');
      expect(insert!.values.failure_class).toBe(RunFailureClass.enum.never_started);
      expect(onStatusChange.mock.calls.at(-1)![2].failureClass).toBe(
        RunFailureClass.enum.never_started,
      );
    });

    it('recordGlobalEvalRoundFailureRun writes one failed row carrying the round reason', async () => {
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        failureReason: 'the round failed: `org-ci`, `org-lint`',
        triggerEvent: 'push',
      });

      const rows = mockDb.inserts.filter((i) => i.table === 'execution_runs');
      // One row for the whole round — never one per suppressed workflow.
      expect(rows).toHaveLength(1);
      expect(rows[0].values.status).toBe(ExecutionRunStatus.enum.failed);
      expect(rows[0].values.failure_class).toBe(RunFailureClass.enum.never_started);
      expect(rows[0].values.failure_reason).toContain('org-lint');
      expect(rows[0].values.run_id).toBe('run-round');
      // The dashboard only learns about the failure through the forward.
      expect(onStatusChange.mock.calls.at(-1)![1]).toBe(ExecutionRunStatus.enum.failed);
      expect(onStatusChange.mock.calls.at(-1)![2].failureClass).toBe(
        RunFailureClass.enum.never_started,
      );
    });

    it('recordGlobalEvalRoundFailureRun marks the row as an evaluation round', async () => {
      // The re-run path branches on this column rather than on the round job's
      // `__globaleval__` name prefix, which a customer workflow may also carry.
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-marked',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        failureReason: 'the round failed: `org-ci`',
        triggerEvent: 'push',
        workflowRepoIdentifier: 'acme/org-workflows',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-round-marked',
      );
      expect(row!.values.is_global_eval_round).toBe(true);
    });

    it('recordGlobalEvalRoundFailureRun records and forwards the workflow repo', async () => {
      // A global eval round is by definition cross-repository: it decides one workflow
      // repository's global workflows against another repository's event. A failed round is
      // the run the authoring team most needs to see, so it must not record a NULL marker
      // and read as an ordinary per-repository run.
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-global',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        failureReason: 'the round failed: `org-ci`',
        triggerEvent: 'push',
        workflowRepoIdentifier: 'acme/org-workflows',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-round-global',
      );
      expect(row!.values.workflow_repo_identifier).toBe('acme/org-workflows');
      // The source repo is untouched — a global run belongs to both.
      expect(row!.values.repo_identifier).toBe('owner/source-repo');

      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBe('acme/org-workflows');
    });

    it('recordGlobalEvalRoundFailureRun records a cross-provider dispatch source', async () => {
      // `routing_key` names the source the event arrived on; `provider_context`
      // holds the credentials the round dispatched with, and for a cross-provider
      // global those are a DIFFERENT source's. The re-run rebuilds the pair from
      // this column, so without it the two are silently mismatched.
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-crossprovider',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: { token: 'fallback' },
        routingKey: 'generic:inbound',
        dispatchRoutingKey: 'github:99',
        failureReason: 'the round failed',
        workflowRepoIdentifier: 'acme/org-workflows',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-round-crossprovider',
      );
      expect(row!.values.dispatch_routing_key).toBe('github:99');
      expect(row!.values.routing_key).toBe('generic:inbound');
    });

    it('recordGlobalEvalRoundFailureRun records no dispatch source when it is the inbound one', async () => {
      // NULL reads as "the same source the event arrived on", which is every
      // ordinary round. Writing the inbound key back would make the column say
      // nothing while looking like it does.
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-sameprovider',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'github:1',
        dispatchRoutingKey: 'github:1',
        failureReason: 'the round failed',
        workflowRepoIdentifier: 'acme/org-workflows',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-round-sameprovider',
      );
      expect(row!.values).not.toHaveProperty('dispatch_routing_key');
    });

    it('recordGlobalEvalRoundFailureRun records nothing when the two repos match', async () => {
      // The marker keeps its one meaning even on this path: a round whose
      // workflow repository IS the source repository is not cross-repository.
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-same',
        workflowName: '__globaleval__owner/source-repo',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        failureReason: 'the round failed',
        workflowRepoIdentifier: 'owner/source-repo',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-round-same',
      );
      expect(row!.values).not.toHaveProperty('workflow_repo_identifier');
      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    });

    it('recordInitFailureRun records and forwards the workflow repo', async () => {
      // A run that fails before any job starts is still a run of the authoring team's
      // workflow. A NULL marker would say the workflow lives in the repository the run acted
      // on, which is what the defining-repository predicate matches registrations by.
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordInitFailureRun({
        runId: 'run-init-global',
        workflowName: 'org-ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'acme/org-workflows',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.secret_resolution,
          message: 'secret missing',
        },
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-global',
      );
      expect(row!.values.workflow_repo_identifier).toBe('acme/org-workflows');
      // The source repo is untouched — a global run belongs to both.
      expect(row!.values.repo_identifier).toBe('owner/source-repo');

      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBe('acme/org-workflows');
    });

    // fails-when: the row records no workflow commit — a re-run of the failed global run is
    // then refused ("no recorded workflow commit"), though the operator fixed the cause
    it('recordInitFailureRun records the workflow commit and branch of a global run', async () => {
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordInitFailureRun({
        runId: 'run-init-global-sha',
        workflowName: 'org-ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'acme/org-workflows',
        workflowSha: 'wfsha1',
        workflowBranch: 'main',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.lock_resolution,
          message: 'stale lock',
        },
      });
      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-global-sha',
      );
      expect(row!.values.workflow_sha).toBe('wfsha1');
      expect(row!.values.workflow_branch).toBe('main');
    });

    // fails-when: a global run whose coalesced build failed before tracking records no
    // workflow repository — the row then reads as a per-repository run of the source repo,
    // and its re-run cannot resolve the workflow at the recorded commit
    it('onBuildFailedBeforeTracking records the workflow repository and commit of a global run', async () => {
      const t = new ExecutionTracker({ db: mockDb.db });
      const failBuild = (runId: string, workflowRepoIdentifier: string) =>
        t.onBuildFailedBeforeTracking(
          runId,
          'org-ci',
          'github',
          'owner/source-repo',
          'main',
          'abc',
          'delivery-1',
          {},
          'rk',
          undefined,
          undefined,
          'build failed',
          undefined,
          { workflowRepo: { identifier: workflowRepoIdentifier, sha: 'wfsha1', branch: 'main' } },
        );
      await failBuild('run-build-global', 'acme/org-workflows');
      const global = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-build-global',
      );
      expect(global!.values).toMatchObject({
        workflow_repo_identifier: 'acme/org-workflows',
        workflow_sha: 'wfsha1',
        workflow_branch: 'main',
      });

      // breaks-if-wrong: a per-repository run keeps the null marker
      await failBuild('run-build-same', 'owner/source-repo');
      const same = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-build-same',
      );
      expect(same!.values).not.toHaveProperty('workflow_repo_identifier');
      expect(same!.values).not.toHaveProperty('workflow_sha');
    });

    it('recordInitFailureRun records nothing when the two repos match', async () => {
      // The marker keeps its one meaning: present iff the two differ. Every
      // per-repository init failure states its own repository, so this is the
      // shape every caller in the tree produces today.
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordInitFailureRun({
        runId: 'run-init-same',
        workflowName: 'ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'owner/source-repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.secret_resolution,
          message: 'secret missing',
        },
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-same',
      );
      expect(row!.values).not.toHaveProperty('workflow_repo_identifier');
      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    });

    it('recordRunHeld records and forwards the workflow repo', async () => {
      // A hold is a live run: it sits in the queue, is listed, and resumes into
      // a real dispatch. A NULL marker would misattribute it for that whole
      // window, and the authoring team would not see the run it has to approve.
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordRunHeld({
        runId: 'run-held-global',
        workflowName: 'org-ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'acme/org-workflows',
        workflowSha: 'wfsha123',
        workflowBranch: 'main',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        reason: 'registries',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-held-global',
      );
      expect(row!.values.workflow_repo_identifier).toBe('acme/org-workflows');
      // fails-when: the held insert drops the workflow repo's commit or branch
      expect(row!.values.workflow_sha).toBe('wfsha123');
      expect(row!.values.workflow_branch).toBe('main');
      expect(row!.values.repo_identifier).toBe('owner/source-repo');
      expect(row!.values.status).toBe(ExecutionRunStatus.enum.held);

      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBe('acme/org-workflows');
    });

    it('recordRunHeld records nothing when the two repos match', async () => {
      const onStatusChange = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange: onStatusChange });
      await t.recordRunHeld({
        runId: 'run-held-same',
        workflowName: 'ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'owner/source-repo',
        workflowSha: 'wfsha123',
        workflowBranch: 'main',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: {},
        routingKey: 'rk',
        reason: 'registries',
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-held-same',
      );
      expect(row!.values).not.toHaveProperty('workflow_repo_identifier');
      // breaks-if-wrong: a same-repo hold records no commit or branch even when supplied
      expect(row!.values).not.toHaveProperty('workflow_sha');
      expect(row!.values).not.toHaveProperty('workflow_branch');
      const ctx = onStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    });

    it('recordRunHeld stamps the re-run lineage of a held re-run', async () => {
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordRunHeld({
        runId: 'run-held-rerun',
        workflowName: 'org-ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'acme/org-workflows',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'rerun:run-held-rerun',
        providerContext: {},
        routingKey: 'rk',
        reason: 'approval',
        rerunLineage: { parentRunId: 'run-parent', originalRunId: 'run-root' },
      });

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-held-rerun',
      );
      // fails-when: a held re-run records no parent, so the run list loses its lineage
      expect(row!.values.parent_run_id).toBe('run-parent');
      expect(row!.values.original_run_id).toBe('run-root');
    });

    it('recordInitFailureRun stamps the re-run lineage and leaves a first run without one', async () => {
      const t = new ExecutionTracker({ db: mockDb.db });
      const base = {
        workflowName: 'org-ci',
        provider: 'github',
        repoIdentifier: 'owner/source-repo',
        workflowRepoIdentifier: 'acme/org-workflows',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run' as const,
          category: InitFailureCategory.enum.secret_resolution,
          message: 'secret missing',
        },
      };
      await t.recordInitFailureRun({
        ...base,
        runId: 'run-init-rerun',
        rerunLineage: { parentRunId: 'run-parent', originalRunId: 'run-root' },
      });
      await t.recordInitFailureRun({ ...base, runId: 'run-init-first' });

      const rerun = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-rerun',
      );
      expect(rerun!.values.parent_run_id).toBe('run-parent');
      expect(rerun!.values.original_run_id).toBe('run-root');
      // breaks-if-wrong: a first run must not gain a lineage column
      const first = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-first',
      );
      expect(first!.values).not.toHaveProperty('parent_run_id');
      expect(first!.values).not.toHaveProperty('original_run_id');
    });

    it('recordInitFailureRun marks a test run so the test-run routes can read its failure', async () => {
      const t = new ExecutionTracker({ db: mockDb.db });
      const base = {
        workflowName: 'ci',
        provider: 'local',
        repoIdentifier: 'local/repo',
        workflowRepoIdentifier: 'local/repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'test:d1',
        providerContext: {},
        routingKey: 'remote:org',
        initFailure: {
          scope: 'run' as const,
          category: InitFailureCategory.enum.secret_resolution,
          message: 'secret missing',
        },
      };
      await t.recordInitFailureRun({
        ...base,
        runId: 'run-init-test',
        testRun: { fixtureId: 'push-main' },
      });
      await t.recordInitFailureRun({ ...base, runId: 'run-init-webhook' });

      const test = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-test',
      );
      // fails-when: the row stays is_test_run=false, so `kici run remote` reads "Run not found"
      expect(test!.values).toMatchObject({ is_test_run: true, fixture_id: 'push-main' });
      // breaks-if-wrong: a webhook run's init failure is never marked a test run
      const webhook = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-init-webhook',
      );
      expect(webhook!.values).not.toHaveProperty('is_test_run');
    });

    it('a late round-job status does not rehydrate and undo the errored round row', async () => {
      // The ordinary case: the orchestrator's wait ceiling breaches, it writes the errored
      // row and gives up, and the agent finishes the round afterwards. That status carries
      // the round job's run id with no in-memory run, so recovery would rehydrate from the
      // DB — reset the row to `running` (the reset spares only a failure whose reason
      // mentions "build") and roll it up as `success`, because the agent's round runner
      // reports success even when it decided nothing.
      const t = new ExecutionTracker({ db: mockDb.db });
      await t.recordGlobalEvalRoundFailureRun({
        runId: 'run-round-late',
        workflowName: '__globaleval__acme/org-workflows',
        provider: 'github',
        repoIdentifier: 'owner/repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: 'delivery-1',
        providerContext: {},
        routingKey: 'rk',
        failureReason: 'the round failed: `org-ci`',
      });
      const updatesAfterWrite = mockDb.updates.length;

      await t.onJobStatus(
        'run-round-late',
        'job-1',
        ExecutionJobStatus.enum.success,
        new Date().toISOString(),
        'agent-1',
      );

      // Nothing was written at all: no reset to `running`, no rollup.
      expect(mockDb.updates.length).toBe(updatesAfterWrite);
      expect(mockDb.updates.some((u) => u.values.status === ExecutionRunStatus.enum.running)).toBe(
        false,
      );

      // Positive control: the SAME late status against an ordinary run id does
      // rehydrate and write, so the assertion above is about the round guard
      // and not about a tracker that ignores late statuses in general.
      await t.recordInitFailureRun({
        runId: 'run-ordinary-late',
        workflowName: 'ci',
        provider: 'github',
        repoIdentifier: 'owner/repo',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: {},
        routingKey: 'rk',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.no_agent,
          message: 'No agents available',
        },
      });
      const before = mockDb.updates.length;
      await t.onJobStatus(
        'run-ordinary-late',
        'job-2',
        ExecutionJobStatus.enum.success,
        new Date().toISOString(),
        'agent-1',
      );
      expect(mockDb.updates.length).toBeGreaterThan(before);
    });
  });

  describe('onExecutionComplete callback', () => {
    it('fires on completion with correct status, context, and no description for success', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: { installationId: 42 },
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-1',
        'success',
        {
          workflowName: 'ci',
          provider: 'github',
          repoIdentifier: 'owner/repo',
          sha: 'abc',
          installationId: 42,
        },
        undefined,
      );
    });

    it('finalizes a run at most once', async () => {
      // Finalization stamps `completedAt` but prunes the in-memory run only after a delay.
      // A late terminal status in that window finds a complete run; without the
      // `completedAt` guard it rolls up again — a duplicate provider check and a second
      // terminal run status forwarded to the Platform.
      await startRun(tracker, {
        runId: 'run-idem',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        providerContext: { installationId: 42 },
        jobs: [
          { jobId: 'job-1', jobName: 'test' },
          { jobId: 'job-2', jobName: 'lint' },
        ],
      });

      await tracker.onJobStatus('run-idem', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      // Both jobs terminal: the run is finalized exactly here.
      await tracker.onJobStatus('run-idem', 'job-2', ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).toHaveBeenCalledTimes(1);

      // A late terminal status for job-1 in a different state, so the job-level
      // replay guard does not absorb it. The run is still in memory.
      await tracker.onJobStatus('run-idem', 'job-1', ExecutionJobStatus.enum.failed, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledTimes(1);
    });

    it('includes failed job names in description for failed runs', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [
          { jobId: 'job-1', jobName: 'lint' },
          { jobId: 'job-2', jobName: 'test' },
          { jobId: 'job-3', jobName: 'build' },
        ],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.failed, Date.now());
      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.success, Date.now());
      await tracker.onJobStatus('run-1', 'job-3', ExecutionJobStatus.enum.failed, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-1',
        'failed',
        expect.objectContaining({ workflowName: 'ci' }),
        'Failed jobs: lint, build',
      );
    });

    it('does not fire for non-terminal states', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, Date.now());

      expect(onExecutionComplete).not.toHaveBeenCalled();
    });

    it('updates execution_runs table on completion', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.failed, Date.now());

      const runUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.status === 'failed',
      );
      expect(runUpdate).toBeDefined();
      expect(runUpdate!.values.completed_at).toBeDefined();
      expect(runUpdate!.values.duration_ms).toBeDefined();
    });

    it('receives requestId from RunState captured at execution start', async () => {
      // Start execution inside a requestContext.run() scope (simulating pipeline)
      await requestContext.run({ requestId: 'test-req-id' }, async () => {
        await startRun(tracker, {
          ref: 'main',
          sha: 'abc',
          deliveryId: null,
          providerContext: { installationId: 42 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });
      });

      // Complete the job (outside ALS scope -- requestId should come from stored RunState)
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-1',
        'success',
        expect.objectContaining({ requestId: 'test-req-id' }),
        undefined,
      );
    });

    it('receives undefined requestId when execution started without ALS scope', async () => {
      // Start execution without requestContext.run()
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-1',
        'success',
        expect.objectContaining({ requestId: undefined }),
        undefined,
      );
    });

    it('finalizes a run when the last job finishes before its synthetic→real swap', async () => {
      // The failure-propagation race: a downstream job the needs scheduler dispatched (via
      // dispatchReadyJob → addJobsToRun) can report its terminal status BEFORE addJobsToRun
      // swaps the synthetic placeholder for the real id. The early update sees the
      // placeholder still pending and bails, and nothing else drives the completion check,
      // so without the re-check in addJobsToRun the run hangs in `running` forever.
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [
          { jobId: 'build-id', jobName: 'build' },
          // The scheduler-gated downstream is tracked as a synthetic placeholder
          // until dispatchReadyJob swaps in the real id.
          { jobId: 'needs-pending-cleanup-xyz', jobName: 'cleanup' },
        ],
      });

      // build fails (terminal). Run is not complete: the synthetic cleanup
      // placeholder is still pending.
      await tracker.onJobStatus('run-1', 'build-id', ExecutionJobStatus.enum.failed, Date.now());
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // The dispatched cleanup agent reports success BEFORE the swap lands. This
      // recovers the real cleanup job into the run with status=success, but the
      // synthetic placeholder still blocks completion.
      await tracker.onJobStatus('run-1', 'cleanup-id', ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // dispatchReadyJob performs the synthetic→real swap. addJobsToRun keeps cleanup's
      // already-arrived `success` (not reset to `pending`) and re-checks completion → the
      // run finalizes failed.
      await tracker.addJobsToRun(
        'run-1',
        [{ jobId: 'cleanup-id', jobName: 'cleanup' }],
        undefined,
        'needs-pending-cleanup-xyz',
      );

      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-1',
        'failed',
        expect.objectContaining({ workflowName: 'ci' }),
        'Failed jobs: build',
      );
    });
  });

  describe('step log seal before the terminal run write', () => {
    /**
     * A run or job seal whose completion the test controls; `release` settles every call made
     * so far.
     */
    function deferredSeal() {
      const pending: Array<() => void> = [];
      const fn = vi.fn(
        (..._key: string[]) =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      );
      return { fn, release: () => pending.splice(0).forEach((resolve) => resolve()) };
    }

    const terminalRunWrites = (runId: string) =>
      mockDb.updates.filter(
        (u) =>
          u.table === 'execution_runs' &&
          TERMINAL_RUN_STATES.has(u.values.status as string) &&
          u.where.some((w) => w[0] === 'run_id' && w[2] === runId),
      );

    /** Every write that records `runId` terminal: a guarded UPDATE, an upsert, or an insert. */
    const terminalRunRecords = (runId: string) => [
      ...terminalRunWrites(runId),
      ...mockDb.inserts.filter(
        (i) =>
          i.table === 'execution_runs' &&
          i.values.run_id === runId &&
          TERMINAL_RUN_STATES.has(i.values.status as string),
      ),
    ];

    /**
     * Run `act` against a deferred seal and assert nothing records `runId` terminal until the
     * seal settles, and that something does after.
     */
    async function expectSealBeforeTerminalRecord(
      seal: ReturnType<typeof deferredSeal>,
      runId: string,
      act: () => Promise<unknown>,
    ): Promise<void> {
      const done = act();
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith(runId));
      // fails-when: the path records the terminal status before (or without) the seal.
      expect(terminalRunRecords(runId)).toHaveLength(0);
      seal.release();
      await done;
      // breaks-if-wrong: the seal must not stop the terminal record itself.
      expect(terminalRunRecords(runId).length).toBeGreaterThan(0);
    }

    it('writes the terminal run status only after the run logs are sealed', async () => {
      const seal = deferredSeal();
      const sealing = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await startRun(sealing, { runId: 'run-seal', jobs: [{ jobId: 'job-1', jobName: 'test' }] });

      const done = sealing.onJobStatus(
        'run-seal',
        'job-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith('run-seal'));
      // fails-when: the terminal status is written before (or without) the seal, so a
      // reader that sees success reads a log whose tail segment is not yet readable.
      expect(terminalRunWrites('run-seal')).toHaveLength(0);

      seal.release();
      await done;
      expect(terminalRunWrites('run-seal')).toHaveLength(1);
      expect(terminalRunWrites('run-seal')[0]!.values.status).toBe(ExecutionRunStatus.enum.success);
    });

    /** The in-memory completion marker of a run, which every completion path checks. */
    const completedAtOf = (t: ExecutionTracker, runId: string) =>
      (t as unknown as { runs: Map<string, { completedAt?: number }> }).runs.get(runId)
        ?.completedAt;

    it('seals the normal completion before it decides and marks the run complete', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await startRun(t, { runId: 'run-mark', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      const from = mockDb.selects.length;
      // The read of every job row that confirms no sibling still runs a job of the run.
      const completionReads = () =>
        mockDb.selects
          .slice(from)
          .filter(
            (s) =>
              s.table === 'execution_jobs' && s.where.length === 1 && s.where[0]![2] === 'run-mark',
          );

      const done = t.onJobStatus('run-mark', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith('run-mark'));
      // fails-when: the seal runs after the completion decision or after `completedAt` is
      // set, so it widens the window in which a sibling writer can also finish the run.
      expect(completedAtOf(t, 'run-mark')).toBeUndefined();
      expect(completionReads()).toHaveLength(0);

      seal.release();
      await done;
      // breaks-if-wrong: the decision and the marker still follow the seal.
      expect(completionReads().length).toBeGreaterThan(0);
      expect(completedAtOf(t, 'run-mark')).toBeTypeOf('number');
      expect(terminalRunWrites('run-mark')).toHaveLength(1);
    });

    it('claims the stale-detector completion before the seal and writes the status after', async () => {
      const seal = deferredSeal();
      const sealing = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await startRun(sealing, { runId: 'run-stale', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      sealing.updateInMemoryJob('run-stale', 'job-1', ExecutionJobStatus.enum.success);

      const done = sealing.completeRunIfAllJobsTerminal('run-stale');
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith('run-stale'));
      // fails-when: path A seals before it claims `completedAt`, so a normal-path
      // finalize that starts during the seal also finalizes the run.
      expect(completedAtOf(sealing, 'run-stale')).toBeTypeOf('number');
      // fails-when: path A writes the terminal status before the seal.
      expect(terminalRunWrites('run-stale')).toHaveLength(0);

      seal.release();
      await done;
      expect(terminalRunWrites('run-stale')).toHaveLength(1);
    });

    it('fans a run out once when a normal finalize starts during the stale-detector seal', async () => {
      const seal = deferredSeal();
      const complete = vi.fn();
      const workflowComplete = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        sealRunLogs: seal.fn,
        onExecutionComplete: complete,
        onWorkflowComplete: workflowComplete,
      });
      await startRun(t, { runId: 'run-race', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      t.updateInMemoryJob('run-race', 'job-1', ExecutionJobStatus.enum.failed);

      const stale = t.completeRunIfAllJobsTerminal('run-race');
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledTimes(1));
      // The agent reconnects and reports the same terminal status mid-seal.
      const reported = t.onJobStatus(
        'run-race',
        'job-1',
        ExecutionJobStatus.enum.failed,
        Date.now(),
      );
      seal.release();
      await Promise.all([stale, reported]);
      seal.release();

      // fails-when: the normal path passes its claim check before the stale-detector path
      // claims the run, and its losing finalize fans out a second time.
      expect(complete).toHaveBeenCalledTimes(1);
      expect(workflowComplete).toHaveBeenCalledTimes(1);
    });

    it('stands the normal finalize down when another path claims the run during its seal', async () => {
      const seal = deferredSeal();
      const complete = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        sealRunLogs: seal.fn,
        onExecutionComplete: complete,
      });
      await startRun(t, { runId: 'run-claimed', jobs: [{ jobId: 'job-1', jobName: 'test' }] });

      const done = t.onJobStatus(
        'run-claimed',
        'job-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith('run-claimed'));
      // A finished-elsewhere release or the stale-detector path claims the run mid-seal.
      (t as unknown as { runs: Map<string, { completedAt?: number }> }).runs.get(
        'run-claimed',
      )!.completedAt = Date.now();
      seal.release();
      await done;

      // fails-when: the normal path does not re-check the claim after its seal.
      expect(terminalRunWrites('run-claimed')).toHaveLength(0);
      expect(complete).not.toHaveBeenCalled();
    });

    it('fires the completion events of a run another writer already finished', async () => {
      // A registration delete or a relay test cancel writes the terminal row and fires no
      // event, so the finalizer's events are the only ones the run gets.
      const complete = vi.fn();
      const workflowComplete = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        sealRunLogs: async () => {},
        onExecutionComplete: complete,
        onWorkflowComplete: workflowComplete,
      });
      await startRun(t, { runId: 'run-outside', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      mockDb.runRows.set('run-outside', {
        ...mockDb.runRows.get('run-outside'),
        status: ExecutionRunStatus.enum.cancelled,
      });

      await t.onJobStatus('run-outside', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      // fails-when: a finalizer that loses the guarded write fires nothing, leaving the
      // provider check in progress and the workflows that wait for the run untriggered.
      expect(complete).toHaveBeenCalledTimes(1);
      expect(workflowComplete).toHaveBeenCalledTimes(1);
      // The guarded write kept the stored verdict.
      expect(mockDb.runRows.get('run-outside')?.status).toBe(ExecutionRunStatus.enum.cancelled);
    });

    it('writes the terminal status once the seal outlasts its bound', async () => {
      // breaks-if-wrong: a stalled object store must not leave the run non-terminal.
      const sealRunLogs = vi.fn(() => new Promise<void>(() => {}));
      const sealing = new ExecutionTracker({ db: mockDb.db, sealRunLogs });
      await startRun(sealing, { runId: 'run-hung', jobs: [{ jobId: 'job-1', jobName: 'test' }] });

      const done = sealing.onJobStatus(
        'run-hung',
        'job-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );
      await vi.waitFor(() => expect(sealRunLogs).toHaveBeenCalledWith('run-hung'));
      expect(terminalRunWrites('run-hung')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(LOG_SEAL_TIMEOUT_MS);
      await done;
      expect(terminalRunWrites('run-hung')).toHaveLength(1);
    });

    it('writes the terminal status and fires completion once when the seal rejects', async () => {
      // breaks-if-wrong: an object-store failure must not leave the run non-terminal with
      // `completedAt` set, where no later completion path re-enters it.
      const sealRunLogs = vi.fn(async (_runId: string) => {
        throw new Error('object store unavailable');
      });
      const complete = vi.fn();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs, onExecutionComplete: complete });
      await startRun(t, { runId: 'run-reject', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      const setTimer = vi.spyOn(globalThis, 'setTimeout');
      const clearTimer = vi.spyOn(globalThis, 'clearTimeout');

      let boundTimers: unknown[];
      let clearedTimers: unknown[];
      try {
        await t.onJobStatus('run-reject', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      } finally {
        boundTimers = setTimer.mock.calls
          .map((call, i) => [call[1], setTimer.mock.results[i]?.value] as const)
          .filter(([delay]) => delay === LOG_SEAL_TIMEOUT_MS)
          .map(([, id]) => id);
        clearedTimers = clearTimer.mock.calls.map((call) => call[0]);
        setTimer.mockRestore();
        clearTimer.mockRestore();
      }

      expect(sealRunLogs).toHaveBeenCalledWith('run-reject');
      expect(terminalRunWrites('run-reject')).toHaveLength(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(boundTimers).toHaveLength(1);
      // fails-when: the failure skips the clearTimeout, leaving the seal bound's timer armed.
      expect(clearedTimers).toContain(boundTimers[0]);
    });

    it('seals before failRun records the run failed', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await startRun(t, { runId: 'run-fail', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      await expectSealBeforeTerminalRecord(seal, 'run-fail', () =>
        t.failRun('run-fail', 'Approval expired for job hold'),
      );
    });

    it('seals before onBuildFailed records the run failed', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await startRun(t, {
        runId: 'run-build-fail',
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
      await expectSealBeforeTerminalRecord(seal, 'run-build-fail', () =>
        t.onBuildFailed('run-build-fail'),
      );
    });

    it('seals before onBuildFailedBeforeTracking inserts the failed row', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await expectSealBeforeTerminalRecord(seal, 'run-build-early', () =>
        t.onBuildFailedBeforeTracking(
          'run-build-early',
          'ci',
          'github',
          'acme/app',
          'main',
          'abc',
          'd',
          {},
          'rk',
        ),
      );
    });

    it('seals before an init failure records the run failed', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await expectSealBeforeTerminalRecord(seal, 'run-init-seal', () =>
        t.recordInitFailureRun({
          runId: 'run-init-seal',
          workflowName: 'ci',
          provider: 'github',
          repoIdentifier: 'owner/repo',
          workflowRepoIdentifier: 'owner/repo',
          ref: 'main',
          sha: 'abc',
          deliveryId: null,
          providerContext: {},
          routingKey: 'rk',
          initFailure: {
            scope: 'run',
            category: InitFailureCategory.enum.secret_resolution,
            message: 'secret missing',
          },
        }),
      );
    });

    it('seals before a failed global eval round records its row', async () => {
      const seal = deferredSeal();
      const t = new ExecutionTracker({ db: mockDb.db, sealRunLogs: seal.fn });
      await expectSealBeforeTerminalRecord(seal, 'run-round-seal', () =>
        t.recordGlobalEvalRoundFailureRun({
          runId: 'run-round-seal',
          workflowName: '__globaleval__acme/org-workflows',
          provider: 'github',
          repoIdentifier: 'owner/repo',
          ref: 'main',
          sha: 'abc',
          deliveryId: 'delivery-1',
          providerContext: {},
          routingKey: 'rk',
          failureReason: 'the round failed',
          workflowRepoIdentifier: 'acme/org-workflows',
        }),
      );
    });

    it('seals the DB-fallback completion before the run-row read its write depends on', async () => {
      // No in-memory state: a sibling coordinator ran the run, so only path B can finish it.
      await startRun(tracker, { runId: 'run-db', jobs: [{ jobId: 'job-1', jobName: 'test' }] });
      mockDb.jobRows.set('run-db:job-1', {
        ...mockDb.jobRows.get('run-db:job-1')!,
        status: ExecutionJobStatus.enum.success,
      });
      const seal = deferredSeal();
      const complete = vi.fn();
      const fresh = new ExecutionTracker({
        db: mockDb.db,
        sealRunLogs: seal.fn,
        onExecutionComplete: complete,
      });
      const isJobRowsRead = (s: (typeof mockDb.selects)[number]) =>
        s.table === 'execution_jobs' && s.where.length === 1 && s.where[0]![2] === 'run-db';
      const isRunRowRead = (s: (typeof mockDb.selects)[number]) =>
        s.table === 'execution_runs' && s.where.some((w) => w[0] === 'run_id' && w[2] === 'run-db');
      const runRowReadsAfterJobRows = () => {
        const jobRowsAt = mockDb.selects.findLastIndex(isJobRowsRead);
        return jobRowsAt < 0 ? [] : mockDb.selects.slice(jobRowsAt + 1).filter(isRunRowRead);
      };

      const done = fresh.completeRunIfAllJobsTerminal('run-db');
      await vi.waitFor(() => expect(seal.fn).toHaveBeenCalledWith('run-db'));
      // The all-terminal check ran: the seal is on path B, past its decision on the job rows.
      expect(mockDb.selects.some(isJobRowsRead)).toBe(true);
      // fails-when: the seal sits between the run-row read and the write, so a sibling
      // writer that finishes the run meanwhile has a seal-long window to race the write.
      expect(runRowReadsAfterJobRows()).toHaveLength(0);
      expect(terminalRunRecords('run-db')).toHaveLength(0);

      seal.release();
      await done;
      // breaks-if-wrong: path B still reads the run row and writes the terminal status.
      expect(runRowReadsAfterJobRows()).toHaveLength(1);
      expect(terminalRunRecords('run-db')).toHaveLength(1);
      expect(complete).toHaveBeenCalledTimes(1);
    });
  });

  describe('step log seal before the terminal job status', () => {
    const terminalJobWrites = (runId: string, jobId: string) =>
      mockDb.updates.filter(
        (u) =>
          u.table === 'execution_jobs' &&
          TERMINAL_JOB_STATES.has(u.values.status as string) &&
          u.where.some((w) => w[0] === 'run_id' && w[2] === runId) &&
          u.where.some((w) => w[0] === 'job_id' && w[2] === jobId),
      );

    it('records the terminal job status only after the job logs are sealed', async () => {
      const pending: Array<() => void> = [];
      const sealJobLogs = vi.fn(
        (_runId: string, _jobId: string, _jobName: string) =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      );
      const t = new ExecutionTracker({ db: mockDb.db, sealJobLogs });
      await startRun(t, { runId: 'run-job', jobs: [{ jobId: 'job-1', jobName: 'test' }] });

      await t.onJobStatus('run-job', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      // A job still running keeps streaming: nothing to seal yet.
      expect(sealJobLogs).not.toHaveBeenCalled();

      const done = t.onJobStatus('run-job', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      await vi.waitFor(() => expect(sealJobLogs).toHaveBeenCalledWith('run-job', 'job-1', 'test'));
      // fails-when: the job row turns terminal before its logs seal, so a sibling
      // coordinator that finalizes the run on that row reads a log without the job's tail.
      expect(terminalJobWrites('run-job', 'job-1')).toHaveLength(0);

      pending.splice(0).forEach((resolve) => resolve());
      await done;
      expect(terminalJobWrites('run-job', 'job-1')).toHaveLength(1);
    });
  });

  describe('onStepStatus', () => {
    it('inserts step row for new step', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );

      const stepInsert = mockDb.inserts.find((i) => i.table === 'execution_steps');
      expect(stepInsert).toBeDefined();
      expect(stepInsert!.values.run_id).toBe('run-1');
      expect(stepInsert!.values.job_id).toBe('job-1');
      expect(stepInsert!.values.step_index).toBe(0);
      expect(stepInsert!.values.step_name).toBe('setup');
      expect(stepInsert!.values.status).toBe(ExecutionStepStatus.enum.running);
      expect(stepInsert!.values.log_path).toBe('executions/run-1/job-test/step-0.log');
      expect(stepInsert!.values.started_at).toBeDefined();
    });

    it('persists check_outcome / drift_summary / drift from step data', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'cfg',
        ExecutionStepStatus.enum.success,
        Date.now(),
        {
          durationMs: 5,
          checkOutcome: 'dry-run',
          driftSummary: 'would rewrite config',
          drift: { want: 'x' },
        },
      );

      const stepRow = [...mockDb.inserts, ...mockDb.updates].find(
        (r) => r.table === 'execution_steps' && r.values.step_name === 'cfg',
      );
      expect(stepRow!.values.check_outcome).toBe('dry-run');
      expect(stepRow!.values.drift_summary).toBe('would rewrite config');
      expect(stepRow!.values.drift).toBe(JSON.stringify({ want: 'x' }));
    });

    it('updates step row for existing step', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      // First call creates the step (inserts into stepRows tracking)
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );

      // Second call should update
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.success,
        Date.now(),
        {
          exitCode: 0,
          durationMs: 1500,
        },
      );

      const stepUpdate = mockDb.updates.find(
        (u) => u.table === 'execution_steps' && u.values.status === 'success',
      );
      expect(stepUpdate).toBeDefined();
      expect(stepUpdate!.values.completed_at).toBeDefined();
      expect(stepUpdate!.values.exit_code).toBe(0);
      expect(stepUpdate!.values.duration_ms).toBe(1500);
    });

    describe('exit_code of a failed step', () => {
      async function failStep(data: Record<string, unknown>): Promise<Record<string, unknown>> {
        await startRun(tracker, {
          ref: 'main',
          sha: 'abc',
          deliveryId: null,
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });
        await tracker.onStepStatus(
          'run-1',
          'job-1',
          0,
          'unit-tests',
          ExecutionStepStatus.enum.failed,
          Date.now(),
          data,
        );
        const row = [...mockDb.inserts, ...mockDb.updates].find(
          (r) => r.table === 'execution_steps' && r.values.step_name === 'unit-tests',
        );
        expect(row).toBeDefined();
        return row!.values;
      }

      it('persists the exit code the agent nests in the structured error', async () => {
        // fails-when: the tracker reads only a top-level data.exitCode
        const values = await failStep({
          durationMs: 12,
          error: { message: 'Command failed: vitest run', exitCode: 1 },
        });
        expect(values.exit_code).toBe(1);
      });

      it('persists a top-level exit code', async () => {
        // breaks-if-wrong: a sender that puts exitCode at the top level must still persist it
        const values = await failStep({ durationMs: 12, exitCode: 2, error: 'boom' });
        expect(values.exit_code).toBe(2);
      });

      it('leaves exit_code unset when no exit code is reported', async () => {
        // fails-when: the tracker writes a placeholder exit code for a step that reported none
        const values = await failStep({
          durationMs: 12,
          error: { message: 'killed', signal: 'SIGKILL' },
        });
        expect(values).not.toHaveProperty('exit_code');
      });
    });

    it('forwards step status to Platform callback', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      const ts = Date.now();
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.running,
        ts,
      );

      expect(onStepStatusForward).toHaveBeenCalledWith(
        'run-1',
        'job-1',
        'test',
        0,
        'setup',
        'running',
        ts,
        undefined,
        undefined, // requestId (none set)
      );
    });

    it('forwards requestId from RunState to step status callback', async () => {
      await requestContext.run({ requestId: 'step-req-id' }, async () => {
        await startRun(tracker, {
          ref: 'main',
          sha: 'abc',
          deliveryId: null,
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });
      });

      const ts = Date.now();
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.running,
        ts,
      );

      expect(onStepStatusForward).toHaveBeenCalledWith(
        'run-1',
        'job-1',
        'test',
        0,
        'setup',
        'running',
        ts,
        undefined,
        'step-req-id', // requestId from stored RunState
      );
    });

    it('constructs correct log path using job name', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'my-build' }],
      });

      await tracker.onStepStatus(
        'run-1',
        'job-1',
        2,
        'compile',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );

      const stepInsert = mockDb.inserts.find((i) => i.table === 'execution_steps');
      expect(stepInsert!.values.log_path).toBe('executions/run-1/job-my-build/step-2.log');
    });

    it('falls back to jobId when job name is unknown', async () => {
      // No onExecutionStarted -- job name is unknown
      await tracker.onStepStatus(
        'run-1',
        'job-1',
        0,
        'setup',
        ExecutionStepStatus.enum.running,
        Date.now(),
      );

      const stepInsert = mockDb.inserts.find((i) => i.table === 'execution_steps');
      expect(stepInsert!.values.log_path).toBe('executions/run-1/job-job-1/step-0.log');
    });
  });

  describe('getJobName', () => {
    it('returns job name from in-memory state', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      expect(tracker.getJobName('run-1', 'job-1')).toBe('test');
    });

    it('returns undefined for unknown run', () => {
      expect(tracker.getJobName('unknown', 'job-1')).toBeUndefined();
    });

    it('returns undefined for unknown job', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      expect(tracker.getJobName('run-1', 'unknown')).toBeUndefined();
    });
  });

  describe('resolveJobName', () => {
    it('returns the in-memory job name when present (fast path)', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await expect(tracker.resolveJobName('run-1', 'job-1')).resolves.toBe('test');
    });

    it('falls back to dispatch_queue.job_name when in-memory state is absent', async () => {
      // The dispatch window: the job is queued (dispatch_queue has its name) but
      // in-memory run.jobs is not yet populated. resolveJobName must still return
      // the real name so the step-log path matches what the reader keys on.
      mockDb.dispatchQueueRows.set('job-queued', 'build');

      await expect(tracker.resolveJobName('run-unknown', 'job-queued')).resolves.toBe('build');
    });

    it('returns the job id when the job is unknown everywhere', async () => {
      await expect(tracker.resolveJobName('run-unknown', 'job-missing')).resolves.toBe(
        'job-missing',
      );
    });

    it('resolves a rerouted job seeded via registerJobName from the in-memory fast path', async () => {
      // The coordinator seeds a worker-rerouted job's name in-memory (no
      // dispatch_queue row exists for it on the coordinator).
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
      });
      tracker.registerJobName('run-1', 'rerouted-job', 'build');

      await expect(tracker.resolveJobName('run-1', 'rerouted-job')).resolves.toBe('build');
    });

    it('registerJobName does not clobber an existing job entry', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'real' }],
      });
      tracker.registerJobName('run-1', 'job-1', 'other');

      expect(tracker.getJobName('run-1', 'job-1')).toBe('real');
    });
  });

  describe('getExecutionContext', () => {
    it('returns execution context from in-memory state', async () => {
      await startRun(tracker, {
        ref: 'main',
        deliveryId: null,
        providerContext: { installationId: 42 },
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      const ctx = tracker.getExecutionContext('run-1');
      expect(ctx).toEqual({
        workflowName: 'ci',
        provider: 'github',
        repoIdentifier: 'owner/repo',
        sha: 'abc123',
        installationId: 42,
      });
    });

    it('returns undefined for unknown run', () => {
      expect(tracker.getExecutionContext('unknown')).toBeUndefined();
    });

    it('carries the trust posture once the dispatch site stamps it', async () => {
      await startRun(tracker, {
        runId: 'run-posture',
        ref: 'main',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });
      // Absent before the stamp — the fields are optional, not defaulted.
      expect(tracker.getExecutionContext('run-posture')).not.toHaveProperty('trustTier');

      tracker.setRunTrustContext('run-posture', 'unknown', 'base');

      expect(tracker.getExecutionContext('run-posture')).toMatchObject({
        trustTier: 'unknown',
        lockFileSource: 'base',
      });
    });

    it('ignores a stamp for a run it does not track', () => {
      expect(() => tracker.setRunTrustContext('run-gone', 'unknown', 'base')).not.toThrow();
      expect(tracker.getExecutionContext('run-gone')).toBeUndefined();
    });

    /** Start run-1 with `providerContext`; the status-change context it forwarded last. */
    /** Start run-1 from `routingKey`'s source, its provider context naming another server. */
    async function startedWith(routingKey: string) {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange, githubSourceOf });
      await startRun(t, {
        ref: 'main',
        deliveryId: null,
        providerContext: INJECTED_CONTEXT,
        routingKey,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });
      return {
        run: t.getExecutionContext('run-1'),
        forwarded: onExecutionStatusChange.mock.calls.at(-1)![2],
      };
    }

    it("registerRun names the server from its source's live config", async () => {
      const { run, forwarded } = await startedWith(GHES_SOURCE);
      // fails-when: a server a registration's provider context names reaches the run
      expect(run?.githubUrl).toBe('https://ghe.corp.example');
      expect(forwarded.githubUrl).toBe('https://ghe.corp.example');
    });

    it('a run whose GitHub source is gone is marked, and another provider is not', async () => {
      // fails-when: a removed GHES source reads as a github.com source
      expect((await startedWith('github:99')).forwarded.githubSourceMissing).toBe(true);
      // breaks-if-wrong: a generic source has no GitHub server to miss
      expect((await startedWith('generic:org:src')).forwarded).not.toHaveProperty(
        'githubSourceMissing',
      );
    });

    it('a run of a github.com source names no server, whatever its provider context says', async () => {
      const { run, forwarded } = await startedWith('github:1');
      // breaks-if-wrong: a github.com run's context gains no key
      expect(run).not.toHaveProperty('githubUrl');
      expect(forwarded).not.toHaveProperty('githubUrl');
      // fails-when: a live github.com source reads as missing, and 'github' vanishes
      //   from the triggerActorProvider of every github.com frame
      expect(forwarded).not.toHaveProperty('githubSourceMissing');
    });

    it('returns context without installationId when not provided', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      const ctx = tracker.getExecutionContext('run-1');
      expect(ctx).toBeDefined();
      expect(ctx!.installationId).toBeUndefined();
    });
  });

  describe('memory pruning', () => {
    it('removes completed run from memory after 5 minutes', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      // Should still be in memory right after completion
      expect(tracker.getJobName('run-1', 'job-1')).toBe('test');

      // Advance past prune delay (5 min)
      vi.advanceTimersByTime(5 * 60 * 1000 + 1);

      // Should be pruned
      expect(tracker.getJobName('run-1', 'job-1')).toBeUndefined();
    });
  });

  describe('onWorkflowComplete callback', () => {
    it('fires with correct data when run reaches terminal state (all success)', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
        routingKey: 'github:42',
      });

      const t1 = Date.now();
      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, t1);
      expect(onWorkflowComplete).not.toHaveBeenCalled();

      const t2 = t1 + 5000;
      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.success, t2);

      expect(onWorkflowComplete).toHaveBeenCalledOnce();
      const data = onWorkflowComplete.mock.calls[0][0];
      expect(data.runId).toBe('run-1');
      expect(data.workflowName).toBe('ci');
      expect(data.status).toBe(ExecutionRunStatus.enum.success);
      expect(data.duration).toBeGreaterThanOrEqual(0);
      expect(data.repo).toBe('owner/repo');
      expect(data.routingKey).toBe('github:42');
      expect(data.jobResults).toEqual([
        { name: 'test', status: ExecutionJobStatus.enum.success },
        { name: 'build', status: ExecutionJobStatus.enum.success },
      ]);
    });

    it('fires with failed status when a job fails', async () => {
      await startRun(tracker, {
        workflowName: 'deploy',
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.failed, Date.now());
      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.success, Date.now());

      expect(onWorkflowComplete).toHaveBeenCalledOnce();
      const data = onWorkflowComplete.mock.calls[0][0];
      expect(data.status).toBe(ExecutionRunStatus.enum.failed);
      expect(data.jobResults).toEqual([
        { name: 'test', status: ExecutionJobStatus.enum.failed },
        { name: 'build', status: ExecutionJobStatus.enum.success },
      ]);
    });

    it('does not fire until all jobs are terminal', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      expect(onWorkflowComplete).not.toHaveBeenCalled();

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      expect(onWorkflowComplete).not.toHaveBeenCalled();
    });
  });

  describe('onJobComplete callback', () => {
    it('fires with correct data when a job reaches terminal state', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
        routingKey: 'github:42',
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      expect(onJobComplete).toHaveBeenCalledOnce();
      const data = onJobComplete.mock.calls[0][0];
      expect(data.runId).toBe('run-1');
      expect(data.jobId).toBe('job-1');
      expect(data.jobName).toBe('test');
      expect(data.status).toBe(ExecutionRunStatus.enum.success);
      expect(data.routingKey).toBe('github:42');
      expect(data.repo).toBe('owner/repo');
      expect(data.workflowName).toBe('ci');
    });

    it('fires with failed status', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.failed, Date.now());

      expect(onJobComplete).toHaveBeenCalledOnce();
      expect(onJobComplete.mock.calls[0][0].status).toBe(ExecutionRunStatus.enum.failed);
    });

    it('fires for an orchestrator-set skipped job, carrying the status payload', async () => {
      // The check run is completed from this hook, so a job the orchestrator
      // itself ends (a needs-scheduler skip — no agent message involved) must
      // reach it, or its check run stays queued forever on the commit.
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
        routingKey: 'github:42',
      });

      await tracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.skipped,
        Date.now(),
        undefined,
        { error: 'needs not satisfied' },
      );

      expect(onJobComplete).toHaveBeenCalledOnce();
      const data = onJobComplete.mock.calls[0][0];
      expect(data.status).toBe(ExecutionJobStatus.enum.skipped);
      expect(data.jobName).toBe('test');
      expect(data.data).toMatchObject({ error: 'needs not satisfied' });
    });

    it('fires for a drift-dropped job', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await tracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.drift_dropped,
        Date.now(),
      );

      expect(onJobComplete).toHaveBeenCalledOnce();
      expect(onJobComplete.mock.calls[0][0].status).toBe(ExecutionJobStatus.enum.drift_dropped);
    });

    it('fires independently for each job', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());
      expect(onJobComplete).toHaveBeenCalledTimes(1);
      expect(onJobComplete.mock.calls[0][0].jobName).toBe('test');

      await tracker.onJobStatus('run-1', 'job-2', ExecutionJobStatus.enum.failed, Date.now());
      expect(onJobComplete).toHaveBeenCalledTimes(2);
      expect(onJobComplete.mock.calls[1][0].jobName).toBe('build');
    });

    it('does not fire for non-terminal states', async () => {
      await startRun(tracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: baseJobs,
      });

      await tracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      expect(onJobComplete).not.toHaveBeenCalled();
    });
  });

  describe('callbacks are optional', () => {
    it('omitting onWorkflowComplete and onJobComplete causes no errors', async () => {
      // A tracker without these callbacks
      const minimalTracker = new ExecutionTracker({
        db: mockDb.db,
        onExecutionComplete,
      });

      await startRun(minimalTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      // Should not throw even without callbacks
      await minimalTracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );

      // onExecutionComplete should still fire
      expect(onExecutionComplete).toHaveBeenCalledOnce();
    });
  });

  describe('run.event emission', () => {
    let onRunEventEmit: ReturnType<typeof vi.fn>;
    let eventTracker: ExecutionTracker;

    beforeEach(() => {
      onRunEventEmit = vi.fn();
      eventTracker = new ExecutionTracker({
        db: mockDb.db,
        onRunEventEmit,
        orgId: 'org-1',
      });
    });

    it('emits orchestrator.dispatch on execution started', async () => {
      await startRun(eventTracker, {
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
        triggerEvent: 'push',
      });

      // SECURITY: orgId is intentionally absent from emitted run.event
      // payloads (see docs/architecture/security/ws-tenant-isolation.md).
      // Tenant attribution comes from authState.orgId on the Platform side.
      expect(onRunEventEmit).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-1',
          eventType: 'orchestrator.dispatch',
          sourceService: 'orchestrator',
          metadata: { workflowName: 'ci', triggerType: 'push' },
        }),
      );
      const emittedEvent = onRunEventEmit.mock.calls[0][0] as Record<string, unknown>;
      expect(emittedEvent).not.toHaveProperty('orgId');
    });

    it('emits orchestrator.job.started on job running', async () => {
      await startRun(eventTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await eventTracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        Date.now(),
        'agent-1',
      );

      const events = onRunEventEmit.mock.calls.map(
        (c: unknown[]) => (c[0] as { eventType: string }).eventType,
      );
      expect(events).toContain('orchestrator.agent.assigned');
      expect(events).toContain('orchestrator.job.started');
    });

    it('emits orchestrator.job.completed on terminal state', async () => {
      await startRun(eventTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await eventTracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      await eventTracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const events = onRunEventEmit.mock.calls.map(
        (c: unknown[]) => (c[0] as { eventType: string }).eventType,
      );
      expect(events).toContain('orchestrator.job.completed');
    });

    it('does not emit when orgId is not configured', async () => {
      const noOrgTracker = new ExecutionTracker({
        db: mockDb.db,
        onRunEventEmit,
        // No orgId
      });

      await startRun(noOrgTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      expect(onRunEventEmit).not.toHaveBeenCalled();
    });
  });

  describe('orchestration log writing', () => {
    let mockLogStorage: {
      append: ReturnType<typeof vi.fn>;
      read: ReturnType<typeof vi.fn>;
      exists: ReturnType<typeof vi.fn>;
      list: ReturnType<typeof vi.fn>;
    };
    let logTracker: ExecutionTracker;

    beforeEach(() => {
      mockLogStorage = {
        append: vi.fn().mockResolvedValue(undefined),
        read: vi.fn().mockResolvedValue({ data: '', cursor: 0, complete: true }),
        exists: vi.fn().mockResolvedValue(false),
        list: vi.fn().mockResolvedValue([]),
      };
      logTracker = new ExecutionTracker({
        db: mockDb.db,
        logStorage: mockLogStorage,
        orgId: 'org-1',
      });
    });

    it('writes dispatch log on execution started', async () => {
      await startRun(logTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      expect(mockLogStorage.append).toHaveBeenCalledWith(
        'executions/run-1/jobs/job-1/orchestration.jsonl',
        expect.stringContaining('"phase":"dispatch"'),
      );
    });

    it('writes setup log on job started', async () => {
      await startRun(logTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await logTracker.onJobStatus(
        'run-1',
        'job-1',
        ExecutionJobStatus.enum.running,
        Date.now(),
        'agent-1',
      );

      // Should have dispatch log + agent assigned log + job started log
      const orchLogCalls = mockLogStorage.append.mock.calls.filter((c: unknown[]) =>
        (c[0] as string).includes('orchestration.jsonl'),
      );
      expect(orchLogCalls.length).toBeGreaterThanOrEqual(3);
    });

    it('writes teardown log on job completed', async () => {
      await startRun(logTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await logTracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.running, Date.now());
      await logTracker.onJobStatus('run-1', 'job-1', ExecutionJobStatus.enum.success, Date.now());

      const lastCall =
        mockLogStorage.append.mock.calls[mockLogStorage.append.mock.calls.length - 1];
      expect(lastCall[1]).toContain('"phase":"teardown"');
      expect(lastCall[1]).toContain('Job completed with status success');
    });

    it('forwards dispatch orch-log lines to Platform via onOrchLog', async () => {
      const onOrchLog = vi.fn();
      const forwardTracker = new ExecutionTracker({
        db: mockDb.db,
        logStorage: mockLogStorage,
        orgId: 'org-1',
        onOrchLog,
      });

      await startRun(forwardTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      // The dispatch write both persists AND forwards the same line.
      expect(onOrchLog).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-1',
          jobId: 'job-1',
          phase: 'dispatch',
          lines: ['Job dispatched to queue'],
          ts: expect.any(Number),
        }),
      );
    });

    it('forwards provisioning orch-log lines via onOrchLog on emitScalerEvent', () => {
      const onOrchLog = vi.fn();
      const forwardTracker = new ExecutionTracker({
        db: mockDb.db,
        logStorage: mockLogStorage,
        orgId: 'org-1',
        onOrchLog,
      });

      forwardTracker.emitScalerEvent('run-1', 'job-1', {
        agentId: 'agent-1',
        eventType: ScalerEventType.enum['scaler.provisioning'],
        detail: 'Provisioning container agent',
        timestampMs: 1234,
      });

      expect(onOrchLog).toHaveBeenCalledWith({
        runId: 'run-1',
        jobId: 'job-1',
        phase: 'provisioning',
        lines: ['Provisioning container agent'],
        ts: 1234,
      });
    });

    it('does not forward orch-log lines when orgId is unset', async () => {
      const onOrchLog = vi.fn();
      const noOrgTracker = new ExecutionTracker({
        db: mockDb.db,
        logStorage: mockLogStorage,
        onOrchLog,
      });

      await startRun(noOrgTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      expect(onOrchLog).not.toHaveBeenCalled();
    });
  });

  describe('cancelStepsForJob', () => {
    /**
     * Creates a mock DB that supports cancelStepsForJob's query patterns:
     * - selectFrom('execution_steps').select([...]).where(...).where(...).where('status','not
     * in',...).execute()
     * - updateTable('execution_steps').set({...}).where(...).where(...).where('status','not
     * in',...).execute()
     * Plus the standard patterns needed by onExecutionStarted.
     */
    function createCancelStepsMockDb(
      stepRows: Array<{ step_index: number; step_name: string; status: string }>,
    ) {
      const capturedUpdates: Array<{ table: string; values: Record<string, unknown> }> = [];

      const buildWhereChain = (executeFn: () => Promise<unknown>) => {
        const chain: Record<string, unknown> = {};
        chain.where = vi.fn(() => chain);
        chain.execute = vi.fn(executeFn);
        chain.executeTakeFirst = vi.fn(executeFn);
        return chain;
      };

      const db = {
        insertInto: vi.fn(() => ({
          values: vi.fn(() => ({
            execute: vi.fn(async () => []),
            onConflict: vi.fn(() => ({
              execute: vi.fn(async () => []),
            })),
          })),
        })),
        selectFrom: vi.fn(() => ({
          select: vi.fn(() => {
            return buildWhereChain(async () => stepRows);
          }),
        })),
        updateTable: vi.fn((table: string) => ({
          set: vi.fn((vals: Record<string, unknown>) => {
            capturedUpdates.push({ table, values: vals });
            return buildWhereChain(async () => []);
          }),
        })),
      };

      return { db: db as unknown as ExecutionTrackerDeps['db'], capturedUpdates };
    }

    it('updates running steps to cancelled with error_message and completed_at', async () => {
      const runningSteps = [
        { step_index: 0, step_name: 'checkout', status: ExecutionStepStatus.enum.running },
        { step_index: 1, step_name: 'build', status: ExecutionStepStatus.enum.running },
      ];
      const { db, capturedUpdates } = createCancelStepsMockDb(runningSteps);
      const cancelTracker = new ExecutionTracker({ db });

      // Set up in-memory state so getJobName works
      await startRun(cancelTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await cancelTracker.cancelStepsForJob('run-1', 'job-1', 'Job stale: no heartbeat');

      const stepUpdates = capturedUpdates.filter((u) => u.table === 'execution_steps');
      expect(stepUpdates.length).toBe(1);
      expect(stepUpdates[0].values.status).toBe(ExecutionJobStatus.enum.cancelled);
      expect(stepUpdates[0].values.error_message).toBe('Job stale: no heartbeat');
      expect(stepUpdates[0].values.completed_at).toBeInstanceOf(Date);
    });

    it('leaves already-terminal steps untouched (no steps returned by select)', async () => {
      // Empty array = no non-terminal steps found
      const { db, capturedUpdates } = createCancelStepsMockDb([]);
      const cancelTracker = new ExecutionTracker({ db });

      await startRun(cancelTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await cancelTracker.cancelStepsForJob('run-1', 'job-1', 'Job stale');

      // No updates to execution_steps (only execution_runs/execution_jobs from onExecutionStarted)
      const stepUpdates = capturedUpdates.filter((u) => u.table === 'execution_steps');
      expect(stepUpdates.length).toBe(0);
    });

    it('forwards step status to Platform for each affected step', async () => {
      const runningSteps = [
        { step_index: 0, step_name: 'checkout', status: ExecutionStepStatus.enum.running },
        { step_index: 2, step_name: 'deploy', status: ExecutionJobStatus.enum.pending },
      ];
      const { db } = createCancelStepsMockDb(runningSteps);
      const stepForward = vi.fn();
      const cancelTracker = new ExecutionTracker({ db, onStepStatusForward: stepForward });

      await startRun(cancelTracker, {
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'test' }],
      });

      await cancelTracker.cancelStepsForJob('run-1', 'job-1', 'Orphan recovery');

      expect(stepForward).toHaveBeenCalledTimes(2);

      expect(stepForward).toHaveBeenCalledWith(
        'run-1',
        'job-1',
        'test',
        0,
        'checkout',
        'cancelled',
        expect.any(Number),
        { error: 'Orphan recovery' },
        undefined,
      );

      expect(stepForward).toHaveBeenCalledWith(
        'run-1',
        'job-1',
        'test',
        2,
        'deploy',
        'cancelled',
        expect.any(Number),
        { error: 'Orphan recovery' },
        undefined,
      );
    });
  });

  describe('completeRunIfAllJobsTerminal', () => {
    it('should complete a run that transitioned through cancelling state', async () => {
      await requestContext.run({ requestId: 'req-cancel', runId: 'run-cancel' }, async () => {
        await startRun(tracker, {
          runId: 'run-cancel',
          ref: 'main',
          deliveryId: null,
          providerContext: { installationId: 1 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });

        await tracker.onJobStatus(
          'run-cancel',
          'job-1',
          ExecutionJobStatus.enum.running,
          Date.now(),
        );

        // Job reports cancelling (this transitions the run to cancelling in the DB)
        await tracker.onJobStatus(
          'run-cancel',
          'job-1',
          ExecutionJobStatus.enum.cancelling,
          Date.now(),
        );

        // Job reaches terminal cancelled. Mirrors the production cancel path
        // (`cancel/cancel-run.ts`): mark the remaining job row directly, then ask the tracker
        // to finish the run; `onJobStatus` would auto-complete the run first, leaving nothing
        // for the call under test.
        tracker.updateInMemoryJob('run-cancel', 'job-1', ExecutionJobStatus.enum.cancelled);

        // Now call completeRunIfAllJobsTerminal (stale detector path)
        await tracker.completeRunIfAllJobsTerminal('run-cancel');

        // The execution_runs status update must be guarded by a status IN list that includes
        // 'cancelling', so a run that passed through cancelling still completes.
        const runUpdates = mockDb.updates.filter(
          (u) =>
            u.table === 'execution_runs' &&
            u.values.status !== undefined &&
            u.where.some((w) => w[0] === 'run_id' && w[2] === 'run-cancel') &&
            u.where.some(
              (w) =>
                w[0] === 'status' &&
                w[1] === 'in' &&
                Array.isArray(w[2]) &&
                (w[2] as string[]).includes('cancelling'),
            ),
        );
        // At least one such guarded update ran.
        expect(runUpdates.length).toBeGreaterThan(0);
      });
    });

    it('clears the test-run marker when the stale detector, not the normal path, finishes the run', async () => {
      await requestContext.run({ requestId: 'req-tr', runId: 'run-tr' }, async () => {
        await startRun(tracker, {
          runId: 'run-tr',
          ref: 'main',
          deliveryId: null,
          providerContext: { installationId: 1 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });
        tracker.markTestRun('run-tr');
        expect(tracker.isTestRun('run-tr')).toBe(true);

        // Stale-detector flow (see the sibling tests): mutate the in-memory job
        // directly, then ask the tracker to finish the run.
        await tracker.onJobStatus('run-tr', 'job-1', ExecutionJobStatus.enum.running, Date.now());
        tracker.updateInMemoryJob('run-tr', 'job-1', ExecutionJobStatus.enum.timed_out_stale);
        await tracker.completeRunIfAllJobsTerminal('run-tr');

        // The marker survives the grace period — a late status still broadcasts.
        expect(tracker.isTestRun('run-tr')).toBe(true);

        // ...and is dropped with the run's in-memory state once the prune fires; otherwise
        // a run the stale detector finished leaks its marker for the process's lifetime.
        vi.advanceTimersByTime(5 * 60 * 1000 + 1);
        expect(tracker.isTestRun('run-tr')).toBe(false);
      });
    });

    it('stamps the generic stale reason guarded by failure_reason IS NULL on a failed run', async () => {
      await requestContext.run({ requestId: 'req-fail', runId: 'run-fail' }, async () => {
        await startRun(tracker, {
          runId: 'run-fail',
          ref: 'main',
          deliveryId: null,
          providerContext: { installationId: 1 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });

        await tracker.onJobStatus('run-fail', 'job-1', ExecutionJobStatus.enum.running, Date.now());
        // Mirrors the production stale-detector flow (`stale-run-detector.ts`): mutate the
        // in-memory job directly, then ask the tracker to finish the run. Through
        // `onJobStatus` the run auto-completes first, and the call under test correctly
        // does nothing.
        tracker.updateInMemoryJob('run-fail', 'job-1', ExecutionJobStatus.enum.timed_out_stale);

        await tracker.completeRunIfAllJobsTerminal('run-fail');

        // The failure_reason write is a SEPARATE UPDATE setting only failure_reason,
        // guarded on `failure_reason IS NULL` so a more specific cause (e.g. a scaler
        // provisioning error) is never overwritten.
        const guardedReasonUpdates = mockDb.updates.filter(
          (u) =>
            u.table === 'execution_runs' &&
            u.values.status === undefined &&
            u.values.failure_reason ===
              'Run completed via stale detection (no heartbeat received)' &&
            u.where.some((w) => w[0] === 'run_id' && w[2] === 'run-fail') &&
            u.where.some((w) => w[0] === 'failure_reason' && w[1] === 'is' && w[2] === null),
        );
        expect(guardedReasonUpdates.length).toBe(1);

        // The stale-detector status/timing UPDATE (guarded on
        // `status IN (pending, running, cancelling)`) must NOT also set failure_reason; the
        // generic reason flows only through the guarded write above.
        const staleStatusUpdates = mockDb.updates.filter(
          (u) =>
            u.table === 'execution_runs' &&
            u.values.status === ExecutionRunStatus.enum.failed &&
            u.where.some(
              (w) =>
                w[0] === 'status' &&
                w[1] === 'in' &&
                Array.isArray(w[2]) &&
                (w[2] as string[]).includes(ExecutionRunStatus.enum.cancelling),
            ),
        );
        expect(staleStatusUpdates.length).toBe(1);
        expect('failure_reason' in staleStatusUpdates[0].values).toBe(false);
      });
    });

    it('does not stamp a stale reason when the run completes successfully', async () => {
      await requestContext.run({ requestId: 'req-ok', runId: 'run-ok' }, async () => {
        await startRun(tracker, {
          runId: 'run-ok',
          ref: 'main',
          deliveryId: null,
          providerContext: { installationId: 1 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });

        await tracker.onJobStatus('run-ok', 'job-1', ExecutionJobStatus.enum.running, Date.now());
        // In-memory mutation (not `onJobStatus`) so the run is still open when
        // the call under test runs — otherwise this negative assertion would
        // hold vacuously, for want of any write at all.
        tracker.updateInMemoryJob('run-ok', 'job-1', ExecutionJobStatus.enum.success);

        await tracker.completeRunIfAllJobsTerminal('run-ok');

        // A successful run never produces a stale-reason write at all (the
        // guarded UPDATE only fires for a failed overall status).
        const reasonUpdates = mockDb.updates.filter(
          (u) =>
            u.table === 'execution_runs' &&
            u.values.status === undefined &&
            'failure_reason' in u.values,
        );
        expect(reasonUpdates.length).toBe(0);
      });
    });

    it('does not forward a recomputed status the terminal guard rejected', async () => {
      // A job marked `timed_out_stale` after the run finished green recomputes the run to
      // `failed`. The DB guard keeps the recorded `success`, and the Platform forward must
      // be suppressed with it: the mirror reconciler revisits only NON-terminal rows, so the
      // Platform would read `failed` for a `success` run forever.
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });
      await requestContext.run({ requestId: 'req-late', runId: 'run-late-stale' }, async () => {
        await startRun(t, {
          runId: 'run-late-stale',
          ref: 'main',
          deliveryId: null,
          providerContext: { installationId: 1 },
          jobs: [{ jobId: 'job-1', jobName: 'test' }],
        });
        await t.onJobStatus('run-late-stale', 'job-1', ExecutionJobStatus.enum.running, Date.now());
        // Normal completion: the run finishes green and forwards `success`.
        await t.onJobStatus('run-late-stale', 'job-1', ExecutionJobStatus.enum.success, Date.now());
        expect(onExecutionStatusChange.mock.calls.at(-1)?.[1]).toBe(
          ExecutionRunStatus.enum.success,
        );
        onExecutionStatusChange.mockClear();

        // The stale detector then marks the (already finished) job stale and
        // asks the tracker to complete the run again.
        t.updateInMemoryJob('run-late-stale', 'job-1', ExecutionJobStatus.enum.timed_out_stale);
        await t.completeRunIfAllJobsTerminal('run-late-stale');

        expect(onExecutionStatusChange).not.toHaveBeenCalled();
      });
    });
  });

  describe('completeRunFromDbFallback failure_reason guard', () => {
    /**
     * Mock DB for the DB-fallback completion path (in-memory run state empty):
     * - selectFrom('execution_jobs').select(['status','job_name']).where(...).execute() → jobs
     * - selectFrom('execution_runs').select([...]).where(...).executeTakeFirst() → run row
     * - updateTable('execution_runs').set(...).where(...).execute() captured with where-clauses
     */
    function createDbFallbackMockDb(
      jobs: Array<{ status: string; job_name: string }>,
      runRowInput: Record<string, unknown>,
      /**
       * Status the run row takes on immediately AFTER the fallback's run-state
       * read — simulating a concurrent normal completion landing between that
       * read and the guarded write. Omit for the ordinary case.
       */
      statusAfterRead?: string,
    ) {
      const updates: MockUpdate[] = [];
      // Copy: `apply` below mutates the row's status, and the callers share one
      // literal across tests.
      const runRow = { ...runRowInput };

      const buildSelectChain = (executeFn: () => Promise<unknown>) => {
        const chain: Record<string, unknown> = {};
        chain.where = vi.fn(() => chain);
        chain.execute = vi.fn(executeFn);
        chain.executeTakeFirst = vi.fn(executeFn);
        return chain;
      };

      const db = {
        selectFrom: vi.fn((table: string) => ({
          select: vi.fn(() =>
            buildSelectChain(async () => {
              if (table === 'execution_jobs') return jobs;
              const snapshot = { ...runRow };
              if (statusAfterRead !== undefined) runRow.status = statusAfterRead;
              return snapshot;
            }),
          ),
        })),
        updateTable: vi.fn((table: string) => ({
          set: vi.fn((vals: Record<string, unknown>) => {
            const wheres: Array<[string, string, unknown]> = [];
            const chain: Record<string, unknown> = {};
            chain.where = vi.fn((col: string, op: string, val: unknown) => {
              wheres.push([col, op, val]);
              return chain;
            });
            const apply = (): number => {
              // Honour a `status in [...]` clobber guard against the run row's
              // current status, the way Postgres would: an update whose guard
              // excludes it writes nothing.
              const statusGuard = wheres.find((w) => w[0] === 'status' && w[1] === 'in');
              if (table === 'execution_runs' && statusGuard) {
                const allowed = statusGuard[2] as unknown[];
                if (!allowed.includes(runRow.status)) return 0;
              }
              updates.push({ table, values: vals, where: [...wheres] });
              if (table === 'execution_runs' && typeof vals.status === 'string') {
                runRow.status = vals.status;
              }
              return 1;
            };
            chain.execute = vi.fn(async () => {
              apply();
              return [];
            });
            chain.executeTakeFirst = vi.fn(async () => ({ numUpdatedRows: BigInt(apply()) }));
            return chain;
          }),
        })),
      };

      return { db: db as unknown as ExecutionTrackerDeps['db'], updates };
    }

    const failedJobs = [{ status: ExecutionJobStatus.enum.failed, job_name: 'test' }];
    const runningRunRow = {
      status: ExecutionRunStatus.enum.running,
      workflow_name: 'ci',
      provider: 'github',
      repo_identifier: 'owner/repo',
      sha: 'abc123',
      ref: 'main',
      routing_key: null,
      provider_context: '{}',
      started_at: new Date('2026-01-01T00:00:00Z'),
      parent_run_id: null,
      original_run_id: null,
      triggered_by: null,
    };

    it('stamps the generic orphan reason via a clobber-guarded failure_reason UPDATE', async () => {
      const { db, updates } = createDbFallbackMockDb(failedJobs, runningRunRow);
      // No onExecutionStarted call → no in-memory run state → DB-fallback path.
      const fallbackTracker = new ExecutionTracker({ db });

      await fallbackTracker.completeRunIfAllJobsTerminal('run-orphan');

      // The orphan reason is written by a SEPARATE UPDATE that sets only
      // failure_reason and guards on `failure_reason IS NULL`, so a specific
      // provisioning error already on the row survives.
      const guardedReasonUpdates = updates.filter(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.status === undefined &&
          u.values.failure_reason ===
            'Run recovered from orphaned state (DB-fallback completion)' &&
          u.where.some((w) => w[0] === 'run_id' && w[2] === 'run-orphan') &&
          u.where.some((w) => w[0] === 'failure_reason' && w[1] === 'is' && w[2] === null),
      );
      expect(guardedReasonUpdates.length).toBe(1);

      // The status/timing UPDATE must not also carry failure_reason.
      const statusUpdates = updates.filter(
        (u) => u.table === 'execution_runs' && u.values.status === ExecutionRunStatus.enum.failed,
      );
      expect(statusUpdates.length).toBe(1);
      expect('failure_reason' in statusUpdates[0].values).toBe(false);
    });

    it('fails a DB-fallback run whose only non-success job never ran', async () => {
      // The false-green this guards: `__build__` succeeded and the declared job was settled
      // `unroutable` / `drift_dropped` without ever dispatching; a hand-listed failure set
      // here reports the whole run `success`.
      for (const neverRan of [
        ExecutionJobStatus.enum.unroutable,
        ExecutionJobStatus.enum.drift_dropped,
      ]) {
        const jobs = [
          { status: ExecutionJobStatus.enum.success, job_name: '__build__' },
          { status: neverRan, job_name: 'deploy' },
        ];
        const { db, updates } = createDbFallbackMockDb(jobs, runningRunRow);
        const onExecutionComplete = vi.fn();
        const fallbackTracker = new ExecutionTracker({ db, onExecutionComplete });

        await fallbackTracker.completeRunIfAllJobsTerminal(`run-never-ran-${neverRan}`);

        // The run row is written `failed` — never `success` — and classified as
        // infra (`timed_out`), since no step ever ran to fail.
        const statusUpdates = updates.filter(
          (u) => u.table === 'execution_runs' && u.values.status !== undefined,
        );
        expect(statusUpdates.length).toBe(1);
        expect(statusUpdates[0].values.status).toBe(ExecutionRunStatus.enum.failed);
        expect(statusUpdates[0].values.failure_class).toBe(RunFailureClass.enum.timed_out);

        // ...and the job that never ran is named, so the description is not an
        // empty `Failed jobs:` list.
        expect(onExecutionComplete).toHaveBeenCalledWith(
          `run-never-ran-${neverRan}`,
          ExecutionRunStatus.enum.failed,
          expect.anything(),
          'Failed jobs: deploy',
        );
      }
    });

    it('does not stamp an orphan reason when the DB-fallback run succeeds', async () => {
      const successJobs = [{ status: ExecutionJobStatus.enum.success, job_name: 'test' }];
      const { db, updates } = createDbFallbackMockDb(successJobs, runningRunRow);
      const fallbackTracker = new ExecutionTracker({ db });

      await fallbackTracker.completeRunIfAllJobsTerminal('run-orphan-ok');

      const reasonUpdates = updates.filter(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.status === undefined &&
          'failure_reason' in u.values,
      );
      expect(reasonUpdates.length).toBe(0);
    });

    it('does not forward when a concurrent completion lands between read and write', async () => {
      // The run-state read and the guarded write are not one transaction, so a
      // normal completion can turn the row terminal in between. The guard then
      // rejects the write — and the Platform forward must go with it, or the
      // mirror is left holding a `failed` this orchestrator never recorded.
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db, updates } = createDbFallbackMockDb(
        failedJobs,
        runningRunRow,
        ExecutionRunStatus.enum.success,
      );
      const fallbackTracker = new ExecutionTracker({ db, onExecutionStatusChange });

      await fallbackTracker.completeRunIfAllJobsTerminal('run-orphan-raced');

      expect(onExecutionStatusChange).not.toHaveBeenCalled();
      expect(
        updates.filter(
          (u) => u.table === 'execution_runs' && u.values.status === ExecutionRunStatus.enum.failed,
        ),
      ).toHaveLength(0);
    });

    it('forwards the workflow repo of a global run completed by the DB fallback', async () => {
      // The orchestrator restarted, so there is no in-memory run: everything the
      // Platform learns about this run's attribution comes off the row.
      const { db } = createDbFallbackMockDb(failedJobs, {
        ...runningRunRow,
        repo_identifier: 'owner/source-repo',
        workflow_repo_identifier: 'owner/org-workflows',
      });
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const onExecutionComplete = vi.fn();
      const fallbackTracker = new ExecutionTracker({
        db,
        onExecutionStatusChange,
        onExecutionComplete,
      });

      await fallbackTracker.completeRunIfAllJobsTerminal('run-fallback-global');

      const statusCtx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(statusCtx.workflowRepoIdentifier).toBe('owner/org-workflows');
      expect(statusCtx.repoIdentifier).toBe('owner/source-repo');
      // Both contexts this path builds, so the check-run reporter sees it too.
      const completeCtx = onExecutionComplete.mock.calls.at(-1)![2] as ExecutionContext;
      expect(completeCtx.workflowRepoIdentifier).toBe('owner/org-workflows');
    });

    it('forwards no workflow repo when the DB-fallback row has none', async () => {
      // Positive control: the same path over a NULL marker must stay silent, so
      // the assertion above cannot pass on a mock echoing the field regardless.
      const { db } = createDbFallbackMockDb(failedJobs, runningRunRow);
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const fallbackTracker = new ExecutionTracker({ db, onExecutionStatusChange });

      await fallbackTracker.completeRunIfAllJobsTerminal('run-fallback-plain');

      const ctx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    });
  });

  describe('synthetic job replacement', () => {
    const syntheticId = 'needs-pending-deploy-fake-uuid-1234';

    async function setupRunWithSyntheticJob() {
      await startRun(tracker, {
        runId: 'run-synth',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'job-real-1', jobName: 'build' }],
      });

      // The synthetic entry the processor adds for a needs-gated job
      await tracker.addJobsToRun('run-synth', [{ jobId: syntheticId, jobName: 'deploy' }]);
    }

    it('replaces synthetic entry with real jobId in run.jobs and deletes from DB', async () => {
      await setupRunWithSyntheticJob();

      expect(tracker.isRunComplete('run-synth')).toBe(false);

      await tracker.addJobsToRun(
        'run-synth',
        [{ jobId: 'real-deploy-job-id', jobName: 'deploy' }],
        undefined,
        syntheticId,
      );

      // The synthetic ID is deleted from the DB
      const deleteOps = mockDb.deletes.filter(
        (d) =>
          d.table === 'execution_jobs' &&
          d.where.some((w) => w[0] === 'job_id' && w[2] === syntheticId),
      );
      expect(deleteOps.length).toBe(1);

      expect(await tracker.findSyntheticJobId('run-synth', 'deploy')).toBeUndefined();
    });

    it('isRunComplete returns true after synthetic replacement and terminal states', async () => {
      await setupRunWithSyntheticJob();

      // Before replacement: both jobs pending
      expect(tracker.isRunComplete('run-synth')).toBe(false);

      await tracker.onJobStatus(
        'run-synth',
        'job-real-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );

      // The synthetic deploy is still pending
      expect(tracker.isRunComplete('run-synth')).toBe(false);

      await tracker.addJobsToRun(
        'run-synth',
        [{ jobId: 'real-deploy-job-id', jobName: 'deploy' }],
        undefined,
        syntheticId,
      );

      // The real deploy job is pending
      expect(tracker.isRunComplete('run-synth')).toBe(false);

      await tracker.onJobStatus(
        'run-synth',
        'real-deploy-job-id',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );

      expect(tracker.isRunComplete('run-synth')).toBe(true);
    });

    async function startBuildWindowRun(runId: string) {
      await startRun(tracker, {
        runId,
        deliveryId: 'delivery-bw',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        // A run registered with ONLY the source-pack build job — the shape the
        // dispatch path produces while it awaits the build.
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
      tracker.holdRunForPendingJobs(runId);
    }

    it('does not finalize a run while a pending-jobs token is held', async () => {
      await startBuildWindowRun('run-build-window');

      await tracker.onJobStatus(
        'run-build-window',
        'build-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );

      // The build finishing is NOT the run finishing: the post-build jobs have
      // not been dispatched yet.
      expect(tracker.isRunComplete('run-build-window')).toBe(false);
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // Post-build jobs land, then the hold is released.
      await tracker.addJobsToRun('run-build-window', [
        { jobId: 'producer-1', jobName: 'producer' },
      ]);
      await tracker.releasePendingJobsHold('run-build-window');
      expect(tracker.isRunComplete('run-build-window')).toBe(false);
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // Only the real job's outcome decides the run's terminal status.
      await tracker.onJobStatus(
        'run-build-window',
        'producer-1',
        ExecutionJobStatus.enum.failed,
        Date.now(),
      );
      expect(tracker.isRunComplete('run-build-window')).toBe(true);
      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-build-window',
        ExecutionRunStatus.enum.failed,
        expect.objectContaining({ workflowName: 'ci' }),
        expect.any(String),
      );
    });

    it('finalizes on release when the token was the only thing keeping the run open', async () => {
      await startBuildWindowRun('run-build-window-noop');

      await tracker.onJobStatus(
        'run-build-window-noop',
        'build-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );
      expect(onExecutionComplete).not.toHaveBeenCalled();

      // No post-build job was ever registered (every static job was rejected).
      // Releasing the hold must complete the run rather than leave it
      // hanging in `running` forever.
      await tracker.releasePendingJobsHold('run-build-window-noop');
      expect(tracker.isRunComplete('run-build-window-noop')).toBe(true);
      expect(onExecutionComplete).toHaveBeenCalledWith(
        'run-build-window-noop',
        ExecutionRunStatus.enum.success,
        expect.objectContaining({ workflowName: 'ci' }),
        undefined,
      );
    });

    it('does not expose a pending-jobs token as a job in the replay projection', async () => {
      await startBuildWindowRun('run-build-window-replay');

      // The hold must be invisible to every outward projection: a synthetic job
      // entry here would be mirrored into the Platform's execution_jobs table on
      // reconnect (a phantom pending job on the run page, forever) and would
      // inflate the reported job count for the length of the build.
      const replayed = tracker.getReplayData().find((r) => r.runId === 'run-build-window-replay');
      expect(replayed?.jobs.map((j) => j.jobName)).toEqual(['__build__ci']);
      expect(replayed?.jobCount).toBe(1);
    });

    it('releasePendingJobsHold is a no-op when no token is outstanding', async () => {
      await setupRunWithSyntheticJob();
      await tracker.releasePendingJobsHold('run-synth');
      await tracker.releasePendingJobsHold('run-unknown');
      expect(tracker.isRunComplete('run-synth')).toBe(false);
      expect(onExecutionComplete).not.toHaveBeenCalled();
    });

    it('handles race condition where real entry already exists (upsert)', async () => {
      await setupRunWithSyntheticJob();

      // Race: the agent reports the real job ID before addJobsToRun replaces the synthetic
      await tracker.onJobStatus(
        'run-synth',
        'real-deploy-job-id',
        ExecutionJobStatus.enum.running,
        Date.now(),
      );

      // The synthetic is deleted although the real entry already exists
      await tracker.addJobsToRun(
        'run-synth',
        [{ jobId: 'real-deploy-job-id', jobName: 'deploy' }],
        undefined,
        syntheticId,
      );

      const deleteOps = mockDb.deletes.filter(
        (d) =>
          d.table === 'execution_jobs' &&
          d.where.some((w) => w[0] === 'job_id' && w[2] === syntheticId),
      );
      expect(deleteOps.length).toBe(1);

      expect(await tracker.findSyntheticJobId('run-synth', 'deploy')).toBeUndefined();
    });

    it('handles missing synthetic ID gracefully (DB delete is a noop on nonexistent row)', async () => {
      await setupRunWithSyntheticJob();

      // A nonexistent synthetic ID does not error. The DB delete runs unconditionally
      // (cluster correctness) and is a no-op here, so the original synthetic entry survives.
      await tracker.addJobsToRun(
        'run-synth',
        [{ jobId: 'real-deploy-job-id', jobName: 'deploy' }],
        undefined,
        'nonexistent-synthetic-id',
      );

      const deleteOps = mockDb.deletes.filter(
        (d) =>
          d.table === 'execution_jobs' &&
          d.where.some((w) => w[0] === 'job_id' && w[2] === 'nonexistent-synthetic-id'),
      );
      expect(deleteOps.length).toBe(1);

      expect(await tracker.findSyntheticJobId('run-synth', 'deploy')).toBe(syntheticId);
    });

    it('cleans up synthetic DB row on rerouted peer with empty in-memory run.jobs', async () => {
      // Cluster: peer B gets onExecutionStarted for only the upstream job via reroute; the
      // synthetic row lives only in the shared DB (inserted by the ingesting peer).
      // dispatchReadyJob then calls addJobsToRun on peer B with replaceSyntheticId, and the
      // orphan DB row must be deleted although run.jobs has no entry for it.
      await startRun(tracker, {
        runId: 'run-cross-peer',
        deliveryId: 'delivery-3',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'job-upstream', jobName: 'build' }],
      });

      await tracker.addJobsToRun(
        'run-cross-peer',
        [{ jobId: 'real-deploy-x', jobName: 'deploy' }],
        undefined,
        'needs-pending-deploy-xpeer',
      );

      const deleteOps = mockDb.deletes.filter(
        (d) =>
          d.table === 'execution_jobs' &&
          d.where.some((w) => w[0] === 'job_id' && w[2] === 'needs-pending-deploy-xpeer'),
      );
      expect(deleteOps.length).toBe(1);
    });

    it('findSyntheticJobId never returns the placeholder of a job whose name extends the asked one', async () => {
      await startRun(tracker, {
        runId: 'run-prefix-names',
        deliveryId: 'delivery-prefix',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'job-upstream', jobName: 'lint' }],
      });
      await tracker.addJobsToRun('run-prefix-names', [
        { jobId: 'needs-pending-build-and-push-uuid1', jobName: 'build-and-push' },
        { jobId: 'needs-pending-build-uuid2', jobName: 'build' },
      ]);

      // fails-when: the in-memory scan matches on the `needs-pending-build-` prefix alone
      expect(await tracker.findSyntheticJobId('run-prefix-names', 'build')).toBe(
        'needs-pending-build-uuid2',
      );
      // breaks-if-wrong: the longer name still finds its own placeholder
      expect(await tracker.findSyntheticJobId('run-prefix-names', 'build-and-push')).toBe(
        'needs-pending-build-and-push-uuid1',
      );
    });

    it('findSyntheticJobId falls back to DB when another peer inserted the synthetic row', async () => {
      // Cross-peer: this tracker never ingested the webhook, so the synthetic row exists
      // only in the shared DB (inserted by the ingesting peer).
      await startRun(tracker, {
        runId: 'run-cross-peer',
        deliveryId: 'delivery-2',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'job-real-1', jobName: 'build' }],
      });
      await tracker.addJobsToRun('run-cross-peer', [
        { jobId: 'needs-pending-deploy-cross-peer-uuid', jobName: 'deploy' },
      ]);

      // Drop in-memory state for this run (simulate different peer).
      // @ts-expect-error - access private runs for test setup
      tracker.runs.delete('run-cross-peer');

      // DB fallback should still locate the synthetic row by (run_id, job_name, job_id LIKE prefix)
      expect(await tracker.findSyntheticJobId('run-cross-peer', 'deploy')).toBe(
        'needs-pending-deploy-cross-peer-uuid',
      );
    });
  });

  describe('emitScalerEvent last_provisioning_error persistence', () => {
    it('persists the failure detail to dispatch_queue on scaler.failed', async () => {
      const detail = 'agent process exited 1\n--- captured output ---\nboom';
      tracker.emitScalerEvent('run-1', 'queue-row-1', {
        agentId: 'agent-1',
        eventType: ScalerEventType.enum['scaler.failed'],
        detail,
        timestampMs: Date.now(),
      });

      // The UPDATE is fire-and-forget, so poll the captured updates.
      await vi.waitFor(() => {
        const update = mockDb.updates.find(
          (u) =>
            u.table === 'dispatch_queue' &&
            u.where.some((w) => w[0] === 'id' && w[1] === '=' && w[2] === 'queue-row-1'),
        );
        expect(update).toBeDefined();
        expect(update!.values.last_provisioning_error).toBe(detail);
      });
    });

    it('does not write dispatch_queue on a non-failure scaler event', async () => {
      tracker.emitScalerEvent('run-1', 'queue-row-1', {
        agentId: 'agent-1',
        eventType: ScalerEventType.enum['scaler.ready'],
        detail: 'container started',
        timestampMs: Date.now(),
      });

      // Flush any microtasks a fire-and-forget write might have queued.
      await Promise.resolve();
      await Promise.resolve();

      const update = mockDb.updates.find((u) => u.table === 'dispatch_queue');
      expect(update).toBeUndefined();
    });
  });

  describe('recordInitFailureRun', () => {
    it('creates a failed execution_runs row with init_failure populated', async () => {
      const runId = 'run-init-fail-1';
      await tracker.recordInitFailureRun({
        runId,
        workflowName: 'wf',
        provider: 'github',
        repoIdentifier: 'org/repo',
        ref: 'refs/heads/main',
        sha: 'deadbeef',
        deliveryId: 'd1',
        providerContext: {},
        routingKey: 'github:1',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.secret_resolution,
          message: 'Failed to resolve workflow secret context',
        },
      });

      const runInsert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === runId,
      );
      expect(runInsert).toBeDefined();
      expect(runInsert!.values.status).toBe(ExecutionRunStatus.enum.failed);
      expect(runInsert!.values.failure_reason).toBe('Failed to resolve workflow secret context');
      expect(runInsert!.values.init_failure).toBe(
        JSON.stringify({
          scope: 'run',
          category: 'secret_resolution',
          message: 'Failed to resolve workflow secret context',
        }),
      );
    });

    it('also fires onExecutionStatusChange with initFailure', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const initFailTracker = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange,
      });

      await initFailTracker.recordInitFailureRun({
        runId: 'run-init-fail-2',
        workflowName: 'wf',
        provider: 'github',
        repoIdentifier: 'org/repo',
        ref: 'refs/heads/main',
        sha: 'deadbeef',
        deliveryId: 'd1',
        providerContext: {},
        routingKey: 'github:1',
        initFailure: {
          scope: 'run',
          category: InitFailureCategory.enum.install_secrets,
          message: '.npmrc resolution rejected',
        },
      });

      expect(onExecutionStatusChange).toHaveBeenCalledOnce();
      const lastCall = onExecutionStatusChange.mock.calls.at(-1)!;
      // Positional args: runId, status, context, jobCount, startedAt,
      // completedAt, durationMs, failureReason, logBytes, initFailure.
      expect(lastCall[1]).toBe(ExecutionRunStatus.enum.failed);
      expect(lastCall[9]).toMatchObject({ category: 'install_secrets' });
    });

    const initFailureArgs = (runId: string) => ({
      runId,
      workflowName: 'wf',
      provider: 'github',
      repoIdentifier: 'org/repo',
      ref: 'refs/heads/main',
      sha: 'deadbeef',
      deliveryId: 'd1',
      providerContext: {},
      routingKey: 'github:1',
      initFailure: {
        scope: 'run' as const,
        category: InitFailureCategory.enum.secret_resolution,
        message: 'init blew up',
      },
    });

    it('overwrites a live run row rather than leaving it mid-flight', async () => {
      const runId = 'run-init-fail-upsert';
      // Dispatch already registered the run before init failed, so the insert
      // conflicts. Leaving the pending row untouched would strand the run.
      await startRun(tracker, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await tracker.recordInitFailureRun(initFailureArgs(runId));

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      );
      expect(update).toBeDefined();
      expect(update!.values.status).toBe(ExecutionRunStatus.enum.failed);
    });

    it('a late job status cannot re-finalize an init-failed run', async () => {
      const runId = 'run-init-fail-late-status';
      await startRun(tracker, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await tracker.recordInitFailureRun(initFailureArgs(runId));

      // The run is stamped complete, so the late success neither rolls it up nor
      // overwrites the recorded failure.
      await tracker.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());

      expect(onExecutionComplete).not.toHaveBeenCalled();
      const rewrite = mockDb.updates.find(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.run_id === runId &&
          u.values.status === ExecutionRunStatus.enum.success,
      );
      expect(rewrite).toBeUndefined();
    });

    it('does not overwrite an already-terminal run row', async () => {
      const runId = 'run-init-fail-terminal-guard';
      // A run that genuinely finished must not be rewritten as failed by a late
      // init-failure record.
      await startRun(tracker, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await tracker.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());
      const before = mockDb.updates.filter(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      ).length;

      await tracker.recordInitFailureRun(initFailureArgs(runId));

      const after = mockDb.updates.filter(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      ).length;
      expect(after).toBe(before);
    });

    it('does not forward a failure the terminal guard rejected', async () => {
      // The Platform serves what it was last told and never revisits a terminal mirror row,
      // so forwarding a write this orchestrator's own guard refused would leave it reading
      // `failed` for a run this orchestrator reads as `success`, permanently.
      const runId = 'run-init-fail-no-forward';
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });
      await startRun(t, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await t.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());
      // Positive control: the genuine completion did forward `success`.
      expect(onExecutionStatusChange.mock.calls.at(-1)?.[1]).toBe(ExecutionRunStatus.enum.success);
      onExecutionStatusChange.mockClear();

      await t.recordInitFailureRun(initFailureArgs(runId));

      expect(onExecutionStatusChange).not.toHaveBeenCalled();
    });
  });

  describe('recordAcceptedDispatchFailure', () => {
    /** A re-run the dispatch registered: one job, still live. */
    const liveRerun = {
      jobs: [{ jobId: 'j1', jobName: 'build' }],
      triggerDecision: { matched: true },
      sha: 'deadbeef',
      repoIdentifier: 'org/repo',
      workflowName: 'wf',
    };
    const failureArgs = (runId: string) => ({
      runId,
      workflowName: 'wf',
      provider: 'github',
      repoIdentifier: 'org/repo',
      workflowRepoIdentifier: 'org/repo',
      ref: 'main',
      sha: 'deadbeef',
      deliveryId: `rerun:${runId}`,
      providerContext: {},
      routingKey: 'github:1',
      failureReason: 'Re-run could not be dispatched: source cache unreachable',
      triggerEvent: 'rerun',
      triggeredBy: 'user@test.com',
      triggeredByAgentLabel: 'ci-bot',
      rerunLineage: { parentRunId: 'run-parent', originalRunId: 'run-root' },
    });

    it('inserts a failed row when none exists', async () => {
      await tracker.recordAcceptedDispatchFailure(failureArgs('run-accepted-new'));

      const row = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-accepted-new',
      );
      expect(row!.values).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_class: RunFailureClass.enum.never_started,
        failure_reason: 'Re-run could not be dispatched: source cache unreachable',
        trigger_event: 'rerun',
        triggered_by: 'user@test.com',
        triggered_by_agent_label: 'ci-bot',
        parent_run_id: 'run-parent',
        original_run_id: 'run-root',
        delivery_id: 'rerun:run-accepted-new',
      });
      // No init phase names a failed dispatch.
      expect(row!.values).not.toHaveProperty('init_failure');
    });

    it('overwrites a live row the dispatch registered', async () => {
      const runId = 'run-accepted-pending';
      await startRun(tracker, { ...liveRerun, runId, deliveryId: `rerun:${runId}` });

      await tracker.recordAcceptedDispatchFailure(failureArgs(runId));

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      );
      expect(update!.values).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_reason: 'Re-run could not be dispatched: source cache unreachable',
      });
    });

    it('keeps a terminal row and forwards nothing', async () => {
      const runId = 'run-accepted-terminal';
      const forwarded: string[] = [];
      const t = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange: (_id, status) => forwarded.push(status),
      });
      await startRun(t, { ...liveRerun, runId, deliveryId: `rerun:${runId}` });
      await t.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());
      // Positive control: the genuine completion did forward `success`.
      expect(forwarded.at(-1)).toBe(ExecutionRunStatus.enum.success);
      forwarded.length = 0;
      const before = mockDb.updates.filter(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      ).length;

      await t.recordAcceptedDispatchFailure(failureArgs(runId));

      // fails-when: the upsert drops its terminal-status guard, so a finished
      // run is rewritten as failed
      const after = mockDb.updates.filter(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      ).length;
      expect(after).toBe(before);
      expect(forwarded).toEqual([]);
    });

    it('forwards the lineage and who triggered the run', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });

      await t.recordAcceptedDispatchFailure(failureArgs('run-accepted-forward'));

      const call = onExecutionStatusChange.mock.calls.at(-1)!;
      expect(call[1]).toBe(ExecutionRunStatus.enum.failed);
      expect(call[2]).toMatchObject({
        parentRunId: 'run-parent',
        originalRunId: 'run-root',
        triggeredBy: 'user@test.com',
        triggeredByAgentLabel: 'ci-bot',
        triggerEvent: 'rerun',
        failureClass: RunFailureClass.enum.never_started,
      });
      expect(call[7]).toBe('Re-run could not be dispatched: source cache unreachable');
      expect(call[9]).toBeUndefined();
    });
  });

  describe('recordRunHeld', () => {
    const heldArgs = (runId: string) => ({
      runId,
      workflowName: 'wf',
      provider: 'github',
      repoIdentifier: 'org/repo',
      ref: 'refs/heads/main',
      sha: 'deadbeef',
      deliveryId: 'd1',
      providerContext: {},
      routingKey: 'github:1',
      contextName: 'prod',
      reason: 'registries',
    });

    it('overwrites a live run row so the hold is visible', async () => {
      const runId = 'run-held-upsert';
      await startRun(tracker, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await tracker.recordRunHeld(heldArgs(runId));

      const update = mockDb.updates.find(
        (u) => u.table === 'execution_runs' && u.values.run_id === runId,
      );
      expect(update).toBeDefined();
      expect(update!.values.status).toBe(ExecutionRunStatus.enum.held);
    });

    it('drops the in-memory run so a held run is not finalized', async () => {
      const runId = 'run-held-delete';
      await startRun(tracker, {
        runId,
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'deadbeef',
        deliveryId: 'd1',
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'j1', jobName: 'build' }],
      });
      await tracker.recordRunHeld(heldArgs(runId));

      // The jobs registered before the gate held the run must not satisfy the
      // completion check: the run is paused, not finished.
      await tracker.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());
      expect(onExecutionComplete).not.toHaveBeenCalledWith(
        runId,
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(tracker.getReplayData().find((r) => r.runId === runId)).toBeUndefined();
    });

    it('does not rehydrate a held run from the DB', async () => {
      const runId = 'run-held-no-rehydrate';
      await tracker.recordRunHeld(heldArgs(runId));

      // A late status from the pre-hold dispatch must not resurrect the run:
      // rehydrating it would let the recovered job set roll up as complete
      // while the run is still parked at the install gate.
      await tracker.onJobStatus(runId, 'j1', ExecutionJobStatus.enum.success, Date.now());

      expect(tracker.getReplayData().find((r) => r.runId === runId)).toBeUndefined();
      expect(onExecutionComplete).not.toHaveBeenCalled();
    });
  });

  describe('a held global evaluation round', () => {
    it('stamps the round marker and the dispatch source on the held row', async () => {
      // The release and the re-run both branch on the marker, and the release
      // rebuilds the dispatch pair from the dispatch source.
      await tracker.recordRunHeld({
        runId: 'run-held-round',
        workflowName: '__globaleval__org/ci',
        provider: 'github',
        repoIdentifier: 'org/app',
        workflowRepoIdentifier: 'org/ci',
        ref: 'main',
        sha: 'deadbeef',
        deliveryId: 'd1',
        providerContext: {},
        routingKey: 'github:1',
        dispatchRoutingKey: 'gitlab:7',
        reason: 'fork_pr',
        isGlobalEvalRound: true,
        heldRoundWorkflows: ['org-scan', 'org-gen'],
      });

      const insert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-held-round',
      );
      expect(insert!.values).toMatchObject({
        status: ExecutionRunStatus.enum.held,
        is_global_eval_round: true,
        dispatch_routing_key: 'gitlab:7',
      });
      // fails-when: the covered workflows are not recorded for the release to check
      expect(JSON.parse(insert!.values.trigger_decision as string)).toEqual({
        heldRoundWorkflows: ['org-scan', 'org-gen'],
      });
    });

    it('leaves both columns at their defaults on an ordinary held run', async () => {
      await tracker.recordRunHeld({
        runId: 'run-held-plain',
        workflowName: 'wf',
        provider: 'github',
        repoIdentifier: 'org/app',
        workflowRepoIdentifier: 'org/app',
        ref: 'main',
        sha: 'deadbeef',
        deliveryId: 'd1',
        providerContext: {},
        routingKey: 'github:1',
        reason: 'fork_pr',
      });

      const insert = mockDb.inserts.find(
        (i) => i.table === 'execution_runs' && i.values.run_id === 'run-held-plain',
      );
      expect(insert!.values).not.toHaveProperty('is_global_eval_round');
      expect(insert!.values).not.toHaveProperty('dispatch_routing_key');
      // breaks-if-wrong: an ordinary held run's decision blob stays null
      expect(insert!.values.trigger_decision).toBeNull();
    });

    function settleDb(row: Record<string, unknown> | undefined) {
      const where = vi.fn();
      const set = vi.fn();
      const chain = {
        where: (...args: unknown[]) => {
          where(...args);
          return chain;
        },
        returningAll: () => ({ executeTakeFirst: async () => row }),
      };
      const db = {
        updateTable: () => ({
          set: (values: unknown) => {
            set(values);
            return chain;
          },
        }),
      } as unknown as Kysely<Database>;
      return { db, where, set };
    }

    const ROUND_ROW = {
      workflow_name: '__globaleval__org/ci',
      provider: 'github',
      repo_identifier: 'org/app',
      workflow_repo_identifier: 'org/ci',
      sha: 'abc',
      routing_key: 'github:1',
      ref: 'main',
      started_at: new Date(),
    };

    it('settles a released round only while its release holds the claim, and forwards the outcome', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db, where, set } = settleDb(ROUND_ROW);
      const t = new ExecutionTracker({ db, onExecutionStatusChange });

      await t.completeReleasedGlobalEvalRound('run-r', {
        status: ExecutionRunStatus.enum.failed,
        reason: 'no verdict',
      });

      // fails-when: a release that did not claim the round settles it
      expect(where).toHaveBeenCalledWith('status', '=', ExecutionRunStatus.enum.pending);
      expect(where).toHaveBeenCalledWith('is_global_eval_round', '=', true);
      expect(set.mock.calls[0][0]).toMatchObject({
        status: ExecutionRunStatus.enum.failed,
        failure_reason: 'no verdict',
      });
      expect(onExecutionStatusChange.mock.calls[0][1]).toBe(ExecutionRunStatus.enum.failed);
      expect(onExecutionStatusChange.mock.calls[0][2]).toMatchObject({ isGlobalEvalRound: true });
    });

    it('counts no execution for a settled success, and marks its frame as a round', async () => {
      // A round is not an execution: its success frame must not reach the
      // Platform as an ordinary terminal run, which notifies and fires webhooks.
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db } = settleDb(ROUND_ROW);
      const t = new ExecutionTracker({ db, onExecutionStatusChange });
      const counted = vi.mocked(executionsTotal.add);
      counted.mockClear();

      await t.completeReleasedGlobalEvalRound('run-r', { status: ExecutionRunStatus.enum.success });

      // fails-when: an approved round bumps executions_total{status=success}
      expect(counted).not.toHaveBeenCalled();
      expect(onExecutionStatusChange.mock.calls[0][1]).toBe(ExecutionRunStatus.enum.success);
      expect(onExecutionStatusChange.mock.calls[0][2]).toMatchObject({ isGlobalEvalRound: true });
    });

    it('marks the held frame of a round as a round', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const t = new ExecutionTracker({ db: mockDb.db as any, onExecutionStatusChange });
      await t.recordRunHeld({
        runId: 'run-held-frame',
        workflowName: '__globaleval__org/ci',
        provider: 'github',
        repoIdentifier: 'org/app',
        workflowRepoIdentifier: 'org/ci',
        ref: 'main',
        sha: 'deadbeef',
        deliveryId: 'd1',
        providerContext: {},
        routingKey: 'github:1',
        reason: 'fork_pr',
        isGlobalEvalRound: true,
      });

      // fails-when: the Platform mirrors the held round as an organization-wide workflow run
      expect(onExecutionStatusChange.mock.calls[0][2]).toMatchObject({ isGlobalEvalRound: true });
    });

    it('marks the cancelled frame of a rejected round, and only of a round', async () => {
      for (const isRound of [true, false]) {
        const onExecutionStatusChange = vi.fn();
        const { db } = settleDb({ ...ROUND_ROW, is_global_eval_round: isRound });
        const t = new ExecutionTracker({ db, onExecutionStatusChange });

        await t.cancelHeldRun('run-r', 'rejected');

        const frame = onExecutionStatusChange.mock.calls[0][2];
        if (isRound) expect(frame).toMatchObject({ isGlobalEvalRound: true });
        else expect(frame).not.toHaveProperty('isGlobalEvalRound');
      }
    });

    it('claims a held round once', async () => {
      const where = vi.fn();
      let updated = 1n;
      const chain = {
        where: (...args: unknown[]) => {
          where(...args);
          return chain;
        },
        executeTakeFirst: async () => {
          const result = { numUpdatedRows: updated };
          updated = 0n;
          return result;
        },
      };
      const db = {
        updateTable: () => ({
          set: (values: unknown) => {
            set(values);
            return chain;
          },
        }),
      } as unknown as Kysely<Database>;
      const set = vi.fn();
      const t = new ExecutionTracker({ db });

      expect(await t.claimHeldGlobalEvalRound('run-r')).toBe(true);
      // Claimed into `pending`: orphan recovery fails a stale `running` row with no jobs.
      expect(set).toHaveBeenCalledWith({ status: ExecutionRunStatus.enum.pending });
      expect(await t.claimHeldGlobalEvalRound('run-r')).toBe(false);
      // fails-when: the claim is not guarded on the row still being held
      expect(where).toHaveBeenCalledWith('status', '=', ExecutionRunStatus.enum.held);
      expect(where).toHaveBeenCalledWith('is_global_eval_round', '=', true);
    });

    it('cancels a jobless run that is neither terminal nor held and forwards the frame', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db, where, set } = settleDb({
        ...ROUND_ROW,
        workflow_name: 'ci',
        workflow_repo_identifier: null,
        is_global_eval_round: false,
        failure_reason: 'cancelled by a user',
      });
      const t = new ExecutionTracker({ db, onExecutionStatusChange });

      expect(await t.cancelJoblessRun('run-j', 'fallback reason')).toBe(true);

      expect(set.mock.calls[0][0]).toMatchObject({
        status: ExecutionRunStatus.enum.cancelled,
        failure_class: RunFailureClass.enum.cancelled,
      });
      // fails-when: a held run is cancelled here, leaving its approval request live
      expect(where).toHaveBeenCalledWith('status', 'not in', [
        ...TERMINAL_RUN_STATES,
        ExecutionRunStatus.enum.held,
      ]);
      // The no-job-rows guard only a database evaluates is covered against
      // Postgres in execution-tracker-cancel-jobless.test.ts.
      expect(where.mock.calls.some((c) => c.length === 1)).toBe(true);
      expect(onExecutionStatusChange.mock.calls[0][1]).toBe(ExecutionRunStatus.enum.cancelled);
      expect(onExecutionStatusChange.mock.calls[0][2]).not.toHaveProperty('isGlobalEvalRound');
      // The reason the cancel already stamped wins.
      expect(onExecutionStatusChange.mock.calls[0][7]).toBe('cancelled by a user');
    });

    it('forwards nothing when the jobless cancel matched no row', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db } = settleDb(undefined);
      const t = new ExecutionTracker({ db, onExecutionStatusChange });

      expect(await t.cancelJoblessRun('run-j', 'r')).toBe(false);
      expect(onExecutionStatusChange).not.toHaveBeenCalled();
    });

    it.each([
      ['cancelHeldRun', (t: ExecutionTracker) => t.cancelHeldRun('run-r', 'install gate rejected')],
      [
        'completeReleasedGlobalEvalRound',
        (t: ExecutionTracker) =>
          t.completeReleasedGlobalEvalRound('run-r', { status: ExecutionRunStatus.enum.success }),
      ],
      ['cancelJoblessRun', (t: ExecutionTracker) => t.cancelJoblessRun('run-r', 'cancelled')],
    ])('%s seals the run logs before it writes the terminal row', async (_name, act) => {
      const pending: Array<() => void> = [];
      const sealRunLogs = vi.fn(
        (_runId: string) =>
          new Promise<void>((resolve) => {
            pending.push(resolve);
          }),
      );
      const { db, set } = settleDb(ROUND_ROW);
      const t = new ExecutionTracker({ db, sealRunLogs });

      const done = act(t);
      await vi.waitFor(() => expect(sealRunLogs).toHaveBeenCalledWith('run-r'));
      // fails-when: the row turns terminal before the logs of the round or pre-hold
      // dispatch seal, and a reader of the finished run misses their tail.
      expect(set).not.toHaveBeenCalled();

      pending.splice(0).forEach((resolve) => resolve());
      await done;
      expect(set).toHaveBeenCalledTimes(1);
    });

    it('forwards nothing when no held round matched', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const { db } = settleDb(undefined);
      const t = new ExecutionTracker({ db, onExecutionStatusChange });

      await t.completeReleasedGlobalEvalRound('run-r', { status: ExecutionRunStatus.enum.success });

      expect(onExecutionStatusChange).not.toHaveBeenCalled();
    });
  });

  describe('failRun with initFailure', () => {
    it('persists init_failure on the run row and forwards it', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const initFailTracker = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange,
      });

      await startRun(initFailTracker, {
        runId: 'run-fr-1',
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'd1',
        deliveryId: null,
        routingKey: 'github:1',
      });

      await initFailTracker.failRun('run-fr-1', 'No agent for label kici:os:linux', {
        scope: 'run',
        category: InitFailureCategory.enum.no_agent,
        message: 'No agent for label kici:os:linux',
      });

      // The DB update on execution_runs carries the stringified init_failure.
      const runUpdate = mockDb.updates.find(
        (u) =>
          u.table === 'execution_runs' &&
          u.values.status === ExecutionRunStatus.enum.failed &&
          u.where.some(([col, op, val]) => col === 'run_id' && op === '=' && val === 'run-fr-1'),
      );
      expect(runUpdate).toBeDefined();
      expect(runUpdate!.values.init_failure).toBe(
        JSON.stringify({
          scope: 'run',
          category: 'no_agent',
          message: 'No agent for label kici:os:linux',
        }),
      );

      // The callback receives initFailure as the 10th positional arg.
      const lastCall = onExecutionStatusChange.mock.calls.at(-1)!;
      expect(lastCall[1]).toBe(ExecutionRunStatus.enum.failed);
      expect(lastCall[9]).toMatchObject({ category: 'no_agent' });
    });

    it('failRun emits onWorkflowComplete for a never-started run (Plane B parity)', async () => {
      const onExecutionStatusChange =
        vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
      const onWorkflowComplete = vi.fn();
      const tracker = new ExecutionTracker({
        db: mockDb.db,
        onExecutionStatusChange,
        onWorkflowComplete,
      });
      await startRun(tracker, {
        runId: 'run-fr-2',
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'd1',
        deliveryId: null,
        routingKey: 'github:1',
      });
      await tracker.failRun('run-fr-2', 'No agent for label kici:os:linux', {
        scope: 'run',
        category: InitFailureCategory.enum.no_agent,
        message: 'No agent for label kici:os:linux',
      });

      expect(onWorkflowComplete).toHaveBeenCalledOnce();
      const data = onWorkflowComplete.mock.calls[0][0];
      expect(data).toMatchObject({
        runId: 'run-fr-2',
        workflowName: 'wf',
        status: ExecutionRunStatus.enum.failed,
        repo: 'org/repo',
        routingKey: 'github:1',
      });
      expect(data.duration).toBeGreaterThanOrEqual(0);
      expect(Array.isArray(data.jobResults)).toBe(true);
    });

    it('failRun without in-memory run state does not emit onWorkflowComplete', async () => {
      const onWorkflowComplete = vi.fn();
      const tracker = new ExecutionTracker({
        db: mockDb.db,
        onWorkflowComplete,
      });
      // No onExecutionStarted → no in-memory run; the emit lives inside the
      // `if (run)` block, so a DB-only failRun must not fire it.
      await tracker.failRun('run-fr-3', 'orphaned failure');
      expect(onWorkflowComplete).not.toHaveBeenCalled();
    });
  });

  describe('onRunTerminalCleanup', () => {
    /**
     * `onExecutionComplete` is not the terminalization chokepoint it reads as:
     * it fires only for a run whose jobs ran. These two arms end a run whose
     * jobs never did — which is exactly the run holding an un-consumed pending
     * job context — so the cleanup has to be driven from them too.
     */
    it('failRun drops the run in-process state even with no in-memory run', async () => {
      const onRunTerminalCleanup = vi.fn();
      const onExecutionComplete = vi.fn();
      const tracker = new ExecutionTracker({
        db: mockDb.db,
        onRunTerminalCleanup,
        onExecutionComplete,
      });
      // Deliberately no `onExecutionStarted`: a peer ingested the webhook, or
      // this process restarted, so nothing is tracked in memory — and the DB
      // rows keyed on this runId still have to go.
      await tracker.failRun('run-cleanup-1', 'Approval expired for job hold');
      expect(onRunTerminalCleanup).toHaveBeenCalledWith('run-cleanup-1');
      expect(onExecutionComplete).not.toHaveBeenCalled();
    });

    it('failRun drops the run in-process state for a tracked run', async () => {
      const onRunTerminalCleanup = vi.fn();
      const tracker = new ExecutionTracker({ db: mockDb.db, onRunTerminalCleanup });
      await startRun(tracker, {
        runId: 'run-cleanup-2',
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        sha: 'd1',
        deliveryId: null,
        routingKey: 'github:1',
      });
      await tracker.failRun('run-cleanup-2', 'No agents available');
      expect(onRunTerminalCleanup).toHaveBeenCalledWith('run-cleanup-2');
    });

    it('cancelHeldRun drops the run in-process state', async () => {
      const onRunTerminalCleanup = vi.fn();
      // `cancelHeldRun` returns early unless the guarded UPDATE matched a row,
      // so the mock has to hand one back for the cleanup to be reachable.
      const db = {
        updateTable: () => ({
          set: () => ({
            where: () => ({
              where: () => ({
                returningAll: () => ({
                  executeTakeFirst: async () => ({
                    workflow_name: 'wf',
                    provider: 'github',
                    repo_identifier: 'org/repo',
                    sha: 'abc',
                    routing_key: 'github:1',
                    ref: 'refs/heads/main',
                    started_at: new Date(),
                  }),
                }),
              }),
            }),
          }),
        }),
      } as unknown as Kysely<Database>;
      const tracker = new ExecutionTracker({ db, onRunTerminalCleanup });
      await tracker.cancelHeldRun('run-cleanup-3', 'install gate rejected');
      expect(onRunTerminalCleanup).toHaveBeenCalledWith('run-cleanup-3');
    });

    it('cancelHeldRun does not drop state when no held row matched', async () => {
      const onRunTerminalCleanup = vi.fn();
      const db = {
        updateTable: () => ({
          set: () => ({
            where: () => ({
              where: () => ({
                returningAll: () => ({ executeTakeFirst: async () => undefined }),
              }),
            }),
          }),
        }),
      } as unknown as Kysely<Database>;
      const tracker = new ExecutionTracker({ db, onRunTerminalCleanup });
      await tracker.cancelHeldRun('run-cleanup-4', 'install gate rejected');
      expect(onRunTerminalCleanup).not.toHaveBeenCalled();
    });
  });

  describe('onJobStatus precursor_result persistence', () => {
    const start = (jobId: string, jobName: string) =>
      startRun(tracker, {
        runId: 'run-pre',
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        ref: 'main',
        sha: 'refs/heads/main',
        deliveryId: 'd1',
        jobs: [{ jobId, jobName }],
        routingKey: 'github:1',
      });
    const terminalUpdate = (jobId: string) =>
      mockDb.updates.find(
        (u) =>
          u.table === 'execution_jobs' &&
          u.values.status === ExecutionJobStatus.enum.success &&
          u.where.some(([col, op, val]) => col === 'job_id' && op === '=' && val === jobId),
      );

    it('persists the build marker on the terminal row so a sibling coordinator can read it', async () => {
      await start('build-1', '__build__wf');
      await tracker.onJobStatus(
        'run-pre',
        'build-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
        'agent-1',
        { buildComplete: true, workflowName: 'wf' },
      );
      // fails-when: the terminal upsert omits precursor_result — the shared
      // row carries the status but not the marker, and a coordinator awaiting
      // this build from the database never settles.
      const update = terminalUpdate('build-1');
      expect(update).toBeDefined();
      expect(update!.values.precursor_result).toBe(JSON.stringify({ buildComplete: true }));
    });

    it('persists the init result beside its marker', async () => {
      await start('init-1', '__init__wf');
      await tracker.onJobStatus(
        'run-pre',
        'init-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
        'agent-1',
        { initComplete: true, initResult: { env: { A: '1' } } },
      );
      expect(terminalUpdate('init-1')!.values.precursor_result).toBe(
        JSON.stringify({ initComplete: true, initResult: { env: { A: '1' } } }),
      );
    });

    it('writes no precursor_result for an ordinary job', async () => {
      // breaks-if-wrong: every ordinary job would carry a payload column it
      // never reported, and the watcher would settle nothing from it anyway.
      await start('job-1', 'test');
      await tracker.onJobStatus(
        'run-pre',
        'job-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
        'agent-1',
        { outputs: { a: 1 } },
      );
      const update = terminalUpdate('job-1');
      expect(update).toBeDefined();
      expect(update!.values).not.toHaveProperty('precursor_result');
    });
  });

  describe('onJobStatus with initFailure', () => {
    it('persists init_failure on the execution_jobs row when provided', async () => {
      const onJobStatusChange = vi.fn();
      const initFailJobTracker = new ExecutionTracker({
        db: mockDb.db,
        onJobStatusChange,
      });

      await startRun(initFailJobTracker, {
        runId: 'run-job-init',
        workflowName: 'wf',
        repoIdentifier: 'org/repo',
        ref: 'main',
        sha: 'refs/heads/main',
        deliveryId: 'd1',
        jobs: [{ jobId: 'rejected-xyz', jobName: 'deploy' }],
        routingKey: 'github:1',
      });

      await initFailJobTracker.onJobStatus(
        'run-job-init',
        'rejected-xyz',
        ExecutionJobStatus.enum.failed,
        Date.now(),
        undefined,
        {
          error: 'Rejected by protection rules',
          initFailure: {
            scope: 'job',
            category: InitFailureCategory.enum.context_rules,
            message: 'Rejected by protection rules',
            jobName: 'deploy',
          },
        },
      );

      // The upsert on execution_jobs carries the stringified init_failure
      // alongside error_message.
      const jobUpdate = mockDb.updates.find(
        (u) =>
          u.table === 'execution_jobs' &&
          u.values.status === ExecutionJobStatus.enum.failed &&
          u.where.some(
            ([col, op, val]) => col === 'job_id' && op === '=' && val === 'rejected-xyz',
          ),
      );
      expect(jobUpdate).toBeDefined();
      expect(jobUpdate!.values.error_message).toBe('Rejected by protection rules');
      expect(jobUpdate!.values.init_failure).toBe(
        JSON.stringify({
          scope: 'job',
          category: 'context_rules',
          message: 'Rejected by protection rules',
          jobName: 'deploy',
        }),
      );

      // The onJobStatusChange callback receives initFailure as its 13th
      // positional arg (contexts and workflowName follow).
      const lastCall = onJobStatusChange.mock.calls.at(-1)!;
      expect(lastCall[3]).toBe(ExecutionJobStatus.enum.failed);
      expect(lastCall[12]).toMatchObject({
        category: 'context_rules',
        scope: 'job',
        jobName: 'deploy',
      });
    });
  });

  // The per-run lock that prevents the synthetic→real job-swap race
  // (addJobsToRun vs a concurrent onJobStatus) from wedging a run in `running`.
  describe('registration window across coordinators', () => {
    const OWNER = 'coord-b';
    const SIBLING = 'coord-a';
    const RUN = 'run-ha';

    /** A tracker standing in for one coordinator of a cluster, on the shared mock DB. */
    const coordinator = (instanceId: string) => {
      const complete = vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionComplete']>>();
      const t = new ExecutionTracker({
        db: mockDb.db,
        instanceId,
        onExecutionComplete: complete,
      });
      return { tracker: t, complete };
    };

    /** The owner registers the run with its build job alone and takes the window token. */
    const ownerStartsBuildWindow = async (owner: ExecutionTracker) => {
      await startRun(owner, {
        runId: RUN,
        deliveryId: 'delivery-ha',
        providerContext: { installationId: 42 },
        triggerDecision: { matched: true },
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
      expect(owner.holdRunForPendingJobs(RUN)).toBe(true);
      await owner.registrationWindowSettled(RUN);
    };

    /**
     * The sibling's agent reports the build: the sibling holds no in-memory
     * run, so it rehydrates one from the row and learns only this job.
     */
    const siblingReportsBuild = async (sibling: ExecutionTracker, state: string) => {
      mockDb.dispatchQueueRows.set('build-1', '__build__ci');
      await sibling.onJobStatus(RUN, 'build-1', ExecutionJobStatus.enum.running, Date.now(), 'ag');
      await sibling.onJobStatus(RUN, 'build-1', state, Date.now(), 'ag', { buildComplete: true });
    };

    it('the owner writes its instance id when it takes its first token and clears it on the last release', async () => {
      const { tracker: owner } = coordinator(OWNER);
      await ownerStartsBuildWindow(owner);
      // fails-when: the token stays in-memory only — a sibling rehydrating the
      // run reads NULL and finalizes on the build job alone.
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBe(OWNER);

      // A second token does not rewrite the column; only the last release clears it.
      expect(owner.holdRunForPendingJobs(RUN)).toBe(true);
      await owner.releasePendingJobsHold(RUN);
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBe(OWNER);
      await owner.releasePendingJobsHold(RUN);
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBeNull();
    });

    it('a release after the run left memory still clears the window', async () => {
      const { tracker: owner } = coordinator(OWNER);
      await ownerStartsBuildWindow(owner);
      await owner.failRun(RUN, 'dispatch loop threw');
      // breaks-if-wrong: failRun drops the in-memory run, so a release keyed
      // on the counter alone would leave a live holder behind and every
      // sibling would defer the recovered run forever.
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBeNull();
      await owner.releasePendingJobsHold(RUN);
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBeNull();
    });

    it('a sibling that sees the build finish defers while the live owner still registers jobs', async () => {
      const { tracker: owner } = coordinator(OWNER);
      const { tracker: sibling, complete: siblingComplete } = coordinator(SIBLING);
      await ownerStartsBuildWindow(owner);
      mockDb.liveInstances.add(OWNER);

      await siblingReportsBuild(sibling, ExecutionJobStatus.enum.success);

      // fails-when: the sibling finalizes on the build job alone — the exact
      // false-green the window exists to stop.
      expect(siblingComplete).not.toHaveBeenCalled();
      expect(mockDb.runRows.get(RUN)?.status).not.toBe(ExecutionRunStatus.enum.success);
    });

    it('the owner finalizes on release with the jobs a sibling finished folded in', async () => {
      const { tracker: owner, complete: ownerComplete } = coordinator(OWNER);
      const { tracker: sibling, complete: siblingComplete } = coordinator(SIBLING);
      await ownerStartsBuildWindow(owner);
      mockDb.liveInstances.add(OWNER);
      await siblingReportsBuild(sibling, ExecutionJobStatus.enum.success);

      // The owner's watcher settled its build wait; it dispatches the real
      // job, which the sibling's agent claims and fails before the owner's
      // pipeline releases the window.
      owner.updateInMemoryJob(RUN, 'build-1', ExecutionJobStatus.enum.success);
      await owner.addJobsToRun(RUN, [{ jobId: 'check-1', jobName: 'check' }]);
      mockDb.dispatchQueueRows.set('check-1', 'check');
      await sibling.onJobStatus(RUN, 'check-1', ExecutionJobStatus.enum.failed, Date.now(), 'ag', {
        error: 'boom',
      });
      expect(siblingComplete).not.toHaveBeenCalled();

      await owner.releasePendingJobsHold(RUN);

      // breaks-if-wrong: the owner's own map still holds check-1 as pending
      // (its frames went to the sibling), so a memory-only check leaves the
      // run in `running` forever — and a status computed over the owner's
      // map alone would miss the failure.
      expect(mockDb.runRows.get(RUN)?.status).toBe(ExecutionRunStatus.enum.failed);
      expect(ownerComplete).toHaveBeenCalledWith(
        RUN,
        ExecutionRunStatus.enum.failed,
        expect.objectContaining({ workflowName: 'ci' }),
        'Failed jobs: check',
      );
      expect(siblingComplete).not.toHaveBeenCalled();
    });

    it('the sibling finalizes with the whole job set once the owner released the window', async () => {
      const { tracker: owner, complete: ownerComplete } = coordinator(OWNER);
      const { tracker: sibling, complete: siblingComplete } = coordinator(SIBLING);
      await ownerStartsBuildWindow(owner);
      mockDb.liveInstances.add(OWNER);
      await siblingReportsBuild(sibling, ExecutionJobStatus.enum.success);
      owner.updateInMemoryJob(RUN, 'build-1', ExecutionJobStatus.enum.success);
      await owner.addJobsToRun(RUN, [{ jobId: 'check-1', jobName: 'check' }]);
      await owner.releasePendingJobsHold(RUN);
      // The owner's release finds the real job still pending, so it finalizes nothing.
      expect(ownerComplete).not.toHaveBeenCalled();

      mockDb.dispatchQueueRows.set('check-1', 'check');
      await sibling.onJobStatus(RUN, 'check-1', ExecutionJobStatus.enum.success, Date.now(), 'ag');

      // breaks-if-wrong: the legitimate case — the window is gone, every job
      // is terminal, and the coordinator that saw the last job must finish
      // the run, or nothing does.
      expect(mockDb.runRows.get(RUN)?.status).toBe(ExecutionRunStatus.enum.success);
      expect(siblingComplete).toHaveBeenCalledWith(
        RUN,
        ExecutionRunStatus.enum.success,
        expect.objectContaining({ workflowName: 'ci' }),
        undefined,
      );
    });

    it('a dead holder reads as no window', async () => {
      const { tracker: owner } = coordinator(OWNER);
      const { tracker: sibling, complete: siblingComplete } = coordinator(SIBLING);
      await ownerStartsBuildWindow(owner);
      // The owner's heartbeat row is stale — it is gone.
      mockDb.liveInstances.clear();

      await siblingReportsBuild(sibling, ExecutionJobStatus.enum.success);

      // breaks-if-wrong: a holder that died mid-window would otherwise hold the
      // run open forever, since nothing will ever clear its id.
      expect(siblingComplete).toHaveBeenCalledWith(
        RUN,
        ExecutionRunStatus.enum.success,
        expect.anything(),
        undefined,
      );
    });

    it('a sibling-owned job that is not terminal keeps the run open even with no window', async () => {
      // A two-job run the owner registered in full and never held a window on:
      // the sibling's agent finishes one job while the other still runs.
      const { tracker: owner } = coordinator(OWNER);
      const { tracker: sibling, complete: siblingComplete } = coordinator(SIBLING);
      await startRun(owner, {
        runId: RUN,
        deliveryId: 'delivery-ha',
        jobs: [
          { jobId: 'j1', jobName: 'lint' },
          { jobId: 'j2', jobName: 'test' },
        ],
      });
      mockDb.dispatchQueueRows.set('j1', 'lint');
      await sibling.onJobStatus(RUN, 'j1', ExecutionJobStatus.enum.success, Date.now(), 'ag');

      // fails-when: the sibling's map holds only j1, so a memory-only check
      // finalizes a two-job run after one job.
      expect(siblingComplete).not.toHaveBeenCalled();
      expect(mockDb.runRows.get(RUN)?.status).not.toBe(ExecutionRunStatus.enum.success);

      mockDb.dispatchQueueRows.set('j2', 'test');
      await sibling.onJobStatus(RUN, 'j2', ExecutionJobStatus.enum.success, Date.now(), 'ag');
      expect(siblingComplete).toHaveBeenCalledTimes(1);
      expect(mockDb.runRows.get(RUN)?.status).toBe(ExecutionRunStatus.enum.success);
    });

    it('a tracker with no instance id holds no durable window', async () => {
      await startRun(tracker, {
        runId: RUN,
        deliveryId: 'delivery-ha',
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
      tracker.holdRunForPendingJobs(RUN);
      await tracker.registrationWindowSettled(RUN);
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBeUndefined();
    });
  });

  describe('runs finished by another coordinator are released from memory', () => {
    const RUN = 'run-elsewhere';
    const start = async (t: ExecutionTracker, runId = RUN) => {
      await startRun(t, {
        runId,
        deliveryId: 'd',
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
    };
    const finishedElsewhere = (runId: string, status: string) =>
      mockDb.runRows.set(runId, { ...mockDb.runRows.get(runId), status });

    it('the sweep releases a run whose row another writer finished, without re-emitting completion', async () => {
      const onRunTerminalCleanup = vi.fn();
      const complete = vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionComplete']>>();
      const t = new ExecutionTracker({
        db: mockDb.db,
        instanceId: 'coord-a',
        onExecutionComplete: complete,
        onRunTerminalCleanup,
      });
      await start(t);
      expect(t.holdRunForPendingJobs(RUN)).toBe(true);
      expect(t.getActiveRunCount()).toBe(1);
      finishedElsewhere(RUN, ExecutionRunStatus.enum.success);

      expect(await t.pruneRunsFinishedElsewhere()).toBe(1);

      // fails-when: the sweep does not exist or never matches — the run stays
      // active in memory for the life of the process, one per
      // cross-coordinator run.
      expect(t.getActiveRunCount()).toBe(0);
      expect(onRunTerminalCleanup).toHaveBeenCalledWith(RUN);
      // The finalizer already emitted these and wrote the row.
      expect(complete).not.toHaveBeenCalled();
      expect(mockDb.updates.filter((u) => u.table === 'execution_runs' && u.values.status)).toEqual(
        [],
      );
      // A token counted before the release cannot hold the dead run open, and
      // the late release clears the durable window rather than finding a run.
      expect(t.holdRunForPendingJobs(RUN)).toBe(false);
      await t.releasePendingJobsHold(RUN);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);
      expect(t.isRunComplete(RUN)).toBe(false); // gone from memory entirely
      expect(await t.pruneRunsFinishedElsewhere()).toBe(0); // idempotent
    });

    it('the sweep seals the step logs this coordinator still buffers for the run', async () => {
      const sealRunLogs = vi.fn(async (_runId: string) => {});
      const t = new ExecutionTracker({ db: mockDb.db, instanceId: 'coord-a', sealRunLogs });
      await start(t);
      expect(await t.pruneRunsFinishedElsewhere()).toBe(0);
      expect(sealRunLogs).not.toHaveBeenCalled();

      finishedElsewhere(RUN, ExecutionRunStatus.enum.success);
      expect(await t.pruneRunsFinishedElsewhere()).toBe(1);
      // fails-when: the release sheds the run without a seal — chunks of a job an
      // orchestrator-side writer ended stay buffered here and are never readable.
      expect(sealRunLogs).toHaveBeenCalledWith(RUN);
    });

    it('leaves a run this coordinator still legitimately holds alone', async () => {
      const onRunTerminalCleanup = vi.fn();
      const t = new ExecutionTracker({
        db: mockDb.db,
        instanceId: 'coord-b',
        onRunTerminalCleanup,
      });
      await start(t);
      expect(t.holdRunForPendingJobs(RUN)).toBe(true);
      await t.registrationWindowSettled(RUN);
      // The row is still running: the window is open and nothing finished it.
      expect(await t.pruneRunsFinishedElsewhere()).toBe(0);
      // breaks-if-wrong: a run mid-window pruned here loses its token, and the
      // sibling's next terminal frame finalizes the run on the build alone.
      expect(t.getActiveRunCount()).toBe(1);
      expect(onRunTerminalCleanup).not.toHaveBeenCalled();
      expect(mockDb.runRows.get(RUN)?.registration_window_instance_id).toBe('coord-b');
    });

    it('a replayed terminal frame for a run finished elsewhere releases it too', async () => {
      const t = new ExecutionTracker({ db: mockDb.db, instanceId: 'coord-a' });
      // The job row is already terminal (a sibling's agent reported it) and
      // the run row is finished; the agent's outbox then replays the frame here.
      const other = 'run-elsewhere-2';
      await start(t, other);
      mockDb.jobRows.set(`${other}:build-1`, {
        ...mockDb.jobRows.get(`${other}:build-1`)!,
        status: ExecutionJobStatus.enum.success,
      });
      finishedElsewhere(other, ExecutionRunStatus.enum.failed);
      expect(t.getActiveRunCount()).toBe(1);
      await t.onJobStatus(other, 'build-1', ExecutionJobStatus.enum.success, Date.now());
      // fails-when: the already-terminal early return leaves the run in memory.
      expect(t.getActiveRunCount()).toBe(0);
    });
  });

  describe('terminal run writes are monotonic', () => {
    const start = async (t: ExecutionTracker, runId: string) => {
      await startRun(t, {
        runId,
        deliveryId: 'd',
        jobs: [{ jobId: 'build-1', jobName: '__build__ci' }],
      });
    };

    it('onBuildFailed does not overwrite a run a sibling already finished', async () => {
      await start(tracker, 'run-mono');
      // A sibling coordinator finished the whole run in the meantime.
      mockDb.runRows.set('run-mono', {
        ...mockDb.runRows.get('run-mono'),
        status: ExecutionRunStatus.enum.success,
      });
      await tracker.onBuildFailed('run-mono');
      // fails-when: the build-failure write is unguarded — the run the sibling
      // completed green is flipped to failed by a stale build wait.
      expect(mockDb.runRows.get('run-mono')?.status).toBe(ExecutionRunStatus.enum.success);
    });

    // fails-when: a build-failed run is never pruned — the check-run reporter's state for it
    // (latches included) lives for the process lifetime
    it('onBuildFailed prunes the run', async () => {
      vi.useFakeTimers();
      try {
        const onRunPruned = vi.fn();
        const t = new ExecutionTracker({ db: mockDb.db as any, onRunPruned });
        await start(t, 'run-prune-built');
        await t.onBuildFailed('run-prune-built');
        expect(onRunPruned).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        expect(onRunPruned).toHaveBeenCalledWith('run-prune-built');
      } finally {
        vi.useRealTimers();
      }
    });

    it('onBuildFailedBeforeTracking prunes the run', async () => {
      vi.useFakeTimers();
      try {
        const onRunPruned = vi.fn();
        const t = new ExecutionTracker({ db: mockDb.db as any, onRunPruned });
        await t.onBuildFailedBeforeTracking(
          'run-prune-early',
          'ci',
          'github',
          'acme/app',
          'main',
          'abc',
          'd',
          {},
          'rk',
        );
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
        expect(onRunPruned).toHaveBeenCalledWith('run-prune-early');
      } finally {
        vi.useRealTimers();
      }
    });

    it('onBuildFailed still fails a running run', async () => {
      await start(tracker, 'run-mono-ok');
      await tracker.onBuildFailed('run-mono-ok');
      // breaks-if-wrong: the legitimate build failure must still land.
      expect(mockDb.runRows.get('run-mono-ok')?.status).toBe(ExecutionRunStatus.enum.failed);
    });

    it('a normal completion does not overwrite a row another writer finished', async () => {
      await start(tracker, 'run-mono-fin');
      mockDb.runRows.set('run-mono-fin', {
        ...mockDb.runRows.get('run-mono-fin'),
        status: ExecutionRunStatus.enum.failed,
      });
      await tracker.onJobStatus(
        'run-mono-fin',
        'build-1',
        ExecutionJobStatus.enum.success,
        Date.now(),
      );
      expect(mockDb.runRows.get('run-mono-fin')?.status).toBe(ExecutionRunStatus.enum.failed);
    });

    it.each([
      [ExecutionJobStatus.enum.failed, ExecutionRunStatus.enum.failed],
      [ExecutionJobStatus.enum.cancelled, ExecutionRunStatus.enum.cancelled],
      [ExecutionJobStatus.enum.success, ExecutionRunStatus.enum.success],
    ])('a %s job still finalizes a running run as %s', async (jobState, runStatus) => {
      // breaks-if-wrong: a guard that rejected the write it exists to protect
      // would leave every run in `running` — the shape that has shipped before.
      await start(tracker, 'run-mono-legit');
      await tracker.onJobStatus('run-mono-legit', 'build-1', jobState, Date.now());
      expect(mockDb.runRows.get('run-mono-legit')?.status).toBe(runStatus);
    });
  });

  describe('withRunLock (per-run job-swap serialization)', () => {
    // Pure promise-chaining — no timers — so use real timers for deterministic
    // microtask flushing (the suite-wide beforeEach installs fake timers).
    beforeEach(() => {
      vi.useRealTimers();
    });
    const tick = () => new Promise<void>((r) => setTimeout(r, 0));
    type LockHarness = {
      withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T>;
      runLockTails: Map<string, unknown>;
    };

    it('serializes concurrent acquisitions for the same runId', async () => {
      const t = tracker as unknown as LockHarness;
      const order: string[] = [];
      let release1!: () => void;
      const gate = new Promise<void>((r) => {
        release1 = r;
      });
      const p1 = t.withRunLock('run-x', async () => {
        order.push('1-start');
        await gate;
        order.push('1-end');
      });
      const p2 = t.withRunLock('run-x', async () => {
        order.push('2-start');
        order.push('2-end');
      });
      await tick();
      // op2 must not start until op1 releases — proves serialization.
      expect(order).toEqual(['1-start']);
      release1();
      await Promise.all([p1, p2]);
      expect(order).toEqual(['1-start', '1-end', '2-start', '2-end']);
    });

    it('allows reentrant acquisition for the same runId without deadlocking', async () => {
      const t = tracker as unknown as LockHarness;
      // A holder re-acquiring its own runId's lock must run inline — this is the
      // onJobStatus → scheduler-hook → addJobsToRun (same runId) path. If the
      // lock were non-reentrant this would hang and the test would time out.
      const result = await t.withRunLock('run-y', () =>
        t.withRunLock('run-y', async () => 'inner-ran'),
      );
      expect(result).toBe('inner-ran');
      expect(t.runLockTails.has('run-y')).toBe(false);
    });

    it('does not serialize across different runIds', async () => {
      const t = tracker as unknown as LockHarness;
      const order: string[] = [];
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => {
        releaseA = r;
      });
      const pa = t.withRunLock('run-a', async () => {
        order.push('a-start');
        await gateA;
        order.push('a-end');
      });
      const pb = t.withRunLock('run-b', async () => {
        order.push('b-start');
        order.push('b-end');
      });
      await tick();
      // run-b proceeds while run-a is still held — different runs don't block.
      expect(order).toEqual(['a-start', 'b-start', 'b-end']);
      releaseA();
      await Promise.all([pa, pb]);
    });

    it('removes the per-run tail entry once the last holder releases', async () => {
      const t = tracker as unknown as LockHarness;
      await t.withRunLock('run-gc', async () => {});
      expect(t.runLockTails.has('run-gc')).toBe(false);
    });
  });
});

/**
 * Cross-file guard: the run roll-up (`computeRunStatus`, orchestrator) and the
 * `on-failure` needs-edge expansion (`resolveWhenToRunOn`, engine) both answer "did this
 * job fail?" from `STATUS_FAILURE_CLASS`. This pins them to the same answer for every
 * terminal status, across the package boundary: a run fails on a status exactly when that
 * status releases an `on-failure` downstream. Nothing else in either package checks this.
 */
describe('run rollup agrees with the on-failure needs edge', () => {
  const onFailure = new Set<string>(resolveWhenToRunOn('on-failure'));

  for (const status of TERMINAL_JOB_STATES) {
    it(`a run whose only job is ${status} fails iff on-failure covers ${status}`, async () => {
      const db = createMockDb();
      const onComplete = vi.fn();
      const t = new ExecutionTracker({ db: db.db, onExecutionComplete: onComplete });

      await startRun(t, {
        runId: `run-${status}`,
        ref: 'main',
        sha: 'abc',
        deliveryId: null,
        jobs: [{ jobId: 'job-1', jobName: 'only' }],
      });
      await t.onJobStatus(`run-${status}`, 'job-1', status as ExecutionJobStatus, Date.now());

      expect(onComplete).toHaveBeenCalled();
      const runStatus = onComplete.mock.calls[0][1] as string;
      expect(runStatus === ExecutionRunStatus.enum.failed).toBe(onFailure.has(status));
    });
  }
});

describe('run rollup with a rule-skipped job', () => {
  it.each([
    [
      [ExecutionJobStatus.enum.success, ExecutionJobStatus.enum.skipped],
      ExecutionRunStatus.enum.success,
    ],
    [
      [ExecutionJobStatus.enum.failed, ExecutionJobStatus.enum.skipped],
      ExecutionRunStatus.enum.failed,
    ],
  ] as const)('jobs %j roll up to %s', async (statuses, expected) => {
    const db = createMockDb();
    const onComplete = vi.fn();
    const t = new ExecutionTracker({ db: db.db, onExecutionComplete: onComplete });
    const runId = `run-mixed-${statuses.join('-')}`;

    await startRun(t, {
      runId,
      ref: 'main',
      sha: 'abc',
      deliveryId: null,
      jobs: statuses.map((_, i) => ({ jobId: `job-${i}`, jobName: `job-${i}` })),
    });
    for (const [i, status] of statuses.entries()) {
      await t.onJobStatus(runId, `job-${i}`, status, Date.now());
    }

    // fails-when: a skipped job counts as a failure in the run roll-up.
    expect(onComplete).toHaveBeenCalled();
    expect(onComplete.mock.calls[0][1]).toBe(expected);
  });
});

/**
 * A global workflow lives in one repository and fires on events from many others. The run
 * is attributed to the SOURCE repository; the DEFINING repository is recorded on the run
 * row and forwarded to the Platform on `execution.status`.
 *
 * Both are written only when the two repositories differ, which makes "workflow repo
 * present" a precise cross-repo marker; carrying it for an ordinary per-repository run
 * would destroy that property for every downstream consumer.
 */
describe('ExecutionTracker cross-repo workflow attribution', () => {
  const SOURCE_REPO = 'owner/source-repo';
  const WORKFLOW_REPO = 'owner/org-workflows';
  const JOBS = [{ jobId: 'job-1', jobName: 'test' }];

  /** A cross-repo provenance with no commit or branch recorded. */
  function repoOnly(identifier: string): WorkflowRepoProvenance {
    return { identifier, sha: null, branch: null };
  }

  function startCrossRepoRun(
    t: ExecutionTracker,
    runId: string,
    workflowRepo: WorkflowRepoProvenance | null | undefined,
  ): Promise<void> {
    return startRun(t, {
      runId,
      repoIdentifier: SOURCE_REPO,
      jobs: JOBS,
      routingKey: 'github:1',
      triggerEvent: 'push',
      workflowRepo,
    });
  }

  function contextsOf(fn: ReturnType<typeof vi.fn>): ExecutionContext[] {
    return fn.mock.calls.map((c) => c[2] as ExecutionContext);
  }

  let mockDb: ReturnType<typeof createMockDb>;
  let onExecutionStatusChange: ReturnType<typeof vi.fn>;
  let tracker: ExecutionTracker;

  beforeEach(() => {
    vi.useFakeTimers();
    mockDb = createMockDb();
    onExecutionStatusChange = vi.fn();
    tracker = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records and forwards the workflow repo when it differs from the source repo', async () => {
    await startCrossRepoRun(tracker, 'run-global', repoOnly(WORKFLOW_REPO));

    const runInsert = mockDb.inserts.find(
      (i) => i.table === 'execution_runs' && i.values.run_id === 'run-global',
    );
    expect(runInsert!.values.workflow_repo_identifier).toBe(WORKFLOW_REPO);
    // The source repo is untouched — a global run belongs to both.
    expect(runInsert!.values.repo_identifier).toBe(SOURCE_REPO);

    const ctx = contextsOf(onExecutionStatusChange).at(-1)!;
    expect(ctx.workflowRepoIdentifier).toBe(WORKFLOW_REPO);
    expect(ctx.repoIdentifier).toBe(SOURCE_REPO);
  });

  it('records workflow_sha and workflow_branch for a cross-repo run, and none for a same-repo run', async () => {
    await startCrossRepoRun(tracker, 'run-global-provenance', {
      identifier: WORKFLOW_REPO,
      sha: 'wfsha123',
      branch: 'main',
    });
    const cross = mockDb.inserts.find(
      (i) => i.table === 'execution_runs' && i.values.run_id === 'run-global-provenance',
    );
    // fails-when: the insert drops sha/branch for a cross-repo run
    expect(cross!.values.workflow_repo_identifier).toBe(WORKFLOW_REPO);
    expect(cross!.values.workflow_sha).toBe('wfsha123');
    expect(cross!.values.workflow_branch).toBe('main');

    await startCrossRepoRun(tracker, 'run-same-provenance', {
      identifier: SOURCE_REPO,
      sha: 'wfsha123',
      branch: 'main',
    });
    const same = mockDb.inserts.find(
      (i) => i.table === 'execution_runs' && i.values.run_id === 'run-same-provenance',
    );
    // breaks-if-wrong: a same-repo run (identifier === repo) must leave all
    // three columns to their NULL default, even when a commit and branch are supplied
    expect(same!.values).not.toHaveProperty('workflow_repo_identifier');
    expect(same!.values).not.toHaveProperty('workflow_sha');
    expect(same!.values).not.toHaveProperty('workflow_branch');
  });

  it('keeps forwarding the workflow repo on the terminal frame', async () => {
    await startCrossRepoRun(tracker, 'run-global-terminal', repoOnly(WORKFLOW_REPO));
    await tracker.onJobStatus(
      'run-global-terminal',
      'job-1',
      ExecutionJobStatus.enum.success,
      Date.now(),
    );

    const terminal = contextsOf(onExecutionStatusChange).at(-1)!;
    expect(onExecutionStatusChange.mock.calls.at(-1)![1]).toBe(ExecutionRunStatus.enum.success);
    expect(terminal.workflowRepoIdentifier).toBe(WORKFLOW_REPO);
  });

  it('carries the workflow repo on the reconnect state replay', async () => {
    await startCrossRepoRun(tracker, 'run-global-replay', repoOnly(WORKFLOW_REPO));

    const replayed = tracker.getReplayData().find((r) => r.runId === 'run-global-replay');
    expect(replayed!.workflowRepoIdentifier).toBe(WORKFLOW_REPO);
  });

  it('records nothing when the workflow repo equals the source repo', async () => {
    // The load-bearing case: an ordinary per-repository run whose caller passes
    // the same repository for both. Recording it would make "workflow repo
    // present" stop meaning "cross-repo global run".
    await startCrossRepoRun(tracker, 'run-same', repoOnly(SOURCE_REPO));

    const runInsert = mockDb.inserts.find(
      (i) => i.table === 'execution_runs' && i.values.run_id === 'run-same',
    );
    expect(runInsert!.values).not.toHaveProperty('workflow_repo_identifier');
    for (const ctx of contextsOf(onExecutionStatusChange)) {
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    }
    expect(tracker.getReplayData().at(-1)!.workflowRepoIdentifier).toBeUndefined();
  });

  it('records nothing when no workflow repo is supplied', async () => {
    await startCrossRepoRun(tracker, 'run-none', undefined);

    const runInsert = mockDb.inserts.find(
      (i) => i.table === 'execution_runs' && i.values.run_id === 'run-none',
    );
    expect(runInsert!.values).not.toHaveProperty('workflow_repo_identifier');
    for (const ctx of contextsOf(onExecutionStatusChange)) {
      expect(ctx.workflowRepoIdentifier).toBeUndefined();
    }
  });
});

/**
 * The paths a *restarted* orchestrator takes. In-memory state is gone, so the cross-repo
 * marker must come back off the run row; these paths lose it most easily, because nothing
 * else in the process still knows the run was global.
 */
describe('ExecutionTracker cross-repo attribution survives DB rehydration', () => {
  const SOURCE_REPO = 'owner/source-repo';
  const WORKFLOW_REPO = 'owner/org-workflows';

  let mockDb: ReturnType<typeof createMockDb>;
  let onExecutionStatusChange: Mock<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockDb = createMockDb();
    onExecutionStatusChange = vi.fn<NonNullable<ExecutionTrackerDeps['onExecutionStatusChange']>>();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Write a global run's row, then hand back a tracker with NO in-memory state. */
  async function writeGlobalRunThenRestart(runId: string): Promise<ExecutionTracker> {
    const writer = new ExecutionTracker({ db: mockDb.db });
    await startRun(writer, {
      runId,
      repoIdentifier: SOURCE_REPO,
      jobs: [{ jobId: 'job-1', jobName: 'test' }],
      routingKey: 'github:1',
      triggerEvent: 'push',
      workflowRepo: { identifier: WORKFLOW_REPO, sha: null, branch: null },
    });
    // A fresh tracker over the same DB is the restart: `this.runs` is empty, so
    // the next status update must rehydrate from the row above.
    return new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });
  }

  it('recoverRunFromDb rehydrates the workflow repo into the forwarded context', async () => {
    const restarted = await writeGlobalRunThenRestart('run-recover');

    await restarted.onJobStatus(
      'run-recover',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    const ctx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
    expect(ctx.workflowRepoIdentifier).toBe(WORKFLOW_REPO);
    expect(ctx.repoIdentifier).toBe(SOURCE_REPO);
  });

  it("crash recovery names the server from the run's source, not its provider context", async () => {
    const writer = new ExecutionTracker({ db: mockDb.db });
    await startRun(writer, {
      runId: 'run-recover-ghes',
      repoIdentifier: SOURCE_REPO,
      providerContext: INJECTED_CONTEXT,
      jobs: [{ jobId: 'job-1', jobName: 'test' }],
      routingKey: 'github:1',
    });
    // The rehydrated row reads routing_key github:1; here that source is a GHES one.
    const restarted = new ExecutionTracker({
      db: mockDb.db,
      onExecutionStatusChange,
      githubSourceOf: (rk) =>
        rk === 'github:1' ? { githubUrl: 'https://ghe.corp.example' } : undefined,
    });

    await restarted.onJobStatus(
      'run-recover-ghes',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    const ctx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
    // fails-when: a restarted orchestrator forgets the run's server
    expect(ctx.githubUrl).toBe('https://ghe.corp.example');
    expect(restarted.getExecutionContext('run-recover-ghes')?.githubUrl).toBe(
      'https://ghe.corp.example',
    );
  });

  it('a recovered run whose GitHub source is gone is marked, not named github.com', async () => {
    const writer = new ExecutionTracker({ db: mockDb.db });
    await startRun(writer, {
      runId: 'run-recover-gone',
      repoIdentifier: SOURCE_REPO,
      providerContext: INJECTED_CONTEXT,
      jobs: [{ jobId: 'job-1', jobName: 'test' }],
      routingKey: 'github:1',
    });
    // The rehydrated row reads routing_key github:1, whose source is now gone.
    const restarted = new ExecutionTracker({
      db: mockDb.db,
      onExecutionStatusChange,
      githubSourceOf: () => undefined,
    });

    await restarted.onJobStatus(
      'run-recover-gone',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    const ctx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
    // fails-when: the recovered run's frames name its GHES actor in the github.com namespace
    expect(ctx.githubSourceMissing).toBe(true);
    expect(ctx).not.toHaveProperty('githubUrl');
  });

  it('a rehydrated per-repository run still forwards no workflow repo', async () => {
    // Positive control for the assertion above: the SAME rehydration path over a
    // row with a NULL marker must forward nothing, so the test cannot be passing
    // on a mock that echoes the field unconditionally.
    const writer = new ExecutionTracker({ db: mockDb.db });
    await startRun(writer, {
      runId: 'run-recover-plain',
      repoIdentifier: SOURCE_REPO,
      jobs: [{ jobId: 'job-1', jobName: 'test' }],
      routingKey: 'github:1',
    });
    const restarted = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });

    await restarted.onJobStatus(
      'run-recover-plain',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    const ctx = onExecutionStatusChange.mock.calls.at(-1)![2] as ExecutionContext;
    expect(ctx.workflowRepoIdentifier).toBeUndefined();
    // breaks-if-wrong: a rehydrated github.com run names no server
    expect(ctx).not.toHaveProperty('githubUrl');
  });

  it('rehydrates the trust posture, so a late job keeps its reduced-privilege note', async () => {
    // The posture lives in two columns a separate dispatch-side UPDATE writes.
    // Without recovery, a job whose completion lands after a coord restart
    // would drop the note from its check summary while its siblings carry it.
    const writer = new ExecutionTracker({ db: mockDb.db });
    await startRun(writer, {
      runId: 'run-posture-recover',
      repoIdentifier: SOURCE_REPO,
      jobs: [{ jobId: 'job-1', jobName: 'test' }],
      routingKey: 'github:1',
    });
    await mockDb.db
      .updateTable('execution_runs')
      .set({ trust_tier: 'unknown', lock_file_source: 'base' })
      .where('run_id', '=', 'run-posture-recover')
      .execute();
    const restarted = new ExecutionTracker({ db: mockDb.db, onExecutionStatusChange });

    await restarted.onJobStatus(
      'run-posture-recover',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    // Read back through `getExecutionContext` — the accessor the check-run
    // completion path uses — rather than the status-change forward, which
    // builds its own context literal and carries no posture.
    expect(restarted.getExecutionContext('run-posture-recover')).toMatchObject({
      trustTier: 'unknown',
      lockFileSource: 'base',
    });
  });

  it('a rehydrated run with no recorded posture forwards none', async () => {
    // Positive control for the assertion above: the SAME path over a row whose
    // trust columns are NULL must forward nothing, so the test cannot be
    // passing on a mock that echoes the fields unconditionally.
    const restarted = await writeGlobalRunThenRestart('run-posture-none');

    await restarted.onJobStatus(
      'run-posture-none',
      'job-1',
      ExecutionJobStatus.enum.running,
      Date.now(),
    );

    const ctx = restarted.getExecutionContext('run-posture-none');
    expect(ctx).toBeDefined();
    expect(ctx).not.toHaveProperty('trustTier');
    expect(ctx).not.toHaveProperty('lockFileSource');
  });
});

/**
 * Minimal Kysely stub for the reconcile→mirror→onJobStatus chain: returns the
 * summoned run's status, its summoned_by tags, the proxy job row, and outputs.
 */
function summonedMockDb(opts: {
  runStatus: string;
  tagged: boolean;
  proxyJobId?: string | null;
  outputs?: Record<string, unknown>;
  summonedStartedAt?: Date | null;
  summonedCompletedAt?: Date | null;
  /** Captures the proxy-timing `execution_jobs` UPDATE payload, if provided. */
  proxyTimingUpdates?: Array<Record<string, unknown>>;
}): Kysely<Database> {
  const selectFrom = (table: string) => {
    let selected: string[] = [];
    const chain = {
      select: (cols: string | string[]) => {
        selected = Array.isArray(cols) ? cols : [cols];
        return chain;
      },
      where: () => chain,
      executeTakeFirst: async () => {
        if (table === 'execution_runs' && selected.includes('status')) {
          return { status: opts.runStatus };
        }
        if (table === 'execution_runs') {
          return opts.tagged
            ? {
                summoned_by_run_id: 'gate-run',
                summoned_by_proxy_job: 'repo-tests (myorg/backend:unit)',
                started_at: opts.summonedStartedAt ?? null,
                completed_at: opts.summonedCompletedAt ?? null,
              }
            : { summoned_by_run_id: null, summoned_by_proxy_job: null };
        }
        if (table === 'execution_jobs') {
          if (opts.proxyJobId === null) return undefined;
          return { job_id: opts.proxyJobId ?? 'proxy-1' };
        }
        return undefined;
      },
      execute: async () => {
        if (table === 'execution_jobs' && selected.includes('outputs')) {
          return [{ outputs: JSON.stringify(opts.outputs ?? {}) }];
        }
        return [];
      },
    };
    return chain;
  };
  const updateTable = () => {
    const chain = {
      set: (values: Record<string, unknown>) => {
        opts.proxyTimingUpdates?.push(values);
        return chain;
      },
      where: () => chain,
      execute: async () => [],
    };
    return chain;
  };
  return { selectFrom, updateTable } as unknown as Kysely<Database>;
}

describe('reconcileSummonedRunIfTerminal', () => {
  it('drives the mirror when the summoned run is already terminal at tag time', async () => {
    const db = summonedMockDb({
      runStatus: ExecutionRunStatus.enum.success,
      tagged: true,
      outputs: { coverage: '92' },
    });
    const t = new ExecutionTracker({ db });
    const spy = vi.spyOn(t, 'onJobStatus').mockResolvedValue(undefined);

    await t.reconcileSummonedRunIfTerminal('r1');

    expect(spy).toHaveBeenCalledWith(
      'gate-run',
      'proxy-1',
      ExecutionJobStatus.enum.success,
      expect.any(Number),
      undefined,
      { outputs: { coverage: '92' } },
    );
  });

  it('maps a failed run to a failed proxy status', async () => {
    const db = summonedMockDb({ runStatus: ExecutionRunStatus.enum.failed, tagged: true });
    const t = new ExecutionTracker({ db });
    const spy = vi.spyOn(t, 'onJobStatus').mockResolvedValue(undefined);

    await t.reconcileSummonedRunIfTerminal('r1');

    expect(spy).toHaveBeenCalledWith(
      'gate-run',
      'proxy-1',
      ExecutionJobStatus.enum.failed,
      expect.any(Number),
      undefined,
      undefined,
    );
  });

  it('is a no-op when the summoned run is not yet terminal', async () => {
    const db = summonedMockDb({ runStatus: ExecutionRunStatus.enum.running, tagged: true });
    const t = new ExecutionTracker({ db });
    const spy = vi.spyOn(t, 'onJobStatus').mockResolvedValue(undefined);

    await t.reconcileSummonedRunIfTerminal('r1');

    expect(spy).not.toHaveBeenCalled();
  });

  it("mirrors the summoned run's own span onto the proxy (started_at + duration)", async () => {
    const proxyTimingUpdates: Array<Record<string, unknown>> = [];
    const startedAt = new Date('2026-01-01T00:00:00.000Z');
    const completedAt = new Date('2026-01-01T00:00:45.000Z');
    const db = summonedMockDb({
      runStatus: ExecutionRunStatus.enum.success,
      tagged: true,
      summonedStartedAt: startedAt,
      summonedCompletedAt: completedAt,
      proxyTimingUpdates,
    });
    const t = new ExecutionTracker({ db });
    vi.spyOn(t, 'onJobStatus').mockResolvedValue(undefined);

    await t.reconcileSummonedRunIfTerminal('r1');

    // The proxy carries no steps and never ran, so onJobStatus alone would leave
    // started_at / duration_ms null. The span mirror sets both from the summoned
    // run so the dashboard timeline shows a real 45s bar rather than a `-` row.
    expect(proxyTimingUpdates).toEqual([
      { started_at: startedAt, completed_at: completedAt, duration_ms: 45000 },
    ]);
  });

  it('falls back to completion for a summoned run that never started', async () => {
    const proxyTimingUpdates: Array<Record<string, unknown>> = [];
    const completedAt = new Date('2026-01-01T00:00:10.000Z');
    const db = summonedMockDb({
      runStatus: ExecutionRunStatus.enum.failed,
      tagged: true,
      summonedStartedAt: null,
      summonedCompletedAt: completedAt,
      proxyTimingUpdates,
    });
    const t = new ExecutionTracker({ db });
    vi.spyOn(t, 'onJobStatus').mockResolvedValue(undefined);

    await t.reconcileSummonedRunIfTerminal('r1');

    // A run rejected before executing any step has no start; the proxy still
    // renders a point-width bar (started_at == completed_at, zero duration).
    expect(proxyTimingUpdates).toEqual([
      { started_at: completedAt, completed_at: completedAt, duration_ms: 0 },
    ]);
  });
});

// ── hasJobStarted ────────────────────────────────────────────────

/**
 * Minimal Kysely stub for `hasJobStarted`'s one `execution_jobs` read. `createMockDb()`
 * keys its `execution_jobs` reads off the `findSyntheticJobId` shape (job_name + a LIKE
 * on job_id) and tracks no status column, so it cannot express the rows this method
 * has to distinguish.
 */
function jobStateMockDb(row: { status: string; started_at: Date | null } | undefined) {
  const wheres: Array<[string, string, unknown]> = [];
  const chain = {
    where: (c: string, o: string, v: unknown) => {
      wheres.push([c, o, v]);
      return chain;
    },
    executeTakeFirst: async () => row,
  };
  return {
    db: {
      selectFrom: () => ({ select: () => chain }),
    } as unknown as Kysely<Database>,
    wheres,
  };
}

describe('ExecutionTracker.hasJobStarted', () => {
  it('reads the row keyed by (run_id, job_id)', async () => {
    const { db, wheres } = jobStateMockDb({
      status: ExecutionJobStatus.enum.running,
      started_at: null,
    });
    await new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1');
    expect(wheres).toEqual([
      ['run_id', '=', 'run-1'],
      ['job_id', '=', 'job-1'],
    ]);
  });

  // No row at all means the peer never created one — it has not started the job.
  it('is false when the row does not exist', async () => {
    const { db } = jobStateMockDb(undefined);
    await expect(new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1')).resolves.toBe(false);
  });

  it('is false for a pending row that never started', async () => {
    const { db } = jobStateMockDb({ status: ExecutionJobStatus.enum.pending, started_at: null });
    await expect(new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1')).resolves.toBe(false);
  });

  it('is true once the row is running', async () => {
    const { db } = jobStateMockDb({ status: ExecutionJobStatus.enum.running, started_at: null });
    await expect(new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1')).resolves.toBe(true);
  });

  // A job that already finished is emphatically "started" — the backstop must
  // not re-dispatch a job whose result is in.
  it('is true for a terminal row', async () => {
    const { db } = jobStateMockDb({
      status: ExecutionJobStatus.enum.success,
      started_at: new Date(),
    });
    await expect(new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1')).resolves.toBe(true);
  });

  // `started_at` is the independent half: a status that has not been advanced
  // yet still counts as started once the peer stamped a start time.
  it('is true for a still-pending row that carries a start time', async () => {
    const { db } = jobStateMockDb({
      status: ExecutionJobStatus.enum.pending,
      started_at: new Date(),
    });
    await expect(new ExecutionTracker({ db }).hasJobStarted('run-1', 'job-1')).resolves.toBe(true);
  });
});

describe('ExecutionTracker.isJobTerminal', () => {
  it('reads the row keyed by (run_id, job_id)', async () => {
    const { db, wheres } = jobStateMockDb({
      status: ExecutionJobStatus.enum.success,
      started_at: null,
    });
    await new ExecutionTracker({ db }).isJobTerminal('run-1', 'job-1');
    expect(wheres).toEqual([
      ['run_id', '=', 'run-1'],
      ['job_id', '=', 'job-1'],
    ]);
  });

  // An absent row is a job that has not started, never a finished one —
  // releasing reroute tracking on it would strand the job with no cancel path.
  it('is false when the row does not exist', async () => {
    const { db } = jobStateMockDb(undefined);
    await expect(new ExecutionTracker({ db }).isJobTerminal('run-1', 'job-1')).resolves.toBe(false);
  });

  it('is false while the job is still running', async () => {
    const { db } = jobStateMockDb({ status: ExecutionJobStatus.enum.running, started_at: null });
    await expect(new ExecutionTracker({ db }).isJobTerminal('run-1', 'job-1')).resolves.toBe(false);
  });

  // `cancelling` is a live job running its cancel hooks, not a finished one.
  it('is false while the job is cancelling', async () => {
    const { db } = jobStateMockDb({ status: ExecutionJobStatus.enum.cancelling, started_at: null });
    await expect(new ExecutionTracker({ db }).isJobTerminal('run-1', 'job-1')).resolves.toBe(false);
  });

  it.each([
    ExecutionJobStatus.enum.success,
    ExecutionJobStatus.enum.failed,
    ExecutionJobStatus.enum.cancelled,
    ExecutionJobStatus.enum.timed_out_stale,
  ])('is true for a %s row', async (status) => {
    const { db } = jobStateMockDb({ status, started_at: new Date() });
    await expect(new ExecutionTracker({ db }).isJobTerminal('run-1', 'job-1')).resolves.toBe(true);
  });
});
