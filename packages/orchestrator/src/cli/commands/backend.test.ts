import { afterEach, describe, expect, it, vi } from 'vitest';

const purgeCalls: Array<{ dryRun: boolean; hasKey: boolean }> = [];

vi.mock('./shared/secret-direct.js', async (importActual) => {
  const actual = await importActual<typeof import('./shared/secret-direct.js')>();
  return {
    ...actual,
    purgeStaleBackendsDirect: async (
      _url: string,
      settings: { masterKeys: unknown },
      opts: { dryRun: boolean },
    ) => {
      purgeCalls.push({ dryRun: opts.dryRun, hasKey: settings.masterKeys !== null });
      return { stale: ['stranded'], kept: ['healthy', 'pg'] };
    },
  };
});

const { runKiciAdminProgram: run } = await import('../../__test-helpers__/kici-admin-program.js');

const DB = ['--database-url', 'postgresql://db-host/kici'];

/** What the command printed to stdout, one entry per console.log call. */
function printed(): string[] {
  return vi.mocked(console.log).mock.calls.map((args) => args.join(' '));
}

describe('kici-admin backend purge-stale', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    purgeCalls.length = 0;
  });

  it('keeps the deleted count line and names each deleted backend', async () => {
    vi.stubEnv('KICI_SECRET_KEY', 'a'.repeat(64));
    const r = await run(['backend', 'purge-stale', ...DB]);
    expect(r.exitCode).toBeNull();
    expect(purgeCalls).toEqual([{ dryRun: false, hasKey: true }]);
    expect(printed()).toEqual(['backend purge-stale: deleted=1 (direct)', '  deleted stranded']);
  });

  it('keeps the deleted count in the JSON and adds the stale and kept names', async () => {
    vi.stubEnv('KICI_SECRET_KEY', 'a'.repeat(64));
    await run(['backend', 'purge-stale', ...DB, '--json']);
    // breaks-if-wrong: a script that reads `deleted` from the JSON still reads the count
    expect(JSON.parse(printed()[0]!)).toEqual({
      deleted: 1,
      stale: ['stranded'],
      kept: ['healthy', 'pg'],
    });
  });

  it('deletes nothing in a dry run and lists the stale backends', async () => {
    vi.stubEnv('KICI_SECRET_KEY', 'a'.repeat(64));
    await run(['backend', 'purge-stale', ...DB, '--dry-run', '--json']);
    // fails-when: --dry-run is not passed through, so the purge deletes the stale rows
    expect(purgeCalls).toEqual([{ dryRun: true, hasKey: true }]);
    expect(JSON.parse(printed()[0]!)).toEqual({
      deleted: 0,
      stale: ['stranded'],
      kept: ['healthy', 'pg'],
      dryRun: true,
    });
  });
});
