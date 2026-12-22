import { describe, it, expect, vi } from 'vitest';
import {
  handleFleetHostsRequest,
  handleFleetHostRequest,
  handleFleetPreviewRequest,
  handleFleetWorkflowsForHostRequest,
  type FleetHandlerDeps,
  type ResolvedRunsOnAll,
} from './dashboard-fleet-handler.js';
import { HostStatus } from '../agent/host-roster.js';
import { type HostInventoryEntry, InventoryLifecycleClass } from '@kici-dev/engine';

function entry(agentId: string, status: 'ready' | 'unreachable' | 'stale'): HostInventoryEntry {
  return {
    agentId,
    labels: ['role:db'],
    properties: {},
    hostname: agentId,
    platform: 'linux',
    arch: 'x64',
    lifecycleClass: status === 'stale' ? 'ephemeral' : 'static',
    status,
    lastSeen: '2026-06-23T00:00:00.000Z',
  };
}

/** Build deps with a stubbed roster store + a stubbed Kysely query chain. */
function makeDeps(overrides: Partial<FleetHandlerDeps> = {}): FleetHandlerDeps {
  const rosterStore = {
    queryInventory: vi.fn().mockResolvedValue([]),
    getInventory: vi.fn().mockResolvedValue(null),
    get: vi.fn().mockResolvedValue(null),
    findFanoutTargets: vi.fn().mockResolvedValue([]),
    listFleetHosts: vi.fn().mockResolvedValue([]),
    getFleetHost: vi.fn().mockResolvedValue(null),
  } as unknown as FleetHandlerDeps['rosterStore'];
  // Minimal Kysely stub: returns an empty pinned-runs result.
  const db = {
    selectFrom: () => ({
      innerJoin: () => ({
        select: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({ execute: () => Promise.resolve([]) }),
            }),
          }),
        }),
      }),
    }),
  } as unknown as FleetHandlerDeps['db'];
  const registrationStore = {
    getAll: vi.fn().mockResolvedValue([]),
  } as unknown as FleetHandlerDeps['registrationStore'];
  return {
    db,
    rosterStore,
    rosterGraceMs: 300_000,
    resolveRunsOnAll: vi.fn().mockResolvedValue(null),
    registrationStore,
    ...overrides,
  };
}

describe('handleFleetHostsRequest', () => {
  it('returns listFleetHosts output verbatim, unconfirmed hosts included', async () => {
    const hosts = [
      { ...entry('a1', 'ready'), confirmed: true },
      { ...entry('a2', 'unreachable'), confirmed: false },
    ];
    const deps = makeDeps();
    (deps.rosterStore.listFleetHosts as ReturnType<typeof vi.fn>).mockResolvedValue(hosts);
    const res = await handleFleetHostsRequest(deps, 'req-1');
    expect(res.type).toBe('dashboard.fleet.hosts.response');
    expect(res.requestId).toBe('req-1');
    expect(res.hosts).toEqual(hosts);
    expect(deps.rosterStore.listFleetHosts).toHaveBeenCalledWith(300_000);
    expect(deps.rosterStore.queryInventory).not.toHaveBeenCalled();
  });
});

describe('handleFleetHostRequest', () => {
  it('returns the single host and an empty runs list', async () => {
    const deps = makeDeps();
    (deps.rosterStore.getFleetHost as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...entry('a1', 'ready'),
      confirmed: false,
    });
    const res = await handleFleetHostRequest(deps, 'req-2', 'a1');
    expect(deps.rosterStore.getFleetHost).toHaveBeenCalledWith('a1', 300_000);
    expect(res.host?.confirmed).toBe(false);
    expect(res.type).toBe('dashboard.fleet.host.response');
    expect(res.host?.agentId).toBe('a1');
    expect(res.runs).toEqual([]);
  });

  it('returns null host when the agent is not in the roster', async () => {
    const deps = makeDeps();
    const res = await handleFleetHostRequest(deps, 'req-3', 'missing');
    expect(res.host).toBeNull();
    expect(res.runs).toEqual([]);
  });

  it('dedups pinned runs by run id, newest-first, capped at 20', async () => {
    const now = '2026-06-23T00:00:00.000Z';
    const rows = [
      { run_id: 'r1', workflow_name: 'wf', status: 'success', created_at: new Date(now) },
      { run_id: 'r1', workflow_name: 'wf', status: 'success', created_at: new Date(now) },
      { run_id: 'r2', workflow_name: null, status: 'failed', created_at: new Date(now) },
    ];
    const db = {
      selectFrom: () => ({
        innerJoin: () => ({
          select: () => ({
            where: () => ({
              orderBy: () => ({ limit: () => ({ execute: () => Promise.resolve(rows) }) }),
            }),
          }),
        }),
      }),
    } as unknown as FleetHandlerDeps['db'];
    const deps = makeDeps({ db });
    (deps.rosterStore.getFleetHost as ReturnType<typeof vi.fn>).mockResolvedValue(
      entry('a1', 'ready'),
    );
    const res = await handleFleetHostRequest(deps, 'req-4', 'a1');
    expect(res.runs.map((r) => r.runId)).toEqual(['r1', 'r2']);
    expect(res.runs[1].workflowName).toBeNull();
  });
});

describe('handleFleetPreviewRequest', () => {
  it('returns empty match + hold when the workflow has no runsOnAll', async () => {
    const deps = makeDeps();
    const res = await handleFleetPreviewRequest(deps, 'req-5', 'no-fanout');
    expect(res.matched).toEqual([]);
    expect(res.onUnreachable).toBe('hold');
    expect(res.estimatedChildCount).toBe(0);
  });

  it('partitions matched hosts and honors onUnreachable=hold', async () => {
    const predicate: ResolvedRunsOnAll = { include: [], exclude: [], onUnreachable: 'hold' };
    const matched = [
      {
        agentId: 'ready1',
        status: HostStatus.ready,
        lifecycleClass: InventoryLifecycleClass.enum.static,
      },
      {
        agentId: 'absent1',
        status: HostStatus.unreachable,
        lifecycleClass: InventoryLifecycleClass.enum.static,
      },
      {
        agentId: 'stale1',
        status: HostStatus.stale,
        lifecycleClass: InventoryLifecycleClass.enum.ephemeral,
      },
    ];
    const deps = makeDeps({ resolveRunsOnAll: vi.fn().mockResolvedValue(predicate) });
    (deps.rosterStore.findFanoutTargets as ReturnType<typeof vi.fn>).mockResolvedValue(matched);
    (deps.rosterStore.getInventory as ReturnType<typeof vi.fn>).mockImplementation(
      async (id: string) =>
        entry(id, id === 'ready1' ? 'ready' : id === 'absent1' ? 'unreachable' : 'stale'),
    );
    const res = await handleFleetPreviewRequest(deps, 'req-6', 'fanout');
    const byDisposition = Object.fromEntries(
      res.matched.map((m) => [m.entry.agentId, m.disposition]),
    );
    expect(byDisposition).toEqual({
      ready1: 'target',
      absent1: 'unreachable-durable',
      stale1: 'skipped-ephemeral',
    });
    // ready1 (target) + absent1 (unreachable-durable counted under hold) = 2.
    expect(res.estimatedChildCount).toBe(2);
  });

  it('does not count unreachable-durable hosts when onUnreachable=skip', async () => {
    const predicate: ResolvedRunsOnAll = { include: [], exclude: [], onUnreachable: 'skip' };
    const matched = [
      {
        agentId: 'ready1',
        status: HostStatus.ready,
        lifecycleClass: InventoryLifecycleClass.enum.static,
      },
      {
        agentId: 'absent1',
        status: HostStatus.unreachable,
        lifecycleClass: InventoryLifecycleClass.enum.static,
      },
    ];
    const deps = makeDeps({ resolveRunsOnAll: vi.fn().mockResolvedValue(predicate) });
    (deps.rosterStore.findFanoutTargets as ReturnType<typeof vi.fn>).mockResolvedValue(matched);
    (deps.rosterStore.getInventory as ReturnType<typeof vi.fn>).mockImplementation(
      async (id: string) => entry(id, id === 'ready1' ? 'ready' : 'unreachable'),
    );
    const res = await handleFleetPreviewRequest(deps, 'req-7', 'fanout');
    expect(res.estimatedChildCount).toBe(1);
    expect(res.onUnreachable).toBe('skip');
  });
});

describe('handleFleetWorkflowsForHostRequest', () => {
  const exact = (value: string) => ({ kind: 'exact' as const, value });
  const reg = (
    name: string,
    runsOnAll: unknown,
    opts: { onUnreachable?: string; disabled?: boolean; sourceFile?: string | null } = {},
  ) =>
    ({
      workflow_name: name,
      repo_identifier: 'o/r',
      sourceFile: opts.sourceFile ?? `f-${name}.ts`,
      disabled: opts.disabled ?? false,
      lock_entry: {
        name,
        jobs: [{ _type: 'static', name: 'j', runsOnAll, onUnreachable: opts.onUnreachable }],
      },
    }) as unknown;

  function depsFor(
    host: HostInventoryEntry | null,
    regs: unknown[],
    scalerManaged = false,
    confirmed = true,
  ): FleetHandlerDeps {
    const deps = makeDeps();
    (deps.rosterStore.getFleetHost as ReturnType<typeof vi.fn>).mockResolvedValue(
      host ? { ...host, confirmed } : null,
    );
    (deps.rosterStore.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      host ? { agent_id: host.agentId, scaler_managed: scalerManaged } : null,
    );
    (deps.registrationStore.getAll as ReturnType<typeof vi.fn>).mockResolvedValue(regs);
    return deps;
  }

  it('lists only workflows whose runsOnAll matches the host; disposition target when ready', async () => {
    const host = { ...entry('h1', 'ready'), labels: ['role:web'] };
    const regs = [
      reg('deploy-web', { include: [[exact('role:web')]], exclude: [] }),
      reg('deploy-db', { include: [[exact('role:db')]], exclude: [] }),
    ];
    const res = await handleFleetWorkflowsForHostRequest(depsFor(host, regs), 'r1', 'h1');
    expect(res.type).toBe('dashboard.fleet.workflows-for-host.response');
    expect(res.workflows.map((w) => w.workflowName)).toEqual(['deploy-web']);
    expect(res.workflows[0].disposition).toBe('target');
    expect(res.workflows[0].repoIdentifier).toBe('o/r');
    expect(res.workflows[0].sourceFile).toBe('f-deploy-web.ts');
  });

  it('returns empty workflows when the host is absent from the roster', async () => {
    const res = await handleFleetWorkflowsForHostRequest(depsFor(null, []), 'r2', 'gone');
    expect(res.workflows).toEqual([]);
  });

  it('skips disabled workflows and workflows the host is excluded from', async () => {
    const host = { ...entry('h1', 'ready'), labels: ['role:web', 'tier:canary'] };
    const regs = [
      reg('disabled-wf', { include: [[exact('role:web')]], exclude: [] }, { disabled: true }),
      reg('excluded-wf', { include: [[exact('role:web')]], exclude: [exact('tier:canary')] }),
      reg('match-wf', { include: [[exact('role:web')]], exclude: [] }),
    ];
    const res = await handleFleetWorkflowsForHostRequest(depsFor(host, regs), 'r3', 'h1');
    expect(res.workflows.map((w) => w.workflowName)).toEqual(['match-wf']);
  });

  it('empty include groups match any host', async () => {
    const host = { ...entry('h1', 'ready'), labels: ['anything'] };
    const regs = [reg('all-hosts', { include: [], exclude: [] })];
    const res = await handleFleetWorkflowsForHostRequest(depsFor(host, regs), 'r4', 'h1');
    expect(res.workflows.map((w) => w.workflowName)).toEqual(['all-hosts']);
  });

  it('absent durable host: disposition follows onUnreachable (target on hold, unreachable-durable on skip)', async () => {
    const host = {
      ...entry('h1', 'unreachable'),
      labels: ['role:web'],
      lifecycleClass: InventoryLifecycleClass.enum.static,
    };
    const hold = [
      reg('hold-wf', { include: [[exact('role:web')]], exclude: [] }, { onUnreachable: 'hold' }),
    ];
    const skip = [
      reg('skip-wf', { include: [[exact('role:web')]], exclude: [] }, { onUnreachable: 'skip' }),
    ];
    const holdRes = await handleFleetWorkflowsForHostRequest(depsFor(host, hold), 'r5', 'h1');
    expect(holdRes.workflows[0].disposition).toBe('target');
    expect(holdRes.workflows[0].onUnreachable).toBe('hold');
    const skipRes = await handleFleetWorkflowsForHostRequest(depsFor(host, skip), 'r6', 'h1');
    expect(skipRes.workflows[0].disposition).toBe('unreachable-durable');
    expect(skipRes.workflows[0].onUnreachable).toBe('skip');
  });

  it('a scaler-managed host lists NO fan-outs, though the same host otherwise would', async () => {
    // The inverse must agree with the preview: `findFanoutTargets` excludes an
    // auto-scaler-spawned agent, so this view must not claim a fan-out to it. Both
    // directions on one host + registration differ only in `scaler_managed`, which
    // keeps this non-vacuous.
    const host = { ...entry('h1', 'ready'), labels: ['role:web'] };
    const regs = [reg('deploy-web', { include: [[exact('role:web')]], exclude: [] })];

    const fleet = await handleFleetWorkflowsForHostRequest(depsFor(host, regs, false), 'r8', 'h1');
    expect(fleet.workflows.map((w) => w.workflowName)).toEqual(['deploy-web']);

    const scaler = await handleFleetWorkflowsForHostRequest(depsFor(host, regs, true), 'r9', 'h1');
    expect(scaler.workflows).toEqual([]);
  });

  it('an unconfirmed host lists NO fan-outs, though the same host otherwise would', async () => {
    // fails-when: workflows-for-host ignores confirmed; the dispatcher never targets this host.
    const host = { ...entry('h1', 'ready'), labels: ['role:web'] };
    const regs = [reg('deploy-web', { include: [[exact('role:web')]], exclude: [] })];
    const hidden = await handleFleetWorkflowsForHostRequest(
      depsFor(host, regs, false, false),
      'r',
      'h1',
    );
    expect(hidden.workflows).toEqual([]);
    // breaks-if-wrong: the same host confirmed lists its fan-out.
    const shown = await handleFleetWorkflowsForHostRequest(
      depsFor(host, regs, false, true),
      'r',
      'h1',
    );
    expect(shown.workflows.map((w) => w.workflowName)).toEqual(['deploy-web']);
  });

  it('ephemeral non-ready host: disposition skipped-ephemeral', async () => {
    const host = {
      ...entry('h1', 'stale'),
      labels: ['role:web'],
      lifecycleClass: InventoryLifecycleClass.enum.ephemeral,
    };
    const regs = [reg('eph-wf', { include: [[exact('role:web')]], exclude: [] })];
    const res = await handleFleetWorkflowsForHostRequest(depsFor(host, regs), 'r7', 'h1');
    expect(res.workflows[0].disposition).toBe('skipped-ephemeral');
  });
});
