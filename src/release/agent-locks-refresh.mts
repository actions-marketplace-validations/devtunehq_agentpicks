/**
 * ABOUTME: `pnpm --filter @devtune/agentpicks agent-locks:refresh [--dry-run] [--file <path>]`: rewrites the Claude
 * Code and Codex versions the agent tools recipe pins (`AGENT_TOOLS_RECIPE` in src/assets/static-scripts.ts) to each
 * package's latest version on npm, and prints each pin's old and new version. A maintainer step in a release PR,
 * which the CLI never imports. It asks npm for every version before it writes, and writes nothing when npm fails,
 * answers with something other than a release version, or the file doesn't pin a package exactly once. The pins
 * are the recipe for the committed agent-tools lock, which `agentpicks agent-install` and every sandbox read, so
 * the lock is regenerated after it (docs/runbooks/npm-packages.md § Agent Picks).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** The npm packages whose pins the script refreshes. */
export const AGENT_PIN_PACKAGES = [
  '@anthropic-ai/claude-code',
  '@openai/codex',
] as const;
type PinnedPackage = (typeof AGENT_PIN_PACKAGES)[number];

/** A release version as the recipe pins it, with no range or prerelease tag. */
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;

/** Each `"<package>": "<version>"` pin of `pkg` in a source file. */
const pinPattern = (pkg: PinnedPackage) =>
  new RegExp(
    `"${pkg.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}": "([^"]*)"`,
    'g',
  );

/** The version `source` pins each package at; throws unless it pins each exactly once. */
export function readPins(source: string): Record<PinnedPackage, string> {
  const pins = {} as Record<PinnedPackage, string>;
  for (const pkg of AGENT_PIN_PACKAGES) {
    const found = [...source.matchAll(pinPattern(pkg))];
    if (found.length !== 1)
      throw new Error(
        `Expected one pin of ${pkg}, found ${found.length}; nothing written.`,
      );
    pins[pkg] = found[0]![1]!;
  }
  return pins;
}

/** The latest version of `pkg` on npm, as `npm view` prints it; throws when npm fails. */
export function npmLatest(pkg: string): string {
  return execFileSync('npm', ['view', `${pkg}@latest`, 'version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 60_000,
  }).trim();
}

/**
 * `source` with each package pinned at the version `latest` gives for it, and each pin's change. Every version is
 * asked for and checked before anything is rewritten, so a failure leaves nothing half done.
 */
export function refreshPins(
  source: string,
  latest: (pkg: PinnedPackage) => string = npmLatest,
): {
  source: string;
  changes: { pkg: PinnedPackage; from: string; to: string }[];
} {
  const from = readPins(source);
  const changes = AGENT_PIN_PACKAGES.map((pkg) => {
    const to = latest(pkg);
    if (!RELEASE_VERSION.test(to))
      throw new Error(
        `npm gave ${JSON.stringify(to)} as the latest ${pkg}, which isn't a release version; nothing written.`,
      );
    return { pkg, from: from[pkg], to };
  });
  let rewritten = source;
  for (const { pkg, to } of changes)
    rewritten = rewritten.replace(pinPattern(pkg), `"${pkg}": "${to}"`);
  return { source: rewritten, changes };
}

/**
 * Reads the arguments, refreshes the file's pins (or, with --dry-run, only reports them) and returns the lines to
 * print, ending with what comes next. A file whose pins are all the latest is left as it is.
 */
export function main(
  argv: string[],
  latest: (pkg: PinnedPackage) => string = npmLatest,
): string[] {
  const { values } = parseArgs({
    // pnpm forwards the `--` separator; parseArgs would treat everything after it as positional.
    args: argv.filter((arg, i) => !(i === 0 && arg === '--')),
    options: {
      'dry-run': { type: 'boolean', default: false },
      file: {
        type: 'string',
        default: fileURLToPath(
          new URL('../assets/static-scripts.ts', import.meta.url),
        ),
      },
    },
    strict: true,
  });
  const { file } = values;
  const refreshed = refreshPins(readFileSync(file, 'utf8'), latest);
  const lines = refreshed.changes.map(
    ({ pkg, from, to }) =>
      `${pkg}: ${from === to ? `${to}, already the latest` : `${from} to ${to}`}`,
  );
  if (refreshed.changes.every(({ from, to }) => from === to))
    return [...lines, `${file} is already up to date.`];
  if (values['dry-run']) return [...lines, `Dry run: ${file} is unchanged.`];
  writeFileSync(file, refreshed.source);
  return [
    ...lines,
    `Updated ${file}. Regenerate the agent-tools lock next: pnpm --filter web agent-picks:lock-environments --starters agent-tools`,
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
