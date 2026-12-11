import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { basicAuthGitEnv } from './git-config-env.js';

const gitConfig = (key: string, env: NodeJS.ProcessEnv) =>
  execFileSync('git', ['config', '--get', key], { encoding: 'utf8', env }).trim();

describe('basicAuthGitEnv', () => {
  const header = `Authorization: Basic ${Buffer.from('u:s3cret').toString('base64')}`;

  it('gives git the header with no inherited entries', () => {
    const env = basicAuthGitEnv({ PATH: process.env.PATH }, 'u', 's3cret');
    expect(gitConfig('http.extraHeader', env)).toBe(header);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('appends after inherited GIT_CONFIG_COUNT entries and keeps them in effect', () => {
    const base = {
      PATH: process.env.PATH,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'kici.inherited',
      GIT_CONFIG_VALUE_0: 'kept',
    };
    const env = basicAuthGitEnv(base, 'u', 's3cret');
    // fails-when: the header overwrites index 0 and drops the inherited entry
    expect(gitConfig('kici.inherited', env)).toBe('kept');
    expect(gitConfig('http.extraHeader', env)).toBe(header);
    expect(env.GIT_CONFIG_COUNT).toBe('2');
  });

  it('leaves the base env untouched', () => {
    const base: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    basicAuthGitEnv(base, 'u', 's3cret');
    expect(base).toEqual({ PATH: process.env.PATH });
  });
});
