/**
 * ABOUTME: Parses `agentpicks run` arguments and resolves them into a run plan: a built-in category
 * (`--from`) or a setup file, with the stacks (committed starters it runs in) or the customer's
 * repository (`--repo`, at `--ref` or HEAD), the agents and the number of runs; a setup's flags
 * override its file. A run asks the `add` request; a setup's run with `--only use` asks its `use` request instead,
 * with its success check unless `--no-check`. Refuses an unknown category or stack with a
 * named error that lists the valid values, and a stack the Docker host's architecture cannot run.
 */

import { relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import type { RepositoryInstall } from '../assets/repository-scripts';
import {
  CATEGORY_REQUESTS,
  findCategoryRequests,
  type CategoryRequests,
} from '../catalogue/categories';
import {
  activeEnvironments,
  environmentRunsIn,
  findEnvironment,
  isRetiredEnvironment,
  type EnvironmentDefinition,
  type StarterKey,
} from '../catalogue/environments';
import type { RequestIntent } from '../catalogue/prompt-intents';
import type { WorkingCall, TestKey } from '../run/test-keys';
import type { SandboxPlatform } from '../sandbox/platform';
import { repositoryPath } from '../setup/files';
import type { ResolvedSetup } from '../setup/resolve';
import type { SetupCheck } from '../setup/rules';
import { draftUseRequest } from '../setup/rules';
import type { SetupFile } from '../setup/schema';
import { CUSTOM_SETUP_CATEGORY_PREFIX, type BundleSetup } from './bundle';
import {
  parseArgsError,
  refuseRenamedFlag,
  StackArchitectureError,
  UnknownCategoryError,
  UnknownStackError,
  UsageError,
} from './errors';
import type { HostIo } from './host';
import { agentpicksInvocation } from './invocation';
import { CUSTOMER_REPOSITORY_ENVIRONMENT } from './repository';

export interface RunArgs {
  category: string;
  /** At most one of `stack` and `repo` is set; with neither, `run` uses the template's default stack (quick-try.ts). */
  stack?: string;
  /** The path to the customer's repository. */
  repo?: string;
  /** The commit of `repo` to test; HEAD when absent. */
  ref?: string;
  runs: number;
  /** How many runs go at once (--concurrency), 1 to `MAX_CONCURRENCY`; unset, `DEFAULT_CONCURRENCY` where Docker has room. */
  concurrency?: number;
  agent?: string;
  model?: string;
  out: string;
  /** Upload each bundle to DevTune once it is written; false with --no-upload. */
  upload: boolean;
  /** `use` with --only use: ask the setup's use request instead of its add request. */
  only?: 'use';
  /** False with --no-check: skip a use run's success check. */
  check?: false;
  /**
   * With --verbose: print the live transcript.
   * In CI print each bundle's transcript once written.
   */
  verbose?: true;
  /** With --json: one JSON summary of the runs on standard output once they end, and every other line on standard error. */
  json?: true;
}

export const DEFAULT_OUT_DIR = './agentpicks-runs';

const RUN_OPTIONS = {
  from: { type: 'string' },
  stack: { type: 'string' },
  repo: { type: 'string' },
  ref: { type: 'string' },
  runs: { type: 'string' },
  concurrency: { type: 'string' },
  agent: { type: 'string' },
  model: { type: 'string' },
  out: { type: 'string', default: DEFAULT_OUT_DIR },
  'no-upload': { type: 'boolean', default: false },
  only: { type: 'string' },
  'no-check': { type: 'boolean', default: false },
  verbose: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
} as const;

function readRunOptions(
  argv: string[],
  env: HostIo['env'] = process.env,
  command: 'run' | 'try' = 'run',
) {
  refuseRenamedFlag(argv, command);
  // parseArgs reads `--concurrency -1` as a flag with no value; refuse it as the out-of-range number it is.
  const negative = argv[argv.indexOf('--concurrency') + 1];
  if (argv.includes('--concurrency') && negative?.startsWith('-'))
    concurrencyArg(negative);
  return usage(command, env, () =>
    parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: RUN_OPTIONS,
    }),
  );
}

type RunValues = ReturnType<typeof readRunOptions>['values'];

/** --only and --no-check, checked: --only takes `use`, and --no-check goes with it. */
function onlyArgs(values: RunValues): Pick<RunArgs, 'only' | 'check'> {
  if (values.only !== undefined && values.only !== 'use')
    throw new UsageError(
      `--only takes use, to ask the job's use request, not ${values.only}.`,
    );
  if (values['no-check'] && values.only !== 'use')
    throw new UsageError(
      "--no-check skips a use run's success check. Pass --only use too.",
    );
  return {
    ...(values.only === 'use' ? { only: 'use' as const } : {}),
    ...(values['no-check'] ? { check: false as const } : {}),
  };
}

/** `agentpicks run --from …`: a one-off run of a built-in common job. */
export function parseRunArgs(
  argv: string[],
  env: HostIo['env'] = process.env,
): RunArgs {
  const { values, positionals } = readRunOptions(argv, env);
  if (positionals.length > 0)
    throw new UsageError(
      `Unexpected argument '${positionals[0]}'. Name a job or pass --from, not both.`,
    );
  return categoryArgs(values, '', env);
}

/** The common job `agentpicks try` runs when it names none, as the README Quickstart runs it. */
export const QUICKSTART_JOB = 'error-tracking';

/**
 * `agentpicks try [<common job>]`: `run --from <common job>`, `QUICKSTART_JOB` when none is named or the name is empty
 * (a script's `try "$JOB"` with JOB unset), taking every other flag `run --from` takes. The common job goes through
 * `categoryArgs` unchecked, so an unknown one gets `run --from`'s refusal. It takes no --from and one common job at most.
 */
export function parseTryArgs(
  argv: string[],
  env: HostIo['env'] = process.env,
): RunArgs {
  const { values, positionals } = readRunOptions(argv, env, 'try');
  const invocation = agentpicksInvocation(env);
  if (values.from !== undefined)
    throw new UsageError(
      `${invocation} try takes the common job without --from: ${invocation} try ${findCategoryRequests(values.from)?.slug ?? '<common job>'}.`,
    );
  if (positionals.length > 1)
    throw new UsageError(
      `Unexpected argument '${positionals[1]}'. ${invocation} try takes one common job; to run a job, ${invocation} run <job>.`,
    );
  return categoryArgs(
    { ...values, from: positionals[0] || QUICKSTART_JOB },
    '',
    env,
  );
}

/** `--from`'s flags, checked; `hint` follows the refusal of a missing common job. */
function categoryArgs(
  values: RunValues,
  hint = '',
  env: HostIo['env'] = process.env,
): RunArgs {
  if (!values.from)
    throw new UnknownCategoryError(
      `Choose a common job with --from: ${categoryList()}.${hint}`,
    );
  if (values.stack !== undefined && values.repo !== undefined)
    throw new UsageError(
      'Pass --stack or --repo, not both: a run tests a stack or your repository.',
    );
  if (values.ref !== undefined && values.repo === undefined)
    throw new UsageError('--ref names a commit of --repo; pass --repo too.');
  if (onlyArgs(values).only)
    throw new UsageError(
      `--only use asks a job's use request, and the common job ${values.from} has none. Write a job file from ${values.from} with requests.use naming your tool, then run it: ${agentpicksInvocation(env)} run <job> --only use.`,
    );
  return {
    category: values.from,
    stack: values.stack,
    repo: values.repo,
    ref: values.ref,
    runs: runCount(values.runs) ?? 1,
    ...concurrencyArg(values.concurrency),
    agent: values.agent,
    model: values.model,
    out: values.out,
    upload: !values['no-upload'],
    ...(values.verbose ? { verbose: true as const } : {}),
    ...(values.json ? { json: true as const } : {}),
  };
}

function runCount(runs: string | undefined): number | undefined {
  if (runs === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(runs))
    throw new UsageError(
      `--runs takes a whole number of runs, 1 or more, not ${runs}.`,
    );
  return Number(runs);
}

/** The most runs `--concurrency` lets go at once. */
export const MAX_CONCURRENCY = 8;

/** How many runs go at once without `--concurrency`, where Docker has room for them; else one at a time. */
export const DEFAULT_CONCURRENCY = 2;

/** --concurrency, checked: a whole number from 1 to `MAX_CONCURRENCY`; nothing when unset. */
function concurrencyArg(
  concurrency: string | undefined,
): Pick<RunArgs, 'concurrency'> {
  if (concurrency === undefined) return {};
  if (!/^[1-9]\d*$/.test(concurrency) || Number(concurrency) > MAX_CONCURRENCY)
    throw new UsageError(
      `--concurrency takes a whole number of runs to go at once, 1 to ${MAX_CONCURRENCY}, not ${concurrency}.`,
    );
  return { concurrency: Number(concurrency) };
}

/** The flags of `agentpicks run <job>`, each overriding what the setup file says. */
export type SetupRunFlags = Omit<RunArgs, 'category' | 'runs'> & {
  runs?: number;
};

/**
 * `agentpicks run`: a setup by name or path, the picker (`setup: null`) when nothing is named, no
 * --from or --json is given and `picker` is set (a terminal), or else a one-off run of --from.
 */
export function parseRunCommand(
  argv: string[],
  { picker, env = process.env }: { picker: boolean; env?: HostIo['env'] },
):
  | { kind: 'category'; args: RunArgs }
  | { kind: 'setup'; setup: string | null; flags: SetupRunFlags } {
  const { values, positionals } = readRunOptions(argv, env);
  if (positionals.length > 1)
    throw new UsageError(
      `Name one job to run, not ${positionals.length}: ${positionals.join(', ')}.`,
    );
  const [setup] = positionals;
  if (setup !== undefined && values.from !== undefined)
    throw new UsageError(
      `Pass a job or --from, not both: ${setup} already says what to run.`,
    );
  if (
    setup === undefined &&
    (values.from !== undefined || !picker || values.json)
  )
    return {
      kind: 'category',
      args: categoryArgs(
        values,
        ` Or name a job: ${agentpicksInvocation(env)} run <job>.` +
          (argv.length === 0
            ? ` For a quick start, run ${agentpicksInvocation(env)} try <common job>.`
            : ''),
        env,
      ),
    };
  if (values.stack !== undefined && values.repo !== undefined)
    throw new UsageError(
      'Pass --stack or --repo, not both: a run tests a stack or your repository.',
    );
  return {
    kind: 'setup',
    setup: setup ?? null,
    flags: {
      stack: values.stack,
      repo: values.repo,
      ref: values.ref,
      runs: runCount(values.runs),
      ...concurrencyArg(values.concurrency),
      agent: values.agent,
      model: values.model,
      out: values.out,
      upload: !values['no-upload'],
      ...onlyArgs(values),
      ...(values.verbose ? { verbose: true as const } : {}),
      ...(values.json ? { json: true as const } : {}),
    },
  };
}

/** `agentpicks upload <dir> [--verbose | --json]`: one bundle directory, or the --out directory of `run`. */
export function parseUploadArgs(
  argv: string[],
  env: HostIo['env'] = process.env,
): {
  dir: string;
  verbose: boolean;
  json: boolean;
} {
  const { positionals, values } = usage('upload', env, () =>
    parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        verbose: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    }),
  );
  if (positionals.length !== 1)
    throw new UsageError(
      `Pass a bundle directory to upload, or the --out directory of ${agentpicksInvocation(env)} run.`,
    );
  if (values.json && values.verbose)
    throw new UsageError(
      `${agentpicksInvocation(env)} upload --json lists bundles without their files: pass it without --verbose.`,
    );
  return { dir: positionals[0]!, verbose: values.verbose, json: values.json };
}

export interface LoginArgs {
  /** Save a project API key read from standard input instead of signing in through the browser. */
  apiKey: boolean;
  /** With apiKey, the key's project, saved without asking DevTune. */
  project?: string;
  /** Print the sign-in address without opening a browser. */
  noBrowser: boolean;
}

/** `agentpicks login [--no-browser]` or `agentpicks login --api-key [--project <id>]`. */
export function parseLoginArgs(
  argv: string[],
  env: HostIo['env'] = process.env,
): LoginArgs {
  const { values } = usage('login', env, () =>
    parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'api-key': { type: 'boolean', default: false },
        project: { type: 'string' },
        'no-browser': { type: 'boolean', default: false },
      },
    }),
  );
  const apiKey = values['api-key'];
  if (values.project !== undefined && !apiKey)
    throw new UsageError(
      "--project goes with --api-key. With browser sign-in, choose the DevTune project on DevTune's consent page.",
    );
  if (values['no-browser'] && apiKey)
    throw new UsageError(
      '--no-browser goes with browser sign-in, not --api-key.',
    );
  return { apiKey, project: values.project, noBrowser: values['no-browser'] };
}

/** The parse, with node's own message formatted as a UsageError. */
function usage<T>(command: string, env: HostIo['env'], parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw parseArgsError(error, command, undefined, env);
  }
}

export interface ResolvedTest {
  /**
   * What the run records and uploads as, and its early stop: a built-in category, or for a custom
   * setup `setup:<name>`, which no DevTune category matches, with the setup's early stop.
   */
  category: Pick<CategoryRequests, 'slug' | 'earlyStop'>;
  environment: EnvironmentDefinition;
  intent: RequestIntent;
  /** The request text, before the environment prefix and the request ending. */
  prompt: string;
}

/**
 * A `use` run's success check: the setup's, the own tool's brand domains, whose refusal reads as needing a key, and
 * the setup's test keys and working call, each absent when the setup has none.
 */
export interface RunCheck {
  check: SetupCheck;
  brandDomains: string[];
  keys?: TestKey[];
  /** Keys the setup names as stored in DevTune, which a self-run can't add. */
  storedKeys?: string[];
  workingCall?: WorkingCall;
}

/**
 * The category, stack and request a run tests; refuses any the catalogue does not hold. A
 * repository run (`repo` set) runs in every category, in the shared `customer_repository`
 * environment.
 */
export function resolveTest(
  args: Pick<RunArgs, 'category' | 'stack' | 'repo'>,
): ResolvedTest {
  const category = findCategoryRequests(args.category);
  if (!category)
    throw new UnknownCategoryError(
      `There is no common job ${args.category}. Choose one of: ${categoryList()}.`,
    );
  const environment =
    args.repo !== undefined
      ? CUSTOMER_REPOSITORY_ENVIRONMENT
      : resolveStack(args.stack ?? '', category.slug);
  // Every category's first request is `add`, and no stack leaves it out.
  const [request] = category.prompts;
  return {
    category,
    environment,
    intent: request.intent,
    prompt: request.text,
  };
}

/** What one `agentpicks run` invocation runs: each test with each agent, `runs` times. */
export interface RunPlan {
  /** One per stack, or one for the repository. */
  tests: ResolvedTest[];
  /** The repository to test, absolute; absent for stacks. */
  repo?: string;
  ref?: string;
  /** Each agent to run; an entry with no agent runs the one installed. */
  agents: { agent?: string; model?: string }[];
  runs: number;
  /** How many runs go at once, from --concurrency; unset, `DEFAULT_CONCURRENCY` where Docker has room. */
  concurrency?: number;
  out: string;
  upload: boolean;
  /** The success check each `use` run runs; absent for add runs, and with --no-check. */
  check?: RunCheck;
  /** The setup the plan came from, recorded in each bundle's manifest. */
  setup?: {
    record: BundleSetup;
    /** The file, for messages. */
    path: string;
    /** Why it can't upload yet; null when it uploads as its category. */
    customReason: string | null;
  };
}

/** The plan for `run --from …`: one test, one agent. */
export function categoryPlan(args: RunArgs, cwd: string): RunPlan {
  return {
    tests: [resolveTest(args)],
    ...(args.repo === undefined
      ? {}
      : { repo: resolve(cwd, args.repo), ref: args.ref }),
    agents: [{ agent: args.agent, model: args.model }],
    runs: args.runs,
    ...(args.concurrency ? { concurrency: args.concurrency } : {}),
    out: args.out,
    upload: args.upload,
  };
}

/**
 * The plan for `run <job>`: the setup's tests, agents and runs, each overridden by its flag.
 * `--stack` and `--repo` replace the file's stacks and repo; `--agent` its agents. With `--only use` each test asks
 * the setup's use request, filed as a custom setup's run until a linked setup's upload names its DevTune setup, since
 * only a setup of the customer's own holds a use request, and runs the setup's success check unless `--no-check`.
 */
export function setupPlan(
  file: {
    path: string;
    name?: string;
    root: string;
    setup: ResolvedSetup;
    content?: SetupFile;
  },
  flags: SetupRunFlags,
  cwd: string,
  env: HostIo['env'] = process.env,
): RunPlan {
  const { setup } = file;
  const shown = relative(cwd, file.path) || file.path;
  const use = flags.only === 'use';
  // A DevTune setup's use request and check command are written in DevTune, and the run uses this machine's keys.
  if (use && !file.content)
    throw new UsageError(
      `${file.path} has no job file here, and --only use runs a job's use request and check command only from a job file in your repository. Run ${agentpicksInvocation(env)} pull ${file.name ?? setup.name} to write a job file, then run it with --only use; commit it for a workflow to run.`,
    );
  if (use && !setup.use) {
    const example = draftUseRequest(setup.request.text, setup.ownNames);
    throw new UsageError(
      `${shown} has no requests.use, so --only use has nothing to ask. Add a use request naming your tool${example ? `, such as "${example}"` : ''}, then run it again.`,
    );
  }
  const custom = {
    slug: `${CUSTOM_SETUP_CATEGORY_PREFIX}${setup.name}`,
    earlyStop: setup.earlyStop,
  };
  // A custom setup records a category no DevTune category matches, so no route files its runs under one. Either way
  // the run's early stop is the one built from the file's own tools.
  const category = use
    ? custom
    : setup.category
      ? { ...setup.category, earlyStop: setup.earlyStop }
      : custom;
  const request = use ? setup.use! : setup.request;
  const test = (environment: EnvironmentDefinition): ResolvedTest => ({
    category,
    environment,
    intent: request.intent,
    prompt: request.text,
  });
  const runsIn = setup.from ?? 'job-';
  let repo: { path: string; ref?: string } | undefined;
  let stacks: EnvironmentDefinition[] = [];
  if (flags.repo !== undefined)
    repo = { path: resolve(cwd, flags.repo), ref: flags.ref };
  else if (flags.stack !== undefined) {
    const environment = findEnvironment(flags.stack);
    if (
      !environment ||
      isRetiredEnvironment(environment.slug) ||
      !environmentRunsIn(environment.slug, runsIn)
    )
      throw new UnknownStackError(
        `There is no stack ${flags.stack} for ${setup.name}. Choose one of: ${stackList(runsIn)}.`,
      );
    stacks = [environment];
  } else if (setup.repo)
    repo = {
      path: resolve(file.root, setup.repo.path),
      ref: flags.ref ?? setup.repo.ref,
    };
  else if (setup.stacks) stacks = setup.stacks;
  else
    throw new UnknownStackError(
      `${shown} names no stacks or repo. Add stacks: or repo: to the job file, or pass --stack <stack> or --repo <path>.`,
    );
  if (flags.ref !== undefined && !repo)
    throw new UsageError('--ref names a commit of --repo; pass --repo too.');

  const agents = flags.agent ? [flags.agent] : (setup.agents ?? [undefined]);
  if (flags.model !== undefined && agents.length > 1)
    throw new UsageError(
      `--model sets one agent's model, and ${shown} runs ${agents.join(', ')}. Pass --agent too.`,
    );
  // A bundle records where its setup file is, so `upload` reads that file and not another of its name.
  const recorded = file.content ? repositoryPath(file.path, cwd) : null;
  return {
    tests: repo ? [test(CUSTOMER_REPOSITORY_ENVIRONMENT)] : stacks.map(test),
    ...(repo ? { repo: repo.path, ref: repo.ref } : {}),
    agents: agents.map((agent) => ({ agent, model: flags.model })),
    runs: flags.runs ?? setup.runs ?? 1,
    ...(flags.concurrency ? { concurrency: flags.concurrency } : {}),
    out: flags.out,
    upload: flags.upload,
    ...(use && flags.check !== false
      ? {
          check: {
            check: setup.check,
            brandDomains: setup.use!.brandDomains,
            ...(setup.keys.length ? { keys: setup.keys } : {}),
            ...(setup.storedKeys.length
              ? { storedKeys: setup.storedKeys }
              : {}),
            ...(setup.workingCall ? { workingCall: setup.workingCall } : {}),
          },
        }
      : {}),
    setup: {
      record: {
        name: setup.name,
        ...(recorded ? { path: recorded } : {}),
        from: setup.from,
        id: setup.id,
        job: setup.job,
        ...(setup.unrecognised.length
          ? { unrecognised: setup.unrecognised }
          : {}),
      },
      path: file.path,
      customReason: setup.customReason,
    },
  };
}

function resolveStack(stack: string, categorySlug: string) {
  const environment = findEnvironment(stack);
  if (
    !environment ||
    isRetiredEnvironment(environment.slug) ||
    !environmentRunsIn(environment.slug, categorySlug)
  )
    throw new UnknownStackError(
      `There is no stack ${stack} for ${categorySlug}. Choose one of: ${stackList(categorySlug)}.`,
    );
  return environment;
}

/** Starters whose setup downloads a runtime pinned for x86_64 only, by the name a refusal gives it. */
const X86_64_ONLY_STARTERS: Partial<Record<StarterKey, string>> = {
  rails: 'Rails',
};

/** Refuses, before anything is built or started, a stack that cannot run on `platform`. */
export function assertStackRuns(
  environment: EnvironmentDefinition,
  platform: SandboxPlatform,
): void {
  const runtime = X86_64_ONLY_STARTERS[environment.starter];
  if (platform === 'linux/arm64' && runtime)
    throw new StackArchitectureError(
      `${runtime} isn't available on arm64 machines yet, so --stack ${environment.slug} can't run here. Choose another stack.`,
    );
}

/** Refuses, before anything is built or started, a `--repo` whose installs can't run on `platform`. */
export function assertRepositoryRuns(
  install: RepositoryInstall,
  platform: SandboxPlatform,
): void {
  if (platform === 'linux/arm64' && install.ruby)
    throw new StackArchitectureError(
      "Ruby isn't available on arm64 machines yet, so a repository with a Gemfile.lock can't run here. Run it on an x86_64 machine.",
    );
}

function categoryList(): string {
  return CATEGORY_REQUESTS.map((c) => c.slug).join(', ');
}

function stackList(categorySlug: string): string {
  return activeEnvironments()
    .filter((env) =>
      findCategoryRequests(categorySlug) || categorySlug === 'job-'
        ? environmentRunsIn(env.slug, categorySlug)
        : !env.categories,
    )
    .map((env) => env.slug)
    .join(', ');
}
