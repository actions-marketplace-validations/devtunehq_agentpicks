/**
 * ABOUTME: `pnpm --filter @devtune/agentpicks agent-locks:refresh [--dry-run] [--file <path>]`: moves the six agents'
 * pins to each one's latest release and prints each pin's old and new version. Claude Code, Codex and Pi move to
 * npm's latest in their recipes (`AGENT_TOOLS_RECIPE` in src/assets/static-scripts.ts, `PI_TOOLS_RECIPE` in
 * src/run/pi.ts); OpenCode to the latest pair at least seven days old, with its npm lockfile resolved again
 * (src/run/opencode-lock.ts, src/run/opencode.ts); Antigravity CLI to its latest GitHub release and Muse Code to
 * its `muse-stable` channel, with each Linux build's URL, size and SHA-256 (src/run/antigravity-lock.ts,
 * src/run/muse-code-lock.ts). `--file` refreshes only the Claude Code and Codex pins in the recipe file it names.
 * A maintainer step in a release PR, which the CLI
 * never imports. It asks every source before it writes, and writes nothing when a source fails, answers with
 * something other than a release, or a file doesn't pin a version exactly where it expects. The sources and the
 * checks each answer passes are agent-releases.mts's, which the hosted Sunday pin refresh asks too. The recipes are what
 * the committed agent-tools and pi-tools locks are generated from, so those are regenerated after it
 * (docs/runbooks/npm-packages.md § Agent Picks).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  AGENT_PIN_PACKAGES,
  ANTIGRAVITY_RELEASE_URL,
  antigravityRelease,
  type AntigravityRelease,
  type Build,
  checkOpencodeLock,
  checkOpencodePins,
  escaped,
  matchesOf,
  MUSE_CODE_CHANNEL_URL,
  museCodeBuildFile,
  museCodeRelease,
  type MuseCodeRelease,
  NPM_LOCKFILE_ARGS,
  compareReleases,
  npmReleases,
  OPENCODE_PACKAGES,
  opencodeReleases,
  RELEASE_AGE_MS,
  PI_PACKAGE,
  type PinnedPackage,
  pinsOf,
  repin,
  repinOpencode,
} from '@devtune/agentpicks/releases';

export {
  AGENT_PIN_PACKAGES,
  ANTIGRAVITY_RELEASE_URL,
  type AntigravityRelease,
  antigravityRelease,
  type Build,
  MUSE_CODE_CHANNEL_URL,
  type MuseCodeRelease,
  museCodeRelease,
};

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
  npmMetadata: (pkg: string) => unknown;
  npmLockfile: (packageJson: string, before: string) => string;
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
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
        maxBuffer: 64 * 1024 * 1024,
      },
    ),
  );
}

/** The package-lock.json npm resolves for `packageJson` from the public registry, without installing or running anything. */
function npmLockfile(packageJson: string, before: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentpicks-opencode-lock-'));
  try {
    writeFileSync(join(dir, 'package.json'), packageJson);
    execFileSync('npm', [...NPM_LOCKFILE_ARGS, `--before=${before}`], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 300_000,
    });
    return readFileSync(join(dir, 'package-lock.json'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LIVE_SOURCES: ReleaseSources = {
  npmLatest,
  json: curlJson,
  npmMetadata: (pkg) => curlJson(`https://registry.npmjs.org/${pkg}`),
  npmLockfile,
};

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
const OPENCODE_LOCK_HEADER =
  /ABOUTME: OpenCode (\S+) CLI and plugin npm integrity lock/g;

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
 * OpenCode's version in opencode.ts (OPENCODE_VERSION, which setup checks the CLI against when it installs this code's
 * pins) and its lock file, which pins the CLI and its plugin at that version with the lockfile npm resolves for them.
 * Both packages publish each release, so npm's latest of each has to agree.
 */
function opencodeRefresh(read: Read, sources: ReleaseSources): AgentRefresh {
  const launch = read('opencode');
  const lockSource = read('opencodeLock');
  const from = matchesOf(
    launch,
    OPENCODE_VERSION_CONST,
    'OPENCODE_VERSION',
  )[0]![1]!;
  const [packageJson] = opencodeLockTexts(lockSource);
  checkOpencodePins(packageJson, from, 'opencode.ts');
  const cutoff = Date.now() - RELEASE_AGE_MS;
  const [name, pluginName] = OPENCODE_PACKAGES;
  const cli = npmReleases(name, sources.npmMetadata(name));
  const plugin = npmReleases(pluginName, sources.npmMetadata(pluginName));
  if (cli.latest !== plugin.latest)
    throw new Error(
      `npm's latest ${name} is ${cli.latest} and ${pluginName} ${plugin.latest}, which OpenCode publishes together; nothing written.`,
    );
  const to = opencodeReleases(cli.versions, plugin.versions)
    .filter(({ at }) => Date.parse(at) <= cutoff)
    .sort((a, b) => compareReleases(b.version, a.version))[0]?.version;
  if (!to) throw new Error('No eligible OpenCode release; nothing written.');
  const changes = [{ name, from, to }];
  if (to === from) return { changes, writes: {} };
  const nextPackageJson = repinOpencode(packageJson, from, to);
  const lockText = sources.npmLockfile(
    nextPackageJson,
    new Date(cutoff).toISOString(),
  );
  checkOpencodeLock(lockText, to);
  return {
    changes,
    writes: {
      opencode: launch.replace(
        OPENCODE_VERSION_CONST,
        `export const OPENCODE_VERSION = '${to}';`,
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

/** The `file` each Muse Code build's download URL names in muse-code-lock.ts's `source`. */
export function museCodeFiles(source: string): {
  x86: string;
  aarch64: string;
} {
  const file = (name: string) =>
    museCodeBuildFile(
      matchesOf(
        source,
        new RegExp(`export const ${name} = \\{\\n[^}]*?  url: '([^']*)',`, 'g'),
        `${name} url`,
      )[0]![1]!,
      name,
    );
  return {
    x86: file('MUSE_CODE_LOCK'),
    aarch64: file('MUSE_CODE_AARCH64_LOCK'),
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
    changes.map(({ name, from, to }) => {
      if (from !== to) return `${name}: ${from} to ${to}`;
      const qualifier =
        name === OPENCODE_PACKAGES[0] ? ' eligible release' : '';
      return `${name}: ${to}, already the latest${qualifier}`;
    }),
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
