/**
 * ABOUTME: `pnpm --filter @devtune/agentpicks agent-locks:refresh [--dry-run] [--file <path>]`: moves the six agents'
 * pins to each one's latest release and prints each pin's old and new version. Claude Code, Codex and Pi move to
 * npm's latest in their recipes (`AGENT_TOOLS_RECIPE` in src/assets/static-scripts.ts, `PI_TOOLS_RECIPE` in
 * src/run/pi.ts); OpenCode to npm's latest, with its npm lockfile resolved again (src/run/opencode-lock.ts,
 * src/run/opencode.ts); Antigravity CLI to its latest GitHub release and Muse Code to its `muse-stable` channel, with
 * each Linux build's URL, size and SHA-256 (src/run/antigravity-lock.ts, src/run/muse-code-lock.ts). `--file` refreshes
 * only the Claude Code and Codex pins, in the recipe file it names. A maintainer step in a release PR, which the CLI
 * never imports. It asks every source before it writes, and writes nothing when a source fails, answers with
 * something other than a release, or a file doesn't pin a version exactly where it expects. The recipes are what
 * the committed agent-tools and pi-tools locks are generated from, so those are regenerated after it
 * (docs/runbooks/npm-packages.md § Agent Picks).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

/** The npm packages whose pins the script refreshes in the agent tools recipe. */
export const AGENT_PIN_PACKAGES = [
  '@anthropic-ai/claude-code',
  '@openai/codex',
] as const;
type PinnedPackage = (typeof AGENT_PIN_PACKAGES)[number];
const PI_PACKAGE = '@earendil-works/pi-coding-agent';
const OPENCODE_PACKAGES = ['opencode-ai', '@opencode-ai/plugin'] as const;
/**
 * The OpenCode lock entries the sandbox install links, each at the OpenCode version: the CLI and plugin, and the Linux
 * binary for each sandbox CPU (INSTALL_OPENCODE_SH on x86-64, its arm64 swap in AARCH64_BUILDS).
 */
const OPENCODE_LOCKED = [
  ...OPENCODE_PACKAGES,
  'opencode-linux-x64-baseline',
  'opencode-linux-arm64',
];
export const ANTIGRAVITY_RELEASE_URL =
  'https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest';
const ANTIGRAVITY_DOWNLOADS =
  'https://github.com/google-antigravity/antigravity-cli/releases/download';
export const MUSE_CODE_CHANNEL_URL =
  'https://api.meta.ai/muse-code/channels/muse-stable';

/** A release version as the npm pins and Antigravity CLI tags write it, with no range or prerelease tag. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
/** A Muse Code release version, such as 1.4.28-R10562.1. */
const MUSE_CODE_VERSION = /^\d+\.\d+\.\d+-R\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** The files the script reads and rewrites; specs point them at copies. */
export const PIN_FILES = {
  recipe: '../assets/static-scripts.ts',
  pi: '../run/pi.ts',
  opencode: '../run/opencode.ts',
  opencodeLock: '../run/opencode-lock.ts',
  antigravity: '../run/antigravity-lock.ts',
  museCode: '../run/muse-code-lock.ts',
};
export type PinFile = keyof typeof PIN_FILES;

/** Where the script asks for each release: npm, JSON over HTTPS, and npm's resolution of a package.json. */
export type ReleaseSources = {
  npmLatest: (pkg: string) => string;
  json: (url: string) => unknown;
  npmLockfile: (packageJson: string) => string;
};

/** The latest version of `pkg` on npm, as `npm view` prints it; throws when npm fails. */
export function npmLatest(pkg: string): string {
  return execFileSync('npm', ['view', `${pkg}@latest`, 'version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60_000,
  }).trim();
}

/** The JSON `url` answers with over HTTPS; throws when curl fails or the answer is an HTTP error. */
function curlJson(url: string): unknown {
  return JSON.parse(
    execFileSync(
      'curl',
      ['-fsSL', '--proto', '=https', '--max-time', '60', '--', url],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    ),
  );
}

/** The package-lock.json npm resolves for `packageJson` from the public registry, without installing or running anything. */
function npmLockfile(packageJson: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentpicks-opencode-lock-'));
  try {
    writeFileSync(join(dir, 'package.json'), packageJson);
    execFileSync(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--registry=https://registry.npmjs.org/',
      ],
      { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300_000 },
    );
    return readFileSync(join(dir, 'package-lock.json'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LIVE_SOURCES: ReleaseSources = {
  npmLatest,
  json: curlJson,
  npmLockfile,
};

/** Throws unless `found` is a release version as `pattern` takes one; `gave` says where it came from. */
function releaseVersion(
  found: string,
  gave: (found: string) => string,
  pattern = RELEASE_VERSION,
): string {
  if (!pattern.test(found))
    throw new Error(
      `${gave(JSON.stringify(found))}, which isn't a release version; nothing written.`,
    );
  return found;
}

/** Where an npm version came from, as a refusal names it. */
const npmGave = (pkg: string) => (found: string) =>
  `npm gave ${found} as the latest ${pkg}`;

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** Each `"<package>": "<version>"` pin of `pkg` in a source file. */
const pinPattern = (pkg: string) =>
  new RegExp(`"${escaped(pkg)}": "([^"]*)"`, 'g');

/** The matches of `pattern` in `source`; throws unless there are exactly `count`. */
function matchesOf(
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

function pinsOf<P extends string>(
  source: string,
  packages: readonly P[],
): Record<P, string> {
  const pins = {} as Record<P, string>;
  for (const pkg of packages)
    pins[pkg] = matchesOf(source, pinPattern(pkg), `pin of ${pkg}`)[0]![1]!;
  return pins;
}

/** `source` with each package pinned at the version `latest` gives for it, all asked and checked before rewriting. */
function repin<P extends string>(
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

/** The version `source` pins each agent tools package at; throws unless it pins each exactly once. */
export function readPins(source: string): Record<PinnedPackage, string> {
  return pinsOf(source, AGENT_PIN_PACKAGES);
}

/**
 * `source` with each agent tools package pinned at the version `latest` gives for it, and each pin's change. Every
 * version is asked for and checked before anything is rewritten, so a failure leaves nothing half done.
 */
export function refreshPins(
  source: string,
  latest: (pkg: PinnedPackage) => string = npmLatest,
) {
  return repin(source, AGENT_PIN_PACKAGES, latest);
}

/** `text` as a single-quoted TypeScript string literal, as the formatter writes one. */
function singleQuoted(text: string): string {
  const escapes: Record<string, string> = {
    '\\': '\\\\',
    "'": "\\'",
    '\n': '\\n',
    '\r': '\\r',
    '\t': '\\t',
  };
  return `'${text.replace(/[\\'\n\r\t]/g, (c) => escapes[c]!)}'`;
}

/** The text of a single-quoted string literal's body. */
function unquoted(body: string): string {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
  return body.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) =>
    c.length === 5
      ? String.fromCharCode(Number.parseInt(c.slice(1), 16))
      : (escapes[c] ?? c),
  );
}

/** A file's `text: '…'` literals, as an OpenCode lock writes its package.json and package-lock.json. */
const TEXT_LITERAL = /text: '((?:[^'\\\n]|\\.)*)'/g;
const OPENCODE_VERSION_CONST = /export const OPENCODE_VERSION = '([^']*)';/g;
const OPENCODE_VERSION_TEST = /test "\$\(opencode --version\)" = "([^"]*)"/g;
const OPENCODE_LOCK_HEADER =
  /ABOUTME: OpenCode (\S+) CLI and plugin npm integrity lock/g;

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
function checkOpencodeLock(lockText: string, version: string) {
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
 * The OpenCode lock file `source` with its package.json and package-lock.json texts, and the version its header
 * names, replaced. Throws unless the file holds the two texts and the header once.
 */
export function writeOpencodeLock(
  source: string,
  version: string,
  packageJson: string,
  lockText: string,
): string {
  matchesOf(source, TEXT_LITERAL, 'package.json and package-lock.json', 2);
  matchesOf(source, OPENCODE_LOCK_HEADER, 'OpenCode lock header');
  const texts = [packageJson, lockText];
  return source
    .replace(TEXT_LITERAL, () => `text: ${singleQuoted(texts.shift()!)}`)
    .replace(
      OPENCODE_LOCK_HEADER,
      `ABOUTME: OpenCode ${version} CLI and plugin npm integrity lock`,
    );
}

/** The package.json and package-lock.json texts an OpenCode lock file holds. */
export function opencodeLockTexts(lockSource: string): [string, string] {
  const [packageJson, lockText] = matchesOf(
    lockSource,
    TEXT_LITERAL,
    'package.json and package-lock.json',
    2,
  ).map((found) => unquoted(found[1]!));
  return [packageJson!, lockText!];
}

type Read = (file: PinFile) => string;
type AgentRefresh = {
  changes: { name: string; from: string; to: string }[];
  writes: Partial<Record<PinFile, string>>;
};

function recipeRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const { source, changes } = refreshPins(read('recipe'), sources.npmLatest);
  return {
    changes: changes.map(({ pkg, from, to }) => ({ name: pkg, from, to })),
    writes: { recipe: source },
  };
}

function piRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const { source, changes } = repin(
    read('pi'),
    [PI_PACKAGE],
    sources.npmLatest,
  );
  return {
    changes: changes.map(({ pkg, from, to }) => ({ name: pkg, from, to })),
    writes: { pi: source },
  };
}

/**
 * OpenCode's version in opencode.ts (the constant and the version setup checks) and its lock file, which pins the CLI
 * and its plugin at that version with the lockfile npm resolves for them. Both packages publish each release, so
 * npm's latest of each has to agree.
 */
function opencodeRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const launch = read('opencode');
  const lockSource = read('opencodeLock');
  const from = matchesOf(
    launch,
    OPENCODE_VERSION_CONST,
    'OPENCODE_VERSION',
  )[0]![1]!;
  const checked = matchesOf(
    launch,
    OPENCODE_VERSION_TEST,
    'opencode --version check',
  )[0]![1]!;
  const [packageJson] = opencodeLockTexts(lockSource);
  const pins = z
    .object({ dependencies: z.record(z.string(), z.string()) })
    .parse(JSON.parse(packageJson)).dependencies;
  if (checked !== from || OPENCODE_PACKAGES.some((pkg) => pins[pkg] !== from))
    throw new Error(
      `opencode.ts pins OpenCode ${from}, which its --version check (${checked}) or its lock's package.json doesn't match; nothing written.`,
    );
  const [cli, plugin] = OPENCODE_PACKAGES.map((pkg) =>
    releaseVersion(sources.npmLatest(pkg), npmGave(pkg)),
  );
  if (cli !== plugin)
    throw new Error(
      `npm's latest opencode-ai is ${cli} and @opencode-ai/plugin ${plugin}, which OpenCode publishes together; nothing written.`,
    );
  const to = cli!;
  const changes = [{ name: 'opencode-ai', from, to }];
  if (to === from) return { changes, writes: {} };
  const nextPackageJson = packageJson.replaceAll(`"${from}"`, `"${to}"`);
  const lockText = sources.npmLockfile(nextPackageJson);
  checkOpencodeLock(lockText, to);
  return {
    changes,
    writes: {
      opencode: launch
        .replace(
          OPENCODE_VERSION_CONST,
          `export const OPENCODE_VERSION = '${to}';`,
        )
        .replace(
          OPENCODE_VERSION_TEST,
          `test "$(opencode --version)" = "${to}"`,
        ),
      opencodeLock: writeOpencodeLock(
        lockSource,
        to,
        nextPackageJson,
        lockText,
      ),
    },
  };
}

/** One Linux build a binary agent's lock pins. */
export type Build = { url: string; size: number; sha256: string };

/** A size as the lock files write it, with `_` between each group of three digits. */
const grouped = (size: number) =>
  String(size).replace(/\B(?=(\d{3})+(?!\d))/g, '_');

/** A lock's `url`, `size` and `sha256` lines for `build`, at `indent`. */
const buildLines = (build: Build, indent: string) =>
  [
    `${indent}url: ${singleQuoted(build.url)},`,
    `${indent}size: ${grouped(build.size)},`,
    `${indent}sha256: ${singleQuoted(build.sha256)},`,
  ].join('\n');

/** `source` with its one `export const <name> = { … } as const;` replaced by `body`; throws unless there is one. */
function replaceConst(source: string, name: string, body: string) {
  const pattern = new RegExp(
    `export const ${name} = \\{\\n[\\s\\S]*?\\n\\} as const;`,
    'g',
  );
  matchesOf(source, pattern, name);
  return source.replace(
    pattern,
    () => `export const ${name} = {\n${body}\n} as const;`,
  );
}

/** The version `name`'s `version: '…'` line pins in `source`. */
function constVersion(source: string, name: string) {
  const block = new RegExp(
    `export const ${name} = \\{\\n  version: '([^']*)',`,
    'g',
  );
  return matchesOf(source, block, `${name} version`)[0]![1]!;
}

/** Antigravity CLI's latest release, its Linux x86-64 and arm64 tarballs. */
export type AntigravityRelease = { version: string; x64: Build; arm64: Build };

const githubRelease = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().positive(),
      digest: z.string().nullable(),
      browser_download_url: z.string(),
    }),
  ),
});

/** The release GitHub answers with, checked: a published release version with both tarballs and their SHA-256. */
export function antigravityRelease(json: unknown): AntigravityRelease {
  const release = githubRelease.parse(json);
  const version = releaseVersion(
    release.tag_name,
    (found) => `GitHub gave ${found} as Antigravity CLI's latest release`,
  );
  if (release.draft || release.prerelease)
    throw new Error(
      `Antigravity CLI ${version} is a draft or prerelease on GitHub; nothing written.`,
    );
  const build = (name: string): Build => {
    const asset = release.assets.find((each) => each.name === name);
    const sha256 = asset?.digest?.replace(/^sha256:/, '');
    const url = `${ANTIGRAVITY_DOWNLOADS}/${version}/${name}`;
    if (
      !asset ||
      !asset.digest?.startsWith('sha256:') ||
      !SHA256.test(sha256 ?? '') ||
      asset.browser_download_url !== url
    )
      throw new Error(
        `Antigravity CLI ${version}'s GitHub release has no ${name} at ${url} with a SHA-256 digest; nothing written.`,
      );
    return { url, size: asset.size, sha256: sha256! };
  };
  return {
    version,
    x64: build('agy_cli_linux_x64.tar.gz'),
    arm64: build('agy_cli_linux_arm64.tar.gz'),
  };
}

/** antigravity-lock.ts's `source` pinning `release`, its header naming the release's page. */
export function writeAntigravityLock(
  source: string,
  release: AntigravityRelease,
): string {
  const from = constVersion(source, 'ANTIGRAVITY_LOCK');
  const tag = `antigravity-cli/releases/tag/${from})`;
  matchesOf(source, new RegExp(escaped(tag), 'g'), 'release page link');
  return replaceConst(
    source.replace(tag, `antigravity-cli/releases/tag/${release.version})`),
    'ANTIGRAVITY_LOCK',
    [
      `  version: ${singleQuoted(release.version)},`,
      buildLines(release.x64, '  '),
      '  aarch64: {',
      buildLines(release.arm64, '    '),
      '  },',
    ].join('\n'),
  );
}

function antigravityRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const source = read('antigravity');
  const from = constVersion(source, 'ANTIGRAVITY_LOCK');
  const release = antigravityRelease(sources.json(ANTIGRAVITY_RELEASE_URL));
  return {
    changes: [{ name: 'Antigravity CLI', from, to: release.version }],
    writes:
      release.version === from
        ? {}
        : { antigravity: writeAntigravityLock(source, release) },
  };
}

/** Muse Code's `muse-stable` release, its Linux x86-64 and aarch64 binaries. */
export type MuseCodeRelease = { version: string; x86: Build; aarch64: Build };

const museChannel = z.object({
  version: z.string(),
  manifest_url: z.string(),
  state: z.string(),
});
const museBuild = z.object({
  url: z.string(),
  checksum: z.string(),
  size: z.number().int().positive(),
});
const museManifest = z.object({
  version: z.string(),
  checksum_algorithm: z.string(),
  artifacts: z.object({ x86_linux: museBuild, aarch64_linux: museBuild }),
});

/** The `file` each Muse Code build's download URL names in muse-code-lock.ts's `source`. */
export function museCodeFiles(source: string): {
  x86: string;
  aarch64: string;
} {
  const file = (name: string) => {
    const url = matchesOf(
      source,
      new RegExp(`export const ${name} = \\{\\n[^}]*?  url: '([^']*)',`, 'g'),
      `${name} url`,
    )[0]![1]!;
    const named = URL.canParse(url)
      ? new URL(url).searchParams.get('file')
      : null;
    if (!named)
      throw new Error(`${name}'s url names no file; nothing written.`);
    return named;
  };
  return {
    x86: file('MUSE_CODE_LOCK'),
    aarch64: file('MUSE_CODE_AARCH64_LOCK'),
  };
}

/**
 * Muse Code's public `muse-stable` release from its channel and the manifest the channel names, checked: each Linux
 * build's URL names the release and the file `files` gives (museCodeFiles, as the committed lock names them).
 */
export function museCodeRelease(
  json: (url: string) => unknown,
  files: { x86: string; aarch64: string },
): MuseCodeRelease {
  const channel = museChannel.parse(json(MUSE_CODE_CHANNEL_URL));
  const version = releaseVersion(
    channel.version,
    (found) => `Meta gave ${found} as Muse Code's muse-stable version`,
    MUSE_CODE_VERSION,
  );
  if (
    channel.state !== 'public' ||
    !channel.manifest_url.startsWith('https://')
  )
    throw new Error(
      `Muse Code's muse-stable channel isn't public with an HTTPS manifest; nothing written.`,
    );
  const manifest = museManifest.parse(json(channel.manifest_url));
  if (manifest.version !== version || manifest.checksum_algorithm !== 'sha256')
    throw new Error(
      `Muse Code's manifest is for ${manifest.version} with ${manifest.checksum_algorithm} checksums, not ${version} with sha256; nothing written.`,
    );
  // Each build's URL names its release and file, as the committed lock's do.
  const build = (
    { url, checksum, size }: z.infer<typeof museBuild>,
    file: string,
  ): Build => {
    const query = URL.canParse(url) ? new URL(url) : null;
    if (
      query?.protocol !== 'https:' ||
      query.searchParams.get('version') !== version ||
      query.searchParams.get('file') !== file ||
      !SHA256.test(checksum)
    )
      throw new Error(
        `Muse Code ${version}'s manifest names no ${file} build with an HTTPS URL for ${version} and a SHA-256; nothing written.`,
      );
    return { url, size, sha256: checksum };
  };
  return {
    version,
    x86: build(manifest.artifacts.x86_linux, files.x86),
    aarch64: build(manifest.artifacts.aarch64_linux, files.aarch64),
  };
}

/** muse-code-lock.ts's `source` pinning `release`'s x86-64 build in MUSE_CODE_LOCK and its aarch64 one beside it. */
export function writeMuseCodeLock(
  source: string,
  release: MuseCodeRelease,
): string {
  return replaceConst(
    replaceConst(
      source,
      'MUSE_CODE_LOCK',
      `  version: ${singleQuoted(release.version)},\n${buildLines(release.x86, '  ')}`,
    ),
    'MUSE_CODE_AARCH64_LOCK',
    buildLines(release.aarch64, '  '),
  );
}

function museCodeRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const source = read('museCode');
  const from = constVersion(source, 'MUSE_CODE_LOCK');
  const release = museCodeRelease(sources.json, museCodeFiles(source));
  return {
    changes: [{ name: 'Muse Code', from, to: release.version }],
    writes:
      release.version === from
        ? {}
        : { museCode: writeMuseCodeLock(source, release) },
  };
}

/** Which committed lock to regenerate after a recipe file changes. */
const REGENERATED: Partial<Record<PinFile, string>> = {
  recipe: 'agent-tools',
  pi: 'pi-tools',
};

/**
 * Reads the arguments, refreshes the pins (or, with --dry-run, only reports them) and returns the lines to print,
 * ending with what comes next. A file whose pins are all the latest is left as it is. `files` maps each pin file to
 * its path; specs point them at copies.
 */
export function main(
  argv: string[],
  sources: ReleaseSources = LIVE_SOURCES,
  files: Record<PinFile, string> = Object.fromEntries(
    Object.entries(PIN_FILES).map(([key, rel]) => [
      key,
      fileURLToPath(new URL(rel, import.meta.url)),
    ]),
  ) as Record<PinFile, string>,
): string[] {
  const { values } = parseArgs({
    // pnpm forwards the `--` separator; parseArgs would treat everything after it as positional.
    args: argv.filter((arg, i) => !(i === 0 && arg === '--')),
    options: {
      'dry-run': { type: 'boolean', default: false },
      file: { type: 'string' },
    },
    strict: true,
  });
  const paths = values.file ? { ...files, recipe: values.file } : files;
  const refreshes = values.file
    ? [recipeRefresh]
    : [
        recipeRefresh,
        opencodeRefresh,
        piRefresh,
        antigravityRefresh,
        museCodeRefresh,
      ];
  const seen = new Set<PinFile>();
  const read = (file: PinFile) => {
    seen.add(file);
    return readFileSync(paths[file], 'utf8');
  };
  // Every source is asked, and every answer checked, before any file is written.
  const refreshed = refreshes.map((refresh) => refresh(read, sources));
  const lines = refreshed.flatMap(({ changes }) =>
    changes.map(
      ({ name, from, to }) =>
        `${name}: ${from === to ? `${to}, already the latest` : `${from} to ${to}`}`,
    ),
  );
  const writes = refreshed
    .flatMap(({ writes }) => Object.entries(writes) as [PinFile, string][])
    .filter(([file, source]) => source !== read(file));
  const list = (keys: PinFile[]) =>
    `${keys.map((key) => paths[key]).join(', ')} ${keys.length === 1 ? 'is' : 'are'}`;
  if (writes.length === 0)
    return [...lines, `${list([...seen])} already up to date.`];
  if (values['dry-run'])
    return [
      ...lines,
      `Dry run: ${list(writes.map(([file]) => file))} unchanged.`,
    ];
  for (const [file, source] of writes) writeFileSync(paths[file], source);
  const starters = writes.flatMap(([file]) => REGENERATED[file] ?? []);
  const updated = `Updated ${writes.map(([file]) => paths[file]).join(', ')}.`;
  return [
    ...lines,
    starters.length === 0
      ? updated
      : `${updated} Regenerate the ${starters.join(' and ')} lock${starters.length === 1 ? '' : 's'} next: pnpm --filter web agent-picks:lock-environments --starters ${starters.join(',')}`,
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    for (const line of main(process.argv.slice(2)))
      process.stdout.write(`${line}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
