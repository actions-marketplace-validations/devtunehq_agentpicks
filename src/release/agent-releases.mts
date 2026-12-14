/**
 * ABOUTME: Where each of the six agents releases, and the checks every answer passes before a pin moves to it. The
 * maintainer refresh (`agent-locks:refresh`) and the hosted Sunday pin refresh both use these checks: npm for Claude
 * Code, Codex, Pi and OpenCode; GitHub releases for Antigravity CLI; the `muse-stable` channel for Muse Code. The
 * maintainer refresh asks for each latest release (npm's `latest`, GitHub's latest release); the hosted refresh asks
 * for every release with its publish time and picks one at least 7 days old (agent-pin-candidate.ts in
 * @kit/agent-picks). A version must be a release (no range or prerelease), each binary build must carry a SHA-256, and
 * OpenCode's CLI and plugin must agree. Every check throws a message ending "nothing written", so a caller writes
 * nothing when a source fails. The binary agents' vendor records are parsed by `vendor-builds.mts`, which the CLI
 * shares. It imports only zod and that module, through the package's `./vendor-builds` export, so the refresh script
 * runs it under plain Node through the package's `./releases` export.
 */

import {
  ANTIGRAVITY_LINUX_ASSETS,
  ANTIGRAVITY_RELEASES_API,
  antigravityRelease as checkedAntigravityRelease,
  type AntigravityRelease,
  type Build,
  MUSE_CODE_CHANNEL_URL,
  museCodeChannel as checkedMuseCodeChannel,
  museCodeManifest,
  type MuseCodeRelease,
  RELEASE_VERSION,
  releaseVersion as checkedVersion,
  VendorReleaseError,
} from '@devtune/agentpicks/vendor-builds';
import { z } from 'zod';

export {
  ANTIGRAVITY_LINUX_ASSETS,
  ANTIGRAVITY_RELEASES_API,
  RELEASE_VERSION,
  type AntigravityRelease,
  type Build,
  MUSE_CODE_CHANNEL_URL,
  type MuseCodeRelease,
};

/** The npm packages whose pins the agent tools recipe holds. */
export const AGENT_PIN_PACKAGES = [
  '@anthropic-ai/claude-code',
  '@openai/codex',
] as const;
export type PinnedPackage = (typeof AGENT_PIN_PACKAGES)[number];
export const PI_PACKAGE = '@earendil-works/pi-coding-agent';
export const OPENCODE_PACKAGES = [
  'opencode-ai',
  '@opencode-ai/plugin',
] as const;
/**
 * The OpenCode lock entries the sandbox install links, each at the OpenCode version: the CLI and plugin, and the Linux
 * binary for each sandbox CPU (INSTALL_OPENCODE_SH on x86-64, its arm64 swap in forArchitecture).
 */
const OPENCODE_LOCKED = [
  ...OPENCODE_PACKAGES,
  'opencode-linux-x64-baseline',
  'opencode-linux-arm64',
];
export const ANTIGRAVITY_RELEASE_URL = `${ANTIGRAVITY_RELEASES_API}/latest`;

/**
 * The arguments that resolve an npm lockfile for a package.json from the public registry, without installing or
 * running anything. Run with `npm` in the directory holding the package.json.
 */
export const NPM_LOCKFILE_ARGS = [
  'install',
  '--package-lock-only',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--registry=https://registry.npmjs.org/',
] as const;

/** `read`'s answer; a vendor record it refuses is refused as every check here refuses, writing nothing. */
function nothingWritten<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof VendorReleaseError)
      throw new Error(`${error.message}; nothing written.`);
    throw error;
  }
}

/** Throws unless `found` is a release version as `pattern` takes one; `gave` says where it came from. */
export const releaseVersion = (...args: Parameters<typeof checkedVersion>) =>
  nothingWritten(() => checkedVersion(...args));

/** Where an npm version came from, as a refusal names it. */
export const npmGave = (pkg: string) => (found: string) =>
  `npm gave ${found} as the latest ${pkg}`;

/** `pkg`'s npm latest as `latest` gives it, checked to be a release version. */
export const npmRelease = (pkg: string, latest: (pkg: string) => string) =>
  releaseVersion(latest(pkg), npmGave(pkg));

/** npm's latest OpenCode: the CLI's and plugin's latest, each a release, which OpenCode publishes together. */
export function opencodeRelease(latest: (pkg: string) => string): string {
  const [cli, plugin] = OPENCODE_PACKAGES.map((pkg) => npmRelease(pkg, latest));
  if (cli !== plugin)
    throw new Error(
      `npm's latest opencode-ai is ${cli} and @opencode-ai/plugin ${plugin}, which OpenCode publishes together; nothing written.`,
    );
  return cli!;
}

/** `text` with every regular expression metacharacter escaped. */
export const escaped = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Each `"<package>": "<version>"` pin of `pkg` in a source file or recipe. */
const pinPattern = (pkg: string) =>
  new RegExp(`"${escaped(pkg)}": "([^"]*)"`, 'g');

/** The matches of `pattern` in `source`; throws unless there are exactly `count`. */
export function matchesOf(
  source: string,
  pattern: RegExp,
  what: string,
  count = 1,
): RegExpExecArray[] {
  const found = [...source.matchAll(pattern)];
  if (found.length !== count)
    throw new Error(
      `Expected ${count === 1 ? 'one' : count} ${what}, found ${found.length}; nothing written.`,
    );
  return found;
}

/** The version `source` pins each of `packages` at; throws unless it pins each exactly once. */
export function pinsOf<P extends string>(
  source: string,
  packages: readonly P[],
): Record<P, string> {
  const pins = {} as Record<P, string>;
  for (const pkg of packages)
    pins[pkg] = matchesOf(source, pinPattern(pkg), `pin of ${pkg}`)[0]![1]!;
  return pins;
}

/**
 * `source` (a recipe file, or a recipe's generateScript) with each package pinned at the version `latest` gives for
 * it, all asked and checked before rewriting, and each pin's change.
 */
export function repin<P extends string>(
  source: string,
  packages: readonly P[],
  latest: (pkg: P) => string,
): { source: string; changes: { pkg: P; from: string; to: string }[] } {
  const from = pinsOf(source, packages);
  const changes = packages.map((pkg) => ({
    pkg,
    from: from[pkg],
    to: releaseVersion(latest(pkg), npmGave(pkg)),
  }));
  let rewritten = source;
  for (const { pkg, to } of changes)
    rewritten = rewritten.replace(pinPattern(pkg), `"${pkg}": "${to}"`);
  return { source: rewritten, changes };
}

const opencodePackageJsonSchema = z.object({
  dependencies: z.record(z.string(), z.string()),
});

/**
 * Throws unless an OpenCode lock's package.json pins the CLI and plugin at `from`, the version `where` says it
 * installs.
 */
export function checkOpencodePins(
  packageJson: string,
  from: string,
  where: string,
) {
  const pins = opencodePackageJsonSchema.parse(
    JSON.parse(packageJson),
  ).dependencies;
  if (OPENCODE_PACKAGES.some((pkg) => pins[pkg] !== from))
    throw new Error(
      `${where} pins OpenCode ${from}, which its lock's package.json doesn't match; nothing written.`,
    );
}

/** An OpenCode lock's package.json moved from `from` to `to`. */
export const repinOpencode = (packageJson: string, from: string, to: string) =>
  packageJson.replaceAll(`"${from}"`, `"${to}"`);

const opencodeLockfile = z.object({
  packages: z
    .object({
      '': z.object({ dependencies: z.record(z.string(), z.string()) }),
    })
    .catchall(
      z.object({
        version: z.string().optional(),
        integrity: z.string().optional(),
      }),
    ),
});

/** Throws unless `lockText` locks OpenCode's packages and its Linux x86-64 and arm64 binaries at `version`, each with an integrity. */
export function checkOpencodeLock(lockText: string, version: string) {
  const lock = opencodeLockfile.parse(JSON.parse(lockText));
  for (const pkg of OPENCODE_PACKAGES)
    if (lock.packages[''].dependencies[pkg] !== version)
      throw new Error(
        `npm's OpenCode lockfile doesn't depend on ${pkg} ${version}; nothing written.`,
      );
  for (const pkg of OPENCODE_LOCKED) {
    const entry = lock.packages[`node_modules/${pkg}`];
    if (entry?.version !== version || !entry.integrity?.startsWith('sha512-'))
      throw new Error(
        `npm's OpenCode lockfile doesn't lock ${pkg} ${version} with a sha512 integrity; nothing written.`,
      );
  }
}

/**
 * An Antigravity CLI release as GitHub answers with it, checked: both tarballs with their SHA-256. `asked` is the
 * version it was asked for by tag, which its tag must name; `latest` for the latest release.
 */
export const antigravityRelease = (
  json: unknown,
  asked?: string,
): AntigravityRelease =>
  nothingWritten(() => checkedAntigravityRelease(json, asked));

/** The `file` a Muse Code build's download URL names, as a committed or stored lock writes it. */
export function museCodeBuildFile(url: string, name: string): string {
  const named = URL.canParse(url)
    ? new URL(url).searchParams.get('file')
    : null;
  if (!named) throw new Error(`${name}'s url names no file; nothing written.`);
  return named;
}

/** Muse Code's `muse-stable` channel as it answers, checked: a public release with an HTTPS manifest. */
export const museCodeChannel = (
  json: unknown,
): { version: string; manifestUrl: string } =>
  nothingWritten(() => checkedMuseCodeChannel(json));

/**
 * The release a checked channel names, from the manifest it points to, checked: each Linux build's URL names the
 * release and the file `files` gives (as the lock it replaces names them), with a SHA-256.
 */
export const museCodeBuilds = (
  { version }: { version: string },
  json: unknown,
  files: { x86: string; aarch64: string },
): MuseCodeRelease =>
  nothingWritten(() => museCodeManifest(json, version, files));

/** Muse Code's public `muse-stable` release from its channel and the manifest the channel names, both checked. */
export function museCodeRelease(
  json: (url: string) => unknown,
  files: { x86: string; aarch64: string },
): MuseCodeRelease {
  const channel = museCodeChannel(json(MUSE_CODE_CHANNEL_URL));
  return museCodeBuilds(channel, json(channel.manifestUrl), files);
}
