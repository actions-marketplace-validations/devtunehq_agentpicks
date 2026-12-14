/**
 * ABOUTME: `agentpicks agent-install <agent>`: prints, as JSON, how to install an agent at the version this release
 * locks. An npm agent's version is the one its committed lock's package.json names, which every sandbox installs; an
 * agent with no npm release gets its pinned, checksummed Linux build for this machine's CPU. `--version <v|latest>`
 * prints the install for that version instead, looked up when it runs: npm's, or the vendor's published Linux build
 * with its size and SHA-256. `agent-install --job <file>` prints a list of them, one per agent the setup file's
 * `agents:` names. The GitHub Action's `install-agent` input reads it from the same package version it runs.
 */
import { resolve } from 'node:path';

import { z } from 'zod';

import { lockedStarter } from '../assets/locked-starter';
import type { LockedStarter } from '../locks/locked-files';
import {
  AGENT_NPM_PACKAGES,
  isBinaryAgent,
  type VersionedAgent,
} from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { OPENCODE_LOCK } from '../run/opencode-lock';
import { formatProblem, readSetupFile } from '../setup/files';
import { binaryRelease, type Fetch, npmVersion } from './agent-releases';
import { refuseRenamedFlag, UsageError } from './errors';
import type { HostIo } from './host';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import { SELF_RUN_AGENTS } from './self-run-agents';
import { jsonText } from './terminal-text';

/** The committed lock each npm agent is installed from in the sandbox. */
function npmLock(agent: VersionedAgent): LockedStarter {
  switch (agent) {
    case 'claude_code':
    case 'codex':
      return lockedStarter('agent-tools');
    case 'opencode':
      return OPENCODE_LOCK;
    case 'pi':
      return lockedStarter('pi-tools');
  }
}

const lockPackageJson = z.object({
  dependencies: z.record(z.string(), z.string()),
});

/** The version of `agent`'s npm package that its committed lock's package.json names. */
export function lockedNpmVersion(agent: VersionedAgent): string {
  const name = AGENT_NPM_PACKAGES[agent].package;
  const file = npmLock(agent).files.find(
    (entry) => entry.path === 'package.json',
  );
  const version =
    file && 'text' in file
      ? lockPackageJson.parse(JSON.parse(file.text)).dependencies[name]
      : undefined;
  if (!version) throw new Error(`The ${agent} lock names no ${name} version.`);
  return version;
}

/**
 * The install `agent-install` prints: `npm`, the package spec to install globally; or `url` and `sha256`, the
 * download to check, with `extract` naming the file to take from it when it is a .tar.gz, and with `--version`, its
 * `size` in bytes. `command` is the name the agent is run by.
 */
export type AgentInstall = {
  agent: string;
  version: string;
  command: string;
} & (
  | { npm: string }
  | { url: string; size?: number; sha256: string; extract?: string }
);

/** Each binary agent's pinned build, by the CPU `uname -m` names, and the file a .tar.gz download holds it as. */
const BINARY_BUILDS = {
  antigravity: {
    version: ANTIGRAVITY_LOCK.version,
    extract: 'antigravity',
    x86_64: ANTIGRAVITY_LOCK,
    aarch64: ANTIGRAVITY_LOCK.aarch64,
  },
  muse_code: {
    version: MUSE_CODE_LOCK.version,
    extract: undefined,
    x86_64: MUSE_CODE_LOCK,
    aarch64: MUSE_CODE_AARCH64_LOCK,
  },
} as const;

/** The agent `name` names, as `--agent` takes it; refused when agentpicks runs no such agent. */
function namedAgent(name: string) {
  const agent = SELF_RUN_AGENTS.find((a) =>
    a.aliases.includes(name.toLowerCase()),
  );
  if (!agent)
    throw new UsageError(
      `agentpicks can't install ${name}. Choose one of: ${SELF_RUN_AGENTS.map((a) => a.aliases[0]).join(', ')}.`,
    );
  return agent;
}

/** The CPU `uname -m` names for this machine's, or null when no binary agent is built for it. */
function linuxCpu(io: Pick<HostIo, 'platform' | 'arch'>) {
  if (io.platform !== 'linux') return null;
  return io.arch === 'x64' ? 'x86_64' : io.arch === 'arm64' ? 'aarch64' : null;
}

/** How to install the agent `name` names on this machine, at the version this release locks. */
export function agentInstall(
  name: string,
  io: Pick<HostIo, 'platform' | 'arch'>,
): AgentInstall {
  const agent = namedAgent(name);
  const named = { agent: agent.aliases[0]!, command: agent.command };
  if (agent.kind !== 'antigravity' && agent.kind !== 'muse_code') {
    const version = lockedNpmVersion(agent.kind);
    return {
      ...named,
      version,
      npm: `${AGENT_NPM_PACKAGES[agent.kind].package}@${version}`,
    };
  }
  const builds = BINARY_BUILDS[agent.kind];
  const cpu = linuxCpu(io);
  if (!cpu)
    throw new UsageError(
      `${agent.name} ${builds.version} is locked for Linux on x86-64 or arm64, and this machine is ${io.platform} on ${io.arch}. Run it on a Linux machine.`,
    );
  const { url, sha256 } = builds[cpu];
  return {
    ...named,
    version: builds.version,
    url,
    sha256,
    ...(builds.extract && { extract: builds.extract }),
  };
}

/**
 * How to install the agent `name` names on this machine at `version`, or its latest release for `latest`, looked up
 * now: npm's version of an npm agent, or a binary agent's vendor build for this machine's CPU with the size and
 * SHA-256 its vendor publishes. A binary agent's version with no published SHA-256 is refused.
 */
export async function agentInstallAt(
  name: string,
  version: string,
  io: Pick<HostIo, 'platform' | 'arch' | 'env'>,
  fetch?: Fetch,
): Promise<AgentInstall> {
  const lookup = { fetch, env: io.env };
  const agent = namedAgent(name);
  const named = { agent: agent.aliases[0]!, command: agent.command };
  if (!isBinaryAgent(agent.kind)) {
    const found = await npmVersion(agent.kind, version, lookup);
    return {
      ...named,
      version: found,
      npm: `${AGENT_NPM_PACKAGES[agent.kind].package}@${found}`,
    };
  }
  const cpu = linuxCpu(io);
  if (!cpu)
    throw new UsageError(
      `${agent.name} is built for Linux on x86-64 or arm64, and this machine is ${io.platform} on ${io.arch}. Run it on a Linux machine.`,
    );
  const release = await binaryRelease(agent.kind, version, lookup);
  const { url, size, sha256 } = release[cpu];
  const { extract } = BINARY_BUILDS[agent.kind];
  return {
    ...named,
    version: release.version,
    url,
    size,
    sha256,
    ...(extract && { extract }),
  };
}

/** `argv` without `--version <v>` (or `--version=<v>`), and the version it gave; undefined when it gave none. */
function versionFlag(
  argv: string[],
  ctx: CliContext,
): { rest: string[]; version?: string } {
  const at = argv.findIndex(
    (arg) => arg === '--version' || arg.startsWith('--version='),
  );
  if (at === -1) return { rest: argv };
  const arg = argv[at]!;
  const inline = arg.includes('=');
  const version = inline ? arg.slice('--version='.length) : argv[at + 1];
  const rest = argv.filter((_, i) => i !== at && (inline || i !== at + 1));
  if (
    !version ||
    version.startsWith('-') ||
    rest.some((each) => each === '--version' || each.startsWith('--version='))
  )
    throw new UsageError(
      `${agentpicksInvocation(ctx.io.env)} agent-install --version takes one version, or latest: ${agentpicksInvocation(ctx.io.env)} agent-install claude-code --version latest.`,
    );
  return { rest, version };
}

/**
 * `agentpicks agent-install <agent>`, or `agentpicks agent-install --job <file>`, either with `--version <v|latest>`.
 */
export async function agentInstallCommand(
  argv: string[],
  ctx: CliContext,
): Promise<number> {
  const { rest, version } = versionFlag(argv, ctx);
  if (rest[0] === '--job') return setupInstalls(rest.slice(1), version, ctx);
  refuseRenamedFlag(rest, 'agent-install');
  const [name, ...extra] = rest;
  // Beyond a renamed flag's value, refused above, and the agent's name, arguments are never echoed: a key pasted after
  // the command would be printed. A version is echoed only once it is checked to be one.
  if (!name || name.startsWith('-') || extra.length > 0)
    throw new UsageError(
      `${agentpicksInvocation(ctx.io.env)} agent-install takes one agent: ${agentpicksInvocation(ctx.io.env)} agent-install claude-code.`,
    );
  ctx.out(
    jsonText(
      version === undefined
        ? agentInstall(name, ctx.io)
        : await agentInstallAt(name, version, ctx.io),
      ctx.io.env,
    ),
  );
  return 0;
}

/**
 * `agent-install --job <file>`: each agent the setup file's `agents:` names, installed as `agent-install <agent>`
 * prints it, as a JSON list; an empty list for a file that names none. A file that doesn't match the schema is refused
 * with its problems, as `validate` prints them.
 */
async function setupInstalls(
  argv: string[],
  version: string | undefined,
  ctx: CliContext,
): Promise<number> {
  const [path, ...extra] = argv;
  const invocation = agentpicksInvocation(ctx.io.env);
  if (!path || path.startsWith('-') || extra.length > 0)
    throw new UsageError(
      `${invocation} agent-install --job takes one job file: ${invocation} agent-install --job agentpicks/error-tracking.yaml.`,
    );
  const file = readSetupFile(resolve(ctx.cwd, path));
  if (!file.content)
    throw new UsageError(
      file.problems
        .map((problem) => formatProblem(file.path, problem, ctx.cwd))
        .join('\n'),
    );
  const agents = file.content.agents ?? [];
  // One release version is one agent's: several agents share only latest.
  if (version !== undefined && version !== 'latest' && agents.length > 1)
    throw new UsageError(
      `${path} lists ${agents.length} agents, and a version names one agent's release. Use --version latest, or install one agent: ${invocation} agent-install ${agents[0]} --version <version>.`,
    );
  const installs = [];
  for (const agent of agents)
    installs.push(
      version === undefined
        ? agentInstall(agent, ctx.io)
        : await agentInstallAt(agent, version, ctx.io),
    );
  ctx.out(jsonText(installs, ctx.io.env));
  return 0;
}
