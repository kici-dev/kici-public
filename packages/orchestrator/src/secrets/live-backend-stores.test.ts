import { describe, it, expect, vi } from 'vitest';
import { LiveBackendStores, type ChangeAwareStoreRegistry } from './live-backend-stores.js';

type Store = { name: string };

/**
 * A registry whose fingerprint is a revision counter that `set` and `remove`
 * advance, the way a row change gives the real registry a new hash.
 */
function makeRegistry(initial: Record<string, Store>) {
  const rows = new Map(Object.entries(initial));
  let revision = 0;
  const loadStoresIfChanged: ChangeAwareStoreRegistry<
    Store,
    unknown
  >['loadStoresIfChanged'] = async (_logger, known) => {
    const fingerprint = `rev-${revision}`;
    if (fingerprint === known) return { fingerprint, stores: null };
    return { fingerprint, stores: new Map(rows) };
  };
  return {
    loadStoresIfChanged: vi.fn(loadStoresIfChanged),
    set(name: string, store: Store) {
      rows.set(name, store);
      revision++;
    },
    remove(name: string) {
      rows.delete(name);
      revision++;
    },
  };
}

const configuredPg: Store = { name: 'configured-pg' };

describe('LiveBackendStores', () => {
  it('serves the configured store for pg, never the registry-built one', async () => {
    const registry = makeRegistry({ pg: { name: 'registry-pg' } });
    const live = new LiveBackendStores(registry, {}, configuredPg);

    expect((await live.load()).get('pg')).toBe(configuredPg);
  });

  it('reuses the built stores while the registry reports the rows unchanged', async () => {
    const vault = { name: 'vault' };
    const registry = makeRegistry({ vault });
    const live = new LiveBackendStores(registry, {}, configuredPg);

    const first = await live.load();
    const second = await live.load();

    // fails-when: load() rebuilds the stores although the rows did not change,
    // which logs in to Vault again for each job.
    expect(second).toBe(first);
    expect(registry.loadStoresIfChanged).toHaveBeenLastCalledWith({}, 'rev-0');
  });

  it('serves a backend added after the first load', async () => {
    const registry = makeRegistry({});
    const live = new LiveBackendStores(registry, {}, configuredPg);
    await live.load();

    const added = { name: 'openbao' };
    registry.set('openbao', added);

    // fails-when: load() keeps the first store map for the process lifetime.
    expect((await live.load()).get('openbao')).toBe(added);
  });

  it('drops a backend removed after the first load', async () => {
    const registry = makeRegistry({ openbao: { name: 'openbao' } });
    const live = new LiveBackendStores(registry, {}, configuredPg);
    expect((await live.load()).has('openbao')).toBe(true);

    registry.remove('openbao');

    expect([...(await live.load()).keys()]).toEqual(['pg']);
  });

  it('keeps the result of the call that started last when two loads overlap', async () => {
    const older = { fingerprint: 'rev-older', stores: new Map([['vault', { name: 'older' }]]) };
    const newer = { fingerprint: 'rev-newer', stores: new Map([['vault', { name: 'newer' }]]) };
    const pending: Array<(r: typeof older) => void> = [];
    const loadStoresIfChanged = vi.fn(
      (_logger: unknown, _known?: string) =>
        new Promise<{ fingerprint: string; stores: Map<string, Store> | null }>((resolve) => {
          pending.push(resolve);
        }),
    );
    const live = new LiveBackendStores({ loadStoresIfChanged }, {}, configuredPg);

    const first = live.load();
    const second = live.load();
    pending[1]!(newer);
    await second;
    pending[0]!(older);
    await first;

    loadStoresIfChanged.mockResolvedValueOnce({ fingerprint: 'rev-newer', stores: null });
    const third = await live.load();

    // fails-when: the call that started first and finished last overwrites the
    // cache, so the next load sends 'rev-older' and gets the older stores.
    expect(loadStoresIfChanged).toHaveBeenLastCalledWith({}, 'rev-newer');
    expect(third.get('vault')).toEqual({ name: 'newer' });
  });

  it('propagates a registry failure instead of serving the older stores', async () => {
    const registry = makeRegistry({ vault: { name: 'vault' } });
    const live = new LiveBackendStores(registry, {}, configuredPg);
    await live.load();

    registry.loadStoresIfChanged.mockRejectedValueOnce(new Error('registry down'));

    await expect(live.load()).rejects.toThrow('registry down');
    // breaks-if-wrong: a later read that succeeds serves the stores again.
    expect((await live.load()).has('vault')).toBe(true);
  });
});
