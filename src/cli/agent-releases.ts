/**
 * ABOUTME: Looks up, on the host, the vendor's published build of an agent version: an npm agent's version on npm,
 * the Antigravity CLI's GitHub release with its asset sizes and SHA-256 digests, and Muse Code's `muse-stable`
 * channel and manifest. `latest` resolves at call time. A binary agent's version with no published SHA-256 is refused,
 * never installed unchecked; its pin is read from the lock with no lookup. Every lookup takes the fetch to use, and
 * only a request to api.github.com carries GITHUB_TOKEN (else GH_TOKEN), when one is set.
 */
import { z } from 'zod';

import { lockedStarter } from '../assets/locked-starter';
import type { LockedStarter } from '../locks/locked-files';
import type { AgentKind } from '../run/agent-kind';
import {
  AGENT_NPM_PACKAGES,
  agentNpmPackage,
  AGENT_VERSION,
  BINARY_AGENTS,
  type BinaryAgent,
  isBinaryAgent,
  isVerifiedRelease,
  overlayVersion,
  recordVerifiedRelease,
  type VerifiedRelease,
  type VersionedAgent,
} from '../run/agent-version';
import { ANTIGRAVITY_LOCK } from '../run/antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from '../run/muse-code-lock';
import { OPENCODE_LOCK } from '../run/opencode-lock';
import {
  ANTIGRAVITY_RELEASES_API,
  antigravityRelease,
  MUSE_CODE_CHANNEL_URL,
  museCodeChannel,
  museCodeManifest,
  VendorReleaseError,
} from '../run/vendor-builds.mts';
import { AgentVersionError } from './errors';
import type { HostIo } from './host';
import { SELF_RUN_AGENTS } from './self-run-agents';
import { transportCode } from './upload';

export type Fetch = typeof globalThis.fetch;

/**
 * What a lookup reads with: the fetch to use, and the environment whose GITHUB_TOKEN, else GH_TOKEN, authenticates
 * requests to api.github.com and nothing else.
 */
export type Lookup = { fetch?: Fetch; env?: HostIo['env'] };

const LOOKUP_TIMEOUT_MS = 30_000;
const NPM_REGISTRY = 'https://registry.npmjs.org';

/** Each binary agent's pinned builds, by the CPU `uname -m` names, which need no lookup. */
const PINNED: Record<BinaryAgent, VerifiedRelease> = {
  antigravity: {
    version: ANTIGRAVITY_LOCK.version,
    x86_64: ANTIGRAVITY_LOCK,
    aarch64: ANTIGRAVITY_LOCK.aarch64,
  },
  muse_code: {
    version: MUSE_CODE_LOCK.version,
    x86_64: MUSE_CODE_LOCK,
    aarch64: MUSE_CODE_AARCH64_LOCK,
  },
};

/** The file each Muse Code build's URL names, as the lock's do. */
const MUSE_CODE_FILES = {
  x86: new URL(MUSE_CODE_LOCK.url).searchParams.get('file')!,
  aarch64: new URL(MUSE_CODE_AARCH64_LOCK.url).searchParams.get('file')!,
};

/** Where each binary agent's vendor publishes its SHA-256, as a refusal names it. */
const PUBLISHER: Record<BinaryAgent, string> = {
  antigravity: "Google's GitHub release",
  muse_code: "Meta's muse-stable channel",
};

/** Throws unless `version` is `latest` or a version agentpicks can install. */
function checkedSpec(version: string): string {
  if (version !== 'latest' && !AGENT_VERSION.test(version))
    throw new AgentVersionError(
      `An agent version is latest or a release version such as ${ANTIGRAVITY_LOCK.version}.`,
    );
  return version;
}

/**
 * The JSON `url` answers with. A 404 throws the supplied refusal or returns null for a vendor-specific check.
 */
async function getJson(
  url: string,
  { fetch = globalThis.fetch, env = {} }: Lookup,
  what: string,
  fix: string,
  notFound?: string,
): Promise<unknown> {
  // GitHub limits unauthenticated requests by address, which CI runners share; no other host gets the token.
  const github = new URL(url).host === 'api.github.com';
  const token = github ? env.GITHUB_TOKEN || env.GH_TOKEN : undefined;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: 'application/json',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new AgentVersionError(
      `Looking up ${what} failed (${transportCode(error)}). ${fix}`,
    );
  }
  if (response.status === 404) {
    await response.body?.cancel();
    if (notFound) throw new AgentVersionError(notFound);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const limited = response.status === 403 || response.status === 429;
    throw new AgentVersionError(
      `Looking up ${what} failed: ${new URL(url).host} answered HTTP ${response.status}${limited ? `, which it gives when this network has made too many requests${github && !token ? '. Set GITHUB_TOKEN to use your GitHub limit instead' : ''}` : ''}. ${fix}`,
    );
  }
  try {
    return await response.json();
  } catch {
    throw new AgentVersionError(
      `Looking up ${what} failed: ${new URL(url).host} answered with something other than JSON. ${fix}`,
    );
  }
}

/**
 * `agent`'s release at `version` (or its latest), each Linux build with the size and SHA-256 its vendor publishes. Its
 * pin is read from the lock. A version the vendor publishes no SHA-256 for is refused.
 */
export async function binaryRelease(
  agent: BinaryAgent,
  version: string,
  lookup: Lookup = {},
): Promise<VerifiedRelease> {
  const { name, pinned } = BINARY_AGENTS[agent];
  if (checkedSpec(version) === pinned) return PINNED[agent];
  const fix = `Run again once it answers, or use ${name} ${pinned}, which this agentpicks release pins and needs no lookup.`;
  const unchecked = (why: string) =>
    new AgentVersionError(
      `${why}, so agentpicks won't install ${name} ${version} unchecked. Use ${name} ${pinned}, which this agentpicks release pins, or a version ${PUBLISHER[agent]} publishes a SHA-256 for.`,
    );
  try {
    if (agent === 'antigravity') {
      const json = await getJson(
        `${ANTIGRAVITY_RELEASES_API}/${version === 'latest' ? 'latest' : `tags/${version}`}`,
        lookup,
        `${name} ${version} on GitHub`,
        fix,
      );
      if (json === null)
        throw unchecked(`GitHub has no ${name} release ${version}`);
      const release = antigravityRelease(json, version);
      return release.version === pinned
        ? PINNED[agent]
        : {
            version: release.version,
            x86_64: release.x64,
            aarch64: release.arm64,
          };
    }
    const channelJson = await getJson(
      MUSE_CODE_CHANNEL_URL,
      lookup,
      `${name}'s muse-stable release`,
      fix,
    );
    if (channelJson === null)
      throw unchecked(`Meta's muse-stable channel answered 404`);
    const channel = museCodeChannel(channelJson);
    if (version !== 'latest' && channel.version !== version)
      throw unchecked(
        `Meta publishes a SHA-256 for ${name} only for its muse-stable release, ${channel.version}`,
      );
    if (channel.version === pinned) return PINNED[agent];
    const manifestJson = await getJson(
      channel.manifestUrl,
      lookup,
      `${name} ${channel.version}'s manifest`,
      fix,
    );
    if (manifestJson === null)
      throw unchecked(
        `Meta's manifest for ${name} ${channel.version} answered 404`,
      );
    const release = museCodeManifest(
      manifestJson,
      channel.version,
      MUSE_CODE_FILES,
    );
    return {
      version: release.version,
      x86_64: release.x86,
      aarch64: release.aarch64,
    };
  } catch (error) {
    if (error instanceof VendorReleaseError) throw unchecked(error.message);
    if (error instanceof z.ZodError)
      throw unchecked(
        `The vendor's record of ${name} ${version} isn't one agentpicks can read`,
      );
    throw error;
  }
}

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

/** The version of `agent`'s npm package `version` names on npm: itself, or what `latest` is now. */
export async function npmVersion(
  agent: VersionedAgent,
  version: string,
  lookup: Lookup = {},
  sandboxAgentName?: string,
): Promise<string> {
  const pkg = agentNpmPackage(agent, version);
  const fix = sandboxAgentName
    ? `Install a version npm has (npm view ${pkg} versions), or run with a different agent.`
    : `Choose latest or a version npm lists (npm view ${pkg} versions).`;
  const json = await getJson(
    `${NPM_REGISTRY}/${pkg}/${checkedSpec(version)}`,
    lookup,
    sandboxAgentName
      ? `${sandboxAgentName} ${version} on npm as ${pkg}`
      : `${pkg} ${version} on npm`,
    'Run again once npm answers.',
    sandboxAgentName
      ? `${sandboxAgentName} ${version} isn't on npm as ${pkg}, so the sandbox can't install it. ${fix}`
      : `npm has no ${pkg} ${version}. ${fix}`,
  );
  const found = z.object({ version: z.string() }).safeParse(json);
  if (
    !found.success ||
    !AGENT_VERSION.test(found.data.version) ||
    (version !== 'latest' && found.data.version !== version)
  )
    throw new AgentVersionError(
      `npm answered for ${sandboxAgentName ?? pkg} ${version} with no matching release version. ${fix}`,
    );
  return found.data.version;
}

/** Reuse confirmed releases across readiness and run planning. Failed lookups can be retried. */
const verifiedNpmReleases = new Set<string>();

/** Check each unpinned host version before starting a sandbox. Binary installs also need the verified build. */
export async function checkSandboxVersions(
  agents: { kind: AgentKind; sandboxVersion: string }[],
  lookup: Lookup = {},
): Promise<void> {
  for (const { kind, sandboxVersion } of agents) {
    const version = overlayVersion(kind, sandboxVersion);
    if (version === undefined) continue;
    if (isBinaryAgent(kind)) {
      if (!isVerifiedRelease(kind, version))
        recordVerifiedRelease(kind, await binaryRelease(kind, version, lookup));
      continue;
    }
    if (version === lockedNpmVersion(kind)) continue;
    const key = `${kind}\0${version}`;
    if (verifiedNpmReleases.has(key)) continue;
    const { name } = SELF_RUN_AGENTS.find((entry) => entry.kind === kind)!;
    await npmVersion(kind, version, lookup, name);
    verifiedNpmReleases.add(key);
  }
}
