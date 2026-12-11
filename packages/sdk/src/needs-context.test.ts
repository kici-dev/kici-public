import { describe, it, expect } from 'vitest';
import { buildNeedsContext, type SingleNeedEntry } from './needs-context.js';

// Outputs keyed by step name, as the agent reports them and the orchestrator
// stores them.
const snapshot = {
  jobs: {
    discover: { emit: { targets: ['a', 'b'] } },
    'scan-a': { scan: { findings: 1 } },
    'scan-b': { scan: { findings: 2 } },
  },
  groups: { 'scan-shards': ['scan-a', 'scan-b'] },
  statuses: {
    discover: 'success' as const,
    'scan-a': 'success' as const,
    'scan-b': 'failed' as const,
  },
};

describe('buildNeedsContext', () => {
  it('resolves a single-job need as { result, status }', () => {
    const needs = buildNeedsContext(snapshot, ['discover']);
    const entry = needs.discover as SingleNeedEntry<{ emit: { targets: string[] } }>;
    expect(entry.result.emit.targets).toEqual(['a', 'b']);
    expect(entry.status).toBe('success');
    // fails-when: the builder flattens the step level, so a field read off
    // `result` directly resolves.
    expect('targets' in entry.result).toBe(false);
  });

  it('resolves a group need as an ordered array of { name, result, status }', () => {
    const needs = buildNeedsContext(snapshot, [{ group: 'scan-shards' }]);
    const arr = needs['scan-shards'] as Array<{
      name: string;
      result: { scan: { findings: number } };
      status: string;
    }>;
    expect(arr.map((e) => e.name)).toEqual(['scan-a', 'scan-b']);
    expect(arr.map((e) => e.result.scan.findings)).toEqual([1, 2]);
    expect(arr.map((e) => e.status)).toEqual(['success', 'failed']);
  });

  it('defaults status to success when absent for a single-job need', () => {
    const needs = buildNeedsContext({ jobs: { a: {} }, groups: {} }, ['a']);
    expect((needs.a as { status: string }).status).toBe('success');
  });

  it('resolves an invoke-gate need as { result } — an ordered array of InvokeResult', () => {
    const gateSnapshot = {
      jobs: {},
      groups: {},
      invokeResults: {
        'repo-tests': [
          {
            repo: 'myorg/backend',
            workflow: 'repo-tests',
            runId: 'r1',
            status: 'success',
            outputs: { coverage: '92' },
          },
          {
            repo: 'myorg/backend',
            workflow: 'repo-lint',
            runId: 'r2',
            status: 'failed',
            outputs: {},
          },
        ],
      },
    };
    const needs = buildNeedsContext(gateSnapshot, ['repo-tests']);
    const entry = needs['repo-tests'] as {
      result: Array<{
        repo: string;
        workflow: string;
        runId: string;
        status: string;
        outputs: Record<string, unknown>;
      }>;
    };
    const arr = entry.result;
    expect(arr.map((e) => e.runId)).toEqual(['r1', 'r2']);
    expect(arr.map((e) => e.repo)).toEqual(['myorg/backend', 'myorg/backend']);
    expect(arr.map((e) => e.workflow)).toEqual(['repo-tests', 'repo-lint']);
    expect(arr.map((e) => e.status)).toEqual(['success', 'failed']);
    expect(arr[0].outputs.coverage).toBe('92');
  });

  it('throws a clear error when a single-job need has no snapshot entry', () => {
    expect(() => {
      const n = buildNeedsContext({ jobs: {}, groups: {} }, ['missing']);
      void (n.missing as { result: Record<string, unknown> }).result.x;
    }).toThrow(/missing/);
  });
});
