/**
 * The store of a registered backend whose row cannot be built into a working
 * store: its config does not decrypt under the configured master keys, or it
 * is not a valid config for its backend type.
 *
 * Each operation rejects with the build error. The job secret resolver then
 * records the backend as failed, and its scoped-failure check fails only the
 * jobs whose bindings can depend on that backend. A job that binds only other
 * backends resolves as usual.
 */
import type { SecretStore } from '@kici-dev/engine';

export class UnavailableBackendStore implements SecretStore {
  constructor(readonly error: Error) {}

  private async reject(): Promise<never> {
    throw this.error;
  }

  getSecrets(): Promise<Record<string, string>> {
    return this.reject();
  }

  setSecret(): Promise<void> {
    return this.reject();
  }

  deleteSecret(): Promise<void> {
    return this.reject();
  }

  listKeys(): Promise<string[]> {
    return this.reject();
  }

  listScopes(): Promise<string[]> {
    return this.reject();
  }

  getAllSecrets(): Promise<
    Array<{ scope: string; key: string; encryptedValue: string; keyVersion: number }>
  > {
    return this.reject();
  }
}
