/**
 * The environment for a git command that authenticates with HTTPS Basic. The
 * header rides `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`, never a `-c`
 * flag: any local user can read a process's argv in `/proc/<pid>/cmdline`, and
 * an exec error quotes the argv. The entry goes after any inherited
 * `GIT_CONFIG_COUNT` entries, so those stay in effect.
 */
export function basicAuthGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  user: string,
  secret: string,
): NodeJS.ProcessEnv {
  const index = Number(baseEnv.GIT_CONFIG_COUNT ?? 0);
  const basic = Buffer.from(`${user}:${secret}`).toString('base64');
  return {
    ...baseEnv,
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'http.extraHeader',
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Basic ${basic}`,
    GIT_TERMINAL_PROMPT: '0',
  };
}
