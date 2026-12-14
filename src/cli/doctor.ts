/**
 * ABOUTME: Checks Node.js, Docker and disk space, cached images and build cache, coding agents and
 * DevTune sign-in without starting a run or printing credentials. Prints fixes and exits 1 on
 * failure. With Docker disk space confirmed, it suggests a run for the first ready agent. --json
 * prints the checks as one object.
 */

import { execFile } from 'node:child_process';
import { statfsSync } from 'node:fs';
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import packageJson from '../../package.json';
import {
  dockerDiskSpaceFix,
  DOCKER_SANDBOX_MIN_FREE_BYTES,
  DockerRequiredError,
  docker,
  type DockerResult,
} from '../sandbox/docker';
import {
  sandboxPlatform,
  UnsupportedArchitectureError,
  type SandboxPlatform,
} from '../sandbox/platform';
import { modelFix, planAgent, type AgentPlan } from './agent-plan';
import { QUICKSTART_JOB } from './args';
import { PROVIDER_API_KEYS, resolveCredentials } from './credentials';
import {
  devtuneConfigured,
  devtuneLogin,
  loginPath,
  parseSavedLogin,
  UNUSABLE_API_BASE_URL,
  usableApiBaseUrl,
  type SavedLogin,
} from './devtune-login';
import { discoverAgents, type HostAgent } from './discover';
import {
  agentImagesCheck,
  gb,
  readAgentImages,
  readBuildCache,
  readUnpackedBytes,
  sandboxImage,
  sandboxImageCheck,
} from './doctor-images';
import {
  AgentEndpointError,
  AgentModelError,
  ApiKeyFormatError,
  KeychainLoginError,
  parseArgsError,
} from './errors';
import { RUNNER } from './help';
import type { HostIo } from './host';
import type { DockerRun } from './image';
import { runRequirements, sandboxImageTag } from './image';
import { CREDENTIAL_REFUSALS } from './init-detect';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import {
  localRecipe,
  pinnedImage,
  pullDisabled,
  SANDBOX_IMAGE_FORMAT,
} from './sandbox-image';
import { SELF_RUN_AGENTS } from './self-run-agents';
import { jsonText } from './terminal-text';

type Status = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  check: string;
  status: Status;
  summary: string;
  /** How to fix it; set on every check that isn't ok. */
  fix?: string;
  /** Additional details shown only in terminal output. */
  details?: string;
  /** Lines under it in terminal output, each with its own status, after `details`. */
  lines?: { status: Status; text: string }[];
  /** Plain values for --json; never a credential. */
  data?: Record<
    string,
    | string
    | number
    | boolean
    | null
    | string[]
    | Record<string, string | number | boolean>[]
  >;
}

/** What doctor reads from this machine besides `ctx.io`; tests replace it. */
export interface DoctorHost {
  nodeVersion: string;
  hostname: string;
  /** Free bytes for an unprivileged writer on the filesystem holding `path`; null when it can't be read. */
  freeBytes(path: string): number | null;
  docker: DockerRun;
  /** The one deadline every docker command doctor runs shares. */
  dockerDeadlineMs: number;
  /** `<path> --version`'s output, or null when it fails to start or takes over AGENT_VERSION_TIMEOUT_MS. */
  agentVersion(path: string): Promise<string | null>;
}

/** How long doctor waits for Docker, all its commands together, so a hung daemon is a failed check. */
const DOCKER_DEADLINE_MS = 5000;

/** How long doctor waits for an agent's `--version`; the probes run at once, so a stalled one costs this much. */
const AGENT_VERSION_TIMEOUT_MS = 3000;

function realHost(ctx: CliContext): DoctorHost {
  return {
    nodeVersion: process.versions.node,
    hostname: hostname(),
    freeBytes(path) {
      try {
        const stats = statfsSync(path);
        return stats.bavail * stats.bsize;
      } catch {
        return null;
      }
    },
    docker:
      ctx.docker?.run ??
      ((args) => docker(args, { timeoutMs: DOCKER_DEADLINE_MS })),
    dockerDeadlineMs: DOCKER_DEADLINE_MS,
    agentVersion: (path) =>
      new Promise((resolve) =>
        execFile(
          path,
          ['--version'],
          { timeout: AGENT_VERSION_TIMEOUT_MS, killSignal: 'SIGKILL' },
          // Like hostIo's version: a non-zero exit still prints a version; one that can't start or stalls doesn't.
          (error, stdout, stderr) =>
            resolve(
              error && (error.killed || typeof error.code === 'string')
                ? null
                : `${stdout}\n${stderr}`,
            ),
        ),
      ),
  };
}

/** Machine checks shared by doctor and guided try. Only doctor needs to check the DevTune login. */
export async function localDoctorChecks(
  ctx: CliContext,
  host = ctx.doctorHost ?? realHost(ctx),
) {
  const [docker, agents] = await Promise.all([
    dockerChecks(host, ctx),
    agentChecks(ctx, host),
  ]);
  const node = nodeCheck(host.nodeVersion, agentpicksInvocation(ctx.io.env));
  return { checks: [node, ...docker, ...agents.checks], agents };
}

export async function doctorCommand(
  argv: string[],
  ctx: CliContext,
  host?: DoctorHost,
): Promise<number> {
  const json = parseDoctorArgs(argv, ctx.io.env);
  const invocation = agentpicksInvocation(ctx.io.env);
  const { checks, agents } = await localDoctorChecks(ctx, host);
  checks.push(devtuneCheck(ctx));
  const ok = checks.every((c) => c.status !== 'fail');
  if (json)
    ctx.out(
      jsonText(
        {
          ok,
          checks: checks.map((c) => ({
            check: c.check,
            status: c.status,
            summary: c.summary,
            fix: c.fix ?? null,
            ...c.data,
          })),
        },
        ctx.io.env,
      ),
    );
  else {
    for (const c of checks) {
      ctx.out(`${c.status.padEnd(6)}${c.summary}`);
      if (c.fix) ctx.out(`      ${c.fix}`);
      if (c.details) ctx.out(`      ${c.details}`);
      for (const line of c.lines ?? [])
        ctx.out(`      ${line.status.padEnd(6)}${line.text}`);
    }
    // Not after a failure, and not on a disk doctor couldn't measure: run measures it and refuses one without room.
    // The README Quickstart's run, which runs in express (quick-try.ts's defaultStack), naming --agent only where
    // `run --from` would pick another. A --from run uploads nothing, and refuses under AGENTPICKS_REQUIRE_UPLOAD
    // without --no-upload (run-command.ts).
    const diskOk = checks.some(
      (c) => c.check === 'docker-disk' && c.status === 'ok',
    );
    const [firstReady] = agents.readyAgents;
    if (ok && diskOk && firstReady) {
      ctx.out('');
      ctx.out(
        `Next: ${invocation} run --from ${QUICKSTART_JOB}${agents.firstReadyIsDefault ? '' : ` --agent ${firstReady}`}${ctx.io.env.AGENTPICKS_REQUIRE_UPLOAD ? ' --no-upload' : ''}`,
      );
    }
  }
  return ok ? 0 : 1;
}

function parseDoctorArgs(argv: string[], env: HostIo['env']): boolean {
  try {
    return parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { json: { type: 'boolean', default: false } },
    }).values.json;
  } catch (error) {
    throw parseArgsError(error, 'doctor', '--json only', env);
  }
}

/** The major version `engines.node` (`>=20`) asks for. */
export const MINIMUM_NODE_MAJOR = Number(
  /^>=(\d+)$/.exec(packageJson.engines.node)?.[1],
);

export function nodeCheck(
  version: string,
  invocation = agentpicksInvocation(),
): DoctorCheck {
  const major = Number(version.split('.')[0]);
  const data = { version, required: packageJson.engines.node };
  return major >= MINIMUM_NODE_MAJOR
    ? { check: 'node', status: 'ok', summary: `Node.js ${version}`, data }
    : {
        check: 'node',
        status: 'fail',
        summary: `Node.js ${version}, and agentpicks needs ${MINIMUM_NODE_MAJOR} or later`,
        fix: `Install Node.js ${MINIMUM_NODE_MAJOR} or later, then run ${invocation} doctor again.`,
        data,
      };
}

/** What a docker command that didn't finish by the shared deadline reads as. */
const UNANSWERED = { exitCode: -1, stdout: '', stderr: '' };

/**
 * Docker, its free disk and the sandbox image. Every docker command starts at once and shares one
 * deadline; one that hasn't finished by then reads as unanswered. Docker's own error text is never
 * printed, since it can quote DOCKER_HOST, credentials included: each failure has a fixed message.
 */
async function dockerChecks(
  host: DoctorHost,
  ctx: CliContext,
): Promise<DoctorCheck[]> {
  const { env } = ctx.io;
  const invocation = agentpicksInvocation(env);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<DockerResult>((resolve) => {
    timer = setTimeout(() => resolve(UNANSWERED), host.dockerDeadlineMs);
  });
  const ask = (args: string[]) => Promise.race([host.docker(args), deadline]);
  const [
    version,
    info,
    context,
    inspect,
    sandboxBytes,
    agentImages,
    buildCache,
  ] = await Promise.allSettled([
    ask(['version', '--format', '{{.Server.Version}}']),
    ask([
      'info',
      '--format',
      '{{.Architecture}}\t{{.DockerRootDir}}\t{{.OperatingSystem}}\t{{.Name}}',
    ]),
    // The endpoint the client talks to, DOCKER_HOST included; the disk is this machine's only over a local socket.
    ask(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']),
    ask([
      'image',
      'inspect',
      '--format',
      SANDBOX_IMAGE_FORMAT,
      sandboxImageTag(RUNNER.version),
    ]),
    readUnpackedBytes(ask, sandboxImageTag(RUNNER.version)),
    readAgentImages(ask),
    readBuildCache(ask, ctx.io),
  ]);
  clearTimeout(timer);
  if (version.status === 'rejected') {
    if (!(version.reason instanceof DockerRequiredError)) throw version.reason;
    return [
      {
        check: 'docker',
        status: 'fail',
        summary: 'Docker: no docker command on PATH',
        fix: `Install Docker (https://docs.docker.com/get-docker/), start it, then run ${invocation} doctor again.`,
      },
    ];
  }
  if (version.value.exitCode !== 0)
    return [
      {
        check: 'docker',
        status: 'fail',
        summary:
          version.value.exitCode === -1
            ? `Docker didn't answer within ${host.dockerDeadlineMs / 1000} s`
            : /permission denied/i.test(version.value.stderr)
              ? "Docker refused this user's connection"
              : "Docker isn't reachable",
        fix: `Run docker version to see why, check docker context ls and DOCKER_HOST, and start Docker if stopped. Then run ${invocation} doctor again.`,
      },
    ];
  const answered = (result: PromiseSettledResult<DockerResult>) =>
    result.status === 'fulfilled' ? result.value : UNANSWERED;
  const daemon = answered(info);
  const [architecture = '', rootDir = '', os = '', name = ''] =
    daemon.exitCode === 0 ? daemon.stdout.trim().split('\t') : [];
  const endpoint = answered(context);
  const unpacked =
    sandboxBytes.status === 'fulfilled' ? sandboxBytes.value : null;
  const dockerVersion = version.value.stdout.trim();
  // run reads Docker's architecture from docker info before anything starts, and refuses one it has no sandbox for.
  let platform: SandboxPlatform | null = null;
  let refusal: { summary: string; fix: string } | null = null;
  if (daemon.exitCode !== 0)
    refusal = {
      summary: `Docker ${dockerVersion}: docker info ${daemon.exitCode === -1 ? "didn't answer" : 'failed'}`,
      fix: `${invocation} run reads the architecture from docker info. Run docker info to see why, and check your Docker context (docker context ls) and DOCKER_HOST.`,
    };
  else
    try {
      platform = sandboxPlatform(architecture);
    } catch (error) {
      if (!(error instanceof UnsupportedArchitectureError)) throw error;
      refusal = {
        summary: `Docker ${dockerVersion}: ${error.message}`,
        fix: 'Run agentpicks on an x86_64 or arm64 machine.',
      };
    }
  return [
    {
      check: 'docker',
      status: refusal ? 'fail' : 'ok',
      summary: refusal?.summary ?? `Docker ${dockerVersion}`,
      ...(refusal ? { fix: refusal.fix } : {}),
      data: { version: dockerVersion },
    },
    diskCheck(host, env, {
      rootDir,
      os,
      name,
      endpoint: endpoint.exitCode === 0 ? endpoint.stdout.trim() : '',
    }),
    sandboxImageCheck({
      platform,
      inspect: answered(inspect),
      bytes: unpacked,
      invocation,
      pin: pinnedImage(ctx.dockerfileDir, ctx.io.readFile),
      recipeFor: (platform) =>
        localRecipe(ctx.dockerfileDir, platform, ctx.io.readFile),
      noPull: pullDisabled(ctx.io.env),
    }),
    ...agentImagesCheck(
      agentImages.status === 'fulfilled' ? agentImages.value : null,
      sandboxImage(answered(inspect), unpacked),
      buildCache.status === 'fulfilled' ? buildCache.value : null,
      invocation,
    ),
  ];
}

/**
 * Docker's free disk, read on this machine only when the daemon runs natively here: the client
 * reaches it over a unix socket, it names this host, and it isn't Docker Desktop, whose disk is in
 * a VM. Otherwise it isn't measured, since a local directory of the same name would be the wrong disk.
 */
function diskCheck(
  host: DoctorHost,
  env: HostIo['env'],
  daemon: { rootDir: string; os: string; name: string; endpoint: string },
): DoctorCheck {
  const required = DOCKER_SANDBOX_MIN_FREE_BYTES;
  const native =
    daemon.rootDir !== '' &&
    daemon.endpoint.startsWith('unix://') &&
    daemon.name === host.hostname &&
    daemon.os !== 'Docker Desktop';
  const free = native ? host.freeBytes(daemon.rootDir) : null;
  const data = { freeBytes: free, requiredBytes: required };
  if (free === null)
    return {
      check: 'docker-disk',
      status: 'warn',
      summary: "Docker's disk: not measured here",
      fix: `Ensure Docker's disk has ${gb(required)} free. ${runRequirements()}`,
      data,
    };
  if (free < required)
    return {
      check: 'docker-disk',
      status: 'fail',
      summary: `Docker's disk: ${gb(free)} free at ${daemon.rootDir}, and a run needs ${gb(required)}`,
      fix: dockerDiskSpaceFix(env),
      data,
    };
  return {
    check: 'docker-disk',
    status: 'ok',
    summary: `Docker's disk: ${gb(free)} free at ${daemon.rootDir}`,
    data,
  };
}

/**
 * Each supported agent on PATH, ready when `run` would accept its version, model and sign-in, by
 * the same checks `run` makes before its first container. The `--version` probes run at once with a
 * short timeout. One not ready is a warning while another is ready, and a failure when none is.
 * `readyAgents` lists the ready agents by their `--agent` names in this order.
 * `firstReadyIsDefault`, whether `run --from` without --agent picks it too (firstReadyAgent): no agent before it had a
 * version doctor couldn't read in time.
 */
async function agentChecks(
  ctx: CliContext,
  host: DoctorHost,
): Promise<{
  checks: DoctorCheck[];
  readyAgents: string[];
  firstReadyIsDefault: boolean;
}> {
  const onPath = SELF_RUN_AGENTS.flatMap((agent) => {
    const path = ctx.io.which(agent.command);
    return path ? [{ agent, path }] : [];
  });
  if (onPath.length === 0)
    return {
      checks: [
        {
          check: 'agent',
          status: 'fail',
          summary: 'Coding agents: none agentpicks can run is installed',
          fix: `Install one of: ${SELF_RUN_AGENTS.map((a) => a.name).join(', ')}.`,
        },
      ],
      readyAgents: [],
      firstReadyIsDefault: false,
    };
  const versions = new Map(
    await Promise.all(
      onPath.map(
        async ({ path }) => [path, await host.agentVersion(path)] as const,
      ),
    ),
  );
  const io = {
    ...ctx.io,
    version: (path: string) => versions.get(path) ?? null,
  };
  const { agents } = discoverAgents(io);
  const found = onPath.map(({ agent: definition, path }) => {
    const agent = agents.find((a) => a.kind === definition.kind);
    if (!agent)
      return {
        definition,
        path,
        version: null,
        refusal: `${path} --version printed no version within doctor's ${AGENT_VERSION_TIMEOUT_MS / 1000} s limit. Run it yourself to see why: ${agentpicksInvocation(ctx.io.env)} run can't use an agent whose version it can't read.`,
      };
    let refusal: string | null = null;
    let plan: AgentPlan | null = null;
    try {
      plan = planAgent(agent);
      resolveCredentials(plan, io);
    } catch (error) {
      if (!CREDENTIAL_REFUSALS.some((refused) => error instanceof refused))
        throw error;
      refusal = agentRefusal(agent, error as Error);
    }
    return {
      definition,
      path,
      version: agent.version,
      refusal,
      configPaths: agent.modelConfigPaths,
      keys: providerKeys(agent, plan?.provider ?? null, io.env),
    };
  });
  const ready = found.findIndex((f) => f.refusal === null);
  const readyAgents = found.flatMap((f) =>
    f.refusal === null ? [f.definition.aliases[0]!] : [],
  );
  const firstReadyIsDefault = found
    .slice(0, ready)
    .every((f) => f.version !== null);
  const checks = found.map(
    ({
      definition,
      path,
      version,
      refusal,
      configPaths,
      keys,
    }): DoctorCheck => {
      const details =
        configPaths && `Model config checked: ${configPaths.join(', ')}`;
      const data = {
        agent: definition.aliases[0]!,
        version,
        path,
        ready: refusal === null,
        ...(configPaths ? { configFiles: configPaths } : {}),
        ...(keys
          ? {
              providerKeys: keys.map(({ name, set, needed }) => ({
                name,
                set,
                needed,
              })),
            }
          : {}),
      };
      const lines = keys?.map(({ status, text }) => ({ status, text }));
      const named = `${definition.name}${version ? ` ${version}` : ''} at ${path}`;
      if (refusal === null)
        return {
          check: 'agent',
          status: 'ok',
          summary: `${named}: ready to run`,
          details,
          lines,
          data,
        };
      return {
        check: 'agent',
        status: readyAgents.length ? 'warn' : 'fail',
        summary: `${named}: ${version ? 'not ready to run' : "version couldn't be read"}`,
        fix: refusal,
        details,
        lines,
        data,
      };
    },
  );
  return { checks, readyAgents, firstReadyIsDefault };
}

/**
 * The provider keys an OpenCode or Pi run reads (`resolveCredentials`), each set or unset, never its value; undefined
 * for another agent. Unset is a warning only for the key the agent's model's provider needs, when its model has one.
 */
function providerKeys(
  agent: HostAgent,
  provider: AgentPlan['provider'],
  env: HostIo['env'],
):
  | {
      name: string;
      set: boolean;
      needed: boolean;
      status: Status;
      text: string;
    }[]
  | undefined {
  if (agent.kind !== 'opencode' && agent.kind !== 'pi') return undefined;
  return Object.entries(PROVIDER_API_KEYS).map(([keyProvider, name]) => {
    const set = Boolean(env[name]);
    const needed = keyProvider === provider;
    return {
      name,
      set,
      needed,
      status: set || !needed ? 'ok' : 'warn',
      text: set
        ? `${name} set`
        : needed
          ? `${name} unset, and ${agent.name}'s ${keyProvider} model needs it`
          : `${name} unset; ${agent.name} needs it only for ${keyProvider} models`,
    };
  });
}

/**
 * Why `run` would refuse the agent, as text that holds no value from the environment or a config or
 * sign-in file: an endpoint or model refusal quotes the value it refused (an endpoint's user and
 * password included), and Codex's keyring refusal its config value, so those get doctor's own text.
 * The other refusals name only variables, commands and how soon a sign-in expires.
 */
function agentRefusal(agent: HostAgent, error: Error): string {
  if (error instanceof AgentEndpointError) {
    // The refusal opens with the variable's name; only a name of that shape is kept.
    const name = /^([A-Z][A-Z0-9_]*) in /.exec(error.message)?.[1];
    return `${name ?? `A model address set for ${agent.name}`} is set to an address agentpicks can't use. Unset it, or point it at a plain https URL the sandbox can reach.`;
  }
  if (error instanceof AgentModelError)
    return agent.model === 'default'
      ? `${agent.name} needs a provider and model, and none is set. ${modelFix(agent)}`
      : `${agent.name}'s model, from ${agent.modelSource}, isn't one agentpicks can run: it takes <provider>/<model>, with provider anthropic or openai. ${modelFix(agent)}`;
  if (error instanceof KeychainLoginError && agent.kind === 'codex')
    return 'Codex keeps its sign-in in the system keyring (cli_auth_credentials_store in its config.toml), which agentpicks doesn\'t read. Set OPENAI_API_KEY, or set cli_auth_credentials_store = "file" and run codex login.';
  return error.message;
}

/**
 * Where uploads would go: a saved sign-in, an API key, or none. None is a warning, since runs need
 * no account; a sign-in or key set up but unusable is a failure, with doctor's own fixed text as the
 * fix (signInRefusal). A saved sign-in without agent_picks.run is a warning: run and upload refuse to
 * upload with it. No value from DevTune's settings or the saved file is printed, the project id of a
 * usable sign-in aside.
 */
function devtuneCheck(ctx: CliContext): DoctorCheck {
  const { io } = ctx;
  const invocation = agentpicksInvocation(io.env);
  const path = loginPath(io);
  const unusable = (fix: string): DoctorCheck => ({
    check: 'devtune',
    status: 'fail',
    summary: "DevTune: the sign-in can't be used",
    fix,
    data: { signIn: 'unusable', projectId: null },
  });
  if (!devtuneConfigured(io))
    return {
      check: 'devtune',
      status: 'warn',
      summary: 'DevTune: not signed in',
      fix: `Bundles stay on this machine. Run ${invocation} login to upload them.`,
      data: { signIn: 'none', projectId: null },
    };
  if (usableApiBaseUrl(io.env) === null) return unusable(UNUSABLE_API_BASE_URL);
  if (
    io.env.DEVTUNE_PROJECT_ID &&
    !z.uuid().safeParse(io.env.DEVTUNE_PROJECT_ID).success
  )
    return unusable(
      "DEVTUNE_PROJECT_ID must be a DevTune project id. Copy your project's id from DevTune and set it again.",
    );
  let login;
  try {
    login = devtuneLogin(io);
  } catch (error) {
    return unusable(signInRefusal(io, path, error));
  }
  const { projectId } = login;
  if (!('session' in login))
    return {
      check: 'devtune',
      status: 'ok',
      // Doctor doesn't call DevTune, so a project given with the key is only what this machine says.
      summary: `DevTune: API key from ${io.env.DEVTUNE_API_KEY ? 'DEVTUNE_API_KEY' : path}, ${projectId ? `project ${projectId} from ${login.projectFrom}; run ${invocation} whoami to verify` : `project read from DevTune on upload; run ${invocation} whoami to check`}`,
      data: { signIn: 'api-key', projectId },
    };
  // A session target means the saved file parsed as one, scopes included, unless it changed since.
  let saved: SavedLogin;
  try {
    saved = parseSavedLogin(io.readFile(path) ?? '', path);
  } catch {
    return unusable(unreadableSignIn(path, invocation));
  }
  if ('type' in saved && !saved.scopes.includes('agent_picks.run'))
    return {
      check: 'devtune',
      status: 'warn',
      summary: `DevTune: signed in, project ${projectId}, without the agent_picks.run scope uploads need`,
      fix: `Run ${invocation} login again once your role on the project allows Agent Picks runs, or run with --no-upload.`,
      data: { signIn: 'session', projectId },
    };
  return {
    check: 'devtune',
    status: 'ok',
    summary: `DevTune: signed in, project ${projectId}`,
    data: { signIn: 'session', projectId },
  };
}

function unreadableSignIn(path: string, invocation: string): string {
  return `The saved sign-in in ${path} can't be read. Run ${invocation} login.`;
}

/**
 * Why `devtuneLogin` refused, as doctor's own fixed text: its refusals quote DEVTUNE_PROJECT_ID and
 * the configured and saved API addresses, and doctor prints no value from the environment or a file.
 * Read in devtuneLogin's order; one doctor can't tell apart gets the general fix.
 */
function signInRefusal(io: HostIo, path: string, error: unknown): string {
  const { env } = io;
  const invocation = agentpicksInvocation(env);
  // With a key set, devtuneLogin doesn't read the saved login.
  const text = env.DEVTUNE_API_KEY ? null : io.readFile(path);
  // The validation run and login read it with: a file that fails it is unreadable, whatever it holds.
  let saved: SavedLogin | null = null;
  if (text !== null)
    try {
      saved = parseSavedLogin(text, path);
    } catch {
      // Any refusal, a malformed URL's TypeError included, means the same thing here.
      return unreadableSignIn(path, invocation);
    }
  if (saved && 'type' in saved && !env.DEVTUNE_API_KEY) {
    if (saved.baseUrl !== usableApiBaseUrl(env))
      return `The saved sign-in is for a different DevTune address than DEVTUNE_API_BASE_URL. Run ${invocation} login again, or unset DEVTUNE_API_BASE_URL.`;
    if (env.DEVTUNE_PROJECT_ID && env.DEVTUNE_PROJECT_ID !== saved.projectId)
      return `DEVTUNE_PROJECT_ID names a different project than the saved sign-in. Run ${invocation} login and choose that project, or unset DEVTUNE_PROJECT_ID.`;
  }
  if (error instanceof ApiKeyFormatError)
    return "DEVTUNE_API_KEY isn't a DevTune project API key: it starts with dtk_live_ followed by letters and digits. Copy it again from API Keys in DevTune.";
  return `Run ${invocation} login again, and check DEVTUNE_API_KEY, DEVTUNE_PROJECT_ID and DEVTUNE_API_BASE_URL if you set them.`;
}
