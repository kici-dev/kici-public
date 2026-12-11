import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { initCommand } from './init.js';

const host = vi.hoisted(() => ({ platform: 'linux' as string }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const platform = () => host.platform as NodeJS.Platform;
  return { ...actual, platform, default: { ...actual, platform } };
});

const SCAFFOLDED_FILES = [
  'workflows/hello-world.ts',
  'workflows/pr-checks.ts',
  'workflows/private-registry-example.ts.example',
];

describe('kici init writes the host runsOn label', () => {
  let tempDir: string;
  let originalCwd: string;
  let originalCeiling: string | undefined;

  beforeEach(async () => {
    originalCwd = process.cwd();
    const packageDir = path.resolve(import.meta.dirname, '..', '..');
    tempDir = await fs.mkdtemp(path.join(packageDir, '.test-init-hostos-'));
    process.chdir(tempDir);
    originalCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = path.dirname(tempDir);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    if (originalCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = originalCeiling;
    host.platform = 'linux';
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it.each([
    ['darwin', 'kici:os:macos'],
    ['win32', 'kici:os:windows'],
    ['linux', 'kici:os:linux'],
  ])('on a %s host every scaffolded runsOn is %s', async (platform, label) => {
    host.platform = platform;
    const ok = await initCommand({
      skipInstall: true,
      noAgentsMd: true,
      privateRegistry: 'https://npm.pkg.github.com',
      privateRegistrySecret: 'production:NPM_TOKEN',
    });
    expect(ok).toBe(true);

    for (const file of SCAFFOLDED_FILES) {
      const content = await fs.readFile(path.join(tempDir, '.kici', file), 'utf-8');
      const labels = Array.from(content.matchAll(/runsOn: '([^']+)'/g), (m) => m[1]);
      expect(labels.length, file).toBeGreaterThan(0);
      expect(new Set(labels), file).toEqual(new Set([label]));
    }
  });
});
