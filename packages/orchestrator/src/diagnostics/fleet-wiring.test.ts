import * as fs from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import JSZip from 'jszip';
import type { PeerLogsCollectRequest } from '@kici-dev/engine';
import type { AgentRegistry } from '../agent/registry.js';
import type { PeerRegistry } from '../cluster/peer-registry.js';
import type { DiagnosticDeps } from './types.js';
import { collectFleet, type FleetRuntime } from './fleet-wiring.js';
import { resolveSelection } from './fleet-selection.js';
import type { FleetTopology } from './fleet-topology.js';

vi.mock('./bundle-writer.js', () => ({
  createDebugBundle: async (opts: { outputPath: string }) => {
    fs.writeFileSync(opts.outputPath, 'PKlocal');
    return opts.outputPath;
  },
}));

const topology: FleetTopology = {
  nodes: [
    { kind: 'orchestrator', id: 'coord-a', role: 'coordinator', labels: {}, parentId: null },
    { kind: 'agent', id: 'a1', labels: {}, parentId: 'coord-a' },
    { kind: 'orchestrator', id: 'coord-b', role: 'coordinator', labels: {}, parentId: 'coord-a' },
    { kind: 'agent', id: 'b1', labels: {}, parentId: 'coord-b' },
    { kind: 'orchestrator', id: 'worker-1', role: 'worker', labels: {}, parentId: 'coord-a' },
    { kind: 'agent', id: 'wa1', labels: {}, parentId: 'worker-1' },
  ],
};

function fakeRuntime(): {
  runtime: FleetRuntime;
  peerRequests: { target: string; msg: PeerLogsCollectRequest }[];
} {
  const peerRequests: { target: string; msg: PeerLogsCollectRequest }[] = [];
  const runtime: FleetRuntime = {
    instanceId: 'coord-a',
    role: 'coordinator',
    logWindowHours: 1,
    timeoutMs: 1000,
    agentRegistry: {
      getAllEntries: () => [{ agentId: 'a1' }, { agentId: 'a2' }],
    } as unknown as AgentRegistry,
    peerRegistry: {
      getConnectedPeers: () => [
        { instanceId: 'coord-b', role: 'coordinator', agents: [] },
        { instanceId: 'worker-1', role: 'worker', agents: [] },
      ],
    } as unknown as PeerRegistry,
    fleetAgentCollector: { request: async () => Buffer.from('PKagent') },
    peerClients: new Map(),
    peerHandler: {
      sendLogsCollectAndWait: async (target, msg) => {
        peerRequests.push({ target, msg });
        return Buffer.from(`PK${target}`);
      },
    },
    diagnosticDeps: {} as DiagnosticDeps,
    config: {},
  };
  return { runtime, peerRequests };
}

async function zipNames(buf: Buffer): Promise<string[]> {
  return Object.keys((await JSZip.loadAsync(buf)).files);
}

describe('collectFleet', () => {
  it('with no selection contacts every mesh peer and worker', async () => {
    const { runtime, peerRequests } = fakeRuntime();
    const names = await zipNames(await collectFleet(runtime, null));
    expect(peerRequests.map((r) => r.target).sort()).toEqual(['coord-b', 'worker-1']);
    expect(names).toContain('peers/coord-b.zip');
    expect(names).toContain('workers/worker-1.zip');
    expect(names.filter((n) => n.startsWith('agents/')).sort()).toEqual([
      'agents/a1.zip',
      'agents/a2.zip',
    ]);
  });

  // fails-when: an orchestrator absent from the selection is collected wholesale.
  it('contacts no peer when the pick names only a local agent', async () => {
    const { runtime, peerRequests } = fakeRuntime();
    const names = await zipNames(await collectFleet(runtime, resolveSelection(topology, ['a1'])));
    expect(peerRequests).toEqual([]);
    expect(names).toContain('local/bundle.zip');
    expect(names.filter((n) => n.startsWith('agents/'))).toEqual(['agents/a1.zip']);
  });

  it('reaches a mesh peer whose agent is picked, and no local agent', async () => {
    const { runtime, peerRequests } = fakeRuntime();
    const names = await zipNames(await collectFleet(runtime, resolveSelection(topology, ['b1'])));
    expect(peerRequests.map((r) => [r.target, r.msg.selection])).toEqual([
      ['coord-b', { all: false, agentIds: ['b1'], workerInstanceIds: [] }],
    ]);
    expect(names.filter((n) => n.startsWith('agents/'))).toEqual([]);
  });

  it('reaches a worker whose agent is picked, with only that agent selected', async () => {
    const { runtime, peerRequests } = fakeRuntime();
    await collectFleet(runtime, resolveSelection(topology, ['wa1']));
    expect(peerRequests.map((r) => [r.target, r.msg.selection])).toEqual([
      ['worker-1', { all: false, agentIds: ['wa1'], workerInstanceIds: [] }],
    ]);
  });

  it('contacts only the local bundle when the pick matches nothing', async () => {
    const { runtime, peerRequests } = fakeRuntime();
    const names = await zipNames(
      await collectFleet(runtime, resolveSelection(topology, ['no-such-node'])),
    );
    expect(peerRequests).toEqual([]);
    expect(names.filter((n) => n !== 'fleet-manifest.json')).toEqual(['local/bundle.zip']);
  });
});
