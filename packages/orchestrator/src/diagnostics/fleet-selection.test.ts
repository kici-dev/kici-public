import { describe, it, expect } from 'vitest';
import { resolveSelection } from './fleet-selection.js';
import type { FleetTopology } from './fleet-topology.js';

const topology: FleetTopology = {
  nodes: [
    {
      kind: 'orchestrator',
      id: 'coord-a',
      role: 'coordinator',
      hostname: 'host-a',
      labels: {},
      parentId: null,
    },
    { kind: 'agent', id: 'a1', labels: { env: 'prod' }, parentId: 'coord-a' },
    { kind: 'agent', id: 'a2', labels: { env: 'dev' }, parentId: 'coord-a' },
    {
      kind: 'orchestrator',
      id: 'worker-1',
      role: 'worker',
      hostname: 'host-w',
      labels: {},
      parentId: 'coord-a',
    },
    { kind: 'agent', id: 'wa1', labels: { env: 'prod' }, parentId: 'worker-1' },
    {
      kind: 'orchestrator',
      id: 'coord-b',
      role: 'coordinator',
      hostname: 'host-b',
      labels: {},
      parentId: 'coord-a',
    },
    { kind: 'agent', id: 'b1', labels: { env: 'dev' }, parentId: 'coord-b' },
  ],
};

describe('resolveSelection', () => {
  it('no selectors => every orchestrator gets all:true', () => {
    const map = resolveSelection(topology, []);
    expect(map.get('coord-a')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
    expect(map.get('worker-1')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
    expect(map.get('coord-b')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
  });

  it('an agent on a worker selects that agent and links the worker to its parent', () => {
    const map = resolveSelection(topology, ['wa1']);
    expect(map.get('worker-1')).toEqual({ all: false, agentIds: ['wa1'], workerInstanceIds: [] });
    // coord-a carries no agent of its own, but lists worker-1 so the root reaches it.
    expect(map.get('coord-a')).toEqual({
      all: false,
      agentIds: [],
      workerInstanceIds: ['worker-1'],
    });
    expect(map.has('coord-b')).toBe(false);
  });

  it('an agent on the root leaves every peer and worker out', () => {
    const map = resolveSelection(topology, ['a1']);
    expect([...map.keys()]).toEqual(['coord-a']);
    expect(map.get('coord-a')).toEqual({ all: false, agentIds: ['a1'], workerInstanceIds: [] });
  });

  it('label selector matches agents across branches', () => {
    const map = resolveSelection(topology, ['label:env=prod']);
    expect(map.get('coord-a')).toEqual({
      all: false,
      agentIds: ['a1'],
      workerInstanceIds: ['worker-1'],
    });
    expect(map.get('worker-1')).toEqual({ all: false, agentIds: ['wa1'], workerInstanceIds: [] });
    expect(map.has('coord-b')).toBe(false);
  });

  it('hostname glob on an orchestrator selects it and its workers wholesale', () => {
    const map = resolveSelection(topology, ['host-a']);
    expect(map.get('coord-a')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
    expect(map.get('worker-1')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
    expect(map.has('coord-b')).toBe(false);
  });

  it('selecting a mesh peer selects only that peer', () => {
    const map = resolveSelection(topology, ['coord-b']);
    expect([...map.keys()]).toEqual(['coord-b']);
  });

  it('selecting a worker instanceId records it on its parent coordinator', () => {
    const map = resolveSelection(topology, ['worker-1']);
    expect(map.get('worker-1')).toEqual({ all: true, agentIds: [], workerInstanceIds: [] });
    expect(map.get('coord-a')).toEqual({
      all: false,
      agentIds: [],
      workerInstanceIds: ['worker-1'],
    });
  });

  it('a selector that matches nothing yields an empty map', () => {
    expect(resolveSelection(topology, ['no-such-node']).size).toBe(0);
  });
});
