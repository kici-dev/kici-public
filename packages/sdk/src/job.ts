import { randomUUID } from 'node:crypto';
import { isKnownCapability } from '@kici-dev/engine';
import type {
  ContainerConfig,
  GenericInitConfig,
  InitItem,
  Job,
  JobOptions,
  MiseInitConfig,
  AptInitConfig,
  StepInput,
  InferJobOutputsFromSteps,
  RunShorthandOutputs,
  StepContextWithNeeds,
} from './types.js';
import type { StepContext } from './context.js';
import { createJobOutputProxy } from './outputs.js';
import { normalizeMiseVersion } from './mise-version.js';
import { isAptPackageSpec } from './apt-package.js';
import {
  assertSecretName,
  validateGitCredentials,
  type ContainerRegistryAuth,
} from './git-types.js';

/** A `{ mise }` object preset. */
function isMiseObject(item: InitItem): item is { mise: MiseInitConfig } {
  return typeof item === 'object' && item !== null && 'mise' in item;
}

/** A pinned mise preset must name a mise release; the agent installs exactly that release. */
function validateMisePreset(config: MiseInitConfig, jobName: string, index: number): void {
  if (config.version === undefined) return;
  if (typeof config.version !== 'string' || normalizeMiseVersion(config.version) === undefined) {
    throw new Error(
      `job('${jobName}'): init[${index}].mise.version must be a mise release such as ` +
        `'2026.5.1' or 'v2026.5.1', got ${JSON.stringify(config.version)}`,
    );
  }
}

/** A `{ apt }` object preset. */
function isAptObject(item: InitItem): item is { apt: AptInitConfig } {
  return typeof item === 'object' && item !== null && 'apt' in item;
}

/** An apt preset must list Debian packages; the agent hands them to apt-get. */
function validateAptPreset(config: AptInitConfig, jobName: string, index: number): void {
  const at = `job('${jobName}'): init[${index}].apt`;
  if (!Array.isArray(config.packages) || config.packages.length === 0) {
    throw new Error(`${at}.packages must list at least one Debian package`);
  }
  config.packages.forEach((spec, p) => {
    if (typeof spec !== 'string' || !isAptPackageSpec(spec)) {
      throw new Error(
        `${at}.packages[${p}] must be a Debian package name such as 'make' or ` +
          `'make=4.4.1-2', got ${JSON.stringify(spec)}`,
      );
    }
  });
  if (config.cache !== undefined && typeof config.cache !== 'boolean') {
    throw new Error(`${at}.cache must be true or false`);
  }
}

/**
 * Validate a job's `init` config. `undefined` / `false` / `'auto'` are no-ops,
 * and so is the `'mise'` string preset. A `{ mise }` preset's `version`, when
 * set, must be a mise release. An `{ apt }` preset must list Debian package
 * names. Every generic spec must carry a non-empty `run`.
 * Throws with the offending index when validation fails.
 */
function validateInit(init: JobOptions['init'], jobName: string): void {
  if (init === undefined || init === false || init === 'auto') return;
  const items = Array.isArray(init) ? init : [init];
  items.forEach((item, i) => {
    if (item === 'mise') return;
    if (isMiseObject(item)) {
      validateMisePreset(item.mise, jobName, i);
      return;
    }
    if (isAptObject(item)) {
      validateAptPreset(item.apt, jobName, i);
      return;
    }
    const spec = item as GenericInitConfig;
    if (typeof spec.run !== 'string' || spec.run.trim().length === 0) {
      throw new Error(`job('${jobName}'): init[${i}].run must be a non-empty command`);
    }
  });
}

/**
 * Reject an unknown capability at author time: a typo would never match the
 * operator allow-list. A UX guard only; dispatch still enforces deny-by-default.
 * Both `NET_ADMIN` and `CAP_NET_ADMIN` pass, since dispatch normalizes the form.
 */
function validateSandbox(sandbox: JobOptions['sandbox'], jobName: string): void {
  if (sandbox === undefined) return;
  for (const cap of sandbox.capabilities ?? []) {
    if (!isKnownCapability(cap)) {
      throw new Error(
        `job('${jobName}'): unknown Linux capability '${cap}' in sandbox.capabilities`,
      );
    }
  }
}

/** The keys `checkout: { … }` accepts. */
const CHECKOUT_OPTION_KEYS: ReadonlySet<string> = new Set(['fetchDepth', 'fetchTags']);

/** A rejected value as the error message shows it (`NaN` and `Infinity` stay readable). */
function describeValue(value: unknown): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/**
 * Reject a `checkout` that is not `true`, `false` or `{ fetchDepth?, fetchTags? }`
 * with a valid depth and tag flag, so a bad value never reaches the lock.
 */
function validateCheckout(checkout: unknown, jobName: string): void {
  if (checkout === undefined || typeof checkout === 'boolean') return;
  if (typeof checkout !== 'object' || checkout === null || Array.isArray(checkout)) {
    throw new Error(
      `job('${jobName}'): checkout must be true, false or { fetchDepth?, fetchTags? }, ` +
        `got ${describeValue(checkout)}`,
    );
  }
  for (const key of Object.keys(checkout)) {
    if (!CHECKOUT_OPTION_KEYS.has(key)) {
      throw new Error(
        `job('${jobName}'): checkout has unknown option '${key}'; expected fetchDepth or fetchTags`,
      );
    }
  }
  const { fetchDepth, fetchTags } = checkout as { fetchDepth?: unknown; fetchTags?: unknown };
  if (
    fetchDepth !== undefined &&
    (typeof fetchDepth !== 'number' || !Number.isInteger(fetchDepth) || fetchDepth < 0)
  ) {
    throw new Error(
      `job('${jobName}'): checkout.fetchDepth must be a non-negative integer (0 = full history), ` +
        `got ${describeValue(fetchDepth)}`,
    );
  }
  if (fetchTags !== undefined && typeof fetchTags !== 'boolean') {
    throw new Error(
      `job('${jobName}'): checkout.fetchTags must be true or false, got ${describeValue(fetchTags)}`,
    );
  }
}

/**
 * Create a job with an explicit name; run shorthand with typed `ctx.needs`.
 *
 * When the job declares `needs: [jobRef, …]`, the `run:` function's `ctx.needs`
 * is typed from the tuple — job references thread their inferred outputs, so
 * `ctx.needs.<job>.result.<step>.<field>` is checked (string / `{ name }`
 * entries stay loose). Outputs are inferred by {@link RunShorthandOutputs}.
 */
export function job<
  TName extends string,
  const TNeeds extends readonly unknown[],
  TRun extends (ctx: StepContextWithNeeds<TNeeds>) => Promise<any>,
>(
  name: TName,
  options: Omit<JobOptions, 'needs' | 'run' | 'steps'> & {
    needs: TNeeds;
    run: TRun;
    steps?: undefined;
  },
): Job<RunShorthandOutputs<Awaited<ReturnType<TRun>>>, TName>;

/**
 * Create a job with an explicit name; outputs inferred from the run shorthand.
 *
 * The run function is the job's only step, `step-1`, so its return type lands
 * under that name (`job.result['step-1'].<field>`), as the runtime keys it.
 * The flat read `job.result.<field>` still compiles, but it is deprecated and
 * always `undefined` at runtime.
 */
export function job<TName extends string, TRun extends (ctx: StepContext) => Promise<any>>(
  name: TName,
  options: JobOptions & { run: TRun; steps?: undefined },
): Job<RunShorthandOutputs<Awaited<ReturnType<TRun>>>, TName>;

/**
 * Create a job with an explicit name; outputs inferred from the steps tuple.
 *
 * A `steps:` job infers a **nested** output shape keyed by step name
 * (`job.result.<step>.<field>`) via {@link InferJobOutputsFromSteps} — name
 * your steps to get typed cross-job reads (id-less steps contribute nothing).
 *
 * @example
 * const build = job('build', {
 *   runsOn: 'kici:os:linux',
 *   steps: [checkout, install, compile],
 * });
 */
export function job<TName extends string, const TSteps extends readonly StepInput[]>(
  name: TName,
  options: JobOptions & { steps: TSteps; run?: undefined },
): Job<InferJobOutputsFromSteps<TSteps>, TName>;

/**
 * Create a job with an explicit name and an explicit output-type override.
 *
 * Pass the output shape as a type argument (`job<MyOutputs>('name', {...})`) for
 * dynamically-shaped jobs the inference can't reproduce. With no type argument
 * (and no `run` / `steps` to infer from) it defaults to the loose
 * `Record<string, unknown>`, so a bare job keeps compiling.
 *
 * @example
 * const build = job('build', {
 *   runsOn: 'kici:os:linux',
 *   steps: [checkout, install, compile],
 *   rules: [rule('env: CI')],
 *   description: 'Build the project',
 * });
 */
export function job<TOutputs = Record<string, unknown>, TName extends string = string>(
  name: TName,
  options: JobOptions,
): Job<TOutputs, TName>;

/**
 * Create a job with auto-generated ID; run shorthand with typed `ctx.needs`.
 */
export function job<
  const TNeeds extends readonly unknown[],
  TRun extends (ctx: StepContextWithNeeds<TNeeds>) => Promise<any>,
>(
  options: Omit<JobOptions, 'needs' | 'run' | 'steps'> & {
    needs: TNeeds;
    run: TRun;
    steps?: undefined;
  },
): Job<RunShorthandOutputs<Awaited<ReturnType<TRun>>>>;

/**
 * Create a job with auto-generated ID; outputs inferred from the run shorthand.
 */
export function job<TRun extends (ctx: StepContext) => Promise<any>>(
  options: JobOptions & { run: TRun; steps?: undefined },
): Job<RunShorthandOutputs<Awaited<ReturnType<TRun>>>>;

/**
 * Create a job with auto-generated ID; outputs inferred from the steps tuple.
 *
 * @example
 * const build = job({
 *   runsOn: 'kici:os:linux',
 *   steps: [checkout, install],
 * });
 */
export function job<const TSteps extends readonly StepInput[]>(
  options: JobOptions & { steps: TSteps; run?: undefined },
): Job<InferJobOutputsFromSteps<TSteps>>;

/**
 * Create a job with auto-generated ID and an explicit output-type override.
 */
export function job<TOutputs = Record<string, unknown>>(options: JobOptions): Job<TOutputs>;

export function job(nameOrOptions: string | JobOptions, maybeOptions?: JobOptions): Job {
  const name = typeof nameOrOptions === 'string' ? nameOrOptions : randomUUID();
  const options = typeof nameOrOptions === 'string' ? maybeOptions! : nameOrOptions;

  // An invoke gate is mutually exclusive with step code: it never runs steps on
  // an agent, it fans out into one proxy node per triggered run.
  if (options.invoke && ((options.steps?.length ?? 0) > 0 || 'run' in options)) {
    throw new Error(`job('${name}'): 'invoke' is mutually exclusive with 'steps'/'run'`);
  }

  let steps = options.steps ?? [];
  if (options.run) {
    if (options.steps && options.steps.length > 0) {
      throw new Error('job() cannot have both "run" and "steps" -- use one or the other');
    }
    steps = [options.run];
  }

  validateInit(options.init, name);
  validateSandbox(options.sandbox, name);
  validateCheckout(options.checkout, name);

  // With no explicit group, the concurrency group defaults to the first bound
  // context's name; a dynamic (function) first context resolves at dispatch.
  const firstContext = options.contexts?.[0];
  const concurrencyGroup =
    options.concurrencyGroup ?? (typeof firstContext === 'string' ? firstContext : undefined);

  if (options.context !== undefined && options.contexts !== undefined) {
    throw new Error(`job('${name}'): context and contexts are mutually exclusive — use one`);
  }

  if (options.runsOn !== undefined && options.runsOnAll !== undefined) {
    throw new Error(`job('${name}'): runsOn and runsOnAll are mutually exclusive`);
  }

  if (options.container !== undefined) {
    validateContainerImageSource(name, options.container);
  }
  if (options.container && typeof options.container === 'object' && options.container.auth) {
    validateContainerAuth(name, options.container.auth);
  }
  if (options.gitCredentials) {
    validateGitCredentials(`job('${name}')`, options.gitCredentials);
  }
  if (
    options.invoke === undefined &&
    options.runsOn === undefined &&
    options.runsOnAll === undefined
  ) {
    // An invoke gate never dispatches to an agent, so it needs no target; every
    // other job must name one.
    throw new Error(`job('${name}'): one of runsOn or runsOnAll is required`);
  }
  if (options.onUnreachable !== undefined && options.runsOnAll === undefined) {
    console.warn(`[kici] job('${name}'): onUnreachable is ignored without runsOnAll`);
  }
  if (options.includeUninitialized !== undefined && options.runsOnAll === undefined) {
    console.warn(`[kici] job('${name}'): includeUninitialized is ignored without runsOnAll`);
  }

  return {
    _tag: 'Job' as const,
    name,
    ...(options.runsOn !== undefined && { runsOn: options.runsOn }),
    ...(options.runsOnAll !== undefined && { runsOnAll: options.runsOnAll }),
    ...(options.onUnreachable !== undefined && { onUnreachable: options.onUnreachable }),
    ...(options.includeUninitialized !== undefined && {
      includeUninitialized: options.includeUninitialized,
    }),
    ...(options.maxParallel !== undefined && { maxParallel: options.maxParallel }),
    ...(options.failFast !== undefined && { failFast: options.failFast }),
    ...(options.invoke !== undefined && { invoke: options.invoke }),
    steps,
    needs: options.needs,
    rules: options.rules,
    description: options.description,
    matrix: options.matrix,
    include: options.include,
    exclude: options.exclude,
    checkout: options.checkout,
    ...(options.gitCredentials && { gitCredentials: options.gitCredentials }),
    container: options.container,
    ...(options.sandbox !== undefined && { sandbox: options.sandbox }),
    context: options.context,
    contexts: options.contexts,
    env: options.env,
    concurrencyGroup,
    onCancel: options.onCancel,
    cleanup: options.cleanup,
    onSuccess: options.onSuccess,
    onFailure: options.onFailure,
    beforeStep: options.beforeStep,
    afterStep: options.afterStep,
    gracePeriod: options.gracePeriod,
    timeout: options.timeout,
    resources: options.resources,
    init: options.init,
    ...(options.cache !== undefined && { cache: options.cache }),
    ...(options.approval !== undefined && { approval: options.approval }),
    result: createJobOutputProxy(name),
  };
}

/**
 * Rejects an absolute path and any path whose `..` segments leave the tree.
 * String-only by design: the path resolves on another machine, so there is no
 * filesystem here to consult.
 */
function isInsideRepo(p: string): boolean {
  if (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) return false;
  let depth = 0;
  for (const part of p.split(/[\\/]+/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth -= 1;
      if (depth < 0) return false;
      continue;
    }
    depth += 1;
  }
  return true;
}

/**
 * A container names exactly one image source: an `image`, or a `dockerfile` the
 * agent builds first. Checked at definition time, where the author is looking;
 * the agent re-checks the paths against the real workdir (a lock file is
 * untrusted repo content), but that failure reaches a run log, not an editor.
 */
function validateContainerImageSource(name: string, container: string | ContainerConfig): void {
  if (typeof container === 'string') return;

  const hasImage = typeof container.image === 'string' && container.image.length > 0;
  const hasDockerfile = typeof container.dockerfile === 'string' && container.dockerfile.length > 0;

  if (hasImage === hasDockerfile) {
    throw new Error(
      `job('${name}'): exactly one of container.image or container.dockerfile is required`,
    );
  }

  if (!hasDockerfile) {
    for (const field of ['context', 'target', 'args'] as const) {
      if (container[field] !== undefined) {
        throw new Error(`job('${name}'): container.${field} applies only to container.dockerfile`);
      }
    }
    return;
  }

  if (!isInsideRepo(container.dockerfile!)) {
    throw new Error(
      `job('${name}'): container.dockerfile must stay inside the repository ` +
        `(got: ${container.dockerfile})`,
    );
  }
  if (container.context !== undefined && !isInsideRepo(container.context)) {
    throw new Error(
      `job('${name}'): container.context must stay inside the repository ` +
        `(got: ${container.context})`,
    );
  }
  if (container.auth && typeof container.auth.registry !== 'string') {
    throw new Error(
      `job('${name}'): container.auth.registry is required with container.dockerfile — ` +
        `the base image is named inside the Dockerfile, so the registry cannot be derived`,
    );
  }
}

/**
 * Every `*Secret` field must be a qualified `<context>:<secret-name>` reference,
 * as for `gitCredentials` and `registries[].tokenSecret`: a pasted credential is
 * refused here instead of being committed and surfacing later as a confusing
 * auth failure. The run-time `*Value` half is deliberately not shape-checked.
 */
function validateContainerAuth(name: string, auth: ContainerRegistryAuth): void {
  const bag = auth as unknown as Record<string, unknown>;
  for (const [field, value] of Object.entries(bag)) {
    if (!field.endsWith('Secret') || typeof value !== 'string') continue;

    assertSecretName(value, field, 'container registry credential');

    const idx = value.indexOf(':');
    if (idx <= 0 || idx >= value.length - 1 || value.slice(idx + 1).includes(':')) {
      throw new Error(
        `job('${name}'): container.auth.${field} must use qualified ` +
          `<context>:<secret-name> syntax (got: ${value})`,
      );
    }
  }
}
