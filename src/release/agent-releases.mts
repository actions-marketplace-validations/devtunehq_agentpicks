/**
 * ABOUTME: Where each of the six agents releases, and the checks every answer passes before a pin moves to it. The
 * maintainer refresh (`agent-locks:refresh`) and the hosted Sunday pin refresh both use these checks: npm for Claude
 * Code, Codex, Pi and OpenCode; GitHub releases for Antigravity CLI; the `muse-stable` channel for Muse Code. The
 * hosted refresh and the maintainer's OpenCode refresh pick releases at least 7 days old. For the other agents
 * the maintainer refresh asks for each latest release (agent-locks-refresh.mts). A version must be a release
 * (no range or prerelease), each binary build must carry a SHA-256, and OpenCode's CLI and plugin must agree.
 * A caller writes nothing when a source fails. The CLI shares the binary agents' vendor record parser in
 * `vendor-builds.mts`. The refresh script runs this module under plain Node through the package's `./releases` export.
 */

import { opencodePackages } from '@devtune/agentpicks/opencode-packages';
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
const current = opencodePackages('latest');
export const OPENCODE_PACKAGES = [current.cli, current.plugin] as const;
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
const releaseVersion = (...args: Parameters<typeof checkedVersion>) =>
  nothingWritten(() => checkedVersion(...args));

/** Where an npm version came from, as a refusal names it. */
const npmGave = (pkg: string) => (found: string) =>
  `npm gave ${found} as the latest ${pkg}`;

/** How old a release must be before the hosted refresh moves an agent to it: pnpm-workspace.yaml's 10080 minutes. */
export const RELEASE_AGE_DAYS = 7;
export const RELEASE_AGE_MS = RELEASE_AGE_DAYS * 24 * 60 * 60 * 1000;

/** An npm packument: its `latest` tag, each version's publish time, and whether a version is deprecated. */
const npmPackument = z.object({
  'dist-tags': z.object({ latest: z.string() }),
  time: z.record(z.string(), z.string()),
  versions: z.record(
    z.string(),
    z.object({ deprecated: z.unknown().optional() }),
  ),
});

/**
 * Orders release versions by their numbers in turn, so Muse Code's 1.4.28-R10562.1 sorts by its build number too.
 * Negative when `a` is older than `b`.
 */
export function compareReleases(a: string, b: string): number {
  const x = a.match(/\d+/g)?.map(Number) ?? [];
  const y = b.match(/\d+/g)?.map(Number) ?? [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const order = (x[i] ?? 0) - (y[i] ?? 0);
    if (order) return order;
  }
  return 0;
}

/**
 * `pkg`'s releases as its packument lists them, with their publish times: release versions only, none deprecated and
 * none above its `latest` tag, which must itself be a release.
 */
export function npmReleases(pkg: string, json: unknown) {
  const packument = npmPackument.parse(json);
  const latest = releaseVersion(packument['dist-tags'].latest, npmGave(pkg));
  const versions = new Map(
    Object.entries(packument.versions).flatMap(([version, manifest]) => {
      const at = packument.time[version];
      return RELEASE_VERSION.test(version) &&
        !manifest.deprecated &&
        at &&
        compareReleases(version, latest) <= 0
        ? [[version, at] as const]
        : [];
    }),
  );
  return { latest, versions };
}

/** A paired release is only as old as the later of the CLI and plugin. */
export function opencodeReleases(
  cli: Map<string, string>,
  plugin: Map<string, string>,
) {
  return [...cli].flatMap(([version, at]) => {
    const pluginAt = plugin.get(version);
    if (!pluginAt) return [];
    return [
      { version, at: Date.parse(at) > Date.parse(pluginAt) ? at : pluginAt },
    ];
  });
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
  const { cli, plugin } = opencodePackages(from);
  if (pins[cli] !== from || pins[plugin] !== from)
    throw new Error(
      `${where} pins OpenCode ${from}, which its lock's package.json doesn't match; nothing written.`,
    );
}

/** An OpenCode lock's package.json moved from `from` to `to`. */
export function repinOpencode(packageJson: string, from: string, to: string) {
  const old = opencodePackages(from);
  const next = opencodePackages(to);
  return packageJson
    .replace(`"${old.cli}"`, `"${next.cli}"`)
    .replace(`"${old.plugin}"`, `"${next.plugin}"`)
    .replaceAll(`"${from}"`, `"${to}"`);
}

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
  const { cli, plugin, x64, arm64 } = opencodePackages(version);
  for (const pkg of [cli, plugin])
    if (lock.packages[''].dependencies[pkg] !== version)
      throw new Error(
        `npm's OpenCode lockfile doesn't depend on ${pkg} ${version}; nothing written.`,
      );
  for (const pkg of [cli, plugin, x64, arm64]) {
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
