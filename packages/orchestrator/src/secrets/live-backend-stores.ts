/**
 * The registered secret backends as of the current registry rows.
 *
 * Job secret resolution runs for each job, on each peer of a cluster, and an
 * operator can add, remove or re-key a backend at any time through any peer.
 * Each `load()` reads the registry rows from the shared database, so the next
 * resolution on every peer sees a change. The stores are rebuilt only when the
 * rows changed: building a Vault store per job would log in to Vault once per
 * job, and each AppRole login creates a new Vault token.
 */
import { DEFAULT_BACKEND_NAME, withDefaultStore } from './scope-routing.js';

/** The registry method `LiveBackendStores` reads. Structural for unit tests. */
export interface ChangeAwareStoreRegistry<S, L> {
  loadStoresIfChanged(
    auditLogger: L,
    knownFingerprint?: string,
  ): Promise<{ fingerprint: string; stores: Map<string, S> | null }>;
}

export class LiveBackendStores<S, L> {
  private current: { fingerprint: string; stores: ReadonlyMap<string, S>; seq: number } | null =
    null;
  private loadSeq = 0;

  constructor(
    private readonly registry: ChangeAwareStoreRegistry<S, L>,
    private readonly auditLogger: L,
    private readonly defaultStore: S,
    private readonly defaultBackendName: string = DEFAULT_BACKEND_NAME,
  ) {}

  /**
   * The stores for the registry rows as they are now. A registry failure
   * propagates: the caller never gets the stores of an older row set after a
   * failed read.
   */
  async load(): Promise<ReadonlyMap<string, S>> {
    const seq = ++this.loadSeq;
    const known = this.current;
    const { fingerprint, stores } = await this.registry.loadStoresIfChanged(
      this.auditLogger,
      known?.fingerprint,
    );
    // The registry returns null only for rows that hash to `known.fingerprint`.
    if (stores === null) return known!.stores;
    const routable = withDefaultStore(stores, this.defaultStore, this.defaultBackendName);
    // Calls overlap, and the one that finishes last can hold the older read.
    // Keep the result of the call that started last.
    if (this.current === null || this.current.seq < seq) {
      this.current = { fingerprint, stores: routable, seq };
    }
    return routable;
  }
}
