/**
 * Resolves `--pick` selectors against the enumerated topology into a per-orchestrator
 * FleetSelection: which agents (and downstream workers) the collector gathers.
 *
 * Selector forms:
 *   - exact instanceId / agentId      e.g. `coord-a`, `agent-7`
 *   - hostname glob                    e.g. `host-*`
 *   - `label:<k>=<v>` on agent labels  e.g. `label:env=prod`
 */
import picomatch from 'picomatch';
import type { FleetSelection } from '@kici-dev/engine';
import type { FleetTopology, FleetTopologyNode } from './fleet-topology.js';

/** A per-orchestrator selection, keyed by orchestrator instanceId. Absent = prune. */
export type ResolvedSelectionMap = Map<string, FleetSelection>;

function selectorMatchesNode(selector: string, node: FleetTopologyNode): boolean {
  if (selector.startsWith('label:')) {
    const body = selector.slice('label:'.length);
    const eq = body.indexOf('=');
    if (eq === -1) return node.labels[body] !== undefined;
    const key = body.slice(0, eq);
    const value = body.slice(eq + 1);
    return node.labels[key] === value;
  }
  if (selector === node.id) return true;
  if (node.hostname && picomatch.isMatch(node.hostname, selector)) return true;
  // A glob selector may also match an id (e.g. `agent-*`).
  return picomatch.isMatch(node.id, selector);
}

/**
 * No selectors -> every orchestrator gets `{ all: true }`. Otherwise an orchestrator is included
 * only if it or one of its agents/workers matches, carrying exactly the matched agent ids and
 * worker instanceIds; one with no matches is omitted (branch pruned, no request issued). A
 * wholesale match takes the orchestrator's workers with it, and every included worker is listed
 * on its parent, so the collector reaches it.
 */
export function resolveSelection(
  topology: FleetTopology,
  selectors: string[],
): ResolvedSelectionMap {
  const orchestrators = topology.nodes.filter((n) => n.kind === 'orchestrator');
  const map: ResolvedSelectionMap = new Map();

  if (selectors.length === 0) {
    for (const o of orchestrators) {
      map.set(o.id, { all: true, agentIds: [], workerInstanceIds: [] });
    }
    return map;
  }

  const matches = (node: FleetTopologyNode): boolean =>
    selectors.some((s) => selectorMatchesNode(s, node));

  // Wholesale when the orchestrator (or its hostname) matches directly; else only matched
  // children count.
  for (const o of orchestrators) {
    const childAgents = topology.nodes.filter((n) => n.kind === 'agent' && n.parentId === o.id);
    const childWorkers = orchestrators.filter((n) => n.role === 'worker' && n.parentId === o.id);

    if (matches(o)) {
      map.set(o.id, { all: true, agentIds: [], workerInstanceIds: [] });
      continue;
    }

    const agentIds = childAgents.filter(matches).map((n) => n.id);
    const workerInstanceIds = childWorkers.filter(matches).map((n) => n.id);

    if (agentIds.length > 0 || workerInstanceIds.length > 0) {
      map.set(o.id, { all: false, agentIds, workerInstanceIds });
    }
  }

  linkSelectedWorkers(orchestrators, map);
  return map;
}

function linkSelectedWorkers(orchestrators: FleetTopologyNode[], map: ResolvedSelectionMap): void {
  const workers = orchestrators.flatMap((n) =>
    n.role === 'worker' && n.parentId !== null ? [{ id: n.id, parentId: n.parentId }] : [],
  );

  for (const w of workers) {
    if (map.get(w.parentId)?.all && !map.has(w.id)) {
      map.set(w.id, { all: true, agentIds: [], workerInstanceIds: [] });
    }
  }

  for (const w of workers) {
    if (!map.has(w.id)) continue;
    const parent = map.get(w.parentId);
    if (parent?.all) continue;
    if (!parent) {
      map.set(w.parentId, { all: false, agentIds: [], workerInstanceIds: [w.id] });
    } else if (!parent.workerInstanceIds.includes(w.id)) {
      parent.workerInstanceIds.push(w.id);
    }
  }
}
