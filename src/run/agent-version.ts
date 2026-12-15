/**
 * ABOUTME: Installs a chosen version of the agent CLI in the sandbox over the pinned one, so a
 * self-run tests the version the customer has installed. setup.sh sources the script after the
 * pinned agent tools are in place, and the version is checked before the run goes on. An npm
 * agent's version comes from npm; a binary agent's is the vendor build the host checked first.
 */
import { opencodePackages } from '@devtune/agentpicks/opencode-packages';

import { shellQuote } from '../assets/script';
import type { AgentKind } from './agent-kind';
import { ANTIGRAVITY_LOCK } from './antigravity-lock';
import { MUSE_CODE_LOCK } from './muse-code-lock';
import { OPENCODE_VERSION, opencodePreseed } from './opencode';

/** Each agent CLI's npm package and the command it installs; the binary agents have no npm release. */
export const AGENT_NPM_PACKAGES = {
  claude_code: { package: '@anthropic-ai/claude-code', bin: 'claude' },
  codex: { package: '@openai/codex', bin: 'codex' },
  opencode: {
    package: opencodePackages(OPENCODE_VERSION).cli,
    bin: 'opencode',
  },
  pi: { package: '@earendil-works/pi-coding-agent', bin: 'pi' },
} satisfies Partial<Record<AgentKind, { package: string; bin: string }>>;

/** An agent with an npm release, whose versions npm installs. */
export type VersionedAgent = keyof typeof AGENT_NPM_PACKAGES;

export function agentNpmPackage(agent: VersionedAgent, version: string) {
  return agent === 'opencode'
    ? opencodePackages(version).cli
    : AGENT_NPM_PACKAGES[agent].package;
}

/**
 * Each agent shipped as a vendor binary: its name, command, the version this release pins, and the file a
 * download holds the binary as (`extract`, from a .tar.gz) or none for a bare binary.
 */
export const BINARY_AGENTS = {
  antigravity: {
    name: 'Antigravity CLI',
    bin: 'agy',
    pinned: ANTIGRAVITY_LOCK.version,
    extract: 'antigravity',
  },
  muse_code: {
    name: 'Muse Code',
    bin: 'muse',
    pinned: MUSE_CODE_LOCK.version,
    extract: undefined,
  },
} as const satisfies Partial<Record<AgentKind, object>>;

export type BinaryAgent = keyof typeof BINARY_AGENTS;

/** One vendor build: where it downloads from, its size in bytes and its SHA-256. */
type Build = { url: string; size: number; sha256: string };

/** A binary agent's release whose Linux builds the host checked against the vendor's published size and SHA-256. */
export type VerifiedRelease = {
  version: string;
  x86_64: Build;
  aarch64: Build;
};

/** A version as npm publishes one: digits, letters, dots, `+` and `-`. Muse Code's, such as 1.4.28-R10562.1, too. */
export const AGENT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function isBinaryAgent(agent: AgentKind): agent is BinaryAgent {
  return Object.hasOwn(BINARY_AGENTS, agent);
}

/**
 * The version a sandbox installs over the agent's pinned CLI for a host running `version`: always the host's for an
 * npm agent, and a binary agent's unless it is the pin, which the sandbox installs anyway.
 */
export function overlayVersion(
  agent: AgentKind,
  version: string,
): string | undefined {
  return isBinaryAgent(agent) && version === BINARY_AGENTS[agent].pinned
    ? undefined
    : version;
}

/**
 * The binary agents' releases this process checked, by agent and version. The host records one before it builds a
 * sandbox for it (`recordVerifiedRelease`), and the install script embeds its builds' sizes and SHA-256.
 */
const verifiedReleases = new Map<string, VerifiedRelease>();

export function recordVerifiedRelease(
  agent: BinaryAgent,
  release: VerifiedRelease,
): void {
  verifiedReleases.set(`${agent}\0${release.version}`, release);
}

export function isVerifiedRelease(
  agent: BinaryAgent,
  version: string,
): boolean {
  return verifiedReleases.has(`${agent}\0${version}`);
}

/**
 * `install-agent-version.sh`, sourced by setup.sh (which sets `S` and `set -euo pipefail`): installs `version` of the
 * agent, links its command over the pinned one, and fails setup unless the command reports that version. An npm
 * agent's package installs into its own prefix; a binary agent's build for the sandbox's CPU is downloaded and
 * checked against the size and SHA-256 its recorded release names. A binary agent with no recorded release throws.
 */
export function agentVersionInstallScript(
  agent: AgentKind,
  version: string,
): string {
  if (!AGENT_VERSION.test(version))
    throw new Error(`${version} is not an agent version`);
  if (isBinaryAgent(agent)) return binaryInstallScript(agent, version);
  const { bin } = AGENT_NPM_PACKAGES[agent];
  const name = agentNpmPackage(agent, version);
  const cli = shellQuote(`${name}@${version}`);
  const spec =
    agent === 'opencode'
      ? `--save-exact ${cli} ${shellQuote(`${opencodePackages(version).plugin}@${version}`)}`
      : cli;
  return `# Installs ${name} ${version} over the pinned agent CLI.
mkdir -p $S/agent-version
echo '{"private":true}' > $S/agent-version/package.json
(cd $S/agent-version && npm install --no-audit --no-fund ${spec} >/dev/null)
ln -sf $S/agent-version/node_modules/.bin/${bin} $S/node/bin/${bin}
${agent === 'opencode' ? opencodePreseed('agent-version', version) : ''}${versionCheck(bin, version)}`;
}

function binaryInstallScript(agent: BinaryAgent, version: string): string {
  const { name, bin, extract } = BINARY_AGENTS[agent];
  const release = verifiedReleases.get(`${agent}\0${version}`);
  if (!release)
    throw new Error(
      `${name} ${version} has no checked vendor build to install`,
    );
  const cpu = (arch: 'x86_64' | 'aarch64') => {
    const { url, size, sha256 } = release[arch];
    return `  ${arch}) url=${shellQuote(url)}; size=${size}; sha256=${sha256} ;;`;
  };
  const download = '$S/agent-version/download';
  const place = extract
    ? `tar -xzf ${download} -C $S/agent-version ${extract}
rm ${download}
chmod 0755 $S/agent-version/${extract}
ln -sf $S/agent-version/${extract} $S/node/bin/${bin}`
    : `chmod 0755 ${download}
mv ${download} $S/agent-version/${bin}
ln -sf $S/agent-version/${bin} $S/node/bin/${bin}`;
  return `# Installs ${name} ${version} over the pinned one, checked against the vendor's published size and SHA-256.
case "$(uname -m)" in
${cpu('x86_64')}
${cpu('aarch64')}
  *) echo "${name} ${version} has no build for $(uname -m)" >&2; exit 5 ;;
esac
mkdir -p $S/agent-version
curl -fsSL --proto '=https' -o ${download} "$url"
if [ "$(wc -c < ${download} | tr -d ' ')" != "$size" ]; then
  echo "${name} ${version}'s download is not the $size bytes the vendor publishes" >&2; exit 5
fi
if ! echo "$sha256  ${download}" | sha256sum -c - >/dev/null; then
  echo "${name} ${version}'s download does not match the SHA-256 the vendor publishes" >&2; exit 5
fi
${place}
${versionCheck(bin, version)}`;
}

/** Fails setup unless `bin --version` reports `version`. */
function versionCheck(bin: string, version: string): string {
  return `case "$(${bin} --version 2>&1)" in
  *${shellQuote(version)}*) ;;
  *) echo "${bin} --version does not report ${version}" >&2; exit 5 ;;
esac
`;
}

/** Extends setup.sh to install the chosen agent version once the pinned tools are in place. */
export function agentVersionSetupScript(base: string): string {
  return base.replace(
    't1=$(date +%s)',
    () => 'source $S/install-agent-version.sh\nt1=$(date +%s)',
  );
}
