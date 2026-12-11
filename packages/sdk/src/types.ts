import type { z } from 'zod';
import type { $ as Shell } from 'zx';
import type { RetryBackoff } from '@kici-dev/core';
import { validateGitCredentials } from './git-types.js';
import type { GitCredentialMap, ContainerRegistryAuth } from './git-types.js';
import type {
  ResourceRequest,
  RunsOnAllInput,
  OnUnreachableMode,
  NeedsWhen,
  ExecutionJobStatus,
} from '@kici-dev/engine';
import type { StepContext, Logger, RepoInfo } from './context.js';
import type { FilterFn } from './filter.js';
import type { SingleNeedEntry, NeedsContext } from './needs-context.js';
import type { TriggerConfig } from './triggers/types.js';
import type { Rule } from './rules/types.js';
import type { Matrix, MatrixInclude, MatrixExclude } from './matrix/types.js';
import type { HookInput } from './hooks/types.js';
import type { KiciApi } from './api-types.js';
import type { DynamicGroupRef } from './dynamic-group.js';
import type { EventPayload } from './events/event-payloads.js';
import type { ApprovalConfig } from './approval.js';

export type {
  ResourceRequest,
  ResourceSpec,
  RunsOnAllInput,
  OnUnreachableMode,
  NeedsWhen,
} from '@kici-dev/engine';

/**
 * Author-facing run condition for a `needs` edge: keyword sugar
 * (`'on-success'` | `'always'` | `'on-skip'` | `'on-failure'`) or a raw set of
 * upstream terminal statuses. Resolved to a normalized status-set at compile
 * time; the downstream runs when the upstream's terminal status is a member.
 */
export type NeedsWhenInput = NeedsWhen | ExecutionJobStatus[];

/** Source location captured at a step() call site. */
export interface SourceLocation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/**
 * Lazy proxy over step/job outputs: typed as T's shape, and at runtime a Proxy
 * that defers property access to an OutputsMap.
 */
export type OutputProxy<T> = {
  readonly [K in keyof T]: T[K];
};

/** Collapse a union of object types into their intersection (`{a} | {b}` -> `{a} & {b}`). */
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

/**
 * A single step's contribution to its job's merged output map. A named,
 * non-void step contributes `{ [name]: result }`; an id-less step (empty name)
 * or a void step contributes nothing; a bare function / parallel group in the
 * steps array contributes nothing. Used by {@link InferJobOutputsFromSteps}.
 */
type StepOutputEntry<TStep> =
  TStep extends Step<infer TResult, infer TName>
    ? TName extends ''
      ? object
      : [TResult] extends [void]
        ? object
        : { readonly [K in TName]: TResult }
    : object;

/**
 * Merge every named, non-void step's outputs into the job's nested output map,
 * keyed by step name — reproducing the runtime shape `jobRef.result.<step>.<field>`
 * for a multi-step job. When no step contributes a name (all id-less or void),
 * falls back to the loose `Record<string, unknown>` so untyped code keeps
 * compiling. The `run:` shorthand goes through {@link RunShorthandOutputs}
 * instead.
 */
export type InferJobOutputsFromSteps<TSteps extends readonly unknown[]> =
  UnionToIntersection<{ [I in keyof TSteps]: StepOutputEntry<TSteps[I]> }[number]> extends infer M
    ? keyof M extends never
      ? Record<string, unknown>
      : { readonly [K in keyof M]: M[K] }
    : never;

/**
 * The output map of a `run:` shorthand job. The runtime names the job's only
 * step `step-1` and keys its outputs under that name, as for any other step:
 * `jobRef.result['step-1'].<field>`. A void run contributes no outputs, and an
 * `any` run stays fully loose.
 *
 * Deprecated: the flat read `jobRef.result.<field>`. The type keeps the run
 * function's return type beside the `step-1` key so that existing code
 * compiles, but the value of a flat read is always `undefined` at runtime.
 * Read `jobRef.result['step-1'].<field>` instead. The next major version
 * removes the flat read from this type. A `@deprecated` tag cannot mark it:
 * TypeScript does not attach a tag to the members of a mapped or intersected
 * type, and a tag on this alias would mark the step-keyed read too.
 */
export type RunShorthandOutputs<TResult> = 0 extends 1 & TResult
  ? any
  : [TResult] extends [void]
    ? void
    : { readonly 'step-1': TResult } & TResult;

/**
 * One `needs` tuple element's contribution to the typed `ctx.needs` map. A job
 * reference with a literal name, or a `'name'` string / `{ name }` object,
 * contributes `{ [name]: SingleNeedEntry<T> }` (outputs typed for a job ref,
 * loose for a string/name); a name-less job, a group ref, or a `{ group }`
 * entry contributes nothing typed (they fall back to the loose map).
 */
type NeedFromTupleEntry<E> =
  E extends Job<infer TOut, infer TName>
    ? string extends TName
      ? object
      : TName extends ''
        ? object
        : { readonly [K in TName]: SingleNeedEntry<TOut> }
    : E extends string
      ? string extends E
        ? object
        : { readonly [K in E]: SingleNeedEntry<Record<string, unknown>> }
      : E extends { name: infer N }
        ? N extends string
          ? string extends N
            ? object
            : { readonly [K in N]: SingleNeedEntry<Record<string, unknown>> }
          : object
        : object;

/**
 * True when at least one `needs` tuple element cannot be keyed (a group ref, a
 * `{ group }` entry, or a name-less job) — i.e. its {@link NeedFromTupleEntry}
 * contributes no key. Such an element would be silently dropped from a strict
 * closed map, so its presence forces the loose fallback.
 */
type HasUnkeyableNeed<TNeeds extends readonly unknown[]> = true extends {
  [I in keyof TNeeds]: keyof NeedFromTupleEntry<TNeeds[I]> extends never ? true : false;
}[number]
  ? true
  : false;

/**
 * Derive the typed `ctx.needs` map from a job's `needs` tuple. The strict, closed
 * map (keyed by upstream name — job references carry their inferred outputs,
 * string / `{ name }` entries key loose) is produced ONLY when every entry is
 * keyable, so reading an undeclared need is a compile error. If any entry cannot
 * be keyed (a group reference, a `{ group }` entry, or a name-less job), the whole
 * map falls back to the loose {@link NeedsContext} — the group's key stays
 * accessible and no valid read regresses to a type error.
 */
export type NeedsFromTuple<TNeeds extends readonly unknown[]> =
  HasUnkeyableNeed<TNeeds> extends true
    ? NeedsContext
    : UnionToIntersection<
          { [I in keyof TNeeds]: NeedFromTupleEntry<TNeeds[I]> }[number]
        > extends infer M
      ? keyof M extends never
        ? NeedsContext
        : { readonly [K in keyof M]: M[K] }
      : never;

/**
 * The step/run context with its `needs` narrowed to the typed map derived from
 * the enclosing job's `needs` tuple. Used as the contextual type of the `run:`
 * shorthand so `ctx.needs.<job>.result.<step>.<field>` is checked. `needs` is required
 * here (a job with declared needs always has them at runtime).
 */
export type StepContextWithNeeds<TNeeds extends readonly unknown[]> = Omit<StepContext, 'needs'> & {
  needs: NeedsFromTuple<TNeeds>;
};

/** Output schema type - record of Zod types */
export type OutputSchema = Record<string, z.ZodTypeAny>;

/** Infer the output type from an output schema */
export type InferOutputs<T extends OutputSchema> = z.infer<z.ZodObject<T>>;

/**
 * Step definition returned by step() factory. TResult is the inferred return
 * type of the run function (default void); the optional `outputs` Zod schema
 * validates at runtime but does NOT drive the generic.
 */
export interface Step<TResult = void, TName extends string = string> {
  readonly _tag: 'Step';
  /**
   * Step name, carried as a literal type. Empty string (`''`) for id-less steps
   * (the compiler assigns counter IDs at lock generation). The literal name is
   * what lets a named step contribute a typed key to its job's merged output map
   * (see {@link InferJobOutputsFromSteps}).
   */
  readonly name: TName;
  /** Optional Zod schema for runtime output validation. */
  readonly outputs?: OutputSchema;
  readonly run: (ctx: StepContext, drift?: any) => Promise<TResult>;
  /**
   * Read-only inspection for an idempotent step. Returns a drift value when run()
   * would change state, or null when the system is already in the desired state.
   */
  readonly check?: (ctx: StepContext) => Promise<unknown | null>;
  /** Required when check is set: human-readable, serializable summary of the drift. */
  readonly summarize?: (drift: any) => string;
  /** Optional Zod schema validating the drift value. */
  readonly drift?: z.ZodTypeAny;
  /** Optional: produces the step's outputs when check() returns null (already in sync). */
  readonly whenInSync?: (ctx: StepContext) => Promise<TResult>;
  /** When true, job proceeds even if this step fails (recorded as failed but not fatal). */
  readonly continueOnError?: boolean;
  /** Step-level timeout in milliseconds. Overrides the agent's default (30 minutes). */
  readonly timeout?: number;
  /** Normalized retry policy (defaults filled, shorthand expanded). `retryIf` is execution-only. */
  readonly retry?: NormalizedRetry;
  /** Declarative cache: restored before this step, saved after on key miss. */
  readonly cache?: import('./cache-types.js').CacheInput;
  /** Step-level conditional rules (evaluated agent-side). */
  readonly rules?: Rule[];
  /** Runs on cancellation. */
  readonly onCancel?: HookInput;
  /** Always runs after step (success, failure, or cancel). */
  readonly cleanup?: HookInput;
  /** Pause for a manual human approval (before this step, or on drift). */
  readonly approval?: ApprovalConfig;
  /** Internal: source location captured at step() call site. Not part of public API. */
  readonly _sourceLocation?: SourceLocation;
  /**
   * Type-safe proxy for accessing this step's outputs.
   * Only meaningful when TResult is non-void. Accessing .result on a void step is a compile-time error.
   * At runtime, resolves against the shared outputs map populated by the workflow runner.
   */
  readonly result: TResult extends void ? never : OutputProxy<TResult>;
}

/**
 * Bare async function accepted directly in the steps array.
 * Counter-named at compile time, return-type-inferred, no Zod validation.
 */
export type BareStepFn<TResult = void> = (ctx: StepContext) => Promise<TResult>;

/** An item of a job's steps array: a Step, a bare async function, or a concurrent parallel group. */
export type StepInput = Step<any> | BareStepFn<any> | import('./parallel.js').ParallelGroup;

/** Options for step() factory - simple form (just async function) */
export type StepRunFn = (ctx: StepContext) => Promise<void>;

/**
 * Author-supplied retry policy for a step. A thrown attempt is re-run while
 * attempts remain and `retryIf(err)` is true.
 */
export interface RetryConfig {
  /** Total attempts incl. the first; `maxAttempts: 3` ⇒ up to 3 runs. Must be >= 1. */
  maxAttempts: number;
  /** Base delay between attempts, ms. Default 1000. */
  delayMs?: number;
  /** Delay growth. Default 'exponential'. */
  backoff?: RetryBackoff;
  /** Cap for exponential backoff, ms. Default 30000. */
  maxDelayMs?: number;
  /** Retry only when this returns true for the thrown error. Default: retry on any throw. */
  retryIf?: (err: unknown) => boolean;
}

/**
 * Retry policy with defaults filled in, carried on the built {@link Step}.
 * `retryIf` rides along on the in-memory step (it is never serialized).
 */
export interface NormalizedRetry {
  maxAttempts: number;
  delayMs: number;
  backoff: RetryBackoff;
  maxDelayMs: number;
  retryIf?: (err: unknown) => boolean;
}

/** Facets shared by the plain and the check variant of {@link StepOptions}. */
export interface StepOptionsBase {
  /** Optional Zod schema for runtime output validation. */
  outputs?: OutputSchema;
  /** When true, job proceeds even if this step fails (recorded as failed but not fatal). */
  continueOnError?: boolean;
  /** Step-level timeout in milliseconds. Overrides the agent's default (30 minutes). */
  timeout?: number;
  /** Retry policy: re-run a thrown step with backoff. `retry: N` ⇒ `{ maxAttempts: N }`. */
  retry?: number | RetryConfig;
  /** Declarative cache: restored before this step, saved after on key miss. */
  cache?: import('./cache-types.js').CacheInput;
  /** Step-level conditional rules (evaluated agent-side). */
  rules?: Rule[];
  /** Runs on cancellation. */
  onCancel?: HookInput;
  /** Always runs after step (success, failure, or cancel). */
  cleanup?: HookInput;
  /** Pause for a manual human approval (before this step, or on drift). */
  approval?: ApprovalConfig;
}

/** Plain step options: `run` takes only the context, with no `check` facet. */
export interface StepOptionsPlain<TResult = void> extends StepOptionsBase {
  run: (ctx: StepContext) => Promise<TResult>;
  check?: undefined;
  summarize?: undefined;
  drift?: undefined;
  whenInSync?: undefined;
}

/**
 * Idempotent-step options: `check` declares read-only inspection, `run` becomes
 * the *apply* function and receives the drift value `check` returned. `summarize`
 * is required. `whenInSync` optionally produces the outputs when already in sync.
 *
 * `TDrift` is independent of `TResult` — one output shape per step (whichever of
 * `run` / `whenInSync` executes), and a separate drift shape that `check` returns.
 */
export interface StepOptionsWithCheck<TResult = void, TDrift = unknown> extends StepOptionsBase {
  /** Read-only inspection. Returns drift when run() would change state, or null when in sync. */
  check: (ctx: StepContext) => Promise<TDrift | null>;
  /** Required when check is set: human-readable, serializable summary of the drift. */
  summarize: (drift: TDrift) => string;
  /** Optional Zod schema validating the drift value. */
  drift?: z.ZodTypeAny;
  /** Apply: runs only when check returned drift (apply mode); receives that drift. */
  run: (ctx: StepContext, drift: TDrift) => Promise<TResult>;
  /** Optional: produces the step's outputs when check returned null (already in sync). */
  whenInSync?: (ctx: StepContext) => Promise<TResult>;
}

/**
 * Options for step() factory - full form with outputs and generic return type.
 * Either the plain shape (`run(ctx)`) or the idempotent shape (`check` + `run(ctx, drift)`).
 */
export type StepOptions<TResult = void, TDrift = unknown> =
  StepOptionsPlain<TResult> | StepOptionsWithCheck<TResult, TDrift>;

/** Trigger type (config objects returned by pr()/push() factory functions) */
export type Trigger = TriggerConfig;

/**
 * Context passed to dynamic job generator functions.
 * Uses destructured form: async ({$, ctx, log, env}) => jobs
 *
 * **Determinism requirement:** the executing agent re-evaluates the DynamicJobFn
 * to extract step closures (functions can't be serialized). For a given job name,
 * the re-evaluation must produce a job with the same name and the same steps.
 *
 * - `ctx.event` is deterministic — frozen from the original webhook payload.
 * - `ctx.needs` is deterministic — a snapshot of upstream outputs frozen at first
 *   eval and replayed unchanged on re-eval, like `ctx.event`. Present only on
 *   result-aware generators created via `dynamicJob(group, { needs, generate })`.
 * - `$`, `env`, and `kici` can return different results between eval and re-eval
 *   (different agent, different time, different infrastructure state).
 *
 * **Guidance:** derive job names and structure from `ctx.event` / `ctx.needs`
 * data whenever possible. If you use `kici.infrastructure.list()` or shell
 * commands to determine job names, a change between eval and re-eval causes a
 * non-determinism warning (or failure if a job disappears).
 */
export interface DynamicJobContext {
  /** zx shell executor for running commands */
  $: typeof Shell;
  /** Event context and workflow metadata */
  ctx: {
    workflow: { name: string };
    /** Normalized event envelope that triggered this run. */
    event?: EventPayload;
    /**
     * Frozen outputs of declared upstream needs (result-aware generators only).
     * Single-job needs expose `ctx.needs.<job>.result.<step>.<field>`; group
     * needs expose an ordered array of `{ name, result }`.
     */
    needs?: import('./needs-context.js').NeedsContext;
  };
  /** Structured logger */
  log: Logger;
  /** Environment variables */
  env: Record<string, string | undefined>;
  /** Typed KiCI API — orchestrator queries over WS (e.g., kici.infrastructure.list()) */
  kici: KiciApi;
  /**
   * The repo whose event triggered this run. Present for a global workflow and
   * for any evaluation that runs with a checkout; undefined otherwise.
   * Read through `.path`; never embed it in a job name (see FilterContext).
   */
  sourceRepo?: RepoInfo;
  /** The repo that registered the workflow. Identical to `sourceRepo` outside a global workflow. */
  workflowRepo?: RepoInfo;
}

/**
 * Async function that generates jobs dynamically at runtime.
 *
 * **Determinism contract:** this function is called twice — once during the eval
 * phase (to discover which jobs to create) and once during execution (to extract
 * step closures for the specific job being run). The second call must produce a
 * job with the same name and equivalent steps as the first call.
 *
 * A mismatch in sibling job names triggers a warning; a missing target job
 * causes a hard failure with a clear determinism error.
 *
 * See `docs/architecture/dynamic-jobs.md` for the full re-evaluation flow.
 */
export type DynamicJobFn = (context: DynamicJobContext) => Promise<Job[]>;

/**
 * A job definition or an async function that generates jobs.
 * Used in workflow jobs array for mixing static and dynamic jobs.
 */
export type JobOrFactory = Job | DynamicJobFn;

/** Whether a JobOrFactory is a dynamic job generator. */
export function isDynamicJobFn(item: JobOrFactory): item is DynamicJobFn {
  return typeof item === 'function';
}

// --- Dynamic job group tagging ---

const DYNAMIC_JOB_GROUP_TAG = Symbol.for('kici:dynamicJobGroup');

/** A DynamicJobFn tagged with a group name via dynamicJob(). */
export interface TaggedDynamicJobFn extends DynamicJobFn {
  readonly [DYNAMIC_JOB_GROUP_TAG]: string;
}

/**
 * Tag a DynamicJobFn with a group name for cross-domain needs.
 * Static jobs can then depend on this group via `needs: [dynamicGroup('name')]`.
 *
 * Two forms:
 * - **Function form** (event-only): `dynamicJob('shards', async ({ ctx }) => [...])`.
 *   Dispatched at webhook time; deterministic from `ctx.event` alone.
 * - **Options form**: `dynamicJob('reports', { needs, generate, gitCredentials })`.
 *   With `needs` it is result-aware — deferred until every job/group in `needs`
 *   completes, then `generate` is evaluated with the upstreams' frozen outputs
 *   available as `ctx.needs`. `needs` is optional: without it the generator is
 *   dispatched at webhook time, as the function form is. `gitCredentials`
 *   declares the named credentials every generated job inherits, and only the
 *   options form can carry it.
 *
 * @param groupName - The group name (must match what static jobs reference)
 * @param fnOrConfig - The generator function, or a `{ needs, generate, gitCredentials }` config
 */
export function dynamicJob(
  groupName: string,
  fnOrConfig: DynamicJobFn | ResultAwareDynamicJobConfig,
): TaggedDynamicJobFn {
  const isConfig = typeof fnOrConfig !== 'function';
  const fn = (isConfig ? fnOrConfig.generate : fnOrConfig) as DynamicJobFn;
  const tagged = fn as TaggedDynamicJobFn & {
    [DYNAMIC_JOB_GROUP_TAG]: string;
    [DYNAMIC_JOB_NEEDS_TAG]?: ReadonlyArray<DynamicJobNeed>;
    [DYNAMIC_JOB_GIT_CREDENTIALS_TAG]?: GitCredentialMap;
  };
  Object.defineProperty(tagged, DYNAMIC_JOB_GROUP_TAG, {
    value: groupName,
    enumerable: false,
  });
  if (isConfig && fnOrConfig.needs) {
    Object.defineProperty(tagged, DYNAMIC_JOB_NEEDS_TAG, {
      value: fnOrConfig.needs,
      enumerable: false,
    });
  }
  if (isConfig && fnOrConfig.gitCredentials) {
    validateGitCredentials(`dynamicJob('${groupName}')`, fnOrConfig.gitCredentials);
    Object.defineProperty(tagged, DYNAMIC_JOB_GIT_CREDENTIALS_TAG, {
      value: fnOrConfig.gitCredentials,
      enumerable: false,
    });
  }
  return tagged as TaggedDynamicJobFn;
}

/**
 * Get the group name from a DynamicJobFn, if it was tagged with dynamicJob().
 * Returns undefined for untagged functions.
 */
export function getDynamicJobGroup(fn: DynamicJobFn): string | undefined {
  return (fn as TaggedDynamicJobFn)[DYNAMIC_JOB_GROUP_TAG];
}

export { DYNAMIC_JOB_GROUP_TAG };

// --- Result-aware dynamic job generation ---

const DYNAMIC_JOB_NEEDS_TAG = Symbol.for('kici:dynamicJobNeeds');

/**
 * One declared upstream edge for a result-aware generator.
 * Same shape as the elements of {@link JobOptions.needs}.
 */
export type DynamicJobNeed =
  | Job
  | string
  | DynamicGroupRef
  | { name: string; when?: NeedsWhenInput }
  | { group: string; when?: NeedsWhenInput };

/**
 * Options-object form of {@link dynamicJob}: a result-aware generator that is
 * deferred until its declared `needs` complete, then evaluated with their frozen
 * outputs available as `ctx.needs`.
 */
export interface ResultAwareDynamicJobConfig {
  /**
   * Upstream jobs/groups whose outputs the generator reads via `ctx.needs`.
   * Omit it for an event-only generator that declares `gitCredentials` and
   * nothing else — the generator then runs at webhook time, as the bare
   * function form does.
   */
  needs?: ReadonlyArray<DynamicJobNeed>;
  /** The generator. Receives `ctx.needs` resolved from the frozen upstream snapshot. */
  generate: DynamicJobFn;
  /**
   * Named git credentials every job this generator produces inherits.
   *
   * A generated job has no lock entry of its own, so it cannot declare its own
   * map: the definitions come back from the agent that evaluated the generator,
   * and a declaration read from there would let job code authorize itself. The
   * generator does live in the lock file, so its map is the ceiling the
   * credential relay holds every generated child to.
   */
  gitCredentials?: GitCredentialMap;
}

/** A {@link DynamicJobFn} tagged with declared needs (result-aware). */
export interface ResultAwareDynamicJobFn extends TaggedDynamicJobFn {
  readonly [DYNAMIC_JOB_NEEDS_TAG]: ReadonlyArray<DynamicJobNeed>;
}

/**
 * Read the declared needs from a result-aware generator.
 * Returns undefined for event-only generators (the function form of dynamicJob).
 */
export function getDynamicJobNeeds(fn: DynamicJobFn): ReadonlyArray<DynamicJobNeed> | undefined {
  return (fn as ResultAwareDynamicJobFn)[DYNAMIC_JOB_NEEDS_TAG];
}

export { DYNAMIC_JOB_NEEDS_TAG };

// --- Generator-declared git credentials ---

const DYNAMIC_JOB_GIT_CREDENTIALS_TAG = Symbol.for('kici:dynamicJobGitCredentials');

/**
 * Read the named git credentials a generator declared.
 * Returns undefined for the bare function form, which cannot declare any.
 */
export function getDynamicJobGitCredentials(fn: DynamicJobFn): GitCredentialMap | undefined {
  return (fn as { [DYNAMIC_JOB_GIT_CREDENTIALS_TAG]?: GitCredentialMap })[
    DYNAMIC_JOB_GIT_CREDENTIALS_TAG
  ];
}

export { DYNAMIC_JOB_GIT_CREDENTIALS_TAG };

/**
 * Container configuration for job execution.
 * When set, all steps run inside the specified container.
 */
export interface ContainerConfig {
  /**
   * Docker image name (e.g., 'node:20-alpine'). Mutually exclusive with
   * `dockerfile`; exactly one of the two is required.
   */
  image?: string;
  /**
   * Repo-relative path to a Dockerfile the agent builds before the job runs.
   * Mutually exclusive with `image`.
   *
   * The build runs on the agent host, NOT inside the job's hardened sandbox.
   * See the container-jobs documentation for the trust model and the
   * untrusted-ref rule.
   */
  dockerfile?: string;
  /**
   * Repo-relative build context. Defaults to the repository root.
   * Meaningful only with `dockerfile`.
   */
  context?: string;
  /** Build stage to stop at (`--target`). Meaningful only with `dockerfile`. */
  target?: string;
  /**
   * Build arguments. Meaningful only with `dockerfile`.
   *
   * Plain strings only, deliberately: a build argument is recorded in the
   * image's history, so a secret placed here is readable by anyone who can
   * inspect the image. Pass a secret to a step instead.
   */
  args?: Record<string, string>;
  /** Additional environment variables for the container */
  env?: Record<string, string>;
  /**
   * Private-registry credentials. With `image` they pull that image; with
   * `dockerfile` they pull the Dockerfile's own `FROM` base — and must name
   * the registry, because there is no image reference to derive it from.
   */
  auth?: ContainerRegistryAuth;
}

/**
 * Per-job sandbox escape hatch for container-sandbox jobs (a job with a
 * `container:` image). Requests are granted only within the operator's
 * allow-list (`sandboxAllowedCapabilities` / `sandboxAllowHostNetwork`); a
 * request for anything not allow-listed FAILS the run at dispatch with a reason
 * naming the offending capability or knob — never a silent downgrade.
 */
export interface SandboxOptions {
  /**
   * Extra Linux capabilities to add back over the hardened `CapDrop:['ALL']`
   * baseline (e.g. `['NET_ADMIN']`). Each requested capability must be
   * allow-listed by the operator via `sandboxAllowedCapabilities`. Unknown
   * capability names are rejected at author time.
   */
  capabilities?: string[];
  /**
   * Container network posture. `'host'` shares the host network namespace and
   * is the escalation — it requires the operator to enable
   * `sandboxAllowHostNetwork`. `'none'` (loopback-only) and `'default'` (bridge)
   * are always allowed (they do not escalate).
   */
  network?: 'default' | 'none' | 'host';
}

/**
 * Generic per-job initialization config. Runs a hand-written command after the
 * repo is cloned and before the job's steps execute, so a repo-declared
 * toolchain (mise, a custom setup script, …) is provisioned and put on the
 * step environment's PATH.
 *
 * The command writes env it wants visible to later steps to the file at
 * `$KICI_ENV` (one `KEY=value` line each) and PATH additions to `$KICI_PATH`
 * (one directory per line) — the agent reads both after the command and applies
 * the delta to every subsequent step.
 */
export interface GenericInitConfig {
  /** Command run after clone, before steps. Runs in the job's sandbox at the clone root. */
  run: string;
  /** Shell used to run `run`. Defaults to 'bash'. */
  shell?: string;
  /** Cache spec for binaries the command fetches/installs (restored before, saved after on key miss). */
  cache?: import('./cache-types.js').CacheSpec;
  /** Max wall-clock for this init command in ms. Reuses the step/job timeout semantics. */
  timeout?: number;
  /**
   * Environment variables for this command only. A key here wins over the job's
   * value for the command; a key that starts with `KICI_` or names an operator
   * secret is ignored.
   */
  env?: Record<string, string>;
}

/**
 * Overrides for the `mise` init preset. The preset supplies the `run` command;
 * these tune the same fields a hand-written {@link GenericInitConfig} exposes,
 * minus `run`.
 */
export interface MiseInitConfig {
  /** Cache spec for mise's data dir. Omit -> content-derived default; `false` -> no cache. */
  cache?: import('./cache-types.js').CacheSpec | false;
  /** Max wall-clock for the mise init command in ms. Defaults to 600000. */
  timeout?: number;
  /**
   * Environment variables for the mise command only. A key here wins over the
   * job's value for the command; a key that starts with `KICI_` or names an
   * operator secret is ignored.
   */
  env?: Record<string, string>;
  /** Shell used to run the mise command. Defaults to the OS template's shell. */
  shell?: string;
  /**
   * mise release to install, such as `'2026.5.1'` or `'v2026.5.1'`. With a pin,
   * the preset installs exactly this release into a KiCI-owned directory, puts
   * that directory first on `PATH`, and fails the init when `mise --version`
   * reports another release. Without it, the preset uses a mise already on
   * `PATH`, or installs the release the mise installer selects.
   */
  version?: string;
}

/**
 * Settings for the `apt` init preset, which installs Debian packages before the
 * job's steps. The agent runs apt-get as root directly, or through `sudo -n` as
 * any other user. The init fails on a runner without apt-get, or as a user that
 * is not root and may not run sudo without a password.
 */
export interface AptInitConfig {
  /** Debian packages to install, each optionally pinned as `name=version` (`'make'`, `'make=4.4.1-2'`). */
  packages: string[];
  /** Keep the downloaded `.deb` files in the job cache between runs. Defaults to `false`. */
  cache?: boolean;
  /** Max wall-clock for the install in ms. Defaults to 600000. */
  timeout?: number;
  /**
   * Environment variables for the install command, such as a proxy. Each key
   * that is a shell name reaches apt-get, also through sudo. A key that starts
   * with `KICI_` or names an operator secret is ignored.
   */
  env?: Record<string, string>;
  /** Shell used to run the install. Defaults to `sh`. */
  shell?: string;
}

/** A typed toolchain preset: zero-config string or an object with overrides. */
export type InitPreset = 'mise' | { mise: MiseInitConfig } | { apt: AptInitConfig };

/** One init directive: a hand-written generic config or a typed preset. */
export type InitItem = GenericInitConfig | InitPreset;

/**
 * Per-job init configuration:
 * - a single {@link InitItem} (generic config or preset),
 * - an ordered array of items (run in order),
 * - `'auto'` — detect the toolchain from committed files (mise.toml / .tool-versions),
 * - `false` — explicit opt-out.
 *
 * An unset `init` is also "no init". `'auto'` is a scalar only — never an array element.
 */
export type InitConfig = InitItem | InitItem[] | 'auto' | false;

/**
 * Structured runsOn selector with required and excluded labels.
 * Used when jobs need to target specific agents while excluding others.
 *
 * **Targeting `kici:` labels:** `runsOn` may target any agent label, including the
 * `kici:`-namespaced auto-labels (e.g. `kici:os:linux`, `kici:arch:arm64`,
 * `kici:host:<name>`). Targeting is a requirement on candidate agents, never a grant.
 * Note that `kici:scaler:<name>` / `kici:agent:<backend>` are deployment-specific names,
 * so targeting them couples a workflow to one orchestrator's configuration. Users still
 * cannot *set* `kici:` labels on agents — that namespace is reserved for the scaler and
 * the agent's self-reported platform facts.
 */
export interface RunsOnSelector {
  labels: string | RegExp | (string | RegExp)[];
  exclude?: string | RegExp | (string | RegExp)[];
  /**
   * How to pick the single agent when more than one matches.
   *
   * - `'deterministic'` (default) — sort matching candidates by `agentId` and
   *   pick the lowest, so a run-once-on-one-host job (a migration, a dump) lands
   *   on the same host across re-runs. Can hot-spot equivalent agents.
   * - `'any'` — pick any available agent (load spread). Opt out of determinism
   *   for jobs that don't need a stable host.
   *
   * The string / array shorthand `runsOn` forms imply `'deterministic'` too.
   */
  pick?: RunsOnPick;
}

/** Single-agent selection policy when multiple agents match a `runsOn` selector. */
export type RunsOnPick = 'deterministic' | 'any';

/**
 * Polymorphic runsOn type: string shorthand, array shorthand, or full selector object.
 * - `'kici:os:linux'` — single label shorthand (targets any linux agent)
 * - `['kici:os:linux', 'gpu']` — multi-label shorthand (all must match)
 * - `{ labels: ['kici:os:linux'], exclude: ['kici:host:box-01'] }` — full selector
 *
 * A plain string is matched exactly; a string containing glob metachars (`*?[]{}`) is a
 * glob; a `RegExp` is a regex. Patterns are validated for ReDoS at compile time.
 *
 * **Targeting `kici:` labels:** `runsOn` may target any agent label, including the
 * `kici:`-namespaced auto-labels (`kici:os:`, `kici:arch:`, `kici:host:`, `kici:agent:`,
 * `kici:scaler:`, `kici:role:`). Targeting is a requirement on candidate agents, never a
 * grant. `kici:scaler:` / `kici:agent:` are deployment-specific, so prefer custom labels
 * for portable pool targeting. Users still cannot *set* `kici:` labels on agents.
 */
export type RunsOn = string | RegExp | (string | RegExp)[] | RunsOnSelector;

/**
 * Clone depth and tag policy for a job's checkout (`checkout: { … }`).
 *
 * @example
 * job({ checkout: { fetchDepth: 0 }, … })
 * job({ checkout: { fetchDepth: 20, fetchTags: true }, … })
 */
export interface CheckoutOptions {
  /** Commits of history to fetch. 1 (default) = shallow; 0 = full history + all branches and tags. */
  readonly fetchDepth?: number;
  /**
   * Unset: git's default (tags pointing at fetched commits). true: all tags.
   * false: no tags. fetchDepth: 0 fetches all tags unless this is false.
   */
  readonly fetchTags?: boolean;
}

/**
 * Job definition returned by job() factory.
 *
 * `TOutputs` is the job's inferred output shape, threaded onto `result` so
 * cross-job reads (`jobRef.result.<step>.<field>`) are type-checked. It is
 * inferred by {@link InferJobOutputsFromSteps} for a `steps:` job (nested by
 * step name) or by {@link RunShorthandOutputs} for a `run:` shorthand job
 * (under `step-1`), with an explicit override available (`job<T>(...)`). Defaults to the
 * loose `Record<string, unknown>` so a bare `Job` and untyped code keep
 * compiling.
 *
 * `TName` is the job's name carried as a literal (from the `job('name', …)`
 * argument), which lets a typed `needs: [jobRef]` key the reference under its
 * name in `ctx.needs`. Name-less jobs (auto-generated id) keep the loose
 * `string` default.
 */
export interface Job<TOutputs = Record<string, unknown>, TName extends string = string> {
  readonly _tag: 'Job';
  readonly name: TName;
  /** Single-agent targeting. Mutually exclusive with `runsOnAll`. */
  readonly runsOn?: RunsOn;
  /**
   * Host fan-out: run one pinned execution per roster host matching the predicate.
   * Mutually exclusive with `runsOn`.
   */
  readonly runsOnAll?: RunsOnAllInput;
  /** Failure policy for unreachable durable hosts when using `runsOnAll`. */
  readonly onUnreachable?: OnUnreachableMode;
  /**
   * Widen a `runsOnAll` fan-out to declared-but-un-agented hosts: each matching
   * host that has no live agent gets a temporary init-runner brought up over SSH
   * and its steps run on it (fresh-box bootstrap convergence). Already-live hosts
   * run on their own agent. Default `false` (only live hosts run). Only
   * meaningful alongside `runsOnAll`.
   */
  readonly includeUninitialized?: boolean;
  /** Fan-out concurrency width (sliding window; `1` = serial). Applies to matrix and `runsOnAll`. */
  readonly maxParallel?: number;
  /** Halt the fan-out on first child failure, skipping the remainder. Default `false`. */
  readonly failFast?: boolean;
  /**
   * Invoke the source repo's opt-in workflows and gate on them. Mutually
   * exclusive with `steps` / `run` — an invoke job never runs step code on an
   * agent; it fans out into one proxy node per triggered run. Built by
   * `invokeSource()`.
   */
  readonly invoke?: import('./invoke.js').InvokeConfig;
  readonly steps: readonly StepInput[];
  readonly needs?: ReadonlyArray<
    | Job
    | string
    | DynamicGroupRef
    | { name: string; when?: NeedsWhenInput }
    | { group: string; when?: NeedsWhenInput }
  >;
  /** Rules for conditional execution */
  readonly rules?: Rule[];
  /** Optional description */
  readonly description?: string;
  /** Matrix configuration (unexpanded) */
  readonly matrix?: Matrix;
  /** Include combinations */
  readonly include?: MatrixInclude[];
  /** Exclude combinations */
  readonly exclude?: MatrixExclude[];
  /**
   * The job's git checkout. `true` or omitted = depth 1 with git's default tags;
   * `false` = no clone (useful for deploy/notify jobs); the object sets depth and tags.
   */
  readonly checkout?: boolean | CheckoutOptions;
  /**
   * Named git credentials available to every step in this job.
   *
   * Values are **secret names**, resolved from the secrets backend — never
   * secret material. `default` is used whenever a call names no credential;
   * any other key is referenced by name, e.g.
   * `kici.git.clone({ repo, credential: 'forge' })`.
   *
   * Omit entirely and the source credential applies, which is all a read needs.
   */
  readonly gitCredentials?: GitCredentialMap;
  /** Docker image for job execution. All steps run inside the container. */
  readonly container?: string | ContainerConfig;
  /** Per-job sandbox escape hatch (container jobs only); granted within the operator allow-list. */
  readonly sandbox?: SandboxOptions;
  /** Bound context for this job. String for static, or a function of the normalized event envelope for dynamic (resolved at orchestrator two-phase eval). */
  readonly context?: string | ((event: EventPayload) => string | Promise<string>);
  /**
   * Bound contexts for this job, in merge order (later entries override
   * earlier on name collisions). Mutually exclusive with `context`. Each entry
   * is a static name or a function of the event (dynamic, resolved per element at
   * two-phase eval).
   */
  readonly contexts?: readonly (string | ((event: EventPayload) => string | Promise<string>))[];
  /** Environment variables. Static object or a function of the normalized event envelope (resolved at orchestrator two-phase eval). */
  readonly env?:
    | Record<string, string>
    | ((event: EventPayload) => Record<string, string> | Promise<Record<string, string>>);
  /** Concurrency group name. Defaults to the first bound context's name if not set. String or a function of the normalized event envelope. */
  readonly concurrencyGroup?: string | ((event: EventPayload) => string | Promise<string>);
  /** Runs on cancellation. */
  readonly onCancel?: HookInput;
  /** Always runs after job (success, failure, or cancel). */
  readonly cleanup?: HookInput;
  /** Runs on job success. */
  readonly onSuccess?: HookInput;
  /** Runs on job failure. */
  readonly onFailure?: HookInput;
  /** Runs before each step in this job. */
  readonly beforeStep?: HookInput;
  /** Runs after each step in this job. */
  readonly afterStep?: HookInput;
  /** Seconds before SIGKILL after SIGTERM during cancellation. */
  readonly gracePeriod?: number;
  /** Total job wall-clock timeout in milliseconds (init + all steps + hooks). On breach the job is aborted and reported timed out. Agent-enforced. Independent of step-level timeout. */
  readonly timeout?: number;
  /**
   * Resource request and limit for this job. Used by the scaler to enforce
   * per-scaler / per-orchestrator / per-machine caps and the kernel-side limits
   * on the spawned agent.
   *
   * `requests` drive scheduler accounting (cap aggregation).
   * `limits` drive kernel enforcement (Docker memory + nanoCpus, FC memSizeMib + vcpuCount,
   * optional bare-metal systemd-run scope).
   *
   * If only one side is set, the other inherits its values. If neither is set,
   * the scaler default applies; if neither is set anywhere, the job counts only
   * toward the agent-count cap.
   */
  readonly resources?: ResourceRequest;
  /**
   * Per-job initialization. Runs after clone, before steps.
   * - A `GenericInitConfig` or typed preset (`'mise'` / `{ mise }`), single or
   *   in an ordered array, provisions a toolchain.
   * - `'auto'` detects the toolchain from committed files (mise.toml / .tool-versions).
   * - `false` is an explicit opt-out (an unset `init` is also "no init").
   */
  readonly init?: InitConfig;
  /** Declarative cache: restored before steps, saved after the job on key miss. */
  readonly cache?: import('./cache-types.js').CacheInput;
  /** Pause for a manual human approval before this job dispatches. */
  readonly approval?: ApprovalConfig;
  /**
   * Type-safe proxy for accessing this job's outputs.
   * Keyed by step name: jobRef.result.stepName.field. A run shorthand job's
   * only step is `step-1`: jobRef.result['step-1'].field.
   * At runtime, resolves against the shared job outputs map populated by the
   * workflow runner.
   *
   * The `[TOutputs] extends [void]` guard mirrors `Step.result` so a void
   * run-shorthand job resolves `result` to `never` — which keeps `Job<void>`
   * assignable to `JobOrFactory` (`never` is assignable to
   * `OutputProxy<Record<string, unknown>>`). The tuple wrap is deliberate and
   * non-distributive: it must not distribute over a union output map. Do not
   * "align" this with `Step.result`'s naked form — that would reintroduce
   * distribution over unions.
   */
  readonly result: [TOutputs] extends [void] ? never : OutputProxy<TOutputs>;
}

/** Options for job() factory */
export interface JobOptions {
  /** Single-agent targeting. Mutually exclusive with `runsOnAll`. */
  runsOn?: RunsOn;
  /**
   * Host fan-out: run one pinned execution per roster host matching the predicate.
   * The author writes a label string (`'role:web'`), an array with `!`-prefixed
   * excludes (`['kici:os:linux', 'role:db', '!kici:host:db-01']`), or the
   * structured `{ include: [{ all: [...] }], exclude?: [...] }` form.
   * Mutually exclusive with `runsOn`.
   */
  runsOnAll?: RunsOnAllInput;
  /**
   * Failure policy for unreachable durable hosts when using `runsOnAll`:
   * `'skip'` omits them, `'fail'` fails the run, `'hold'` (default) queues a
   * pinned child and waits. Only meaningful alongside `runsOnAll`.
   */
  onUnreachable?: OnUnreachableMode;
  /**
   * Widen a `runsOnAll` fan-out to declared-but-un-agented hosts: a matching host
   * with no live agent gets a temporary init-runner brought up over SSH and its
   * steps run on it (fresh-box bootstrap convergence); already-live hosts run on
   * their own agent. Default `false`. Only meaningful alongside `runsOnAll`.
   */
  includeUninitialized?: boolean;
  /**
   * Fan-out concurrency width: the maximum number of fan-out children (matrix
   * combinations or `runsOnAll` hosts) that run at once. A sliding window —
   * each child that reaches a terminal state releases the next held sibling.
   * `1` = strictly serial (rolling). Applies to both matrix and `runsOnAll`
   * fan-out; ignored on a non-fan-out job. Must be `>= 1`.
   */
  maxParallel?: number;
  /**
   * Halt the fan-out on the first child failure: stop releasing new children
   * and skip the ones still held. Default `false` (every child runs regardless
   * of sibling outcomes). Applies to both matrix and `runsOnAll` fan-out.
   */
  failFast?: boolean;
  /**
   * Invoke the source repo's opt-in workflows and gate on them. Mutually
   * exclusive with `steps` / `run` — an invoke job never runs step code on an
   * agent; it fans out into one proxy node per triggered run. Built by
   * `invokeSource()`.
   */
  invoke?: import('./invoke.js').InvokeConfig;
  /**
   * Steps to execute in this job. Accepts Step objects and bare async functions.
   * Mutually exclusive with `run`.
   */
  steps?: StepInput[];
  /**
   * Single-step shorthand: an async function that becomes the job's only step.
   * Mutually exclusive with `steps`.
   */
  run?: (ctx: StepContext) => Promise<any>;
  needs?: Array<
    | Job
    | string
    | DynamicGroupRef
    | { name: string; when?: NeedsWhenInput }
    | { group: string; when?: NeedsWhenInput }
  >;
  /** Rules that must pass for job to execute */
  rules?: Rule[];
  /** Optional description for documentation */
  description?: string;
  /**
   * Matrix configuration for job expansion.
   * - Single dimension: string[] like ['linux', 'mac', 'windows']
   * - Multi-dimensional: Record like {os: ['linux', 'mac'], node: ['18', '20']}
   * - Dynamic: async function returning either form
   */
  matrix?: Matrix;
  /**
   * Additional matrix combinations to include.
   * Applied after expansion, can add combinations not in original matrix.
   */
  include?: MatrixInclude[];
  /**
   * Matrix combinations to exclude.
   * Applied before include, removes matching combinations.
   */
  exclude?: MatrixExclude[];
  /**
   * The job's git checkout. `true` or omitted = depth 1 with git's default tags;
   * `false` = no clone (useful for deploy/notify jobs); the object sets depth and tags.
   */
  checkout?: boolean | CheckoutOptions;
  /**
   * Named git credentials available to every step in this job.
   *
   * Values are **secret names**, resolved from the secrets backend — never
   * secret material. `default` is used whenever a call names no credential;
   * any other key is referenced by name, e.g.
   * `kici.git.clone({ repo, credential: 'forge' })`.
   *
   * Omit entirely and the source credential applies, which is all a read needs.
   */
  gitCredentials?: GitCredentialMap;
  /**
   * Docker image for job execution.
   * Simple string form for image name, object form for additional config.
   * When set, all steps run inside the container.
   */
  container?: string | ContainerConfig;
  /**
   * Per-job sandbox escape hatch (container jobs only). Request extra Linux
   * capabilities / host networking; granted only within the operator's
   * `org_settings` allow-list, else the run fails loudly at dispatch.
   */
  sandbox?: SandboxOptions;
  /** Bound context for this job. String for static, or a function of the normalized event envelope for dynamic (resolved at orchestrator two-phase eval). */
  context?: string | ((event: EventPayload) => string | Promise<string>);
  /**
   * Bound contexts for this job, in merge order (later entries override
   * earlier on name collisions). Mutually exclusive with `context`. Each entry
   * is a static name or a function of the event (dynamic, resolved per element at
   * two-phase eval).
   */
  contexts?: (string | ((event: EventPayload) => string | Promise<string>))[];
  /** Environment variables. Static object or a function of the normalized event envelope (resolved at orchestrator two-phase eval). */
  env?:
    | Record<string, string>
    | ((event: EventPayload) => Record<string, string> | Promise<Record<string, string>>);
  /** Concurrency group name. Defaults to the first bound context's name if not set. String or a function of the normalized event envelope. */
  concurrencyGroup?: string | ((event: EventPayload) => string | Promise<string>);
  /** Runs on cancellation. */
  onCancel?: HookInput;
  /** Always runs after job (success, failure, or cancel). */
  cleanup?: HookInput;
  /** Runs on job success. */
  onSuccess?: HookInput;
  /** Runs on job failure. */
  onFailure?: HookInput;
  /** Runs before each step in this job. */
  beforeStep?: HookInput;
  /** Runs after each step in this job. */
  afterStep?: HookInput;
  /** Seconds before SIGKILL after SIGTERM during cancellation. */
  gracePeriod?: number;
  /** Total job wall-clock timeout in milliseconds (init + all steps + hooks). On breach the job is aborted and reported timed out. Agent-enforced. Independent of step-level timeout. */
  timeout?: number;
  /**
   * Resource request and limit for this job. Used by the scaler to enforce
   * per-scaler / per-orchestrator / per-machine caps and the kernel-side limits
   * on the spawned agent.
   *
   * `requests` drive scheduler accounting (cap aggregation).
   * `limits` drive kernel enforcement (Docker memory + nanoCpus, FC memSizeMib + vcpuCount,
   * optional bare-metal systemd-run scope).
   *
   * If only one side is set, the other inherits its values. If neither is set,
   * the scaler default applies; if neither is set anywhere, the job counts only
   * toward the agent-count cap.
   */
  resources?: ResourceRequest;
  /**
   * Per-job initialization. Runs after clone, before steps.
   * - A `GenericInitConfig` or typed preset (`'mise'` / `{ mise }`), single or
   *   in an ordered array, provisions a toolchain.
   * - `'auto'` detects the toolchain from committed files (mise.toml / .tool-versions).
   * - `false` is an explicit opt-out (an unset `init` is also "no init").
   */
  init?: InitConfig;
  /** Declarative cache: restored before steps, saved after the job on key miss. */
  cache?: import('./cache-types.js').CacheInput;
  /** Pause for a manual human approval before this job dispatches. */
  approval?: ApprovalConfig;
}

/**
 * Private npm registry the agent authenticates against before running
 * `npm install`. Example: `tokenSecret: 'production:NPM_TOKEN'`.
 */
export interface Registry {
  /** Registry URL (e.g. `https://npm.pkg.github.com`). */
  readonly url: string;
  /**
   * Optional npm package scope this registry serves (e.g. `@my-org`).
   * If omitted, the registry becomes the default (only one default per workflow).
   */
  readonly scope?: string;
  /**
   * Qualified secret reference of the form `<context>:<secret-name>`.
   * The orchestrator resolves it at dispatch through the named context's
   * secret bindings, once that context's protection rules admit the run.
   */
  readonly tokenSecret: string;
  /** Whether to require auth on every request (rendered as `always-auth=true` in `.npmrc`). Defaults to `true`. */
  readonly alwaysAuth?: boolean;
}

/** Workflow definition returned by workflow() factory */
export interface Workflow {
  readonly _tag: 'Workflow';
  readonly name: string;
  /**
   * Jobs array (may contain static jobs and dynamic job generators).
   * Dynamic generators are expanded at agent runtime.
   */
  readonly jobs: JobOrFactory[];
  /** Trigger configs (built from Trigger instances) */
  readonly on?: TriggerConfig[];
  /** Rules for conditional execution */
  readonly rules?: Rule[];
  /**
   * Pre-dispatch predicate deciding whether this workflow applies to the event's
   * source repo. A `false` result suppresses the workflow's jobs — none is
   * dispatched, and none is reported as skipped.
   *
   * An organization-wide workflow is evaluated once per (event × workflow repo)
   * before any run row is created, so a `false` verdict produces no run. A
   * same-repo workflow is evaluated once per job and once per job generator,
   * after the run row exists — so a run is recorded showing the evaluation and
   * none of the workflow's own jobs. Because it runs once per job there, the
   * predicate must be cheap, side-effect free, and deterministic; see `FilterFn`.
   *
   * One same-repo exception: a job **held for approval** or **rejected by a
   * context rule** is not filtered at all. The hold or the rule is its gate, so
   * an approved job dispatches with no filter verdict having been taken.
   */
  readonly filter?: FilterFn;
  /** Optional description */
  readonly description?: string;
  /**
   * Optional paths or glob patterns (relative to repo root) to include in the workflow content hash.
   * When any of these files change, the lock file content hash changes so cache is invalidated.
   */
  readonly hashFiles?: string[];
  /**
   * Private npm registries the agent should authenticate against before `npm install`.
   * Each registry's `tokenSecret` uses qualified `<context>:<secret-name>` syntax.
   */
  readonly registries?: readonly Registry[];
  /**
   * Extra secrets to project as environment variables on the install subprocess.
   * Used together with a customer-committed `.kici/.npmrc` containing `${VAR}` placeholders.
   * Each entry uses qualified `<context>:<secret-name>` syntax; the resolved value is
   * exposed to the install subprocess under the `<secret-name>` key (the context
   * prefix is stripped for the env-var name).
   */
  readonly installEnv?: readonly string[];
  /** Whole-run wall-clock timeout in milliseconds across all jobs. On breach the orchestrator cancels outstanding/queued jobs and marks the run timed out. Orchestrator-enforced. Independent of job-level timeout. */
  readonly timeout?: number;
  /** Runs on cancellation. */
  readonly onCancel?: HookInput;
  /** Always runs after workflow (success, failure, or cancel). */
  readonly cleanup?: HookInput;
  /** Runs on workflow success. */
  readonly onSuccess?: HookInput;
  /** Runs on workflow failure. */
  readonly onFailure?: HookInput;
  /** Concurrency configuration for this workflow. */
  readonly concurrency?: {
    readonly group: (ctx: { branch: string; event: EventPayload }) => string;
    readonly cancelInProgress?: boolean;
    readonly max?: number;
  };
  /** Pause for a manual human approval before the whole workflow dispatches. */
  readonly approval?: ApprovalConfig;
}

/** Options for workflow() factory */
export interface WorkflowOptions {
  /**
   * Jobs in the workflow: static Job objects or async functions that generate
   * jobs. Dynamic job functions are evaluated at agent runtime.
   */
  jobs: JobOrFactory[];
  /** Trigger conditions - when should this workflow run */
  on?: Trigger | Trigger[];
  /** Rules that must pass for workflow to execute */
  rules?: Rule[];
  /**
   * Pre-dispatch predicate deciding whether this workflow applies to the event's
   * source repo. Runs on an evaluating agent with the tree(s) on disk, and a
   * `false` result suppresses the workflow's jobs — none is dispatched, and none
   * is reported as skipped.
   *
   * An organization-wide workflow is evaluated once per (event × workflow repo)
   * before any run row is created, so a `false` verdict produces no run. A
   * same-repo workflow is evaluated once per job and once per job generator,
   * after the run row exists — so a run is recorded showing the evaluation and
   * none of the workflow's own jobs. Because it runs once per job there, the
   * predicate must be cheap, side-effect free, and deterministic; see `FilterFn`.
   *
   * One same-repo exception: a job **held for approval** or **rejected by a
   * context rule** is not filtered at all. The hold or the rule is its gate, so
   * an approved job dispatches with no filter verdict having been taken.
   *
   * See `FilterContext` for what it receives and what it deliberately does not.
   */
  filter?: FilterFn;
  /** Optional description for documentation */
  description?: string;
  /**
   * Optional paths or glob patterns (relative to repo root) to include in the workflow content hash.
   * When any of these files change, the lock file content hash changes so cache is invalidated.
   */
  hashFiles?: string[];
  /**
   * Private npm registries the agent should authenticate against before `npm install`.
   * Each registry's `tokenSecret` uses qualified `<context>:<secret-name>` syntax.
   */
  registries?: Registry[];
  /**
   * Extra secrets to project as environment variables on the install subprocess.
   * Used together with a customer-committed `.kici/.npmrc` containing `${VAR}` placeholders.
   * Each entry uses qualified `<context>:<secret-name>` syntax; the resolved value is
   * exposed to the install subprocess under the `<secret-name>` key.
   */
  installEnv?: string[];
  /** Whole-run wall-clock timeout in milliseconds across all jobs. On breach the orchestrator cancels outstanding/queued jobs and marks the run timed out. Orchestrator-enforced. Independent of job-level timeout. */
  timeout?: number;
  /** Runs on cancellation. */
  onCancel?: HookInput;
  /** Always runs after workflow (success, failure, or cancel). */
  cleanup?: HookInput;
  /** Runs on workflow success. */
  onSuccess?: HookInput;
  /** Runs on workflow failure. */
  onFailure?: HookInput;
  /** Concurrency configuration for this workflow. */
  concurrency?: {
    group: (ctx: { branch: string; event: EventPayload }) => string;
    cancelInProgress?: boolean;
    max?: number;
  };
  /** Pause for a manual human approval before the whole workflow dispatches. */
  approval?: ApprovalConfig;
}

export type { TriggerConfig, PrTriggerConfig, PushTriggerConfig } from './triggers/types.js';
export type { Rule, RuleContext, RuleCheckFn, RuleResult } from './rules/types.js';
export type { Matrix, MatrixInclude, MatrixExclude, MatrixValues } from './matrix/types.js';
export type { HookInput, HookFn, HookConfig, HookContext, OutcomeMetadata } from './hooks/types.js';
