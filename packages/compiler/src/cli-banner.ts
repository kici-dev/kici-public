import type { Command } from 'commander';

/** Each command whose result goes to stdout, mapped to the option that names a file instead. */
const resultOnStdout = new WeakMap<Command, string>();

/** Without `fileOption`, `cmd` prints its result to stdout, so the banner stays off for a pipe. */
export function printsResultToStdout(cmd: Command, fileOption: string): Command {
  resultOnStdout.set(cmd, fileOption);
  return cmd;
}

/**
 * `--json` and `--quiet` keep stdout free of chrome so callers can parse it. A
 * flag anywhere in the chain suppresses the banner. Each command's OWN opts are
 * read, not `optsWithGlobals()`, under which the `--quiet` default `kici run`
 * defines would mask `kici run remote --quiet`.
 */
export function shouldSuppressBanner(actionCommand: Command): boolean {
  const fileOption = resultOnStdout.get(actionCommand);
  if (fileOption !== undefined && actionCommand.opts()[fileOption] === undefined) return true;
  let cmd: Command | null = actionCommand;
  while (cmd) {
    const opts = cmd.opts();
    if (opts.json === true || opts.quiet === true) return true;
    cmd = cmd.parent;
  }
  return false;
}
